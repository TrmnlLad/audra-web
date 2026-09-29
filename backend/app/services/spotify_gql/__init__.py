"""Spotify Pathfinder GraphQL (web-player persisted queries).

Split in two: `transport` gets a body back (auth escalation, partial-success
policy); `operations` is one wrapper per persisted query. Everything either
module exposes is re-exported here so callers keep importing from
`app.services.spotify_gql`.

`fetch_recent_tracks` lives in the mapper (it is a mapping heuristic over the
home feed) and is re-exported here for the library importer. It is imported
last, after `operations`, so the mapper's lazy import of `operations` never
sees a half-built package.

Tests that patch the transport's collaborators patch
`app.services.spotify_gql.transport`, where the functions actually look them
up; patching this namespace would only rebind the re-exports.
"""
from __future__ import annotations

from .transport import (  # noqa: F401
    PATHFINDER_V1,
    PATHFINDER_V2,
    _execute_pathfinder,
    _has_payload,
    _is_auth_error,
    _looks_like_auth,
    _partial_data_level,
    logger,
    pathfinder_query,
)
from .operations import (  # noqa: F401
    HASH_FETCH_PLAYLIST,
    HASH_GET_ALBUM,
    HASH_HOME,
    HASH_LIBRARY_TRACKS,
    HASH_LIBRARY_V3,
    HASH_QUERY_ARTIST_OVERVIEW,
    HASH_SEARCH_DESKTOP,
    HASH_WHATS_NEW,
    fetch_home,
    fetch_library_playlists_page,
    fetch_library_tracks_page,
    fetch_playlist_full,
    fetch_playlist_page,
    fetch_whats_new,
    get_album_full,
    get_album_union,
    query_artist_overview,
    search_desktop,
)
from ..spotify_gql_mapper import fetch_recent_tracks  # noqa: E402,F401

__all__ = [
    "PATHFINDER_V1",
    "PATHFINDER_V2",
    "HASH_FETCH_PLAYLIST",
    "HASH_GET_ALBUM",
    "HASH_HOME",
    "HASH_LIBRARY_TRACKS",
    "HASH_LIBRARY_V3",
    "HASH_QUERY_ARTIST_OVERVIEW",
    "HASH_SEARCH_DESKTOP",
    "HASH_WHATS_NEW",
    "pathfinder_query",
    "search_desktop",
    "query_artist_overview",
    "get_album_union",
    "get_album_full",
    "fetch_home",
    "fetch_whats_new",
    "fetch_playlist_page",
    "fetch_playlist_full",
    "fetch_library_tracks_page",
    "fetch_library_playlists_page",
    "fetch_recent_tracks",
]
