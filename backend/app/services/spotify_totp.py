"""Spotify web-player TOTP (ThetaDev secret table + SpotAPI transform)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import struct
import time
from pathlib import Path

import httpx

from ..database import DB_PATH


class SpotifyAuthError(Exception):
    """Spotify login or token refresh failed."""

    def __init__(self, message: str, *, reconnect: bool = True) -> None:
        super().__init__(message)
        self.reconnect = reconnect


# ── Where the TOTP secrets come from ────────────────────────────────────────
#
# Spotify rotates the secret its web player signs token requests with, and
# ships the current table inside the web-player JS bundle as object literals:
# `{secret:'...',version:61}`. We read it from there first — Spotify itself is
# the only source that is always right.
#
# 2026-12: the community table this module depended on alone
# (code.thetadev.de/ThetaDev/spotify-secrets) disappeared — the whole host
# answers 404. Every lookup then fell through to a years-old gist whose plain
# secret Spotify no longer accepts, so every token exchange came back
# "Unauthorized request" and search, home and playback all failed with it.
# Fallbacks after the bundle, in order: the community table (if it returns),
# the last table that worked (persisted next to the database), and a built-in
# snapshot — so losing any one source can never take auth down again.
_WEB_PLAYER_URL = "https://open.spotify.com/"
_BUNDLE_SCRIPT_RE = re.compile(
    r"https://open\.spotifycdn\.com/cdn/build/web-player/[^\"']+\.js"
)
_BUNDLE_NAME_RE = re.compile(
    r"(?:vendor~web-player|encore~web-player|web-player)\.[0-9a-f]{4,}\.(?:js|mjs)"
)
_BUNDLE_SECRET_RE = re.compile(
    r"""\{secret:(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"),version:(\d+)\}"""
)
_COMMUNITY_DICT_URL = "https://code.thetadev.de/ThetaDev/spotify-secrets/raw/branch/main/secrets/secretDict.json"

#: Last table that came from a live source, so a restart during an outage of
#: every source still starts with current secrets.
_PERSIST_PATH = Path(
    os.environ.get("AUDRA_SPOTIFY_SECRETS_PATH")
    or DB_PATH.parent / "spotify-secrets.json"
)

#: Snapshot of the web player's table on 2026-12-29 (versions 59–61), verified
#: against open.spotify.com/api/token. Last resort only.
_BUILTIN_SECRETS: dict[str, list[int]] = {
    "59": [123, 105, 79, 70, 110, 59, 52, 125, 60, 49, 80, 70, 89, 75, 80, 86, 63, 53, 123, 37, 117, 49, 52, 93, 77, 62, 47, 86, 48, 104, 68, 72],
    "60": [79, 109, 69, 123, 90, 65, 46, 74, 94, 34, 58, 48, 70, 71, 92, 85, 122, 63, 91, 64, 87, 87],
    "61": [44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120, 118, 80, 64, 78],
}

_secret_cache: dict[str, list[int]] | None = None
_secret_cache_expires: float = 0.0
#: A live table is good for hours (Spotify rotates every few weeks), and
#: reading the bundle costs a few MB. A fallback is retried sooner.
_CACHE_TTL_SEC = 6 * 3600
_FALLBACK_TTL_SEC = 10 * 60

_log = logging.getLogger(__name__)


def parse_bundle_secrets(js: str) -> dict[str, list[int]]:
    """`{secret:'..',version:N}` literals in a web-player bundle → secret dict."""
    found: dict[str, list[int]] = {}
    for single, double, version in _BUNDLE_SECRET_RE.findall(js):
        raw = re.sub(r"\\(.)", r"\1", single or double)
        if raw:
            found[str(int(version))] = [ord(ch) for ch in raw]
    return found


async def _from_web_player(client: httpx.AsyncClient) -> dict[str, list[int]]:
    html = (await client.get(_WEB_PLAYER_URL)).raise_for_status().text
    urls = [
        u for u in dict.fromkeys(_BUNDLE_SCRIPT_RE.findall(html)) if _BUNDLE_NAME_RE.search(u)
    ]
    found: dict[str, list[int]] = {}
    for url in urls:
        resp = await client.get(url)
        resp.raise_for_status()
        found.update(parse_bundle_secrets(resp.text))
    if not found:
        raise ValueError(f"no secrets in {len(urls)} web-player bundle(s)")
    return found


async def _from_community(client: httpx.AsyncClient) -> dict[str, list[int]]:
    resp = await client.get(_COMMUNITY_DICT_URL, headers={"Accept": "application/json"})
    resp.raise_for_status()
    data = resp.json()
    if not isinstance(data, dict) or not data:
        raise ValueError("empty secret table")
    return {str(int(k)): [int(b) for b in v] for k, v in data.items()}


def _load_persisted() -> dict[str, list[int]] | None:
    try:
        data = json.loads(_PERSIST_PATH.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data else None


def _persist(data: dict[str, list[int]]) -> None:
    try:
        tmp = _PERSIST_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        tmp.replace(_PERSIST_PATH)
    except OSError as exc:
        _log.warning("could not persist Spotify secrets: %r", exc)


def invalidate_secret_cache() -> None:
    """Forget the table so the next exchange re-reads the live sources."""
    global _secret_cache_expires
    _secret_cache_expires = 0.0


async def _fetch_secret_dict(client: httpx.AsyncClient) -> dict[str, list[int]]:
    global _secret_cache, _secret_cache_expires
    now = time.time()
    if _secret_cache and now < _secret_cache_expires:
        return _secret_cache

    errors: list[str] = []
    for name, source in (("web player", _from_web_player), ("community", _from_community)):
        try:
            data = await source(client)
        except Exception as exc:  # noqa: BLE001 — every source is optional
            errors.append(f"{name}: {exc!r}")
            continue
        # Merge with what we knew: an older version Spotify still accepts is
        # harmless (newest is tried first), a missing one is not.
        merged = {**(_load_persisted() or {}), **data}
        _persist(merged)
        _secret_cache, _secret_cache_expires = merged, now + _CACHE_TTL_SEC
        return merged

    _log.warning("live Spotify secret sources failed, using fallback: %s", "; ".join(errors))
    data = {**_BUILTIN_SECRETS, **(_load_persisted() or {})}
    _secret_cache, _secret_cache_expires = data, now + _FALLBACK_TTL_SEC
    return data


def _totp_from_transformed_bytes(secret_bytes: bytes | bytearray, ts_sec: int) -> str:
    """SpotAPI / web-player transform → HMAC-SHA1 TOTP."""
    transformed = [e ^ ((t % 33) + 9) for t, e in enumerate(secret_bytes)]
    joined = "".join(str(num) for num in transformed)
    hex_str = joined.encode().hex()
    b32 = base64.b32encode(bytes.fromhex(hex_str)).decode().rstrip("=")
    pad = "=" * ((8 - len(b32) % 8) % 8)
    key = base64.b32decode(b32 + pad)
    counter = struct.pack(">Q", ts_sec // 30)
    digest = hmac.new(key, counter, hashlib.sha1).digest()
    offset = digest[19] & 0xF
    code = (
        struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    ) % 1_000_000
    return f"{code:06d}"


def _totp_from_plain_utf8(secret: str, ts_sec: int) -> str:
    counter = struct.pack(">Q", ts_sec // 30)
    digest = hmac.new(secret.encode("utf-8"), counter, hashlib.sha1).digest()
    offset = digest[19] & 0xF
    code = (
        struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    ) % 1_000_000
    return f"{code:06d}"


async def list_secret_versions(
    client: httpx.AsyncClient,
) -> list[tuple[int, bytes | str]]:
    """Return (version, secret) pairs, newest first."""
    data = await _fetch_secret_dict(client)
    versions = sorted((int(v) for v in data), reverse=True)
    return [(v, bytearray(data[str(v)])) for v in versions]


async def generate_totp_for_version(
    client: httpx.AsyncClient,
    *,
    version: int,
    secret: bytes | str,
    server_time_sec: int,
) -> str:
    if isinstance(secret, (bytes, bytearray)):
        return _totp_from_transformed_bytes(secret, server_time_sec)
    return _totp_from_plain_utf8(str(secret), server_time_sec)
