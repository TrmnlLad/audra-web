"""Per-profile library: liked songs, playlists, recently played."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import crud
from ..database import get_db
from ..models import Profile
from ..schemas import (
    AlbumSnapshot,
    PlaylistCreate,
    PlaylistDetail,
    PlaylistSummary,
    PlaylistUpdate,
    SavedAlbumSummary,
    Track,
    TrackSnapshot,
)
from ..services.track_enrichment import enrich_snapshot_art, enrich_tracks_art

router = APIRouter(prefix="/api", tags=["library"])


def _require_profile(db: Session, profile_id: int) -> Profile:
    profile = db.get(Profile, profile_id)
    if profile is None:
        raise HTTPException(status_code=404, detail="Profile not found")
    return profile


def _summary(pl) -> PlaylistSummary:
    return PlaylistSummary(
        id=pl.id,
        name=pl.name,
        description=pl.description,
        accent_color=pl.accent_color,
        created_at=pl.created_at,
        track_count=len(pl.tracks),
        cover=crud._playlist_cover(pl),
    )


# --------------------------------------------------------------------------- #
# Liked songs
# --------------------------------------------------------------------------- #
@router.get("/profiles/{profile_id}/liked", response_model=list[Track])
def get_liked(profile_id: int, db: Session = Depends(get_db)) -> list[Track]:
    _require_profile(db, profile_id)
    return crud.list_liked(db, profile_id)


@router.get("/profiles/{profile_id}/liked/ids", response_model=list[str])
def get_liked_ids(profile_id: int, db: Session = Depends(get_db)) -> list[str]:
    _require_profile(db, profile_id)
    return crud.liked_ids(db, profile_id)


@router.put("/profiles/{profile_id}/liked", status_code=status.HTTP_204_NO_CONTENT)
def like_track(
    profile_id: int, snap: TrackSnapshot, db: Session = Depends(get_db)
) -> None:
    _require_profile(db, profile_id)
    crud.add_liked(db, profile_id, snap)


@router.delete(
    "/profiles/{profile_id}/liked/{track_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def unlike_track(
    profile_id: int, track_id: str, db: Session = Depends(get_db)
) -> None:
    _require_profile(db, profile_id)
    crud.remove_liked(db, profile_id, track_id)


# --------------------------------------------------------------------------- #
# Playlists
# --------------------------------------------------------------------------- #
@router.get("/profiles/{profile_id}/playlists", response_model=list[PlaylistSummary])
def get_playlists(profile_id: int, db: Session = Depends(get_db)) -> list[PlaylistSummary]:
    _require_profile(db, profile_id)
    return [_summary(pl) for pl in crud.list_playlists(db, profile_id)]


@router.post(
    "/profiles/{profile_id}/playlists",
    response_model=PlaylistDetail,
    status_code=status.HTTP_201_CREATED,
)
def create_playlist(
    profile_id: int, payload: PlaylistCreate, db: Session = Depends(get_db)
) -> PlaylistDetail:
    _require_profile(db, profile_id)
    pl = crud.create_playlist(
        db,
        profile_id,
        payload.name,
        payload.description,
        payload.accent_color,
        payload.tracks,
    )
    return PlaylistDetail(
        **_summary(pl).model_dump(), tracks=crud.playlist_tracks(db, pl)
    )


@router.get("/playlists/{playlist_id}", response_model=PlaylistDetail)
def get_playlist(playlist_id: int, db: Session = Depends(get_db)) -> PlaylistDetail:
    pl = crud.get_playlist(db, playlist_id)
    if pl is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    return PlaylistDetail(
        **_summary(pl).model_dump(), tracks=crud.playlist_tracks(db, pl)
    )


@router.patch("/playlists/{playlist_id}", response_model=PlaylistSummary)
def update_playlist(
    playlist_id: int, payload: PlaylistUpdate, db: Session = Depends(get_db)
) -> PlaylistSummary:
    pl = crud.get_playlist(db, playlist_id)
    if pl is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    pl = crud.update_playlist(
        db, pl, payload.name, payload.description, payload.accent_color
    )
    return _summary(pl)


@router.delete("/playlists/{playlist_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_playlist(playlist_id: int, db: Session = Depends(get_db)) -> None:
    pl = crud.get_playlist(db, playlist_id)
    if pl is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    crud.delete_playlist(db, pl)


@router.post(
    "/playlists/{playlist_id}/tracks", status_code=status.HTTP_204_NO_CONTENT
)
def add_track(
    playlist_id: int, snap: TrackSnapshot, db: Session = Depends(get_db)
) -> None:
    pl = crud.get_playlist(db, playlist_id)
    if pl is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    crud.add_playlist_track(db, pl, snap)


@router.delete(
    "/playlists/{playlist_id}/tracks/{track_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def remove_track(
    playlist_id: int, track_id: str, db: Session = Depends(get_db)
) -> None:
    pl = crud.get_playlist(db, playlist_id)
    if pl is None:
        raise HTTPException(status_code=404, detail="Playlist not found")
    crud.remove_playlist_track(db, playlist_id, track_id)


# --------------------------------------------------------------------------- #
# Recently played
# --------------------------------------------------------------------------- #
@router.get("/profiles/{profile_id}/recently-played", response_model=list[Track])
async def get_recents(
    profile_id: int,
    # 12 fills the home row; "Show all" asks for everything kept.
    limit: int = Query(12, ge=1, le=crud.RECENTS_LIMIT),
    db: Session = Depends(get_db),
) -> list[Track]:
    _require_profile(db, profile_id)
    tracks = crud.list_recents(db, profile_id, limit=limit)
    enriched = await enrich_tracks_art(tracks, profile_id=profile_id)
    for before, after in zip(tracks, enriched, strict=True):
        if (before.cover or before.cover_large) or not (after.cover or after.cover_large):
            continue
        await run_in_threadpool(
            crud.patch_recent_covers,
            db,
            profile_id,
            after.id,
            cover=after.cover,
            cover_large=after.cover_large,
        )
    return enriched


@router.post(
    "/profiles/{profile_id}/recently-played",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def add_recent(
    profile_id: int, snap: TrackSnapshot, db: Session = Depends(get_db)
) -> None:
    _require_profile(db, profile_id)
    snap = await enrich_snapshot_art(snap, profile_id=profile_id)
    crud.add_recent(db, profile_id, snap)


# --------------------------------------------------------------------------- #
# Saved albums
# --------------------------------------------------------------------------- #
@router.get(
    "/profiles/{profile_id}/albums", response_model=list[SavedAlbumSummary]
)
async def get_saved_albums(
    profile_id: int, db: Session = Depends(get_db)
) -> list[SavedAlbumSummary]:
    _require_profile(db, profile_id)
    return await crud.list_saved_albums_enriched(db, profile_id)


@router.get("/profiles/{profile_id}/albums/ids", response_model=list[str])
def get_saved_album_ids(
    profile_id: int, db: Session = Depends(get_db)
) -> list[str]:
    _require_profile(db, profile_id)
    return crud.saved_album_ids(db, profile_id)


@router.put(
    "/profiles/{profile_id}/albums", status_code=status.HTTP_204_NO_CONTENT
)
def save_album(
    profile_id: int, snap: AlbumSnapshot, db: Session = Depends(get_db)
) -> None:
    _require_profile(db, profile_id)
    crud.add_saved_album(db, profile_id, snap)


@router.delete(
    "/profiles/{profile_id}/albums/{album_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def unsave_album(
    profile_id: int, album_id: str, db: Session = Depends(get_db)
) -> None:
    _require_profile(db, profile_id)
    crud.remove_saved_album(db, profile_id, album_id)
