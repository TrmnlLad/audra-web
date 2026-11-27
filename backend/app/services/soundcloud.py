"""SoundCloud as a second catalog: search and browse, never audio.

Spotify stays the main catalog. SoundCloud is what a listener switches to after
a search, for what Spotify does not carry: remixes, mashups, DJ sets, covers,
underground artists. Only metadata comes from here. Playback goes through the
same YouTube resolver as every other track: it searches with the title and
artist this module produces, so `clean_title_artist` matters as much as the
API calls.

Every id is namespaced `soundcloud:<numeric id>`. Tracks, playlists, albums and
users are separate id spaces upstream, and each kind has its own endpoint here
(`/tracks`, `/catalog/playlists`, `/albums`, `/artists`), so the same prefix is
unambiguous within a kind.

The public web client's `client_id` is scraped from soundcloud.com's own
JavaScript, the same way the website gets it, and refreshed when the API
refuses it (SoundCloud rotates it every few weeks).
"""
from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime
from typing import Any

import httpx

from ..schemas import (
    Album,
    Artist,
    CatalogPlaylist,
    CatalogPlaylistPage,
    HomeResponse,
    HomeSection,
    SearchResults,
    Track,
)
from .cache import TTLCache
from .provider_base import MetadataProvider

_log = logging.getLogger(__name__)

PREFIX = "soundcloud:"
_API = "https://api-v2.soundcloud.com"
_SITE = "https://soundcloud.com/"
_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)
_SCRIPT_RE = re.compile(r'<script[^>]+src="(https://a-v2\.sndcdn\.com/assets/[^"]+\.js)"')
_CLIENT_ID_RE = re.compile(r'client_id\s*:\s*"([A-Za-z0-9]{20,40})"')
#: The most track ids `/tracks?ids=` answers in one call.
_IDS_BATCH = 50

_cache = TTLCache()
_SEARCH_TTL = 120.0
_ENTITY_TTL = 600.0

_client: httpx.AsyncClient | None = None
_client_id: str | None = None
_client_id_lock = asyncio.Lock()


def is_soundcloud_id(value: str | None) -> bool:
    return bool(value) and value.startswith(PREFIX)


def raw_id(value: str) -> str:
    return value[len(PREFIX):] if value.startswith(PREFIX) else value


def _http() -> httpx.AsyncClient:
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            timeout=httpx.Timeout(8.0, connect=4.0),
            headers={"User-Agent": _UA, "Accept": "application/json"},
            follow_redirects=True,
        )
    return _client


async def aclose() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None


# --------------------------------------------------------------------------- #
# client_id
# --------------------------------------------------------------------------- #
async def _scrape_client_id() -> str:
    """Read the public client id out of soundcloud.com's own scripts.

    It sits in one of the last few bundles the home page loads; they are
    checked newest first.
    """
    page = await _http().get(_SITE, headers={"Accept": "text/html"})
    page.raise_for_status()
    scripts = _SCRIPT_RE.findall(page.text)
    for url in reversed(scripts):
        try:
            body = await _http().get(url, headers={"Accept": "*/*"})
        except httpx.HTTPError:
            continue
        match = _CLIENT_ID_RE.search(body.text)
        if match:
            return match.group(1)
    raise httpx.HTTPError("SoundCloud client_id not found in site scripts")


async def _get_client_id(*, refresh: bool = False) -> str:
    global _client_id
    if _client_id and not refresh:
        return _client_id
    async with _client_id_lock:
        if _client_id and not refresh:
            return _client_id
        _client_id = await _scrape_client_id()
        _log.info("soundcloud client_id refreshed")
        return _client_id


async def _api(path: str, params: dict[str, Any] | None = None) -> Any:
    """GET an api-v2 path, refreshing the client id once if it was refused."""
    for attempt in range(2):
        client_id = await _get_client_id(refresh=attempt > 0)
        resp = await _http().get(f"{_API}{path}", params={**(params or {}), "client_id": client_id})
        if resp.status_code in (401, 403) and attempt == 0:
            continue
        resp.raise_for_status()
        return resp.json()
    raise httpx.HTTPError("SoundCloud refused the client id")  # pragma: no cover


# --------------------------------------------------------------------------- #
# Mapping
# --------------------------------------------------------------------------- #
#: Words a SoundCloud title carries that are not part of the song's name.
_NOISE_RE = re.compile(
    r"\s*[\[(](?:free\s+(?:download|dl)|out\s+now|official\s+(?:audio|video)|"
    r"buy\s*=\s*free\s*dl|click\s+buy[^)\]]*)[)\]]",
    re.IGNORECASE,
)
_SEPARATOR_RE = re.compile(r"\s+[-–—]\s+")


def clean_title_artist(
    title: str, uploader: str, publisher_artist: str | None = None
) -> tuple[str, str]:
    """The song's name and its artist, out of how SoundCloud labels a track.

    Uploads are titled by whoever posted them, and most follow "Artist - Title"
    while the uploader is a fan, a label or a reposting channel. Searching
    YouTube with the uploader as the artist finds the wrong thing, so: the
    label's own artist field when it gave one, else the left side of an
    "Artist - Title" title, else the uploader.
    """
    clean = _NOISE_RE.sub("", title or "").strip() or (title or "").strip()
    if publisher_artist and publisher_artist.strip():
        artist = publisher_artist.strip()
        parts = _SEPARATOR_RE.split(clean, maxsplit=1)
        if len(parts) == 2 and parts[0].strip().lower() == artist.lower():
            clean = parts[1].strip()
        return clean, artist
    parts = _SEPARATOR_RE.split(clean, maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[1].strip(), parts[0].strip()
    return clean, (uploader or "").strip()


def _art(url: str | None, size: str) -> str | None:
    """SoundCloud art at a given size (`-large` is only 100px)."""
    if not url:
        return None
    return url.replace("-large.", f"-{size}.")


def _year(value: str | None) -> int | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).year
    except ValueError:
        return None


def map_track(t: dict[str, Any]) -> Track | None:
    """One SoundCloud track as an Audra track, or None for a bare id stub."""
    if not t.get("id") or not t.get("title"):
        return None
    user = t.get("user") or {}
    publisher = t.get("publisher_metadata") or {}
    title, artist = clean_title_artist(t["title"], user.get("username", ""), publisher.get("artist"))
    art = t.get("artwork_url") or user.get("avatar_url")
    # A Go+ track is announced at its 30 s preview length; the real song is
    # `full_duration`, and that is what the YouTube match is checked against.
    duration_ms = t.get("full_duration") or t.get("duration") or 0
    return Track(
        id=f"{PREFIX}{t['id']}",
        title=title,
        artist=artist,
        artist_id=f"{PREFIX}{user['id']}" if user.get("id") else None,
        album=publisher.get("album_title") or None,
        cover=_art(art, "t300x300"),
        cover_large=_art(art, "t500x500"),
        duration=int(duration_ms) // 1000,
        isrc=publisher.get("isrc") or None,
        explicit=bool(publisher.get("explicit")) if "explicit" in publisher else None,
        playcount=t.get("playback_count"),
    )


def _is_album(p: dict[str, Any]) -> bool:
    return bool(p.get("is_album")) or (p.get("set_type") or "") in ("album", "ep", "single", "compilation")


def _playlist_cover(p: dict[str, Any], size: str) -> str | None:
    art = p.get("artwork_url")
    if not art:
        for t in p.get("tracks") or []:
            if t.get("artwork_url"):
                art = t["artwork_url"]
                break
    return _art(art or (p.get("user") or {}).get("avatar_url"), size)


def map_album(p: dict[str, Any], tracks: list[Track] | None = None) -> Album:
    user = p.get("user") or {}
    return Album(
        id=f"{PREFIX}{p['id']}",
        title=p.get("title") or "Untitled",
        artist=user.get("username", ""),
        artist_id=f"{PREFIX}{user['id']}" if user.get("id") else None,
        cover=_playlist_cover(p, "t300x300"),
        cover_large=_playlist_cover(p, "t500x500"),
        year=_year(p.get("release_date") or p.get("published_at") or p.get("created_at")),
        track_count=p.get("track_count"),
        tracks=tracks or [],
    )


def map_playlist(p: dict[str, Any]) -> CatalogPlaylist:
    user = p.get("user") or {}
    return CatalogPlaylist(
        id=f"{PREFIX}{p['id']}",
        name=p.get("title") or "Untitled",
        description=(p.get("description") or None),
        owner=user.get("username"),
        owner_id=f"{PREFIX}{user['id']}" if user.get("id") else None,
        official=False,
        cover=_playlist_cover(p, "t300x300"),
        cover_large=_playlist_cover(p, "t500x500"),
        track_count=p.get("track_count"),
        followers=p.get("likes_count"),
    )


def map_user(u: dict[str, Any]) -> Artist:
    return Artist(
        id=f"{PREFIX}{u['id']}",
        name=u.get("username") or "Unknown",
        picture=_art(u.get("avatar_url"), "t300x300"),
        picture_large=_art(u.get("avatar_url"), "t500x500"),
        fans=u.get("followers_count"),
    )


# --------------------------------------------------------------------------- #
# Lookups
# --------------------------------------------------------------------------- #
async def _cached(key: str, ttl: float, load):
    hit = _cache.get(key)
    if hit is not None:
        return hit
    value = await load()
    _cache.set(key, value, ttl=ttl)
    return value


async def _full_tracks(items: list[dict[str, Any]]) -> list[Track]:
    """A set's tracks in order. Upstream sends the first few in full and the
    rest as bare ids, which are filled in fifty at a time."""
    missing = [str(t["id"]) for t in items if t.get("id") and not t.get("title")]
    found: dict[str, dict[str, Any]] = {}
    for i in range(0, len(missing), _IDS_BATCH):
        batch = missing[i : i + _IDS_BATCH]
        try:
            rows = await _api("/tracks", {"ids": ",".join(batch)})
        except httpx.HTTPError as exc:
            _log.warning("soundcloud track batch failed: %r", exc)
            continue
        for row in rows or []:
            found[str(row.get("id"))] = row
    out: list[Track] = []
    for item in items:
        full = item if item.get("title") else found.get(str(item.get("id")))
        mapped = map_track(full) if full else None
        if mapped is not None:
            out.append(mapped)
    return out


async def _search_kind(path: str, query: str, limit: int) -> list[dict[str, Any]]:
    data = await _api(path, {"q": query, "limit": limit, "linked_partitioning": 1})
    return list((data or {}).get("collection") or [])


async def search(query: str, *, limit: int = 20) -> SearchResults:
    """Songs, albums, playlists and artists for a query. A section that fails
    is reported in `degraded` rather than failing the whole page."""
    key = f"sc:search:{query.strip().lower()}:{limit}"
    hit = _cache.get(key)
    if hit is not None:
        return hit

    kinds = {
        "tracks": "/search/tracks",
        "albums": "/search/albums",
        "playlists": "/search/playlists_without_albums",
        "artists": "/search/users",
    }
    results = await asyncio.gather(
        *(_search_kind(path, query, limit if kind == "tracks" else 12) for kind, path in kinds.items()),
        return_exceptions=True,
    )
    by_kind: dict[str, list[dict[str, Any]]] = {}
    degraded: list[str] = []
    for kind, result in zip(kinds, results):
        if isinstance(result, BaseException):
            _log.warning("soundcloud search %s failed for %r: %r", kind, query, result)
            degraded.append(kind)
            by_kind[kind] = []
        else:
            by_kind[kind] = result

    out = SearchResults(
        tracks=[t for t in (map_track(r) for r in by_kind["tracks"]) if t is not None],
        albums=[map_album(p) for p in by_kind["albums"] if p.get("id")],
        playlists=[map_playlist(p) for p in by_kind["playlists"] if p.get("id")],
        artists=[map_user(u) for u in by_kind["artists"] if u.get("id")],
        top_kind="track",
        degraded=degraded,
    )
    if not degraded:
        _cache.set(key, out, ttl=_SEARCH_TTL)
    return out


async def get_track(track_id: str) -> Track:
    async def load() -> Track:
        data = await _api(f"/tracks/{raw_id(track_id)}")
        mapped = map_track(data or {})
        if mapped is None:
            raise httpx.HTTPError("SoundCloud track has no details")
        return mapped

    return await _cached(f"sc:track:{raw_id(track_id)}", _ENTITY_TTL, load)


async def _get_set(set_id: str) -> tuple[dict[str, Any], list[Track]]:
    async def load():
        data = await _api(f"/playlists/{raw_id(set_id)}")
        return data, await _full_tracks(list(data.get("tracks") or []))

    return await _cached(f"sc:set:{raw_id(set_id)}", _ENTITY_TTL, load)


async def get_album(album_id: str) -> Album:
    data, tracks = await _get_set(album_id)
    return map_album(data, tracks)


async def get_playlist(playlist_id: str, *, offset: int = 0, limit: int = 100) -> CatalogPlaylistPage:
    data, tracks = await _get_set(playlist_id)
    head = map_playlist(data)
    return CatalogPlaylistPage(
        **head.model_dump(),
        tracks=tracks[offset : offset + limit],
        offset=offset,
        total=len(tracks),
    )


async def get_artist(artist_id: str) -> Artist:
    uid = raw_id(artist_id)

    async def load() -> Artist:
        user, top, albums = await asyncio.gather(
            _api(f"/users/{uid}"),
            _api(f"/users/{uid}/toptracks", {"limit": 20}),
            _api(f"/users/{uid}/albums", {"limit": 20}),
            return_exceptions=True,
        )
        if isinstance(user, BaseException):
            raise user
        if isinstance(top, BaseException) or not (top or {}).get("collection"):
            # Accounts without enough plays have no "top tracks": newest instead.
            try:
                top = await _api(f"/users/{uid}/tracks", {"limit": 20})
            except httpx.HTTPError:
                top = {}
        artist = map_user(user)
        top_tracks = [t for t in (map_track(r) for r in (top or {}).get("collection") or []) if t]
        album_rows = [] if isinstance(albums, BaseException) else (albums or {}).get("collection") or []
        return artist.model_copy(
            update={
                "top_tracks": top_tracks,
                "albums": [map_album(p) for p in album_rows if p.get("id")],
            }
        )

    return await _cached(f"sc:user:{uid}", _ENTITY_TTL, load)


class SoundCloudProvider(MetadataProvider):
    """The provider shape, so catalog endpoints can treat it like Spotify's."""

    name = "soundcloud"

    async def search(self, query: str, *, limit: int = 20) -> SearchResults:
        return await search(query, limit=limit)

    async def get_home(self) -> HomeResponse:  # pragma: no cover - not offered
        raise NotImplementedError("SoundCloud has no home feed in Audra")

    async def get_home_section(self, section_id: str) -> HomeSection | None:  # pragma: no cover
        return None

    async def get_album(self, album_id: str) -> Album:
        return await get_album(album_id)

    async def get_artist(self, artist_id: str) -> Artist:
        return await get_artist(artist_id)

    async def get_track(self, track_id: str) -> Track:
        return await get_track(track_id)

    async def get_playlist(
        self, playlist_id: str, *, offset: int = 0, limit: int = 100
    ) -> CatalogPlaylistPage:
        return await get_playlist(playlist_id, offset=offset, limit=limit)


PROVIDER = SoundCloudProvider()
