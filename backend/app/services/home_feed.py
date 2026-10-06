"""The home feed for profiles without their own Spotify account.

Isolation is the whole point of this module. Spotify personalises its home
feed to whichever account's token asks for it, so a feed fetched through the
guest-pool relay is the *relay owner's* listening — which is how one person's
Boston and Pat Benatar ended up on a stranger's brand-new profile. Nothing
here ever sends a personalised query through someone else's account:

- **Editorial shelves** come from Spotify's logged-out home (`anonymous=True`):
  what open.spotify.com shows a visitor with no account. Personal to no one,
  so one copy serves every profile.
- **Personal shelves** are computed from *this profile's own rows* — liked
  songs, recent plays and listen sessions — and dressed with public catalog
  data (an artist's related artists, top tracks and editorial playlists), also
  read anonymously and cached per artist, never per listener.

The result follows Spotify's own home layout: a brand-new profile gets exactly
the logged-out editorial home (what a fresh Spotify account sees); once it has
listened, personal shelves appear above the editorial ones and track its
taste as it changes.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import models
from ..database import SessionLocal
from ..schemas import Album, Artist, CatalogPlaylist, HomeResponse, HomeSection, Track
from .cache import metadata_cache
from .ids import parse_entity_id
from .spotify_gql import fetch_home, query_artist_overview
from .spotify_gql_mapper import (
    map_artist_gql,
    map_artist_overview_gql,
    map_catalog_playlist_gql,
    map_home_gql,
)
from .spotify_totp import SpotifyAuthError

logger = logging.getLogger(__name__)

# --------------------------------------------------------------------------- #
# Tuning
# --------------------------------------------------------------------------- #
_EDITORIAL_KEY = "home:editorial"
#: Spotify refreshes its editorial home a few times a day.
_EDITORIAL_TTL = 1800.0
#: Related artists and an artist's playlists change on the scale of weeks.
_ARTIST_GRAPH_TTL = 6 * 3600.0
#: A failed artist lookup is retried soon, not after six hours.
_ARTIST_GRAPH_MISS_TTL = 120.0
#: A built feed. The key carries the profile's taste fingerprint, so a new
#: like or play rebuilds it on the next visit regardless of this TTL.
_PROFILE_HOME_TTL = 600.0
#: A feed built while an upstream lookup failed — retried quickly.
_PROFILE_HOME_DEGRADED_TTL = 60.0
_STALE_GRACE_SEC = 86_400.0

_EDITORIAL_TIMEOUT_SEC = 10.0
_ARTIST_TIMEOUT_SEC = 6.0
#: Anonymous lookups in flight at once, across all profiles.
_ANON_CONCURRENCY = 4

#: How much of the profile's history shapes the feed.
_RECENT_HALF_LIFE_DAYS = 14.0
_SESSION_HALF_LIFE_DAYS = 30.0
_SESSION_WINDOW_DAYS = 90
#: A listen counts once this much of it was actually heard.
_SESSION_MIN_HEARD_MS = 30_000
_LIKE_WEIGHT = 3.0
_PLAY_WEIGHT = 1.0
_COMPLETED_BONUS = 0.5

#: Artists whose public graph is read. Also the size of "Your favorite
#: artists" once it is opened in full.
_TOP_ARTISTS = 12
_MORE_LIKE_SEEDS = 3
#: Items a section holds in full — what its "Show all" page lists.
_SECTION_LIMIT = 50
#: Items each section carries on the home feed itself.
PREVIEW_LIMIT = 12
#: Top tracks taken from each discovery artist for "Recommended for today".
_PER_DISCOVERY_ARTIST = 10
_QUICK_ACCESS_LIMIT = 8

_anon_slots = asyncio.Semaphore(_ANON_CONCURRENCY)
#: Label for anonymous Pathfinder calls; they carry no profile.
_NO_PROFILE = 0


# --------------------------------------------------------------------------- #
# Taste: what this profile — and only this profile — has listened to
# --------------------------------------------------------------------------- #
@dataclass(frozen=True)
class ArtistAffinity:
    artist_id: str  # "spotify:<base62>"
    name: str
    score: float


@dataclass(frozen=True)
class Taste:
    top_artists: list[ArtistAffinity] = field(default_factory=list)
    #: Distinct tracks, most recently played first.
    recent_tracks: list[Track] = field(default_factory=list)
    #: Liked songs, most recently liked first.
    liked_tracks: list[Track] = field(default_factory=list)
    #: Every track id the profile has liked or played — "already known".
    known_track_ids: frozenset[str] = frozenset()
    #: Changes whenever the profile likes, unlikes or plays something.
    fingerprint: str = ""

    @property
    def has_history(self) -> bool:
        return bool(self.top_artists or self.recent_tracks or self.liked_tracks)


def _is_catalog_id(value: str | None) -> bool:
    """Only canonical Spotify ids. Legacy `deezer:` rows play from their
    snapshot but can never be looked up, so they cannot seed anything."""
    return bool(value) and str(value).startswith("spotify:")


def _aware(ts: datetime) -> datetime:
    return ts if ts.tzinfo is not None else ts.replace(tzinfo=timezone.utc)


def _decay(ts: datetime, now: datetime, half_life_days: float) -> float:
    age_days = max(0.0, (now - _aware(ts)).total_seconds() / 86_400.0)
    return math.pow(0.5, age_days / half_life_days)


def _snapshot_track(row: Any) -> Track:
    return Track(
        id=row.track_id,
        title=row.title,
        artist=row.artist,
        artist_id=row.artist_id,
        album=row.album,
        album_id=row.album_id,
        cover=row.cover,
        cover_large=row.cover_large,
        duration=row.duration or 0,
        isrc=row.isrc,
        explicit=row.explicit,
        preview=row.preview,
    )


def _fingerprint(db: Session, profile_id: int) -> str:
    """Cheap summary of everything that can change the feed: a like or
    unlike, a play, a listen starting. Row counts and ids only — a listen's
    heartbeat timestamp moves every few seconds and would rebuild the feed on
    every visit while music plays."""
    parts: list[Any] = [profile_id]
    for model in (models.LikedTrack, models.RecentlyPlayed, models.ListenSession):
        count, max_id = db.execute(
            select(func.count(model.id), func.max(model.id)).where(
                model.profile_id == profile_id
            )
        ).one()
        parts.extend([count, max_id])
    return hashlib.sha256(repr(parts).encode()).hexdigest()[:16]


def read_taste(db: Session, profile_id: int, *, now: datetime | None = None) -> Taste:
    """This profile's taste, from its own rows only.

    Every query below is filtered on `profile_id`; nothing else in the
    database can contribute. Artists are scored by recency-weighted plays plus
    likes, which is the same shape of signal Spotify's "your favorite
    artists" shelf reflects.
    """
    now = now or datetime.now(timezone.utc)
    liked_rows = list(
        db.scalars(
            select(models.LikedTrack)
            .where(models.LikedTrack.profile_id == profile_id)
            .order_by(models.LikedTrack.created_at.desc())
        )
    )
    recent_rows = list(
        db.scalars(
            select(models.RecentlyPlayed)
            .where(models.RecentlyPlayed.profile_id == profile_id)
            .order_by(models.RecentlyPlayed.played_at.desc())
        )
    )
    session_rows = list(
        db.scalars(
            select(models.ListenSession).where(
                models.ListenSession.profile_id == profile_id,
                models.ListenSession.started_at
                >= now - timedelta(days=_SESSION_WINDOW_DAYS),
            )
        )
    )

    scores: dict[str, float] = {}
    names: dict[str, str] = {}
    # Listen sessions carry no artist id; resolve it through the profile's own
    # snapshots of the same track. A track the profile never saved or tapped
    # cannot be attributed and is skipped.
    artist_of_track: dict[str, tuple[str, str]] = {}

    def credit(artist_id: str | None, name: str, weight: float) -> None:
        if not _is_catalog_id(artist_id) or weight <= 0:
            return
        scores[artist_id] = scores.get(artist_id, 0.0) + weight  # type: ignore[index]
        names.setdefault(artist_id, name)  # type: ignore[arg-type]

    for row in recent_rows:  # newest first, so the freshest name wins
        if _is_catalog_id(row.artist_id):
            artist_of_track.setdefault(row.track_id, (row.artist_id, row.artist))
        credit(row.artist_id, row.artist, _PLAY_WEIGHT * _decay(row.played_at, now, _RECENT_HALF_LIFE_DAYS))
    for row in liked_rows:
        if _is_catalog_id(row.artist_id):
            artist_of_track.setdefault(row.track_id, (row.artist_id, row.artist))
        credit(row.artist_id, row.artist, _LIKE_WEIGHT)
    for row in session_rows:
        if row.heard_ms < _SESSION_MIN_HEARD_MS:
            continue
        mapped = artist_of_track.get(row.track_id)
        if mapped is None:
            continue
        weight = _PLAY_WEIGHT + (_COMPLETED_BONUS if row.completed else 0.0)
        credit(mapped[0], mapped[1], weight * _decay(row.started_at, now, _SESSION_HALF_LIFE_DAYS))

    ranked = sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))
    top = [ArtistAffinity(aid, names[aid], round(score, 4)) for aid, score in ranked]

    recent: list[Track] = []
    seen: set[str] = set()
    for row in recent_rows:
        if row.track_id in seen:
            continue
        seen.add(row.track_id)
        recent.append(_snapshot_track(row))
    liked = [_snapshot_track(row) for row in liked_rows]
    known = frozenset(
        [r.track_id for r in recent_rows]
        + [r.track_id for r in liked_rows]
        + [r.track_id for r in session_rows]
    )
    return Taste(
        top_artists=top,
        recent_tracks=recent,
        liked_tracks=liked,
        known_track_ids=known,
        fingerprint=_fingerprint(db, profile_id),
    )


def read_taste_scoped(profile_id: int) -> Taste:
    db = SessionLocal()
    try:
        return read_taste(db, profile_id)
    finally:
        db.close()


# --------------------------------------------------------------------------- #
# Public catalog, read anonymously
# --------------------------------------------------------------------------- #
_UPSTREAM_ERRORS = (SpotifyAuthError, httpx.HTTPError, TimeoutError)


async def editorial_home() -> HomeResponse | None:
    """Spotify's logged-out home: trending songs, popular artists and albums,
    popular radio, charts. Shared by every profile because it is nobody's."""
    cached = metadata_cache.get(_EDITORIAL_KEY)
    if isinstance(cached, HomeResponse):
        return cached
    try:
        async with _anon_slots:
            raw = await asyncio.wait_for(
                fetch_home(_NO_PROFILE, limit=_SECTION_LIMIT, anonymous=True),
                timeout=_EDITORIAL_TIMEOUT_SEC,
            )
        value = map_home_gql(raw)
    except _UPSTREAM_ERRORS as exc:
        stale = metadata_cache.get_stale(_EDITORIAL_KEY, grace_sec=_STALE_GRACE_SEC)
        logger.warning(
            "editorial home unavailable (%s: %s); %s",
            type(exc).__name__,
            exc,
            "serving stale copy" if stale is not None else "no stale copy",
        )
        return stale if isinstance(stale, HomeResponse) else None
    if value.sections:
        metadata_cache.set(_EDITORIAL_KEY, value, ttl=_EDITORIAL_TTL)
    return value


@dataclass(frozen=True)
class ArtistGraph:
    """One artist's public neighbourhood: who they are, who fans also like,
    their top tracks, and the editorial playlists that feature them."""

    artist: Artist
    related: list[Artist]
    playlists: list[CatalogPlaylist]


def parse_artist_graph(body: dict[str, Any]) -> ArtistGraph | None:
    raw = (body.get("data") or {}).get("artist") or {}
    if not raw.get("uri") and not raw.get("id"):
        return None
    artist = map_artist_overview_gql(body)
    related_block = (raw.get("relatedContent") or {}).get("relatedArtists") or {}
    related = [
        map_artist_gql(item)
        for item in related_block.get("items") or []
        if isinstance(item, dict) and (item.get("uri") or item.get("id"))
    ]
    playlists: list[CatalogPlaylist] = []
    featuring = (raw.get("relatedContent") or {}).get("featuring") or {}
    for item in featuring.get("items") or []:
        if not isinstance(item, dict):
            continue
        uri = str(item.get("uri") or "")
        if uri.startswith("spotify:playlist:"):
            playlists.append(map_catalog_playlist_gql(item))
    return ArtistGraph(artist=artist, related=related, playlists=playlists)


async def artist_graph(artist_id: str) -> ArtistGraph | None:
    _, raw_id = parse_entity_id(artist_id, default_source="spotify")
    key = f"home:artist:{raw_id}"
    cached = metadata_cache.get(key)
    if isinstance(cached, ArtistGraph):
        return cached
    if cached == "miss":
        return None
    try:
        async with _anon_slots:
            body = await asyncio.wait_for(
                query_artist_overview(
                    _NO_PROFILE, f"spotify:artist:{raw_id}", anonymous=True
                ),
                timeout=_ARTIST_TIMEOUT_SEC,
            )
        graph = parse_artist_graph(body)
    except _UPSTREAM_ERRORS as exc:
        stale = metadata_cache.get_stale(key, grace_sec=_STALE_GRACE_SEC)
        if isinstance(stale, ArtistGraph):
            return stale
        logger.info("artist graph %s unavailable: %s: %s", raw_id, type(exc).__name__, exc)
        metadata_cache.set(key, "miss", ttl=_ARTIST_GRAPH_MISS_TTL)
        return None
    if graph is None:
        metadata_cache.set(key, "miss", ttl=_ARTIST_GRAPH_MISS_TTL)
        return None
    metadata_cache.set(key, graph, ttl=_ARTIST_GRAPH_TTL)
    return graph


# --------------------------------------------------------------------------- #
# Assembly
# --------------------------------------------------------------------------- #
def _albums_from_tracks(tracks: list[Track], *, limit: int = _SECTION_LIMIT) -> list[Album]:
    albums: list[Album] = []
    seen: set[str] = set()
    for t in tracks:
        if not _is_catalog_id(t.album_id) or t.album_id in seen or not t.album:
            continue
        seen.add(t.album_id)  # type: ignore[arg-type]
        albums.append(
            Album(
                id=t.album_id,  # type: ignore[arg-type]
                title=t.album,
                artist=t.artist,
                artist_id=t.artist_id,
                cover=t.cover,
                cover_large=t.cover_large,
            )
        )
        if len(albums) >= limit:
            break
    return albums


def _is_this_is(playlist: CatalogPlaylist) -> bool:
    return playlist.official and playlist.name.casefold().startswith("this is ")


def personal_sections(
    taste: Taste,
    graphs: dict[str, ArtistGraph],
    discovery: dict[str, ArtistGraph],
) -> list[HomeSection]:
    """Spotify's personal shelves, built from this profile's taste only.

    `graphs` holds the public graph of the profile's own top artists;
    `discovery` holds graphs of related artists it has *not* played yet,
    keyed by the seed artist that led to them.
    """
    sections: list[HomeSection] = []
    top = [a for a in taste.top_artists[:_TOP_ARTISTS] if a.artist_id in graphs]
    own_artist_ids = {a.artist_id for a in taste.top_artists}

    jump_back = _albums_from_tracks(taste.recent_tracks)
    if len(jump_back) >= 2:
        sections.append(
            HomeSection(id="jump-back-in", heading="Jump back in", kind="album", albums=jump_back)
        )

    this_is: list[CatalogPlaylist] = []
    for affinity in top:
        for playlist in graphs[affinity.artist_id].playlists:
            if _is_this_is(playlist):
                this_is.append(playlist)
                break
    if len(this_is) >= 2:
        sections.append(
            HomeSection(id="best-of-artists", heading="Best of artists", kind="playlist", playlists=this_is)
        )

    favorites = [graphs[a.artist_id].artist for a in top]
    if favorites:
        sections.append(
            HomeSection(
                id="favorite-artists",
                heading="Your favorite artists",
                kind="artist",
                artists=[a.model_copy(update={"top_tracks": [], "albums": []}) for a in favorites],
            )
        )

    # Walk down the ranking until three rows exist: an artist Spotify has no
    # neighbours for should hand its slot to the next one, not shrink the feed.
    more_like = 0
    for affinity in top:
        if more_like >= _MORE_LIKE_SEEDS:
            break
        graph = graphs[affinity.artist_id]
        related = [a for a in graph.related if a.id != affinity.artist_id][:_SECTION_LIMIT]
        if len(related) >= 3:
            more_like += 1
            sections.append(
                HomeSection(
                    id=f"more-like-{affinity.artist_id.split(':')[-1]}",
                    heading=f"More like {graph.artist.name}",
                    kind="artist",
                    artists=related,
                )
            )

    # New-to-you tracks: top tracks of related artists the profile has never
    # played, interleaved across seeds so no single artist dominates.
    per_seed: list[list[Track]] = []
    for affinity in top:
        found = discovery.get(affinity.artist_id)
        if found is None or found.artist.id in own_artist_ids:
            continue
        per_seed.append(
            [t for t in found.artist.top_tracks if t.id not in taste.known_track_ids][
                :_PER_DISCOVERY_ARTIST
            ]
        )
    recommended: list[Track] = []
    for i in range(_PER_DISCOVERY_ARTIST):
        for tracks in per_seed:
            if i < len(tracks) and tracks[i].id not in {t.id for t in recommended}:
                recommended.append(tracks[i])
    if len(recommended) >= 4:
        sections.append(
            HomeSection(
                id="recommended-for-today",
                heading="Recommended for today",
                kind="track",
                tracks=recommended[:_SECTION_LIMIT],
            )
        )

    liked_albums = _albums_from_tracks(taste.liked_tracks)
    if len(liked_albums) >= 2:
        sections.append(
            HomeSection(
                id="albums-you-like",
                heading="Albums featuring songs you like",
                kind="album",
                albums=liked_albums,
            )
        )

    # Editorial playlists featuring several of the profile's artists are the
    # genres and moods it actually listens to.
    votes: dict[str, tuple[int, int, CatalogPlaylist]] = {}
    for rank, affinity in enumerate(top):
        for playlist in graphs[affinity.artist_id].playlists:
            if _is_this_is(playlist):
                continue
            count, best_rank, _ = votes.get(playlist.id, (0, rank, playlist))
            votes[playlist.id] = (count + 1, min(best_rank, rank), playlist)
    based_on = [
        p for _, _, p in sorted(votes.values(), key=lambda v: (-v[0], v[1], v[2].name))
    ][:_SECTION_LIMIT]
    if len(based_on) >= 3:
        sections.append(
            HomeSection(
                id="based-on-recent-listening",
                heading="Based on your recent listening",
                kind="playlist",
                playlists=based_on,
            )
        )
    return sections


def _quick_access(taste: Taste) -> list[Track]:
    """Spotify's top-of-home grid: the listener's own recent and liked songs."""
    out: list[Track] = []
    seen: set[str] = set()
    for track in [*taste.recent_tracks, *taste.liked_tracks]:
        # A single and its album cut are different ids for one song.
        song = f"{track.title.casefold()}\x00{track.artist.casefold()}"
        if track.id in seen or song in seen or not _is_catalog_id(track.id):
            continue
        seen.update((track.id, song))
        out.append(track)
        if len(out) >= _QUICK_ACCESS_LIMIT:
            break
    return out


def _merge(personal: list[HomeSection], editorial: HomeResponse | None) -> list[HomeSection]:
    """Personal shelves first, then Spotify's editorial ones, one per heading+kind."""
    sections = list(personal)
    seen = {(s.heading.casefold(), s.kind) for s in sections}
    for section in editorial.sections if editorial else []:
        key = (section.heading.casefold(), section.kind)
        if key not in seen:
            seen.add(key)
            sections.append(section)
    return sections


async def _gather_graphs(artist_ids: list[str]) -> dict[str, ArtistGraph]:
    results = await asyncio.gather(*(artist_graph(a) for a in artist_ids))
    return {aid: g for aid, g in zip(artist_ids, results) if g is not None}


def _section_items(section: HomeSection) -> list[Any]:
    return section.tracks or section.albums or section.artists or section.playlists


def preview_home(home: HomeResponse, *, limit: int = PREVIEW_LIMIT) -> HomeResponse:
    """The home feed as the home page shows it: each section cut to `limit`
    items, with `total` saying how many its "Show all" page holds."""
    sections = [
        section.model_copy(
            update={
                "total": len(_section_items(section)),
                "tracks": section.tracks[:limit],
                "albums": section.albums[:limit],
                "artists": section.artists[:limit],
                "playlists": section.playlists[:limit],
            }
        )
        for section in home.sections
    ]
    return home.model_copy(update={"sections": sections})


def find_section(home: HomeResponse, section_id: str) -> HomeSection | None:
    """One full section, with `total` filled in."""
    for section in home.sections:
        if section.id == section_id:
            return section.model_copy(update={"total": len(_section_items(section))})
    return None


async def build_home(profile_id: int) -> HomeResponse:
    """This profile's home feed, as the home page shows it."""
    return preview_home(await build_home_full(profile_id))


async def home_section(profile_id: int, section_id: str) -> HomeSection | None:
    """One section of this profile's feed in full — its "Show all" page.

    Read from the same cached feed the home page was built from, so the page
    lists exactly the row the listener tapped, only longer."""
    return find_section(await build_home_full(profile_id), section_id)


async def build_home_full(profile_id: int) -> HomeResponse:
    """This profile's home feed with every section at full length. See the
    module docstring for the guarantees."""
    taste = read_taste_scoped(profile_id)
    # One entry per profile (the cache only evicts keys it is asked about
    # again, so a key per fingerprint would grow without bound). A stored
    # feed is served only while the profile's taste is unchanged.
    key = f"home:profile:{profile_id}"
    cached = metadata_cache.get(key)
    if isinstance(cached, tuple) and cached[0] == taste.fingerprint:
        return cached[1]

    if not taste.has_history:
        # A fresh profile: exactly Spotify's logged-out home, like a fresh
        # Spotify account. Its quick-access row is trending songs.
        editorial = await editorial_home()
        if editorial is None:
            raise httpx.HTTPError("Spotify's home feed is unavailable — try again shortly.")
        return editorial

    seeds = [a.artist_id for a in taste.top_artists[:_TOP_ARTISTS]]
    editorial_task = asyncio.create_task(editorial_home())
    graphs = await _gather_graphs(seeds)

    # One discovery artist per seed: the closest related artist the profile
    # has not played. Their top tracks become "Recommended for today".
    own = {a.artist_id for a in taste.top_artists}
    chosen: dict[str, str] = {}
    taken: set[str] = set()
    for seed in seeds:
        if len(chosen) >= _MORE_LIKE_SEEDS:
            break
        graph = graphs.get(seed)
        if graph is None:
            continue
        for candidate in graph.related:
            if candidate.id not in own and candidate.id not in taken:
                chosen[seed] = candidate.id
                taken.add(candidate.id)
                break
    found = await _gather_graphs(list(chosen.values()))
    discovery = {seed: found[aid] for seed, aid in chosen.items() if aid in found}

    editorial = await editorial_task
    personal = personal_sections(taste, graphs, discovery)
    home = HomeResponse(
        quick_access=_quick_access(taste),
        sections=_merge(personal, editorial),
    )
    degraded = editorial is None or len(graphs) < len(seeds) or len(discovery) < len(chosen)
    metadata_cache.set(
        key,
        (taste.fingerprint, home),
        ttl=_PROFILE_HOME_DEGRADED_TTL if degraded else _PROFILE_HOME_TTL,
    )
    return home
