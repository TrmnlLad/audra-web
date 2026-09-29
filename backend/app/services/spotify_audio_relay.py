"""Pick which profile's librespot session resolves Spotify audio.

Guest profiles have no sp_dc — audio and metadata both ride the shared pool
of connected accounts on the server.
"""
from __future__ import annotations

from sqlalchemy.orm import Session

from .. import crud
from .spotify_guest_pool import pick_relay_profile_id


def pick_spotify_audio_relay_profile_id(db: Session) -> int | None:
    return pick_relay_profile_id(db)


def resolve_spotify_audio_profile_id(
    db: Session, profile_id: int | None
) -> int | None:
    """Profile id whose librespot session should decrypt this track."""
    if profile_id is not None and crud.get_spotify_auth(db, profile_id) is not None:
        return profile_id

    if profile_id is not None:
        source = crud.get_profile_metadata_source(db, profile_id) or "spotify_guest"
        if source in ("spotify", "spotify_guest"):
            return pick_relay_profile_id(db, seed=profile_id)

    if profile_id is None:
        return pick_relay_profile_id(db)

    return None
