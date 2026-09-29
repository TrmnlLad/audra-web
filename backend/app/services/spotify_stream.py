"""Spotify audio stream resolver using librespot-python sessions.

Manages librespot sessions per profile_id and resolves CDN URLs + audio keys
for Spotify track audio streaming.  ENGINEERED for free accounts: when
get_audio_key() fails for premium formats (320k/160k), falls back to
free-tier format 0 (OGG 96k) automatically.  If Mercury audio key fails
for ALL formats, drops through to the web-player HTTP API using the
access token directly — the same path the browser uses for free accounts.

MONKEY-PATCH: This module replaces AudioKeyManager.get_audio_key() at
import time to fix a shared-class-level callback race condition and add
device-type rotation + HTTP audio key fallback for free accounts.
"""

from __future__ import annotations

import io
import queue
import re
import socket
import struct
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

from librespot.audio.decrypt import AesAudioDecrypt
from librespot.audio import AudioKeyManager
from librespot.core import ApResolver, Session
from librespot.crypto import Packet
from librespot.mercury import RawMercuryRequest
from librespot.metadata import TrackId
from librespot.proto import Authentication_pb2 as Authentication
from librespot.proto import Connect_pb2 as Connect
from librespot.proto import Metadata_pb2 as Metadata
from librespot.proto.StorageResolve_pb2 import StorageResolveResponse

_log: Any = __import__("logging").getLogger(__name__)


# ── Monkey-patch AudioKeyManager ─────────────────────────────────────────
# The stock AudioKeyManager.SyncCallback uses a CLASS-level Queue shared
# across ALL requests — this causes cross-talk when multiple threads fetch
# keys concurrently.  We replace get_audio_key() with a per-call variant.


class AudioKeyError(RuntimeError):
    """Raised when Spotify returns an audio key error with a server code."""

    def __init__(self, code: int, gid: bytes, file_id: bytes) -> None:
        self.code = code
        super().__init__(f"Audio key error, code: {code}")
        self.gid = gid
        self.file_id = file_id


class _PerCallCallback:
    """Per-request callback with its own Queue — no shared class state."""

    def __init__(self) -> None:
        self._q: queue.Queue[tuple[int, bytes] | tuple[None, int]] = queue.Queue()

    def key(self, k: bytes) -> None:
        self._q.put((0, k))

    def error(self, code: int) -> None:
        _log.debug("Audio key error code %d (per-call callback)", code)
        self._q.put((code, None))

    def wait(self, timeout: float, gid: bytes, file_id: bytes) -> bytes:
        try:
            code_or_zero, result = self._q.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError("Audio key response timed out") from None
        if result is None:
            raise AudioKeyError(code_or_zero, gid, file_id)
        return result


def _patched_get_audio_key(
    self: AudioKeyManager,
    gid: bytes,
    file_id: bytes,
    retry: bool = True,
) -> bytes:
    """Replacement for AudioKeyManager.get_audio_key().

    Fixes:
      1. Per-call Queue instead of shared SyncCallback.__reference.
      2. Register callback BEFORE send (no race).
      3. Cleanup in ``finally``.
      4. Raises AudioKeyError with server error code.
    """
    # pylint: disable=protected-access
    seq: int
    with self._AudioKeyManager__seq_holder_lock:
        seq = self._AudioKeyManager__seq_holder
        self._AudioKeyManager__seq_holder += 1

    cb = _PerCallCallback()
    self._AudioKeyManager__callbacks[seq] = cb
    try:
        out = io.BytesIO()
        out.write(file_id)
        out.write(gid)
        out.write(struct.pack(">i", seq))
        out.write(self._AudioKeyManager__zero_short)
        self._AudioKeyManager__session.send(Packet.Type.request_key, out.getvalue())

        return cb.wait(
            timeout=AudioKeyManager.audio_key_request_timeout, gid=gid, file_id=file_id
        )
    except (AudioKeyError, TimeoutError) as exc:
        if retry and isinstance(exc, TimeoutError):
            return self.get_audio_key(gid, file_id, False)
        if isinstance(exc, AudioKeyError):
            raise  # let AudioKeyError propagate to format-fallback chain
        raise  # reraise TimeoutError on final attempt
    finally:
        self._AudioKeyManager__callbacks.pop(seq, None)


# Apply the monkey-patch at module load time
AudioKeyManager.get_audio_key = _patched_get_audio_key
_log.info("AudioKeyManager.get_audio_key monkey-patched (per-call callbacks)")


# ── Device-type rotation ──────────────────────────────────────────────────
# Different Spotify device types may have different audio-key authorization
# policies.  We rotate through these when a session is created.

_DEVICE_TYPE_ROTATION = [
    Connect.DeviceType.SPEAKER,
    Connect.DeviceType.AUDIO_DONGLE,
    Connect.DeviceType.TV,
    Connect.DeviceType.COMPUTER,
    Connect.DeviceType.SMARTPHONE,
    Connect.DeviceType.TABLET,
    Connect.DeviceType.CAST_AUDIO,
    Connect.DeviceType.AUTOMOBILE,
    Connect.DeviceType.CAST_VIDEO,
    Connect.DeviceType.AVR,
    Connect.DeviceType.STB,
    Connect.DeviceType.GAME_CONSOLE,
    Connect.DeviceType.SMARTWATCH,
    Connect.DeviceType.CHROMEBOOK,
    Connect.DeviceType.UNKNOWN_SPOTIFY,
    Connect.DeviceType.CAR_THING,
    Connect.DeviceType.OBSERVER,
    Connect.DeviceType.HOME_THING,
]

_device_type_index: int = 0
_device_type_lock = threading.Lock()


def _next_device_type() -> Connect.DeviceType:
    global _device_type_index
    with _device_type_lock:
        dt = _DEVICE_TYPE_ROTATION[_device_type_index % len(_DEVICE_TYPE_ROTATION)]
        _device_type_index += 1
        return dt


_FORMAT_PREFERENCE = [9, 8, 2, 1, 0]

SESSION_TIMEOUT_SEC = 30.0
KEY_TIMEOUT_SEC = 15.0

# Web-player HTTP API endpoints used as fallback for free accounts
# when Mercury audio key exchange fails for ALL formats.
_WEB_API_SPCLIENT = "https://spclient.wg.spotify.com"
_WEB_API_TIMEOUT = 15.0


@dataclass
class SpotifyStream:
    cdn_url: str
    audio_key: bytes
    file_id_hex: str
    gid_hex: str
    format: int
    container: str = "ogg"
    duration: int = 0


def _format_container(fmt: int) -> str:
    if fmt in (0, 1, 2):
        return "ogg"
    if fmt in (3, 4, 5, 6, 7):
        return "mp3"
    if fmt in (8, 9):
        return "m4a"
    if fmt in (16, 22):
        return "flac"
    return "ogg"


def _try_playplay_key(access_token: str, file_id_hex: str) -> bytes | None:
    """Fetch + deobfuscate a Playplay audio key (free-account DRM).

    Returns the raw AES-128-CTR key or None if Playplay is unavailable
    or deobfuscation fails.
    """
    from app.services.spotify_playplay import (
        fetch_playplay_key,
        deobfuscate_playplay_key,
        try_unplayplay,
    )

    obfuscated = fetch_playplay_key(access_token, file_id_hex)
    if obfuscated is None:
        return None

    key = deobfuscate_playplay_key(obfuscated, file_id_hex)
    if key is not None:
        return key

    key = try_unplayplay(obfuscated, file_id_hex)
    if key is not None:
        return key

    _log.warning(
        "Playplay obfuscated key obtained but no deobfuscator available "
        "for file %s. Install the playplay binary or a compatible "
        "Spotify.dll for unplayplay.",
        file_id_hex[:12],
    )
    return None


class SpotifySessionManager:
    """Manages librespot sessions per Spotify account (canonical username).

    Multiple Audra profiles sharing one sp_dc must reuse a single librespot
    session — otherwise Spotify kicks the older connection.
    Sessions are created on demand and reused.
    """

    def __init__(self) -> None:
        self._sessions: dict[str, Session] = {}
        self._stored_creds: dict[str, Authentication.LoginCredentials] = {}
        self._preferred_ap: dict[str, str] = {}
        self._profile_account: dict[int, str] = {}
        self._thread_pool = ThreadPoolExecutor(max_workers=1)
        self._reentry_locks: dict[str, Any] = {}

    @staticmethod
    def _account_key(stored: Authentication.LoginCredentials) -> str:
        username = (stored.username or "").strip()
        if username:
            return username
        return stored.auth_data.hex()[:32]

    def _lock_for(self, account_key: str) -> Any:
        if account_key not in self._reentry_locks:
            self._reentry_locks[account_key] = __import__("threading").RLock()
        return self._reentry_locks[account_key]

    @staticmethod
    def _sleep_session_teardown() -> None:
        time.sleep(0.5)

    def _close_session_obj(self, session: Session | None) -> None:
        if session is None:
            return
        try:
            session.close()
        except Exception:
            pass
        self._sleep_session_teardown()

    @staticmethod
    def _rotated_device_type() -> Connect.DeviceType:
        """Return next device type in rotation for session creation."""
        return _next_device_type()

    def _open_session(
        self,
        ap_addr: str,
        cred: Authentication.LoginCredentials,
        device_type: Connect.DeviceType | None = None,
    ) -> Session:
        conf = Session.Configuration.Builder().build()
        dt = device_type if device_type is not None else self._rotated_device_type()
        session = Session(
            Session.Inner(
                dt,
                "audra",
                "en",
                conf,
                None,
            ),
            ap_addr,
        )
        _log.debug(
            "Opening librespot session with device_type=%s", Connect.DeviceType.Name(dt)
        )
        session.connect()
        session.authenticate(cred)
        time.sleep(0.25)
        if not session.is_valid():
            raise RuntimeError("Session invalid after authenticate")
        return session

    def _try_audio_key_http(
        self, access_token: str, gid: bytes, file_id: bytes
    ) -> bytes | None:
        """Attempt to fetch an audio key via HTTP as a Mercury fallback.

        Tries:
          1. /audio-keys/v1/{gid}/{file_id}
          2. /audio-keys/v1/{file_id}
          3. Playplay DRM endpoint (free-account path)
        """
        import httpx as _httpx

        gid_hex = gid.hex()
        file_id_hex = file_id.hex()
        headers = {
            "Authorization": f"Bearer {access_token}",
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            ),
            "Accept": "application/json",
        }
        endpoints = [
            f"/audio-keys/v1/{gid_hex}/{file_id_hex}",
            f"/audio-keys/v1/{file_id_hex}",
        ]
        for ep in endpoints:
            try:
                with _httpx.Client(timeout=10.0) as client:
                    resp = client.get(
                        f"{_WEB_API_SPCLIENT}{ep}",
                        headers=headers,
                    )
                    if resp.status_code == 200:
                        data = (
                            resp.json()
                            if resp.headers.get("content-type", "").startswith(
                                "application/json"
                            )
                            else resp.content
                        )
                        if isinstance(data, dict) and "key" in data:
                            key = bytes.fromhex(data["key"])
                            if len(key) == 16:
                                return key
                        elif isinstance(data, (bytes, bytearray)) and len(data) == 16:
                            return bytes(data)
                    _log.debug("HTTP audio-key %s returned %d", ep, resp.status_code)
            except Exception as exc:
                _log.debug("HTTP audio-key %s failed: %s", ep, exc)

        key = _try_playplay_key(access_token, file_id_hex)
        if key is not None:
            return key

        return None

    def _bootstrap_stored_cred(
        self, access_token: str, aps: list[str]
    ) -> tuple[Authentication.LoginCredentials, str]:
        token_cred = Authentication.LoginCredentials(
            typ=Authentication.AUTHENTICATION_SPOTIFY_TOKEN,
            auth_data=access_token.encode("utf-8"),
        )
        last_err: Exception | None = None
        for ap_addr in aps:
            host, port_str = ap_addr.split(":")
            try:
                probe = socket.socket()
                probe.settimeout(5)
                probe.connect((host, int(port_str)))
                probe.close()
            except OSError as exc:
                last_err = exc
                continue
            bootstrap: Session | None = None
            try:
                bootstrap = self._open_session(ap_addr, token_cred)
                welcome = bootstrap.ap_welcome()
                if welcome is None or not welcome.reusable_auth_credentials:
                    raise RuntimeError("Token auth returned no reusable credentials")
                stored = Authentication.LoginCredentials(
                    typ=welcome.reusable_auth_credentials_type,
                    username=welcome.canonical_username,
                    auth_data=welcome.reusable_auth_credentials,
                )
                return stored, ap_addr
            except Exception as exc:
                last_err = exc
                self._close_session_obj(bootstrap)
                continue
        raise RuntimeError(f"Spotify bootstrap failed: {last_err}") from last_err

    def _map_profile_to_account(self, profile_id: int, access_token: str) -> str:
        existing = self._profile_account.get(profile_id)
        if existing:
            return existing
        with self._lock_for(f"map:{profile_id}"):
            existing = self._profile_account.get(profile_id)
            if existing:
                return existing
            aps = ApResolver.request("accesspoint")["accesspoint"]
            stored, preferred_ap = self._bootstrap_stored_cred(access_token, aps)
            account_key = self._account_key(stored)
            self._profile_account[profile_id] = account_key
            self._stored_creds.setdefault(account_key, stored)
            self._preferred_ap.setdefault(account_key, preferred_ap)
            return account_key

    def _open_or_get_session(
        self, profile_id: int, account_key: str, access_token: str
    ) -> Session:
        session = self._sessions.get(account_key)
        if session is not None and session.is_valid():
            return session
        self._close_session_obj(session)
        self._sessions.pop(account_key, None)
        stored = self._stored_creds.get(account_key)
        aps = ApResolver.request("accesspoint")["accesspoint"]
        last_err: Exception | None = None
        for _ in range(2):
            if stored is None:
                stored, preferred_ap = self._bootstrap_stored_cred(access_token, aps)
                account_key = self._account_key(stored)
                self._profile_account[profile_id] = account_key
                self._stored_creds[account_key] = stored
                self._preferred_ap[account_key] = preferred_ap
            ap_order = [self._preferred_ap.get(account_key, "")]
            ap_order = [a for a in ap_order if a] + [
                a for a in aps if a != self._preferred_ap.get(account_key)
            ]
            for ap_addr in ap_order:
                host, port_str = ap_addr.split(":")
                probe = socket.socket()
                try:
                    probe.settimeout(5)
                    probe.connect((host, int(port_str)))
                except OSError as exc:
                    last_err = exc
                    continue
                finally:
                    probe.close()
                opened: Session | None = None
                try:
                    opened = self._open_session(ap_addr, stored)
                    self._sessions[account_key] = opened
                    _log.info(
                        "Created Spotify session for account %s (profile %s) via %s",
                        account_key,
                        profile_id,
                        ap_addr,
                    )
                    return opened
                except Exception as exc:
                    last_err = exc
                    self._close_session_obj(opened)
                    stored = None
                    self._stored_creds.pop(account_key, None)
                    self._preferred_ap.pop(account_key, None)
            time.sleep(1.0)
        raise RuntimeError(f"Cannot connect to Spotify AP: {last_err}") from last_err

    def _open_token_session(
        self, access_token: str, device_type: Connect.DeviceType | None = None
    ) -> Session:
        """Open a fresh librespot session using the Bearer token directly.

        Unlike _open_or_get_session which uses reusable stored credentials,
        this creates a brand-new token-authenticated session. Some free
        accounts can get Mercury audio keys through token-authenticated
        sessions even when stored-credential sessions return error code 1.
        """
        token_cred = Authentication.LoginCredentials(
            typ=Authentication.AUTHENTICATION_SPOTIFY_TOKEN,
            auth_data=access_token.encode("utf-8"),
        )
        aps = ApResolver.request("accesspoint")["accesspoint"]
        last_err: Exception | None = None
        for ap_addr in aps:
            host, port_str = ap_addr.split(":")
            try:
                probe = socket.socket()
                probe.settimeout(5)
                probe.connect((host, int(port_str)))
                probe.close()
            except OSError as exc:
                last_err = exc
                continue
            try:
                return self._open_session(ap_addr, token_cred, device_type)
            except Exception as exc:
                last_err = exc
                self._close_session_obj(None)
                continue
        raise RuntimeError(
            f"Cannot open token session for any AP: {last_err}"
        ) from last_err

    @staticmethod
    def _resolve_via_web_player(
        meta: Metadata.Track, access_token: str
    ) -> SpotifyStream | None:
        """HTTP API fallback for free accounts when Mercury audio keys fail.

        The Spotify web player for free accounts uses HTTP (not Mercury) to
        resolve CDN URLs.  This calls the same spclient endpoint with the
        Bearer token — which may return non-encrypted streams or streams at
        free-tier quality that don't need an audio key.
        """
        import httpx as _httpx

        audio_files: list[Any] = list(meta.file)
        for alt in meta.alternative:
            audio_files.extend(alt.file)

        gid_hex = meta.gid.hex() if meta.gid else ""
        access_token_ = access_token
        headers = {
            "Authorization": f"Bearer {access_token_}",
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            ),
            "Accept": "application/protobuf",
        }

        for fmt in (0, 1, 2):  # try free-tier first, then premium
            af = next((f for f in audio_files if int(f.format) == fmt), None)
            if af is None:
                continue
            file_id_hex = af.file_id.hex()
            try:
                with _httpx.Client(timeout=_WEB_API_TIMEOUT) as client:
                    resp = client.get(
                        f"{_WEB_API_SPCLIENT}"
                        f"/storage-resolve/files/audio/interactive/{file_id_hex}",
                        headers=headers,
                    )
                    if resp.status_code != 200:
                        _log.debug(
                            "Web API storage-resolve HTTP %d for format %d",
                            resp.status_code,
                            fmt,
                        )
                        continue
                    sr = StorageResolveResponse()
                    sr.ParseFromString(resp.content)
                    if not sr.cdnurl:
                        continue
                    _log.info(
                        "Resolved %s via web-player HTTP API format %d [FREE TIER]",
                        file_id_hex,
                        fmt,
                    )
                    return SpotifyStream(
                        cdn_url=str(sr.cdnurl[0]),
                        audio_key=b"",  # web-player may return unencrypted
                        file_id_hex=file_id_hex,
                        gid_hex=gid_hex,
                        format=fmt,
                        container=_format_container(fmt),
                        duration=meta.duration,
                    )
            except Exception as exc:
                _log.debug(
                    "Web API fallback format %d failed: %s",
                    fmt,
                    exc,
                )
                continue
        return None

    @staticmethod
    def _resolve_via_head_files(
        meta: Metadata.Track, access_token: str
    ) -> SpotifyStream | None:
        """Head-files HTTP fallback for free accounts.

        The heads-fa.spotify.com/head/{file_id} endpoint returns the first
        128KB of the audio file UNENCRYPTED (no AES-CTR).  This is the same
        OggS data that the CDN serves encrypted, but without the need for
        an audio key.  Limited to the first ~128KB (~6-8s at 160kbps).
        """
        import httpx as _httpx

        audio_files: list[Any] = list(meta.file)
        for alt in meta.alternative:
            audio_files.extend(alt.file)

        gid_hex = meta.gid.hex() if meta.gid else ""
        headers = {
            "Authorization": f"Bearer {access_token}",
            "Accept": "*/*",
        }

        for fmt in (0, 1, 2):  # OGG formats only (head files don't serve MP4)
            af = next((f for f in audio_files if int(f.format) == fmt), None)
            if af is None:
                continue
            file_id_hex = af.file_id.hex()
            url = f"http://heads-fa.spotify.com/head/{file_id_hex}"
            try:
                with _httpx.Client(timeout=10.0) as client:
                    resp = client.get(url, headers=headers, follow_redirects=True)
                    if resp.status_code == 200 and resp.content[:4] == b"OggS":
                        _log.info(
                            "Resolved %s via head-files format %d [UNENCRYPTED %d bytes]",
                            file_id_hex[:12],
                            fmt,
                            len(resp.content),
                        )
                        return SpotifyStream(
                            cdn_url=url,
                            audio_key=b"",  # head files are unencrypted
                            file_id_hex=file_id_hex,
                            gid_hex=gid_hex,
                            format=fmt,
                            container=_format_container(fmt),
                            duration=meta.duration,
                        )
            except Exception as exc:
                _log.debug("Head-files format %d failed: %s", fmt, exc)
                continue
        return None

    @staticmethod
    def _try_any_key(
        audio_files: list[Any],
        meta: Metadata.Track,
        session: Session,
    ) -> bytes | None:
        """Last-ditch: try get_audio_key on ANY available format."""
        for af in audio_files:
            try:
                return session.audio_key().get_audio_key(meta.gid, af.file_id)
            except Exception:
                continue
        return None

    def resolve(
        self, profile_id: int, spotify_track_id: str, access_token: str
    ) -> SpotifyStream | None:
        account_key = self._map_profile_to_account(profile_id, access_token)
        with self._lock_for(account_key):
            # Outer loop: device type rotation.  Each iteration tears down
            # the session so the next _open_session() picks a new device type.
            max_dt_rotations = len(_DEVICE_TYPE_ROTATION) * 2
            for dt_attempt in range(max_dt_rotations):
                # Inner loop: session retry (connection-level errors).
                for retry_attempt in range(2):
                    try:
                        session = self._open_or_get_session(
                            profile_id, account_key, access_token
                        )
                        # 1. Try Mercury with format fallback (2→1→0)
                        stream = self._resolve_one(session, spotify_track_id)
                        if stream is not None:
                            return stream

                        # 2. Mercury returned None for ALL formats.
                        #    Try fallback strategies.
                        track = TrackId.from_base62(spotify_track_id)
                        meta = self._get_mercury_track_meta(session, track)
                        if meta is not None:
                            # 2a. Try HTTP audio key endpoint as Mercury fallback
                            audio_files = self._collect_audio_files(meta)
                            for af in audio_files[:3]:
                                fmt = int(af.format) if af.format is not None else -1
                                http_key = self._try_audio_key_http(
                                    access_token, meta.gid, af.file_id
                                )
                                if http_key is not None:
                                    file_id_hex = af.file_id.hex()
                                    resp = session.api().send(
                                        "GET",
                                        f"/storage-resolve/files/audio/interactive/{file_id_hex}",
                                        None,
                                        None,
                                    )
                                    sr = StorageResolveResponse()
                                    sr.ParseFromString(resp.content)
                                    if sr.cdnurl:
                                        _log.info(
                                            "Resolved %s via HTTP audio-key format %d",
                                            spotify_track_id,
                                            fmt,
                                        )
                                        return SpotifyStream(
                                            cdn_url=sr.cdnurl[0],
                                            audio_key=http_key,
                                            file_id_hex=file_id_hex,
                                            gid_hex=meta.gid.hex() if meta.gid else "",
                                            format=fmt,
                                            container=_format_container(fmt),
                                            duration=meta.duration,
                                        )

                            # 2b. Web-player storage-resolve (may return unencrypted)
                            web = self._resolve_via_web_player(meta, access_token)
                            if web is not None:
                                return web

                            # 2c. Head-files (unencrypted OggS, first 128KB)
                            head = self._resolve_via_head_files(meta, access_token)
                            if head is not None:
                                return head

                            # 2d. Last-ditch: try ANY format via Mercury
                            any_key = self._try_any_key(audio_files, meta, session)
                            if any_key is not None:
                                af = audio_files[0]
                                file_id_hex = af.file_id.hex()
                                resp = session.api().send(
                                    "GET",
                                    f"/storage-resolve/files/audio/interactive/{file_id_hex}",
                                    None,
                                    None,
                                )
                                sr = StorageResolveResponse()
                                sr.ParseFromString(resp.content)
                                if sr.cdnurl:
                                    fmt = (
                                        int(af.format) if af.format is not None else -1
                                    )
                                    return SpotifyStream(
                                        cdn_url=sr.cdnurl[0],
                                        audio_key=any_key,
                                        file_id_hex=file_id_hex,
                                        gid_hex=meta.gid.hex() if meta.gid else "",
                                        format=fmt,
                                        container=_format_container(fmt),
                                        duration=meta.duration,
                                    )

                        # 3. Everything with this device type failed.
                        #    Break to outer loop to rotate device type.
                        _log.info(
                            "Device type attempt %d/%d exhausted for %s",
                            dt_attempt + 1,
                            max_dt_rotations,
                            account_key,
                        )
                        break  # break retry loop → outer loop rotates device type

                    except (
                        ConnectionError,
                        TimeoutError,
                        OSError,
                        RuntimeError,
                        ValueError,
                    ) as exc:
                        if retry_attempt == 0:
                            _log.warning(
                                "Session error for profile %s (account %s) track %s, retrying: %r",
                                profile_id,
                                account_key,
                                spotify_track_id,
                                exc,
                            )
                            self._close_account_session(account_key)
                            continue
                        _log.error(
                            "Session error for profile %s after retry: %r",
                            profile_id,
                            exc,
                        )
                        # Break to outer loop — maybe different device type helps
                        break

                # Tear down session so next iteration picks a new device type
                self._close_account_session(account_key)

            # ── Token-direct session fallback ──────────────────────────────
            # Stored-credential sessions all failed.  Try sessions
            # authenticated directly with the Bearer token
            # (AUTHENTICATION_SPOTIFY_TOKEN) — some free accounts can get
            # Mercury audio keys through token-authenticated sessions.
            _log.info(
                "All device-type rotations exhausted for %s; trying token-direct sessions",
                spotify_track_id,
            )
            for dt in _DEVICE_TYPE_ROTATION[:4]:
                try:
                    t_session = self._open_token_session(access_token, dt)
                except Exception as exc:
                    _log.debug(
                        "Token session %s failed: %s", Connect.DeviceType.Name(dt), exc
                    )
                    continue
                try:
                    stream = self._resolve_one(t_session, spotify_track_id)
                    if stream is not None:
                        _log.info(
                            "Resolved via token-direct session with device %s",
                            Connect.DeviceType.Name(dt),
                        )
                        return stream
                except Exception:
                    pass
                finally:
                    self._close_session_obj(t_session)
                # Also try fallback strategies with this token session
                track = TrackId.from_base62(spotify_track_id)
                meta = self._get_mercury_track_meta(t_session, track)
                if meta is not None:
                    web = self._resolve_via_web_player(meta, access_token)
                    if web is not None:
                        _log.info(
                            "Resolved via token-direct web-player fallback (device %s)",
                            Connect.DeviceType.Name(dt),
                        )
                        return web

            return None

    @staticmethod
    def _get_mercury_track_meta(
        session: Session, track: TrackId
    ) -> Metadata.Track | None:
        meta: Metadata.Track | None = None
        try:
            req = RawMercuryRequest.get(track.to_mercury_uri())
            resp = session.mercury().send_sync(req)
            if resp.status_code == 200:
                meta = Metadata.Track()
                meta.ParseFromString(resp.payload)
        except Exception as exc:
            _log.debug("Mercury metadata failed: %s", exc)
        if meta is None:
            try:
                meta = session.api().get_metadata_4_track(track)
            except Exception as exc:
                _log.debug("Extended-metadata fallback failed: %s", exc)
        return meta

    def _collect_audio_files(self, meta: Metadata.Track) -> list[Any]:
        files = list(meta.file)
        for alt in meta.alternative:
            files.extend(alt.file)
        return files

    def _resolve_one(
        self, session: Session, spotify_track_id: str
    ) -> SpotifyStream | None:
        """Inner resolution — called from :meth:`resolve` with retry guard.

        Engineered for free accounts: tries premium formats first (2=320k,
        1=160k), catches the "Audio key error, code: 1" that free accounts
        get, and falls back to format 0 (OGG 96k — the free-tier quality).
        If Mercury audio keys fail for ALL formats, returns None so the
        caller can try the web-player HTTP API fallback.
        """
        track = TrackId.from_base62(spotify_track_id)
        meta = self._get_mercury_track_meta(session, track)
        if meta is None:
            raise ConnectionError(
                f"Could not get metadata for track {spotify_track_id}"
            )

        audio_files = self._collect_audio_files(meta)
        gid_hex = meta.gid.hex() if meta.gid else ""

        # ── Format fallback ladder ──────────────────────────────────────
        # Premium formats first, then free-tier quality.
        # Free accounts get "Audio key error, code: 1" for formats 2 and 1,
        # but format 0 (OGG Vorbis 96kbps) should work — same as web player.
        for fmt in (2, 1, 0):  # 320k → 160k → 96k (free tier)
            af = next((f for f in audio_files if int(f.format) == fmt), None)
            if af is None:
                continue

            file_id_hex = af.file_id.hex()
            try:
                start = time.monotonic()
                key = session.audio_key().get_audio_key(meta.gid, af.file_id)
                _log.debug(
                    "Audio key for %s format %d: %.1fms",
                    spotify_track_id,
                    fmt,
                    (time.monotonic() - start) * 1000,
                )
            except Exception as exc:
                err_str = str(exc)
                _log.debug(
                    "Audio key format %d failed for %s (free account?): %s",
                    fmt,
                    spotify_track_id,
                    err_str[:120],
                )
                continue

            resp = session.api().send(
                "GET",
                f"/storage-resolve/files/audio/interactive/{file_id_hex}",
                None,
                None,
            )
            sr = StorageResolveResponse()
            sr.ParseFromString(resp.content)
            if not sr.cdnurl:
                _log.debug("No CDN URLs for format %d track %s", fmt, spotify_track_id)
                continue

            cdn_url = sr.cdnurl[0]
            _log.info(
                "Resolved %s via format %d (%s)%s",
                spotify_track_id,
                fmt,
                _format_container(fmt),
                " [FREE TIER]" if fmt == 0 else "",
            )
            return SpotifyStream(
                cdn_url=cdn_url,
                audio_key=key,
                file_id_hex=file_id_hex,
                gid_hex=gid_hex,
                format=fmt,
                container=_format_container(fmt),
                duration=meta.duration,
            )

        _log.warning(
            "All Mercury audio key formats failed for %s — free account needs HTTP fallback",
            spotify_track_id,
        )
        return None

    def fetch_metadata(
        self, profile_id: int, spotify_track_id: str, access_token: str
    ) -> SpotifyTrackInfo | None:
        account_key = self._map_profile_to_account(profile_id, access_token)
        with self._lock_for(account_key):
            session = self._open_or_get_session(profile_id, account_key, access_token)
            return _fetch_meta(session, spotify_track_id)

    def close(self, profile_id: int) -> None:
        account_key = self._profile_account.get(profile_id)
        if account_key is None:
            return
        with self._lock_for(account_key):
            self._close_account_session(account_key)

    def _close_account_session(self, account_key: str) -> None:
        self._close_session_obj(self._sessions.pop(account_key, None))

    def close_all(self) -> None:
        for account_key in list(self._sessions):
            with self._lock_for(account_key):
                self._close_account_session(account_key)
        self._stored_creds.clear()
        self._preferred_ap.clear()
        self._profile_account.clear()


def _pick_audio_file(
    meta: Metadata.Track, *, browser: bool = True, formats: list[int] | None = None
) -> Any | None:
    files_to_check = list(meta.file)
    for alt in meta.alternative:
        files_to_check.extend(alt.file)
    if not files_to_check:
        return None
    if formats is not None:
        prefs = formats
    elif browser:
        prefs = [2, 1, 0]
    else:
        prefs = _FORMAT_PREFERENCE
    for pref_fmt in prefs:
        for af in files_to_check:
            if int(af.format) == pref_fmt:
                return af
    if browser:
        return None
    return files_to_check[0]


@dataclass
class SpotifyTrackInfo:
    gid_hex: str
    name: str
    artist_name: str
    duration_ms: int


_manager = SpotifySessionManager()


async def resolve_spotify_stream(
    profile_id: int, spotify_track_id: str
) -> SpotifyStream | None:
    from app.database import SessionLocal
    from app.services.spotify_auth import get_valid_token

    db = SessionLocal()
    try:
        access_token = await get_valid_token(db, profile_id, force=False)
    finally:
        db.close()
    loop = __import__("asyncio").get_running_loop()
    try:
        return await __import__("asyncio").wait_for(
            loop.run_in_executor(
                _manager._thread_pool,
                _resolve_inner,
                profile_id,
                spotify_track_id,
                access_token,
            ),
            timeout=SESSION_TIMEOUT_SEC + KEY_TIMEOUT_SEC + 15.0,
        )
    except TimeoutError:
        _log.warning(
            "Spotify resolve timed out for profile %s track %s",
            profile_id,
            spotify_track_id,
        )
        invalidate_profile_session(profile_id)
        return None


def _normalize_title(title: str) -> str:
    t = re.sub(r"\([^)]*\)", "", title)
    t = re.sub(r"\s+", " ", t).strip().lower()
    return t


def _titles_match(wanted: str, candidate: str) -> bool:
    a, b = _normalize_title(wanted), _normalize_title(candidate)
    if not a or not b:
        return False
    if a == b:
        return True
    shorter, longer = (a, b) if len(a) <= len(b) else (b, a)
    return len(shorter) >= 8 and longer.startswith(shorter)


def _artists_match(wanted: str, candidate: str) -> bool:
    a, b = _normalize_title(wanted), _normalize_title(candidate)
    if not a or not b:
        return True
    return a == b or a in b or b in a


async def resolve_spotify_stream_format(
    profile_id: int, spotify_track_id: str, formats: list[int]
) -> SpotifyStream | None:
    """Resolve a Spotify track preferring specific audio format codes.

    Used by the HLS packager to select a specific quality tier (eco=0, 160=1, 320=2).
    """
    from app.database import SessionLocal
    from app.services.spotify_auth import get_valid_token

    db = SessionLocal()
    try:
        access_token = await get_valid_token(db, profile_id, force=False)
    finally:
        db.close()
    loop = __import__("asyncio").get_running_loop()

    def _resolve_with_format() -> SpotifyStream | None:
        account_key = _manager._map_profile_to_account(profile_id, access_token)
        with _manager._lock_for(account_key):
            for attempt in range(2):
                try:
                    session = _manager._open_or_get_session(
                        profile_id, account_key, access_token
                    )
                    return _resolve_one_format(
                        session, spotify_track_id, formats, access_token
                    )
                except (ConnectionError, TimeoutError, OSError, RuntimeError) as exc:
                    if attempt == 0:
                        _manager._close_account_session(account_key)
                        continue
                    raise

        # Stored-credential sessions all failed. Try token-direct.
        for dt in _DEVICE_TYPE_ROTATION[:4]:
            try:
                t_session = _manager._open_token_session(access_token, dt)
            except Exception:
                continue
            try:
                result = _resolve_one_format(
                    t_session, spotify_track_id, formats, access_token
                )
                if result is not None:
                    return result
            except Exception:
                pass
            finally:
                _manager._close_session_obj(t_session)

        return None

    try:
        return await __import__("asyncio").wait_for(
            loop.run_in_executor(_manager._thread_pool, _resolve_with_format),
            timeout=SESSION_TIMEOUT_SEC + KEY_TIMEOUT_SEC + 15.0,
        )
    except TimeoutError:
        invalidate_profile_session(profile_id)
        return None


def _resolve_one_format(
    session: Session,
    spotify_track_id: str,
    formats: list[int],
    access_token: str | None = None,
) -> SpotifyStream | None:
    track = TrackId.from_base62(spotify_track_id)
    meta: Metadata.Track | None = None
    try:
        req = RawMercuryRequest.get(track.to_mercury_uri())
        resp = session.mercury().send_sync(req)
        if resp.status_code == 200:
            meta = Metadata.Track()
            meta.ParseFromString(resp.payload)
    except Exception:
        pass
    if meta is None:
        try:
            meta = session.api().get_metadata_4_track(track)
        except Exception:
            pass
    if meta is None:
        return None

    audio_files: list[Any] = list(meta.file)
    for alt in meta.alternative:
        audio_files.extend(alt.file)

    gid_hex = meta.gid.hex() if meta.gid else ""

    # Try requested formats in order, then fall back to free-tier
    try_formats = list(formats) + [f for f in (2, 1, 0) if f not in formats]
    for fmt in try_formats:
        af = next((f for f in audio_files if int(f.format) == fmt), None)
        if af is None:
            continue
        file_id_hex = af.file_id.hex()
        try:
            key = session.audio_key().get_audio_key(meta.gid, af.file_id)
        except Exception:
            continue
        resp = session.api().send(
            "GET",
            f"/storage-resolve/files/audio/interactive/{file_id_hex}",
            None,
            None,
        )
        sr = StorageResolveResponse()
        sr.ParseFromString(resp.content)
        if not sr.cdnurl:
            continue
        return SpotifyStream(
            cdn_url=sr.cdnurl[0],
            audio_key=key,
            file_id_hex=file_id_hex,
            gid_hex=gid_hex,
            format=fmt,
            container=_format_container(fmt),
            duration=meta.duration,
        )

    # Mercury failed for all formats. Try HTTP audio key endpoint as fallback.
    if access_token:
        for af in audio_files[:3]:
            fmt = int(af.format) if af.format is not None else -1
            http_key = _manager._try_audio_key_http(access_token, meta.gid, af.file_id)
            if http_key is not None:
                file_id_hex = af.file_id.hex()
                resp = session.api().send(
                    "GET",
                    f"/storage-resolve/files/audio/interactive/{file_id_hex}",
                    None,
                    None,
                )
                sr = StorageResolveResponse()
                sr.ParseFromString(resp.content)
                if sr.cdnurl:
                    _log.info(
                        "Resolved %s via HTTP audio-key format %d (HLS path)",
                        spotify_track_id,
                        fmt,
                    )
                    return SpotifyStream(
                        cdn_url=sr.cdnurl[0],
                        audio_key=http_key,
                        file_id_hex=file_id_hex,
                        gid_hex=gid_hex,
                        format=fmt,
                        container=_format_container(fmt),
                        duration=meta.duration,
                    )

        # Web-player storage-resolve (may return unencrypted CDN URLs)
        web = SpotifySessionManager._resolve_via_web_player(meta, access_token)
        if web is not None:
            _log.info(
                "Resolved %s via web-player HTTP fallback (HLS path)", spotify_track_id
            )
            return web

        # Head-files (unencrypted OggS, first 128KB)
        head = SpotifySessionManager._resolve_via_head_files(meta, access_token)
        if head is not None:
            _log.info(
                "Resolved %s via head-files fallback (HLS path)", spotify_track_id
            )
            return head

    return None


async def _resolve_web_api_fallback(
    profile_id: int,
    spotify_track_id: str,
) -> SpotifyStream | None:
    """Try web-player HTTP API directly when Mercury audio keys all fail.

    Licensed only for profiles with no premium pool available.  Uses the
    access token Bearer auth to call spclient's /storage-resolve — the
    same endpoint the web player uses for free-tier streaming.
    """
    from app.database import SessionLocal
    from app.services.spotify_auth import get_valid_token
    import httpx as _httpx

    db = SessionLocal()
    try:
        access_token = await get_valid_token(db, profile_id, force=False)
    finally:
        db.close()

    track = TrackId.from_base62(spotify_track_id)
    loop = __import__("asyncio").get_running_loop()

    def _resolve_http() -> SpotifyStream | None:
        meta = _manager._get_mercury_track_meta(
            _manager._open_or_get_session(
                profile_id,
                _manager._map_profile_to_account(profile_id, access_token),
                access_token,
            ),
            track,
        )
        if meta is None:
            return None
        return SpotifySessionManager._resolve_via_web_player(meta, access_token)

    try:
        return await loop.run_in_executor(
            _manager._thread_pool,
            _resolve_http,
        )
    except Exception as exc:
        _log.debug("Web API fallback failed for %s: %s", spotify_track_id, exc)
        return None


async def resolve_spotify_stream_with_fallback(
    profile_id: int, spotify_track_id: str
) -> SpotifyStream | None:
    # 1. Try Mercury with format fallback (premium → free-tier → any)
    stream = await resolve_spotify_stream(profile_id, spotify_track_id)
    if stream is not None:
        return stream

    # 2. Mercury failed ALL formats.  Try web-player HTTP API (works for
    #    free accounts that can't get audio keys through Mercury at all).
    stream = await _resolve_web_api_fallback(profile_id, spotify_track_id)
    if stream is not None:
        return stream

    # 3. Web API also failed.  Try sibling-track fallback (handles
    #    regional relink, DRM-only, or removed tracks).
    info = await fetch_track_metadata(profile_id, spotify_track_id)
    if info is None or not info.name.strip():
        return None
    from .ids import parse_entity_id
    from .spotify_gql import search_desktop
    from .spotify_gql_mapper import map_search_gql

    query = f"{info.name} {info.artist_name}".strip()
    try:
        data = await search_desktop(profile_id, query, limit=10)
    except Exception as exc:
        _log.debug("Sibling search failed for %s: %s", spotify_track_id, exc)
        return None
    for track in map_search_gql(data).tracks:
        _, alt_raw = parse_entity_id(track.id, default_source="spotify")
        if alt_raw == spotify_track_id:
            continue
        if not _titles_match(info.name, track.title):
            continue
        if info.artist_name and not _artists_match(info.artist_name, track.artist):
            continue
        alt_stream = await resolve_spotify_stream(profile_id, alt_raw)
        if alt_stream is not None:
            _log.info(
                "Spotify sibling fallback profile %s: %s -> %s (%s)",
                profile_id,
                spotify_track_id,
                alt_raw,
                track.title,
            )
            return alt_stream
    return None


async def fetch_track_metadata(
    profile_id: int, spotify_track_id: str
) -> SpotifyTrackInfo | None:
    from app.database import SessionLocal
    from app.services.spotify_auth import get_valid_token

    db = SessionLocal()
    try:
        access_token = await get_valid_token(db, profile_id, force=False)
    finally:
        db.close()
    loop = __import__("asyncio").get_running_loop()
    return await loop.run_in_executor(
        _manager._thread_pool,
        _manager.fetch_metadata,
        profile_id,
        spotify_track_id,
        access_token,
    )


async def decrypt_chunk(audio_key: bytes, chunk_index: int, encrypted: bytes) -> bytes:
    return (
        await __import__("asyncio")
        .get_running_loop()
        .run_in_executor(None, _decrypt_chunk_sync, audio_key, chunk_index, encrypted)
    )


def _decrypt_chunk_sync(audio_key: bytes, chunk_index: int, encrypted: bytes) -> bytes:
    return AesAudioDecrypt(audio_key).decrypt_chunk(chunk_index, encrypted)


def _resolve_inner(
    profile_id: int, spotify_track_id: str, access_token: str
) -> SpotifyStream | None:
    return _manager.resolve(profile_id, spotify_track_id, access_token)


def invalidate_profile_session(profile_id: int) -> None:
    _manager.close(profile_id)


def _fetch_meta(session: Session, spotify_track_id: str) -> SpotifyTrackInfo | None:
    from librespot.metadata import TrackId
    from librespot.mercury import RawMercuryRequest
    from librespot.proto import Metadata_pb2 as Metadata

    track = TrackId.from_base62(spotify_track_id)
    try:
        req = RawMercuryRequest.get(track.to_mercury_uri())
        resp = session.mercury().send_sync(req)
        if resp.status_code == 200:
            meta = Metadata.Track()
            meta.ParseFromString(resp.payload)
            artist_name = ""
            if meta.artist:
                artist_name = meta.artist[0].name if meta.artist[0].name else ""
            return SpotifyTrackInfo(
                gid_hex=meta.gid.hex() if meta.gid else "",
                name=meta.name if meta.name else "",
                artist_name=artist_name,
                duration_ms=meta.duration,
            )
    except Exception:
        pass
    return None


def content_type_for(format_code: int) -> str:
    if format_code in (0, 1, 2):
        return "audio/ogg"
    if format_code in (3, 4, 5, 6, 7):
        return "audio/mpeg"
    if format_code in (8, 9):
        return "audio/mp4"
    if format_code in (16, 22):
        return "audio/flac"
    return "application/octet-stream"
