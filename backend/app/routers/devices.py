"""Multi-device sessions, playback handoff, and remote control.

The model is deliberately pull-based: devices heartbeat their state and poll for
commands, rather than holding a socket. That is the right trade here — iOS
suspends JS and networking for a backgrounded PWA, so a socket from a phone with
the screen off is dead anyway, and a dropped poll self-heals on the next tick
where a dropped socket needs reconnection logic.

Remote control raises the bar on latency, though: a listener tapping pause on
their phone will forgive a stale device list, but not a second of silence-that-
isn't. So the command poll is a *long* poll — the request parks on the server
until a command actually exists, and is released the instant one is queued. That
keeps the failure model of polling (stateless, self-healing, one request in
flight) while delivering with the immediacy of a push.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import crud, models
from ..database import SessionLocal, get_db
from ..schemas import (
    DeviceCommandAck,
    DeviceCommandIn,
    DeviceCommandOut,
    DeviceHeartbeat,
    DeviceListRead,
    DeviceRead,
    DeviceRegister,
    QueueItem,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/devices", tags=["devices"])

# A transfer carries the queue with it. Capped so a huge queue cannot turn a
# handoff into a multi-megabyte request the phone has to parse on wake.
_MAX_TRANSFER_TRACKS = 60

# Long-poll ceiling. Comfortably under Cloudflare's 100s idle limit, and short
# enough that a suspended phone's dead request is retired quickly on wake.
_MAX_WAIT_SEC = 25.0
# Backstop re-read of the table. The in-process wakeup below is what makes
# delivery instant; this is what keeps it *correct* if the app is ever run with
# more than one worker, where an event set in one process cannot reach another.
#
# Every parked request pays this, so the cost scales with the number of open
# sessions rather than with activity. Kept deliberately coarse: with the event
# doing the real work, a shorter interval buys nothing but query volume.
_RECHECK_SEC = 2.0

#: device_id -> "a command was queued for you" signal.
_waiters: dict[str, asyncio.Event] = {}
#: profile_id -> "one of your devices reported new state" signal.
_state_waiters: dict[int, asyncio.Event] = {}


def _waiter(device_id: str) -> asyncio.Event:
    event = _waiters.get(device_id)
    if event is None:
        event = asyncio.Event()
        _waiters[device_id] = event
    return event


def _state_waiter(profile_id: int) -> asyncio.Event:
    event = _state_waiters.get(profile_id)
    if event is None:
        event = asyncio.Event()
        _state_waiters[profile_id] = event
    return event


#: device_id -> (up-next songs, total) as last reported.
#:
#: Held in memory, not in the devices table: it is a mirror of state that lives
#: on the device and is re-sent on every beat, so a restart loses nothing a
#: device's next beat (at most one idle interval away) does not restore.
_UP_NEXT: dict[str, tuple[list[QueueItem], int]] = {}


def _store_up_next(payload: DeviceHeartbeat) -> None:
    if payload.up_next is None:
        return
    total = max(payload.up_next_total, len(payload.up_next))
    _UP_NEXT[payload.device_id] = (payload.up_next, total)


def _fingerprint(devices: list[DeviceRead]) -> str:
    """A short digest of everything a watcher renders.

    Only fields that change what is on screen participate — `last_seen` is
    excluded on purpose, so a device beating with identical state does not wake
    every other screen. `online` *is* included even though it is derived from
    wall-clock age: it flips at most once per transition, and that transition is
    a real change the picker has to show.
    """
    parts = [
        f"{d.id}|{int(d.online)}|{int(d.is_playing)}|{d.track_id or ''}"
        f"|{d.track_title or ''}|{d.position_sec}|{d.duration_sec}"
        f"|{d.volume}|{d.last_command_id}"
        # A song queued from another screen has to wake that screen too.
        f"|{d.up_next_total}|{','.join(i.id for i in d.up_next or ())}"
        for d in devices
    ]
    return hashlib.sha1("\n".join(parts).encode()).hexdigest()[:16]


# Beyond this a device is long offline and the number stops being meaningful.
_MAX_POSITION_AGE_MS = 600_000


def _position_age_ms(row) -> int:
    """How stale this row's position is, measured by the server's own clock."""
    seen = row.last_seen
    if seen is None:
        return 0
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - seen).total_seconds() * 1000
    return max(0, min(_MAX_POSITION_AGE_MS, int(age)))


def _visible(devices: list[DeviceRead]) -> list[DeviceRead]:
    """The picker's list: every live device, and one row per offline device.

    A phone accumulates identities — Safari and the installed PWA keep separate
    storage, and iOS can evict it — so an account collects rows named "iPhone"
    that can never come back. Offline rows that duplicate a (name, kind) already
    listed are dropped: they cannot be picked, and three greyed "iPhone"s make it
    impossible to see which device is actually there. Input is newest first.
    """
    seen: set[tuple[str, str]] = {(d.name, d.kind) for d in devices if d.online}
    out: list[DeviceRead] = []
    for d in devices:
        key = (d.name, d.kind)
        if d.online:
            out.append(d)
        elif key not in seen:
            seen.add(key)
            out.append(d)
    return out


def _list(db: Session, profile_id: int) -> list[DeviceRead]:
    return _visible([_to_read(r) for r in crud.list_devices(db, profile_id)])


def _to_read(row) -> DeviceRead:
    return DeviceRead(
        id=row.id,
        name=row.name,
        kind=row.kind,
        online=crud.device_is_online(row),
        is_playing=bool(row.is_playing),
        track_id=row.track_id,
        track_title=row.track_title,
        track_artist=row.track_artist,
        track_cover=row.track_cover,
        position_sec=int(row.position_sec or 0),
        position_ms=int(row.position_ms or 0),
        position_age_ms=_position_age_ms(row),
        duration_sec=int(row.duration_sec or 0),
        volume=int(row.volume if row.volume is not None else 100),
        last_command_id=int(row.last_command_id or 0),
        up_next=(reported := _UP_NEXT.get(row.id, (None, 0)))[0],
        up_next_total=reported[1],
    )


@router.post("/register", response_model=DeviceRead)
def register_device(
    payload: DeviceRegister, db: Session = Depends(get_db)
) -> DeviceRead:
    """Announce this browser session. Idempotent on the client's stable id."""
    row = crud.upsert_device(
        db,
        device_id=payload.device_id,
        profile_id=payload.profile_id,
        name=payload.name[:80],
        kind=payload.kind,
    )
    return _to_read(row)


def _touch_and_list(payload: DeviceHeartbeat) -> list[DeviceRead]:
    _store_up_next(payload)
    db = SessionLocal()
    try:
        crud.touch_device(
            db,
            device_id=payload.device_id,
            profile_id=payload.profile_id,
            is_playing=payload.is_playing,
            track_id=payload.track_id,
            track_title=(payload.track_title or None),
            track_artist=(payload.track_artist or None),
            track_cover=(payload.track_cover or None),
            position_sec=max(0, int(payload.position_sec or 0)),
            position_ms=max(0, int(payload.position_ms or 0)),
            duration_sec=max(0, int(payload.duration_sec or 0)),
            volume=payload.volume,
            last_command_id=payload.last_command_id,
            name=payload.name,
            kind=payload.kind,
        )
        _record_listen_beat(db, payload)
        return _list(db, payload.profile_id)
    finally:
        db.close()


def _record_listen_beat(db: Session, payload: DeviceHeartbeat) -> None:
    """Fold the beat into play-through telemetry. Never fails the heartbeat.

    The heartbeat is what keeps a device online and a remote control live;
    telemetry is bookkeeping. A bug or a locked table here must cost a data
    point, not a session, so anything raised is logged and swallowed.
    """
    for attempt in range(2):
        try:
            crud.record_listen_beat(
                db,
                device_id=payload.device_id,
                profile_id=payload.profile_id,
                track_id=payload.track_id or None,
                is_playing=payload.is_playing,
                position_ms=max(0, int(payload.position_ms or 0))
                or max(0, int(payload.position_sec or 0)) * 1000,
                duration_ms=max(0, int(payload.duration_sec or 0)) * 1000,
                track_title=(payload.track_title or None),
                track_artist=(payload.track_artist or None),
                track_cover=(payload.track_cover or None),
            )
            return
        except IntegrityError:
            # Two beats from one device raced (a track switch fires one while
            # the periodic one is in flight): both saw no open session and both
            # opened one. The loser retries and now finds the winner's session.
            with contextlib.suppress(Exception):
                db.rollback()
            if attempt == 0:
                continue
            logger.warning("listen telemetry lost a race twice for device %s", payload.device_id)
            return
        except Exception as exc:  # noqa: BLE001 — telemetry must not break the beat
            with contextlib.suppress(Exception):
                db.rollback()
            logger.warning(
                "listen telemetry skipped for device %s: %s: %s",
                payload.device_id,
                type(exc).__name__,
                exc,
            )
            return


@router.post("/heartbeat", response_model=list[DeviceRead])
async def heartbeat(payload: DeviceHeartbeat) -> list[DeviceRead]:
    """Report this device's playback state; get the profile's device list back.

    Folded into one call on purpose — the picker needs fresh peers exactly as
    often as we report state, and one request per beat is half the traffic and
    half the failure surface of two. Every beat releases the profile's parked
    watchers, which is what makes a track change on one device appear on the
    other as it happens rather than on some later tick.
    """
    devices = await run_in_threadpool(_touch_and_list, payload)
    _state_waiter(payload.profile_id).set()
    return devices


@router.get("", response_model=list[DeviceRead])
def list_devices(profile_id: int, db: Session = Depends(get_db)) -> list[DeviceRead]:
    return _list(db, profile_id)


def _snapshot(profile_id: int) -> DeviceListRead:
    db = SessionLocal()
    try:
        devices = _list(db, profile_id)
        return DeviceListRead(fingerprint=_fingerprint(devices), devices=devices)
    finally:
        db.close()


@router.get("/watch", response_model=DeviceListRead)
async def watch_devices(
    profile_id: int,
    fingerprint: str = "",
    wait: float = Query(0, ge=0, le=_MAX_WAIT_SEC),
) -> DeviceListRead:
    """Return the device list, optionally parking until it actually changes.

    This is what keeps two sessions in step. A device that starts a song, pauses,
    or is seeked beats immediately, which releases every watcher on the profile
    and the other screens update in the same breath. Between those events there
    is nothing to send, so the request simply sleeps — no per-second polling to
    keep a phone's radio awake for state that did not move.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait
    event = _state_waiter(profile_id)

    while True:
        event.clear()
        snapshot = await run_in_threadpool(_snapshot, profile_id)
        # An empty fingerprint means "first call, just give me the state".
        if not fingerprint or snapshot.fingerprint != fingerprint:
            return snapshot
        remaining = deadline - loop.time()
        if remaining <= 0:
            return snapshot
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(event.wait(), timeout=min(_RECHECK_SEC, remaining))


def _queue_command(device_id: str, command: str, body: dict) -> int:
    """Persist one command, returning its id. Runs off the event loop."""
    db = SessionLocal()
    try:
        if db.get(models.Device, device_id) is None:
            raise HTTPException(status_code=404, detail="Unknown device")
        if command == "transfer":
            tracks = body.get("queue")
            if isinstance(tracks, list) and len(tracks) > _MAX_TRANSFER_TRACKS:
                # Keep the window around the current index so the handoff still
                # has somewhere to go next, rather than truncating from the top.
                idx = int(body.get("index") or 0)
                start = max(0, min(idx, len(tracks) - 1))
                body["queue"] = tracks[start : start + _MAX_TRANSFER_TRACKS]
                body["index"] = 0
        return crud.enqueue_device_command(
            db,
            device_id=device_id,
            command=command,
            payload=json.dumps(body) if body else None,
        )
    finally:
        db.close()


def _describe_command(body: dict) -> str:
    """The parts of a command worth a log line: the song, the target, the spot."""
    parts: list[str] = []
    tracks = body.get("queue")
    if isinstance(tracks, list) and tracks:
        idx = body.get("index")
        idx = idx if isinstance(idx, int) and 0 <= idx < len(tracks) else 0
        track = tracks[idx]
        if isinstance(track, dict):
            parts.append(f"track={track.get('id')}")
    for key in ("to", "position", "playing", "value"):
        if key in body:
            parts.append(f"{key}={body[key]}")
    return " ".join(parts)


@router.post("/{device_id}/command", response_model=DeviceCommandAck)
async def send_command(device_id: str, payload: DeviceCommandIn) -> DeviceCommandAck:
    """Queue a command for another device and wake its parked poll.

    Returns the command's id: the sender shows its own action immediately and
    treats that id as the ack it is waiting for, so a heartbeat that predates
    execution cannot flicker the UI back to the old state.
    """
    body = payload.payload or {}
    command_id = await run_in_threadpool(_queue_command, device_id, payload.command, body)
    # One line per command, so a session where several devices drive each
    # other can be replayed from the log: who was told to play what, in order.
    logger.info(
        "device command #%s %s -> %s %s",
        command_id,
        payload.command,
        device_id[:8],
        _describe_command(body),
    )
    _waiter(device_id).set()
    return DeviceCommandAck(id=command_id)


def _presence(device_id: str) -> tuple[int, bool] | None:
    db = SessionLocal()
    try:
        return crud.mark_device_seen(db, device_id)
    finally:
        db.close()


def _drain(device_id: str) -> list[DeviceCommandOut]:
    db = SessionLocal()
    try:
        out: list[DeviceCommandOut] = []
        for row in crud.consume_device_commands(db, device_id):
            try:
                parsed = json.loads(row.payload) if row.payload else None
            except json.JSONDecodeError:
                parsed = None
            created = row.created_at or datetime.now(timezone.utc)
            expires = int((created.timestamp() + crud.COMMAND_TTL_SEC) * 1000)
            out.append(
                DeviceCommandOut(
                    id=row.id, command=row.command, payload=parsed, expires_at_ms=expires
                )
            )
        return out
    finally:
        db.close()


def _clear(device_id: str) -> int:
    db = SessionLocal()
    try:
        return crud.clear_device_commands(db, device_id)
    finally:
        db.close()


@router.delete("/{device_id}/commands")
async def cancel_commands(device_id: str) -> dict[str, int]:
    """Withdraw everything still queued for a device.

    Used when a controller gives up on a device that is not answering (an
    iPhone asleep in a pocket) and plays the music itself: the queued
    transfer must not fire when that phone wakes, or two devices would play.
    """
    return {"cancelled": await run_in_threadpool(_clear, device_id)}


@router.get("/{device_id}/commands", response_model=list[DeviceCommandOut])
async def poll_commands(
    device_id: str,
    wait: float = Query(0, ge=0, le=_MAX_WAIT_SEC),
) -> list[DeviceCommandOut]:
    """Fetch and consume this device's pending commands.

    With `wait`, parks until something arrives or the budget expires — returning
    an empty list on timeout, which the client simply re-issues. Sessions are
    opened per check rather than held for the duration, so a parked poll costs
    no pooled connection and no worker thread while it waits.

    The poll is also this device's presence. A device parked here is alive, so
    each poll refreshes `last_seen` — which keeps a desktop tab whose timers are
    throttled in the background online (and controllable) for as long as its
    network loop turns. A device with no row gets 410, which tells the client to
    register again rather than poll forever for commands nobody can address.
    """
    presence = await run_in_threadpool(_presence, device_id)
    if presence is None:
        raise HTTPException(status_code=410, detail="Device not registered")
    profile_id, was_online = presence
    if not was_online:
        # It just came back: let every watching screen show it now.
        _state_waiter(profile_id).set()

    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait
    event = _waiter(device_id)

    while True:
        event.clear()
        pending = await run_in_threadpool(_drain, device_id)
        if pending:
            return pending
        remaining = deadline - loop.time()
        if remaining <= 0:
            return []
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(event.wait(), timeout=min(_RECHECK_SEC, remaining))
