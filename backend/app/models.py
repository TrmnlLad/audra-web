"""ORM models for Audra."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy import text as text_
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Profile(Base):
    """A local user profile created before entering the app."""

    __tablename__ = "profiles"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, index=True)
    username: Mapped[str] = mapped_column(
        String(32), unique=True, index=True, nullable=False
    )
    display_name: Mapped[str] = mapped_column(String(64), nullable=False)
    # Salted PBKDF2 digest of the user's login PIN. NULL for legacy profiles
    # created before auth existed — they set a PIN on first login.
    pin_hash: Mapped[str | None] = mapped_column(String(255), nullable=True)
    bio: Mapped[str | None] = mapped_column(Text, nullable=True)
    favorite_genre: Mapped[str | None] = mapped_column(String(32), nullable=True)
    accent_color: Mapped[str] = mapped_column(
        String(9), nullable=False, default="#1db954"
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )

    liked: Mapped[list["LikedTrack"]] = relationship(
        back_populates="profile",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    playlists: Mapped[list["Playlist"]] = relationship(
        back_populates="profile",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    recents: Mapped[list["RecentlyPlayed"]] = relationship(
        back_populates="profile",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    saved_albums: Mapped[list["SavedAlbum"]] = relationship(
        back_populates="profile",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    metadata_source: Mapped["ProfileMetadataSource | None"] = relationship(
        back_populates="profile",
        uselist=False,
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    spotify_auth: Mapped["ProfileSpotifyAuth | None"] = relationship(
        back_populates="profile",
        uselist=False,
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class ProfileMetadataSource(Base):
    """Per-profile catalog metadata provider preference."""

    __tablename__ = "profile_metadata_sources"

    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"),
        primary_key=True,
        index=True,
    )
    source: Mapped[str] = mapped_column(
        String(16), nullable=False, default="spotify_guest"
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, nullable=False
    )

    profile: Mapped["Profile"] = relationship(back_populates="metadata_source")


class ProfileSpotifyAuth(Base):
    """Encrypted Spotify web-player credentials for a profile."""

    __tablename__ = "profile_spotify_auth"

    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"),
        primary_key=True,
    )
    encrypted_sp_dc: Mapped[str] = mapped_column(Text, nullable=False)
    encrypted_access_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    access_token_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    spotify_client_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, nullable=False
    )

    profile: Mapped["Profile"] = relationship(back_populates="spotify_auth")


class TrackSnapshotMixin:
    """Denormalized track fields so the library renders without re-hitting the catalog.

    `track_id` is the canonical catalog id (`spotify:…`). Rows saved before
    Deezer was removed may still carry a legacy `deezer:` / bare numeric id;
    those play from this snapshot and are never looked up.
    """

    track_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    artist: Mapped[str] = mapped_column(String(300), nullable=False)
    artist_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    album: Mapped[str | None] = mapped_column(String(300), nullable=True)
    album_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    cover: Mapped[str | None] = mapped_column(Text, nullable=True)
    cover_large: Mapped[str | None] = mapped_column(Text, nullable=True)
    duration: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    isrc: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # Spotify content rating; nullable because providers that do not report one
    # (and legacy rows) must stay distinguishable from "known to be clean".
    explicit: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    preview: Mapped[str | None] = mapped_column(Text, nullable=True)


class LikedTrack(TrackSnapshotMixin, Base):
    """A track a profile has saved to its Liked Songs."""

    __tablename__ = "liked_tracks"
    __table_args__ = (
        UniqueConstraint("profile_id", "track_id", name="uq_liked_profile_track"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), index=True, nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )

    profile: Mapped["Profile"] = relationship(back_populates="liked")


class Playlist(Base):
    """A user-created playlist."""

    __tablename__ = "playlists"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), index=True, nullable=False
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(300), nullable=True)
    accent_color: Mapped[str] = mapped_column(
        String(9), nullable=False, default="#1db954"
    )
    spotify_uri: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )

    profile: Mapped["Profile"] = relationship(back_populates="playlists")
    tracks: Mapped[list["PlaylistTrack"]] = relationship(
        back_populates="playlist",
        cascade="all, delete-orphan",
        passive_deletes=True,
        order_by="PlaylistTrack.position",
    )


class PlaylistTrack(TrackSnapshotMixin, Base):
    """A track within a playlist (ordered)."""

    __tablename__ = "playlist_tracks"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    playlist_id: Mapped[int] = mapped_column(
        ForeignKey("playlists.id", ondelete="CASCADE"), index=True, nullable=False
    )
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    added_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )

    playlist: Mapped["Playlist"] = relationship(back_populates="tracks")


class RecentlyPlayed(TrackSnapshotMixin, Base):
    """A track a profile recently played (most-recent-first by played_at)."""

    __tablename__ = "recently_played"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), index=True, nullable=False
    )
    played_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False, index=True
    )

    profile: Mapped["Profile"] = relationship(back_populates="recents")


class SavedAlbum(Base):
    """An album a profile has saved to its library sidebar."""

    __tablename__ = "saved_albums"
    __table_args__ = (
        UniqueConstraint("profile_id", "album_id", name="uq_saved_profile_album"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), index=True, nullable=False
    )
    album_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    artist: Mapped[str] = mapped_column(String(300), nullable=False)
    artist_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
    cover: Mapped[str | None] = mapped_column(Text, nullable=True)
    cover_large: Mapped[str | None] = mapped_column(Text, nullable=True)
    year: Mapped[int | None] = mapped_column(Integer, nullable=True)
    track_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )

    profile: Mapped["Profile"] = relationship(back_populates="saved_albums")


class StreamCache(Base):
    """Cached YouTube resolution for a catalog track id.

    Keyed by canonical track id. Stores the resolved direct audio URL plus the
    moment it expires so the proxy can re-resolve lazily.
    """

    __tablename__ = "stream_cache"

    track_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    video_id: Mapped[str] = mapped_column(String(24), nullable=False)
    stream_url: Mapped[str] = mapped_column(Text, nullable=False)
    container: Mapped[str] = mapped_column(String(16), nullable=False, default="m4a")
    codec: Mapped[str | None] = mapped_column(String(32), nullable=True)
    bitrate: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    duration: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )
    resolved_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )


class TrackVideoChoice(Base):
    """A user-pinned YouTube video for a catalog track.

    Written when someone picks a version from the "choose the right one"
    shortlist. Consulted before the ranker on every later play, so a manual
    correction sticks permanently — unlike `stream_cache`, whose entries expire
    with the signed CDN URL and would otherwise let the ranker re-decide.
    """

    __tablename__ = "track_video_choices"

    track_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    video_id: Mapped[str] = mapped_column(String(24), nullable=False)
    chosen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )


class TrackLyrics(Base):
    """Cached lyrics for a catalog track. Immutable → cached forever.

    Unlike stream_cache (signed URLs that expire), lyrics never change, so there
    is no TTL. `synced_json` is the LRC parsed to a compact [[ms, text], ...]
    array; `plain` is the unsynced fallback. `source` records which provider
    won the fan-out. A row with neither synced nor plain records a negative
    lookup so we do not re-hit the network for a track with no lyrics anywhere.
    """

    __tablename__ = "track_lyrics"

    track_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    synced_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    plain: Mapped[str | None] = mapped_column(Text, nullable=True)
    source: Mapped[str | None] = mapped_column(String(24), nullable=True)
    provider_duration: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    cached_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )


class LyricsOffset(Base):
    """Per-track manual timing nudge, in milliseconds, on top of auto-scaling.

    Auto duration-scaling (see the lyrics endpoint) fixes proportional drift
    between the Spotify master the LRC was timed to and the YouTube upload we
    stream. A constant residual — a label intro tag on the YouTube version, say
    — is what this covers: the user bumps it a few hundred ms and it sticks,
    exactly like a pinned video choice.
    """

    __tablename__ = "lyrics_offsets"

    track_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    offset_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class Device(Base):
    """A browser session the user has Audra open in.

    Registered by the client with a stable id it keeps in localStorage, so the
    same laptop is one device across reloads rather than a new row each time.
    `last_seen` is refreshed by heartbeat; anything stale is treated as offline
    rather than deleted, so a device that returns keeps its identity.

    Playback state is denormalised here (title/artist, not a join) because the
    device list must render instantly and a device may be showing a track this
    server has never resolved.
    """

    __tablename__ = "devices"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False, default="desktop")
    last_seen: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )
    is_playing: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    track_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    track_title: Mapped[str | None] = mapped_column(String(300), nullable=True)
    track_artist: Mapped[str | None] = mapped_column(String(300), nullable=True)
    track_cover: Mapped[str | None] = mapped_column(String(600), nullable=True)
    position_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    #: The same position at millisecond resolution.
    #:
    #: A watching device extrapolates from this, and whole seconds carry up to
    #: half a second of rounding error — invisible on a progress bar, but enough
    #: to make synced lyrics highlight the wrong line on the mirroring screen.
    position_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    duration_sec: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    volume: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    #: Highest command id this device has executed.
    #:
    #: A remote controller shows its own action immediately (optimistic) and
    #: must ignore state samples that predate it, or the UI snaps backwards for
    #: a beat. Comparing against the id returned when the command was queued is
    #: exact — unlike a time window, it cannot be fooled by a periodic heartbeat
    #: that happens to land between "sent" and "executed".
    last_command_id: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class ListenSession(Base):
    """One stretch of a device playing one track, derived from its heartbeats.

    `recently_played` records what was *tapped*; this records what was
    *heard*. Nothing new is sent by the client — the beat it already emits
    carries track, position and playing state, and `crud.record_listen_beat`
    folds each one into the open session for that device.

    Exactly one open session (`ended_at IS NULL`) may exist per device,
    enforced by the partial unique index below: a beat for a different track
    closes the old one before opening the next. SQLite honours partial indexes,
    so this holds even if two beats race in separate threads.

    Title/artist/cover are denormalised from the beat for the same reason
    `Device` denormalises them: the server may never have resolved the track.
    """

    __tablename__ = "listen_sessions"
    __table_args__ = (
        Index(
            "ux_listen_sessions_open_device",
            "device_id",
            unique=True,
            sqlite_where=text_("ended_at IS NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    profile_id: Mapped[int] = mapped_column(
        ForeignKey("profiles.id", ondelete="CASCADE"), nullable=False, index=True
    )
    device_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    track_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    track_title: Mapped[str | None] = mapped_column(String(300), nullable=True)
    track_artist: Mapped[str | None] = mapped_column(String(300), nullable=True)
    track_cover: Mapped[str | None] = mapped_column(String(600), nullable=True)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False, index=True
    )
    last_beat_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )
    #: Position carried by the most recent beat — the base for the next delta.
    last_position_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    #: Whether the most recent beat said it was playing. A delta is only
    #: credited when the *previous* beat was playing: that is the stretch the
    #: audio actually ran, whether this beat is a tick, a pause, or the end.
    last_playing: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    #: Furthest position reported, ms. Monotonic within a session.
    max_position_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    #: Seconds credibly heard: the sum of forward deltas between consecutive
    #: playing beats, each capped at the wall time that elapsed, so a suspended
    #: tab is not credited for its absence. Seeks forward are not credited;
    #: seeks back subtract nothing.
    heard_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    #: max_position_ms reached 90% of duration_ms.
    completed: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    ended_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class DeviceCommand(Base):
    """A queued instruction for one device, consumed exactly once.

    Rows are deleted as they are read rather than flagged, which keeps the table
    self-cleaning and makes double-execution impossible: two concurrent polls
    cannot both see the same command.
    """

    __tablename__ = "device_commands"
    # AUTOINCREMENT, so an id is never reused. Command ids double as ack tokens
    # (a device reports the highest id it has run), and rows are deleted as
    # they are consumed — so without it SQLite restarts at 1 whenever the table
    # empties, and every device that ever ran command #76 appears to have
    # already acknowledged new commands #1, #2, …
    __table_args__ = {"sqlite_autoincrement": True}

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    device_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    command: Mapped[str] = mapped_column(String(24), nullable=False)
    payload: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, nullable=False
    )
