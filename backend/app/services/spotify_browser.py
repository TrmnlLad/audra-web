"""Transcode librespot OGG decrypts to standard M4A for browser playback.

Spotify's OGG variant plays in afplay/Safari but not in ffmpeg. macOS
``afconvert`` produces standard AAC/fMP4 that works on iOS and desktop.
"""

from __future__ import annotations

import asyncio
import logging
import math
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

from .spotify_stream import decrypt_chunk

_log = logging.getLogger(__name__)

_CHUNK_128K = 128 * 1024
_CACHE_DIR = Path(tempfile.gettempdir()) / "audra-spotify-m4a"
_CACHE_DIR.mkdir(parents=True, exist_ok=True)

# afconvert is CPU-heavy and can run minutes — never use Starlette's shared pool.
_TRANSCODE_POOL = ThreadPoolExecutor(
    max_workers=2, thread_name_prefix="audra-transcode"
)
_TRANSCODE_SEM = asyncio.Semaphore(2)

_inflight: dict[str, asyncio.Future[Path]] = {}
_inflight_guard = asyncio.Lock()

_PROXY_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _safe_name(cache_key: str) -> str:
    return cache_key.replace(":", "_").replace("/", "_")


def _m4a_path(cache_key: str) -> Path:
    return _CACHE_DIR / f"{_safe_name(cache_key)}.m4a"


# A cellular/hotspot uplink resets idle TCP connections aggressively, so any
# single CDN chunk read can die with a peer reset (httpx surfaces these as
# ReadError / ConnectError / RemoteProtocolError) even though the CDN and the
# track are perfectly fine. An OGG track is fetched as ~20-32 *sequential*
# chunks, so with no retry the probability that the whole download survives is
# (per-chunk success)^N — a few-percent reset rate per chunk becomes a majority
# of tracks failing outright. That is exactly why streaming looked dead on the
# T-Mobile hotspot while working on a wired network. Retrying the individual
# chunk (httpx opens a fresh connection when the pooled one is dead) contains a
# transient reset to that one chunk instead of failing the entire track.
# The retry budget must span a whole cellular gap, not just a lone reset. On the
# hotspot the uplink can drop for several seconds at a time (handoff / power
# save), during which DNS and connects both fail; ~5s of backoff was too short
# to ride that out. Backoff is capped so late retries stay responsive, and a
# wall-clock budget caps the pathological case where every attempt read-times-out
# so a dead link fails in tens of seconds rather than minutes.
_CDN_RETRY_ATTEMPTS = 7
_CDN_RETRY_BASE_DELAY = 0.4
_CDN_RETRY_MAX_DELAY = 2.5
_CDN_RETRY_BUDGET_SEC = 45.0
# Transient upstream statuses worth another try. 4xx like 403/410/416 mean the
# CDN URL is expired or the range is bad — retrying only wastes time, so those
# surface immediately and let the caller re-resolve.
_CDN_RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})
# Read/write timeouts are deliberately tight: a stalled read should fail fast and
# retry on a fresh connection, not hang. 12s still covers a 128 KB chunk on any
# usable link (>11 KB/s); slower than that and the connection is effectively dead.
_CDN_TIMEOUT = httpx.Timeout(connect=15.0, read=12.0, write=12.0, pool=15.0)

# Download chunks concurrently. A single CDN connection over cellular is throttled
# to ~15-40 KB/s, so an 11 MB track fetched one chunk at a time took ~7 minutes —
# the "stuck loading". Cellular links throttle per-connection but have real
# aggregate bandwidth, so fanning the 128 KB range requests out across many
# connections uses that headroom and cuts the download by an order of magnitude.
_DOWNLOAD_CONCURRENCY = 12


async def _cdn_get(
    client: httpx.AsyncClient, cdn_url: str, range_header: str
) -> httpx.Response:
    """GET a CDN byte range, retrying transient network faults with backoff."""
    loop = asyncio.get_running_loop()
    start = loop.time()
    last_err: Exception | None = None
    for attempt in range(_CDN_RETRY_ATTEMPTS):
        try:
            resp = await client.get(
                cdn_url,
                headers={"User-Agent": _PROXY_UA, "Range": range_header},
            )
        except httpx.HTTPError as exc:
            last_err = exc
        else:
            if resp.status_code == 206:
                return resp
            if resp.status_code not in _CDN_RETRYABLE_STATUS:
                raise RuntimeError(f"CDN range request failed: HTTP {resp.status_code}")
            last_err = RuntimeError(f"CDN range HTTP {resp.status_code}")
        if (
            attempt == _CDN_RETRY_ATTEMPTS - 1
            or (loop.time() - start) >= _CDN_RETRY_BUDGET_SEC
        ):
            break
        await asyncio.sleep(
            min(_CDN_RETRY_BASE_DELAY * (2**attempt), _CDN_RETRY_MAX_DELAY)
        )
    raise RuntimeError(
        f"CDN range {range_header} failed after {attempt + 1} attempts: {last_err!r}"
    ) from last_err


async def _fetch_cdn_range(
    client: httpx.AsyncClient, cdn_url: str, start: int, end: int
) -> bytes:
    t0 = asyncio.get_running_loop().time()
    resp = await _cdn_get(client, cdn_url, f"bytes={start}-{end}")
    # Feed the shared link measurement (drives /playback/mode + HLS tiering),
    # so the mode decision stays current while the app runs in file mode.
    # Imported lazily: spotify_hls imports are heavier than this module's.
    from .spotify_hls import _note_throughput

    _note_throughput(len(resp.content), asyncio.get_running_loop().time() - t0)
    return resp.content


async def _download_decrypt_ogg(audio_key: bytes, cdn_url: str, ogg_path: Path) -> None:
    limits = httpx.Limits(
        max_connections=_DOWNLOAD_CONCURRENCY + 4,
        max_keepalive_connections=_DOWNLOAD_CONCURRENCY,
    )
    async with httpx.AsyncClient(timeout=_CDN_TIMEOUT, limits=limits) as client:
        probe = await _cdn_get(client, cdn_url, "bytes=0-0")
        content_range = probe.headers.get("content-range", "")
        if "/" not in content_range:
            raise RuntimeError("CDN missing Content-Range total size")
        total_size = int(content_range.rsplit("/", 1)[-1])
        num_chunks = int(math.ceil(total_size / _CHUNK_128K))

        # AES-CTR decrypt is per-128 KB-block and position-independent, so chunks
        # can be fetched in any order and reassembled by index. Fan out across a
        # bounded pool of connections; each chunk retries independently, so one
        # slow range no longer stalls the whole track. Decrypted bytes are the
        # same length as the ciphertext, so index * 128 KB is the exact offset.
        sem = asyncio.Semaphore(_DOWNLOAD_CONCURRENCY)
        decrypted: list[bytes | None] = [None] * num_chunks

        async def _fetch_and_decrypt(idx: int) -> None:
            start = idx * _CHUNK_128K
            end = min((idx + 1) * _CHUNK_128K - 1, total_size - 1)
            async with sem:
                encrypted = await _fetch_cdn_range(client, cdn_url, start, end)
            decrypted[idx] = await decrypt_chunk(audio_key, idx, encrypted)

        await asyncio.gather(*(_fetch_and_decrypt(i) for i in range(num_chunks)))

        with ogg_path.open("wb") as out:
            for chunk in decrypted:
                if chunk is None:  # unreachable: gather raises if any fetch fails
                    raise RuntimeError("Missing decrypted chunk")
                out.write(chunk)


def _afconvert_to_m4a(ogg_path: Path, m4a_path: Path) -> None:
    if ogg_path.stat().st_size < 1024:
        raise RuntimeError("Decrypted OGG is empty")
    subprocess.run(
        [
            "afconvert",
            "-f",
            "m4af",
            "-d",
            "aac",
            "-b",
            "160000",
            str(ogg_path),
            str(m4a_path),
        ],
        check=True,
        timeout=180,
    )


async def _build_m4a(cache_key: str, audio_key: bytes, cdn_url: str) -> Path:
    m4a_path = _m4a_path(cache_key)
    if m4a_path.exists() and m4a_path.stat().st_size > 0:
        return m4a_path

    ogg_path = m4a_path.with_suffix(".ogg")
    ogg_path.unlink(missing_ok=True)
    m4a_path.unlink(missing_ok=True)
    async with _TRANSCODE_SEM:
        try:
            # Empty audio_key means unencrypted stream (web-player HTTP API
            # fallback for free accounts — download directly without AES).
            if audio_key:
                await _download_decrypt_ogg(audio_key, cdn_url, ogg_path)
            else:
                await _download_plain_ogg(cdn_url, ogg_path)

            loop = asyncio.get_running_loop()
            await loop.run_in_executor(
                _TRANSCODE_POOL, _afconvert_to_m4a, ogg_path, m4a_path
            )
            if not m4a_path.exists() or m4a_path.stat().st_size == 0:
                raise RuntimeError("afconvert produced empty M4A")
            _log.info("Prepared Spotify M4A for %s", cache_key)
            return m4a_path
        except Exception:
            m4a_path.unlink(missing_ok=True)
            raise
        finally:
            ogg_path.unlink(missing_ok=True)


async def _download_plain_ogg(cdn_url: str, ogg_path: Path) -> None:
    """Download an unencrypted OGG stream (web-player free-tier fallback)."""
    limits = httpx.Limits(
        max_connections=_DOWNLOAD_CONCURRENCY + 4,
        max_keepalive_connections=_DOWNLOAD_CONCURRENCY,
    )
    async with httpx.AsyncClient(timeout=_CDN_TIMEOUT, limits=limits) as client:
        async with client.stream("GET", cdn_url) as resp:
            resp.raise_for_status()
            with ogg_path.open("wb") as out:
                async for chunk in resp.aiter_bytes(64 * 1024):
                    out.write(chunk)


async def ensure_browser_m4a(cache_key: str, audio_key: bytes, cdn_url: str) -> Path:
    m4a_path = _m4a_path(cache_key)
    if m4a_path.exists() and m4a_path.stat().st_size > 0:
        return m4a_path

    async with _inflight_guard:
        existing = _inflight.get(cache_key)
        if existing is not None:
            return await existing
        fut: asyncio.Future[Path] = asyncio.get_running_loop().create_future()
        _inflight[cache_key] = fut

    try:
        path = await _build_m4a(cache_key, audio_key, cdn_url)
        fut.set_result(path)
        return path
    except Exception as exc:
        fut.set_exception(exc)
        raise
    finally:
        async with _inflight_guard:
            _inflight.pop(cache_key, None)


def invalidate_browser_m4a(cache_key: str) -> None:
    path = _m4a_path(cache_key)
    path.unlink(missing_ok=True)
    path.with_suffix(".ogg").unlink(missing_ok=True)
