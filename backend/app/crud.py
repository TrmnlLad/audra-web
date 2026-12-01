"""Synchronous DB operations (run inside FastAPI's threadpool).

Kept separate from the async routers so the SQLite/SQLAlchemy work never
touches the event loop directly.
"""
from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta, timezone

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import models
from .schemas import AlbumSnapshot, SavedAlbumSummary, Track, TrackSnapshot
from .services.ytdlp import ResolvedStream

RECENTS_LIMIT = 30


# --------------------------------------------------------------------------- #
# Stream cache
# --------------------------------------------------------------------------- #
def get_cached_stream(db: Session, track_id: str) -> ResolvedStream | None:
    row = db.get(models.StreamCache, track_id)
    if row is None:
        return None
    expires = row.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    return ResolvedStream(
        track_id=row.track_id,
        video_id=row.video_id,
        url=row.stream_url,
        container=row.container,
        codec=row.codec,
        bitrate=row.bitrate,
        duration=row.duration,
        expires_at=expires,
    )


def save_cached_stream(db: Session, resolved: ResolvedStream) -> None:
    """Upsert stream cache; retry on concurrent insert races."""
    for _ in range(3):
        row = db.get(models.StreamCache, resolved.track_id)
        if row is None:
            row = models.StreamCache(track_id=resolved.track_id)
            db.add(row)
        row.video_id = resolved.video_id
        row.stream_url = resolved.url
        row.container = resolved.container
        row.codec = resolved.codec
        row.bitrate = resolved.bitrate
        row.duration = resolved.duration
        row.expires_at = resolved.expires_at
        row.resolved_at = datetime.now(timezone.utc)
        try:
            db.commit()
            return
        except IntegrityError:
            db.rollback()


# --------------------------------------------------------------------------- #
# Snapshot helpers
# --------------------------------------------------------------------------- #
def _apply_snapshot(target: object, snap: TrackSnapshot) -> None:
    target.track_id = snap.id  # type: ignore[attr-defined]
    target.title = snap.title  # type: ignore[attr-defined]
    target.artist = snap.artist  # type: ignore[attr-defined]
    target.artist_id = snap.artist_id  # type: ignore[attr-defined]
    target.album = snap.album  # type: ignore[attr-defined]
    target.album_id = snap.album_id  # type: ignore[attr-defined]
    target.cover = snap.cover  # type: ignore[attr-defined]
    target.cover_large = snap.cover_large  # type: ignore[attr-defined]
    target.duration = snap.duration  # type: ignore[attr-defined]
    target.isrc = snap.isrc  # type: ignore[attr-defined]
    target.explicit = snap.explicit  # type: ignore[attr-defined]
    target.preview = snap.preview  # type: ignore[attr-defined]


def _snapshot_to_track(row: models.TrackSnapshotMixin) -> Track:
    return Track(
        id=row.track_id,
        title=row.title,
        artist=row.artist,
        artist_id=row.artist_id,
        album=row.album,
        album_id=row.album_id,
        cover=row.cover,
        cover_large=row.cover_large,
        duration=row.duration,
        isrc=row.isrc,
        explicit=row.explicit,
        preview=row.preview,
    )


# --------------------------------------------------------------------------- #
# Liked tracks
# --------------------------------------------------------------------------- #
def list_liked(db: Session, profile_id: int) -> list[Track]:
    rows = db.scalars(
        select(models.LikedTrack)
        .where(models.LikedTrack.profile_id == profile_id)
        .order_by(models.LikedTrack.created_at.desc())
    )
    return [_snapshot_to_track(r) for r in rows]


def liked_ids(db: Session, profile_id: int) -> list[str]:
    rows = db.scalars(
        select(models.LikedTrack.track_id).where(
            models.LikedTrack.profile_id == profile_id
        )
    )
    return list(rows)


def add_liked(db: Session, profile_id: int, snap: TrackSnapshot) -> None:
    existing = db.scalar(
        select(models.LikedTrack).where(
            models.LikedTrack.profile_id == profile_id,
            models.LikedTrack.track_id == snap.id,
        )
    )
    if existing is not None:
        return
    row = models.LikedTrack(profile_id=profile_id)
    _apply_snapshot(row, snap)
    db.add(row)
    db.commit()


def add_liked_bulk(
    db: Session,
    profile_id: int,
    entries: Sequence[tuple[TrackSnapshot, datetime | None]],
) -> int:
    """Insert many liked tracks in a single transaction, skipping duplicates.

    `add_liked` commits per row, which costs one WAL write per track — far too
    slow for a library import of a few thousand songs. This reads the existing
    rows once and commits once. Returns the number newly inserted.

    Each entry carries an optional `added_at` — the source's own "date added".
    It becomes `created_at`, which is what `list_liked` orders by, so an
    imported library keeps the provider's ordering instead of its insertion
    order. Existing rows are **backfilled** with it, which repairs libraries
    imported before this was tracked.
    """
    rows = db.scalars(
        select(models.LikedTrack).where(models.LikedTrack.profile_id == profile_id)
    ).all()
    by_id = {row.track_id: row for row in rows}
    added = 0
    dirty = False

    for snap, added_at in entries:
        existing = by_id.get(snap.id)
        if existing is not None:
            if added_at is not None and existing.created_at != added_at:
                existing.created_at = added_at
                dirty = True
            continue
        row = models.LikedTrack(profile_id=profile_id)
        _apply_snapshot(row, snap)
        if added_at is not None:
            row.created_at = added_at
        db.add(row)
        by_id[snap.id] = row
        added += 1

    if added or dirty:
        db.commit()
    return added


def remove_liked(db: Session, profile_id: int, track_id: str) -> None:
    db.execute(
        delete(models.LikedTrack).where(
            models.LikedTrack.profile_id == profile_id,
            models.LikedTrack.track_id == track_id,
        )
    )
    db.commit()


# --------------------------------------------------------------------------- #
# Playlists
# --------------------------------------------------------------------------- #
def _playlist_cover(pl: models.Playlist) -> str | None:
    return pl.tracks[0].cover_large or pl.tracks[0].cover if pl.tracks else None


def list_playlists(db: Session, profile_id: int) -> list[models.Playlist]:
    """User-created playlists: curated (has tracks) first, then newest."""
    rows = list(
        db.scalars(
            select(models.Playlist)
            .where(models.Playlist.profile_id == profile_id)
            .order_by(models.Playlist.created_at.desc())
        )
    )
    rows.sort(
        key=lambda pl: (
            0 if pl.tracks else 1,
            -(pl.created_at.timestamp() if pl.created_at else 0),
        )
    )
    return rows


def create_playlist(
    db: Session,
    profile_id: int,
    name: str,
    description: str | None,
    accent_color: str = "#1db954",
    tracks: list[TrackSnapshot] | None = None,
) -> models.Playlist:
    pl = models.Playlist(
        profile_id=profile_id,
        name=name,
        description=description,
        accent_color=accent_color,
    )
    db.add(pl)
    db.flush()
    seen: set[str] = set()
    for i, snap in enumerate(tracks or [], start=1):
        if snap.id in seen:
            continue
        seen.add(snap.id)
        row = models.PlaylistTrack(playlist_id=pl.id, position=i)
        _apply_snapshot(row, snap)
        db.add(row)
    db.commit()
    db.refresh(pl)
    return pl


def get_playlist(db: Session, playlist_id: int) -> models.Playlist | None:
    return db.get(models.Playlist, playlist_id)


def update_playlist(
    db: Session,
    pl: models.Playlist,
    name: str | None,
    description: str | None,
    accent_color: str | None = None,
) -> models.Playlist:
    if name is not None:
        pl.name = name
    if description is not None:
        pl.description = description
    if accent_color is not None:
        pl.accent_color = accent_color
    db.commit()
    db.refresh(pl)
    return pl


def delete_playlist(db: Session, pl: models.Playlist) -> None:
    db.delete(pl)
    db.commit()


def add_playlist_track(
    db: Session, pl: models.Playlist, snap: TrackSnapshot
) -> None:
    max_pos = db.scalar(
        select(func.max(models.PlaylistTrack.position)).where(
            models.PlaylistTrack.playlist_id == pl.id
        )
    )
    row = models.PlaylistTrack(playlist_id=pl.id, position=(max_pos or 0) + 1)
    _apply_snapshot(row, snap)
    db.add(row)
    db.commit()


def remove_playlist_track(db: Session, playlist_id: int, track_id: str) -> None:
    db.execute(
        delete(models.PlaylistTrack).where(
            models.PlaylistTrack.playlist_id == playlist_id,
            models.PlaylistTrack.track_id == track_id,
        )
    )
    db.commit()


def playlist_tracks(db: Session, pl: models.Playlist) -> list[Track]:
    return [_snapshot_to_track(t) for t in pl.tracks]


def find_playlist_by_spotify_uri(
    db: Session, profile_id: int, spotify_uri: str
) -> models.Playlist | None:
    return db.scalar(
        select(models.Playlist).where(
            models.Playlist.profile_id == profile_id,
            models.Playlist.spotify_uri == spotify_uri,
        )
    )


def replace_playlist_tracks(
    db: Session, pl: models.Playlist, tracks: list[TrackSnapshot]
) -> None:
    db.execute(
        delete(models.PlaylistTrack).where(
            models.PlaylistTrack.playlist_id == pl.id
        )
    )
    seen: set[str] = set()
    for i, snap in enumerate(tracks, start=1):
        if snap.id in seen:
            continue
        seen.add(snap.id)
        row = models.PlaylistTrack(playlist_id=pl.id, position=i)
        _apply_snapshot(row, snap)
        db.add(row)
    db.commit()
    db.refresh(pl)


def upsert_spotify_playlist(
    db: Session,
    profile_id: int,
    *,
    spotify_uri: str,
    name: str,
    description: str | None,
    tracks: list[TrackSnapshot],
) -> models.Playlist:
    pl = find_playlist_by_spotify_uri(db, profile_id, spotify_uri)
    if pl is None:
        pl = models.Playlist(
            profile_id=profile_id,
            name=name[:120],
            description=(description or "")[:300] or None,
            spotify_uri=spotify_uri,
        )
        db.add(pl)
        db.flush()
    else:
        pl.name = name[:120]
        pl.description = (description or "")[:300] or None
    replace_playlist_tracks(db, pl, tracks)
    return pl


# --------------------------------------------------------------------------- #
# Recently played
# --------------------------------------------------------------------------- #
def list_recents(db: Session, profile_id: int, limit: int = 12) -> list[Track]:
    rows = db.scalars(
        select(models.RecentlyPlayed)
        .where(models.RecentlyPlayed.profile_id == profile_id)
        .order_by(models.RecentlyPlayed.played_at.desc())
    )
    seen: set[str] = set()
    tracks: list[Track] = []
    for r in rows:
        if r.track_id in seen:
            continue
        seen.add(r.track_id)
        tracks.append(_snapshot_to_track(r))
        if len(tracks) >= limit:
            break
    return tracks


def add_recent(db: Session, profile_id: int, snap: TrackSnapshot) -> None:
    row = models.RecentlyPlayed(profile_id=profile_id)
    _apply_snapshot(row, snap)
    db.add(row)
    db.commit()
    _trim_recents(db, profile_id)


def patch_recent_covers(
    db: Session,
    profile_id: int,
    track_id: str,
    *,
    cover: str | None,
    cover_large: str | None,
) -> None:
    """Backfill album art on stored recent rows for a track."""
    if not cover and not cover_large:
        return
    rows = db.scalars(
        select(models.RecentlyPlayed).where(
            models.RecentlyPlayed.profile_id == profile_id,
            models.RecentlyPlayed.track_id == track_id,
        )
    )
    changed = False
    for row in rows:
        if cover and not row.cover:
            row.cover = cover
            changed = True
        if cover_large and not row.cover_large:
            row.cover_large = cover_large
            changed = True
        elif cover and not row.cover_large:
            row.cover_large = cover
            changed = True
    if changed:
        db.commit()


def _trim_recents(db: Session, profile_id: int) -> None:
    keep_ids = db.scalars(
        select(models.RecentlyPlayed.id)
        .where(models.RecentlyPlayed.profile_id == profile_id)
        .order_by(models.RecentlyPlayed.played_at.desc())
        .limit(RECENTS_LIMIT)
    ).all()
    if keep_ids:
        db.execute(
            delete(models.RecentlyPlayed).where(
                models.RecentlyPlayed.profile_id == profile_id,
                models.RecentlyPlayed.id.notin_(keep_ids),
            )
        )
        db.commit()


# --------------------------------------------------------------------------- #
# Saved albums
# --------------------------------------------------------------------------- #
def _saved_album_to_summary(row: models.SavedAlbum) -> SavedAlbumSummary:
    return SavedAlbumSummary(
        id=row.album_id,
        title=row.title,
        artist=row.artist,
        artist_id=row.artist_id,
        cover=row.cover,
        cover_large=row.cover_large,
        year=row.year,
        track_count=row.track_count,
        saved_at=row.created_at,
    )


def list_saved_albums(db: Session, profile_id: int) -> list[SavedAlbumSummary]:
    rows = db.scalars(
        select(models.SavedAlbum)
        .where(models.SavedAlbum.profile_id == profile_id)
        .order_by(models.SavedAlbum.created_at.desc())
    )
    return [_saved_album_to_summary(r) for r in rows]


def saved_album_ids(db: Session, profile_id: int) -> list[str]:
    rows = db.scalars(
        select(models.SavedAlbum.album_id).where(
            models.SavedAlbum.profile_id == profile_id
        )
    )
    return list(rows)


def add_saved_album(db: Session, profile_id: int, snap: AlbumSnapshot) -> None:
    existing = db.scalar(
        select(models.SavedAlbum).where(
            models.SavedAlbum.profile_id == profile_id,
            models.SavedAlbum.album_id == snap.id,
        )
    )
    if existing is not None:
        existing.title = snap.title
        existing.artist = snap.artist
        existing.artist_id = snap.artist_id
        existing.cover = snap.cover
        existing.cover_large = snap.cover_large
        existing.year = snap.year
        existing.track_count = snap.track_count
        db.commit()
        return
    row = models.SavedAlbum(
        profile_id=profile_id,
        album_id=snap.id,
        title=snap.title,
        artist=snap.artist,
        artist_id=snap.artist_id,
        cover=snap.cover,
        cover_large=snap.cover_large,
        year=snap.year,
        track_count=snap.track_count,
    )
    db.add(row)
    db.commit()


def remove_saved_album(db: Session, profile_id: int, album_id: str) -> None:
    db.execute(
        delete(models.SavedAlbum).where(
            models.SavedAlbum.profile_id == profile_id,
            models.SavedAlbum.album_id == album_id,
        )
    )
    db.commit()


def patch_saved_album_artist(
    db: Session,
    profile_id: int,
    album_id: str,
    artist: str,
    artist_id: str | None = None,
) -> None:
    row = db.scalar(
        select(models.SavedAlbum).where(
            models.SavedAlbum.profile_id == profile_id,
            models.SavedAlbum.album_id == album_id,
        )
    )
    if row is None:
        return
    row.artist = artist
    row.artist_id = artist_id
    db.commit()


async def list_saved_albums_enriched(
    db: Session, profile_id: int
) -> list[SavedAlbumSummary]:
    """Return saved albums.

    This used to repair "Unknown Artist" rows by asking Deezer. Deezer is gone,
    and the Spotify album snapshots saved today always carry their artist, so
    the rows are returned as stored. Kept async so the router is unchanged.
    """
    return list_saved_albums(db, profile_id)


# --------------------------------------------------------------------------- #
# Metadata source + Spotify auth
# --------------------------------------------------------------------------- #
def get_profile_metadata_source(db: Session, profile_id: int) -> str | None:
    row = db.get(models.ProfileMetadataSource, profile_id)
    return row.source if row else None


def set_profile_metadata_source(db: Session, profile_id: int, source: str) -> str:
    row = db.get(models.ProfileMetadataSource, profile_id)
    if row is None:
        row = models.ProfileMetadataSource(profile_id=profile_id, source=source)
        db.add(row)
    else:
        row.source = source
    row.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(row)
    return row.source


def get_spotify_auth(db: Session, profile_id: int) -> models.ProfileSpotifyAuth | None:
    return db.get(models.ProfileSpotifyAuth, profile_id)


def save_spotify_auth(
    db: Session,
    profile_id: int,
    *,
    encrypted_sp_dc: str,
    encrypted_access_token: str | None,
    expires_at: datetime | None,
    spotify_client_id: str | None = None,
) -> models.ProfileSpotifyAuth:
    row = db.get(models.ProfileSpotifyAuth, profile_id)
    if row is None:
        row = models.ProfileSpotifyAuth(profile_id=profile_id)
        db.add(row)
    row.encrypted_sp_dc = encrypted_sp_dc
    row.encrypted_access_token = encrypted_access_token
    row.access_token_expires_at = expires_at
    if spotify_client_id:
        row.spotify_client_id = spotify_client_id
    row.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(row)
    return row


def save_spotify_client_id(db: Session, profile_id: int, client_id: str) -> None:
    row = db.get(models.ProfileSpotifyAuth, profile_id)
    if row is None:
        return
    row.spotify_client_id = client_id
    row.updated_at = datetime.now(timezone.utc)
    db.commit()


def delete_spotify_auth(db: Session, profile_id: int) -> None:
    row = db.get(models.ProfileSpotifyAuth, profile_id)
    if row is not None:
        db.delete(row)
        db.commit()


def invalidate_spotify_access_token(db: Session, profile_id: int) -> None:
    """Drop cached Bearer token so the next request re-exchanges sp_dc."""
    row = db.get(models.ProfileSpotifyAuth, profile_id)
    if row is None:
        return
    row.encrypted_access_token = None
    row.access_token_expires_at = None
    row.updated_at = datetime.now(timezone.utc)
    db.commit()


def list_spotify_connected_profile_ids(db: Session) -> list[int]:
    rows = db.scalars(select(models.ProfileSpotifyAuth.profile_id)).all()
    return list(rows)



# --------------------------------------------------------------------------- #
# Track → YouTube video pins (manual "pick the right version" choices)
# --------------------------------------------------------------------------- #
def get_track_video_choice(db: Session, track_id: str) -> str | None:
    row = db.get(models.TrackVideoChoice, track_id)
    return row.video_id if row else None


def set_track_video_choice(db: Session, track_id: str, video_id: str) -> None:
    row = db.get(models.TrackVideoChoice, track_id)
    if row is None:
        db.add(models.TrackVideoChoice(track_id=track_id, video_id=video_id))
    else:
        row.video_id = video_id
    db.commit()


def get_stored_track_meta(db: Session, track_id: str) -> models.LikedTrack | None:
    """Any locally-saved snapshot of a track (liked, playlist, or recent).

    Library rows carry the title/artist as they were when saved, which is the
    only trustworthy description of a legacy id whose provider would now
    resolve it to something else entirely.
    """
    for model in (
        models.LikedTrack,
        models.PlaylistTrack,
        models.RecentlyPlayed,
    ):
        row = (
            db.execute(
                select(model).where(model.track_id == track_id).limit(1)
            )
            .scalars()
            .first()
        )
        if row is not None and (row.title or row.artist):
            return row
    return None



# --------------------------------------------------------------------------- #
# Lyrics cache (immutable → no TTL)
# --------------------------------------------------------------------------- #
def get_cached_lyrics(db: Session, track_id: str) -> models.TrackLyrics | None:
    return db.get(models.TrackLyrics, track_id)


def save_cached_lyrics(
    db: Session,
    track_id: str,
    *,
    synced_json: str | None,
    plain: str | None,
    source: str | None,
    provider_duration: int,
) -> None:
    row = db.get(models.TrackLyrics, track_id)
    if row is None:
        row = models.TrackLyrics(track_id=track_id)
        db.add(row)
    row.synced_json = synced_json
    row.plain = plain
    row.source = source
    row.provider_duration = provider_duration
    try:
        db.commit()
    except IntegrityError:
        db.rollback()


def get_lyrics_offset(db: Session, track_id: str) -> int:
    row = db.get(models.LyricsOffset, track_id)
    return row.offset_ms if row else 0


def set_lyrics_offset(db: Session, track_id: str, offset_ms: int) -> None:
    row = db.get(models.LyricsOffset, track_id)
    if row is None:
        row = models.LyricsOffset(track_id=track_id, offset_ms=offset_ms)
        db.add(row)
    else:
        row.offset_ms = offset_ms
    db.commit()


# --------------------------------------------------------------------------- #
# Devices / playback handoff
# --------------------------------------------------------------------------- #
# A device is "online" if it has heartbeat within this window. Generous
# relative to the client's ~15s beat so one dropped request does not make a
# device blink out of the picker mid-use.
DEVICE_ONLINE_WINDOW_SEC = 45


def upsert_device(
    db: Session, *, device_id: str, profile_id: int, name: str, kind: str
) -> models.Device:
    row = db.get(models.Device, device_id)
    if row is None:
        row = models.Device(id=device_id, profile_id=profile_id)
        db.add(row)
    row.profile_id = profile_id
    row.name = name
    row.kind = kind
    row.last_seen = datetime.now(timezone.utc)
    db.commit()
    db.refresh(row)
    return row


def touch_device(
    db: Session,
    *,
    device_id: str,
    profile_id: int,
    is_playing: bool,
    track_id: str | None,
    track_title: str | None,
    track_artist: str | None,
    track_cover: str | None = None,
    position_sec: int,
    position_ms: int = 0,
    duration_sec: int = 0,
    volume: int = 100,
    last_command_id: int = 0,
    name: str | None = None,
    kind: str | None = None,
) -> None:
    row = db.get(models.Device, device_id)
    if row is None:
        # Upsert. This used to return silently, and registration only happens
        # when the page loads — so a device whose register call failed (a PWA
        # waking on a flaky network) or whose row was removed heartbeated into
        # the void, invisible to every other device until someone reloaded it.
        row = models.Device(id=device_id, profile_id=profile_id)
        row.name = (name or "Device")[:80]
        row.kind = kind or "desktop"
        db.add(row)
    elif name and kind and (row.name != name[:80] or row.kind != kind):
        row.name = name[:80]
        row.kind = kind
    row.profile_id = profile_id
    row.is_playing = is_playing
    row.track_id = track_id
    row.track_title = track_title
    row.track_artist = track_artist
    row.track_cover = track_cover
    row.duration_sec = max(0, int(duration_sec or 0))
    row.volume = max(0, min(100, int(volume if volume is not None else 100)))
    # Never regresses: a beat that raced ahead of an older beat must not undo
    # the acknowledgement a controller is already waiting on.
    row.last_command_id = max(int(row.last_command_id or 0), int(last_command_id or 0))
    row.position_sec = position_sec
    row.position_ms = max(0, int(position_ms or 0)) or position_sec * 1000
    row.last_seen = datetime.now(timezone.utc)
    db.commit()


#: Devices unseen for longer than this are not listed. They keep their row
#: (and identity) — a laptop back from a holiday reappears on its first beat.
DEVICE_LIST_MAX_AGE_DAYS = 14


def mark_device_seen(db: Session, device_id: str) -> tuple[int, bool] | None:
    """Refresh presence without touching playback state.

    Returns (profile_id, was_online) or None when the device has no row. Called
    by the command poll: a device parked on the poll is demonstrably alive, and
    unlike the heartbeat the poll is driven by network completions rather than
    timers — which hidden desktop tabs throttle to once a minute, long enough
    to fall out of the online window while music is still playing.
    """
    row = db.get(models.Device, device_id)
    if row is None:
        return None
    was_online = device_is_online(row)
    row.last_seen = datetime.now(timezone.utc)
    db.commit()
    return int(row.profile_id), was_online


def list_devices(db: Session, profile_id: int) -> list[models.Device]:
    since = datetime.now(timezone.utc) - timedelta(days=DEVICE_LIST_MAX_AGE_DAYS)
    rows = (
        db.execute(
            select(models.Device)
            .where(models.Device.profile_id == profile_id)
            .where(models.Device.last_seen >= since)
            .order_by(models.Device.last_seen.desc())
        )
        .scalars()
        .all()
    )
    return list(rows)


def device_is_online(row: models.Device) -> bool:
    seen = row.last_seen
    if seen is None:
        return False
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - seen).total_seconds()
    return age <= DEVICE_ONLINE_WINDOW_SEC


# --------------------------------------------------------------------------- #
# Listening sessions (play-through derived from heartbeats)
# --------------------------------------------------------------------------- #
# Slack added to the wall-clock cap on a credited delta. Beats are timestamped
# on arrival and audio clocks run slightly ahead of the request that reports
# them, so an honest 2.5s tick can read as 2.6s; without slack it would be
# thrown away as a seek. Anything beyond this really is a jump forward.
_HEARD_SLACK_MS = 1_500
#: Fraction of the track that counts as having heard it.
COMPLETION_FRACTION = 0.9


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def get_open_listen_session(db: Session, device_id: str) -> models.ListenSession | None:
    return db.scalar(
        select(models.ListenSession)
        .where(
            models.ListenSession.device_id == device_id,
            models.ListenSession.ended_at.is_(None),
        )
        .order_by(models.ListenSession.id.desc())
        .limit(1)
    )


def _close_listen_session(session: models.ListenSession, at: datetime) -> None:
    session.ended_at = at
    if session.duration_ms > 0:
        session.completed = (
            session.max_position_ms >= COMPLETION_FRACTION * session.duration_ms
        )


def record_listen_beat(
    db: Session,
    *,
    device_id: str,
    profile_id: int,
    track_id: str | None,
    is_playing: bool,
    position_ms: int,
    duration_ms: int,
    track_title: str | None = None,
    track_artist: str | None = None,
    track_cover: str | None = None,
    now: datetime | None = None,
) -> models.ListenSession | None:
    """Fold one heartbeat into the device's listening session.

    Returns the session the beat now belongs to, or None when the device is
    idle. Runs inside the same threadpool call as `touch_device`, and commits.

    Rules, in order:
      - No beat for longer than twice the online window means the device went
        away without saying so; its open session ended at its last beat.
      - `track_id is None` closes any open session.
      - A different track closes the open session and opens a new one at the
        reported position.
      - Same track, and the *previous* beat was playing: the forward delta
        since that beat is credited only when it fits inside the wall time
        that passed (plus slack). A larger delta is a seek forward: the
        high-water mark advances, nothing is credited. A negative delta is a
        seek back: nothing changes. Keying on the previous beat's state is
        what credits the stretch up to a pause and the tail up to `ended`.
      - Same track, and the previous beat was paused: nothing is credited —
        any position change while paused was a scrub, not listening. The
        position is remembered so the resume beat starts from the new spot.
    """
    now = now or datetime.now(timezone.utc)
    position_ms = max(0, int(position_ms or 0))
    duration_ms = max(0, int(duration_ms or 0))

    session = get_open_listen_session(db, device_id)
    if session is not None:
        last = _aware(session.last_beat_at) or now
        if (now - last).total_seconds() > DEVICE_ONLINE_WINDOW_SEC * 2:
            _close_listen_session(session, last)
            session = None

    if track_id is None:
        if session is not None:
            _close_listen_session(session, now)
            db.commit()
        return None

    if session is not None and session.track_id != track_id:
        # Two sources can share one device id (a second tab or a stale PWA
        # window, both reading the same localStorage id). A *paused* beat for
        # another track while this session is playing and fresh is that other
        # source idling, not a track change: letting it through split every
        # real play into fragments and logged a phantom session a minute.
        last = _aware(session.last_beat_at) or now
        fresh = (now - last).total_seconds() <= DEVICE_ONLINE_WINDOW_SEC
        if not is_playing and session.last_playing and fresh:
            return session
        _close_listen_session(session, now)
        session = None
        db.commit()

    if session is None and not is_playing:
        # Nothing is being heard; the session opens on the first playing beat.
        return None

    if session is None:
        session = models.ListenSession(
            profile_id=profile_id,
            device_id=device_id,
            track_id=track_id,
            track_title=track_title,
            track_artist=track_artist,
            track_cover=track_cover,
            started_at=now,
            last_beat_at=now,
            last_position_ms=position_ms,
            last_playing=bool(is_playing),
            max_position_ms=position_ms,
            heard_ms=0,
            duration_ms=duration_ms,
            completed=False,
        )
        db.add(session)
        db.commit()
        return session

    last_beat = _aware(session.last_beat_at) or now
    elapsed_wall_ms = max(0, int((now - last_beat).total_seconds() * 1000))
    if session.last_playing:
        delta = position_ms - int(session.last_position_ms or 0)
        if 0 < delta <= elapsed_wall_ms + _HEARD_SLACK_MS:
            session.heard_ms = int(session.heard_ms or 0) + delta
    # The high-water mark is what the listener reached, playing or not; a
    # paused beat at 3:40 still means they got to 3:40.
    session.max_position_ms = max(int(session.max_position_ms or 0), position_ms)
    session.last_position_ms = position_ms
    session.last_playing = bool(is_playing)
    session.last_beat_at = now
    # The first beat often lands before the element knows its length.
    if duration_ms > 0 and duration_ms != session.duration_ms:
        session.duration_ms = duration_ms
    if track_title and not session.track_title:
        session.track_title = track_title
    if track_artist and not session.track_artist:
        session.track_artist = track_artist
    if track_cover and not session.track_cover:
        session.track_cover = track_cover
    if session.duration_ms > 0:
        session.completed = (
            session.max_position_ms >= COMPLETION_FRACTION * session.duration_ms
        )
    db.commit()
    return session


def list_listen_sessions_since(
    db: Session, profile_id: int, since: datetime
) -> list[models.ListenSession]:
    rows = db.scalars(
        select(models.ListenSession)
        .where(
            models.ListenSession.profile_id == profile_id,
            models.ListenSession.started_at >= since,
        )
        .order_by(models.ListenSession.started_at.desc())
    )
    return list(rows)


def enqueue_device_command(
    db: Session, *, device_id: str, command: str, payload: str | None
) -> int:
    """Queue a command and return its id, which the caller uses as an ack token."""
    row = models.DeviceCommand(
        device_id=device_id, command=command, payload=payload
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return int(row.id)


#: A command nobody collected within this long is dropped, not delivered late.
#: Every command means "now": a transfer sent to a laptop that was asleep must
#: not start music out of nowhere when its lid opens an hour later.
COMMAND_TTL_SEC = 90


def clear_device_commands(db: Session, device_id: str) -> int:
    """Drop every command still waiting for a device. Returns how many."""
    rows = (
        db.execute(select(models.DeviceCommand).where(models.DeviceCommand.device_id == device_id))
        .scalars()
        .all()
    )
    for r in rows:
        db.delete(r)
    db.commit()
    return len(rows)


def consume_device_commands(db: Session, device_id: str) -> list[models.DeviceCommand]:
    """Read and delete pending commands — consumed exactly once, expired ones dropped."""
    rows = (
        db.execute(
            select(models.DeviceCommand)
            .where(models.DeviceCommand.device_id == device_id)
            .order_by(models.DeviceCommand.id)
        )
        .scalars()
        .all()
    )
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=COMMAND_TTL_SEC)
    out = [
        models.DeviceCommand(
            id=r.id,
            device_id=r.device_id,
            command=r.command,
            payload=r.payload,
            created_at=_aware(r.created_at),
        )
        for r in rows
        if (_aware(r.created_at) or cutoff) >= cutoff
    ]
    for r in rows:
        db.delete(r)
    db.commit()
    return out
