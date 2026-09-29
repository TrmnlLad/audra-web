"""Spotify API session: access token + client token headers for Pathfinder / Web API."""
from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass

import httpx
from sqlalchemy.orm import Session

from ..database import SessionLocal
from .. import crud
from .crypto_util import decrypt_text
from .spotify_auth import (
    SpotifyAuthError,
    _spotify_client,
    exchange_token,
    get_valid_token,
)

CLIENT_TOKEN_URL = "https://clienttoken.spotify.com/v1/clienttoken"
_CLIENT_VERSION = "1.2.63.359.g97afb9d5"
_HEADERS_TTL_SEC = 8 * 60

_headers_cache: dict[int, tuple["SpotifyHeaders", float]] = {}
_client_token_cache: dict[int, tuple[str, float]] = {}
_DEVICE_IDS: dict[int, str] = {}
_header_locks: dict[int, asyncio.Lock] = {}


@dataclass(slots=True)
class SpotifyHeaders:
    authorization: str
    client_token: str

    def as_dict(self) -> dict[str, str]:
        return {
            "Authorization": self.authorization,
            "Client-Token": self.client_token,
            "Accept": "application/json",
        }


def invalidate_spotify_session(profile_id: int) -> None:
    """Drop in-memory header/client-token caches for a profile."""
    _client_token_cache.pop(profile_id, None)
    _headers_cache.pop(profile_id, None)


def _device_id(profile_id: int) -> str:
    if profile_id not in _DEVICE_IDS:
        _DEVICE_IDS[profile_id] = str(uuid.uuid4())
    return _DEVICE_IDS[profile_id]


def _lock_for(profile_id: int) -> asyncio.Lock:
    if profile_id not in _header_locks:
        _header_locks[profile_id] = asyncio.Lock()
    return _header_locks[profile_id]


def _ensure_client_id_sync(db: Session, profile_id: int) -> str:
    row = crud.get_spotify_auth(db, profile_id)
    if row is None:
        raise SpotifyAuthError("Spotify not connected", reconnect=True)
    if row.spotify_client_id:
        return row.spotify_client_id
    raise SpotifyAuthError("Spotify client id missing — reconnect Spotify", reconnect=True)


async def _fetch_client_token(client_id: str, device_id: str) -> str:
    async with _spotify_client() as client:
        resp = await client.post(
            CLIENT_TOKEN_URL,
            json={
                "client_data": {
                    "client_version": _CLIENT_VERSION,
                    "client_id": client_id,
                    "js_sdk_data": {
                        "device_brand": "unknown",
                        "device_model": "unknown",
                        "os": "windows",
                        "os_version": "NT 10.0",
                        "device_id": device_id,
                        "device_type": "computer",
                    },
                }
            },
            headers={
                "Authority": "clienttoken.spotify.com",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        resp.raise_for_status()
        body = resp.json()
    granted = body.get("granted_token") or {}
    token = granted.get("token")
    if not token:
        raise SpotifyAuthError("Client token request failed", reconnect=False)
    return str(token)


async def _build_headers(profile_id: int, *, force_access: bool = False) -> SpotifyHeaders:
    """Fetch headers without holding a DB connection during network I/O."""
    db = SessionLocal()
    try:
        if force_access:
            crud.invalidate_spotify_access_token(db, profile_id)
        access = await get_valid_token(db, profile_id, force=force_access)
        try:
            client_id = _ensure_client_id_sync(db, profile_id)
        except SpotifyAuthError:
            sp_dc = decrypt_text(crud.get_spotify_auth(db, profile_id).encrypted_sp_dc)
            async with _spotify_client() as client:
                token = await exchange_token(client, sp_dc)
            if not token.client_id:
                raise SpotifyAuthError(
                    "Spotify client id missing from token response", reconnect=True
                )
            crud.save_spotify_client_id(db, profile_id, token.client_id)
            client_id = token.client_id
    finally:
        db.close()

    now = time.monotonic()
    cached_ct = _client_token_cache.get(profile_id)
    if cached_ct and cached_ct[1] > now and not force_access:
        client_token = cached_ct[0]
    else:
        client_token = await _fetch_client_token(client_id, _device_id(profile_id))
        _client_token_cache[profile_id] = (client_token, now + 20 * 60)

    return SpotifyHeaders(
        authorization=f"Bearer {access}",
        client_token=client_token,
    )


async def get_spotify_headers(
    _db: Session | None,
    profile_id: int,
    *,
    force_refresh: bool = False,
) -> SpotifyHeaders:
    """Bearer + Client-Token headers. Cached per profile; DB not held during HTTP."""
    del _db
    if force_refresh:
        invalidate_spotify_session(profile_id)

    now = time.monotonic()
    cached = _headers_cache.get(profile_id)
    if cached and cached[1] > now and not force_refresh:
        return cached[0]

    lock = _lock_for(profile_id)
    async with lock:
        cached = _headers_cache.get(profile_id)
        if cached and cached[1] > now and not force_refresh:
            return cached[0]
        headers = await _build_headers(profile_id, force_access=force_refresh)
        _headers_cache[profile_id] = (headers, now + _HEADERS_TTL_SEC)
        return headers


def invalidate_client_token(profile_id: int) -> None:
    invalidate_spotify_session(profile_id)
