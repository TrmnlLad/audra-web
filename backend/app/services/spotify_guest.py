"""Spotify metadata for profiles without their own account.

Browse/search uses pooled Pathfinder sessions (connected sp_dc on the server):
catalog reads whose answer is the same for everyone. The home feed is the one
personalised read, so it never goes through a relay — `home_feed` builds it
from this profile's own history plus Spotify's logged-out editorial home.
"""
from __future__ import annotations

from ..schemas import HomeResponse, HomeSection, SearchResults, Track
from . import home_feed
from .ids import format_entity_id, parse_entity_id
from .spotify import (
    SpotifyProvider,
    _SEARCH_DEGRADED_TTL,
    _SEARCH_TTL,
    search_cache_term,
)


class SpotifyGuestProvider(SpotifyProvider):
    name = "spotify_guest"

    def _shared_cache_key(self, suffix: str) -> str:
        return f"{self.name}:pool:{suffix}"

    async def search(self, query: str, *, limit: int = 20) -> SearchResults:
        cache_key = self._shared_cache_key(
            f"search:{search_cache_term(query)}:{limit}"
        )
        return await self._cached_fetch(
            cache_key,
            _SEARCH_TTL,
            lambda: self._search_live(query, limit=limit),
            degraded_ttl=_SEARCH_DEGRADED_TTL,
        )

    async def get_track(self, track_id: str) -> Track:
        _, raw = parse_entity_id(track_id, default_source="spotify")
        canonical = format_entity_id("spotify", raw)
        cache_key = self._shared_cache_key(f"track:{canonical}")
        return await self._cached_fetch(
            cache_key,
            1800.0,
            lambda: self._track_live(canonical, raw),
        )

    async def get_home(self) -> HomeResponse:
        # Never Spotify's home through the relay: that feed is the relay
        # owner's own listening. See `home_feed` for what is served instead.
        return await home_feed.build_home(self._profile_id)

    async def get_home_section(self, section_id: str) -> HomeSection | None:
        return await home_feed.home_section(self._profile_id, section_id)
