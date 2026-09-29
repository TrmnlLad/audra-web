"""Metadata provider registry and resolution.

Spotify is the only catalog. Two access modes remain, and both are
`SpotifyProvider`s:

- `spotify`       — the profile's own connected account.
- `spotify_guest` — the server's pooled sessions, for profiles with no account.
                    This is the default for every profile.

Deezer was removed in full (2026-09-22). Ids it issued survive only in old
library rows under the `deezer:` namespace; those play from their saved
snapshot (see `catalog._resolve_meta`) and are never looked up anywhere.
"""
from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

from .. import crud
from .provider_base import MetadataProvider
from .spotify import SpotifyProvider
from .spotify_guest import SpotifyGuestProvider
from .spotify_guest_pool import pool_profile_count

VALID_SOURCES = frozenset({"spotify", "spotify_guest"})
DEFAULT_SOURCE = "spotify_guest"


def get_provider(name: str, *, profile_id: int | None = None) -> MetadataProvider:
    if name not in VALID_SOURCES:
        raise HTTPException(status_code=400, detail=f"Unknown metadata source: {name}")
    if profile_id is None:
        raise HTTPException(
            status_code=400,
            detail="profile_id is required for Spotify metadata",
        )
    if name == "spotify":
        return SpotifyProvider(profile_id)
    return SpotifyGuestProvider(profile_id)


def resolve_source_name(
    db: Session,
    *,
    profile_id: int | None,
    source_override: str | None,
) -> str:
    if source_override:
        if source_override not in VALID_SOURCES:
            raise HTTPException(status_code=400, detail="Invalid source")
        return source_override
    if profile_id is not None:
        pref = crud.get_profile_metadata_source(db, profile_id)
        if pref in VALID_SOURCES:
            return pref
    return DEFAULT_SOURCE


def resolve_provider(
    db: Session,
    *,
    profile_id: int | None,
    source_override: str | None,
) -> MetadataProvider:
    name = resolve_source_name(
        db, profile_id=profile_id, source_override=source_override
    )
    if profile_id is None:
        raise HTTPException(
            status_code=400,
            detail="profile_id is required for Spotify metadata",
        )
    if name == "spotify" and crud.get_spotify_auth(db, profile_id) is None:
        # A profile whose own account was disconnected keeps working through
        # the shared pool instead of failing every request with 403.
        name = DEFAULT_SOURCE
    if name == "spotify_guest" and pool_profile_count(db) == 0:
        raise HTTPException(
            status_code=503,
            detail=(
                "Spotify (no account) needs at least one connected Spotify "
                "session on the server — ask an admin to connect first."
            ),
        )
    return get_provider(name, profile_id=profile_id)
