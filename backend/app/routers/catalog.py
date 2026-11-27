"""Catalog + playback: search, browse, detail, stream resolution, audio proxy."""

from __future__ import annotations

import asyncio
import re
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .. import crud, models
from ..database import SessionLocal
from ..schemas import (
    Album,
    Artist,
    CatalogPlaylistPage,
    CatalogPlaylistSaved,
    HomeResponse,
    HomeSection,
    SearchResults,
    TrackSnapshot,
    StreamInfo,
    Track,
    TrackCandidate,
    TrackCandidates,
    LyricsOut,
    LyricLineOut,
)
from ..services import http_client, ytdlp, lyrics as lyrics_service
from ..services.ids import LEGACY_SOURCE, canonical_track_id, parse_entity_id
from ..services.provider_base import MetadataProvider
from ..services import playback_resolver, soundcloud, stream_stitch, youtube_fast
from ..services.provider_registry import resolve_provider
from ..services.search_dedup import dedupe_artist_top_tracks, dedupe_search_results
from ..services.spotify_auth import SpotifyAuthError
from ..services.spotify_http import raise_spotify_auth
from ..services.spotify_page import fetch_track_from_embed
from ..services.spotify import SpotifyProvider
from ..services.spotify_audio_relay import resolve_spotify_audio_profile_id
from ..services.spotify_browser import ensure_browser_m4a, invalidate_browser_m4a
from ..services.spotify_hls import playback_mode
from ..services.spotify_stream import (
    SpotifyStream,
    SpotifyTrackInfo,
    fetch_track_metadata,
    invalidate_profile_session,
    resolve_spotify_stream,
    resolve_spotify_stream_with_fallback,
)
from logging import getLogger as _getLogger

_log = _getLogger(__name__)

router = APIRouter(prefix="/api", tags=["catalog"])

_PROXY_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)

# Tracks where YouTube resolution recently failed — skip yt-dlp and use preview.
#
# Kept short on purpose. At 45 minutes a single transient failure (a yt-dlp
# hiccup, a network blip) silently pinned a track to a 30-second clip for most
# of an hour, and no retry ever happened in that window — so a brief outage
# kept degrading playback long after the cause was gone. A few minutes is
# enough to stop hammering a genuinely unresolvable track without turning a
# blip into a lasting downgrade.
_PREVIEW_FALLBACK: dict[str, tuple[datetime, Playable]] = {}
_PREVIEW_FALLBACK_TTL = timedelta(minutes=5)

# Hard cap on cold YouTube resolution.
#
# This was 8s whenever the track had a preview, on the theory that a preview is
# "good enough" to avoid making anyone wait. In practice that traded the actual
# song for a 30-second excerpt at the first sign of load — a typical resolve is
# ~4s, so the margin was thin — and the client no longer bridges through the
# preview at all, it just shows a loading state. So every track now gets a real
# budget and the preview is a true last resort, not a routine shortcut.
_RESOLVE_TIMEOUT_SEC = 30.0


@dataclass(slots=True)
class Playable:
    url: str
    container: str
    source: str  # "youtube" | "preview" | "spotify"
    codec: str | None
    bitrate: int
    duration: int
    # YouTube video the URL belongs to — purely for logging/probing, so an
    # upstream failure names the exact video and not just the track.
    video_id: str | None = None
    # Ranker could not confidently identify the recording — the client should
    # offer the shortlist rather than silently play a cover or a live cut.
    needs_choice: bool = False


# In-memory Spotify stream state: cache_key → (audio_key_bytes, cdn_url)
_spotify_streams: dict[str, tuple[bytes, str]] = {}

# Spotify stream resolution cache + inflight dedup
_spotify_resolve_cache: dict[str, tuple[SpotifyStream, float]] = {}
_SPOTIFY_CACHE_TTL = 600.0  # 10 minutes — CDN URLs are stable within session
_spotify_resolve_inflight: dict[str, asyncio.Future] = {}


def _cache_key_variants(track_id: str) -> list[str]:
    """All SQLite / memory keys that may refer to the same stream."""
    source, raw = parse_entity_id(track_id)
    keys = [track_id, canonical_track_id(track_id)]
    if source == LEGACY_SOURCE:
        # Legacy rows were saved under the bare numeric id.
        keys.extend([raw, f"{LEGACY_SOURCE}:{raw}"])
    # Preserve order, drop dupes.
    return list(dict.fromkeys(k for k in keys if k))


def _read_cache(track_id: str) -> ytdlp.ResolvedStream | None:
    db = SessionLocal()
    try:
        for key in _cache_key_variants(track_id):
            cached = crud.get_cached_stream(db, key)
            if cached:
                return cached
        return None
    finally:
        db.close()


def _write_cache(resolved: ytdlp.ResolvedStream) -> None:
    db = SessionLocal()
    try:
        crud.save_cached_stream(db, resolved)
    finally:
        db.close()


def _is_legacy_id(entity_id: str) -> bool:
    """An id issued by the removed Deezer catalog: `deezer:…` or bare numeric.

    Deezer ids are always numeric, so a bare base62 id (a Spotify id someone
    sent without its prefix) is never mistaken for one.
    """
    if ":" not in entity_id:
        return entity_id.isdigit()
    return entity_id.split(":", 1)[0] == LEGACY_SOURCE


def _reject_legacy_id(entity_id: str, kind: str) -> None:
    """Refuse to look up an old Deezer id anywhere.

    The provider would misread it as a Spotify id and answer with something
    unrelated, which is worse than an honest 404. Legacy *tracks* still play —
    from their library snapshot, via `_resolve_meta` — but their albums and
    artists cannot be opened.
    """
    if _is_legacy_id(entity_id):
        raise HTTPException(
            status_code=404,
            detail=f"This {kind} is from the old catalog and can no longer be opened.",
        )


def _stored_snapshot_track(track_id: str) -> Track | None:
    """Rebuild a track from the library snapshot saved when the user added it.

    Legacy Deezer ids are the problem this solves. A row liked back when Deezer
    was the metadata source keeps its bare numeric id forever, and those ids do
    not describe the same song anymore: `3893300941` is stored as Fred again..'s
    "leavemealone" but Deezer now answers it with Ariana Grande's "34+35 -
    Remix" — so asking Deezer produced a completely different song. The
    snapshot is what the user actually saved, so it is the honest source.
    """
    db = SessionLocal()
    try:
        for key in _cache_key_variants(track_id):
            row = crud.get_stored_track_meta(db, key)
            if row is None:
                continue
            title = (row.title or "").strip()
            artist = (row.artist or "").strip()
            if not title:
                continue
            return Track(
                id=track_id,
                title=title,
                artist=artist,
                album=row.album,
                duration=row.duration or 0,
                isrc=row.isrc,
            )
        return None
    finally:
        db.close()


def _read_track_choice(track_id: str) -> str | None:
    db = SessionLocal()
    try:
        return crud.get_track_video_choice(db, track_id)
    finally:
        db.close()


def _write_track_choice(track_id: str, video_id: str) -> None:
    db = SessionLocal()
    try:
        crud.set_track_video_choice(db, track_id, video_id)
    finally:
        db.close()


def _catalog_provider(
    db: Session,
    profile_id: int | None,
    source: str | None,
) -> MetadataProvider:
    return resolve_provider(db, profile_id=profile_id, source_override=source)


def _catalog_provider_scoped(
    profile_id: int | None,
    source: str | None,
    entity_id: str | None = None,
) -> MetadataProvider:
    """Resolve provider without holding a DB connection during metadata HTTP.

    A `soundcloud:` id always belongs to SoundCloud, whatever the profile's
    Spotify preference: the id says which catalog it came from.
    """
    if soundcloud.is_soundcloud_id(entity_id):
        return soundcloud.PROVIDER
    db = SessionLocal()
    try:
        return _catalog_provider(db, profile_id, source)
    finally:
        db.close()


async def _provider_for_track(
    db: Session,
    track_id: str,
    profile_id: int | None,
    source: str | None,
) -> MetadataProvider:
    # A SoundCloud track is looked up on SoundCloud; everything else on
    # Spotify, where the profile's preference (connected account or guest
    # pool) is the whole decision.
    if soundcloud.is_soundcloud_id(track_id):
        return soundcloud.PROVIDER
    return resolve_provider(db, profile_id=profile_id, source_override=source)


# --------------------------------------------------------------------------- #
# Playback delivery mode
# --------------------------------------------------------------------------- #
@router.get("/playback/mode")
async def get_playback_mode() -> dict[str, object]:
    """Which delivery the origin's measured link supports.

    `file`: link is fast enough to download + transcode a whole track in
    seconds — the client should use the fully-prepared /stream path (zero
    stutter, gapless, scrubbable). `hls`: thin link — progressive segments are
    the only way audio starts before the download finishes.
    """
    return await playback_mode()


# --------------------------------------------------------------------------- #
# Metadata
# --------------------------------------------------------------------------- #
@router.get("/search", response_model=SearchResults)
async def search(
    q: str = Query(min_length=1),
    limit: int = 20,
    profile_id: int | None = None,
    source: str | None = None,
    catalog: str | None = Query(default=None, pattern="^(spotify|soundcloud)$"),
) -> SearchResults:
    """Search Spotify (the main catalog) or, when asked, SoundCloud.

    SoundCloud is metadata only: its tracks play through the same YouTube
    resolver as Spotify's, searched with the cleaned title and artist.
    """
    if catalog == "soundcloud":
        try:
            found = await soundcloud.search(q, limit=limit)
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502, detail="SoundCloud search failed — try again in a moment."
            ) from exc
        deduped = dedupe_search_results(found)
        playback_resolver.remember_tracks(deduped.tracks)
        playback_resolver.schedule_prefetch(deduped.tracks, batch=f"search:{profile_id}")
        return deduped
    provider = _catalog_provider_scoped(profile_id, source)
    # Ask YouTube about the listener's words while Spotify is still answering.
    # Its top hits usually include the top track's upload, so that track's
    # resolve starts with candidates already in hand — and the request warms
    # the connection to youtube.com either way.
    early = _early_youtube_search(q)
    try:
        results = await provider.search(q, limit=limit)
    except SpotifyAuthError as exc:
        _cancel(early)
        raise_spotify_auth(exc)
    except TimeoutError as exc:
        _cancel(early)
        # The provider bounds its own upstream call, so reaching here means the
        # request genuinely exceeded budget and no stale result was available.
        raise HTTPException(
            status_code=504,
            detail="Search timed out — try again in a moment.",
        ) from exc
    except httpx.HTTPError as exc:
        _cancel(early)
        raise HTTPException(status_code=502, detail=f"Search failed: {exc}") from exc
    # Dedup happens here, after the provider and after its cache, so all three
    # providers get it and `SpotifyProvider._track_live` — which scans raw
    # search hits for an exact id — never loses the row it is looking for.
    #
    # A response with every section empty *and* `degraded` set is still a 200:
    # the client renders it as an error with retry, never as "no results".
    deduped = dedupe_search_results(results)
    # People read results for a second or more before tapping; resolving the
    # top few in that window is what makes the tap instant.
    playback_resolver.remember_tracks(deduped.tracks)
    started = playback_resolver.schedule_prefetch(
        deduped.tracks,
        batch=f"search:{profile_id}",
        seed_first=early,
    )
    if not started:
        _cancel(early)
    return deduped


def _early_youtube_search(query: str) -> asyncio.Task | None:
    if not youtube_fast.ENABLED:
        return None

    async def run() -> list[ytdlp.Candidate] | None:
        # Speculative: yields to any foreground resolve like other prefetch.
        ytdlp.current_priority.set(ytdlp.PriorityRef(ytdlp.Priority.PREFETCH))
        return await youtube_fast.search(query, limit=6)

    return asyncio.create_task(run(), name=f"early-search:{query[:40]}")


def _cancel(task: asyncio.Task | None) -> None:
    if task is not None and not task.done():
        task.cancel()


def _home_tracks(home: HomeResponse) -> list[Track]:
    tracks = list(home.quick_access)
    for section in home.sections:
        tracks.extend(section.tracks)
    return tracks


# Quick access is the handful of tiles people tap straight after opening the
# app — resolving them at load is what makes the first tap of a session land.
_HOME_PREFETCH = 4


@router.get("/home", response_model=HomeResponse)
async def home(
    profile_id: int | None = None,
    source: str | None = None,
) -> HomeResponse:
    provider = _catalog_provider_scoped(profile_id, source)
    try:
        found = await asyncio.wait_for(provider.get_home(), timeout=25.0)
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail="Home feed timed out — try again in a moment.",
        ) from exc
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Home failed: {exc}") from exc
    playback_resolver.remember_tracks(_home_tracks(found))
    playback_resolver.schedule_prefetch(
        found.quick_access, batch=f"home:{profile_id}", limit=_HOME_PREFETCH
    )
    return found


@router.get("/home/sections/{section_id}", response_model=HomeSection)
async def home_section(
    section_id: str,
    profile_id: int | None = None,
    source: str | None = None,
) -> HomeSection:
    """One home row in full — what its "Show all" opens."""
    provider = _catalog_provider_scoped(profile_id, source)
    try:
        found = await asyncio.wait_for(provider.get_home_section(section_id), timeout=25.0)
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail="This section timed out — try again in a moment.",
        ) from exc
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Section failed: {exc}") from exc
    if found is None:
        # The feed was rebuilt (new likes or plays, or a new editorial day)
        # and this row is gone; the client goes back to home.
        raise HTTPException(status_code=404, detail="This section is no longer on your home.")
    playback_resolver.remember_tracks(found.tracks)
    return found


@router.get("/albums/{album_id}", response_model=Album)
async def album(
    album_id: str,
    profile_id: int | None = None,
    source: str | None = None,
) -> Album:
    _reject_legacy_id(album_id, "album")
    provider = _catalog_provider_scoped(profile_id, source, album_id)
    try:
        found = await provider.get_album(album_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=404, detail="Album not found") from exc
    # Hints only: the client's TrackList asks for the visible rows it renders.
    playback_resolver.remember_tracks(found.tracks)
    return found


@router.get("/artists/{artist_id}", response_model=Artist)
async def artist(
    artist_id: str,
    profile_id: int | None = None,
    source: str | None = None,
) -> Artist:
    _reject_legacy_id(artist_id, "artist")
    provider = _catalog_provider_scoped(profile_id, source, artist_id)
    try:
        found = await provider.get_artist(artist_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=404, detail="Artist not found") from exc
    found = dedupe_artist_top_tracks(found)
    playback_resolver.remember_tracks(found.top_tracks)
    return found


# --------------------------------------------------------------------------- #
# Catalog playlists (Spotify's public playlists: editorial and community)
# --------------------------------------------------------------------------- #
#: Most tracks one "save to library" copies. Some community playlists run to
#: ten thousand songs; past this a saved copy stops being a playlist anyone
#: plays through and becomes a 50-request import.
_SAVE_MAX_TRACKS = 1000


def _playlist_uri(playlist_id: str) -> str:
    """The key a saved copy is found by: `spotify:playlist:x` or `soundcloud:playlist:x`."""
    source, raw = parse_entity_id(playlist_id, default_source="spotify")
    return f"{source}:playlist:{raw}"


def _saved_copy_id(profile_id: int, playlist_id: str) -> int | None:
    db = SessionLocal()
    try:
        saved = crud.find_playlist_by_spotify_uri(db, profile_id, _playlist_uri(playlist_id))
        return saved.id if saved is not None else None
    finally:
        db.close()


async def _fetch_catalog_playlist(
    provider: MetadataProvider, playlist_id: str, *, offset: int, limit: int
) -> CatalogPlaylistPage:
    try:
        return await provider.get_playlist(playlist_id, offset=offset, limit=limit)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504, detail="Playlist timed out — try again in a moment."
        ) from exc
    except httpx.HTTPStatusError as exc:
        if exc.response is not None and exc.response.status_code == 404:
            raise HTTPException(status_code=404, detail="Playlist not found") from exc
        raise HTTPException(status_code=502, detail="Playlist failed to load") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Playlist failed to load") from exc


@router.get("/catalog/playlists/{playlist_id}", response_model=CatalogPlaylistPage)
async def catalog_playlist(
    playlist_id: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=200),
    profile_id: int | None = None,
    source: str | None = None,
) -> CatalogPlaylistPage:
    """A public Spotify playlist — official or community — one page at a time.

    Separate from `/api/playlists/{id}`, which serves the listener's own
    library playlists by integer id.
    """
    _reject_legacy_id(playlist_id, "playlist")
    provider = _catalog_provider_scoped(profile_id, source, playlist_id)
    page = await _fetch_catalog_playlist(provider, playlist_id, offset=offset, limit=limit)
    playback_resolver.remember_tracks(page.tracks)
    saved = (
        await run_in_threadpool(_saved_copy_id, profile_id, page.id)
        if profile_id is not None
        else None
    )
    return page.model_copy(update={"saved_playlist_id": saved})


def _save_copy(
    profile_id: int, page: CatalogPlaylistPage, tracks: list[Track]
) -> int:
    db = SessionLocal()
    try:
        if db.get(models.Profile, profile_id) is None:
            raise HTTPException(status_code=404, detail="Profile not found")
        saved = crud.upsert_spotify_playlist(
            db,
            profile_id,
            spotify_uri=_playlist_uri(page.id),
            name=page.name,
            description=page.description,
            tracks=[TrackSnapshot.model_validate(t.model_dump()) for t in tracks],
        )
        return int(saved.id)
    finally:
        db.close()


@router.post(
    "/profiles/{profile_id}/catalog-playlists/{playlist_id}",
    response_model=CatalogPlaylistSaved,
)
async def save_catalog_playlist(
    profile_id: int, playlist_id: str, source: str | None = None
) -> CatalogPlaylistSaved:
    """Copy a public playlist into the listener's library.

    Keyed on the Spotify uri, so saving again refreshes the same library
    playlist with the current tracklist instead of creating a duplicate.
    """
    _reject_legacy_id(playlist_id, "playlist")
    provider = _catalog_provider_scoped(profile_id, source, playlist_id)
    first = await _fetch_catalog_playlist(provider, playlist_id, offset=0, limit=200)
    tracks = list(first.tracks)
    total = first.total
    offset = first.offset + len(first.tracks)
    while offset < min(total, _SAVE_MAX_TRACKS) and first.tracks:
        page = await _fetch_catalog_playlist(provider, playlist_id, offset=offset, limit=200)
        if not page.tracks:
            break
        tracks.extend(page.tracks)
        offset += len(page.tracks)
    tracks = tracks[:_SAVE_MAX_TRACKS]
    saved_id = await run_in_threadpool(_save_copy, profile_id, first, tracks)
    return CatalogPlaylistSaved(
        playlist_id=saved_id,
        track_count=len(tracks),
        truncated=total > len(tracks),
    )


class PrefetchRequest(BaseModel):
    """Tracks a client is about to show, in display order."""

    profile_id: int | None = None
    #: Which surface is asking, e.g. "playlist:12". A newer request from the
    #: same profile and surface supersedes the older one's queued guesses.
    surface: str = Field(default="list", max_length=64)
    tracks: list[Track] = Field(default_factory=list, max_length=20)


@router.post("/playback/prefetch", status_code=202)
async def prefetch(payload: PrefetchRequest) -> dict[str, int]:
    """Resolve the first few tracks of a list the client just rendered.

    Metadata the server has already returned itself wins over what the client
    sends, so a client can only ask *which* tracks to warm, not redefine what
    a known track is.
    """
    known = [playback_resolver.hint(t.id) or t for t in payload.tracks]
    playback_resolver.remember_tracks(
        [t for t in payload.tracks if playback_resolver.hint(t.id) is None]
    )
    started = playback_resolver.schedule_prefetch(
        known, batch=f"client:{payload.profile_id}:{payload.surface.split(':')[0]}"
    )
    return {"scheduled": started}


@router.post("/playback/warm/{track_id}", status_code=202)
async def warm(track_id: str, profile_id: int | None = None) -> dict[str, int]:
    """A finger is resting on this track's row: start resolving it, quietly.

    Touch-down is not a tap. On a phone most touches on a list are the start
    of a scroll, and this used to go through `stream-info`, which treats the
    request as the listener's newest choice: foreground priority, and
    `claim_foreground` demoting whatever they had actually tapped. Scrolling
    a list while a song was still resolving pushed that song to the back.

    Here the work is a prefetch-priority guess, tagged per profile so a newer
    touch supersedes an older one that has not started, and it never claims
    the foreground. The tap that follows goes through `stream-info` as
    before, which upgrades this same job instead of starting another.
    """
    cid = canonical_track_id(track_id)
    known = playback_resolver.hint(cid)
    if known is None:
        # Only rows this server has already served can be warmed: a guess
        # with no title to search for would cost a metadata round trip.
        return {"scheduled": 0}
    started = playback_resolver.schedule_prefetch(
        [known], batch=f"touch:{profile_id}", limit=1
    )
    return {"scheduled": started}


@router.get("/tracks/{track_id}", response_model=Track)
async def track(
    track_id: str,
    profile_id: int | None = None,
    source: str | None = None,
) -> Track:
    _reject_legacy_id(track_id, "track")
    db = SessionLocal()
    try:
        provider = await _provider_for_track(db, track_id, profile_id, source)
    finally:
        db.close()
    try:
        return await provider.get_track(track_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=404, detail="Track not found") from exc


# --------------------------------------------------------------------------- #
# Playback resolution
# --------------------------------------------------------------------------- #
def _preview_playable(meta: Track) -> Playable | None:
    if not meta.preview:
        return None
    return Playable(
        url=meta.preview,
        container="mp3",
        source="preview",
        codec="mp3",
        bitrate=128,
        duration=min(meta.duration, 30) or 30,
    )


def _get_preview_fallback(cache_key: str) -> Playable | None:
    entry = _PREVIEW_FALLBACK.get(cache_key)
    if entry is None:
        return None
    until, playable = entry
    if datetime.now(timezone.utc) >= until:
        _PREVIEW_FALLBACK.pop(cache_key, None)
        return None
    return playable


def _mark_preview_fallback(cache_key: str, playable: Playable) -> None:
    _PREVIEW_FALLBACK[cache_key] = (
        datetime.now(timezone.utc) + _PREVIEW_FALLBACK_TTL,
        playable,
    )


def _playable_from_cached(
    cached: ytdlp.ResolvedStream, fallback_duration: int = 0
) -> Playable:
    return Playable(
        url=cached.url,
        container=cached.container,
        source="youtube",
        codec=cached.codec,
        bitrate=cached.bitrate,
        duration=cached.duration or fallback_duration,
        video_id=cached.video_id,
    )


async def _try_cached_playable(
    cache_key: str, *, fallback_duration: int = 0
) -> Playable | None:
    """Memory → SQLite cache lookup without any metadata HTTP."""
    mem = ytdlp.get_cached(cache_key)
    if mem and not mem.expired:
        return _playable_from_cached(mem, fallback_duration)

    cached = await run_in_threadpool(_read_cache, cache_key)
    if cached and not cached.expired:
        ytdlp.remember(cached)
        return _playable_from_cached(cached, fallback_duration)

    # An expired row is deliberately kept: its URL is dead but its video id is
    # still the right match, and the resolver re-extracts that one video
    # (one request, no search) instead of starting over. The next resolve
    # overwrites the row.
    return None


def _spotify_duration_sec(duration: int) -> int:
    """Librespot track.duration is milliseconds; API uses seconds."""
    if duration <= 0:
        return 0
    if duration > 10_000:
        return duration // 1000
    return duration


async def _resolve_spotify_via_pool(
    failed_profile_id: int, raw_id: str
) -> SpotifyStream | None:
    """Retry audio resolution through OTHER connected accounts in the pool.

    Free accounts get their audio-key requests denied by Spotify
    ("Audio key error, code: 1").  This function retries through every other
    connected profile.  Each profile's resolve_spotify_stream_with_fallback
    now has format fallback + web-player HTTP API built in — so even if ALL
    pool members are free, each one tries the full free-account chain
    (format 0 → web API → sibling search) before we give up.
    """
    from ..database import SessionLocal
    from ..services.spotify_guest_pool import list_pool_profile_ids

    db = SessionLocal()
    try:
        pool = [p for p in list_pool_profile_ids(db) if p != failed_profile_id]
    finally:
        db.close()

    if not pool:
        _log.info(
            "Pool relay: no alternate profiles available for %s — "
            "each profile must resolve from its own free account",
            raw_id,
        )
        return None

    for pid in pool[:2]:
        try:
            stream = await resolve_spotify_stream_with_fallback(pid, raw_id)
        except Exception as exc:
            _log.warning(
                "Pool relay via profile %s failed for %s: %r", pid, raw_id, exc
            )
            continue
        if stream is not None:
            _log.info("Spotify audio relayed via profile %s for %s", pid, raw_id)
            return stream
    _log.info(
        "Pool relay: ALL profiles failed for %s (all free? falling through)",
        raw_id,
    )
    return None


async def _resolve_spotify_cached(
    profile_id: int, cache_key: str, raw_id: str
) -> SpotifyStream | None:
    """Resolve a Spotify stream with cache + concurrent-call dedup."""
    now = time.monotonic()

    # ── Fresh cache hit ──
    cached = _spotify_resolve_cache.get(cache_key)
    if cached is not None:
        stream, ts = cached
        if now - ts < _SPOTIFY_CACHE_TTL:
            return stream
        _spotify_resolve_cache.pop(cache_key, None)

    # ── Inflight dedup — another caller is already resolving this track ──
    inflight = _spotify_resolve_inflight.get(cache_key)
    if inflight is not None:
        try:
            return await inflight
        except Exception:
            return None

    # ── Fresh resolve ──
    future = asyncio.get_event_loop().create_future()
    _spotify_resolve_inflight[cache_key] = future
    try:
        stream = await resolve_spotify_stream_with_fallback(profile_id, raw_id)
        if stream is None:
            stream = await _resolve_spotify_via_pool(profile_id, raw_id)
        if stream is not None:
            _spotify_resolve_cache[cache_key] = (stream, now)
        future.set_result(stream)
        return stream
    except Exception as exc:
        _log.warning(
            "Spotify audio resolution failed for %s (profile %s): %r",
            cache_key,
            profile_id,
            exc,
        )
        invalidate_profile_session(profile_id)
        # The profile's own account failing (audio-key denial, dead session)
        # must not fail the user — other pool accounts can serve the bytes.
        stream = await _resolve_spotify_via_pool(profile_id, raw_id)
        if stream is not None:
            _spotify_resolve_cache[cache_key] = (stream, now)
            future.set_result(stream)
            return stream
        invalidate_browser_m4a(cache_key)
        _spotify_resolve_cache.pop(cache_key, None)
        future.set_exception(exc)
        return None
    finally:
        _spotify_resolve_inflight.pop(cache_key, None)


async def _resolve_mercury_meta(
    profile_id: int,
    raw_track_id: str,
    *,
    audio_profile_id: int | None = None,
) -> Track | None:
    """Fetch Spotify Mercury metadata and return a minimal Track for yt-dlp fallback."""
    from ..schemas import Track as TrackSchema

    pid = audio_profile_id if audio_profile_id is not None else profile_id
    if pid is None:
        return None

    info = await fetch_track_metadata(pid, raw_track_id)
    if info is None:
        return None
    return TrackSchema(
        id=f"spotify:{raw_track_id}",
        title=info.name,
        artist=info.artist_name,
        duration=info.duration_ms,
    )


async def _resolve_meta(
    track_id: str, *, profile_id: int | None, source: str | None
) -> Track:
    """The catalog description of a track: what YouTube is searched WITH.

    Order is cheapest-correct first:
    1. A legacy Deezer id (saved before Deezer was removed) uses its library
       snapshot — the only description of it that still exists. It is never
       looked up: it is not a Spotify id, and even on Deezer those ids had
       drifted (one liked as "leavemealone" came back as an Ariana Grande
       remix). No snapshot means no way to play it: 404.
    2. A hint: the track exactly as this server just returned it in a search,
       album, artist, home or list response. This skips a 1–1.4s Spotify
       metadata round trip on every tap, which was a third of a cold start.
    3. For a Spotify id, the public embed page (~0.13–0.45s): title, artist
       and real duration, which is everything a YouTube search uses. The full
       provider lookup (~1s) adds only album and an ISRC that `searchDesktop`
       does not even return, so it is not worth waiting for here.
    4. The Spotify provider (Pathfinder GQL).
    """
    cache_key = canonical_track_id(track_id)
    source_type, raw_id = parse_entity_id(cache_key)

    if source_type == LEGACY_SOURCE:
        meta = await run_in_threadpool(_stored_snapshot_track, cache_key)
        if meta is None:
            raise HTTPException(
                status_code=404,
                detail="This track is from the old catalog and has no saved details.",
            )
        _log.info(
            "Legacy id %s resolved from library snapshot: %r — %r",
            cache_key,
            meta.title,
            meta.artist,
        )
        return meta

    hinted = playback_resolver.hint(cache_key)
    if hinted is not None:
        return hinted

    if source_type == "spotify" and raw_id:
        try:
            embedded = await asyncio.wait_for(fetch_track_from_embed(raw_id), timeout=3.0)
        except Exception:  # noqa: BLE001 — the provider below is the fallback
            embedded = None
        if embedded is not None and embedded.title and embedded.title != "Unknown":
            return embedded.model_copy(update={"id": cache_key})

    try:
        db = SessionLocal()
        try:
            provider = await _provider_for_track(db, track_id, profile_id, source)
        finally:
            db.close()
        return await provider.get_track(track_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=404, detail="Track not found") from exc


async def _start_resolution(
    track_id: str,
    *,
    profile_id: int | None,
    source: str | None,
    ignore_known: bool = False,
) -> tuple[Track, playback_resolver.Job]:
    """The (shared) foreground job for this track, started immediately.

    Metadata is not awaited here. The job loads it only if it has to search:
    a track whose video is already known — pinned, or resolved before and
    merely expired — goes straight to extraction and never needs its title.
    """
    job = playback_resolver.active_job(track_id)
    if job is not None and not ignore_known:
        job.upgrade()
    else:
        cache_key = canonical_track_id(track_id)
        hinted = playback_resolver.hint(cache_key)
        if hinted is not None:
            job = playback_resolver.start(
                hinted,
                priority=playback_resolver.Priority.FOREGROUND,
                ignore_known=ignore_known,
            )
        else:
            job = playback_resolver.start(
                Track(id=cache_key, title="", artist=""),
                priority=playback_resolver.Priority.FOREGROUND,
                ignore_known=ignore_known,
                meta_loader=lambda: _resolve_meta(track_id, profile_id=profile_id, source=source),
            )
    # Newest tap wins: whatever this listener was waiting on before is demoted.
    playback_resolver.claim_foreground(profile_id, job)
    return job.track, job


def _fallback_or_fail(job: playback_resolver.Job) -> Playable:
    """Preview clip as the genuine last resort, else the job's own error or a 502."""
    if isinstance(job.error, HTTPException):
        raise job.error
    if isinstance(job.error, SpotifyAuthError):
        raise_spotify_auth(job.error)
    meta = job.track
    if meta.preview:
        preview = _preview_playable(meta)
        if preview:
            _mark_preview_fallback(job.key, preview)
            return preview
    raise HTTPException(status_code=502, detail="No playable source for this track")


async def _resolve_playable(
    track_id: str,
    *,
    profile_id: int | None = None,
    source: str | None = None,
    force: bool = False,
    ignore_known: bool = False,
) -> Playable:
    """The full-length playable for a track, waiting for extraction if needed.

    ALL playback is YouTube: Spotify supplies metadata only, and librespot
    audio is retired, so this never returns source="spotify".

    `force` skips the cached URL (it just failed upstream) but still reuses
    its video: the URL is dead, the match is not. `ignore_known` also drops
    the remembered video and searches from scratch.
    """
    cache_key = canonical_track_id(track_id)
    if not force:
        hit = await _try_cached_playable(cache_key)
        if hit:
            return hit

    _, job = await _start_resolution(
        track_id, profile_id=profile_id, source=source, ignore_known=ignore_known
    )
    return await _playable_from_job(job)


async def _playable_from_job(job: playback_resolver.Job) -> Playable:
    """Wait for a job's full extraction and describe it as a Playable."""
    try:
        resolved = await asyncio.wait_for(
            asyncio.shield(job.full), timeout=_RESOLVE_TIMEOUT_SEC
        )
    except asyncio.TimeoutError:
        resolved = None
    if resolved is None:
        return _fallback_or_fail(job)

    chosen = job.pick.result() if job.pick.done() else None
    return Playable(
        url=resolved.url,
        container=resolved.container,
        source="youtube",
        codec=resolved.codec,
        bitrate=resolved.bitrate,
        duration=resolved.duration or job.track.duration,
        video_id=resolved.video_id,
        needs_choice=bool(chosen is not None and not chosen.confident),
    )


@router.get("/tracks/{track_id}/stream-info", response_model=StreamInfo)
async def stream_info(
    track_id: str,
    request: Request,
    profile_id: int | None = None,
    source: str | None = None,
) -> StreamInfo:
    """Duration and match confidence for a track, as early as they are known.

    Answers as soon as the video is *picked* (~0.4s cold) rather than after
    extraction: the client loads `/stream` in parallel, and that path starts
    audio from the bridge URL on the same pick. Extraction continues in the
    background and is cached for every later request.
    """
    cid = canonical_track_id(track_id)
    cached = await _try_cached_playable(cid)
    if cached is None:
        _, job = await _start_resolution(
            track_id, profile_id=profile_id, source=source
        )
        try:
            chosen = await asyncio.wait_for(
                asyncio.shield(job.pick), timeout=_RESOLVE_TIMEOUT_SEC
            )
        except asyncio.TimeoutError:
            chosen = None
        if chosen is None:
            fallback = _fallback_or_fail(job)
            return StreamInfo(
                track_id=cid,
                source=fallback.source,
                container=fallback.container,
                codec=fallback.codec,
                bitrate=fallback.bitrate,
                duration=fallback.duration,
                stream_path=f"/api/stream/{cid}",
            )
        done = job.full.result() if job.full.done() else None
        return StreamInfo(
            track_id=cid,
            source="youtube",
            container=done.container if done else "m4a",
            codec=done.codec if done else "mp4a.40.2",
            bitrate=done.bitrate if done else 0,
            duration=(done.duration if done else 0) or chosen.duration or job.track.duration,
            stream_path=f"/api/stream/{cid}",
            needs_choice=not chosen.confident,
            video_id=(done.video_id if done else None) or chosen.video_id,
        )
    playable = cached

    if playable.source == "spotify":
        keys = _spotify_streams.get(cid)
        if keys is None:
            raise HTTPException(status_code=502, detail="Spotify stream info not found")
        audio_key, cdn_url = keys
        try:
            await ensure_browser_m4a(cid, audio_key, cdn_url)
        except Exception as exc:
            _log.warning("Spotify prepare failed for %s: %r", cid, exc)
            invalidate_browser_m4a(cid)
            raise HTTPException(
                status_code=502, detail="Spotify playback preparation failed"
            ) from exc

    return StreamInfo(
        track_id=cid,
        source=playable.source,
        container=playable.container,
        codec=playable.codec,
        bitrate=playable.bitrate,
        duration=playable.duration,
        stream_path=f"/api/stream/{cid}",
        needs_choice=playable.needs_choice,
        video_id=playable.video_id if playable.source == "youtube" else None,
    )


import json as _json


def _read_lyrics_cache(track_id: str):
    db = SessionLocal()
    try:
        return crud.get_cached_lyrics(db, track_id)
    finally:
        db.close()


def _set_lyrics_offset(track_id, offset_ms):
    db = SessionLocal()
    try:
        crud.set_lyrics_offset(db, track_id, offset_ms)
    finally:
        db.close()


def _write_lyrics_cache(track_id, synced_json, plain, source, dur):
    db = SessionLocal()
    try:
        crud.save_cached_lyrics(
            db, track_id, synced_json=synced_json, plain=plain,
            source=source, provider_duration=dur,
        )
    finally:
        db.close()


# The auto-scale is clamped to a sane band: a real master-vs-upload difference
# is a few percent, so anything past ±25% is a bad duration read (a wrong video,
# a live cut) that we must not let wreck otherwise-good timing.
_LYRICS_SCALE_MIN = 0.75
_LYRICS_SCALE_MAX = 1.25


def _lyrics_timing(cid: str, provider_duration: int) -> tuple[float, int]:
    """Compute (scale, offset_ms) that maps the LRC timeline onto the audio.

    The LRC is timed to the Spotify master (`provider_duration`); we stream a
    YouTube upload whose length is in the stream cache. When the upload is a few
    percent longer/shorter, the lyrics drift — so scale every timestamp by
    youtube_duration / provider_duration. `offset_ms` is the user's manual nudge
    for a constant residual, applied after scaling. Computed at serve time so a
    re-picked video (new duration) re-corrects automatically.
    """
    scale = 1.0
    yt = _read_cache(cid)
    if yt is not None and yt.duration and provider_duration:
        raw = yt.duration / provider_duration
        scale = max(_LYRICS_SCALE_MIN, min(_LYRICS_SCALE_MAX, raw))
    db = SessionLocal()
    try:
        offset = crud.get_lyrics_offset(db, cid)
    finally:
        db.close()
    return scale, offset


def _lyrics_out_from_row(track_id: str, row) -> LyricsOut:
    if row is None or (not row.synced_json and not row.plain):
        return LyricsOut(track_id=track_id, kind="none")
    if row.synced_json:
        try:
            pairs = _json.loads(row.synced_json)
        except Exception:  # noqa: BLE001
            pairs = []
        if pairs:
            scale, offset = _lyrics_timing(track_id, row.provider_duration or 0)
            lines = [
                LyricLineOut(
                    t=max(0, int(round(int(p[0]) * scale)) + offset),
                    text=str(p[1]),
                )
                for p in pairs
            ]
            return LyricsOut(
                track_id=track_id, kind="synced", source=row.source,
                lines=lines, plain=row.plain or "",
                scale=round(scale, 4), offset_ms=offset,
            )
    return LyricsOut(
        track_id=track_id, kind="plain", source=row.source, plain=row.plain or ""
    )


@router.post("/tracks/{track_id}/lyrics/offset", response_model=LyricsOut)
async def set_lyrics_nudge(
    track_id: str,
    offset_ms: int = Query(ge=-30000, le=30000),
    profile_id: int | None = None,
) -> LyricsOut:
    """Persist a manual timing nudge (ms) and return the re-corrected lyrics."""
    cid = canonical_track_id(track_id)
    await run_in_threadpool(_set_lyrics_offset, cid, offset_ms)
    row = await run_in_threadpool(_read_lyrics_cache, cid)
    return _lyrics_out_from_row(cid, row)


@router.get("/tracks/{track_id}/lyrics", response_model=LyricsOut)
async def track_lyrics(
    track_id: str,
    profile_id: int | None = None,
    source: str | None = None,
) -> LyricsOut:
    """Time-synced lyrics for a track (cached forever once fetched).

    Synced when a duration-matched provider has them, plain text as fallback,
    and a cached "none" so a track with no lyrics anywhere is not re-fetched on
    every open.
    """
    cid = canonical_track_id(track_id)

    cached = await run_in_threadpool(_read_lyrics_cache, cid)
    if cached is not None:
        return _lyrics_out_from_row(cid, cached)

    # Cold: need title/artist/duration to query providers.
    try:
        meta = await _track_meta_for_candidates(track_id, profile_id, source)
    except HTTPException:
        return LyricsOut(track_id=cid, kind="none")

    result = await lyrics_service.fetch_lyrics(
        title=meta.title, artist=meta.artist, album=meta.album,
        duration=meta.duration,
    )

    if result is None or (not result.has_synced and not result.plain):
        # Negative cache — a real "no lyrics" answer, kept so we stop asking.
        await run_in_threadpool(_write_lyrics_cache, cid, None, None, "none", 0)
        return LyricsOut(track_id=cid, kind="none")

    synced_json = (
        _json.dumps([[ln.time_ms, ln.text] for ln in result.synced])
        if result.has_synced else None
    )
    await run_in_threadpool(
        _write_lyrics_cache, cid, synced_json, result.plain or None,
        result.source, result.provider_duration,
    )
    return _lyrics_out_from_row(
        cid, await run_in_threadpool(_read_lyrics_cache, cid)
    )


async def _track_meta_for_candidates(
    track_id: str, profile_id: int | None, source: str | None
) -> Track:
    db = SessionLocal()
    try:
        provider = await _provider_for_track(db, track_id, profile_id, source)
    finally:
        db.close()
    try:
        return await provider.get_track(track_id)
    except SpotifyAuthError as exc:
        raise_spotify_auth(exc)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=404, detail="Track not found") from exc


@router.get("/tracks/{track_id}/candidates", response_model=TrackCandidates)
async def track_candidates(
    track_id: str,
    profile_id: int | None = None,
    source: str | None = None,
    limit: int = 5,
) -> TrackCandidates:
    """Shortlist of YouTube versions for a track, best match first.

    Backs the "pick the right version" UI. Served from the shortlist the last
    resolve already ranked, so opening the picker costs no extra YouTube
    requests in the common case.
    """
    cid = canonical_track_id(track_id)
    meta = await _track_meta_for_candidates(track_id, profile_id, source)
    ranked = await ytdlp.ranked_candidates(meta, limit=max(1, min(limit, 8)))
    chosen = await run_in_threadpool(_read_track_choice, cid)

    return TrackCandidates(
        track_id=cid,
        chosen_video_id=chosen,
        candidates=[
            TrackCandidate(
                video_id=c.video_id,
                title=c.title,
                uploader=c.uploader,
                duration=c.duration,
                thumbnail=f"https://i.ytimg.com/vi/{c.video_id}/mqdefault.jpg",
                score=ytdlp._rank_score(c, meta),
                recommended=(i == 0),
                official=ytdlp._is_artist_channel(
                    c.uploader, ytdlp._artist_parts(meta.artist)
                ),
            )
            for i, c in enumerate(ranked)
        ],
    )


@router.post("/tracks/{track_id}/choose", response_model=StreamInfo)
async def choose_track_video(
    track_id: str,
    video_id: str = Query(min_length=5, max_length=24),
    profile_id: int | None = None,
) -> StreamInfo:
    """Pin a specific YouTube video for this track and return it ready to play.

    The pin is permanent (see `TrackVideoChoice`): it outranks the ranker on
    every later play, so a correction never has to be made twice.
    """
    cid = canonical_track_id(track_id)
    if not re.fullmatch(r"[A-Za-z0-9_-]{5,24}", video_id):
        raise HTTPException(status_code=400, detail="Invalid video id")

    resolved = await ytdlp.resolve_video_id(cid, video_id)
    if resolved is None:
        raise HTTPException(status_code=502, detail="Could not load that version")

    await run_in_threadpool(_write_track_choice, cid, video_id)
    # A resolve still running for this track would finish after the pin and
    # overwrite it with the ranker's pick — the very choice being corrected.
    running = playback_resolver.active_job(cid)
    if running is not None and running.task is not None:
        running.task.cancel()
    # Replace any cached resolution of the previous pick so playback switches
    # immediately rather than after the old signed URL expires.
    ytdlp.invalidate(cid)
    stored = ytdlp.ResolvedStream(
        track_id=cid,
        video_id=resolved.video_id,
        url=resolved.url,
        container=resolved.container,
        codec=resolved.codec,
        bitrate=resolved.bitrate,
        duration=resolved.duration,
        expires_at=resolved.expires_at,
    )
    ytdlp.remember(stored)
    await run_in_threadpool(_write_cache, stored)

    return StreamInfo(
        track_id=cid,
        source="youtube",
        container=stored.container,
        codec=stored.codec,
        bitrate=stored.bitrate,
        duration=stored.duration,
        stream_path=f"/api/stream/{cid}",
        needs_choice=False,
        video_id=stored.video_id,
    )


async def _open_upstream(url: str, range_header: str | None) -> httpx.Response:
    """Open the upstream audio fetch, ALWAYS as a byte-range request.

    googlevideo rate-limits a range-less progressive GET to roughly twice
    realtime — measured here at a metronomic 64 KiB every ~2s, with the first
    byte 2.2s in — while the byte-identical request carrying `Range: bytes=0-`
    returns the whole file at several MB/s. A client that opens the stream
    without a Range header (curl, ffmpeg's default reader, any `fetch()` that
    forgets one, and every media element that has not yet learned the resource
    supports ranges) therefore starves: over a home-uplink tunnel that throttle
    lands below realtime and playback never starts.

    So the absence of a client Range is not forwarded as an absence. We ask
    upstream for `bytes=0-` regardless; `stream()` turns the resulting 206 back
    into the 200 the client asked for.
    """
    client = http_client.get_client()
    headers = {"User-Agent": _PROXY_UA, "Range": range_header or "bytes=0-"}
    request = client.build_request("GET", url, headers=headers)
    return await client.send(request, stream=True)


def _proxy_response(
    upstream: httpx.Response,
    range_header: str | None,
    *,
    content_type: str,
    cache_control: str,
    label: str,
) -> StreamingResponse:
    """Relay an upstream audio response, logging what the listener actually got.

    Two jobs beyond copying bytes.

    First, honesty about the range. `_open_upstream` always asks upstream for a
    range, so a client that sent no Range header would otherwise be answered
    with a 206 and a Content-Range it never asked for. When we synthesised the
    range, the 206 is folded back into the 200 the client expects.

    Second, visibility. The 2026-08 outage was invisible because a stream that
    fails after the response has started looks exactly like a healthy one in the
    access log — both are `206 Partial Content`. Recording bytes and duration on
    close is what makes "the response began and then delivered nothing"
    distinguishable from "the listener played the song".
    """
    synthesized = range_header is None
    status = upstream.status_code
    out_headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": content_type,
        "Cache-Control": cache_control,
    }

    if synthesized and status == 206:
        # We invented the range; the client asked for the whole resource.
        status = 200
        total = _range_total(upstream.headers.get("content-range"))
        if total is not None:
            out_headers["Content-Length"] = str(total)
        elif "content-length" in upstream.headers:
            out_headers["Content-Length"] = upstream.headers["content-length"]
    else:
        for header in ("content-range", "content-length"):
            if header in upstream.headers:
                out_headers[header.title()] = upstream.headers[header]

    started = time.monotonic()

    async def body() -> AsyncIterator[bytes]:
        sent = 0
        failure: BaseException | None = None
        try:
            async for chunk in upstream.aiter_bytes(64 * 1024):
                sent += len(chunk)
                yield chunk
        except BaseException as exc:  # client hang-up included
            failure = exc
            raise
        finally:
            await upstream.aclose()
            elapsed = max(time.monotonic() - started, 1e-6)
            rate = sent / elapsed / 1024
            # A stream that delivers almost nothing is the shape every playback
            # outage has taken so far, so it gets a louder level than a normal
            # completion or an ordinary mid-song disconnect.
            log = _log.info if sent >= 65536 or failure is None else _log.warning
            log(
                "stream out %s range=%r status=%s sent=%dB in %.1fs (%.0f KiB/s)%s",
                label,
                range_header,
                status,
                sent,
                elapsed,
                rate,
                f" aborted={failure!r}" if failure is not None else "",
            )

    return StreamingResponse(body(), status_code=status, headers=out_headers)


def _range_total(content_range: str | None) -> int | None:
    """Total resource length out of a `bytes a-b/total` header."""
    if not content_range or "/" not in content_range:
        return None
    total = content_range.rsplit("/", 1)[1].strip()
    return int(total) if total.isdigit() else None


# Provider preview CDNs. Kept tight: this endpoint takes a caller-supplied URL,
# and the app is reachable over a public tunnel, so an unvalidated fetch here
# would be an open proxy / SSRF hole.
_PREVIEW_HOSTS = frozenset({"p.scdn.co"})
_PREVIEW_HOST_SUFFIXES: tuple[str, ...] = ()


def _is_allowed_preview(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    if host in _PREVIEW_HOSTS:
        return True
    # endswith on a dot-prefixed suffix, so "evil-example.net" cannot pass as
    # ".example.net" if a CDN suffix is ever added here again.
    return any(host.endswith(suffix) for suffix in _PREVIEW_HOST_SUFFIXES)


@router.get("/preview")
async def preview(url: str, request: Request) -> StreamingResponse:
    """Same-origin proxy for a 30-second preview clip.

    Previews live on Spotify's CDN. Played cross-origin they taint the
    media element, and a tainted element makes Web Audio's AnalyserNode return
    silence — with no error. Since `PlayerContext` plays the preview *first* for
    instant audio, anything doing frequency analysis would be dead for the
    opening seconds of every track. Routing previews through here keeps the
    whole playback path same-origin and analysable.

    Unlike `/stream`, this is browser-cacheable: preview bytes are static, so a
    replay costs nothing.
    """
    if not _is_allowed_preview(url):
        raise HTTPException(status_code=400, detail="Preview host not allowed")

    upstream = await _open_upstream(url, request.headers.get("range"))
    if upstream.status_code >= 400:
        await upstream.aclose()
        raise HTTPException(status_code=502, detail="Preview upstream error")

    return _proxy_response(
        upstream,
        request.headers.get("range"),
        content_type=upstream.headers.get("content-type") or "audio/mpeg",
        cache_control="public, max-age=3600",
        label="preview",
    )


def _stale_version(cid: str, wanted: str | None, actual: str | None) -> None:
    """Refuse to serve one version's bytes under another version's URL.

    Each version of a song has its own stream URL (`?v=<video id>`). A media
    element caches by URL and reads a file piecewise, so if a URL starts
    returning a different file mid-read — the listener picked another version
    in the version picker — the element stitches two files together, asks for
    ranges past the end of the shorter one, gets 416, and retries forever:
    audibly, a loop. A 409 instead fails that element cleanly, and the client
    reloads with the current version's URL.
    """
    if wanted and actual and wanted != actual:
        _log.info("stream %s: version %s requested, %s current — 409", cid, wanted, actual)
        raise HTTPException(status_code=409, detail="Stream version changed")


@router.get("/stream/{track_id}")
async def stream(
    track_id: str,
    request: Request,
    profile_id: int | None = None,
    source: str | None = None,
    v: str | None = Query(default=None, max_length=24),
) -> StreamingResponse:
    cid = canonical_track_id(track_id)
    range_header = request.headers.get("range")

    # Fast path: stream-info already warmed Spotify decrypt state — don't re-resolve.
    if profile_id is not None:
        cached = _spotify_resolve_cache.get(cid)
        if cached is not None:
            stream, ts = cached
            if time.monotonic() - ts < _SPOTIFY_CACHE_TTL:
                _spotify_streams[cid] = (stream.audio_key, stream.cdn_url)
                playable = Playable(
                    url=stream.cdn_url,
                    container="m4a",
                    source="spotify",
                    codec="mp4a",
                    bitrate=160,
                    duration=_spotify_duration_sec(stream.duration),
                )
                return await _stream_spotify(cid, playable, range_header)

    cached = await _try_cached_playable(cid)
    if cached is not None:
        playable = cached
        if playable.source == "youtube":
            _stale_version(cid, v, playable.video_id)
    else:
        _, job = await _start_resolution(
            track_id, profile_id=profile_id, source=source
        )
        if v:
            # Know which video this is before a single byte goes out.
            try:
                chosen = await asyncio.wait_for(
                    asyncio.shield(job.pick), timeout=_RESOLVE_TIMEOUT_SEC
                )
            except asyncio.TimeoutError:
                chosen = None
            _stale_version(cid, v, chosen.video_id if chosen else None)
        bridged = await _bridged_stream(cid, job, range_header)
        if bridged is not None:
            return bridged
        playable = await _playable_from_job(job)
        if playable.source == "youtube":
            _stale_version(cid, v, playable.video_id)

    if playable.source == "spotify":
        return await _stream_spotify(cid, playable, range_header)

    upstream = await _open_upstream(playable.url, range_header)

    # A 403/410 from googlevideo means the signed URL is dead — expired,
    # signature rotated, or (as in the 2026-08 ANDROID_VR breakage) a whole
    # class of yt-dlp-resolved URLs that 403 any request beyond ~1MiB. Delete
    # every cache layer that still holds it and re-resolve a fresh URL. Retried
    # up to twice: a single blind retry surfaces a 502 to the listener whenever
    # the first re-resolve hands back another dead URL.
    #
    # Every failure is logged with status/video/range — the original breakage
    # was invisible because these paths raised 502 without a single log line.
    _stream_retry = 0
    while (
        upstream.status_code in (403, 410)
        and playable.source == "youtube"
        and _stream_retry < 2
    ):
        await upstream.aclose()
        _log.warning(
            "stream upstream HTTP %s for %s (video=%s, range=%r) — "
            "invalidating cache and re-resolving (attempt %d/2)",
            upstream.status_code,
            cid,
            playable.video_id,
            range_header,
            _stream_retry + 1,
        )
        # The URL is dead; the match usually is not. First retry re-extracts
        # the same video (one request); only a second failure searches again.
        ytdlp.invalidate(cid)
        playable = await _resolve_playable(
            track_id,
            profile_id=profile_id,
            source=source,
            force=True,
            ignore_known=_stream_retry >= 1,
        )
        # A second retry searches again and may land on a different video;
        # that must not be served under this version's URL.
        if playable.source == "youtube":
            _stale_version(cid, v, playable.video_id)
        upstream = await _open_upstream(playable.url, range_header)
        _stream_retry += 1

    if upstream.status_code >= 400:
        await upstream.aclose()
        _log.error(
            "stream upstream failed for %s: HTTP %s (video=%s, source=%s, "
            "range=%r) — check yt-dlp version / YouTube URL class",
            cid,
            upstream.status_code,
            playable.video_id,
            playable.source,
            range_header,
        )
        raise HTTPException(status_code=502, detail="Upstream stream error")

    return _proxy_response(
        upstream,
        range_header,
        content_type=ytdlp.content_type_for(playable.container),
        cache_control="no-store",
        label=f"{cid} video={playable.video_id} source={playable.source}",
    )


async def _bridged_stream(
    cid: str, job: playback_resolver.Job, range_header: str | None
) -> StreamingResponse | None:
    """Start audio from the bridge URL while the full URL is still extracting.

    Returns None whenever the bridge cannot serve this request — fast path
    disabled, no pick, extraction already finished (the ordinary path is then
    a cache hit), no bridge URL, or a range starting past the first MiB — and
    the caller takes the ordinary path. See `services/stream_stitch.py`.
    """
    if not youtube_fast.ENABLED:
        return None
    try:
        chosen = await asyncio.wait_for(
            asyncio.shield(job.pick), timeout=_RESOLVE_TIMEOUT_SEC
        )
    except asyncio.TimeoutError:
        return None
    if chosen is None or job.full.done():
        return None
    bridge = await youtube_fast.bridge(chosen.video_id)
    if bridge is None:
        return None
    span = stream_stitch.parse_range(range_header, bridge.clen)
    if span is None or span[0] >= youtube_fast.BRIDGE_LIMIT:
        return None
    first, last = span
    status, headers = stream_stitch.response_headers(
        first, last, bridge.clen, ranged=range_header is not None, content_type="audio/mp4"
    )

    loop = asyncio.get_running_loop()
    handoff: dict[str, float] = {}

    async def bridge_url() -> str:
        return bridge.url

    async def full_url() -> str:
        waited = loop.time()
        resolved = await asyncio.wait_for(
            asyncio.shield(job.full), timeout=_RESOLVE_TIMEOUT_SEC
        )
        handoff["wait_ms"] = (loop.time() - waited) * 1000
        if resolved is None:
            raise stream_stitch.StitchMismatch("full extraction failed")
        if resolved.video_id != bridge.video_id:
            raise stream_stitch.StitchMismatch(
                f"full resolved a different video ({resolved.video_id})"
            )
        return _same_file(resolved).url

    def _same_file(resolved: ytdlp.ResolvedStream) -> ytdlp.ResolvedStream:
        clen = youtube_fast.url_param(resolved.url, "clen")
        if clen is not None and clen.isdigit() and int(clen) != bridge.clen:
            raise stream_stitch.StitchMismatch(f"clen {clen} != bridge {bridge.clen}")
        return resolved

    async def refreshed_url() -> str:
        # Same video only: a stitched response can never change files midway.
        ytdlp.invalidate(cid)
        fresh = await ytdlp.extract(cid, bridge.video_id)
        if fresh is None:
            raise stream_stitch.StitchMismatch("re-extraction failed")
        fresh = _same_file(fresh)
        ytdlp.remember(fresh)
        await run_in_threadpool(_write_cache, fresh)
        return fresh.url

    client = http_client.get_client()
    chunks = stream_stitch.stitched(
        first=first,
        last=last,
        bridge_end=youtube_fast.BRIDGE_LIMIT - 1,
        bridge=stream_stitch.upstream_source(
            client, bridge_url, user_agent=_PROXY_UA, tolerant=True, label=f"bridge {cid}"
        ),
        full=stream_stitch.recovering_source(
            lambda url_for: stream_stitch.upstream_source(
                client, url_for, user_agent=_PROXY_UA, tolerant=False, label=f"full {cid}"
            ),
            full_url,
            refreshed_url,
            label=f"full {cid}",
        ),
    )
    started = time.monotonic()

    async def body() -> AsyncIterator[bytes]:
        sent = 0
        failure: BaseException | None = None
        try:
            async for chunk in chunks:
                sent += len(chunk)
                yield chunk
        except BaseException as exc:  # client hang-up included
            failure = exc
            if isinstance(exc, (stream_stitch.StitchMismatch, httpx.HTTPError)):
                _log.warning("bridged stream %s aborted after %dB: %r", cid, sent, exc)
            raise
        finally:
            elapsed = max(time.monotonic() - started, 1e-6)
            _log.info(
                "stream out %s video=%s source=bridge range=%r status=%s "
                "sent=%dB in %.1fs (%.0f KiB/s) full_wait=%s%s",
                cid,
                bridge.video_id,
                range_header,
                status,
                sent,
                elapsed,
                sent / elapsed / 1024,
                f"{handoff['wait_ms']:.0f}ms" if "wait_ms" in handoff else "-",
                f" aborted={failure!r}" if failure is not None else "",
            )

    return StreamingResponse(body(), status_code=status, headers=headers)


async def _stream_spotify(
    cid: str,
    playable: Playable,
    range_header: str | None = None,
) -> FileResponse:
    """Serve cached Spotify M4A (prepared during stream-info)."""
    stream_info = _spotify_streams.get(cid)
    if not stream_info:
        raise HTTPException(status_code=502, detail="Spotify stream info not found")

    audio_key, cdn_url = stream_info
    try:
        m4a_path = await ensure_browser_m4a(cid, audio_key, cdn_url)
    except Exception as exc:
        _log.warning("Spotify stream failed for %s: %r", cid, exc)
        invalidate_browser_m4a(cid)
        raise HTTPException(
            status_code=502, detail="Spotify playback preparation failed"
        ) from exc

    return FileResponse(
        path=str(m4a_path),
        media_type="audio/mp4",
        headers={"Accept-Ranges": "bytes", "Cache-Control": "no-store"},
    )
