"""The persisted Pathfinder operations Audra sends, one wrapper each.

A wrapper knows its operation name, hash, transport method/version and the
variables shape — nothing else. Pagination helpers (`get_album_full`,
`fetch_playlist_full`) splice pages back into a single-page body so the
mapper sees one shape.

The SHA256 constants are lifted from the web-player bundle and are the only
thing that makes Pathfinder answer. Do not "refresh" or reformat them as part
of any other change; a query that stops answering is its own investigation.
"""
from __future__ import annotations

from typing import Any

from .transport import pathfinder_query

# Live hashes (verified against profile 3 + hetu/discord-player-spotify).
HASH_SEARCH_DESKTOP = (
    "75bbf6bfcfdf85b8fc828417bfad92b7cd66bf7f556d85670f4da8292373ebec"
)
HASH_QUERY_ARTIST_OVERVIEW = (
    "d66221ea13998b2f81883c5187d174c8646e4041d67f5b1e103bc262d447e3a0"
)
HASH_GET_ALBUM = "b9bfabef66ed756e5e13f68a942deb60bd4125ec1f1be8cc42769dc0259b4b10"
HASH_FETCH_PLAYLIST = (
    "346811f856fb0b7e4f6c59f8ebea78dd081c6e2fb01b77c954b26259d5fc6763"
)
HASH_HOME = "d62af2714f2623c923cc9eeca4b9545b4363abaa9188a9e94e2b63b823419a2c"
HASH_WHATS_NEW = "3b53dede3c6054e8b7c962dd280eb6761c5d1c82b06b039f4110d76a62b4966b"
HASH_LIBRARY_TRACKS = (
    "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240"
)
HASH_LIBRARY_V3 = (
    "2de10199b2441d6e4ae875f27d2db361020c399fb10b03951120223fbed10b08"
)


def _data(body: dict[str, Any] | None, *path: str) -> dict[str, Any]:
    """Walk `body["data"][*path]`, returning `{}` at the first missing hop.

    Every Pathfinder body nests its payload under `data`, and every wrapper
    used to spell out `(x.get("data") or {}).get("…") or {}` by hand.
    """
    node: Any = (body or {}).get("data") or {}
    for key in path:
        if not isinstance(node, dict):
            return {}
        node = node.get(key) or {}
    return node if isinstance(node, dict) else {}


async def search_desktop(profile_id: int, query: str, *, limit: int = 20) -> dict[str, Any]:
    return await pathfinder_query(
        profile_id,
        operation_name="searchDesktop",
        variables={
            "searchTerm": query,
            "offset": 0,
            "limit": min(limit, 50),
            "numberOfTopResults": min(limit, 10),
            "includeAudiobooks": False,
        },
        sha256_hash=HASH_SEARCH_DESKTOP,
    )


async def query_artist_overview(
    profile_id: int, artist_uri: str, *, anonymous: bool = False
) -> dict[str, Any]:
    return await pathfinder_query(
        profile_id,
        operation_name="queryArtistOverview",
        variables={"uri": artist_uri},
        sha256_hash=HASH_QUERY_ARTIST_OVERVIEW,
        anonymous=anonymous,
    )


async def get_album_union(
    profile_id: int,
    album_uri: str,
    *,
    offset: int = 0,
    limit: int = 50,
) -> dict[str, Any]:
    return await pathfinder_query(
        profile_id,
        operation_name="getAlbum",
        variables={
            "uri": album_uri,
            "locale": "",
            "offset": offset,
            "limit": limit,
        },
        sha256_hash=HASH_GET_ALBUM,
        method="POST",
        version=2,
    )


async def get_album_full(profile_id: int, album_uri: str) -> dict[str, Any]:
    first = await get_album_union(profile_id, album_uri, offset=0, limit=50)
    album = _data(first, "albumUnion")
    tracks_block = album.get("tracksV2") or {}
    items = list(tracks_block.get("items") or [])
    total = int(tracks_block.get("totalCount") or len(items))
    while len(items) < total:
        page = await get_album_union(
            profile_id, album_uri, offset=len(items), limit=50
        )
        next_items = _data(page, "albumUnion", "tracksV2").get("items") or []
        if not next_items:
            break
        items.extend(next_items)
    album["tracksV2"] = {"items": items, "totalCount": total}
    return {"data": {"albumUnion": album}}


async def fetch_home(
    profile_id: int,
    *,
    limit: int = 10,
    own_session: bool = False,
    anonymous: bool = False,
) -> dict[str, Any]:
    """Spotify's home feed. It is personalised to whoever's token sends it, so
    callers must pass `own_session=True` (the listener's own account) or
    `anonymous=True` (logged-out editorial home) — never the relay default."""
    return await pathfinder_query(
        profile_id,
        operation_name="home",
        variables={
            "timeZone": "America/New_York",
            "sp_t": "",
            "facet": "",
            "sectionItemsLimit": limit,
        },
        sha256_hash=HASH_HOME,
        own_session=own_session,
        anonymous=anonymous,
    )


async def fetch_whats_new(
    profile_id: int, *, limit: int = 20, own_session: bool = False
) -> dict[str, Any]:
    """New releases from the artists the token's account follows — personal,
    so only ever with `own_session=True`."""
    return await pathfinder_query(
        profile_id,
        operation_name="queryWhatsNewFeed",
        variables={
            "offset": 0,
            "limit": limit,
            "onlyUnPlayedItems": False,
            "includedContentTypes": ["ALBUM"],
        },
        sha256_hash=HASH_WHATS_NEW,
        method="POST",
        version=2,
        own_session=own_session,
    )


async def fetch_playlist_page(
    profile_id: int,
    playlist_uri: str,
    *,
    offset: int = 0,
    limit: int = 50,
    own_session: bool = False,
) -> dict[str, Any]:
    return await pathfinder_query(
        profile_id,
        operation_name="fetchPlaylist",
        variables={
            "uri": playlist_uri,
            "offset": offset,
            "limit": limit,
            "enableWatchFeedEntrypoint": True,
        },
        sha256_hash=HASH_FETCH_PLAYLIST,
        method="POST",
        version=2,
        own_session=own_session,
    )


async def fetch_playlist_full(
    profile_id: int, playlist_uri: str, *, own_session: bool = False
) -> dict[str, Any]:
    first = await fetch_playlist_page(
        profile_id, playlist_uri, offset=0, limit=50, own_session=own_session
    )
    playlist = _data(first, "playlistV2")
    content = playlist.get("content") or {}
    items = list(content.get("items") or [])
    total = int(content.get("totalCount") or len(items))
    while len(items) < total:
        page = await fetch_playlist_page(
            profile_id,
            playlist_uri,
            offset=len(items),
            limit=50,
            own_session=own_session,
        )
        next_items = _data(page, "playlistV2", "content").get("items") or []
        if not next_items:
            break
        items.extend(next_items)
    playlist["content"] = {"items": items, "totalCount": total}
    return {"data": {"playlistV2": playlist}}


async def fetch_library_tracks_page(
    profile_id: int, *, offset: int = 0, limit: int = 50
) -> dict[str, Any]:
    # own_session: a library read must never borrow a guest relay, or the
    # importer writes the relay owner's liked songs into this profile.
    return await pathfinder_query(
        profile_id,
        operation_name="fetchLibraryTracks",
        variables={"offset": offset, "limit": limit},
        sha256_hash=HASH_LIBRARY_TRACKS,
        own_session=True,
    )


async def fetch_library_playlists_page(
    profile_id: int, *, offset: int = 0, limit: int = 50
) -> dict[str, Any]:
    return await pathfinder_query(
        profile_id,
        operation_name="libraryV3",
        variables={
            "filters": ["Playlists"],
            "order": None,
            "textFilter": "",
            "features": [
                "LIKED_SONGS",
                "YOUR_EPISODES_V2",
                "PRERELEASES",
                "EVENTS",
            ],
            "limit": limit,
            "offset": offset,
            "flatten": False,
            "expandedFolders": [],
            "folderUri": None,
            "includeFoldersWhenFlattening": True,
        },
        sha256_hash=HASH_LIBRARY_V3,
        own_session=True,
    )
