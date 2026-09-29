"""Fetch public Spotify track metadata when GQL/REST are unavailable.

The embed page (`open.spotify.com/embed/track/{id}`) carries a `__NEXT_DATA__`
blob describing **that exact track id** — name, artists, duration, cover art and
a preview URL — and needs no authentication. That makes it the reliable way to
resolve a track that search cannot find by id, e.g. a regional relink or an
alternate release, which otherwise fell through to an artist-less stub.
"""
from __future__ import annotations

import json
import re
from typing import Any

from ..schemas import Track
from .ids import format_entity_id, parse_entity_id
from .spotify_auth import _spotify_client

_SOURCE = "spotify"
_OEMBED = "https://open.spotify.com/oembed"
_EMBED = "https://open.spotify.com/embed/track"
_NEXT_DATA_RE = re.compile(
    r'<script id="__NEXT_DATA__" type="application/json">(.*?)</script>', re.S
)
# Below this an image is a thumbnail that blurs anywhere larger than a list row.
_MIN_THUMB_WIDTH = 300


def _pick_image(images: list[dict[str, Any]] | None, *, large: bool) -> str | None:
    if not images:
        return None
    if large:
        best = max(images, key=lambda i: int(i.get("maxWidth") or 0))
        return best.get("url")
    usable = [i for i in images if int(i.get("maxWidth") or 0) >= _MIN_THUMB_WIDTH]
    pool = usable or images
    best = min(pool, key=lambda i: int(i.get("maxWidth") or 0))
    return best.get("url")


def _entity_to_track(entity: dict[str, Any], raw: str) -> Track | None:
    if not isinstance(entity, dict) or entity.get("type") != "track":
        return None

    artist_name = "Unknown Artist"
    artist_id: str | None = None
    artists = entity.get("artists") or []
    if artists and isinstance(artists[0], dict):
        artist_name = artists[0].get("name") or artist_name
        aid = str(artists[0].get("uri") or "").rsplit(":", 1)[-1]
        artist_id = format_entity_id(_SOURCE, aid) if aid else None

    duration_ms = entity.get("duration")
    images = ((entity.get("visualIdentity") or {}).get("image")) or []

    return Track(
        id=format_entity_id(_SOURCE, entity.get("id") or raw),
        title=entity.get("name") or entity.get("title") or "Unknown",
        artist=artist_name,
        artist_id=artist_id,
        cover=_pick_image(images, large=False),
        cover_large=_pick_image(images, large=True),
        duration=int(duration_ms) // 1000 if duration_ms else 0,
        preview=((entity.get("audioPreview") or {}).get("url")) or None,
    )


async def fetch_track_from_embed(track_id: str) -> Track | None:
    """Authoritative metadata for one track id, unauthenticated.

    Returns None rather than raising if the page shape changes, so callers can
    fall back instead of failing the request.
    """
    _, raw = parse_entity_id(track_id, default_source=_SOURCE)
    async with _spotify_client() as client:
        resp = await client.get(f"{_EMBED}/{raw}")
        if resp.status_code != 200:
            return None
        html = resp.text

    match = _NEXT_DATA_RE.search(html)
    if not match:
        return None
    try:
        data = json.loads(match.group(1))
    except ValueError:
        return None

    entity = (
        ((data.get("props") or {}).get("pageProps") or {})
        .get("state", {})
        .get("data", {})
        .get("entity")
    )
    return _entity_to_track(entity or {}, raw)


async def fetch_track_from_oembed(track_id: str) -> Track:
    """Title + thumbnail only — oEmbed carries no artist. Last resort."""
    _, raw = parse_entity_id(track_id, default_source=_SOURCE)
    url = f"https://open.spotify.com/track/{raw}"
    async with _spotify_client() as client:
        resp = await client.get(_OEMBED, params={"url": url})
        resp.raise_for_status()
        data = resp.json()

    title = (data.get("title") or "Unknown").strip()
    cover = data.get("thumbnail_url")

    return Track(
        id=format_entity_id(_SOURCE, raw),
        title=title,
        artist="Unknown Artist",
        cover=cover,
        cover_large=cover,
        duration=0,
    )


async def fetch_track_from_public_page(track_id: str) -> Track:
    return await fetch_track_from_oembed(track_id)
