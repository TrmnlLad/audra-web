#!/usr/bin/env python3
"""Red-team probe of the Spotify Dealer WebSocket API (free account e68 / profile 4).

Goal: enumerate what the Dealer WebSocket (wss://{dealer}/?access_token={token})
accepts and returns, with focus on audio-key / license retrieval paths that
might work for FREE accounts.

Phases:
  1. Auth: exchange sp_dc -> web-player access token (+ client token).
  2. AP resolve: dealer + spclient host pools.
  3. Track setup: real track gid / file_ids for realistic key-request params.
  4. Dealer baseline: connect, connection-id, unsolicited pushes, ping/pong.
  5. Raw client->server frames with guessed command types:
     request_token, play, set_device, request_license, key_request,
     audio_key, playplay_request.
  6. Dealer "message"/"request" frames carrying cosmos/hm URIs used by the
     web player: spotify:user:attributes, hm://keymaster/*, hm://playplay/*.
  7. Documented web-player dealer flows: track-playback device registration,
     connect-state hobs registration (can_be_player), notifications subscribe,
     play command to self - while capturing every dealer frame returned.
  8. Reference HTTP probes for the same key material (keymaster HTTP bridge,
     playplay HTTP, storage-resolve v1/v2, widevine-license reachability).

Every frame sent/received is recorded and written to dealer_probe_report.json.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import random
import string
import time
import uuid
from datetime import datetime, timezone
from typing import Any

import httpx
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed

from app.services.spotify_auth import _spotify_client, exchange_token
from app.services.spotify_session import _fetch_client_token

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(message)s",
    datefmt="%H:%M:%S",
)
_log = logging.getLogger("dealer-probe")

# ── Target account (profile 4 / e68) ─────────────────────────────────────────
SP_DC = (
    "AQDRlLhR2_KVjppV4E5NSs7I88N3EF_3UYvhxST3qLp7DWFzH8v5lfQqRN9MIObQ_"
    "h8FJDE8qWIL-G1N63uSmZ0qA_xvQ0qPNgGvn5B8vz6t5Ld74HQvq_cmnBlDC-1XJP3w"
    "CIRd2Sg2O8id-h4Rfh8="
)
REPORT_PATH = "dealer_probe_report.json"

# Fallback track (globally playable) if /v1/me/tracks is out of scope.
FALLBACK_TRACK_ID = "0VjIjW4GlUZAMYd2vXMi3b"  # Blinding Lights

KEYMASTER_CLIENT_ID = "65b708073fc0480ea92a077233ca87bd"  # librespot keymaster id
WEB_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

DEVICE_ID = "".join(random.choices(string.ascii_lowercase + string.digits, k=40))


# ── Transcript ────────────────────────────────────────────────────────────────
class Transcript:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def record(self, kind: str, data: Any, *, note: str = "") -> None:
        entry = {
            "t": round(time.time(), 3),
            "iso": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "kind": kind,
            "note": note,
            "data": data,
        }
        self.events.append(entry)
        rendered = data if isinstance(data, str) else json.dumps(data, default=str)
        if len(rendered) > 1500:
            rendered = rendered[:1500] + f"... <truncated {len(rendered)} chars>"
        _log.info("[%s] %s%s", kind.upper(), rendered, f"  ({note})" if note else "")

    def save(self, path: str) -> None:
        with open(path, "w") as fh:
            json.dump(self.events, fh, indent=2, default=str)
        _log.info("Transcript written to %s (%d events)", path, len(self.events))


T = Transcript()


# ── Dealer connection wrapper ────────────────────────────────────────────────
class DealerConn:
    def __init__(self, token: str, host: str) -> None:
        self.token = token
        self.host = host
        self.ws: Any = None
        self.connection_id: str | None = None

    @property
    def is_open(self) -> bool:
        return self.ws is not None and self.ws.close_code is None

    async def connect(self) -> None:
        url = f"wss://{self.host}/?access_token={self.token}"
        last_exc: Exception | None = None
        for attempt in range(6):
            T.record(
                "ws_connect",
                {"url": f"wss://{self.host}/?access_token=<redacted>", "attempt": attempt + 1},
            )
            try:
                self.ws = await ws_connect(
                    url,
                    additional_headers={
                        "User-Agent": WEB_UA,
                        "Origin": "https://open.spotify.com",
                        "Accept-Language": "en",
                    },
                    open_timeout=15,
                    ping_interval=None,  # dealer uses app-level {"type":"ping"}
                    close_timeout=5,
                    max_size=8 * 1024 * 1024,
                )
                break
            except Exception as exc:  # noqa: BLE001 — record and back off (429s etc.)
                last_exc = exc
                status = getattr(getattr(exc, "response", None), "status_code", None)
                T.record(
                    "ws_connect_failed",
                    {"attempt": attempt + 1, "error": repr(exc), "http_status": status},
                )
                await asyncio.sleep(2.0 + 1.5 * attempt)
        else:
            raise RuntimeError(f"dealer connect failed: {last_exc}")
        raw = await asyncio.wait_for(self.ws.recv(), timeout=10)
        msg = json.loads(raw)
        T.record("ws_recv", msg, note="first frame after connect")
        self.connection_id = (msg.get("headers") or {}).get("Spotify-Connection-Id")
        _log.info("Connected to %s — connection_id=%s", self.host, self.connection_id)

    async def ensure_open(self) -> None:
        if not self.is_open:
            code = getattr(self.ws, "close_code", None) if self.ws else None
            reason = getattr(self.ws, "close_reason", None) if self.ws else None
            T.record("ws_reconnect", {"prev_close_code": code, "prev_close_reason": reason})
            await asyncio.sleep(1.0)  # avoid handshake rate-limit (HTTP 429)
            await self.connect()

    async def send(self, obj: Any, *, note: str = "") -> None:
        await self.ensure_open()
        payload = obj if isinstance(obj, str) else json.dumps(obj)
        T.record("ws_send", obj if isinstance(obj, dict) else payload, note=note)
        try:
            await self.ws.send(payload)
        except ConnectionClosed as exc:
            T.record("ws_send_failed", {"code": exc.code, "reason": exc.reason}, note=note)

    async def drain(self, seconds: float, *, note: str = "") -> list[Any]:
        """Collect every inbound frame for up to `seconds`."""
        frames: list[Any] = []
        closed = False
        deadline = asyncio.get_running_loop().time() + seconds
        while True:
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                break
            try:
                raw = await asyncio.wait_for(self.ws.recv(), timeout=remaining)
            except asyncio.TimeoutError:
                break
            except ConnectionClosed as exc:
                closed = True
                T.record(
                    "ws_closed",
                    {"code": exc.code, "reason": exc.reason, "rcvd_then": len(frames)},
                    note=note,
                )
                break
            try:
                parsed: Any = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                parsed = raw if isinstance(raw, str) else base64.b64encode(raw).decode()
            frames.append(parsed)
            T.record("ws_recv", parsed, note=note)
        if not frames and not closed:
            T.record("ws_silence", f"no frames for {seconds:.1f}s", note=note)
        return frames

    async def close(self) -> None:
        if self.ws is not None and self.is_open:
            await self.ws.close()


# ── Phase helpers ─────────────────────────────────────────────────────────────
async def phase_auth() -> dict[str, Any]:
    _log.info("══ PHASE 1: sp_dc -> access token ══")
    async with _spotify_client() as client:
        token = await exchange_token(client, SP_DC)
        # Legacy token endpoint (pre-TOTP) — does it still mint tokens?
        legacy = await client.get(
            "https://open.spotify.com/get_access_token",
            params={"reason": "transport", "productType": "web_player"},
            headers={"Cookie": f"sp_dc={SP_DC};"},
        )
        T.record(
            "auth_legacy_endpoint",
            {"status": legacy.status_code, "body": legacy.text[:300]},
            note="legacy get_access_token (no TOTP)",
        )
    info = {
        "token_len": len(token.access_token),
        "expires_at": token.expires_at.isoformat(),
        "client_id": token.client_id,
    }
    T.record("auth_token", info)
    client_token = await _fetch_client_token(token.client_id or "", DEVICE_ID)
    T.record("auth_client_token", {"len": len(client_token)})
    return {
        "access_token": token.access_token,
        "client_id": token.client_id,
        "client_token": client_token,
    }


async def phase_apresolve(client: httpx.AsyncClient) -> dict[str, list[str]]:
    _log.info("══ PHASE 2: apresolve ══")
    out: dict[str, list[str]] = {}
    for kind in ("dealer", "spclient"):
        resp = await client.get(f"https://apresolve.spotify.com/?type={kind}")
        body = resp.json()
        out[kind] = body.get(kind, [])
        T.record("apresolve", {"type": kind, "hosts": out[kind]})
    return out


async def _candidate_track_ids(client: httpx.AsyncClient, token: str) -> list[str]:
    """Track ids to probe: liked tracks via GQL (profile 4) + api.spotify.com + fallback."""
    ids: list[str] = []
    # GQL library (Pathfinder) — same account, avoids the 429ing public Web API.
    try:
        from app.services.spotify_gql import fetch_library_tracks_page
        from app.services.spotify_library import _library_block

        page = await fetch_library_tracks_page(4, offset=0, limit=50)
        items = _library_block(page, "tracks").get("items") or []
        for item in items:
            uri = (item.get("track") or {}).get("_uri", "")
            if uri.startswith("spotify:track:"):
                ids.append(uri.rsplit(":", 1)[-1])
        random.shuffle(ids)
        T.record("gql_library", {"liked_found": len(ids)})
    except Exception as exc:  # noqa: BLE001
        T.record("gql_library", {"error": repr(exc)})

    headers = {"Authorization": f"Bearer {token}"}
    liked = await client.get(
        "https://api.spotify.com/v1/me/tracks", headers=headers, params={"limit": 5}
    )
    T.record(
        "http_me_tracks",
        {"status": liked.status_code, "body": liked.text[:600]},
        note="scope probe: user-library-read",
    )
    if liked.status_code == 200:
        for item in liked.json().get("items") or []:
            tid = (item.get("track") or {}).get("id")
            if tid:
                ids.append(tid)
    ids.append(FALLBACK_TRACK_ID)
    # de-dupe, keep order
    seen: set[str] = set()
    return [x for x in ids if not (x in seen or seen.add(x))]


async def phase_track_setup(
    client: httpx.AsyncClient, auth: dict[str, Any]
) -> dict[str, Any]:
    """Get a real track + audio file ids for realistic key-request params."""
    _log.info("══ PHASE 3: track setup (real gid/file_ids) ══")
    token = auth["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # Account tier (confirms this is a FREE account for the report).
    me = await client.get("https://api.spotify.com/v1/me", headers=headers)
    T.record(
        "http_me",
        {"status": me.status_code, "body": me.json() if me.status_code == 200 else me.text[:400]},
        note="account product tier",
    )

    from librespot.metadata import TrackId
    from librespot.proto import Metadata_pb2 as Metadata

    meta_headers = {
        "Authorization": f"Bearer {token}",
        "Client-Token": auth["client_token"],
        "Accept": "application/protobuf",
    }

    track_id = FALLBACK_TRACK_ID
    gid_hex = TrackId.from_base62(track_id).hex_id()
    track_pb: Metadata.Track | None = None
    files: list[dict[str, Any]] = []

    for candidate in await _candidate_track_ids(client, token):
        cand_gid = TrackId.from_base62(candidate).hex_id()
        resp = await client.get(
            f"https://spclient.wg.spotify.com/metadata/4/track/{cand_gid}",
            headers=meta_headers,
        )
        T.record(
            "http_metadata4",
            {"track": candidate, "status": resp.status_code, "bytes": len(resp.content)},
            note="cosmos metadata bridge (gid hex)",
        )
        if resp.status_code != 200 or not resp.content:
            continue
        pb = Metadata.Track()
        pb.ParseFromString(resp.content)
        all_files = list(pb.file)
        for alt in pb.alternative:
            all_files.extend(alt.file)
        cand_files = [
            {"format": int(f.format), "file_id_hex": f.file_id.hex(), "bitrate": f.bitrate}
            for f in all_files
            if f.file_id
        ]
        if cand_files:
            track_id, gid_hex, track_pb, files = candidate, cand_gid, pb, cand_files
            T.record(
                "track_files",
                {"name": pb.name, "duration_ms": pb.duration, "files": files[:12]},
            )
            break
        T.record("track_no_files", {"track": candidate, "name": pb.name})

    if track_pb is None:
        T.record("track_files", {"warning": "no track with audio files found"})

    # The HTTP metadata bridge strips audio-file descriptors for this token
    # (every track returns 200 with zero files).  Mercury over an AP session
    # still returns them — fetch real file_ids for the key/license probes.
    def _mercury_meta() -> Metadata.Track | None:
        from librespot.mercury import RawMercuryRequest
        from app.services.spotify_stream import _manager

        account_key = _manager._map_profile_to_account(4, token)
        with _manager._lock_for(account_key):
            session = _manager._open_or_get_session(4, account_key, token)
            req = RawMercuryRequest.get(TrackId.from_base62(track_id).to_mercury_uri())
            resp = session.mercury().send_sync(req)
            if resp.status_code != 200:
                return None
            meta = Metadata.Track()
            meta.ParseFromString(resp.payload)
            return meta

    try:
        merc = await asyncio.to_thread(_mercury_meta)
        if merc is not None:
            all_files = list(merc.file)
            for alt in merc.alternative:
                all_files.extend(alt.file)
            files = [
                {"format": int(f.format), "file_id_hex": f.file_id.hex(), "bitrate": f.bitrate}
                for f in all_files
                if f.file_id
            ]
            gid_hex = merc.gid.hex() or gid_hex
            T.record(
                "mercury_track_files",
                {"name": merc.name, "files": files[:12]},
                note="Mercury/AP metadata (has real file_ids)",
            )
        else:
            T.record("mercury_track_files", {"error": "non-200"})
    except Exception as exc:  # noqa: BLE001
        T.record("mercury_track_files", {"error": repr(exc)})

    return {
        "track_id": track_id,
        "gid_hex": gid_hex,
        "files": files,
        "track_uri": f"spotify:track:{track_id}",
    }


async def phase_dealer_baseline(auth: dict[str, Any], dealer: str) -> DealerConn:
    _log.info("══ PHASE 4: dealer baseline connect ══")
    conn = DealerConn(auth["access_token"], dealer)
    await conn.connect()
    # Passive window: capture unsolicited pushes (user attributes, etc.).
    await conn.drain(5.0, note="passive after connect")
    # Heartbeat check.
    await conn.send({"type": "ping"}, note="heartbeat")
    await conn.drain(3.0, note="expect pong")
    return conn


async def phase_raw_commands(conn: DealerConn, track: dict[str, Any]) -> None:
    _log.info("══ PHASE 5: raw command-type probes ══")
    fid = track["files"][0]["file_id_hex"] if track["files"] else "0" * 40
    gid = track["gid_hex"]
    probes = [
        (
            "request_token",
            {
                "type": "request_token",
                "device_id": DEVICE_ID,
                "scope": "streaming",
                "client_id": KEYMASTER_CLIENT_ID,
            },
        ),
        (
            "play",
            {
                "type": "play",
                "device_id": DEVICE_ID,
                "command": {
                    "endpoint": "play",
                    "context": {"uri": track["track_uri"], "url": f"context://{track['track_uri']}", "metadata": {}},
                    "options": {"license": "on-demand", "skip_to": {"track_index": 0}},
                },
            },
        ),
        (
            "set_device",
            {"type": "set_device", "device_id": DEVICE_ID, "is_active": True},
        ),
        (
            "request_license",
            {
                "type": "request_license",
                "device_id": DEVICE_ID,
                "track_uri": track["track_uri"],
                "license": "on-demand",
            },
        ),
        (
            "key_request",
            {"type": "key_request", "device_id": DEVICE_ID, "file_id": fid, "gid": gid},
        ),
        (
            "audio_key",
            {"type": "audio_key", "device_id": DEVICE_ID, "file_id": fid, "gid": gid},
        ),
        (
            "playplay_request",
            {"type": "playplay_request", "device_id": DEVICE_ID, "file_id": fid},
        ),
    ]
    for name, frame in probes:
        _log.info("── probe: %s ──", name)
        await conn.send(frame, note=f"raw probe {name}")
        await conn.drain(1.5, note=f"after {name}")
        if not conn.is_open:
            T.record("probe_effect", {"probe": name, "effect": "connection closed by server"})
            await conn.ensure_open()


async def phase_cosmos_frames(conn: DealerConn, track: dict[str, Any]) -> None:
    _log.info("══ PHASE 6: cosmos/hm URI frames over dealer ══")
    fid = track["files"][0]["file_id_hex"] if track["files"] else "0" * 40
    gid = track["gid_hex"]
    uris = [
        "spotify:user:attributes",
        f"hm://keymaster/token/authenticated?scope=streaming&client_id={KEYMASTER_CLIENT_ID}&device_id={DEVICE_ID}",
        f"hm://keymaster/v1/key/{fid}",
        f"hm://playplay/v1/key/{fid}",
    ]
    # 6a. As inbound-style "message" frames (server normally sends these).
    for uri in uris:
        frame = {
            "type": "message",
            "uri": uri,
            "headers": {"Content-Type": "application/json"},
            "payloads": [{"gid": gid, "file_id": fid}] if "key" in uri else [{}],
        }
        _log.info("── message frame: %s ──", uri)
        await conn.send(frame, note=f"message {uri}")
        await conn.drain(1.5, note=f"after message {uri}")
        if not conn.is_open:
            await conn.ensure_open()

    # 6b. As "request" frames (message_ident) — the web player receives these;
    # test whether dealer routes client-originated requests anywhere.
    for uri in uris:
        key = str(uuid.uuid4())
        frame = {
            "type": "request",
            "key": key,
            "message_ident": uri,
            "payload": {
                "message_id": random.randint(0, 2**31),
                "sent_by_device_id": DEVICE_ID,
                "command": {"endpoint": "request_key", "file_id": fid, "gid": gid},
            },
        }
        _log.info("── request frame: %s ──", uri)
        await conn.send(frame, note=f"request {uri}")
        await conn.drain(1.5, note=f"after request {uri}")
        if not conn.is_open:
            await conn.ensure_open()

    # 6c. A "reply" frame with no outstanding server request (error handling).
    await conn.send(
        {"type": "reply", "key": str(uuid.uuid4()), "payload": {"success": True}},
        note="orphan reply",
    )
    await conn.drain(1.5, note="after orphan reply")
    if not conn.is_open:
        await conn.ensure_open()


async def phase_connect_state(
    client: httpx.AsyncClient,
    conn: DealerConn,
    auth: dict[str, Any],
    spclients: list[str],
    track: dict[str, Any],
) -> None:
    _log.info("══ PHASE 7: documented web-player dealer flows ══")
    token = auth["access_token"]
    spclient = spclients[0] if spclients else "spclient.wg.spotify.com"
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    conn_headers = {**headers, "x-spotify-connection-id": conn.connection_id or ""}

    # 7a. track-playback device registration (classic web player path).
    #     Try both plain Bearer and Bearer+Client-Token auth.
    device_payload = {
        "device": {
            "brand": "spotify",
            "capabilities": {
                "change_volume": True,
                "enable_play_token": True,
                "supports_file_media_type": True,
                "play_token_lost_behavior": "pause",
                "disable_connect": False,
                "audio_podcasts": True,
                "video_playback": True,
                "manifest_formats": [
                    "file_ids_mp3",
                    "file_urls_mp3",
                    "manifest_ids_video",
                    "file_urls_external",
                    "file_ids_mp4",
                    "file_ids_mp4_dual",
                ],
            },
            "device_type": "computer",
            "metadata": {},
            "model": "web_player",
            "name": "DealerProbe",
            "device_id": DEVICE_ID,
            "platform_identifier": "web_player windows 10;desktop",
            "is_group": False,
        },
        "connection_id": conn.connection_id,
        "client_version": "harmony:4.27.1-af7f4f3",
        "volume": 65535,
    }
    for variant, hdrs in (
        ("bearer", headers),
        ("bearer+client-token", {**headers, "Client-Token": auth["client_token"]}),
    ):
        resp = await client.post(
            f"https://{spclient}/track-playback/v1/devices",
            headers=hdrs,
            json=device_payload,
        )
        T.record(
            "http_track_playback_devices",
            {"auth_variant": variant, "status": resp.status_code, "body": resp.text[:800]},
            note="register fake web-player device",
        )
    await conn.drain(2.0, note="after track-playback registration")

    # 7b. notifications subscription (pushes arrive over dealer).
    resp = await client.put(
        "https://api.spotify.com/v1/me/notifications/user",
        headers=headers,
        params={"connection_id": conn.connection_id or ""},
    )
    T.record(
        "http_notifications_sub",
        {"status": resp.status_code, "body": resp.text[:400]},
        note="subscribe user notifications on this dealer connection",
    )
    await conn.drain(2.0, note="after notifications subscribe")

    # 7c. connect-state hobs registration with can_be_player=True.
    #     Variants: JSON (spotivents), JSON+Client-Token, JSON+query-param,
    #     and application/protobuf (librespot native shape).
    capabilities = {
        "can_be_player": True,
        "gaia_eq_connect_id": True,
        "supports_logout": True,
        "is_observable": True,
        "supported_types": [
            "audio/track",
            "audio/episode",
            "video/episode",
            "mixed/episode",
        ],
        "command_acks": True,
        "is_controllable": True,
        "supports_external_episodes": True,
        "supports_command_request": True,
        "supports_set_options_command": True,
        "supports_hifi": {"device_supported": True},
        "needs_full_player_state": True,
        "hidden": True,
    }
    json_payload = {
        "member_type": "CONNECT_STATE",
        "device": {"device_info": {"capabilities": capabilities}},
    }
    ct_headers = {**conn_headers, "Client-Token": auth["client_token"]}

    def _protobuf_body() -> bytes:
        from librespot.proto import Connect_pb2 as Connect

        return Connect.PutStateRequest(
            device=Connect.Device(
                device_info=Connect.DeviceInfo(
                    can_play=True,
                    device_id=DEVICE_ID,
                    device_type=Connect.DeviceType.COMPUTER,
                    name="DealerProbe",
                    capabilities=Connect.Capabilities(
                        can_be_player=True,
                        command_acks=True,
                        is_controllable=True,
                        is_observable=True,
                        gaia_eq_connect_id=True,
                        needs_full_player_state=False,
                        supported_types=["audio/episode", "audio/track"],
                        supports_command_request=True,
                        supports_gzip_pushes=True,
                        supports_logout=True,
                        supports_playlist_v2=True,
                        supports_transfer_command=True,
                        volume_steps=64,
                    ),
                ),
            ),
            member_type=Connect.MemberType.CONNECT_STATE,
        ).SerializeToString()

    attempts = [
        (
            "json+client-token",
            f"https://{spclient}/connect-state/v1/devices/hobs_{DEVICE_ID}",
            {**ct_headers, "Content-Type": "application/json"},
            json_payload,
        ),
        (
            "json+webplayer-app-headers",
            f"https://{spclient}/connect-state/v1/devices/hobs_{DEVICE_ID}",
            {
                **ct_headers,
                "Content-Type": "application/json",
                "spotify-app-version": "1.2.63.359.g97afb9d5",
                "app-platform": "WebPlayer;browser: chrome;os: windows",
            },
            json_payload,
        ),
        (
            "json+query-param",
            f"https://{spclient}/connect-state/v1/devices/hobs_{DEVICE_ID}"
            f"?connection_id={conn.connection_id}",
            {**headers, "Content-Type": "application/json"},
            json_payload,
        ),
        (
            "protobuf+client-token",
            f"https://{spclient}/connect-state/v1/devices/hobs_{DEVICE_ID}",
            {
                **ct_headers,
                "Content-Type": "application/protobuf",
                "Accept": "application/protobuf",
            },
            None,  # filled below (bytes)
        ),
        (
            "json_spotivents_wg",
            f"https://spclient.wg.spotify.com/connect-state/v1/devices/hobs_{DEVICE_ID}",
            {**ct_headers, "Content-Type": "application/json"},
            json_payload,
        ),
    ]
    cluster: dict[str, Any] | None = None
    for variant_name, url, hdrs, payload in attempts:
        body = _protobuf_body() if payload is None else None
        resp = await client.request(
            "PUT",
            url,
            headers=hdrs,
            json=payload if payload is not None else None,
            content=body,
        )
        T.record(
            "http_connect_state_hobs",
            {"variant": variant_name, "status": resp.status_code, "body": resp.text[:2500]},
            note="hobs registration returns current cluster",
        )
        if resp.status_code == 200:
            try:
                cluster = resp.json()
            except json.JSONDecodeError:
                cluster = {"_non_json_bytes": len(resp.content)}
            break
        await conn.drain(1.0, note=f"after hobs {variant_name}")
    await conn.drain(3.0, note="after hobs registration (cluster push expected)")

    cluster_device_key = None
    if cluster is not None:
        devices = cluster.get("devices") or {}
        cluster_device_key = next((k for k in devices if DEVICE_ID in k), None)
        T.record(
            "cluster_devices",
            {
                "devices": list(devices.keys()),
                "ours": cluster_device_key,
                "active": cluster.get("active_device_id"),
            },
        )

    # 7d. play command addressed to our own fake player device.  A real player
    # device would receive a dealer "request" frame with the play command —
    # capture exactly what a free account gets told.
    target = cluster_device_key or f"hobs_{DEVICE_ID}"
    play_cmd = {
        "command": {
            "endpoint": "play",
            "context": {
                "uri": track["track_uri"],
                "url": f"context://{track['track_uri']}",
                "metadata": {},
            },
            "play_origin": {"feature_identifier": "harmony", "feature_version": "4.27.1-af7f4f3"},
            "options": {
                "license": "on-demand",
                "skip_to": {"track_index": 0},
                "player_options_override": {},
            },
        }
    }
    resp = await client.post(
        f"https://{spclient}/connect-state/v1/player/command/from/hobs_{DEVICE_ID}/to/{target}",
        headers=headers,
        json=play_cmd,
    )
    T.record(
        "http_play_command",
        {"status": resp.status_code, "body": resp.text[:1500], "target": target},
        note="play free-tier track to own fake device",
    )
    await conn.drain(6.0, note="after play command (player/command request expected)")

    # 7e. current cluster snapshot.
    resp = await client.get(f"https://{spclient}/connect-state/v1/", headers=conn_headers)
    T.record(
        "http_connect_state_get",
        {"status": resp.status_code, "body": resp.text[:1500]},
        note="cluster snapshot",
    )


async def phase_http_key_reference(
    client: httpx.AsyncClient, auth: dict[str, Any], spclients: list[str], track: dict[str, Any]
) -> None:
    """Reference: HTTP/AP key endpoints the web player/cosmos actually exposes."""
    _log.info("══ PHASE 8: HTTP key-endpoint reference probes ══")
    token = auth["access_token"]
    fid = track["files"][0]["file_id_hex"] if track["files"] else None
    gid_hex = track["gid_hex"]
    headers = {"Authorization": f"Bearer {token}"}
    full_headers = {**headers, "Client-Token": auth["client_token"]}
    spclient = spclients[0] if spclients else "spclient.wg.spotify.com"

    # 8a. keymaster HTTP bridge (mercury-over-HTTP).
    resp = await client.get(
        f"https://{spclient}/keymaster/token/authenticated",
        headers=headers,
        params={
            "scope": "streaming",
            "client_id": KEYMASTER_CLIENT_ID,
            "device_id": DEVICE_ID,
        },
    )
    T.record(
        "http_keymaster_token",
        {"status": resp.status_code, "body": resp.text[:600]},
        note="hm://keymaster over HTTP bridge",
    )

    # 8b. Mercury/AP channel reference: keymaster scoped token + audio key.
    def _mercury_probes() -> dict[str, Any]:
        out: dict[str, Any] = {}
        from app.services.spotify_stream import AudioKeyError, _manager

        account_key = _manager._map_profile_to_account(4, token)
        with _manager._lock_for(account_key):
            session = _manager._open_or_get_session(4, account_key, token)
            try:
                scoped = session.tokens().get("streaming")
                out["keymaster_streaming_token"] = {
                    "ok": True,
                    "len": len(scoped),
                    "head": scoped[:24],
                }
            except Exception as exc:  # noqa: BLE001
                out["keymaster_streaming_token"] = {"ok": False, "error": repr(exc)}
            if fid:
                try:
                    key = session.audio_key().get_audio_key(
                        bytes.fromhex(gid_hex), bytes.fromhex(fid)
                    )
                    out["mercury_audio_key"] = {"ok": True, "key_hex": key.hex()}
                except AudioKeyError as exc:
                    out["mercury_audio_key"] = {"ok": False, "error_code": exc.code}
                except Exception as exc:  # noqa: BLE001
                    out["mercury_audio_key"] = {"ok": False, "error": repr(exc)}
        return out

    try:
        T.record("mercury_key_probes", await asyncio.to_thread(_mercury_probes))
    except Exception as exc:  # noqa: BLE001
        T.record("mercury_key_probes", {"error": repr(exc)})

    if fid:
        # 8c. playplay HTTP (existing codebase path) — free-account key source.
        from app.services.spotify_playplay import fetch_playplay_key, try_unplayplay

        obf = await asyncio.to_thread(fetch_playplay_key, token, fid)
        T.record(
            "http_playplay_key",
            {"file_id": fid, "obfuscated_key_hex": obf.hex() if obf else None},
            note="playplay v1 key endpoint",
        )
        if obf:
            real = await asyncio.to_thread(try_unplayplay, obf, fid)
            T.record(
                "playplay_deobfuscate",
                {"ok": real is not None, "key_hex": real.hex() if real else None},
                note="unplayplay local deobfuscation",
            )

        # 8d. storage-resolve v1 + v2.
        resp = await client.get(
            f"https://{spclient}/storage-resolve/files/audio/interactive/{fid}",
            headers=full_headers,
        )
        T.record(
            "http_storage_resolve_v1",
            {"status": resp.status_code, "bytes": len(resp.content), "body_hex_head": resp.content[:120].hex()},
        )
        resp = await client.get(
            f"https://{spclient}/storage-resolve/v2/files/audio/interactive/ogg_96/{fid}",
            headers=full_headers,
        )
        T.record(
            "http_storage_resolve_v2",
            {"status": resp.status_code, "bytes": len(resp.content), "body_head": resp.text[:300]},
            note="spotivents v2 pattern",
        )

    if fid is None:
        # No real file_id obtainable (AP login is rejected) — still exercise
        # playplay / storage-resolve with a dummy id to capture the status
        # contract of each endpoint for a free-account token.
        dummy_fid = "0" * 40
        from app.services.spotify_playplay import fetch_playplay_key

        obf = await asyncio.to_thread(fetch_playplay_key, token, dummy_fid)
        T.record(
            "http_playplay_key_dummy",
            {"file_id": dummy_fid, "obfuscated_key_hex": obf.hex() if obf else None},
            note="playplay reachability with dummy file id",
        )
        from app.services.spotify_playplay import _make_playplay_request

        resp = await client.post(
            f"https://{spclient}/playplay/v1/key/{dummy_fid}",
            headers={**headers, "Content-Type": "application/x-protobuf", "Accept": "*/*"},
            content=_make_playplay_request(),
        )
        T.record(
            "http_playplay_raw_status",
            {"status": resp.status_code, "body_hex": resp.content[:60].hex()},
            note="raw playplay POST status for dummy id",
        )
        resp = await client.get(
            f"https://{spclient}/storage-resolve/files/audio/interactive/{dummy_fid}",
            headers=full_headers,
        )
        T.record(
            "http_storage_resolve_v1_dummy",
            {"status": resp.status_code, "bytes": len(resp.content), "body_head": resp.text[:200]},
        )

    # 8e. widevine-license reachability (what the web player's CDM calls).
    for path in ("audio", "video"):
        resp = await client.post(
            f"https://{spclient}/widevine-license/v1/{path}/license",
            headers=full_headers,
            content=b"\x08\x01",  # dummy license request bytes
        )
        T.record(
            f"http_widevine_{path}",
            {"status": resp.status_code, "bytes": len(resp.content), "body_head": resp.text[:200]},
            note="widevine license endpoint reachability",
        )


async def phase_scoped_token_dealer(auth: dict[str, Any], dealer_host: str) -> None:
    """Dealer over a keymaster-scoped ('streaming') token instead of the web token.

    The web player always uses the broad web-player token; native clients use
    scoped keymaster tokens.  Probe whether a scoped dealer session is treated
    differently (extra tolerated frame types, different close codes).
    """
    _log.info("══ PHASE 9: dealer with keymaster-scoped streaming token ══")

    def _scoped_token() -> str | None:
        from app.services.spotify_stream import _manager

        token = auth["access_token"]
        account_key = _manager._map_profile_to_account(4, token)
        with _manager._lock_for(account_key):
            session = _manager._open_or_get_session(4, account_key, token)
            return session.tokens().get("streaming")

    try:
        scoped = await asyncio.to_thread(_scoped_token)
    except Exception as exc:  # noqa: BLE001
        T.record("scoped_dealer", {"error": repr(exc)})
        return
    if not scoped:
        T.record("scoped_dealer", {"error": "no scoped token"})
        return

    conn = DealerConn(scoped, dealer_host)
    try:
        await conn.connect()
    except Exception as exc:  # noqa: BLE001
        T.record("scoped_dealer_connect_failed", {"error": repr(exc)})
        return
    await conn.send({"type": "ping"}, note="scoped heartbeat")
    await conn.drain(2.0, note="scoped expect pong")
    await conn.send(
        {
            "type": "message",
            "uri": "spotify:user:attributes",
            "headers": {"Content-Type": "application/json"},
            "payloads": [{}],
        },
        note="scoped message probe",
    )
    await conn.drain(2.0, note="scoped after message probe")
    await conn.close()


async def run() -> None:
    started = time.time()
    auth = await phase_auth()
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(20.0, connect=10.0),
        headers={"User-Agent": WEB_UA},
        follow_redirects=True,
    ) as client:
        pools = await phase_apresolve(client)
        track = await phase_track_setup(client, auth)

        dealer = (pools.get("dealer") or ["dealer.spotify.com"])[0]
        conn: DealerConn | None = None
        for host in [dealer, "dealer.spotify.com"]:
            try:
                conn = await phase_dealer_baseline(auth, host)
                break
            except Exception as exc:
                T.record("ws_connect_failed", {"host": host, "error": repr(exc)})
        if conn is None:
            raise RuntimeError("Could not connect to any dealer host")

        # Non-destructive flows first: device registration + play command only
        # *receive* dealer traffic; unknown client frames kill the socket.
        await phase_connect_state(client, conn, auth, pools.get("spclient", []), track)
        await phase_http_key_reference(client, auth, pools.get("spclient", []), track)
        await phase_scoped_token_dealer(auth, conn.host)

        # Destructive probes last (each kills the connection; auto-reconnect).
        await phase_raw_commands(conn, track)
        await phase_cosmos_frames(conn, track)
        await conn.close()

    _log.info("Done in %.1fs", time.time() - started)


async def main() -> None:
    try:
        await run()
    finally:
        T.save(REPORT_PATH)


if __name__ == "__main__":
    asyncio.run(main())
