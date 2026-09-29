"""Spotify web-player TOTP (ThetaDev secret table + SpotAPI transform)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import struct
import time
from typing import Any

import httpx


class SpotifyAuthError(Exception):
    """Spotify login or token refresh failed."""

    def __init__(self, message: str, *, reconnect: bool = True) -> None:
        super().__init__(message)
        self.reconnect = reconnect


# Community-maintained rotating secret byte tables (newest versions first).
_SECRET_DICT_URL = "https://code.thetadev.de/ThetaDev/spotify-secrets/raw/branch/main/secrets/secretDict.json"
_GIST_NUANCE_URL = "https://api.github.com/gists/22ed9c6ba463899e933427f7de1f0eef"

_secret_cache: dict[str, Any] | None = None
_secret_cache_expires: float = 0.0
# ⚡ CACHE TTL — rotate secrets more aggressively for responsive auth
_CACHE_TTL_SEC = 9 * 60  # ~2x the upstream refresh beats "stale" on auth errors


async def _fetch_secret_dict(client: httpx.AsyncClient) -> dict[str, list[int]]:
    global _secret_cache, _secret_cache_expires
    now = time.time()
    if _secret_cache and now < _secret_cache_expires:
        return _secret_cache

    errors: list[str] = []
    for url in (_SECRET_DICT_URL,):
        try:
            resp = await client.get(url, headers={"Accept": "application/json"})
            resp.raise_for_status()
            data = resp.json()
            if isinstance(data, dict) and data:
                _secret_cache = data
                _secret_cache_expires = now + _CACHE_TTL_SEC
                return data
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{url}: {exc}")

    # Legacy gist fallback (plain strings — less reliable for newer versions).
    try:
        resp = await client.get(
            _GIST_NUANCE_URL, headers={"Accept": "application/json"}
        )
        resp.raise_for_status()
        gist = resp.json()
        nuances = json.loads(gist["files"]["nuances.json"]["content"])
        if isinstance(nuances, list) and nuances:
            nuances.sort(key=lambda x: int(x.get("v", 0)), reverse=True)
            best = nuances[0]
            # Store as pseudo-dict with string secret marker for utf8 path.
            _secret_cache = {"__gist__": best}
            _secret_cache_expires = now + _CACHE_TTL_SEC
            return _secret_cache
    except Exception as exc:  # noqa: BLE001
        errors.append(f"gist: {exc}")

    raise SpotifyAuthError("Could not load Spotify TOTP secrets: " + "; ".join(errors))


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
    if "__gist__" in data:
        g = data["__gist__"]
        return [(int(g["v"]), str(g["s"]))]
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
