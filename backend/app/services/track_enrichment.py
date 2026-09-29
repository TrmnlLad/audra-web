"""Fill missing track cover art (Spotify snapshots often omit album art)."""
from __future__ import annotations

import asyncio

from ..schemas import Track, TrackSnapshot
from .cache import metadata_cache
from .spotify import SpotifyProvider
from .spotify_page import fetch_track_from_oembed

_COVER_CACHE_TTL = 86_400.0


def _with_cover(track: Track, cover: str | None, cover_large: str | None = None) -> Track:
    if not cover and not cover_large:
        return track
    return track.model_copy(
        update={
            "cover": cover or cover_large or track.cover,
            "cover_large": cover_large or cover or track.cover_large,
        }
    )


async def enrich_track_art(track: Track, *, profile_id: int | None = None) -> Track:
    """Ensure cover URLs exist for Spotify tracks (oEmbed first — no session)."""
    if track.cover or track.cover_large:
        return track
    if not track.id.startswith("spotify:"):
        return track

    cache_key = f"spotify:cover:{track.id}"
    cached = metadata_cache.get(cache_key)
    if isinstance(cached, str) and cached:
        return _with_cover(track, cached)

    try:
        oembed = await fetch_track_from_oembed(track.id)
        if oembed.cover:
            metadata_cache.set(cache_key, oembed.cover, ttl=_COVER_CACHE_TTL)
            return _with_cover(track, oembed.cover, oembed.cover_large)
    except Exception:  # noqa: BLE001
        pass

    if profile_id is not None:
        try:
            full = await SpotifyProvider(profile_id).get_track(track.id)
            if full.cover or full.cover_large:
                url = full.cover_large or full.cover
                if url:
                    metadata_cache.set(cache_key, url, ttl=_COVER_CACHE_TTL)
                return full
        except Exception:  # noqa: BLE001
            pass

    return track


async def enrich_tracks_art(
    tracks: list[Track],
    *,
    profile_id: int | None = None,
) -> list[Track]:
    if not tracks:
        return tracks
    return list(
        await asyncio.gather(
            *(enrich_track_art(t, profile_id=profile_id) for t in tracks)
        )
    )


async def enrich_snapshot_art(
    snap: TrackSnapshot,
    *,
    profile_id: int | None = None,
) -> TrackSnapshot:
    if snap.cover or snap.cover_large:
        return snap
    track = await enrich_track_art(
        Track(
            id=snap.id,
            title=snap.title,
            artist=snap.artist,
            artist_id=snap.artist_id,
            album=snap.album,
            album_id=snap.album_id,
            cover=snap.cover,
            cover_large=snap.cover_large,
            duration=snap.duration,
            isrc=snap.isrc,
            preview=snap.preview,
        ),
        profile_id=profile_id,
    )
    return snap.model_copy(
        update={"cover": track.cover, "cover_large": track.cover_large}
    )
