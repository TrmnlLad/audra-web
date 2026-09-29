"""Spotify metadata for profiles without their own account.

Browse/search uses pooled Pathfinder sessions (connected sp_dc on the server).
Home feed is pre-scraped from all relay accounts and merged globally.
"""
from __future__ import annotations

import asyncio

from ..schemas import HomeResponse, SearchResults, Track
from .cache import metadata_cache
from .ids import format_entity_id, parse_entity_id
from .spotify import (
    SpotifyProvider,
    _HOME_CACHE_TTL,
    _SEARCH_DEGRADED_TTL,
    _SEARCH_TTL,
    _STALE_GRACE_SEC,
    search_cache_term,
)
from .spotify_guest_pool import get_pooled_home
from .spotify_totp import SpotifyAuthError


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
        pooled = get_pooled_home()
        if pooled is not None:
            return pooled

        cache_key = self._shared_cache_key("home")
        cached = metadata_cache.get(cache_key)
        if cached is not None:
            return cached

        try:
            value = await self._home_live()
            metadata_cache.set(cache_key, value, ttl=_HOME_CACHE_TTL)
            return value
        except SpotifyAuthError:
            stale = metadata_cache.get_stale(cache_key, grace_sec=_STALE_GRACE_SEC)
            if stale is not None:
                return stale
            pooled_stale = metadata_cache.get_stale(
                "spotify_guest:pool:home", grace_sec=_STALE_GRACE_SEC
            )
            if pooled_stale is not None:
                return pooled_stale
            raise

    async def _home_live(self) -> HomeResponse:
        from .spotify_gql import fetch_home, fetch_whats_new
        from .spotify_gql_mapper import map_home_gql

        home_raw = await fetch_home(self._profile_id, limit=12)
        whats_new = None
        try:
            new_raw = await asyncio.wait_for(
                fetch_whats_new(self._profile_id, limit=12),
                timeout=8.0,
            )
            if isinstance(new_raw, dict):
                whats_new = new_raw
        except Exception:  # noqa: BLE001
            pass
        return map_home_gql(home_raw, whats_new=whats_new)
