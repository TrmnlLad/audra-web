"""Metadata provider interface."""
from __future__ import annotations

from abc import ABC, abstractmethod

from ..schemas import (
    Album,
    Artist,
    CatalogPlaylistPage,
    HomeResponse,
    HomeSection,
    SearchResults,
    Track,
)


class MetadataProvider(ABC):
    """Catalog metadata source (Spotify connected / Spotify guest)."""

    name: str

    @abstractmethod
    async def search(self, query: str, *, limit: int = 20) -> SearchResults: ...

    @abstractmethod
    async def get_home(self) -> HomeResponse: ...

    @abstractmethod
    async def get_home_section(self, section_id: str) -> HomeSection | None:
        """One home section in full (its \"Show all\" page); None if the
        feed no longer has it."""

    @abstractmethod
    async def get_album(self, album_id: str) -> Album: ...

    @abstractmethod
    async def get_artist(self, artist_id: str) -> Artist: ...

    @abstractmethod
    async def get_track(self, track_id: str) -> Track: ...

    @abstractmethod
    async def get_playlist(
        self, playlist_id: str, *, offset: int = 0, limit: int = 100
    ) -> CatalogPlaylistPage:
        """A public catalog playlist and one page of its tracks."""
