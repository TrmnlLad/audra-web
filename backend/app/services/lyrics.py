"""Time-synced lyrics via a provider fan-out.

Design (per the "steal lrcmux's architecture, not its deployment" call):
fan out to every provider in parallel, then pick the best result by how closely
its reported duration matches the track — because a synced LRC is authored
against ONE recording, and a duration mismatch is the tell that the timestamps
belong to a different master. LRCLIB is the workhorse (free, no key, community
database that is itself duration-matched); the provider protocol leaves room to
slot YouTube Music (timed to the exact upload we stream) in later without
touching callers.

Lyrics are immutable, so results are cached forever in SQLite — none of the
signed-URL expiry games the stream cache has to play.
"""
from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass, field

import httpx

_log = logging.getLogger(__name__)

_LRCLIB_BASE = "https://lrclib.net/api"
# LRCLIB asks third-party clients to identify themselves.
_USER_AGENT = "Audra/1.0 (https://audra.kurtschrute.xyz)"
_TIMEOUT = httpx.Timeout(8.0, connect=5.0)

# A synced result is only trustworthy when its duration is close to the track's.
# LRCLIB's own uploads are typically within a second or two of the master;
# beyond this the timestamps are for a different edit and would visibly drift.
_DURATION_TOLERANCE_SEC = 4


@dataclass(slots=True)
class LyricLine:
    time_ms: int
    text: str


@dataclass(slots=True)
class LyricsResult:
    source: str  # "lrclib" | "ytmusic" | ...
    synced: list[LyricLine] = field(default_factory=list)
    plain: str = ""
    provider_duration: int = 0  # seconds, as the provider reported it
    instrumental: bool = False

    @property
    def has_synced(self) -> bool:
        return len(self.synced) > 0


# LRC timestamp: [mm:ss.xx] or [mm:ss.xxx]; a line may carry several.
_LRC_TAG = re.compile(r"\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]")


def parse_lrc(text: str) -> list[LyricLine]:
    """Parse an LRC blob into time-ordered lines.

    Tolerant on purpose: metadata tags (`[ar:]`, `[length:]`) carry no valid
    timestamp and are skipped, blank lyric lines are preserved (they are real
    musical rests the UI should dwell on), and a line with multiple timestamps
    is expanded to one entry each.
    """
    out: list[LyricLine] = []
    for raw in text.splitlines():
        tags = list(_LRC_TAG.finditer(raw))
        if not tags:
            continue
        body = raw[tags[-1].end() :].strip()
        for tag in tags:
            minutes, seconds, frac = tag.groups()
            ms = (int(minutes) * 60 + int(seconds)) * 1000
            if frac:
                ms += int(frac.ljust(3, "0")[:3])
            out.append(LyricLine(time_ms=ms, text=body))
    out.sort(key=lambda ln: ln.time_ms)
    return out


def _duration_gap(result: LyricsResult, track_duration: int) -> int:
    if not track_duration or not result.provider_duration:
        return 0
    return abs(result.provider_duration - track_duration)


async def _lrclib(
    client: httpx.AsyncClient,
    *,
    title: str,
    artist: str,
    album: str | None,
    duration: int,
) -> LyricsResult | None:
    """LRCLIB: exact duration-matched GET first, then a search fallback."""
    # 1) Exact lookup — LRCLIB matches on artist+title+album+duration and
    #    returns the single best entry. This is the high-precision path.
    if duration > 0:
        params = {
            "artist_name": artist,
            "track_name": title,
            "duration": str(duration),
        }
        if album:
            params["album_name"] = album
        try:
            resp = await client.get(
                f"{_LRCLIB_BASE}/get", params=params, timeout=_TIMEOUT
            )
            if resp.status_code == 200:
                got = _lrclib_row_to_result(resp.json())
                if got is not None:
                    return got
        except httpx.HTTPError as exc:
            _log.debug("LRCLIB /get failed: %s", exc)

    # 2) Search fallback — returns candidates; keep the closest duration that
    #    actually carries synced lyrics.
    try:
        resp = await client.get(
            f"{_LRCLIB_BASE}/search",
            params={"track_name": title, "artist_name": artist},
            timeout=_TIMEOUT,
        )
        if resp.status_code != 200:
            return None
        rows = resp.json()
    except httpx.HTTPError as exc:
        _log.debug("LRCLIB /search failed: %s", exc)
        return None

    best: LyricsResult | None = None
    best_gap = _DURATION_TOLERANCE_SEC + 1
    for row in rows if isinstance(rows, list) else []:
        cand = _lrclib_row_to_result(row)
        if cand is None or not cand.has_synced:
            continue
        gap = _duration_gap(cand, duration) if duration else 0
        if gap <= best_gap:
            best, best_gap = cand, gap
    return best


def _lrclib_row_to_result(row: dict) -> LyricsResult | None:
    if not isinstance(row, dict):
        return None
    synced_raw = row.get("syncedLyrics") or ""
    plain = row.get("plainLyrics") or ""
    result = LyricsResult(
        source="lrclib",
        synced=parse_lrc(synced_raw) if synced_raw else [],
        plain=plain,
        provider_duration=int(row.get("duration") or 0),
        instrumental=bool(row.get("instrumental")),
    )
    if not result.synced and not result.plain and not result.instrumental:
        return None
    return result


async def fetch_lyrics(
    *,
    title: str,
    artist: str,
    album: str | None,
    duration: int,
) -> LyricsResult | None:
    """Fan out to every provider, then choose the best by duration match.

    Preference order: a synced result whose duration is within tolerance wins
    outright; failing that, any synced result, then plain text, then nothing.
    """
    if not title or not artist:
        return None

    async with httpx.AsyncClient(headers={"User-Agent": _USER_AGENT}) as client:
        providers = [
            _lrclib(
                client, title=title, artist=artist, album=album, duration=duration
            ),
            # Room for _ytmusic(...) etc. — same signature, gathered in parallel.
        ]
        settled = await asyncio.gather(*providers, return_exceptions=True)

    results: list[LyricsResult] = [
        r for r in settled if isinstance(r, LyricsResult)
    ]
    if not results:
        return None

    def rank(r: LyricsResult) -> tuple[int, int, int]:
        # Lower is better: (not-synced, out-of-tolerance, duration gap).
        gap = _duration_gap(r, duration)
        return (
            0 if r.has_synced else 1,
            0 if (not duration or gap <= _DURATION_TOLERANCE_SEC) else 1,
            gap,
        )

    results.sort(key=rank)
    return results[0]
