"""Serve one audio response from two URLs for the same file.

The bridge URL (see `youtube_fast`) serves the first `BRIDGE_LIMIT` bytes of a
video's itag-140 file within ~0.13s of knowing the video id. The full URL
serves all of it but takes ~1.1s more to extract. Both address the *same*
file — identical `clen`, identical bytes — so a single HTTP response can be
cut from the first and continued from the second at the exact byte where the
first stopped. The listener hears the song start while the full URL is still
being extracted, and never hears a seam, because there is none.

Safety rules, each of which aborts the response rather than risk wrong bytes:
- the full URL must belong to the same video, and
- its `clen` must equal the bridge's.
An aborted response is short of its declared length, which the media element
treats as a network error and retries — at which point the full URL is cached
and the ordinary proxy path serves it.
"""
from __future__ import annotations

import logging
import re
from collections.abc import AsyncIterator, Awaitable, Callable

import httpx

_log = logging.getLogger(__name__)

_RANGE_RE = re.compile(r"^\s*bytes\s*=\s*(\d+)\s*-\s*(\d*)\s*$", re.IGNORECASE)


class StitchMismatch(RuntimeError):
    """The full URL does not address the same file as the bridge."""


def parse_range(header: str | None, total: int) -> tuple[int, int] | None:
    """(first, last) inclusive for a single `bytes=a-b` / `bytes=a-` range.

    None for anything the stitcher does not serve — a suffix range, several
    ranges, or a start past the end — so the caller takes the ordinary path.
    """
    if total <= 0:
        return None
    if header is None:
        return 0, total - 1
    match = _RANGE_RE.match(header)
    if not match:
        return None
    first = int(match.group(1))
    last = int(match.group(2)) if match.group(2) else total - 1
    if first >= total or last < first:
        return None
    return first, min(last, total - 1)


def response_headers(
    first: int, last: int, total: int, *, ranged: bool, content_type: str
) -> tuple[int, dict[str, str]]:
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": content_type,
        "Cache-Control": "no-store",
        "Content-Length": str(last - first + 1),
    }
    if ranged:
        headers["Content-Range"] = f"bytes {first}-{last}/{total}"
        return 206, headers
    return 200, headers


ChunkSource = Callable[[int, int], AsyncIterator[bytes]]


async def stitched(
    *,
    first: int,
    last: int,
    bridge_end: int,
    bridge: ChunkSource,
    full: ChunkSource,
) -> AsyncIterator[bytes]:
    """Yield bytes `first..last`, from `bridge` up to `bridge_end`, then `full`.

    `bridge(a, b)` may stop early (refused, dropped); the remainder then comes
    from `full`, starting at the first byte not yet sent. `bridge_end` is the
    last byte the bridge is trusted for, inclusive.
    """
    pos = first
    if pos <= bridge_end:
        async for chunk in bridge(pos, min(last, bridge_end)):
            if not chunk:
                continue
            yield chunk
            pos += len(chunk)
    if pos <= last:
        async for chunk in full(pos, last):
            if not chunk:
                continue
            yield chunk
            pos += len(chunk)


def recovering_source(
    make_source: Callable[[Callable[[], Awaitable[str]]], ChunkSource],
    url_for: Callable[[], Awaitable[str]],
    refresh_url: Callable[[], Awaitable[str]],
    *,
    retries: int = 2,
    label: str,
) -> ChunkSource:
    """A ChunkSource that survives a dead signed URL.

    googlevideo intermittently hands out URLs that 403 past the first MiB —
    the 2026-08 breakage class, which the ordinary proxy path already survives
    by re-extracting. The stitched path needs the same recovery, because its
    full URL is first read exactly at that boundary. On a 403/410 the URL is
    refreshed (same video, so the bytes are the same file) and reading
    resumes at the first byte not yet sent.
    """

    async def source(a: int, b: int) -> AsyncIterator[bytes]:
        url = await url_for()
        pos = a
        attempt = 0
        while True:
            current = url

            async def fixed() -> str:
                return current

            try:
                async for chunk in make_source(fixed)(pos, b):
                    yield chunk
                    pos += len(chunk)
                return
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code if exc.response is not None else 0
                if status not in (403, 410) or attempt >= retries:
                    raise
                attempt += 1
                _log.warning(
                    "%s HTTP %s at byte %d — refreshing URL (attempt %d/%d)",
                    label,
                    status,
                    pos,
                    attempt,
                    retries,
                )
                url = await refresh_url()

    return source


def upstream_source(
    client: httpx.AsyncClient,
    url_for: Callable[[], Awaitable[str]],
    *,
    user_agent: str,
    tolerant: bool,
    label: str,
) -> ChunkSource:
    """A ChunkSource reading byte ranges of an upstream URL.

    `tolerant=True` (the bridge) turns any refusal or drop into an early,
    clean stop so `stitched` can continue elsewhere. `tolerant=False` (the
    full URL, the last resort) raises instead.
    """

    async def source(a: int, b: int) -> AsyncIterator[bytes]:
        url = await url_for()
        request = client.build_request(
            "GET", url, headers={"User-Agent": user_agent, "Range": f"bytes={a}-{b}"}
        )
        try:
            upstream = await client.send(request, stream=True)
        except httpx.HTTPError as exc:
            if tolerant:
                _log.info("%s open failed at %d (%r); handing off", label, a, exc)
                return
            raise
        try:
            if upstream.status_code != 206:
                if tolerant:
                    _log.info("%s refused at %d (HTTP %s); handing off", label, a, upstream.status_code)
                    return
                raise httpx.HTTPStatusError(
                    f"{label} HTTP {upstream.status_code}",
                    request=request,
                    response=upstream,
                )
            try:
                async for chunk in upstream.aiter_bytes(64 * 1024):
                    yield chunk
            except httpx.HTTPError as exc:
                if tolerant:
                    _log.info("%s dropped mid-read (%r); handing off", label, exc)
                    return
                raise
        finally:
            await upstream.aclose()

    return source
