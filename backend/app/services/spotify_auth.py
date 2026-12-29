"""Spotify web-player auth: sp_dc + TOTP → access token."""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy.orm import Session

from .. import crud
from ..database import SessionLocal
from .crypto_util import decrypt_text, encrypt_text
from .spotify_totp import (
    SpotifyAuthError,
    generate_totp_for_version,
    invalidate_secret_cache,
    list_secret_versions,
)

SERVER_TIME_URL = "https://open.spotify.com/api/server-time"
TOKEN_URL = "https://open.spotify.com/api/token"

_SPOTIFY_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

logger = logging.getLogger(__name__)

_token_refresh_locks: dict[int, asyncio.Lock] = {}
# Refresh access tokens this long before Spotify marks them expired.
_TOKEN_REFRESH_LEEWAY = timedelta(minutes=12)
# When a refresh fails, a token that expired less than this long ago is still
# worth returning: Spotify keeps accepting tokens briefly past nominal expiry,
# and even a rejected call then engages the callers' own stale-cache fallbacks
# instead of 401ing the user outright the moment the network hiccups.
_TOKEN_SOFT_EXPIRY_GRACE = timedelta(minutes=30)
# Transport-level retries for the exchange. On cellular the uplink drops in
# multi-second bursts; one ConnectTimeout must not take down every surface
# (home, HLS, session keeper) at once.
_EXCHANGE_ATTEMPTS = 3
_EXCHANGE_BACKOFF_SEC = (0.5, 1.5)


@dataclass(slots=True)
@dataclass
class SpotifyToken:
    access_token: str
    expires_at_ms: int
    client_id: str | None = None

    @property
    def expires_at(self) -> datetime:
        return datetime.fromtimestamp(self.expires_at_ms / 1000, tz=timezone.utc)


def normalize_sp_dc(raw: str) -> str:
    """Accept bare value or full `sp_dc=...;` paste from DevTools."""
    s = raw.strip().strip('"').strip("'")
    if "sp_dc=" in s.lower():
        m = re.search(r"sp_dc=([^;\s]+)", s, re.IGNORECASE)
        if m:
            s = m.group(1)
    return s.strip()


def _spotify_client() -> httpx.AsyncClient:
    """Isolated client — do not inherit the shared client's Accept/json defaults on token calls."""
    return httpx.AsyncClient(
        timeout=httpx.Timeout(20.0, connect=10.0),
        follow_redirects=True,
        headers={
            "User-Agent": _SPOTIFY_UA,
            "Accept": "*/*",
            "Accept-Language": "en",
            "Referer": "https://open.spotify.com/",
            "Origin": "https://open.spotify.com",
        },
    )


def _token_fresh(expires: datetime | None, now: datetime) -> bool:
    if expires is None:
        return False
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    return expires > now + _TOKEN_REFRESH_LEEWAY


async def fetch_server_time(client: httpx.AsyncClient) -> int:
    resp = await client.get(SERVER_TIME_URL)
    resp.raise_for_status()
    return int(resp.json()["serverTime"])


async def exchange_token(client: httpx.AsyncClient, sp_dc: str) -> SpotifyToken:
    """Exchange sp_dc for a web-player access token (try secret versions newest-first)."""
    sp_dc = normalize_sp_dc(sp_dc)
    if len(sp_dc) < 16:
        raise SpotifyAuthError("Invalid sp_dc cookie", reconnect=True)

    server_time = await fetch_server_time(client)
    versions = await list_secret_versions(client)
    last_error = "Token exchange failed"
    saw_auth_failure = False

    for version, secret in versions:
        totp = await generate_totp_for_version(
            client, version=version, secret=secret, server_time_sec=server_time
        )
        for reason in ("transport", "init"):
            url = (
                f"{TOKEN_URL}?reason={reason}&productType=web-player"
                f"&totp={totp}&totpServer={totp}&totpVer={version}"
            )
            resp = await client.get(url, headers={"Cookie": f"sp_dc={sp_dc};"})
            if resp.status_code in (401, 403):
                saw_auth_failure = True
            if resp.status_code == 200:
                body = resp.json()
                token = body.get("accessToken")
                expires = body.get("accessTokenExpirationTimestampMs")
                if token and expires and len(token) > 50:
                    return SpotifyToken(
                        access_token=token,
                        expires_at_ms=int(expires),
                        client_id=body.get("clientId"),
                    )
            try:
                body = resp.json()
                last_error = body.get("error", {}).get("message") or resp.text[:200]
            except Exception:  # noqa: BLE001
                last_error = f"HTTP {resp.status_code}"

    # Every version refused: the table may have rotated under us. Re-read it on
    # the next attempt rather than serving the same stale secrets for hours.
    invalidate_secret_cache()
    raise SpotifyAuthError(
        last_error or "Token exchange failed",
        reconnect=saw_auth_failure,
    )


async def _exchange_with_retry(sp_dc: str) -> SpotifyToken:
    """exchange_token with transport-error retries.

    Only transport failures (timeouts, resets, DNS) retry — a 401/403 from
    Spotify is deterministic and retrying it just burns time.
    """
    last: Exception | None = None
    for attempt in range(_EXCHANGE_ATTEMPTS):
        try:
            async with _spotify_client() as client:
                return await exchange_token(client, sp_dc)
        except (httpx.HTTPError, TimeoutError) as exc:
            last = exc
            if attempt < _EXCHANGE_ATTEMPTS - 1:
                await asyncio.sleep(_EXCHANGE_BACKOFF_SEC[attempt])
    assert last is not None
    raise last


def _graceful_stale_token(row, now: datetime) -> str | None:
    """A recently-expired token worth serving when refresh is impossible."""
    if not row.encrypted_access_token or row.access_token_expires_at is None:
        return None
    expires = row.access_token_expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if now - expires < _TOKEN_SOFT_EXPIRY_GRACE:
        return decrypt_text(row.encrypted_access_token)
    return None


async def connect_profile(db: Session, profile_id: int, sp_dc: str) -> SpotifyToken:
    from .spotify_session import invalidate_spotify_session

    sp_dc = normalize_sp_dc(sp_dc)
    invalidate_spotify_session(profile_id)
    async with _spotify_client() as client:
        token = await exchange_token(client, sp_dc)
    _persist_token(db, profile_id, token, sp_dc)
    return token


async def get_valid_token(db: Session, profile_id: int, *, force: bool = False) -> str:
    row = crud.get_spotify_auth(db, profile_id)
    if row is None:
        raise SpotifyAuthError("Spotify not connected", reconnect=True)

    now = datetime.now(timezone.utc)
    if (
        not force
        and row.encrypted_access_token
        and _token_fresh(row.access_token_expires_at, now)
    ):
        return decrypt_text(row.encrypted_access_token)

    if profile_id not in _token_refresh_locks:
        _token_refresh_locks[profile_id] = asyncio.Lock()
    async with _token_refresh_locks[profile_id]:
        db.refresh(row)
        if (
            not force
            and row.encrypted_access_token
            and _token_fresh(row.access_token_expires_at, now)
        ):
            return decrypt_text(row.encrypted_access_token)

        sp_dc = decrypt_text(row.encrypted_sp_dc)
        try:
            token = await _exchange_with_retry(sp_dc)
        except (SpotifyAuthError, httpx.HTTPError, TimeoutError) as exc:
            # Refresh failed after retries. A token that expired minutes ago
            # beats a hard 401 on every surface — serve it under grace and let
            # the next request try the exchange again.
            stale = None if force else _graceful_stale_token(row, now)
            if stale is not None:
                logger.warning(
                    "Token refresh failed for profile %s (%s); serving "
                    "soft-expired token under grace",
                    profile_id,
                    type(exc).__name__,
                )
                return stale
            raise
        _persist_token(db, profile_id, token, sp_dc)
        return token.access_token


async def force_refresh_token(profile_id: int) -> str:
    """Re-exchange sp_dc and rebuild session (used after Pathfinder 401s)."""
    from .spotify_session import invalidate_spotify_session

    invalidate_spotify_session(profile_id)
    db = SessionLocal()
    try:
        crud.invalidate_spotify_access_token(db, profile_id)
        return await get_valid_token(db, profile_id, force=True)
    finally:
        db.close()


async def warm_session(profile_id: int) -> None:
    """Proactively refresh tokens before they expire."""
    db = SessionLocal()
    try:
        row = crud.get_spotify_auth(db, profile_id)
        if row is None:
            return
        now = datetime.now(timezone.utc)
        if row.access_token_expires_at and _token_fresh(
            row.access_token_expires_at, now
        ):
            return
        await get_valid_token(db, profile_id)
    finally:
        db.close()


def _persist_token(
    db: Session, profile_id: int, token: SpotifyToken, sp_dc: str
) -> None:
    crud.save_spotify_auth(
        db,
        profile_id,
        encrypted_sp_dc=encrypt_text(sp_dc),
        encrypted_access_token=encrypt_text(token.access_token),
        expires_at=token.expires_at,
        spotify_client_id=token.client_id,
    )
