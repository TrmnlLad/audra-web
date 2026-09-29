"""Spotify account connection for metadata."""
from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy.orm import Session

from .. import crud
from ..database import get_db
from ..schemas import (
    SpotifyAuthCallback,
    SpotifyAuthStatus,
    SpotifyLoginUrl,
    SpotifyLogout,
    SpotifySyncStatus,
)
from ..services.spotify_auth import SpotifyAuthError, connect_profile, force_refresh_token
from ..services.spotify_guest_pool import invalidate_guest_pool, refresh_guest_catalog_pool
from ..services.spotify_http import raise_spotify_auth
from ..services.spotify_library import (
    SyncProgress,
    get_sync_progress,
    start_library_sync,
)

router = APIRouter(prefix="/api/spotify/auth", tags=["spotify"])


def _require_profile(db: Session, profile_id: int) -> None:
    from ..models import Profile

    if db.get(Profile, profile_id) is None:
        raise HTTPException(status_code=404, detail="Profile not found")


def _to_status(progress: SyncProgress | None) -> SpotifySyncStatus:
    if progress is None:
        return SpotifySyncStatus()
    return SpotifySyncStatus(
        state=progress.state,
        phase=progress.phase,
        liked_imported=progress.liked_imported,
        playlists_imported=progress.playlists_imported,
        playlist_tracks_imported=progress.playlist_tracks_imported,
        recents_imported=progress.recents_imported,
        playlists_total=progress.playlists_total,
        playlists_done=progress.playlists_done,
        playlists_failed=progress.playlists_failed,
        elapsed_sec=progress.elapsed_sec,
        error=progress.error,
    )


@router.get("/status", response_model=SpotifyAuthStatus)
def auth_status(profile_id: int, db: Session = Depends(get_db)) -> SpotifyAuthStatus:
    _require_profile(db, profile_id)
    row = crud.get_spotify_auth(db, profile_id)
    if row is None:
        return SpotifyAuthStatus(connected=False)
    return SpotifyAuthStatus(
        connected=True,
        expires_at=row.access_token_expires_at,
    )


@router.post("/login-url", response_model=SpotifyLoginUrl)
def login_url() -> SpotifyLoginUrl:
    return SpotifyLoginUrl(url="https://accounts.spotify.com/")


@router.post("/refresh", response_model=SpotifyAuthStatus)
async def refresh_session(
    profile_id: int,
    db: Session = Depends(get_db),
) -> SpotifyAuthStatus:
    """Proactively refresh the web-player session (no new sp_dc required)."""
    _require_profile(db, profile_id)
    if crud.get_spotify_auth(db, profile_id) is None:
        raise HTTPException(status_code=400, detail="Spotify not connected")
    try:
        await force_refresh_token(profile_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    row = crud.get_spotify_auth(db, profile_id)
    return SpotifyAuthStatus(
        connected=True,
        expires_at=row.access_token_expires_at if row else None,
    )


@router.post("/callback", response_model=SpotifyAuthStatus)
async def auth_callback(
    payload: SpotifyAuthCallback,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
) -> SpotifyAuthStatus:
    _require_profile(db, payload.profile_id)
    try:
        token = await connect_profile(db, payload.profile_id, payload.sp_dc)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    invalidate_guest_pool()
    background_tasks.add_task(refresh_guest_catalog_pool)
    # Kick the import off immediately; the client polls /sync/status for it.
    await start_library_sync(payload.profile_id)
    return SpotifyAuthStatus(connected=True, expires_at=token.expires_at)


@router.post("/sync", response_model=SpotifySyncStatus)
async def sync_spotify_library(
    profile_id: int,
    db: Session = Depends(get_db),
) -> SpotifySyncStatus:
    """Start a background library import and return immediately.

    A full library takes minutes to page out of Spotify — far longer than any
    client timeout — so this never runs the import inline. Calling it while a
    sync is already in flight returns that sync's progress rather than
    starting a second one.
    """
    _require_profile(db, profile_id)
    if crud.get_spotify_auth(db, profile_id) is None:
        raise HTTPException(status_code=400, detail="Spotify not connected")
    progress = await start_library_sync(profile_id)
    return _to_status(progress)


@router.get("/sync/status", response_model=SpotifySyncStatus)
def sync_status(profile_id: int, db: Session = Depends(get_db)) -> SpotifySyncStatus:
    _require_profile(db, profile_id)
    return _to_status(get_sync_progress(profile_id))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(payload: SpotifyLogout, db: Session = Depends(get_db)) -> None:
    _require_profile(db, payload.profile_id)
    crud.delete_spotify_auth(db, payload.profile_id)
    invalidate_guest_pool()
    pref = crud.get_profile_metadata_source(db, payload.profile_id)
    if pref == "spotify":
        crud.set_profile_metadata_source(db, payload.profile_id, "spotify_guest")
