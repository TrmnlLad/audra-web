"""Spotify metadata via Pathfinder GQL (no REST — avoids rate limits)."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import TypeVar

import httpx

from ..schemas import (
    Album,
    Artist,
    CatalogPlaylistPage,
    HomeResponse,
    HomeSection,
    SearchResults,
    Track,
)
from .cache import metadata_cache
from .home_feed import find_section, preview_home
from .ids import format_entity_id, parse_entity_id
from .provider_base import MetadataProvider
from .spotify_gql import (
    fetch_home,
    fetch_playlist_page,
    fetch_whats_new,
    get_album_full,
    query_artist_overview,
    search_desktop,
)
from .spotify_gql_mapper import (
    map_album_gql,
    map_artist_overview_gql,
    map_home_gql,
    map_playlist_page_gql,
    map_search_gql,
)
from .spotify_page import fetch_track_from_embed, fetch_track_from_oembed
from .spotify_totp import SpotifyAuthError

logger = logging.getLogger(__name__)

_HOME_CACHE_TTL = 900.0
_STALE_GRACE_SEC = 86_400.0
# Upstream Pathfinder is normally sub-second; 12s is generous for a retry
# round while still far below any proxy or client timeout.
_SEARCH_TIMEOUT_SEC = 12.0
_SEARCH_TTL = 300.0
# A response missing a rendered section is not worth five minutes. Short
# enough that the user's retry actually reaches upstream, long enough that a
# flapping resolver cannot be hammered by every keystroke.
_SEARCH_DEGRADED_TTL = 30.0
# Public playlists change on Spotify's schedule (editorial ones weekly, mixes
# daily); fifteen minutes keeps a browsing session instant without serving a
# week-old tracklist.
_PLAYLIST_TTL = 900.0
_PLAYLIST_TIMEOUT_SEC = 15.0
#: Largest page `fetchPlaylist` answers in one request (verified: 200 of 201).
PLAYLIST_PAGE_MAX = 200

T = TypeVar("T")


def search_cache_term(query: str) -> str:
    """Cache-key form of a query: trimmed, casefolded, whitespace collapsed.

    "Hotel California" and "hotel california " are one search to a listener
    and were two upstream calls. The *upstream* request still carries the
    query as typed — only the key is normalised.
    """
    return " ".join(query.casefold().split())


def _is_degraded(value: object) -> bool:
    return bool(getattr(value, "degraded", None))


def _mark_stale(value: T) -> T:
    """Flag a stale-grace result as such, on a copy, for schemas that carry it."""
    if hasattr(value, "stale") and hasattr(value, "model_copy"):
        return value.model_copy(update={"stale": True})  # type: ignore[attr-defined]
    return value


class SpotifyProvider(MetadataProvider):
    name = "spotify"

    def __init__(self, profile_id: int) -> None:
        self._profile_id = profile_id

    async def _cached_fetch(
        self,
        cache_key: str,
        ttl: float,
        fetcher: Callable[[], Awaitable[T]],
        *,
        degraded_ttl: float | None = None,
    ) -> T:
        """Cache-first fetch with a stale-grace fallback.

        `degraded_ttl`, when given, is used instead of `ttl` for a value whose
        `degraded` list is non-empty — a partial answer is cached only briefly
        so the next request retries upstream rather than serving the gap for
        the full window.
        """
        cached = metadata_cache.get(cache_key)
        if cached is not None:
            return cached
        try:
            value = await fetcher()
            effective_ttl = ttl
            if degraded_ttl is not None and _is_degraded(value):
                effective_ttl = degraded_ttl
            metadata_cache.set(cache_key, value, ttl=effective_ttl)
            return value
        except (SpotifyAuthError, httpx.HTTPError, TimeoutError) as exc:
            # The 24h stale grace below already existed, but only auth failures
            # could reach it — and auth failure is the *rarest* way upstream
            # breaks. Transport errors, upstream 5xx and timeouts are the common
            # ones, and they went straight through to the user as a dead
            # surface while a perfectly good recent result sat in the cache.
            # Anything served within the last day beats an error page.
            stale = metadata_cache.get_stale(cache_key, grace_sec=_STALE_GRACE_SEC)
            if stale is not None:
                logger.warning(
                    "Serving stale %s after %s: %s", cache_key, type(exc).__name__, exc
                )
                # Copy, never mutate: the cached instance may still be served
                # as *fresh* by another request within its grace window.
                return _mark_stale(stale)
            raise

    async def search(self, query: str, *, limit: int = 20) -> SearchResults:
        cache_key = (
            f"{self.name}:search:{self._profile_id}:{search_cache_term(query)}:{limit}"
        )
        return await self._cached_fetch(
            cache_key,
            _SEARCH_TTL,
            lambda: self._search_live(query, limit=limit),
            degraded_ttl=_SEARCH_DEGRADED_TTL,
        )

    async def _search_live(self, query: str, *, limit: int) -> SearchResults:
        # Bound the upstream call. Unbounded, a hung Pathfinder connection holds
        # this request — and its worker slot — open indefinitely; enough of them
        # and the process stops answering anything, which is exactly the shape
        # of the earlier streaming outage. Raising TimeoutError here rather than
        # at the router also keeps it inside _cached_fetch, so a timeout can
        # still fall back to stale results instead of failing outright.
        data = await asyncio.wait_for(
            search_desktop(self._profile_id, query, limit=limit),
            timeout=_SEARCH_TIMEOUT_SEC,
        )
        return map_search_gql(data)

    async def get_track(self, track_id: str) -> Track:
        _, raw = parse_entity_id(track_id, default_source="spotify")
        canonical = format_entity_id("spotify", raw)
        cache_key = f"{self.name}:track:{canonical}"
        return await self._cached_fetch(
            cache_key,
            1800.0,
            lambda: self._track_live(canonical, raw),
        )

    async def _track_live(self, canonical: str, raw: str) -> Track:
        """Resolve a single track id.

        Order matters. An exact search hit is the richest result (it carries
        album and ISRC, which the embed payload lacks), but search is keyed on
        title and cannot find every id — a regional relink or alternate release
        resolves to a *different* id for the same recording. The embed page is
        authoritative for the exact id, so it backstops search rather than the
        other way round. oEmbed is last: it has no artist at all, and returning
        it is what produced "Unknown Artist" on perfectly ordinary tracks.
        """
        embedded: Track | None = None
        try:
            embedded = await fetch_track_from_embed(raw)
        except Exception:  # noqa: BLE001 — fall through to search
            embedded = None

        seed = embedded.title if embedded and embedded.title != "Unknown" else None
        if seed is None:
            try:
                oembed_title = (await fetch_track_from_oembed(raw)).title
                seed = oembed_title if oembed_title != "Unknown" else None
            except Exception:  # noqa: BLE001
                seed = None

        if seed:
            try:
                data = await search_desktop(self._profile_id, seed, limit=15)
                for track in map_search_gql(data).tracks:
                    if track.id == canonical:
                        return track
            except Exception:  # noqa: BLE001 — embed still has us covered
                pass

        if embedded is not None:
            return embedded

        # Nothing authoritative left; a title-matched result beats an empty one.
        data = await search_desktop(self._profile_id, raw, limit=5)
        results = map_search_gql(data)
        for track in results.tracks:
            if track.id == canonical:
                return track
        if results.tracks:
            return results.tracks[0]
        return await fetch_track_from_oembed(raw)

    async def get_album(self, album_id: str) -> Album:
        _, raw = parse_entity_id(album_id, default_source="spotify")
        cache_key = f"{self.name}:album:{raw}"
        return await self._cached_fetch(
            cache_key,
            1800.0,
            lambda: self._album_live(raw),
        )

    async def _album_live(self, raw: str) -> Album:
        data = await get_album_full(self._profile_id, f"spotify:album:{raw}")
        album_union = (data.get("data") or {}).get("albumUnion") or {}
        return map_album_gql(album_union)

    async def get_artist(self, artist_id: str) -> Artist:
        _, raw = parse_entity_id(artist_id, default_source="spotify")
        cache_key = f"{self.name}:artist:{raw}"
        return await self._cached_fetch(
            cache_key,
            1800.0,
            lambda: self._artist_live(raw),
        )

    async def _artist_live(self, raw: str) -> Artist:
        data = await query_artist_overview(self._profile_id, f"spotify:artist:{raw}")
        return map_artist_overview_gql(data)

    async def get_playlist(
        self, playlist_id: str, *, offset: int = 0, limit: int = 100
    ) -> CatalogPlaylistPage:
        """A public playlist — editorial or community — and one page of it.

        Read through this profile's access mode (own session or the guest
        pool), never `own_session=True`: a catalog playlist is public, and the
        library-import path is the only one that must use the owner's account.
        The cache key carries no profile id because nothing here is personal.
        """
        _, raw = parse_entity_id(playlist_id, default_source="spotify")
        offset = max(0, int(offset))
        limit = max(1, min(int(limit), PLAYLIST_PAGE_MAX))
        cache_key = f"{self.name}:playlist:{raw}:{offset}:{limit}"
        return await self._cached_fetch(
            cache_key,
            _PLAYLIST_TTL,
            lambda: self._playlist_live(raw, offset, limit),
        )

    async def _playlist_live(self, raw: str, offset: int, limit: int) -> CatalogPlaylistPage:
        body = await asyncio.wait_for(
            fetch_playlist_page(
                self._profile_id, f"spotify:playlist:{raw}", offset=offset, limit=limit
            ),
            timeout=_PLAYLIST_TIMEOUT_SEC,
        )
        playlist = (body.get("data") or {}).get("playlistV2") or {}
        if playlist.get("__typename") not in (None, "Playlist") or not playlist.get("uri"):
            # Deleted, private, or region-locked: Pathfinder answers with a
            # NotFound union member rather than an error.
            raise httpx.HTTPStatusError(
                "Playlist not found",
                request=httpx.Request("POST", "pathfinder:fetchPlaylist"),
                response=httpx.Response(404),
            )
        return map_playlist_page_gql(body, offset=offset)

    async def _home_full(self) -> HomeResponse:
        cache_key = f"{self.name}:home:{self._profile_id}"
        return await self._cached_fetch(
            cache_key,
            _HOME_CACHE_TTL,
            self._home_live,
        )

    async def get_home(self) -> HomeResponse:
        return preview_home(await self._home_full())

    async def get_home_section(self, section_id: str) -> HomeSection | None:
        return find_section(await self._home_full(), section_id)

    async def _home_live(self) -> HomeResponse:
        # The listener's own account, explicitly: both feeds are personal, and
        # this provider only exists for a profile with its own connection.
        # Full-length rows: the home page shows a preview of each, and the
        # section's "Show all" page lists the rest from this same fetch.
        home_raw = await fetch_home(self._profile_id, limit=50, own_session=True)
        whats_new = None
        try:
            new_raw = await asyncio.wait_for(
                fetch_whats_new(self._profile_id, limit=10, own_session=True),
                timeout=8.0,
            )
            if isinstance(new_raw, dict):
                whats_new = new_raw
        except Exception:  # noqa: BLE001
            pass
        return map_home_gql(home_raw, whats_new=whats_new)
