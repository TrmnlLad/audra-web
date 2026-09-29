"""Background proactive refresh for Spotify web-player sessions."""
from __future__ import annotations

import asyncio
import logging

from ..database import SessionLocal
from .. import crud
from .spotify_auth import SpotifyAuthError, warm_session

logger = logging.getLogger(__name__)

_KEEPER_INTERVAL_SEC = 180.0


async def spotify_session_keeper() -> None:
    """Refresh Spotify tokens before they expire for all connected profiles."""
    while True:
        await asyncio.sleep(_KEEPER_INTERVAL_SEC)
        db = SessionLocal()
        try:
            profile_ids = crud.list_spotify_connected_profile_ids(db)
        finally:
            db.close()

        for profile_id in profile_ids:
            try:
                await warm_session(profile_id)
            except SpotifyAuthError as exc:
                logger.warning(
                    "Spotify session keeper failed for profile %s: %s",
                    profile_id,
                    exc,
                )
            except Exception:  # noqa: BLE001
                logger.exception(
                    "Unexpected Spotify session keeper error for profile %s",
                    profile_id,
                )
