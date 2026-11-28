"""Pydantic request/response schemas."""
from __future__ import annotations

import re
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator

_USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.]+$")
_HEX_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_PIN_RE = re.compile(r"^\d{4,6}$")


def _validate_pin(value: str) -> str:
    if not _PIN_RE.match(value):
        raise ValueError("PIN must be 4 to 6 digits.")
    return value


# --------------------------------------------------------------------------- #
# Profiles
# --------------------------------------------------------------------------- #
class ProfileCreate(BaseModel):
    username: str = Field(min_length=3, max_length=32)
    display_name: str = Field(min_length=1, max_length=64)
    pin: str = Field(min_length=4, max_length=6)
    bio: str | None = Field(default=None, max_length=300)
    favorite_genre: str | None = Field(default=None, max_length=32)
    accent_color: str = Field(default="#1db954")

    @field_validator("username")
    @classmethod
    def validate_username(cls, value: str) -> str:
        if not _USERNAME_RE.match(value):
            raise ValueError(
                "Username may only contain letters, numbers, '_' and '.'"
            )
        return value

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        return _validate_pin(value)

    @field_validator("accent_color")
    @classmethod
    def validate_accent(cls, value: str) -> str:
        if not _HEX_RE.match(value):
            raise ValueError("accent_color must be a hex color like #1db954")
        return value


class ProfileRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    display_name: str
    bio: str | None
    favorite_genre: str | None
    accent_color: str
    created_at: datetime
    metadata_source: str = "spotify_guest"
    spotify_connected: bool = False


class MetadataSourceUpdate(BaseModel):
    source: str = Field(pattern=r"^(spotify|spotify_guest)$")


class SpotifyAuthCallback(BaseModel):
    profile_id: int
    sp_dc: str = Field(min_length=16, max_length=512)


class SpotifyLogout(BaseModel):
    profile_id: int


class SpotifyAuthStatus(BaseModel):
    connected: bool
    expires_at: datetime | None = None


class SpotifySyncResult(BaseModel):
    liked_imported: int = 0
    playlists_imported: int = 0
    playlist_tracks_imported: int = 0
    recents_imported: int = 0


class SpotifySyncStatus(BaseModel):
    """Live progress of a background library import."""

    state: str = "idle"  # idle | running | done | error
    phase: str = "idle"  # idle | starting | liked | playlists | recents | done
    liked_imported: int = 0
    playlists_imported: int = 0
    playlist_tracks_imported: int = 0
    recents_imported: int = 0
    playlists_total: int = 0
    playlists_done: int = 0
    playlists_failed: int = 0
    elapsed_sec: float = 0.0
    error: str | None = None


class SpotifyLoginUrl(BaseModel):
    url: str


# --------------------------------------------------------------------------- #
# Auth (PIN login)
# --------------------------------------------------------------------------- #
class AuthLookup(BaseModel):
    username: str = Field(min_length=1, max_length=32)


class AuthLookupResponse(BaseModel):
    """Tells the client whether to show 'set a PIN' or 'enter your PIN'."""

    exists: bool
    has_pin: bool
    display_name: str | None = None
    accent_color: str | None = None


class PinPayload(BaseModel):
    username: str = Field(min_length=1, max_length=32)
    pin: str = Field(min_length=4, max_length=6)

    @field_validator("pin")
    @classmethod
    def validate_pin(cls, value: str) -> str:
        return _validate_pin(value)


# --------------------------------------------------------------------------- #
# Catalog (normalized from Spotify)
# --------------------------------------------------------------------------- #
class Track(BaseModel):
    id: str
    title: str
    artist: str
    artist_id: str | None = None
    album: str | None = None
    album_id: str | None = None
    cover: str | None = None
    cover_large: str | None = None
    duration: int = 0  # seconds
    isrc: str | None = None
    # Spotify's content rating. Drives the "E" badge in the UI and, more
    # importantly, tells the resolver whether a clean/censored YouTube upload
    # is the wrong recording — an explicit track resolving to the radio edit is
    # a different master, not a formatting detail.
    explicit: bool | None = None
    preview: str | None = None  # 30s provider preview (last-resort fallback audio)
    playcount: int | None = None  # Spotify lifetime streams; None in search results


class Album(BaseModel):
    id: str
    title: str
    artist: str
    artist_id: str | None = None
    cover: str | None = None
    cover_large: str | None = None
    year: int | None = None
    track_count: int | None = None
    tracks: list[Track] = Field(default_factory=list)


class Artist(BaseModel):
    id: str
    name: str
    picture: str | None = None
    picture_large: str | None = None
    fans: int | None = None
    top_tracks: list[Track] = Field(default_factory=list)
    albums: list[Album] = Field(default_factory=list)


class CatalogPlaylist(BaseModel):
    """A public Spotify playlist, as search and the playlist page describe it.

    Distinct from the library's `PlaylistSummary`: these are not the
    listener's own playlists but Spotify's catalog — editorial ones
    (`official`, owned by Spotify) and community-curated ones.
    """

    id: str  # "spotify:<base62>"
    name: str
    description: str | None = None  # plain text; Spotify sends HTML
    owner: str | None = None
    owner_id: str | None = None
    #: Owned by Spotify itself: editorial ("All Out 80s") or generated mixes.
    official: bool = False
    cover: str | None = None
    cover_large: str | None = None
    track_count: int | None = None
    followers: int | None = None


class CatalogPlaylistPage(CatalogPlaylist):
    """A playlist plus one page of its tracks. `offset` + `len(tracks)` is
    where the next page starts; there are more while it is below `total`."""

    tracks: list[Track] = Field(default_factory=list)
    offset: int = 0
    total: int = 0
    #: The asking profile's library copy of this playlist, if it saved one.
    saved_playlist_id: int | None = None


class CatalogPlaylistSaved(BaseModel):
    """A catalog playlist copied into the listener's library."""

    playlist_id: int
    track_count: int
    #: The playlist had more tracks than one save copies.
    truncated: bool = False


#: The search sections the UI renders — the only ones `degraded` may name.
SEARCH_SECTIONS: tuple[str, ...] = ("tracks", "albums", "artists", "playlists")


class SearchResults(BaseModel):
    tracks: list[Track] = Field(default_factory=list)
    albums: list[Album] = Field(default_factory=list)
    artists: list[Artist] = Field(default_factory=list)
    playlists: list[CatalogPlaylist] = Field(default_factory=list)
    #: What Spotify ranked as the single best answer: "track", "artist",
    #: "album" or "playlist" (None when it did not say). "80s songs" is a
    #: playlist question and "drake" an artist one; the client leads with
    #: that section so the page answers the question that was asked.
    top_kind: str | None = None
    # Sections upstream failed to resolve. Empty on a clean response. Only
    # sections Audra renders are ever named here; episodes/podcasts/topResults
    # failures are logged and dropped, not surfaced — the user never saw them.
    degraded: list[str] = Field(default_factory=list)  # ⊆ SEARCH_SECTIONS
    # Served from the 24h stale grace after a live failure, not fetched now.
    stale: bool = False


class HomeSection(BaseModel):
    id: str
    heading: str
    kind: str  # "track" | "album" | "artist" | "playlist"
    tracks: list[Track] = Field(default_factory=list)
    albums: list[Album] = Field(default_factory=list)
    artists: list[Artist] = Field(default_factory=list)
    playlists: list[CatalogPlaylist] = Field(default_factory=list)
    #: Items in the full section. The home feed carries a preview of each
    #: section; this is how many its "Show all" page lists.
    total: int = 0


class HomeResponse(BaseModel):
    quick_access: list[Track] = Field(default_factory=list)
    sections: list[HomeSection] = Field(default_factory=list)


class StreamInfo(BaseModel):
    track_id: str
    source: str  # "youtube" | "preview"
    container: str
    codec: str | None = None
    bitrate: int = 0
    duration: int = 0
    stream_path: str  # relative URL the <audio> element should load
    # True when the ranker could not confidently identify the recording. The
    # returned stream is still the best guess and remains playable; the client
    # uses this to offer the shortlist instead of silently playing a cover, a
    # live cut, or the wrong song entirely.
    needs_choice: bool = False
    #: The YouTube video these bytes come from. The client puts it in the
    #: stream URL (`?v=`) so that each version of a song has its own URL: a
    #: media element must never be served two different files under one URL.
    video_id: str | None = None


class TrackCandidate(BaseModel):
    """One YouTube option shown in the "pick the right version" list."""

    video_id: str
    title: str
    uploader: str
    duration: int
    thumbnail: str
    score: int
    recommended: bool = False
    # Uploaded by the artist's own / Topic channel. Labels deliver the album
    # master there, but for explicit songs that master is often the radio edit,
    # so this is shown to inform the choice rather than to make it.
    official: bool = False


class TrackCandidates(BaseModel):
    track_id: str
    candidates: list[TrackCandidate]
    chosen_video_id: str | None = None


class LyricLineOut(BaseModel):
    t: int  # milliseconds from track start
    text: str


class LyricsOut(BaseModel):
    track_id: str
    # "synced" (timestamped, karaoke-capable), "plain" (text only), or "none".
    kind: str
    source: str | None = None
    lines: list[LyricLineOut] = Field(default_factory=list)
    plain: str = ""
    # Correction applied to the raw timestamps so they track the streamed audio:
    # auto duration-scale × manual nudge. Surfaced so the UI can label it and
    # show the current nudge.
    scale: float = 1.0
    offset_ms: int = 0


# --------------------------------------------------------------------------- #
# Devices / playback handoff
# --------------------------------------------------------------------------- #
class DeviceRegister(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    profile_id: int
    name: str = Field(min_length=1, max_length=80)
    kind: str = Field(pattern=r"^(phone|tablet|laptop|desktop)$")


class QueueItem(BaseModel):
    """One song in a device's up-next list, as much as a remote screen draws."""

    id: str = Field(max_length=200)
    title: str = Field(max_length=300)
    artist: str | None = Field(default=None, max_length=300)
    cover: str | None = Field(default=None, max_length=2000)
    explicit: bool = False
    #: Queued by hand ("Add to queue" / "Play next"), not just the rest of the list.
    queued: bool = False


#: How many upcoming songs a device reports; enough to fill a queue screen.
MAX_UP_NEXT = 50


class DeviceHeartbeat(BaseModel):
    device_id: str = Field(min_length=8, max_length=64)
    profile_id: int
    is_playing: bool = False
    track_id: str | None = None
    track_title: str | None = None
    track_artist: str | None = None
    track_cover: str | None = None
    position_sec: int = 0
    #: Same position at millisecond resolution; keeps mirrored lyrics in step.
    position_ms: int = 0
    duration_sec: int = 0
    volume: int = 100
    #: Highest command id this device has executed (see models.Device).
    last_command_id: int = 0
    #: Identity, carried on every beat so a device whose row is missing (never
    #: registered, or registered before a failed request) is recreated by its
    #: next beat instead of silently vanishing from every picker.
    name: str | None = Field(default=None, max_length=80)
    kind: str | None = Field(default=None, pattern=r"^(phone|tablet|laptop|desktop)$")
    #: What plays after the current song, hand-queued songs first. Absent from
    #: builds that predate the shared queue, so the server can tell "nothing
    #: queued" (an empty list) from "this device does not say" (None).
    up_next: list[QueueItem] | None = Field(default=None, max_length=MAX_UP_NEXT)
    #: Length of the whole up-next list; `up_next` may be its first part only.
    up_next_total: int = Field(default=0, ge=0)


class DeviceRead(BaseModel):
    id: str
    name: str
    kind: str
    online: bool
    is_playing: bool
    track_id: str | None = None
    track_title: str | None = None
    track_artist: str | None = None
    track_cover: str | None = None
    position_sec: int = 0
    position_ms: int = 0
    #: How long ago, in milliseconds, this position was measured.
    #:
    #: A device only reports when something changes, so a row can be many
    #: seconds old by the time anyone reads it. Without this, a reader has no
    #: way to tell a fresh position from a stale one and will happily rewind its
    #: clock to a moment that has already passed. Computed server-side, so it is
    #: immune to clock differences between devices.
    position_age_ms: int = 0
    duration_sec: int = 0
    volume: int = 100
    last_command_id: int = 0
    #: None when the device does not report its queue (an older build).
    up_next: list[QueueItem] | None = None
    up_next_total: int = 0


class DeviceListRead(BaseModel):
    """A device list plus a fingerprint of the state it reflects.

    The fingerprint is opaque to the client: it hands the last one back on the
    next watch, and the server holds the request open until the value actually
    changes. That turns "poll every second and diff" into "sleep until something
    happens", which is both cheaper and strictly fresher.
    """

    fingerprint: str
    devices: list[DeviceRead]


class DeviceCommandIn(BaseModel):
    """A command aimed at another device."""

    command: str = Field(
        pattern=r"^(transfer|play|pause|next|prev|seek|volume|yield|enqueue)$"
    )
    payload: dict | None = None


class DeviceCommandAck(BaseModel):
    """The queued command's id — the controller's ack token."""

    id: int


class DeviceCommandOut(BaseModel):
    id: int
    command: str
    payload: dict | None = None
    #: Epoch milliseconds after which the device must not execute this.
    #:
    #: The server's own TTL only applies when a command is collected. A phone
    #: that iOS froze mid-poll still has its network stack receive the reply,
    #: and hands it to the page when it wakes — possibly an hour later. Without
    #: an expiry the device checks itself, that late delivery starts music out
    #: of nowhere.
    expires_at_ms: int | None = None


# --------------------------------------------------------------------------- #
# Listening (play-through telemetry, derived from device heartbeats)
# --------------------------------------------------------------------------- #
class ListenTrackStat(BaseModel):
    """One track's listening record for a profile over a window."""

    track_id: str
    title: str | None = None
    artist: str | None = None
    cover: str | None = None
    #: Listening sessions, i.e. times this track was started on a device.
    plays: int = 0
    #: Sessions that reached 90% of the track.
    completions: int = 0
    heard_sec: int = 0
    #: Mean of (furthest position / duration) across sessions, 0–100.
    avg_completion_pct: int = 0
    last_played_at: datetime


class ListenSummary(BaseModel):
    heard_sec: int = 0
    sessions: int = 0
    completions: int = 0
    distinct_tracks: int = 0


# --------------------------------------------------------------------------- #
# Library
# --------------------------------------------------------------------------- #
class TrackSnapshot(BaseModel):
    """Track payload sent by the client when saving to the library."""

    id: str
    title: str
    artist: str
    artist_id: str | None = None
    album: str | None = None
    album_id: str | None = None
    cover: str | None = None
    cover_large: str | None = None
    duration: int = 0
    isrc: str | None = None
    explicit: bool | None = None
    preview: str | None = None


class PlaylistCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    accent_color: str = Field(default="#1db954")
    tracks: list[TrackSnapshot] = Field(default_factory=list)

    @field_validator("accent_color")
    @classmethod
    def validate_playlist_accent(cls, value: str) -> str:
        if not _HEX_RE.match(value):
            raise ValueError("accent_color must be a hex color like #1db954")
        return value


class PlaylistUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    accent_color: str | None = None

    @field_validator("accent_color")
    @classmethod
    def validate_playlist_accent(cls, value: str | None) -> str | None:
        if value is not None and not _HEX_RE.match(value):
            raise ValueError("accent_color must be a hex color like #1db954")
        return value


class PlaylistSummary(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    description: str | None
    accent_color: str = "#1db954"
    created_at: datetime
    track_count: int = 0
    cover: str | None = None


class PlaylistDetail(PlaylistSummary):
    tracks: list[Track] = Field(default_factory=list)


class AlbumSnapshot(BaseModel):
    """Album payload sent by the client when saving to the library."""

    id: str
    title: str
    artist: str
    artist_id: str | None = None
    cover: str | None = None
    cover_large: str | None = None
    year: int | None = None
    track_count: int | None = None


class SavedAlbumSummary(BaseModel):
    id: str
    title: str
    artist: str
    artist_id: str | None = None
    cover: str | None = None
    cover_large: str | None = None
    year: int | None = None
    track_count: int | None = None
    saved_at: datetime
