"""Anonymous Spotify web-player session for Pathfinder GQL (no sp_dc).

Uses the same TOTP + /api/token?reason=init handshake as incognito open.spotify.com.
"""
from __future__ import annotations

import asyncio
import time
import uuid

from .. import crud
from ..database import SessionLocal
from .spotify_auth import (
    SpotifyAuthError,
    _spotify_client,
    fetch_server_time,
)
from .spotify_session import SpotifyHeaders, _fetch_client_token
from .spotify_totp import (
    generate_totp_for_version,
    invalidate_secret_cache,
    list_secret_versions,
)

_TOKEN_URL = "https://open.spotify.com/api/token"
_HEADERS_TTL_SEC = 8 * 60
_TOKEN_LEEWAY_SEC = 5 * 60

_lock = asyncio.Lock()
_cached: tuple[SpotifyHeaders, float] | None = None
_device_id = str(uuid.uuid4())


def invalidate_guest_session() -> None:
    global _cached
    _cached = None


async def _fetch_anonymous_token() -> tuple[str, str, int]:
    """Return (access_token, client_id, expires_at_ms)."""
    async with _spotify_client() as client:
        server_time = await fetch_server_time(client)
        versions = await list_secret_versions(client)
        last_err: SpotifyAuthError | None = None
        for version, secret in versions:
            totp = await generate_totp_for_version(
                client, version=version, secret=secret, server_time_sec=server_time
            )
            for reason in ("init", "transport"):
                url = (
                    f"{_TOKEN_URL}?reason={reason}&productType=web-player"
                    f"&totp={totp}&totpServer={totp}&totpVer={version}"
                )
                resp = await client.get(url)
                if resp.status_code != 200:
                    continue
                body = resp.json()
                token = body.get("accessToken")
                expires = body.get("accessTokenExpirationTimestampMs")
                client_id = body.get("clientId")
                if token and expires and client_id and len(token) > 50:
                    return str(token), str(client_id), int(expires)
                try:
                    last_err = SpotifyAuthError(
                        body.get("error", {}).get("message", "Anonymous token failed")
                    )
                except Exception:  # noqa: BLE001
                    last_err = SpotifyAuthError("Anonymous token failed")
        invalidate_secret_cache()  # see exchange_token
        raise last_err or SpotifyAuthError("Anonymous Spotify token unavailable")


async def get_guest_headers(*, force_refresh: bool = False) -> SpotifyHeaders:
    global _cached
    if force_refresh:
        invalidate_guest_session()

    now = time.monotonic()
    if _cached is not None and _cached[1] > now:
        return _cached[0]

    async with _lock:
        if _cached is not None and _cached[1] > now and not force_refresh:
            return _cached[0]

        access, client_id, _expires_ms = await _fetch_anonymous_token()
        client_token = await _fetch_client_token(client_id, _device_id)
        headers = SpotifyHeaders(
            authorization=f"Bearer {access}",
            client_token=client_token,
        )
        _cached = (headers, now + _HEADERS_TTL_SEC)
        return headers


def profile_uses_guest_metadata(profile_id: int) -> bool:
    db = SessionLocal()
    try:
        return (crud.get_profile_metadata_source(db, profile_id) or "spotify_guest") == (
            "spotify_guest"
        )
    finally:
        db.close()


def _guest_relay_profile_id(profile_id: int) -> int | None:
    from .spotify_guest_pool import resolve_guest_gql_profile_id_scoped

    return resolve_guest_gql_profile_id_scoped(profile_id)


async def resolve_pathfinder_headers(
    profile_id: int, *, force_refresh: bool = False, own_session: bool = False
) -> SpotifyHeaders:
    """Bearer + Client-Token for Pathfinder — guest pool or connected profile.

    `own_session=True` pins the request to *this* profile's credentials and
    never borrows a relay. Required for anything that reads or writes personal
    data — a library import routed through the guest pool would pull the relay
    owner's liked songs and playlists into someone else's account.
    """
    from .spotify_session import get_spotify_headers

    if not own_session and profile_uses_guest_metadata(profile_id):
        relay_id = _guest_relay_profile_id(profile_id)
        if relay_id is not None:
            return await get_spotify_headers(
                None, relay_id, force_refresh=force_refresh
            )
        return await get_guest_headers(force_refresh=force_refresh)

    return await get_spotify_headers(None, profile_id, force_refresh=force_refresh)


def invalidate_pathfinder_headers(
    profile_id: int, *, own_session: bool = False
) -> None:
    from .spotify_session import invalidate_spotify_session

    if not own_session and profile_uses_guest_metadata(profile_id):
        relay_id = _guest_relay_profile_id(profile_id)
        if relay_id is not None:
            invalidate_spotify_session(relay_id)
        else:
            invalidate_guest_session()
    else:
        invalidate_spotify_session(profile_id)


def effective_gql_profile_id(profile_id: int) -> int:
    """Profile id passed into Pathfinder — relay for guest, self otherwise."""
    if profile_uses_guest_metadata(profile_id):
        relay_id = _guest_relay_profile_id(profile_id)
        if relay_id is not None:
            return relay_id
    return profile_id
