"""Profile CRUD endpoints."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from .. import crud
from ..database import get_db
from ..models import Profile
from ..profile_response import profile_to_read
from ..schemas import MetadataSourceUpdate, ProfileCreate, ProfileRead
from ..security import hash_pin

router = APIRouter(prefix="/api/profiles", tags=["profiles"])


def _profile_read(db: Session, profile: Profile) -> ProfileRead:
    return profile_to_read(db, profile)


@router.get("", response_model=list[ProfileRead])
async def list_profiles(db: Session = Depends(get_db)) -> list[ProfileRead]:
    profiles = list(db.scalars(select(Profile).order_by(Profile.created_at.desc())))
    return [_profile_read(db, p) for p in profiles]


@router.get("/{profile_id}/metadata-source", response_model=MetadataSourceUpdate)
def get_metadata_source(
    profile_id: int, db: Session = Depends(get_db)
) -> MetadataSourceUpdate:
    profile = db.get(Profile, profile_id)
    if profile is None:
        raise HTTPException(status_code=404, detail="Profile not found")
    source = crud.get_profile_metadata_source(db, profile_id) or "spotify_guest"
    return MetadataSourceUpdate(source=source)


@router.put("/{profile_id}/metadata-source", response_model=MetadataSourceUpdate)
def set_metadata_source(
    profile_id: int,
    payload: MetadataSourceUpdate,
    db: Session = Depends(get_db),
) -> MetadataSourceUpdate:
    profile = db.get(Profile, profile_id)
    if profile is None:
        raise HTTPException(status_code=404, detail="Profile not found")
    if payload.source == "spotify" and crud.get_spotify_auth(db, profile_id) is None:
        raise HTTPException(
            status_code=403,
            detail="Connect Spotify before switching metadata source",
        )
    if payload.source not in ("spotify", "spotify_guest"):
        raise HTTPException(status_code=400, detail="Invalid metadata source")
    crud.set_profile_metadata_source(db, profile_id, payload.source)
    return payload


@router.get("/{profile_id}", response_model=ProfileRead)
def get_profile(profile_id: int, db: Session = Depends(get_db)) -> ProfileRead:
    profile = db.get(Profile, profile_id)
    if profile is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Profile not found"
        )
    return _profile_read(db, profile)


@router.post("", response_model=ProfileRead, status_code=status.HTTP_201_CREATED)
def create_profile(payload: ProfileCreate, db: Session = Depends(get_db)) -> ProfileRead:
    existing = db.scalar(select(Profile).where(Profile.username == payload.username))
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="That username is already taken.",
        )
    profile = Profile(
        username=payload.username,
        display_name=payload.display_name,
        pin_hash=hash_pin(payload.pin),
        bio=payload.bio,
        favorite_genre=payload.favorite_genre,
        accent_color=payload.accent_color,
    )
    db.add(profile)
    db.commit()
    db.refresh(profile)
    crud.set_profile_metadata_source(db, profile.id, "spotify_guest")
    return _profile_read(db, profile)
