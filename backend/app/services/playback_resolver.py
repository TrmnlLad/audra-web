"""Playback resolution jobs: one per track, shared by everyone who wants it.

A job answers two questions, in order, and exposes each as soon as it knows:

- `pick`  — which YouTube video this track is (search + rank, ~0.4s on the
  fast path, instant when the video is already known). `/stream` needs only
  this to start audio from a bridge URL, and `stream-info` needs only this to
  report duration and confidence.
- `full`  — the extracted, full-length audio URL (~1.1s more). Persisted to
  memory and SQLite the moment it lands, so every later request is a cache
  hit.

Everything that wants a track — a tap, a prefetch, the pointer-down warm-up,
the pre-expiry refresher — goes through `start()`, so concurrent callers share
one job and YouTube is asked once.

Priority. Speculative jobs (`Priority.PREFETCH`) run one at a time and yield
every YouTube request to foreground work. When a listener taps a track whose
prefetch is already running, the job is upgraded in place rather than
restarted, so the work already done is kept.

Also here:
- **Track hints**: the catalog metadata of every track the server has just
  shown someone, so resolving a tapped track never re-fetches its metadata
  from Spotify (~1–1.4s).
- **Prefetch scheduling**, with superseding: a newer search from the same
  profile cancels the older search's still-queued guesses.
- **The refresher**: re-extracts recently played tracks before their signed
  URLs expire, by video id alone (one extraction, no search), so a song
  played yesterday is still instant this morning.
"""
from __future__ import annotations

import asyncio
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select

from .. import crud, models
from ..database import SessionLocal
from ..schemas import Track
from . import ytdlp
from .ids import canonical_track_id

_log = logging.getLogger(__name__)

Priority = ytdlp.Priority

# ── Track hints ─────────────────────────────────────────────────────────────
_HINTS_MAX = 4096
_hints: "OrderedDict[str, Track]" = OrderedDict()


def remember_tracks(tracks: list[Track]) -> None:
    """Keep the metadata of tracks the server just returned to a client."""
    for track in tracks:
        if not track.id or not track.title or not track.artist:
            continue
        key = canonical_track_id(track.id)
        _hints[key] = track.model_copy(update={"id": key})
        _hints.move_to_end(key)
    while len(_hints) > _HINTS_MAX:
        _hints.popitem(last=False)


def hint(track_id: str) -> Track | None:
    return _hints.get(canonical_track_id(track_id))


# ── Jobs ────────────────────────────────────────────────────────────────────
MetaLoader = Callable[[], Awaitable[Track]]


@dataclass(eq=False)
class Job:
    key: str
    #: Catalog metadata. May be a placeholder (id only) when `meta_loader` is
    #: set: a track whose video is already known is re-extracted without ever
    #: fetching its title, which is what a search would need it for.
    track: Track
    prio: ytdlp.PriorityRef
    seed: "asyncio.Task[list[ytdlp.Candidate] | None] | list[ytdlp.Candidate] | None" = None
    ignore_known: bool = False
    batch: str | None = None
    meta_loader: MetaLoader | None = None
    pick: asyncio.Future = field(default=None)  # type: ignore[assignment]
    full: asyncio.Future = field(default=None)  # type: ignore[assignment]
    task: asyncio.Task | None = None
    admitted: bool = False
    fg_counted: bool = False
    #: "known" when the video came from a pin or an earlier resolve.
    origin: str = "search"
    #: Why the job produced nothing, when that reason matters to the caller
    #: (a 404 or a Spotify auth failure raised while loading metadata).
    error: BaseException | None = None
    #: Profiles whose listener is waiting on this job right now (see
    #: `claim_foreground`). Empty for jobs nobody has claimed.
    fg_profiles: set[int] = field(default_factory=set)

    def raise_to(self, priority: Priority) -> None:
        """Make this job at least as urgent as `priority`."""
        if priority == Priority.FOREGROUND:
            self.upgrade()
        elif priority < self.prio.value:
            self.prio.value = priority

    def upgrade(self) -> None:
        """A listener is now waiting on this job."""
        if self.prio.value != Priority.FOREGROUND:
            self.prio.value = Priority.FOREGROUND
        if not self.fg_counted:
            self.fg_counted = True
            ytdlp.foreground_started()

    def demote(self) -> None:
        """Nobody is waiting on this any more: keep the work, drop the urgency.

        The job still finishes — the result is cached, and a listener who taps
        back gets it instantly — but at prefetch priority, so it yields every
        YouTube request to the tap that replaced it. A foreground slot it holds
        is handed back at once: the song the listener just chose must never
        queue behind the songs they skipped past.
        """
        if self.prio.value != Priority.FOREGROUND:
            return
        self.prio.value = Priority.PREFETCH
        if self.fg_counted:
            self.fg_counted = False
            ytdlp.foreground_finished()
        if getattr(self, "_held", None) is ytdlp._resolve_semaphore:
            ytdlp._resolve_semaphore.release()
            self._held = None  # type: ignore[attr-defined]

    async def load_meta(self) -> Track:
        if self.meta_loader is not None:
            loaded = await self.meta_loader()
            self.track = loaded.model_copy(update={"id": self.key})
            self.meta_loader = None
        return self.track


_jobs: dict[str, Job] = {}
#: The job each profile's listener is currently waiting on.
_fg_by_profile: dict[int, Job] = {}
_prefetch_slot = asyncio.Semaphore(1)
_background_slot = asyncio.Semaphore(1)
# Cap on queued speculative jobs. Each costs YouTube requests; past this the
# oldest guesses are simply not worth it.
_MAX_PREFETCH_JOBS = 12


def claim_foreground(profile_id: int | None, job: Job) -> None:
    """Record that this profile's listener is now waiting on `job`.

    Whatever they were waiting on before, they no longer are: a listener
    skipping through songs wants the last one, not all of them. That earlier
    job is demoted unless another profile is still waiting on it too.
    """
    if profile_id is None:
        return
    job.fg_profiles.add(profile_id)
    previous = _fg_by_profile.get(profile_id)
    _fg_by_profile[profile_id] = job
    if previous is None or previous is job:
        return
    previous.fg_profiles.discard(profile_id)
    if not previous.fg_profiles and not previous.full.done():
        previous.demote()


def _set(fut: asyncio.Future, value: object) -> None:
    if not fut.done():
        fut.set_result(value)


def active_job(track_id: str) -> Job | None:
    return _jobs.get(canonical_track_id(track_id))


def start(
    track: Track,
    *,
    priority: Priority = Priority.FOREGROUND,
    seed: "asyncio.Task | list[ytdlp.Candidate] | None" = None,
    ignore_known: bool = False,
    batch: str | None = None,
    meta_loader: MetaLoader | None = None,
) -> Job:
    """Get the running job for this track, or start one.

    A more urgent request for a track already in progress raises that job's
    priority in place instead of starting a second one.
    """
    key = canonical_track_id(track.id)
    existing = _jobs.get(key)
    if existing is not None and not (ignore_known and existing.origin == "known"):
        existing.raise_to(priority)
        return existing

    loop = asyncio.get_running_loop()
    job = Job(
        key=key,
        track=track.model_copy(update={"id": key}),
        prio=ytdlp.PriorityRef(priority),
        seed=seed,
        ignore_known=ignore_known,
        batch=batch,
        meta_loader=meta_loader,
        pick=loop.create_future(),
        full=loop.create_future(),
    )
    if priority == Priority.FOREGROUND:
        job.upgrade()
    _jobs[key] = job
    job.task = asyncio.create_task(_run(job), name=f"resolve:{key}")
    return job


async def _admit(job: Job) -> None:
    """Wait for a slot appropriate to this job's priority.

    Each tier has its own slot, so upkeep can never occupy the one a
    search's guesses need, and neither can occupy a tap's.
    """
    while True:
        if job.prio.value == Priority.FOREGROUND:
            # Polled, not parked: a tap that is abandoned while it waits here
            # must drop to the prefetch tier instead of taking the slot from
            # the tap that replaced it.
            try:
                await asyncio.wait_for(ytdlp._resolve_semaphore.acquire(), timeout=0.1)
            except asyncio.TimeoutError:
                continue
            if job.prio.value != Priority.FOREGROUND:
                ytdlp._resolve_semaphore.release()
                continue
            job.admitted = True
            job._held = ytdlp._resolve_semaphore  # type: ignore[attr-defined]
            return
        slot = _prefetch_slot if job.prio.value == Priority.PREFETCH else _background_slot
        try:
            await asyncio.wait_for(slot.acquire(), timeout=0.1)
        except asyncio.TimeoutError:
            continue  # re-check: the job may have been upgraded meanwhile
        job.admitted = True
        job._held = slot  # type: ignore[attr-defined]
        if slot is _prefetch_slot:
            job._prefetch_counted = True  # type: ignore[attr-defined]
            ytdlp.prefetch_started()
        return


def _known_video(key: str) -> str | None:
    """A video already associated with this track: a manual pin, else the
    last successful resolve (expired or not — the URL expires, the match does
    not)."""
    db = SessionLocal()
    try:
        pinned = crud.get_track_video_choice(db, key)
        if pinned:
            return pinned
        row = db.get(models.StreamCache, key)
        return row.video_id if row is not None else None
    finally:
        db.close()


def _persist(resolved: ytdlp.ResolvedStream) -> None:
    db = SessionLocal()
    try:
        crud.save_cached_stream(db, resolved)
    finally:
        db.close()


async def _resolve_seed(job: Job) -> list[ytdlp.Candidate] | None:
    seed = job.seed
    if isinstance(seed, asyncio.Task):
        try:
            return await asyncio.wait_for(asyncio.shield(seed), timeout=4.0)
        except Exception:  # noqa: BLE001 — a seed is only ever a head start
            return None
    return seed


async def _run(job: Job) -> None:
    ytdlp.current_priority.set(job.prio)
    started = asyncio.get_running_loop().time()
    try:
        await _admit(job)
        known = None
        if not job.ignore_known:
            known = await run_in_threadpool(_known_video, job.key)

        if known:
            job.origin = "known"
            chosen: ytdlp.Pick | None = ytdlp.Pick(
                video_id=known,
                confident=True,
                shortlist=[ytdlp.Candidate(video_id=known, title="", uploader="", duration=0)],
                duration=0,
            )
        else:
            track = await job.load_meta()
            chosen = await ytdlp.pick(track, seed=await _resolve_seed(job))
        _set(job.pick, chosen)
        picked_at = asyncio.get_running_loop().time()
        if chosen is None:
            _set(job.full, None)
            return

        if known:
            resolved = await ytdlp.extract(job.key, known)
            if resolved is None:
                # The remembered video is gone (deleted, region-locked). Fall
                # back to a real search rather than failing the track.
                job.origin = "search"
                track = await job.load_meta()
                fallback = await ytdlp.pick(track)
                resolved = await ytdlp.extract_best(track, fallback) if fallback else None
        else:
            resolved = await ytdlp.extract_best(job.track, chosen)

        if resolved is not None:
            resolved = ytdlp.ResolvedStream(
                track_id=job.key,
                video_id=resolved.video_id,
                url=resolved.url,
                container=resolved.container,
                codec=resolved.codec,
                bitrate=resolved.bitrate,
                duration=resolved.duration,
                expires_at=resolved.expires_at,
            )
            ytdlp.remember(resolved)
            await run_in_threadpool(_persist, resolved)
        _set(job.full, resolved)

        loop = asyncio.get_running_loop()
        _log.info(
            "resolve %s %s origin=%s video=%s pick=%.0fms full=%.0fms%s",
            job.prio.value.name.lower(),
            job.key,
            job.origin,
            resolved.video_id if resolved else (chosen.video_id if chosen else None),
            (picked_at - started) * 1000,
            (loop.time() - started) * 1000,
            "" if resolved else " FAILED",
        )
    except asyncio.CancelledError:
        _set(job.pick, None)
        _set(job.full, None)
        raise
    except Exception as exc:  # noqa: BLE001 — never leave a waiter hanging
        job.error = exc
        # An HTTPException from metadata (404, Spotify auth) is an answer for
        # the caller to relay, not a resolver fault worth a warning.
        if not hasattr(exc, "status_code"):
            _log.warning("resolve job %s crashed: %r", job.key, exc)
        _set(job.pick, None)
        _set(job.full, None)
    finally:
        held = getattr(job, "_held", None)
        if held is not None:
            held.release()
        if getattr(job, "_prefetch_counted", False):
            ytdlp.prefetch_finished()
        if job.fg_counted:
            ytdlp.foreground_finished()
        if _jobs.get(job.key) is job:
            _jobs.pop(job.key, None)


# ── Prefetch ────────────────────────────────────────────────────────────────
PREFETCH_TOP_N = 5


def _is_fresh(key: str) -> bool:
    cached = ytdlp.get_cached(key)
    return cached is not None and not cached.expired


def schedule_prefetch(
    tracks: list[Track],
    *,
    batch: str | None = None,
    seed_first: "asyncio.Task | None" = None,
    limit: int = PREFETCH_TOP_N,
) -> int:
    """Resolve the first `limit` tracks in the background. Returns how many
    new jobs were started.

    `batch` names the surface asking ("search:3"). A new batch with the same
    name cancels the previous batch's jobs that have not started yet: the
    listener has moved on, and those guesses would only spend rate budget.
    """
    if batch:
        for job in list(_jobs.values()):
            if (
                job.batch == batch
                and not job.admitted
                and job.prio.value == Priority.PREFETCH
                and job.task is not None
            ):
                job.task.cancel()

    started = 0
    queued = sum(1 for j in _jobs.values() if j.prio.value == Priority.PREFETCH)
    # Tracks already being refreshed in the background become real guesses.
    for track in tracks[:limit]:
        running = _jobs.get(canonical_track_id(track.id))
        if running is not None:
            running.raise_to(Priority.PREFETCH)
    for i, track in enumerate(tracks[:limit]):
        if queued >= _MAX_PREFETCH_JOBS:
            break
        key = canonical_track_id(track.id)
        if _is_fresh(key) or key in _jobs:
            continue
        start(
            track,
            priority=Priority.PREFETCH,
            seed=seed_first if i == 0 else None,
            batch=batch,
        )
        started += 1
        queued += 1
    return started


# ── Pre-expiry refresher ────────────────────────────────────────────────────
REFRESH_INTERVAL_SEC = 600
# Refresh anything expiring within this window (or already expired).
REFRESH_AHEAD = timedelta(minutes=60)
REFRESH_RECENT_DAYS = 7
REFRESH_MAX_PER_CYCLE = 20


def refresh_targets(db, now: datetime | None = None) -> list[Track]:
    """Recently played tracks whose cached URL is expiring or expired."""
    now = now or datetime.now(timezone.utc)
    recent = (
        select(
            models.RecentlyPlayed.track_id,
            func.max(models.RecentlyPlayed.played_at).label("last_played"),
        )
        .where(models.RecentlyPlayed.played_at >= now - timedelta(days=REFRESH_RECENT_DAYS))
        .group_by(models.RecentlyPlayed.track_id)
        .subquery()
    )
    rows = db.execute(
        select(recent.c.track_id)
        .join(models.StreamCache, models.StreamCache.track_id == recent.c.track_id)
        .where(models.StreamCache.expires_at < now + REFRESH_AHEAD)
        .order_by(recent.c.last_played.desc())
        .limit(REFRESH_MAX_PER_CYCLE)
    ).all()
    targets: list[Track] = []
    for (track_id,) in rows:
        snap = db.scalar(
            select(models.RecentlyPlayed)
            .where(models.RecentlyPlayed.track_id == track_id)
            .order_by(models.RecentlyPlayed.played_at.desc())
            .limit(1)
        )
        if snap is None:
            continue
        targets.append(
            Track(
                id=track_id,
                title=snap.title,
                artist=snap.artist,
                album=snap.album,
                duration=snap.duration or 0,
                isrc=snap.isrc,
                explicit=snap.explicit,
            )
        )
    return targets


def _load_refresh_targets() -> list[Track]:
    db = SessionLocal()
    try:
        return refresh_targets(db)
    finally:
        db.close()


async def refresh_once() -> int:
    """One refresher pass. Sequential and low priority by design."""
    targets = await run_in_threadpool(_load_refresh_targets)
    refreshed = 0
    for track in targets:
        if _is_fresh(canonical_track_id(track.id)):
            continue
        job = start(track, priority=Priority.BACKGROUND, batch="refresh")
        if await job.full is not None:
            refreshed += 1
    if targets:
        _log.info("refresher: %d/%d recently played tracks refreshed", refreshed, len(targets))
    return refreshed


async def refresher() -> None:
    """Background loop started from the app lifespan."""
    await asyncio.sleep(60)  # let boot traffic settle first
    while True:
        try:
            await refresh_once()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 — the loop must survive
            _log.warning("refresher pass failed: %r", exc)
        await asyncio.sleep(REFRESH_INTERVAL_SEC)
