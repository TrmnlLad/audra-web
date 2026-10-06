"""Map Spotify Pathfinder GraphQL JSON → Audra schemas."""
from __future__ import annotations

import html
import re
from typing import Any

from ..schemas import (
    SEARCH_SECTIONS,
    Album,
    Artist,
    HomeResponse,
    HomeSection,
    CatalogPlaylist,
    CatalogPlaylistPage,
    SearchResults,
    Track,
    TrackSnapshot,
)
from .ids import format_entity_id

_SOURCE = "spotify"
_RECENT_SECTION_TITLES = frozenset(
    {"recently played", "jump back in", "recently played artists"}
)


def _uri_id(uri: str | None) -> str:
    if not uri:
        return ""
    return uri.rsplit(":", 1)[-1]


# Spotify encodes the rendition in the image id: <family:8><size:8><hash:32>.
# The 640px variant reliably exists even when `sources` only advertises a
# smaller one, so rewriting the size segment recovers full quality for free.
_SCDN_LARGE_VARIANT = {
    "ab67616d": "0000b273",  # album / track art  -> 640x640
    "ab676161": "0000e5eb",  # artist portrait    -> 640x640
}

# Below this, art is a thumbnail that visibly blurs in card grids. Spotify
# advertises 64px sources for albums, which are unusable above a list row.
_MIN_THUMB_WIDTH = 300


def _upgrade_scdn(url: str | None) -> str | None:
    """Rewrite an i.scdn.co image URL to its 640px rendition.

    Track `coverArt` frequently ships only the 300px source even though the
    640px file exists on the CDN, so this is the difference between a soft
    cover and a sharp one on hi-DPI screens. Unknown families and already-large
    ids pass through untouched.
    """
    if not url or "i.scdn.co/image/" not in url:
        return url
    prefix, _, ident = url.partition("/image/")
    if len(ident) < 16:
        return url
    family, size, rest = ident[:8], ident[8:16], ident[16:]
    target = _SCDN_LARGE_VARIANT.get(family)
    if not target or size == target:
        return url
    return f"{prefix}/image/{family}{target}{rest}"


def _cover(sources: list[dict[str, Any]] | None, *, large: bool = False) -> str | None:
    """Pick an art URL from Spotify's `sources` list.

    `large=True` returns the widest source, upgraded to the 640px rendition.
    `large=False` returns the smallest source that is still sharp enough to
    render (>= 300px), falling back to the widest available — never the 64px
    thumbnail, which is what made album grids look soft.
    """
    if not sources:
        return None
    if large:
        best = max(sources, key=lambda s: int(s.get("width") or 0))
        return _upgrade_scdn(best.get("url"))
    usable = [s for s in sources if int(s.get("width") or 0) >= _MIN_THUMB_WIDTH]
    if usable:
        best = min(usable, key=lambda s: int(s.get("width") or 0))
    else:
        best = max(sources, key=lambda s: int(s.get("width") or 0))
    return best.get("url")


def _artist_from_items(items: list[dict[str, Any]] | None) -> tuple[str, str | None]:
    if not items:
        return "Unknown Artist", None
    first = items[0]
    aid = _uri_id(first.get("uri"))
    name = (first.get("profile") or {}).get("name") or "Unknown Artist"
    return name, format_entity_id(_SOURCE, aid) if aid else None


def _duration_sec(raw: dict[str, Any]) -> int:
    for key in ("duration", "trackDuration"):
        block = raw.get(key)
        if isinstance(block, dict) and block.get("totalMilliseconds"):
            return max(0, int(block["totalMilliseconds"]) // 1000)
    if raw.get("duration_ms"):
        return max(0, int(raw["duration_ms"]) // 1000)
    return 0


def _playcount(raw: dict[str, Any]) -> int | None:
    """Lifetime stream count, when Spotify supplies one.

    Shape varies by query: `queryArtistOverview` returns a string
    ("4360576639"), `getAlbum` returns an int, and search results omit it
    entirely. Anything unparseable or non-positive maps to None so the UI can
    simply skip the column.
    """
    value = raw.get("playcount")
    if value is None:
        return None
    try:
        count = int(value)
    except (TypeError, ValueError):
        return None
    return count if count > 0 else None


def _album_block(raw: dict[str, Any]) -> dict[str, Any]:
    if raw.get("albumOfTrack"):
        return raw["albumOfTrack"]
    return raw.get("album") or {}


def _is_explicit(raw: dict[str, Any]) -> bool | None:
    """Spotify's own content rating, as `{"label": "EXPLICIT"}`.

    None (not False) when absent, so "we do not know" stays distinct from
    "known to be clean" — the resolver only penalises a mismatch it is sure of.
    """
    rating = raw.get("contentRating")
    if not isinstance(rating, dict):
        return None
    label = str(rating.get("label") or "").upper()
    if not label:
        return None
    return label == "EXPLICIT"


def map_track_gql(raw: dict[str, Any]) -> Track:
    """Normalize search / album / playlist / library track shapes."""
    tid = raw.get("id") or _uri_id(raw.get("uri") or raw.get("_uri"))
    album = _album_block(raw)
    album_id = album.get("id") or _uri_id(album.get("uri"))
    artist_name, artist_id = _artist_from_items((raw.get("artists") or {}).get("items"))
    if artist_name == "Unknown Artist" and album.get("artists"):
        artist_name, artist_id = _artist_from_items(
            (album.get("artists") or {}).get("items")
        )
    return Track(
        id=format_entity_id(_SOURCE, tid),
        title=raw.get("name") or "Unknown",
        artist=artist_name,
        artist_id=artist_id,
        album=album.get("name"),
        album_id=format_entity_id(_SOURCE, album_id) if album_id else None,
        cover=_cover((album.get("coverArt") or {}).get("sources")),
        cover_large=_cover((album.get("coverArt") or {}).get("sources"), large=True),
        duration=_duration_sec(raw),
        isrc=_extract_isrc(raw),
        explicit=_is_explicit(raw),
        preview=None,
        playcount=_playcount(raw),
    )


def map_track_from_wrapper(item: dict[str, Any]) -> Track | None:
    """Playlist/home item with itemV2 or nested track."""
    if item.get("track") and isinstance(item["track"], dict):
        return map_track_gql(item["track"])
    item_v2 = item.get("itemV2") or {}
    data = item_v2.get("data") if isinstance(item_v2, dict) else None
    if isinstance(data, dict) and data.get("__typename") == "Track":
        return map_track_gql(data)
    return None


def map_library_track_item(item: dict[str, Any]) -> Track | None:
    track = item.get("track") or {}
    data = track.get("data") if isinstance(track, dict) else None
    if not isinstance(data, dict):
        return None
    tid = _uri_id(track.get("_uri") or data.get("uri"))
    if not tid:
        return None
    merged = {**data, "uri": data.get("uri") or track.get("_uri")}
    return map_track_gql(merged)


def _extract_isrc(raw: dict[str, Any]) -> str | None:
    playability = raw.get("playability") or {}
    identifier = playability.get("identifier") or {}
    isrc = identifier.get("isrc") or raw.get("isrc")
    if isrc:
        return str(isrc)
    external = raw.get("external_ids") or {}
    if external.get("isrc"):
        return str(external["isrc"])
    return None


def map_album_gql(raw: dict[str, Any]) -> Album:
    aid = raw.get("id") or _uri_id(raw.get("uri"))
    artist_name, artist_id = _artist_from_items((raw.get("artists") or {}).get("items"))
    date = raw.get("date") or {}
    year = date.get("year")
    if not year and date.get("isoString"):
        iso = str(date["isoString"])
        if len(iso) >= 4 and iso[:4].isdigit():
            year = int(iso[:4])
    if not year and raw.get("release_date"):
        year = int(str(raw["release_date"])[:4]) if str(raw["release_date"])[:4].isdigit() else None
    tracks_block = raw.get("tracksV2") or raw.get("tracks") or {}
    track_items = tracks_block.get("items") if isinstance(tracks_block, dict) else None
    tracks: list[Track] = []
    if track_items:
        for item in track_items:
            if item.get("track"):
                tracks.append(map_track_gql(item["track"]))
            elif item.get("itemV2"):
                t = map_track_from_wrapper(item)
                if t:
                    tracks.append(t)
    return Album(
        id=format_entity_id(_SOURCE, aid),
        title=raw.get("name") or "Unknown Album",
        artist=artist_name,
        artist_id=artist_id,
        cover=_cover((raw.get("coverArt") or {}).get("sources")),
        cover_large=_cover((raw.get("coverArt") or {}).get("sources"), large=True),
        year=int(year) if year else None,
        track_count=int(raw.get("totalCount") or tracks_block.get("totalCount") or len(tracks))
        if tracks or isinstance(tracks_block, dict)
        else None,
        tracks=tracks,
    )


def map_album_from_release(release: dict[str, Any]) -> Album:
    return map_album_gql(release)


def _collect_discography_albums(
    discography: dict[str, Any],
    *,
    artist_name: str,
    artist_id: str | None,
) -> list[Album]:
    seen: set[str] = set()
    albums: list[Album] = []
    for key in ("popularReleases", "albums", "singles", "compilations", "latest"):
        block = discography.get(key) or {}
        for item in block.get("items") or []:
            releases = (item.get("releases") or {}).get("items") or [item]
            for release in releases:
                if not release.get("uri") and not release.get("id"):
                    continue
                album = map_album_from_release(release).model_copy(
                    update={"artist": artist_name, "artist_id": artist_id}
                )
                if album.id in seen:
                    continue
                seen.add(album.id)
                albums.append(album)
    return albums


def map_artist_overview_gql(data: dict[str, Any]) -> Artist:
    artist = (data.get("data") or {}).get("artist") or data.get("artist") or data
    base = map_artist_gql(artist)
    discography = artist.get("discography") or {}
    top_items = (discography.get("topTracks") or {}).get("items") or []
    top_tracks = [
        map_track_gql(item["track"])
        for item in top_items
        if isinstance(item.get("track"), dict)
    ]
    return base.model_copy(
        update={
            "top_tracks": top_tracks,
            "albums": _collect_discography_albums(
                discography,
                artist_name=base.name,
                artist_id=base.id,
            ),
        }
    )


def map_artist_gql(raw: dict[str, Any]) -> Artist:
    aid = raw.get("id") or _uri_id(raw.get("uri"))
    visuals = raw.get("visuals") or {}
    avatar = (visuals.get("avatarImage") or {}).get("sources")
    stats = raw.get("stats") or {}
    followers = stats.get("followers")
    if followers is None and isinstance(raw.get("followers"), dict):
        followers = raw["followers"].get("total")
    return Artist(
        id=format_entity_id(_SOURCE, aid),
        name=(raw.get("profile") or {}).get("name") or raw.get("name") or "Unknown Artist",
        picture=_cover(avatar),
        picture_large=_cover(avatar, large=True),
        fans=int(followers) if followers else None,
        top_tracks=[],
        albums=[],
    )


def search_degraded_sections(body: dict[str, Any]) -> list[str]:
    """Which *rendered* search sections a partial response failed to resolve.

    GraphQL reports a failed sub-resolver as an entry in `errors` whose `path`
    starts at the field that broke, and nulls that field in `data`. Only
    `search.tracks` / `search.albums` / `search.artists` matter to the user;
    a broken `search.episodes` resolver is dropped here exactly as it is
    dropped from the page. A section is also degraded when it is null while
    the response carries errors, since a null section cannot be "no results".
    """
    errors = body.get("errors") or []
    if not errors:
        return []
    search = (body.get("data") or {}).get("search") or {}
    failed: set[str] = set()
    for err in errors:
        path = err.get("path") if isinstance(err, dict) else None
        if isinstance(path, list) and len(path) >= 2 and path[0] == "search":
            if path[1] in SEARCH_SECTIONS:
                failed.add(str(path[1]))
    for name in SEARCH_SECTIONS:
        if name in search and search.get(name) is None:
            failed.add(name)
    return [name for name in SEARCH_SECTIONS if name in failed]


def map_search_gql(data: dict[str, Any]) -> SearchResults:
    search = (data.get("data") or {}).get("search") or {}
    tracks = [
        map_track_gql(item["track"])
        for item in (search.get("tracks") or {}).get("items") or []
        if isinstance(item.get("track"), dict) and (item["track"].get("id") or item["track"].get("uri"))
    ]
    albums = [
        map_album_gql(item)
        for item in (search.get("albums") or {}).get("items") or []
        if item.get("uri")
    ]
    artists = [
        map_artist_gql(item)
        for item in (search.get("artists") or {}).get("items") or []
        if item.get("uri")
    ]
    playlists = [
        map_catalog_playlist_gql(item)
        for item in (search.get("playlists") or {}).get("items") or []
        if isinstance(item, dict) and _playlist_uri(item)
    ]
    return SearchResults(
        tracks=tracks,
        albums=albums,
        artists=artists,
        playlists=playlists,
        top_kind=search_top_kind(search),
        degraded=search_degraded_sections(data),
    )


# ── Catalog playlists ──────────────────────────────────────────────────────
#
# Search returns playlists as a bare shape — `{name, uri, description,
# images.items[].sources, owner.name}` — while `fetchPlaylist` returns the full
# `playlistV2` with `ownerV2.data.{name, uri}`, followers and content. One
# mapper reads both, because a playlist card must look the same whether it
# came from search or from the page it opens.

_SPOTIFY_OWNER_URI = "spotify:user:spotify"
# Spotify's own playlists (editorial "37i9dQZF1DX…", generated mixes
# "37i9dQZF1E…") share this id prefix, which is the one signal present even
# when the search shape omits the owner's uri.
_SPOTIFY_PLAYLIST_ID_PREFIX = "37i9dQZF1"
_TAG_RE = re.compile(r"<[^>]+>")


def _playlist_uri(raw: dict[str, Any]) -> str:
    data = raw.get("data") if isinstance(raw.get("data"), dict) else raw
    return str(data.get("uri") or raw.get("uri") or "")


def plain_text(value: str | None) -> str | None:
    """Spotify descriptions are HTML ("Also try <a href=…>pop</a>, &amp;…")."""
    if not value:
        return None
    text = html.unescape(_TAG_RE.sub("", value))
    text = re.sub(r"\s+", " ", text).strip()
    return text or None


def _playlist_images(raw: dict[str, Any]) -> list[dict[str, Any]]:
    items = (raw.get("images") or {}).get("items") or []
    sources: list[dict[str, Any]] = []
    for item in items:
        sources.extend((item or {}).get("sources") or [])
    return sources


def _pick_image(sources: list[dict[str, Any]], *, large: bool) -> str | None:
    """Playlist covers often have no width (mosaics, generated covers), so
    `_cover`'s width-based choice would pick arbitrarily. Prefer a sized
    source when there is one, else the first."""
    if not sources:
        return None
    sized = [s for s in sources if s.get("width")]
    if sized:
        return _cover(sized, large=large)
    return sources[0].get("url")


def _is_official(uri: str, owner_name: str | None, owner_uri: str | None) -> bool:
    if owner_uri == _SPOTIFY_OWNER_URI:
        return True
    raw_id = _uri_id(uri)
    if raw_id.startswith(_SPOTIFY_PLAYLIST_ID_PREFIX):
        return True
    # A community playlist can call its owner anything but not "Spotify"
    # with a Spotify-reserved id; the name alone is corroborating only.
    return owner_name == "Spotify" and not owner_uri


def map_catalog_playlist_gql(raw: dict[str, Any]) -> CatalogPlaylist:
    """Search-result or `playlistV2` shape → CatalogPlaylist."""
    data = raw.get("data") if isinstance(raw.get("data"), dict) else raw
    uri = _playlist_uri(raw)
    owner_block = (data.get("ownerV2") or {}).get("data") or data.get("owner") or {}
    owner_name = owner_block.get("name") or None
    owner_uri = owner_block.get("uri") or None
    sources = _playlist_images(data)
    content = data.get("content") or {}
    followers = data.get("followers")
    return CatalogPlaylist(
        id=format_entity_id(_SOURCE, _uri_id(uri)),
        name=data.get("name") or "Untitled playlist",
        description=plain_text(data.get("description")),
        owner=owner_name,
        owner_id=format_entity_id(_SOURCE, _uri_id(owner_uri)) if owner_uri else None,
        official=_is_official(uri, owner_name, owner_uri),
        cover=_pick_image(sources, large=False),
        cover_large=_pick_image(sources, large=True),
        track_count=int(content["totalCount"]) if content.get("totalCount") is not None else None,
        followers=int(followers) if isinstance(followers, int) and followers > 0 else None,
    )


def map_playlist_page_gql(body: dict[str, Any], *, offset: int) -> CatalogPlaylistPage:
    """One `fetchPlaylist` page → header + that page's tracks.

    Tracks are NOT deduped: a playlist can legitimately hold a song twice, and
    the row numbers must match Spotify's. Non-track items (podcast episodes)
    are skipped.
    """
    playlist = (body.get("data") or {}).get("playlistV2") or {}
    header = map_catalog_playlist_gql(playlist)
    content = playlist.get("content") or {}
    tracks = [
        t for t in (map_track_from_wrapper(item) for item in content.get("items") or []) if t
    ]
    total = int(content.get("totalCount") or (offset + len(tracks)))
    return CatalogPlaylistPage(
        **header.model_dump(),
        tracks=tracks,
        offset=offset,
        total=total,
    )


_TOP_KINDS = {"track", "artist", "album", "playlist"}


def search_top_kind(search: dict[str, Any]) -> str | None:
    """The entity type Spotify ranked first ("80s songs" → playlist)."""
    for item in (search.get("topResults") or {}).get("items") or []:
        uri = ""
        if isinstance(item, dict):
            uri = str(item.get("uri") or ((item.get("item") or {}).get("data") or {}).get("uri") or "")
        parts = uri.split(":")
        if len(parts) >= 3 and parts[1] in _TOP_KINDS:
            return parts[1]
    return None


def _parse_home_sections(section: dict[str, Any]) -> list[HomeSection]:
    """Map one Spotify home row into one section per content kind.

    Spotify often mixes albums and artists in the same row (e.g. "More like
    Scorpions"). A single ``kind`` cannot represent both, so split them so the
    Artists / Albums filters each get rows to render.
    """
    data = section.get("data") or {}
    title = (data.get("title") or {}).get("transformedLabel") or data.get("title") or ""
    if not title:
        return []
    items = (section.get("sectionItems") or {}).get("items") or []
    tracks: list[Track] = []
    albums: list[Album] = []
    artists: list[Artist] = []
    playlists: list[CatalogPlaylist] = []
    for item in items:
        content = item.get("content") or {}
        wrapper = content.get("__typename", "")
        payload = content.get("data") or {}
        if wrapper == "TrackResponseWrapper" and payload.get("__typename") == "Track":
            tracks.append(map_track_gql(payload))
        elif wrapper == "AlbumResponseWrapper" and payload.get("__typename") == "Album":
            albums.append(map_album_gql(payload))
        elif wrapper == "ArtistResponseWrapper" and payload.get("__typename") == "Artist":
            artists.append(map_artist_gql(payload))
        elif wrapper == "PlaylistResponseWrapper" and payload.get("__typename") == "Playlist":
            # Only real playlists: the uri is what the playlist page opens.
            if _uri_id(_playlist_uri(payload)) and _playlist_uri(payload).startswith(
                "spotify:playlist:"
            ):
                playlists.append(map_catalog_playlist_gql(payload))
        else:
            t = map_track_from_wrapper(item)
            if t:
                tracks.append(t)
    if not tracks and not albums and not artists and not playlists:
        return []

    sid = _uri_id(section.get("uri")) or re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    base = sid or "section"
    sections: list[HomeSection] = []
    if tracks:
        sections.append(
            HomeSection(id=f"{base}-tracks", heading=title, kind="track", tracks=tracks)
        )
    if albums:
        sections.append(
            HomeSection(id=f"{base}-albums", heading=title, kind="album", albums=albums)
        )
    if artists:
        sections.append(
            HomeSection(
                id=f"{base}-artists", heading=title, kind="artist", artists=artists
            )
        )
    if playlists:
        sections.append(
            HomeSection(
                id=f"{base}-playlists", heading=title, kind="playlist", playlists=playlists
            )
        )
    return sections


def map_home_gql(home_data: dict[str, Any], *, whats_new: dict[str, Any] | None = None) -> HomeResponse:
    sections: list[HomeSection] = []
    quick: list[Track] = []
    home = (home_data.get("data") or {}).get("home") or {}
    for section in (home.get("sectionContainer") or {}).get("sections", {}).get("items") or []:
        for parsed in _parse_home_sections(section):
            sections.append(parsed)
            if parsed.tracks and not quick:
                quick = parsed.tracks[:8]

    if whats_new:
        feed = (whats_new.get("data") or {}).get("whatsNewFeedItems") or {}
        new_albums: list[Album] = []
        for item in feed.get("items") or []:
            content = (item.get("content") or {}).get("data") or {}
            if content.get("__typename") == "Album":
                new_albums.append(map_album_gql(content))
        if new_albums:
            sections.append(
                HomeSection(
                    id="new-releases",
                    heading="New Releases",
                    kind="album",
                    albums=new_albums,
                )
            )

    if not quick and sections:
        for section in sections:
            if section.tracks:
                quick = section.tracks[:8]
                break

    return HomeResponse(quick_access=quick, sections=sections)


async def fetch_recent_tracks(
    profile_id: int, *, limit: int = 20, own_session: bool = False
) -> list[Track]:
    """Recently played tracks, scraped from the home feed.

    Heuristic: Spotify has no "recents" query in the persisted set, so this
    reads the home rows whose label says recently played, expanding a
    "recently played" *playlist* row into its tracks when that is what the
    row holds. Lives next to `extract_recent_tracks_from_home` because it is
    the same scan with network in the middle.
    """
    # Lazy on purpose: the package `spotify_gql` re-exports this function, so
    # a top-level import here would be circular.
    from .spotify_gql.operations import fetch_home, fetch_playlist_page

    home = await fetch_home(profile_id, limit=12, own_session=own_session)
    sections = (
        ((home.get("data") or {}).get("home") or {})
        .get("sectionContainer", {})
        .get("sections", {})
        .get("items")
        or []
    )
    tracks: list[Track] = []
    seen: set[str] = set()

    async def add_from_playlist(uri: str) -> None:
        if not uri.startswith("spotify:playlist:"):
            return
        page = await fetch_playlist_page(profile_id, uri, offset=0, limit=limit)
        for item in (
            ((page.get("data") or {}).get("playlistV2") or {})
            .get("content", {})
            .get("items")
            or []
        ):
            t = map_track_from_wrapper(item)
            if t and t.id not in seen:
                seen.add(t.id)
                tracks.append(t)

    for section in sections:
        title = (
            ((section.get("data") or {}).get("title") or {}).get("transformedLabel") or ""
        ).lower()
        if title not in _RECENT_SECTION_TITLES and "recently played" not in title:
            continue
        for item in (section.get("sectionItems") or {}).get("items") or []:
            content = item.get("content") or {}
            if content.get("__typename") == "PlaylistResponseWrapper":
                uri = content.get("uri") or item.get("uri") or ""
                if not uri.startswith("spotify:playlist:"):
                    for attr in (content.get("data") or {}).get("attributes") or []:
                        val = str(attr.get("value") or "")
                        if attr.get("key") == "uri" and val.startswith("spotify:"):
                            uri = val.replace("spotify:user:spotify:", "spotify:")
                            break
                await add_from_playlist(uri)
                if tracks:
                    return tracks[:limit]
            t = map_track_from_wrapper(item)
            if t and t.id not in seen:
                seen.add(t.id)
                tracks.append(t)
                if len(tracks) >= limit:
                    return tracks[:limit]
    return tracks[:limit]


def extract_recent_tracks_from_home(home_data: dict[str, Any], *, limit: int = 20) -> list[Track]:
    home = (home_data.get("data") or {}).get("home") or {}
    tracks: list[Track] = []
    seen: set[str] = set()
    for section in (home.get("sectionContainer") or {}).get("sections", {}).get("items") or []:
        title = (
            ((section.get("data") or {}).get("title") or {}).get("transformedLabel") or ""
        ).lower()
        if title not in _RECENT_SECTION_TITLES:
            continue
        for item in (section.get("sectionItems") or {}).get("items") or []:
            t = map_track_from_wrapper(item)
            if t is None:
                content = (item.get("content") or {}).get("data")
                if isinstance(content, dict) and content.get("__typename") == "Track":
                    t = map_track_gql(content)
            if t and t.id not in seen:
                seen.add(t.id)
                tracks.append(t)
                if len(tracks) >= limit:
                    return tracks
    return tracks


def map_playlist_gql(data: dict[str, Any]) -> tuple[str, str | None, list[Track]]:
    playlist = (data.get("data") or {}).get("playlistV2") or {}
    name = playlist.get("name") or "Imported Playlist"
    description = playlist.get("description")
    tracks: list[Track] = []
    seen: set[str] = set()
    for item in (playlist.get("content") or {}).get("items") or []:
        t = map_track_from_wrapper(item)
        if t and t.id not in seen:
            seen.add(t.id)
            tracks.append(t)
    return name, description, tracks


def track_to_snapshot(track: Track) -> TrackSnapshot:
    return TrackSnapshot(
        id=track.id,
        title=track.title,
        artist=track.artist,
        artist_id=track.artist_id,
        album=track.album,
        album_id=track.album_id,
        cover=track.cover,
        cover_large=track.cover_large,
        duration=track.duration,
        isrc=track.isrc,
        preview=track.preview,
    )
