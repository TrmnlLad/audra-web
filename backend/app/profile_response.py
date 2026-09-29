"""Build ProfileRead API payloads from ORM rows."""
from __future__ import annotations

from sqlalchemy.orm import Session

from . import crud
from .models import Profile
from .schemas import ProfileRead


def profile_to_read(db: Session, profile: Profile) -> ProfileRead:
    return ProfileRead(
        id=profile.id,
        username=profile.username,
        display_name=profile.display_name,
        bio=profile.bio,
        favorite_genre=profile.favorite_genre,
        accent_color=profile.accent_color,
        created_at=profile.created_at,
        metadata_source=crud.get_profile_metadata_source(db, profile.id) or "spotify_guest",
        spotify_connected=crud.get_spotify_auth(db, profile.id) is not None,
    )
