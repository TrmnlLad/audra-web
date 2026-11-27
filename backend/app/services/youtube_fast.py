"""Direct YouTube fast paths: search and a first-megabyte "bridge" URL.

Two requests yt-dlp makes slowly are made here directly, over one warm
keep-alive client:

- **Search.** YouTube's own `youtubei/v1/search` endpoint answers in
  ~0.4s over a warm connection, against ~1.2s for a yt-dlp flat search (which
  pays a fresh process, fresh TLS and a webpage fetch every time). It returns
  the same fields the ranker uses: id, title, channel, duration.

- **Bridge.** The iOS player client returns a direct itag-140 URL in ~0.13s.
  That URL is byte-identical to the one yt-dlp extracts for the same video
  (same `clen`, same bytes — verified on every video tried) but googlevideo
  stops serving it at 1 MiB: its `n` parameter is not deciphered, so any read
  that starts past 1 MiB is answered 403. The first MiB is ~60s of 129 kbps
  AAC, so it is a bridge: playback starts from it while yt-dlp extracts the
  full URL in the background, and `/stream` stitches the two together. It is
  never used for anything past `BRIDGE_LIMIT`.

Both are best-effort. Every failure returns None and the caller falls back to
yt-dlp, which remains the source of truth. A circuit breaker stops trying a
path that keeps failing (YouTube changes client requirements without notice),
and anti-bot responses feed the same backoff yt-dlp uses. Set
`AUDRA_YT_FASTPATH=0` to disable both paths entirely.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx

from . import http_client, ytdlp

_log = logging.getLogger(__name__)

ENABLED = os.environ.get("AUDRA_YT_FASTPATH", "1") != "0"

#: Last byte offset (exclusive) the bridge URL is trusted to serve. Reads
#: starting at 1 MiB were refused on 3 of 4 videos probed; the first MiB was
#: served contiguously on all of them.
BRIDGE_LIMIT = 1_048_576

_WEB_CLIENT = {"clientName": "WEB", "clientVersion": "2.20250901.00.00", "hl": "en", "gl": "US"}
_IOS_CLIENT = {
    "clientName": "IOS",
    "clientVersion": "20.10.4",
    "deviceMake": "Apple",
    "deviceModel": "iPhone16,2",
    "osName": "iPhone",
    "osVersion": "18.3.2.22D82",
    "hl": "en",
    "gl": "US",
}
_IOS_UA = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
_WEB_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
# Search filter "type = video", the same one yt-dlp sends.
_VIDEO_FILTER = "EgIQAQ%3D%3D"
_BRIDGE_ITAG = 140

# Two lanes, each its own connection pool, so repeat calls reuse the TLS
# connection to youtube.com (a large share of a cold request over a tethered
# uplink) — and so speculative work can never take the connection a tap needs.
#
# There used to be one pool of 16. Rapid-fire track switching filled it with
# the resolves of songs the listener had already skipped plus their prefetch
# guesses; the next request waited out the pool timeout, the breaker read three
# `PoolTimeout`s as "YouTube is broken", and every cold track fell back to the
# 10–25 s yt-dlp path for the next ten minutes.
#
# "fg" is anything a listener is waiting on (and requests made outside a
# resolve job, which are always someone's tap). "bg" is prefetch and upkeep:
# a smaller pool that gives up waiting quickly, because a guess that cannot
# get a connection now is simply not worth making.
_LANES: dict[str, dict[str, float]] = {
    "fg": {"max": 12, "keepalive": 6, "pool_wait": 6.0},
    "bg": {"max": 6, "keepalive": 3, "pool_wait": 1.5},
}
_clients: dict[str, httpx.AsyncClient] = {}


def _lane() -> str:
    ref = ytdlp.current_priority.get()
    return "fg" if ref is None or ref.value == ytdlp.Priority.FOREGROUND else "bg"


def _get_client(lane: str | None = None) -> httpx.AsyncClient:
    lane = lane or _lane()
    client = _clients.get(lane)
    if client is None or client.is_closed:
        cfg = _LANES[lane]
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(6.0, connect=4.0, pool=cfg["pool_wait"]),
            # Same family as yt-dlp and the stream proxy: the bridge URL is
            # signed for the address that fetched it.
            transport=http_client.transport(
                httpx.Limits(
                    max_connections=int(cfg["max"]),
                    max_keepalive_connections=int(cfg["keepalive"]),
                )
            ),
            follow_redirects=True,
        )
        _clients[lane] = client
    return client


async def aclose() -> None:
    for client in list(_clients.values()):
        await client.aclose()
    _clients.clear()


# --------------------------------------------------------------------------- #
# Circuit breaker
# --------------------------------------------------------------------------- #
class _Breaker:
    """Stop calling a path after repeated failures, for a while.

    YouTube changes what an unauthenticated client may do without warning.
    When that happens every call fails the same way, and paying a doomed
    request before every yt-dlp fallback would make playback *slower* than
    not having a fast path. Three consecutive failures open the breaker; one
    success closes it.

    Two kinds of failure, two cooldowns. A *structural* failure — an HTTP
    error status, a body that no longer parses, a login wall — says the path
    itself broke, and earns ten minutes. A *transient* one — a timeout, a reset
    connection — says the network is having a moment (a congested home uplink
    while the phone pulls five songs at once), and earns twenty seconds.
    Treating the second like the first is what turned a burst of skipping into
    ten minutes of 20-second track starts.
    """

    THRESHOLD = 3
    COOLDOWN_SEC = 600.0
    TRANSIENT_COOLDOWN_SEC = 20.0

    def __init__(self, name: str) -> None:
        self.name = name
        self.failures = 0
        self.transient_failures = 0
        self.open_until = 0.0

    def allow(self) -> bool:
        return ENABLED and time.monotonic() >= self.open_until

    def success(self) -> None:
        if self.failures >= self.THRESHOLD or self.transient_failures >= self.THRESHOLD:
            _log.info("youtube fast path %s recovered", self.name)
        self.failures = 0
        self.transient_failures = 0
        self.open_until = 0.0

    def failure(self, reason: str, *, transient: bool = False) -> None:
        if transient:
            self.transient_failures += 1
            count, cooldown = self.transient_failures, self.TRANSIENT_COOLDOWN_SEC
        else:
            self.failures += 1
            count, cooldown = self.failures, self.COOLDOWN_SEC
        # `>=`, not `==`: after a cooldown lapses the count is still at the
        # threshold, and the next failure must re-open the breaker rather than
        # let every later call pay for a doomed request.
        if count >= self.THRESHOLD and time.monotonic() >= self.open_until:
            self.open_until = time.monotonic() + cooldown
            _log.warning(
                "youtube fast path %s disabled for %ds after %d %sfailures (last: %s)",
                self.name,
                int(cooldown),
                count,
                "transient " if transient else "",
                reason,
            )


search_breaker = _Breaker("search")
bridge_breaker = _Breaker("bridge")


# --------------------------------------------------------------------------- #
# Search
# --------------------------------------------------------------------------- #
_LENGTH_RE = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$")


def parse_length(text: str | None) -> int:
    """'1:02:03' / '5:08' → seconds; anything else → 0."""
    match = _LENGTH_RE.match((text or "").strip())
    if not match:
        return 0
    hours, minutes, seconds = match.groups()
    return int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds)


def _runs_text(node: Any) -> str:
    if not isinstance(node, dict):
        return ""
    if node.get("simpleText"):
        return str(node["simpleText"])
    return "".join(str(r.get("text") or "") for r in node.get("runs") or [] if isinstance(r, dict))


def parse_search(body: dict[str, Any], limit: int) -> list[ytdlp.Candidate]:
    """Pull `videoRenderer`s out of a search response, in rank order.

    Walks the tree rather than following one fixed path: the renderer nesting
    moves between YouTube releases, the renderer itself far less often.
    """
    out: list[ytdlp.Candidate] = []
    seen: set[str] = set()
    stack: list[Any] = [body]
    ordered: list[dict[str, Any]] = []

    # Depth-first but order-preserving: expand children in reverse so the
    # first child is popped first.
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            renderer = node.get("videoRenderer")
            if isinstance(renderer, dict):
                ordered.append(renderer)
                continue
            stack.extend(reversed(list(node.values())))
        elif isinstance(node, list):
            stack.extend(reversed(node))

    for renderer in ordered:
        vid = renderer.get("videoId")
        if not vid or vid in seen:
            continue
        seen.add(vid)
        uploader = _runs_text(renderer.get("ownerText")) or _runs_text(
            renderer.get("longBylineText")
        )
        out.append(
            ytdlp.Candidate(
                video_id=str(vid),
                title=_runs_text(renderer.get("title")),
                uploader=uploader,
                duration=parse_length(_runs_text(renderer.get("lengthText"))),
            )
        )
        if len(out) >= limit:
            break
    return out


async def search(query: str, limit: int = 6) -> list[ytdlp.Candidate] | None:
    """Ranked YouTube video results, or None when the fast path is unusable.

    None (not an empty list) is the signal to fall back to yt-dlp: an empty
    result from a layout change must not be mistaken for "no such song".
    """
    if not search_breaker.allow() or ytdlp.bot_blocked():
        return None
    await ytdlp.throttle(fast=True)
    try:
        resp = await _get_client().post(
            "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
            json={"context": {"client": _WEB_CLIENT}, "query": query, "params": _VIDEO_FILTER},
            headers={"User-Agent": _WEB_UA, "Origin": "https://www.youtube.com"},
        )
    except httpx.PoolTimeout:
        # Our own pool is full — a statement about this server's load, not
        # about YouTube. Fall back for this one call; the path is fine.
        return None
    except httpx.HTTPError as exc:
        search_breaker.failure(type(exc).__name__, transient=True)
        return None
    if resp.status_code == 429:
        ytdlp.note_bot_block()
        search_breaker.failure("429")
        return None
    if resp.status_code != 200:
        search_breaker.failure(f"http {resp.status_code}")
        return None
    try:
        body = resp.json()
        results = parse_search(body, limit)
    except ValueError:
        search_breaker.failure("bad json")
        return None
    if not results:
        if is_genuinely_empty(body):
            # Obscure songs really do have queries with no videos. That is an
            # answer, not a fault: return it and keep the breaker closed.
            search_breaker.success()
            return []
        # No renderers *and* no sign of an ordinary empty page: the response
        # shape changed. Let yt-dlp answer, and count it against the path.
        search_breaker.failure("no renderers")
        return None
    search_breaker.success()
    return results


def is_genuinely_empty(body: dict[str, Any]) -> bool:
    """An ordinary "no results" page, as opposed to an unrecognised shape.

    YouTube answers an empty search with `estimatedResults: "0"` and a
    "no results" promo inside the normal page structure. A layout change has
    neither, and must not be mistaken for an empty catalog.
    """
    if str(body.get("estimatedResults", "")).strip() == "0":
        return True
    return '"backgroundPromoRenderer"' in _compact(body)


def _compact(body: dict[str, Any]) -> str:
    import json

    try:
        return json.dumps(body, separators=(",", ":"))
    except (TypeError, ValueError):
        return ""


# --------------------------------------------------------------------------- #
# Bridge URL
# --------------------------------------------------------------------------- #
@dataclass(slots=True)
class Bridge:
    video_id: str
    url: str
    clen: int
    bitrate: int
    codec: str | None
    duration: int
    fetched_at: float

    @property
    def fresh(self) -> bool:
        # Signed URLs last hours; a few minutes is all a bridge is ever for.
        return time.monotonic() - self.fetched_at < 600


def url_param(url: str, key: str) -> str | None:
    try:
        return (parse_qs(urlparse(url).query).get(key) or [None])[0]
    except ValueError:
        return None


def parse_player(body: dict[str, Any], video_id: str) -> Bridge | None:
    status = (body.get("playabilityStatus") or {}).get("status")
    if status != "OK":
        return None
    formats = (body.get("streamingData") or {}).get("adaptiveFormats") or []
    for fmt in formats:
        if fmt.get("itag") != _BRIDGE_ITAG or not fmt.get("url"):
            continue
        clen = int(fmt.get("contentLength") or url_param(fmt["url"], "clen") or 0)
        if clen <= 0:
            return None
        mime = str(fmt.get("mimeType") or "")
        codec_match = re.search(r'codecs="([^"]+)"', mime)
        return Bridge(
            video_id=video_id,
            url=str(fmt["url"]),
            clen=clen,
            bitrate=int(fmt.get("averageBitrate") or fmt.get("bitrate") or 0) // 1000,
            codec=codec_match.group(1) if codec_match else "mp4a.40.2",
            duration=int(fmt.get("approxDurationMs") or 0) // 1000,
            fetched_at=time.monotonic(),
        )
    return None


_bridges: dict[str, Bridge] = {}
_bridge_inflight: dict[str, asyncio.Task[Bridge | None]] = {}
_BRIDGE_CACHE_MAX = 256


async def _fetch_bridge(video_id: str) -> Bridge | None:
    await ytdlp.throttle(fast=True)
    try:
        resp = await _get_client().post(
            "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
            json={
                "context": {"client": _IOS_CLIENT},
                "videoId": video_id,
                "contentCheckOk": True,
                "racyCheckOk": True,
            },
            headers={"User-Agent": _IOS_UA},
        )
    except httpx.PoolTimeout:
        return None  # local saturation, not a verdict on the path (see search)
    except httpx.HTTPError as exc:
        bridge_breaker.failure(type(exc).__name__, transient=True)
        return None
    if resp.status_code != 200:
        if resp.status_code == 429:
            ytdlp.note_bot_block()
        bridge_breaker.failure(f"http {resp.status_code}")
        return None
    try:
        body = resp.json()
    except ValueError:
        bridge_breaker.failure("bad json")
        return None
    bridge = parse_player(body, video_id)
    if bridge is None:
        status = (body.get("playabilityStatus") or {}).get("status")
        reason = str((body.get("playabilityStatus") or {}).get("reason") or "")
        if ytdlp.is_bot_block_text(reason):
            ytdlp.note_bot_block()
        # A single unplayable video (age gate, region) is not the client
        # breaking, so only systemic statuses count against the breaker. An
        # age gate arrives as LOGIN_REQUIRED too, so it is told apart by its
        # reason; counting it let a run of explicit videos open the breaker
        # and switch instant starts off for everyone.
        if status in (None, "LOGIN_REQUIRED", "ERROR") and not ytdlp.is_age_gate_text(reason):
            bridge_breaker.failure(f"status {status}")
        return None
    bridge_breaker.success()
    return bridge


async def bridge(video_id: str) -> Bridge | None:
    """A first-MiB URL for this video, or None. Cached and deduplicated."""
    if not bridge_breaker.allow() or ytdlp.bot_blocked():
        return None
    cached = _bridges.get(video_id)
    if cached is not None and cached.fresh:
        return cached
    task = _bridge_inflight.get(video_id)
    if task is None:
        task = asyncio.create_task(_fetch_bridge(video_id))
        _bridge_inflight[video_id] = task
        task.add_done_callback(lambda _t: _bridge_inflight.pop(video_id, None))
    try:
        result = await asyncio.shield(task)
    except Exception as exc:  # noqa: BLE001 — a bridge is always optional
        _log.warning("bridge fetch for %s failed: %r", video_id, exc)
        return None
    if result is not None:
        if len(_bridges) >= _BRIDGE_CACHE_MAX:
            _bridges.pop(next(iter(_bridges)), None)
        _bridges[video_id] = result
    return result
