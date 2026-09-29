"""Map Spotify Web API JSON → Audra schemas."""
from __future__ import annotations

from typing import Any

from ..schemas import Album, Artist, HomeResponse, HomeSection, SearchResults, Track
from .ids import format_entity_id

_SOURCE = "spotify"


def _best_image(images: list[dict[str, Any]] | None, *, large: bool = False) -> str | None:
    if not images:
        return None
    if large:
        return images[0].get("url")
    return images[-1].get("url") if images else None


def _artist_name(artists: list[dict[str, Any]] | None) -> tuple[str, str | None]:
    if not artists:
        return "Unknown Artist", None
    first = artists[0]
    aid = first.get("id")
    return first.get("name") or "Unknown Artist", (
        format_entity_id(_SOURCE, aid) if aid else None
    )


def map_track(raw: dict[str, Any]) -> Track:
    artist_name, artist_id = _artist_name(raw.get("artists"))
    album = raw.get("album") or {}
    album_id = album.get("id")
    external = (raw.get("external_ids") or {})
    duration_ms = int(raw.get("duration_ms") or 0)
    tid = raw.get("id") or ""
    return Track(
        id=format_entity_id(_SOURCE, tid),
        title=raw.get("name") or "Unknown",
        artist=artist_name,
        artist_id=artist_id,
        album=album.get("name"),
        album_id=format_entity_id(_SOURCE, album_id) if album_id else None,
        cover=_best_image(album.get("images")),
        cover_large=_best_image(album.get("images"), large=True),
        duration=max(0, duration_ms // 1000),
        isrc=external.get("isrc"),
        preview=(raw.get("preview_url") or None),
    )


def map_album(raw: dict[str, Any], *, tracks: list[Track] | None = None) -> Album:
    artist_name, artist_id = _artist_name(raw.get("artists"))
    release = raw.get("release_date") or ""
    year = int(release[:4]) if len(release) >= 4 and release[:4].isdigit() else None
    aid = raw.get("id") or ""
    track_items = tracks
    if track_items is None and raw.get("tracks"):
        items = (raw["tracks"] or {}).get("items") or []
        track_items = [map_track(t) for t in items if t.get("id")]
    return Album(
        id=format_entity_id(_SOURCE, aid),
        title=raw.get("name") or "Unknown Album",
        artist=artist_name,
        artist_id=artist_id,
        cover=_best_image(raw.get("images")),
        cover_large=_best_image(raw.get("images"), large=True),
        year=year,
        track_count=int(raw.get("total_tracks") or len(track_items or [])),
        tracks=track_items or [],
    )


def map_artist(
    raw: dict[str, Any],
    *,
    top_tracks: list[Track] | None = None,
    albums: list[Album] | None = None,
) -> Artist:
    aid = raw.get("id") or ""
    return Artist(
        id=format_entity_id(_SOURCE, aid),
        name=raw.get("name") or "Unknown Artist",
        picture=_best_image(raw.get("images")),
        picture_large=_best_image(raw.get("images"), large=True),
        fans=int(raw["followers"]["total"])
        if isinstance(raw.get("followers"), dict) and raw["followers"].get("total")
        else None,
        top_tracks=top_tracks or [],
        albums=albums or [],
    )


def map_search(data: dict[str, Any]) -> SearchResults:
    tracks_block = data.get("tracks") or {}
    albums_block = data.get("albums") or {}
    artists_block = data.get("artists") or {}
    return SearchResults(
        tracks=[map_track(t) for t in (tracks_block.get("items") or []) if t.get("id")],
        albums=[map_album(a) for a in (albums_block.get("items") or []) if a.get("id")],
        artists=[map_artist(a) for a in (artists_block.get("items") or []) if a.get("id")],
    )


def map_home(
    *,
    new_releases: dict[str, Any] | None,
    top_tracks: list[Track] | None = None,
) -> HomeResponse:
    sections: list[HomeSection] = []
    quick: list[Track] = list(top_tracks or [])[:8]

    if top_tracks:
        sections.append(
            HomeSection(
                id="top-tracks",
                heading="Global Top 50",
                kind="track",
                tracks=top_tracks,
            )
        )

    if new_releases:
        albums = [
            map_album(a)
            for a in (new_releases.get("albums") or {}).get("items") or []
            if a.get("id")
        ]
        if albums:
            sections.append(
                HomeSection(
                    id="new-releases",
                    heading="New Releases",
                    kind="album",
                    albums=albums,
                )
            )

    return HomeResponse(quick_access=quick, sections=sections)
