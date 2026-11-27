"""YouTube stream resolution: search, rank, extract.

Pipeline:
    1. Build several targeted queries (ISRC, official audio, topic, plain).
    2. Search YouTube for candidate videos — the direct fast path first
       (`youtube_fast.search`, ~0.4s), yt-dlp as fallback — deduped across
       queries, optionally seeded with results already fetched elsewhere.
    3. Rank candidates (artist/title/topic/official + duration + anti-interview).
       `pick()` stops here and returns the chosen video id.
    4. `extract()` the chosen video's direct audio URL with yt-dlp running
       in-process on a warm per-thread instance (subprocess as fallback).
    5. Reject resolves whose duration is far from the catalog track; on a
       failed extract, the runners-up are extracted in parallel.
    6. Cache until the signed URL expires.

Splitting pick from extract is what lets `/stream` start audio from a bridge
URL (see `youtube_fast`) the moment the video id is known, instead of waiting
for the full extraction.

Concurrency and priority: every YouTube request goes through `throttle()`,
which spaces launches to stay under YouTube's burst limit. Speculative work
(prefetch) runs with `Priority.PREFETCH` and yields to any foreground
resolve, so a tap never queues behind a guess.
"""
from __future__ import annotations

import asyncio
import contextvars
import enum
import json
import logging
import os
import re
import shutil
import sys
import threading
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from difflib import SequenceMatcher
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from ..schemas import Track
from . import http_client

_log = logging.getLogger(__name__)


class Priority(enum.IntEnum):
    FOREGROUND = 0  # someone is waiting to hear this
    PREFETCH = 1  # a guess about what they will tap next
    BACKGROUND = 2  # upkeep (refreshing URLs before they expire)


class PriorityRef:
    """Mutable priority shared by one job and everything it awaits.

    A prefetch that a listener then taps must stop yielding immediately. The
    job's context variable holds this object rather than a bare value so the
    upgrade reaches every throttle wait already in flight for that job.
    """

    __slots__ = ("value",)

    def __init__(self, value: Priority) -> None:
        self.value = value


current_priority: contextvars.ContextVar[PriorityRef | None] = contextvars.ContextVar(
    "ytdlp_priority", default=None
)
#: Foreground resolves currently running. Prefetch waits while this is > 0.
_foreground_active = 0
#: Prefetch resolves currently running. Background upkeep waits on these too.
_prefetch_active = 0


def foreground_started() -> None:
    global _foreground_active
    _foreground_active += 1


def foreground_finished() -> None:
    global _foreground_active
    _foreground_active = max(0, _foreground_active - 1)


def prefetch_started() -> None:
    global _prefetch_active
    _prefetch_active += 1


def prefetch_finished() -> None:
    global _prefetch_active
    _prefetch_active = max(0, _prefetch_active - 1)


def _must_yield() -> bool:
    """Whether the current task should let more urgent work go first."""
    ref = current_priority.get()
    if ref is None or ref.value == Priority.FOREGROUND:
        return False
    if ref.value == Priority.PREFETCH:
        return _foreground_active > 0
    return _foreground_active > 0 or _prefetch_active > 0

def _resolve_ytdlp_bin() -> str:
    """Prefer the venv's yt-dlp over a PyInstaller build on PATH.

    Homebrew ships yt-dlp as a PyInstaller bundle: every invocation unpacks a
    whole Python runtime into $TMPDIR/_MEIxxxx and dynamically loads it. Under
    the launchd-managed server that unpack stalled for ~10s at 0% CPU (blocked
    in module import, waiting on the OS to validate each freshly extracted
    dylib) — long enough that every yt-dlp call hit its timeout and playback
    fell back to 30-second previews, while the same command from a shell ran in
    ~1.5s. The venv's console script imports straight from site-packages: no
    unpack, no per-run validation, and it is pip-upgradable (which is how
    YouTube breakages get fixed).
    """
    candidate = Path(sys.executable).with_name("yt-dlp")
    if candidate.is_file():
        return str(candidate)
    return shutil.which("yt-dlp") or "yt-dlp"


YTDLP_BIN = _resolve_ytdlp_bin()

# How many tracks may resolve at once. Each resolution spends several yt-dlp
# invocations, so this multiplies: at 6 it could put ~30 simultaneous requests
# on YouTube from one IP, which is what earned the "Sign in to confirm you're
# not a bot" wall that took playback down. Three still covers a listener plus
# prefetch without bursting.
_resolve_semaphore = asyncio.Semaphore(3)

# ── YouTube rate-limit protection ────────────────────────────────────────
# YouTube throttles by IP on *burst rate*, not total volume: while the server
# was being refused, the same extraction run by hand from a shell succeeded.
# So every yt-dlp launch is spaced by a minimum interval — parallel callers
# still overlap, they just start staggered instead of all at once.
_YTDLP_MIN_INTERVAL_SEC = 0.35
# A direct innertube request is one HTTP call, where a yt-dlp run is several
# (webpage, player JS, player API). It is spaced proportionally less.
_FAST_MIN_INTERVAL_SEC = 0.12
# Once blocked, hammering deepens and extends the block. Back right off until
# it decays; playback keeps working from cache meanwhile.
_YTDLP_BLOCKED_INTERVAL_SEC = 2.0
_BOT_BLOCK_COOLDOWN_SEC = 30.0
# How often a waiting prefetch re-checks whether the foreground has cleared.
_PREFETCH_YIELD_SEC = 0.05

_launch_gate = asyncio.Lock()
_last_launch = 0.0
_blocked_until = 0.0


def note_bot_block() -> None:
    """Record that YouTube served its anti-bot wall, and slow down."""
    global _blocked_until
    _blocked_until = max(
        _blocked_until, asyncio.get_running_loop().time() + _BOT_BLOCK_COOLDOWN_SEC
    )


_note_bot_block = note_bot_block


def bot_blocked() -> bool:
    """True while the anti-bot cooldown is running."""
    try:
        return asyncio.get_running_loop().time() < _blocked_until
    except RuntimeError:
        return False


# A per-video age gate, which YouTube also words as "Sign in to confirm…"
# ("Sign in to confirm your age"). It is a fact about one video, not about
# this server: it must never trip the server-wide anti-bot cooldown, which
# switches the instant-start path off and slows extraction for every
# listener. Explicit music videos are routinely age-gated, so the old
# substring match turned ordinary searches into 30s outages.
_AGE_GATE_MARKERS = (
    "confirm your age",
    "age-restricted",
    "age restricted",
    "inappropriate for some users",
)


def is_age_gate_text(text: str) -> bool:
    low = (text or "").lower()
    return any(m in low for m in _AGE_GATE_MARKERS)


def is_bot_block_text(text: str) -> bool:
    low = (text or "").lower()
    if is_age_gate_text(low):
        return False
    return any(m in low for m in _BOT_BLOCK_MARKERS)


_is_bot_block = is_bot_block_text


async def throttle(*, fast: bool = False) -> None:
    """Space out YouTube requests to stay under its burst limit.

    Speculative work yields entirely while any foreground resolve is running:
    the spacing is a shared budget, and a guess must never spend the slot a
    tap needs. Foreground callers never wait on prefetch beyond one interval.
    """
    global _last_launch
    while _must_yield():
        await asyncio.sleep(_PREFETCH_YIELD_SEC)
    async with _launch_gate:
        loop = asyncio.get_running_loop()
        now = loop.time()
        if now < _blocked_until:
            interval = _YTDLP_BLOCKED_INTERVAL_SEC
        else:
            interval = _FAST_MIN_INTERVAL_SEC if fast else _YTDLP_MIN_INTERVAL_SEC
        wait = interval - (now - _last_launch)
        if wait > 0:
            await asyncio.sleep(wait)
        _last_launch = loop.time()


_throttle_launch = throttle

_track_locks: dict[str, asyncio.Lock] = {}
_locks_guard = asyncio.Lock()

_memory_cache: dict[str, "ResolvedStream"] = {}

# Format ladder, highest quality FIRST and AAC-locked at the top.
#
# Safari/iOS — the PWA's primary target — cannot decode Opus, so a webm/opus
# pick plays silently there even though it works on Chrome. YouTube's itag 140
# (AAC-LC ~130k) is the best universally-decodable audio, and itag 139 is a
# 49k AAC that sounds noticeably bad; asking for `abr>=100` first keeps a
# low-bitrate variant from ever winning when the good one exists. The webm and
# bare `bestaudio` rungs stay only as last-resort fallbacks for the rare video
# that publishes no AAC at all.
_AUDIO_FORMAT = (
    "bestaudio[acodec^=mp4a][abr>=100]/"
    "bestaudio[ext=m4a][abr>=100]/"
    "bestaudio[acodec^=mp4a]/"
    "bestaudio[ext=m4a]/"
    "bestaudio[ext=webm]/"
    "bestaudio"
)
# Below this the pick is a low-quality variant worth logging (itag 139 is 49k).
_LOW_BITRATE_WARN = 100
_DEFAULT_TTL = timedelta(hours=5)

# Shared yt-dlp flags for metadata search (flat playlist).
_YTDLP_SEARCH = (
    "--no-warnings",
    "--quiet",
    "--no-playlist",
    "--socket-timeout",
    "10",
    "--retries",
    "1",
)

# Extraction must use the default player client — android-only breaks direct URLs.
_YTDLP_EXTRACT = (
    "--no-warnings",
    "--quiet",
    "--no-playlist",
    "--socket-timeout",
    "15",
    "--retries",
    "2",
)

_SEARCH_LIMIT = 6
_MAX_CANDIDATES = 24
# Each attempt is a full extraction request. Three is ample — the ranker's top
# pick is almost always right — and it keeps the per-track request count low
# enough to stay under YouTube's burst limit.
_MAX_RESOLVE_ATTEMPTS = 3
_DURATION_REJECT_SEC = 60

# Titles that are almost never the studio recording the user asked for.
_BAD_TITLE_PHRASES = (
    "interview",
    "podcast",
    "reaction",
    "reacts",
    "review",
    "commentary",
    "making of",
    "behind the scenes",
    "producer explains",
    "producer on",
    "producer talks",
    "breakdown",
    "explains",
    "explained",
    "documentary",
    "episode",
    "live stream",
    "livestream",
    "dj set",
    "type beat",
    "karaoke",
    "tutorial",
    "lesson",
    "snippet",
    "teaser",
    "trailer",
    "reading",
    "analysis",
    "concert vlog",
    "vlog",
    "full album",
    "megamix",
    "mashup",
    "medley",
    "compilation",
    "story behind",
    "how i made",
    "studio session",
    "unreleased",
    "leaked",
    "news",
    "discussion",
)

# Videos ABOUT a song rather than the song: takedown notices, restoration
# announcements, copyright drama. These are uploaded to the artist's OWN
# channel and repeat the song title verbatim, so both of the ranker's strongest
# signals point straight at them — Bart Baker's "Royals Parody DELETED by
# Lorde's Publisher" outranked the actual parody. They need to outweigh channel
# authority, hence a penalty larger than the +12 that authority grants.
#
# Compared symmetrically against the catalog title, so a song genuinely called
# "The King Is Back" is not punished for its own name.
_META_VIDEO_PHRASES = (
    "deleted by",
    "deleted from",
    "got deleted",
    "why i deleted",
    "taken down",
    "takedown",
    "is back",
    "we won",
    "copyright claim",
    "copyright strike",
    "removed from youtube",
    "banned from",
    "apology",
    "response to",
)


# Words that mean "this is a DIFFERENT recording of the song" — a cover, a live
# take, a remix, a fan edit. Matched as whole tokens, never substrings, so
# "discover" is not a cover and "delivery" is not live.
#
# Compared SYMMETRICALLY against what the catalog asked for: an unwanted
# variant is heavily penalised, but if the Spotify track is itself
# "Song (Acoustic)" then an acoustic candidate is what we want and a studio one
# is the mismatch. That symmetry is what lets the ranker tell "wrong recording"
# apart from "right recording, unusual title".
_VARIANT_TOKENS = frozenset(
    {
        "cover",
        "covers",
        "remix",
        "remixed",
        "instrumental",
        "acapella",
        "a cappella",
        "karaoke",
        "nightcore",
        "8d",
        "reverb",
        "slowed",
        "sped",
        "live",
        "acoustic",
        "unplugged",
        "demo",
        "tribute",
        "mashup",
        "lofi",
        "orchestral",
        "piano",
        "guitar",
        "backing",
        "rehearsal",
        "session",
    }
)
# Multi-word variants, checked against the normalised title.
_VARIANT_PHRASES = (
    "sped up",
    "slowed down",
    "in the style of",
    "made famous by",
    "as made popular by",
    "ai cover",
    "8d audio",
    "bass boosted",
    # Pitch-shifted re-uploads, endemic to Latin/regional-Mexican catalogues:
    # the same recording retuned, so it is not the master the catalog means.
    "432hz",
    "432 hz",
    "440hz",
    "440 hz",
)
# Deliberately NOT variants: "remaster"/"remastered"/"radio edit"/"version"
# routinely appear on the official master (Boston's "Amanda" is only on
# YouTube as a 2021 remaster), so penalising them would reject the real thing.

_GOOD_TITLE_PHRASES = (
    "official audio",
    "official video",
    "official music video",
    "provided to youtube",
)

_FEAT_RE = re.compile(
    r"\s*[\(\[](?:feat\.?|ft\.?|featuring)[^\)\]]*[\)\]]",
    re.IGNORECASE,
)
_PAREN_SUFFIX_RE = re.compile(r"\s*[\(\[].*?[\)\]]", re.UNICODE)
# Catalog remaster suffixes: "Is This Love - 2017 Remaster"
_REMASTER_SUFFIX_RE = re.compile(
    r"\s*[-–]\s*\d{4}\s+Remaster(?:ed)?(?:\s+.*)?$",
    re.IGNORECASE,
)


@dataclass(slots=True)
class ResolvedStream:
    track_id: str
    video_id: str
    url: str
    container: str
    codec: str | None
    bitrate: int
    duration: int
    expires_at: datetime

    @property
    def expired(self) -> bool:
        return datetime.now(timezone.utc) >= self.expires_at


@dataclass(slots=True)
class Candidate:
    video_id: str
    title: str
    uploader: str
    duration: int


def content_type_for(container: str) -> str:
    c = (container or "").lower()
    if c in {"m4a", "mp4", "aac"}:
        return "audio/mp4"
    if c in {"webm", "opus"}:
        return "audio/webm"
    if c == "mp3":
        return "audio/mpeg"
    if c in {"ogg", "oga"}:
        return "audio/ogg"
    return "application/octet-stream"


def _fold_diacritics(text: str) -> str:
    """Strip accents so "Corazón" and "Corazon" compare equal.

    Uploaders type Spanish titles both ways — and Portuguese, French and
    Vietnamese ones too. Without folding, every accented catalog title loses
    token overlap against the unaccented upload of the same song, quietly
    penalising the correct match.
    """
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(c for c in decomposed if not unicodedata.combining(c))


def _normalize(text: str) -> str:
    lowered = _fold_diacritics(text.lower().strip())
    lowered = _FEAT_RE.sub("", lowered)
    lowered = _PAREN_SUFFIX_RE.sub("", lowered)
    lowered = re.sub(r"[^\w\s]", " ", lowered)
    return re.sub(r"\s+", " ", lowered).strip()


# Sequel / part numbers: "Song II", "Song 2", "Song Pt. 2".
#
# A trailing number is not a formatting quirk, it is a DIFFERENT SONG. Junior
# H's "Pacas en las Rakas II" sits on his own channel while the original
# "Pakas en las Rakas" only exists on his label's, so channel authority alone
# made the sequel outrank the real track — and confidently, so the listener was
# never offered a choice. Single-letter romans are excluded on purpose: a title
# ending in "X" or "V" is usually a name, not a part number.
_ROMAN_PARTS = {
    "ii": 2, "iii": 3, "iv": 4, "vi": 6, "vii": 7, "viii": 8, "ix": 9,
    "xi": 11, "xii": 12,
}
_SEQUEL_RE = re.compile(r"\b(?:pt|part|parte)?\s*(\d{1,2}|[ivx]{2,4})\s*$")


# Censorship markers. Spotify tells us whether the master is explicit, so a
# "clean"/"censored" upload of an explicit track is a DIFFERENT recording —
# the radio edit — not a cosmetic title difference. Lil Tecca's "SHOW ME UP"
# resolving to the bleeped version is the exact complaint this addresses.
_CLEAN_MARKERS = (
    "clean version",
    "clean edit",
    "censored",
    "bleeped",
    "no curse",
    "no cussing",
    "family friendly",
    "radio edit",
    "radio version",
)
_EXPLICIT_MARKERS = ("explicit",)


def _censorship_of(title: str, baseline: str = "") -> str | None:
    """"clean" / "explicit" if the title declares one, else None.

    Reads the RAW title, not `_normalize`, which strips parenthetical
    suffixes — and "(Clean)" / "(Explicit)" is exactly where these labels live.

    `baseline` is the catalog title, and markers it already contains are
    ignored: a song actually called "Clean Song" must not read as a censored
    upload, exactly as a track called "... - Live" wants the live take. Same
    symmetry the variant matcher uses.
    """

    def fold(text: str) -> str:
        raw = re.sub(r"[^\w\s]", " ", _fold_diacritics(text.lower()))
        return re.sub(r"\s+", " ", raw).strip()

    raw, base = fold(title), fold(baseline)
    # "explicit" is unambiguous, so it is decided first — otherwise a song
    # whose own name contains "clean" would shadow it.
    if any(m in raw and m not in base for m in _EXPLICIT_MARKERS):
        return "explicit"
    if any(m in raw and m not in base for m in _CLEAN_MARKERS):
        return "clean"
    # Bare "clean" as a whole token ("Song (Clean)"), never inside a word, and
    # never when the song title itself carries it.
    if "clean" in raw.split() and "clean" not in base.split():
        return "clean"
    return None


def _censorship_penalty(candidate_title: str, track: Track) -> int:
    """Cost of a censorship mismatch against the catalog's own rating."""
    if track.explicit is None:
        return 0  # provider did not say; do not guess
    declared = _censorship_of(candidate_title, baseline=track.title)
    if declared is None:
        return 0  # untitled either way — the common, correct case
    if track.explicit and declared == "clean":
        return -14  # explicit master, censored upload: wrong recording
    if not track.explicit and declared == "explicit":
        return -6  # clean master, explicit upload: milder but still a mismatch
    return 0


def _sequel_marker(title: str) -> str | None:
    """The part number a title declares, or None."""
    match = _SEQUEL_RE.search(_normalize(title))
    if not match:
        return None
    token = match.group(1)
    if token.isdigit():
        value = int(token)
        return str(value) if 2 <= value <= 20 else None
    return str(_ROMAN_PARTS[token]) if token in _ROMAN_PARTS else None


def _title_fidelity(candidate_title: str, track_title: str) -> float:
    """How faithfully a candidate title carries the wanted song title.

    Substring is the strong signal — official uploads decorate the title
    ("Artist - Song (Letra)") but keep it intact. The ratio fallback tolerates
    genuine spelling drift ("Pakas"/"Pacas") without letting an unrelated title
    through, since a different song scores far below the threshold.
    """
    want = _normalize(_core_title(track_title))
    got = _normalize(candidate_title)
    if not want:
        return 1.0
    if want in got:
        return 1.0
    return SequenceMatcher(None, want, got).ratio()


def _tokens(text: str) -> set[str]:
    return {t for t in _normalize(text).split() if len(t) > 1}


def _artist_parts(artist: str) -> list[str]:
    parts = [p.strip() for p in re.split(r"[,/&]| feat\.? | ft\.? ", artist, flags=re.I) if p.strip()]
    return parts or [artist.strip()]


def _clean_title(title: str) -> str:
    return _FEAT_RE.sub("", title).strip()


def _core_title(title: str) -> str:
    """Strip remaster/year noise so search matches the song users expect."""
    t = _clean_title(title)
    t = _PAREN_SUFFIX_RE.sub("", t).strip()
    t = _REMASTER_SUFFIX_RE.sub("", t).strip()
    # "Song Title - 2017 Remaster" inside parens already stripped; catch inline years.
    t = re.sub(r"\s*[-–]\s*\d{4}\s*$", "", t).strip()
    return t or title.strip()


def _build_queries(track: Track) -> list[str]:
    """Ordered search queries — earlier entries are higher intent."""
    title = _clean_title(track.title)
    core = _core_title(track.title)
    artist = track.artist.strip()
    queries: list[str] = []

    def add(q: str) -> None:
        q = q.strip()
        if q and q not in queries:
            queries.append(q)

    if track.isrc:
        add(track.isrc)
    # Order matters because only the first couple run in the common case, so
    # they must be SHAPED DIFFERENTLY rather than being near-duplicates.
    # "official audio" and '"title" artist official audio' returned a byte
    # identical result set for Magnus Ferrell's "Life Or Death" — half the
    # search budget spent twice — while the plain "Artist - Title" form, which
    # was sixth in line and therefore never ran, found it as the top hit. The
    # bare form is the strongest single query for anyone who is not a household
    # name, so it now sits alongside the keyword-stuffed one.
    if core.lower() != title.lower():
        add(f"{artist} {core} official audio")
        add(f"{artist} - {core}")
    add(f"{artist} {title} official audio")
    add(f"{artist} - {title}")
    add(f"{core} {artist}")
    add(f'"{title}" {artist} official audio')
    if core.lower() != title.lower():
        add(f'"{core}" {artist}')
    add(f"{artist} {core} topic")
    if track.album:
        album = _core_title(track.album) if track.album else track.album
        add(f"{artist} {core} {album}")
    return queries


def _is_topic_channel(uploader: str) -> bool:
    u = uploader.lower().strip()
    return u.endswith("- topic") or u.endswith(" - topic")


def _is_artist_channel(uploader: str, artist_parts: list[str]) -> bool:
    """True when the uploader IS the artist — their own or Topic channel.

    YouTube Music auto-generates a per-artist channel carrying the official
    master audio. It is normally named "Artist - Topic", but flat search
    frequently reports it as the bare artist name instead (Boston's shows up as
    uploader "Boston" with no uploader_id), which meant the "- topic" test never
    matched and the single most reliable signal we have scored nothing. Both
    spellings are accepted here.
    """
    base = _normalize(uploader)
    if not base:
        return False
    # Strip the conventional suffixes artist channels use ("Queen Official",
    # "Artist - Topic", "ArtistVEVO"), so the comparison is against the bare
    # name. Only an exact match on the remainder counts, so this cannot pull in
    # an unrelated channel — "Rock Songs" still fails against "Queen".
    for suffix in (" topic", " official", " vevo", " music", " band", " tv"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].strip()
            break
    return any(_normalize(p) and _normalize(p) == base for p in artist_parts)


def _title_overlap_score(title: str, track_title: str) -> int:
    track_tokens = _tokens(track_title)
    core_tokens = _tokens(_core_title(track_title))
    title_tokens = _tokens(title)
    if not track_tokens and not core_tokens:
        return 0
    # Match against both full metadata title and stripped core title.
    overlap = title_tokens & track_tokens
    core_overlap = title_tokens & core_tokens if core_tokens else set()
    best = max(len(overlap), len(core_overlap))
    ref = max(len(track_tokens), len(core_tokens))
    if best == 0:
        return -6
    if best >= ref:
        return 6
    if best >= max(1, ref - 1):
        return 3
    return 1


def _variant_set(text: str) -> frozenset[str]:
    """Variant markers present in a title (whole tokens + known phrases).

    Deliberately does NOT use `_normalize`, which strips parenthetical
    suffixes — and "(Live)", "(cover)", "(Karaoke Version)" is precisely where
    these markers live. Normalising first made every variant invisible, so a
    cover scored as highly as the real recording. Punctuation becomes
    whitespace so tokens stay whole and substrings can never match.
    """
    raw = re.sub(r"[^\w\s]", " ", (text or "").lower())
    raw = re.sub(r"\s+", " ", raw).strip()
    found = set(raw.split()) & _VARIANT_TOKENS
    found.update(p for p in _VARIANT_PHRASES if p in raw)
    return frozenset(found)


def _artist_authority(candidate: Candidate, artist_parts: list[str]) -> int:
    """How strongly this upload claims to BE the artist's own recording.

    Ranked by how hard the signal is to fake. Channel identity is owned by
    YouTube and cannot be spoofed from a title, so it dominates: a reupload
    calling itself "… official video hd" used to outrank Boston's own upload of
    "Amanda" purely on title text. An upload that ties itself to the artist
    nowhere at all is actively penalised — that is the shape of a cover, a
    tribute act, or an unrelated song that merely shares a name.
    """
    if _is_artist_channel(candidate.uploader, artist_parts):
        return 12

    uploader_norm = _normalize(candidate.uploader)
    title_norm = _normalize(candidate.title)

    for part in artist_parts:
        norm = _normalize(part)
        if not norm:
            continue
        # Artist name inside a larger channel name ("BostonVEVO", "Boston Music").
        if norm and norm in uploader_norm:
            return 6
    for part in artist_parts:
        norm = _normalize(part)
        # Distinctive stage-name fragment ("gambino" of "childish gambino").
        for token in norm.split():
            if len(token) >= 5 and token in uploader_norm:
                return 4
    for part in artist_parts:
        norm = _normalize(part)
        if norm and norm in title_norm:
            return 1  # credited in the title only — weak, and covers do this too

    return -8


def _duration_score(candidate: Candidate, track: Track) -> int:
    if not track.duration or not candidate.duration:
        return 0
    diff = abs(candidate.duration - track.duration)
    ratio = candidate.duration / track.duration
    # Interviews / podcasts / live sets are often 2–10× the song length.
    if ratio > 2.2 or ratio < 0.45:
        return -12
    if diff <= 5:
        return 5
    if diff <= 12:
        return 3
    if diff <= 25:
        return 1
    if diff <= 45:
        return -1
    return -8


def _rank_all(candidates: list[Candidate], track: Track) -> list[Candidate]:
    """Every candidate, best first, with nothing filtered out.

    `_rank` prunes to a tight band around the winner, which is right when we
    are about to spend an extraction request on each survivor. The picker needs
    the opposite: the runners-up are exactly what the user is choosing between,
    so pruning them leaves a "shortlist" of one.
    """
    return sorted(candidates, key=lambda c: _rank_score(c, track), reverse=True)


def _rank(candidates: list[Candidate], track: Track) -> list[Candidate]:
    """Score candidates; prefer official uploads and penalize interviews."""
    ranked = sorted(candidates, key=lambda c: _rank_score(c, track), reverse=True)
    if not ranked:
        return ranked

    best = _rank_score(ranked[0], track)
    filtered = [c for c in ranked if _rank_score(c, track) >= max(0, best - 6)]
    return filtered or ranked


def _duration_acceptable(resolved_duration: int, track: Track) -> bool:
    if not track.duration or not resolved_duration:
        return True
    return abs(resolved_duration - track.duration) <= _DURATION_REJECT_SEC


def _family_args() -> tuple[str, ...]:
    """The subprocess spelling of the YouTube IP family."""
    return {"4": ("--force-ipv4",), "6": ("--force-ipv6",)}.get(
        http_client.YOUTUBE_IP_FAMILY, ()
    )


async def _run(args: list[str], timeout: float) -> tuple[int, bytes, bytes]:
    await _throttle_launch()
    proc = await asyncio.create_subprocess_exec(
        YTDLP_BIN,
        *_family_args(),
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        return proc.returncode or 0, stdout, stderr
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise
    finally:
        # uvloop backs subprocess PIPEs with unix socketpairs, and a cancelled
        # communicate() (the wait_for timeout above) leaves the parent ends
        # open. Two leaked FDs per timed-out spawn accumulated until the
        # process hit macOS's 256-FD default and could no longer open ANY
        # socket — DNS, Spotify, everything failed at once. Closing the
        # transport releases the pair; on the success path it is a no-op.
        transport = getattr(proc, "_transport", None)
        if transport is not None:
            transport.close()


# ── In-process yt-dlp ────────────────────────────────────────────────────
#
# A subprocess per call paid ~0.2s of interpreter start and a cold TLS
# connection to YouTube every time, and re-read the player JS. One YoutubeDL
# instance per worker thread keeps its connections and its in-memory player
# cache across calls, which measured ~1.1s per extract against 1.6–2.0s. The
# subprocess path stays as the fallback for anything unexpected, and can be
# forced with AUDRA_YTDLP_INPROC=0.
_INPROC = os.environ.get("AUDRA_YTDLP_INPROC", "1") != "0"
_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ytdlp")
_tls = threading.local()


def _ydl(kind: str):
    """This thread's YoutubeDL for `kind` ("extract" | "search"), created once."""
    inst = getattr(_tls, kind, None)
    if inst is None:
        import yt_dlp

        common = {"quiet": True, "no_warnings": True, "noplaylist": True}
        # The YouTube IP family (see `http_client.YOUTUBE_IP_FAMILY`).
        source = http_client.youtube_source_address()
        if source:
            common["source_address"] = source
        if kind == "extract":
            opts = {
                **common,
                "format": _AUDIO_FORMAT,
                "skip_download": True,
                "socket_timeout": 15,
                "retries": 2,
            }
        else:
            opts = {
                **common,
                "extract_flat": True,
                "skip_download": True,
                "socket_timeout": 10,
                "retries": 1,
            }
        inst = yt_dlp.YoutubeDL(opts)
        setattr(_tls, kind, inst)
    return inst


class _InprocFailure(Exception):
    """yt-dlp reported a normal failure (unavailable video, bot wall, …)."""


def _extract_sync(video_id: str) -> dict:
    from yt_dlp.utils import DownloadError, ExtractorError

    try:
        info = _ydl("extract").extract_info(
            f"https://www.youtube.com/watch?v={video_id}", download=False
        )
    except (DownloadError, ExtractorError) as exc:
        raise _InprocFailure(str(exc)) from exc
    return info or {}


def _search_sync(query: str, limit: int) -> list[dict]:
    from yt_dlp.utils import DownloadError, ExtractorError

    try:
        result = _ydl("search").extract_info(f"ytsearch{limit}:{query}", download=False)
    except (DownloadError, ExtractorError) as exc:
        raise _InprocFailure(str(exc)) from exc
    return list((result or {}).get("entries") or [])


async def _in_executor(fn, *args, timeout: float):
    loop = asyncio.get_running_loop()
    return await asyncio.wait_for(
        loop.run_in_executor(_executor, fn, *args), timeout=timeout
    )


def _candidate_from_entry(obj: dict) -> Candidate | None:
    if not obj.get("id"):
        return None
    return Candidate(
        video_id=str(obj["id"]),
        title=str(obj.get("title") or ""),
        uploader=str(obj.get("uploader") or obj.get("channel") or ""),
        duration=int(obj.get("duration") or 0),
    )


async def _ytdlp_search(query: str, limit: int) -> list[Candidate]:
    """yt-dlp flat search — in-process, subprocess on unexpected failure."""
    if _INPROC:
        await throttle()
        try:
            entries = await _in_executor(_search_sync, query, limit, timeout=12.0)
            return [c for c in map(_candidate_from_entry, entries) if c]
        except asyncio.TimeoutError:
            _log.warning("yt-dlp search timed out (12s) for %r", query)
            return []
        except _InprocFailure as exc:
            err = str(exc)
            if is_bot_block_text(err):
                note_bot_block()
                _log.error("yt-dlp SEARCH BLOCKED for %r: %s", query, err[:200])
            else:
                _log.warning("yt-dlp search failed for %r: %s", query, err[:200])
            return []
        except Exception as exc:  # noqa: BLE001 — fall back to the subprocess
            _log.warning("in-process search crashed for %r (%r); using subprocess", query, exc)

    try:
        code, stdout, stderr = await _run(
            [
                *_YTDLP_SEARCH,
                "--flat-playlist",
                "--dump-json",
                f"ytsearch{limit}:{query}",
            ],
            timeout=12.0,
        )
    except asyncio.TimeoutError:
        # Previously invisible: a timing-out search returned [] indistinguishably
        # from "no results", so a systematically failing search looked like a
        # track with no YouTube match.
        _log.warning("yt-dlp search timed out (12s) for %r", query)
        return []
    if code != 0:
        err = stderr.decode("utf-8", "ignore").strip()
        if is_bot_block_text(err):
            # Widen launch spacing for every caller until the limit decays.
            note_bot_block()
            _log.error("yt-dlp SEARCH BLOCKED for %r: %s", query, err[:200])
        else:
            _log.warning("yt-dlp search failed for %r: %s", query, err[:200])
        return []
    candidates: list[Candidate] = []
    for line in stdout.decode("utf-8", "ignore").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        candidate = _candidate_from_entry(obj)
        if candidate:
            candidates.append(candidate)
    return candidates


async def _flat_search(query: str, limit: int = _SEARCH_LIMIT) -> list[Candidate]:
    """Search YouTube: direct fast path first, yt-dlp when it cannot answer."""
    from . import youtube_fast

    fast = await youtube_fast.search(query, limit=limit)
    if fast is not None:
        return fast
    return await _ytdlp_search(query, limit)


# Queries per parallel batch on the direct search path. Launches are still
# spaced by `throttle`, so a batch of four reaches YouTube over ~0.4s, not as
# one burst.
_FAST_BATCH = 4


async def _search_batch(queries, track: Track, absorb, merged: list[Candidate]) -> bool:
    """Run searches concurrently; True as soon as a confident match exists."""
    tasks = [asyncio.create_task(_flat_search(q)) for q in queries]
    try:
        for finished in asyncio.as_completed(tasks):
            try:
                absorb(await finished)
            except Exception:  # noqa: BLE001 — one failed query is not the batch
                continue
            if any(is_confident(c, track) for c in merged):
                return True
        return False
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()


async def _collect_candidates(
    track: Track, *, seed: list[Candidate] | None = None
) -> list[Candidate]:
    """Gather candidates — top queries run in parallel for lower cold latency.

    `seed` is a batch already fetched elsewhere (the search endpoint runs a
    YouTube search for the listener's raw query alongside the Spotify one).
    When it already contains a confident match, no further search runs.
    """
    queries = _build_queries(track)
    seen: set[str] = set()
    merged: list[Candidate] = []

    def absorb(batch: list[Candidate]) -> None:
        for candidate in batch:
            if candidate.video_id in seen:
                continue
            seen.add(candidate.video_id)
            merged.append(candidate)

    if seed:
        absorb(seed)
        if any(is_confident(c, track) for c in merged):
            return merged

    from . import youtube_fast

    if youtube_fast.ENABLED and youtube_fast.search_breaker.allow() and not bot_blocked():
        # Direct searches are single ~0.4s requests, so the whole query ladder
        # runs in parallel batches instead of one query at a time — and each
        # batch stops the moment any result is confident, which is the same
        # stopping rule the sequential ladder below uses. A hard track that
        # needed five searches paid ~2.3s in series; this pays ~2 batches.
        for start in range(0, len(queries), _FAST_BATCH):
            if len(merged) >= _MAX_CANDIDATES:
                break
            if await _search_batch(queries[start : start + _FAST_BATCH], track, absorb, merged):
                break
        return merged

    # Fast lane: ISRC alone is often enough; try before wider search.
    if track.isrc:
        absorb(await _flat_search(track.isrc, limit=6))
        if merged:
            ranked = _rank(merged, track)
            if ranked and _rank_score(ranked[0], track) >= 4:
                return ranked

    # Parallel batch of the highest-intent text queries. Kept narrow: this used
    # to fan out 3-4 at once which, multiplied across concurrent tracks and the
    # client's pointer-down prefetch, is what tripped YouTube's rate limit. The
    # sequential escalation below still runs when two queries come back thin, so
    # hard-to-match tracks keep their coverage — we just stop paying that cost
    # for the common case that resolves on the first query.
    parallel = queries[:2]
    batches = await asyncio.gather(
        *[_flat_search(q) for q in parallel],
        return_exceptions=True,
    )
    for batch in batches:
        if isinstance(batch, list):
            absorb(batch)
        if len(merged) >= _MAX_CANDIDATES:
            break

    # Keep searching until something is actually WORTH playing.
    #
    # This used to stop as soon as four candidates existed, which confuses
    # volume with relevance. Searching "Magnus Ferrell Life Or Death" returns
    # four videos from his channel — none of them "Life Or Death" — and the
    # count gate declared victory, so the queries that do find the song never
    # ran and the user was offered five wrong options. Gating on whether any
    # candidate would actually pass the confidence bar fixes the whole class:
    # an easy track still costs the two parallel searches (the first usually
    # nails it), and only genuinely hard ones spend the rest of the budget.
    for query in queries[len(parallel) :]:
        if len(merged) >= _MAX_CANDIDATES:
            break
        if any(is_confident(c, track) for c in merged):
            break
        absorb(await _flat_search(query))

    return merged


def _rank_score(candidate: Candidate, track: Track) -> int:
    """Score a YouTube candidate against the catalog track.

    Weighting reflects how hard each signal is to fake. Channel identity
    (`_artist_authority`) dominates, because anyone can type "official" into a
    title but only the artist can upload to the artist's channel. Recording
    identity (`_variant_set`) comes next, since a flawless-looking match that is
    secretly a live cut or a cover is the failure users actually notice.
    """
    artist_parts = _artist_parts(track.artist)
    track_title = _clean_title(track.title)
    core_title = _core_title(track.title)
    title = candidate.title.lower()
    s = 0

    # Who is this by?
    s += _artist_authority(candidate, artist_parts)

    # Is it the right RECORDING? Compare the variant markers each side carries,
    # so an unwanted "(Live)" is punished but a wanted one is not.
    wanted = _variant_set(f"{track.title} {track.album or ''}")
    got = _variant_set(candidate.title)
    unwanted = got - wanted
    s -= 14 * len(unwanted)  # cover / live / remix we did not ask for
    s -= 6 * len(wanted - got)  # asked for acoustic, got the studio cut

    # A part number that disagrees means a different song, not a different
    # pressing of the same one — "Pacas en las Rakas II" is its own track. This
    # has to bite as hard as a variant, because the sequel frequently lives on
    # the artist's own channel while the original sits on the label's, and
    # channel authority alone would otherwise hand it the win.
    if _sequel_marker(candidate.title) != _sequel_marker(track.title):
        s -= 14

    s += _censorship_penalty(candidate.title, track)

    # Is it the right song?
    s += _title_overlap_score(candidate.title, track_title)
    cand_norm = _normalize(candidate.title)
    # The "bare exact title" bonus is for uploads named just the song, the
    # hallmark of a Topic/artist channel. It must not reward "Amanda (Live in
    # Boston 1987)" — `_normalize` strips that suffix, so gate on the raw
    # variant scan instead, which sees what normalisation threw away.
    if cand_norm and cand_norm == _normalize(core_title) and not unwanted:
        s += 8
    elif track_title.lower() in title or core_title.lower() in title:
        s += 3

    # Corroboration.
    s += _duration_score(candidate, track)
    if track.album:
        album_norm = _normalize(_core_title(track.album))
        if album_norm and len(album_norm) >= 4 and album_norm in cand_norm:
            s += 2

    for phrase in _GOOD_TITLE_PHRASES:
        if phrase in title:
            s += 3
            break
    for phrase in _BAD_TITLE_PHRASES:
        if phrase in title:
            s -= 8
    wanted_title_low = track.title.lower()
    for phrase in _META_VIDEO_PHRASES:
        if phrase in title and phrase not in wanted_title_low:
            s -= 16
            break
    if track.duration and candidate.duration and candidate.duration < max(
        45, track.duration // 3
    ):
        s -= 4
    return s


# A candidate must clear this to play without asking. Calibrated against the
# shape of a real match: artist channel (12) + exact title (8) + duration (5)
# scores ~25, while a cover by a random channel lands near 0 once the variant
# penalty applies. Sitting the bar at 14 means anything auto-played has real
# artist corroboration, not just matching words.
_MIN_CONFIDENT_SCORE = 14
# Even a high score is not trusted if the length disagrees — that combination
# means the right song in the wrong form (edit, extended mix, full album rip).
_CONFIDENT_DURATION_TOLERANCE_SEC = 25


# The candidate title must actually carry the song's name to auto-play. A high
# score with a near-miss title is the "right artist, adjacent song" failure —
# a sequel, a different single from the same release — and that is precisely
# the case where the listener should be shown the shortlist instead.
_MIN_TITLE_FIDELITY = 0.82


def is_confident(candidate: Candidate, track: Track) -> bool:
    """Whether this match is strong enough to play without asking the user."""
    if _rank_score(candidate, track) < _MIN_CONFIDENT_SCORE:
        return False
    if track.duration and candidate.duration:
        if abs(candidate.duration - track.duration) > _CONFIDENT_DURATION_TOLERANCE_SEC:
            return False
    if _sequel_marker(candidate.title) != _sequel_marker(track.title):
        return False
    if _censorship_penalty(candidate.title, track) < 0:
        return False
    if _title_fidelity(candidate.title, track.title) < _MIN_TITLE_FIDELITY:
        return False
    return True


def _parse_expiry(url: str) -> datetime:
    try:
        qs = parse_qs(urlparse(url).query)
        exp = qs.get("expire", [None])[0]
        if exp and exp.isdigit():
            return datetime.fromtimestamp(int(exp), tz=timezone.utc) - timedelta(minutes=5)
    except (ValueError, TypeError):
        pass
    return datetime.now(timezone.utc) + _DEFAULT_TTL


def _url_from_info(info: dict) -> str | None:
    url = info.get("url")
    if url:
        return url
    # Audio-only formats, best AAC first — same Safari-compatibility rule as
    # _AUDIO_FORMAT, applied to whatever yt-dlp actually returned.
    audio_only = [
        f
        for f in (info.get("formats") or [])
        if f.get("url") and f.get("vcodec") in (None, "none", "n/a")
    ]
    if not audio_only:
        return None
    audio_only.sort(
        key=lambda f: (
            str(f.get("acodec") or "").startswith("mp4a"),
            float(f.get("abr") or 0),
        ),
        reverse=True,
    )
    return str(audio_only[0]["url"])


# YouTube's anti-bot wall ("Sign in to confirm you're not a bot"). When this
# fires no player client returns formats and nothing on the Mac fixes it — it
# needs a fresh yt-dlp (or it clears itself). Logged distinctly so it is
# greppable instead of hiding as a generic failure. The age gate shares the
# "sign in to confirm" wording and is excluded by `is_bot_block_text`.
_BOT_BLOCK_MARKERS = (
    "sign in to confirm",
    "not a bot",
    "player response",
    "unable to extract",
)


async def _extract_once(video_id: str) -> tuple[int, bytes, bytes]:
    """One extraction, returned in the subprocess's (code, stdout, stderr) shape.

    In-process by default; the subprocess shape is kept so both paths share
    the retry and bot-wall handling in `_resolve_video`.
    """
    if _INPROC:
        await throttle()
        try:
            info = await _in_executor(_extract_sync, video_id, timeout=22.0)
            return 0, json.dumps(info).encode(), b""
        except _InprocFailure as exc:
            return 1, b"", str(exc).encode()
        except asyncio.TimeoutError:
            return 1, b"", b"in-process extraction timed out (22s)"
        except Exception as exc:  # noqa: BLE001 — fall back to the subprocess
            _log.warning(
                "in-process extract crashed for %s (%r); using subprocess", video_id, exc
            )
    return await _run(
        [
            *_YTDLP_EXTRACT,
            "-f",
            _AUDIO_FORMAT,
            "-j",
            f"https://www.youtube.com/watch?v={video_id}",
        ],
        timeout=22.0,
    )


async def _resolve_video(track_id: str, video_id: str) -> ResolvedStream | None:
    code, stdout, stderr = await _extract_once(video_id)

    if (code != 0 or not stdout) and _is_bot_block(
        stderr.decode("utf-8", "ignore")
    ):
        # The wall is a burst-rate response, not a verdict on this video: the
        # same extraction succeeds moments later once the rate decays. Register
        # the block (which widens the launch spacing for everyone) and give it
        # one paced retry before writing the track off as unplayable.
        _note_bot_block()
        _log.warning(
            "yt-dlp rate-limited on %s; backing off and retrying once", video_id
        )
        await asyncio.sleep(3.0)
        code, stdout, stderr = await _extract_once(video_id)

    if code != 0 or not stdout:
        err = stderr.decode("utf-8", "ignore").strip()
        if _is_bot_block(err):
            _note_bot_block()
            _log.error(
                "yt-dlp EXTRACTION BLOCKED for %s (rate limit persisted): %s",
                video_id,
                err[:200],
            )
        elif err:
            _log.warning("yt-dlp failed for %s: %s", video_id, err[:200])
        return None
    try:
        info = json.loads(stdout.decode("utf-8", "ignore"))
    except json.JSONDecodeError:
        return None

    url = _url_from_info(info)
    if not url:
        return None

    bitrate = int(info.get("abr") or 0)
    codec = info.get("acodec")
    if bitrate and bitrate < _LOW_BITRATE_WARN:
        _log.warning(
            "Low-bitrate audio for %s: %s %skbps (no better format offered)",
            video_id,
            codec,
            bitrate,
        )
    return ResolvedStream(
        track_id=track_id,
        video_id=video_id,
        url=url,
        container=str(info.get("ext") or "m4a"),
        codec=codec,
        bitrate=bitrate,
        duration=int(info.get("duration") or 0),
        expires_at=_parse_expiry(url),
    )


async def _get_track_lock(track_id: str) -> asyncio.Lock:
    async with _locks_guard:
        lock = _track_locks.get(track_id)
        if lock is None:
            lock = asyncio.Lock()
            _track_locks[track_id] = lock
        return lock


# Ranked candidates from the most recent search per track, so the "pick the
# right version" endpoint can answer instantly instead of re-searching YouTube
# (which is both slow and more rate-limit pressure).
_candidate_cache: dict[str, list[Candidate]] = {}
_CANDIDATE_CACHE_MAX = 256


def remember_candidates(track_id: str, candidates: list[Candidate]) -> None:
    if len(_candidate_cache) >= _CANDIDATE_CACHE_MAX:
        _candidate_cache.pop(next(iter(_candidate_cache)), None)
    _candidate_cache[track_id] = candidates[:8]


def cached_candidates(track_id: str) -> list[Candidate]:
    return _candidate_cache.get(track_id, [])


async def ranked_candidates(track: Track, limit: int = 5) -> list[Candidate]:
    """Top matches for a track, best first — for the manual picker."""
    cached = cached_candidates(track.id)
    if cached:
        return cached[:limit]
    async with _resolve_semaphore:
        found = await _collect_candidates(track)
    ranked = _rank_all(found, track) if found else []
    if ranked:
        remember_candidates(track.id, ranked)
    return ranked[:limit]


async def resolve_video_id(track_id: str, video_id: str) -> ResolvedStream | None:
    """Resolve one specific video — used when the user picks a version."""
    async with _resolve_semaphore:
        resolved = await _resolve_video(track_id, video_id)
    if resolved:
        _memory_cache[track_id] = resolved
    return resolved


@dataclass(slots=True)
class Pick:
    """Which video a track resolves to, decided before any extraction."""

    video_id: str
    confident: bool
    #: Up to `_MAX_RESOLVE_ATTEMPTS` candidates, best first — the first is the
    #: pick, the rest are what `extract_best` falls back to.
    shortlist: list[Candidate]
    #: Video length as the search reported it (0 when unknown).
    duration: int = 0


async def pick(track: Track, *, seed: list[Candidate] | None = None) -> Pick | None:
    """Search and rank; return the video to play without extracting it."""
    candidates = await _collect_candidates(track, seed=seed)
    if not candidates:
        return None
    # Remember the FULL ordering for the picker, but only shortlist the tight
    # band around the winner for extraction.
    remember_candidates(track.id, _rank_all(candidates, track))
    ranked = _rank(candidates, track)
    # A search-reported length far from the catalog's is rejected before a
    # single extraction is spent on it; unknown lengths are left to extract.
    plausible = [c for c in ranked if _duration_acceptable(c.duration, track)] or ranked
    shortlist = plausible[:_MAX_RESOLVE_ATTEMPTS]
    best = shortlist[0]
    return Pick(
        video_id=best.video_id,
        confident=is_confident(best, track),
        shortlist=shortlist,
        duration=best.duration,
    )


# If the pick's extraction has not returned by now, start the runner-up
# alongside it. A healthy extract is ~1.1s; three means something is wrong,
# and waiting on it serially is how a cold play used to reach 5s+.
_HEDGE_AFTER_SEC = 3.0


async def extract(track_id: str, video_id: str) -> ResolvedStream | None:
    """Extract one video's direct audio URL (no caching)."""
    return await _resolve_video(track_id, video_id)


async def extract_best(track: Track, chosen: Pick) -> ResolvedStream | None:
    """Extract the pick; on failure, the runners-up in parallel.

    Runners-up are not extracted pre-emptively: the pick is almost always
    right, and three extractions per play is exactly the burst that earns
    YouTube's bot wall. They start only when the pick fails or stalls past
    `_HEDGE_AFTER_SEC`, and then together, so a failure costs one extra
    extraction's latency rather than one per candidate.
    """

    def usable(resolved: ResolvedStream | None) -> bool:
        return resolved is not None and _duration_acceptable(resolved.duration, track)

    primary = asyncio.create_task(extract(track.id, chosen.video_id))
    done, _ = await asyncio.wait({primary}, timeout=_HEDGE_AFTER_SEC)
    others = [c.video_id for c in chosen.shortlist if c.video_id != chosen.video_id]

    if done:
        result = primary.result()
        if usable(result):
            return result
        # The pick failed outright. Extract the runners-up together and keep
        # rank order among them — they finish within moments of each other,
        # and the better-ranked one is the better match.
        if not others:
            return None
        results = await asyncio.gather(
            *(extract(track.id, vid) for vid in others), return_exceptions=True
        )
        for result in results:
            if isinstance(result, ResolvedStream) and usable(result):
                return result
        return None

    # The pick stalled. Race it against the runners-up and take the first
    # usable answer: waiting for a stalled extraction to time out is the very
    # delay the hedge exists to remove.
    if not others:
        result = await primary
        return result if usable(result) else None
    pending = {primary, *(asyncio.create_task(extract(track.id, vid)) for vid in others)}
    try:
        while pending:
            finished, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for task in finished:
                if task.exception() is None and usable(task.result()):
                    return task.result()
        return None
    finally:
        for task in pending:
            task.cancel()


async def resolve(track: Track) -> ResolvedStream | None:
    """Resolve a playable YouTube audio URL for a catalog track (memory-cached)."""
    cached = _memory_cache.get(track.id)
    if cached and not cached.expired:
        return cached

    lock = await _get_track_lock(track.id)
    async with lock:
        cached = _memory_cache.get(track.id)
        if cached and not cached.expired:
            return cached

        async with _resolve_semaphore:
            chosen = await pick(track)
            if chosen is None:
                return None
            resolved = await extract_best(track, chosen)
            if resolved is not None:
                _memory_cache[track.id] = resolved
            return resolved


async def resolve_with_confidence(
    track: Track,
) -> tuple[ResolvedStream | None, bool]:
    """Resolve, and report whether the match is strong enough to auto-play.

    A low-confidence result is still returned — it is the best guess and the
    caller may still play it — but the flag lets the client offer the user the
    shortlist instead of silently playing the wrong recording.
    """
    resolved = await resolve(track)
    if resolved is None:
        return None, False
    shortlist = cached_candidates(track.id)
    picked = next(
        (c for c in shortlist if c.video_id == resolved.video_id), None
    )
    if picked is None:
        # Served from cache with no shortlist retained — trust the duration,
        # which is the one check that does not need the candidate list.
        return resolved, _duration_acceptable(resolved.duration, track)
    return resolved, is_confident(picked, track)


def get_cached(track_id: str) -> ResolvedStream | None:
    """Return a non-expired in-memory cache entry (any known key alias)."""
    from .ids import canonical_track_id, parse_entity_id

    source, raw = parse_entity_id(track_id)
    keys = [track_id, canonical_track_id(track_id)]
    if source == "deezer":
        keys.extend([raw, f"deezer:{raw}"])
    for key in dict.fromkeys(keys):
        cached = _memory_cache.get(key)
        if cached and not cached.expired:
            return cached
    return None


def remember(resolved: ResolvedStream) -> None:
    _memory_cache[resolved.track_id] = resolved
    # Mirror legacy (pre-removal Deezer) ids under both spellings so old
    # library rows and their canonical form hit the same entry.
    from .ids import parse_entity_id

    source, raw = parse_entity_id(resolved.track_id)
    if source == "deezer" and raw:
        _memory_cache[raw] = resolved
        _memory_cache[f"deezer:{raw}"] = resolved


def invalidate(track_id: str) -> None:
    from .ids import canonical_track_id, parse_entity_id

    source, raw = parse_entity_id(track_id)
    keys = [track_id, canonical_track_id(track_id)]
    if source == "deezer":
        keys.extend([raw, f"deezer:{raw}"])
    for key in dict.fromkeys(keys):
        _memory_cache.pop(key, None)


async def resolve_fresh(track: Track) -> ResolvedStream | None:
    """Force a re-resolution, bypassing all caches (used on 403/expiry)."""
    invalidate(track.id)
    return await resolve(track)
