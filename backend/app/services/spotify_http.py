"""HTTP helpers for Spotify auth failures."""
from __future__ import annotations

from fastapi import HTTPException

from .spotify_totp import SpotifyAuthError


def raise_spotify_auth(exc: SpotifyAuthError) -> None:
    code = "spotify_reconnect_required" if exc.reconnect else "spotify_session_error"
    raise HTTPException(
        status_code=401,
        detail={
            "code": code,
            "message": str(exc),
            "reconnect": exc.reconnect,
        },
    ) from exc
