"""Progressive HLS packager: Spotify OGG → streamable ADTS AAC.

Why this exists
---------------
The old path downloaded the *entire* encrypted OGG, decrypted it, ran afconvert
over the whole file, then served the finished M4A. On a throttled cellular link
that is minutes of "loading" before a single note plays.

iOS Safari plays HLS natively, so instead we serve the track as a *growing*
HLS event playlist and let the browser start on segment 0 within a couple of
seconds while the rest streams in behind it.

The hard part is that afconvert is the only thing that decodes Spotify's OGG
(ffmpeg can't) and it cannot stream — it needs complete, seekable files. The
trick (validated empirically) is that a Vorbis stream's three header packets
live in the first OGG pages, and afconvert will happily decode
``[header pages] + [any contiguous slice of audio pages]`` as a standalone file.
So we segment the OGG by time (via Ogg granule positions), prepend the header
blob to each slice, and transcode each segment independently to ADTS AAC — a
frame-based, moov-less, iOS-native container that concatenates cleanly in HLS.
"""
from __future__ import annotations

import asyncio
import logging
import struct
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from .spotify_stream import decrypt_chunk, resolve_spotify_stream_format

_log = logging.getLogger(__name__)

# OGG format code per HLS quality label. `eco` exists for thin links (cellular
# hotspot): OGG_96 source downloads at ~12 KB/s — several times faster than
# realtime even on a ~40 KB/s link, so the playlist extends well ahead of the
# playhead and the player builds real buffer instead of riding the live edge.
_QUALITY_FORMAT = {"eco": 0, "160": 1, "320": 2}
# AAC output bitrate per quality. AAC is more efficient than Vorbis, so 128k AAC
# holds 160k-Vorbis quality (outputting *160k* AAC just paid more delivery
# bandwidth than the source cost — backwards on a constrained uplink). eco is
# HE-AAC (SBR) at 64k: ~8 KB/s delivered, iOS-native, solid for music.
_QUALITY_AAC_BITRATE = {"eco": 64000, "160": 128000, "320": 256000}
# afconvert data format per quality (aach = HE-AAC v1).
_QUALITY_AAC_FORMAT = {"eco": "aach", "160": "aac", "320": "aac"}
# Advertised bandwidth in the master playlist (bits/s), used by iOS ABR to pick.
_QUALITY_BANDWIDTH = {"eco": 80000, "160": 180000, "320": 400000}

_CHUNK = 131072  # 128 KB — the AES-CTR decrypt block size.
_FIRST_SEG_SEC = 3.0  # short first segment → playback starts sooner
# Longer steady-state segments mean fewer encode seams (each independent
# afconvert pass adds ~50 ms of AAC priming at its head).
_SEG_SEC = 10.0
_DL_TIMEOUT = httpx.Timeout(connect=15.0, read=30.0, write=30.0, pool=15.0)
_DL_RETRIES = 6

_PROXY_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)

_CACHE_DIR = Path(tempfile.gettempdir()) / "audra-hls"
_CACHE_DIR.mkdir(parents=True, exist_ok=True)

# afconvert is CPU-heavy; keep it off Starlette's shared pool.
_TRANSCODE_POOL = ThreadPoolExecutor(max_workers=3, thread_name_prefix="audra-hls-tx")

_MAX_JOBS = 8  # LRU cap on concurrent packaging jobs

# Bump when the bytes produced for a given segment index change (busts caches).
_SEG_CACHE_VERSION = "3"

# ── Link-adaptive quality ──────────────────────────────────────────────────
# The same deployment must work on a wifi Mac mini (320k easily) and on a
# throttled cellular hotspot (~50 KB/s total, where 320k stalls because the
# uplink carries both the CDN download and the delivery to the phone). The
# backend is the only party that actually knows the origin's bandwidth, so it
# measures its own CDN chunk throughput (EWMA) and `auto.m3u8` picks the
# variant. 320k Vorbis is ~40 KB/s; require real headroom above that so wifi
# gets full quality and a marginal link degrades to 160k instead of stalling.
_THROUGHPUT_320_MIN_BPS = 70_000.0
_THROUGHPUT_160_MIN_BPS = 40_000.0
_throughput_ewma_bps: float = 0.0  # 0 = unmeasured
_probe_done = False


def _note_throughput(nbytes: int, elapsed: float) -> None:
    global _throughput_ewma_bps
    if elapsed <= 0.0:
        return
    sample = nbytes / elapsed
    _throughput_ewma_bps = (
        sample
        if _throughput_ewma_bps == 0.0
        else 0.3 * sample + 0.7 * _throughput_ewma_bps
    )


async def _seed_throughput_probe() -> None:
    """One-time ~128 KB probe so the first pick after a restart isn't blind.

    Without it the first quality choice has no measurement: a wifi deployment
    would needlessly start at the bottom tier, or a hotspot at a stalling one.
    Failure is fine — the EWMA stays 0 and the ladder bottoms out at eco.
    """
    global _probe_done
    _probe_done = True
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(6.0)) as client:
            t0 = time.monotonic()
            resp = await client.get(
                "https://speed.cloudflare.com/__down?bytes=131072"
            )
            _note_throughput(len(resp.content), time.monotonic() - t0)
            _log.info("Throughput probe: %.0f KB/s", _throughput_ewma_bps / 1024)
    except Exception as exc:  # noqa: BLE001 — probe is best-effort
        _log.info("Throughput probe failed (%r); starting at eco", exc)


def choose_quality() -> str:
    """Pick the HLS variant the origin's measured link can sustain.

    Each tier must leave the link at least half idle: the same uplink carries
    the CDN download AND the delivery to the phone, and the idle margin is what
    becomes buffer-ahead — which is what absorbs cellular dips instead of
    stuttering.
    """
    if _throughput_ewma_bps >= _THROUGHPUT_320_MIN_BPS:
        return "320"
    if _throughput_ewma_bps >= _THROUGHPUT_160_MIN_BPS:
        return "160"
    # Unmeasured or thin link: stability beats fidelity.
    return "eco"


# ── Delivery mode: whole-file vs progressive HLS ───────────────────────────
# HLS exists for links too slow to download a track faster than it plays. On a
# real broadband link it is pure downside: the player rides the live edge of a
# growing EVENT playlist, and any hiccup in the segment pipeline is an audible
# stutter (observed: seven playlist re-polls between segments on a 15 MB/s
# link). Above this threshold the whole track downloads + transcodes in a few
# seconds, so the app serves ONE complete M4A — fully buffered, gapless,
# natively scrubbable, nothing left to starve. 500 KB/s ≈ 12× the 320k realtime
# rate; an 11 MB track is ready in well under half a minute worst-case, and the
# broadband/hotspot split in practice is MB/s vs tens of KB/s — nowhere near
# the line.
_FILE_MODE_MIN_BPS = 500_000.0


async def playback_mode() -> dict[str, object]:
    """Which delivery the origin's measured link supports: file or hls."""
    if not _probe_done and _throughput_ewma_bps == 0.0:
        await _seed_throughput_probe()
    mode = "file" if _throughput_ewma_bps >= _FILE_MODE_MIN_BPS else "hls"
    return {"mode": mode, "kbps": round(_throughput_ewma_bps / 1024)}


# Sticky per (profile, track): quality must not flip between EVENT-playlist
# re-polls mid-song, or the player would be pointed at a different variant's
# segment numbering.
_auto_quality: dict[tuple[int, str], str] = {}


async def auto_quality_for(profile_id: int, raw_id: str) -> str:
    key = (profile_id, raw_id)
    quality = _auto_quality.get(key)
    if quality is None:
        if not _probe_done and _throughput_ewma_bps == 0.0:
            await _seed_throughput_probe()
        quality = choose_quality()
        _auto_quality[key] = quality
        if len(_auto_quality) > 64:  # bounded; oldest-inserted eviction
            _auto_quality.pop(next(iter(_auto_quality)))
    return quality


@dataclass
class _Page:
    start: int  # byte offset of "OggS"
    end: int  # byte offset just past the page
    granule: int  # absolute PCM sample position at page end (-1 if none)
    continued: bool  # first packet continues the previous page's last packet


@dataclass
class _Segment:
    index: int
    start_byte: int  # into the OGG (audio pages only)
    end_byte: int
    nominal_dur: float  # seconds of audio from Ogg granule (segmentation target)
    duration: float = 0.0  # measured ADTS duration (used in the playlist)
    ready: bool = False  # transcoded and cached


def _syncsafe(n: int) -> bytes:
    return bytes([(n >> 21) & 0x7F, (n >> 14) & 0x7F, (n >> 7) & 0x7F, n & 0x7F])


def _id3_timestamp_tag(start_seconds: float) -> bytes:
    """ID3v2.4 tag carrying the HLS packed-audio timestamp.

    Apple's HLS spec requires every *packed audio* (raw ADTS/AAC) segment to
    begin with an ID3 PRIV frame whose owner is
    `com.apple.streaming.transportStreamTimestamp`, holding the segment's start
    time as a 33-bit 90 kHz MPEG-2 timestamp. Without it iOS fetches the
    segments but can never establish a timeline — playback just sticks on
    "loading", which is exactly the symptom. This prepends that tag.
    """
    ts = int(round(start_seconds * 90000)) & ((1 << 33) - 1)
    owner = b"com.apple.streaming.transportStreamTimestamp\x00"
    payload = owner + ts.to_bytes(8, "big")
    frame = b"PRIV" + _syncsafe(len(payload)) + b"\x00\x00" + payload
    return b"ID3" + b"\x04\x00" + b"\x00" + _syncsafe(len(frame)) + frame


# ADTS sampling_frequency_index → Hz (ISO 14496-3).
_ADTS_RATES = (
    96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000, 7350,
)


def _adts_duration(data: bytes, fallback_rate: int) -> float:
    """Exact media duration of an ADTS AAC buffer, from its frame count.

    Each frame is 1024 samples *at the rate in the ADTS header*; counting
    frames gives the true duration including encoder priming, so EXTINF matches
    the bytes and no timeline drift accumulates. The rate MUST come from the
    header, not the source: HE-AAC's ADTS carries the core rate (e.g. 22050
    for 44.1k output, SBR doubling both) — assuming the Vorbis rate would halve
    every eco duration.
    """
    frames = 0
    rate = 0
    i = 0
    n = len(data)
    while i + 7 <= n:
        if data[i] == 0xFF and (data[i + 1] & 0xF0) == 0xF0:
            if rate == 0:
                sr_idx = (data[i + 2] >> 2) & 0x0F
                if sr_idx < len(_ADTS_RATES):
                    rate = _ADTS_RATES[sr_idx]
            flen = ((data[i + 3] & 0x03) << 11) | (data[i + 4] << 3) | (
                data[i + 5] >> 5
            )
            if flen < 7:
                break
            frames += 1
            i += flen
        else:
            i += 1
    return frames * 1024 / (rate or fallback_rate)


def _parse_sample_rate(header_blob: bytes) -> int:
    """Read the sample rate out of the Vorbis identification header."""
    i = header_blob.find(b"\x01vorbis")
    if i >= 0 and i + 16 <= len(header_blob):
        return struct.unpack("<I", header_blob[i + 12 : i + 16])[0]
    return 44100


class _OggAccumulator:
    """Incrementally parses decrypted OGG bytes into pages."""

    def __init__(self) -> None:
        self.buf = bytearray()
        self.pages: list[_Page] = []
        self._pos = 0  # next byte to parse from
        self.header_end: int | None = None  # byte offset where audio pages begin
        self.first_audio_page: int | None = None  # index into self.pages
        self.sample_rate = 44100

    def feed(self, data: bytes) -> None:
        self.buf += data
        n = len(self.buf)
        i = self._pos
        while i + 27 <= n:
            if self.buf[i : i + 4] != b"OggS":
                i += 1
                continue
            nsegs = self.buf[i + 26]
            head_end = i + 27 + nsegs
            if head_end > n:
                break  # segment table not fully arrived
            body = sum(self.buf[i + 27 : head_end])
            page_end = head_end + body
            if page_end > n:
                break  # page body not fully arrived
            granule = struct.unpack("<q", self.buf[i + 6 : i + 14])[0]
            continued = bool(self.buf[i + 5] & 0x01)
            self.pages.append(_Page(i, page_end, granule, continued))
            if (
                self.first_audio_page is None
                and granule > 0
                and len(self.pages) >= 1
            ):
                self.first_audio_page = len(self.pages) - 1
                self.header_end = i
                self.sample_rate = _parse_sample_rate(bytes(self.buf[:i]))
            i = page_end
        self._pos = i

    @property
    def header_blob(self) -> bytes:
        return bytes(self.buf[: self.header_end]) if self.header_end else b""


class HlsJob:
    """Owns the progressive download + segmentation of one (track, quality)."""

    def __init__(self, profile_id: int, raw_id: str, quality: str) -> None:
        self.profile_id = profile_id
        self.raw_id = raw_id
        self.quality = quality
        self.ogg = _OggAccumulator()
        self.segments: list[_Segment] = []
        self.total_size: int | None = None
        self.duration_sec: float = 0.0
        self.complete = False
        self.failed: Exception | None = None
        self.audio_key: bytes | None = None
        self.last_used = time.monotonic()
        self._task: asyncio.Task[None] | None = None
        self._started = False
        self._progress = asyncio.Event()  # fires whenever new pages/segments land
        self._seg_files: dict[int, Path] = {}
        self._seg_locks: dict[int, asyncio.Lock] = {}
        # Segmentation cursor state.
        self._open_start_byte: int | None = None
        self._open_begin_granule = 0
        self._cursor_page = 0

    def touch(self) -> None:
        self.last_used = time.monotonic()

    async def ensure_started(self) -> None:
        if self._started:
            return
        self._started = True
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        try:
            stream = await resolve_spotify_stream_format(
                self.profile_id, self.raw_id, [_QUALITY_FORMAT[self.quality]]
            )
            if stream is None:
                raise RuntimeError("resolve returned no stream")
            self.audio_key = stream.audio_key
            self.duration_sec = (stream.duration or 0) / 1000.0
            await self._download_loop(stream.cdn_url, stream.audio_key)
            # Close and transcode the final partial segment.
            self._extend_segments(final=True)
            await self._transcode_pending()
        except Exception as exc:  # noqa: BLE001 — surfaced to the endpoint
            self.failed = exc
            _log.warning(
                "HLS job failed profile=%s track=%s q=%s: %r",
                self.profile_id,
                self.raw_id,
                self.quality,
                exc,
            )
        finally:
            self.complete = True
            self._wake()

    async def _cdn_get(
        self, client: httpx.AsyncClient, url: str, rng: str
    ) -> httpx.Response:
        last: Exception | None = None
        for attempt in range(_DL_RETRIES):
            try:
                r = await client.get(
                    url, headers={"User-Agent": _PROXY_UA, "Range": rng}
                )
                if r.status_code in (200, 206):
                    return r
                if r.status_code in (403, 410, 416):
                    raise RuntimeError(f"CDN {r.status_code}")
                last = RuntimeError(f"CDN {r.status_code}")
            except httpx.HTTPError as exc:
                last = exc
            if attempt < _DL_RETRIES - 1:
                await asyncio.sleep(min(0.4 * (2**attempt), 2.5))
        raise RuntimeError(f"CDN range {rng} failed: {last!r}")

    async def _download_loop(self, cdn_url: str, audio_key: bytes) -> None:
        async with httpx.AsyncClient(timeout=_DL_TIMEOUT) as client:
            probe = await self._cdn_get(client, cdn_url, "bytes=0-0")
            cr = probe.headers.get("content-range", "")
            if "/" not in cr:
                raise RuntimeError("CDN missing Content-Range")
            self.total_size = int(cr.rsplit("/", 1)[-1])
            idx = 0
            while idx * _CHUNK < self.total_size:
                # Yield the link to whichever job the listener is actually
                # playing. Prefetching the queue's next track used to download
                # concurrently with the current one — two full-rate downloads
                # over one thin uplink starved the playing track and stuttered
                # it. Only one job downloads at a time; the most recently
                # touched (playlist polls + segment fetches from the active
                # player arrive every few seconds) wins, and prefetch resumes
                # the moment the hot job completes or goes idle.
                while self._should_yield():
                    await asyncio.sleep(0.5)
                start = idx * _CHUNK
                end = min((idx + 1) * _CHUNK - 1, self.total_size - 1)
                t0 = time.monotonic()
                r = await self._cdn_get(client, cdn_url, f"bytes={start}-{end}")
                _note_throughput(len(r.content), time.monotonic() - t0)
                self.ogg.feed(await decrypt_chunk(audio_key, idx, r.content))
                self._extend_segments(final=False)
                await self._transcode_pending()
                idx += 1

    # A job is "hot" if the player touched it this recently (EVENT playlists
    # re-poll every few seconds, so an actively playing job never goes cold).
    _HOT_WINDOW_SEC = 25.0

    def _should_yield(self) -> bool:
        now = time.monotonic()
        for job in _jobs.values():
            if job is self or job.complete or job.failed is not None:
                continue
            if (
                now - job.last_used < self._HOT_WINDOW_SEC
                and job.last_used > self.last_used
            ):
                return True
        return False

    def _wake(self) -> None:
        """Wake all playlist/segment waiters and arm a fresh event."""
        self._progress.set()
        self._progress = asyncio.Event()

    async def _transcode_pending(self) -> None:
        """Transcode any closed-but-not-yet-ready segments, in order."""
        loop = asyncio.get_running_loop()
        made_progress = False
        for seg in self.segments:
            if seg.ready:
                continue
            path = await loop.run_in_executor(_TRANSCODE_POOL, self._transcode, seg)
            adts = path.read_bytes()
            seg.duration = round(
                _adts_duration(adts, self.ogg.sample_rate or 44100), 3
            )
            # Prepend the ID3 timestamp tag with this segment's start time (sum
            # of prior, already-measured segment durations) so iOS can build the
            # timeline. Segments transcode in order, so those are all known.
            start = sum(s.duration for s in self.segments[: seg.index])
            path.write_bytes(_id3_timestamp_tag(start) + adts)
            self._seg_files[seg.index] = path
            seg.ready = True
            made_progress = True
        if made_progress:
            self._wake()

    def _extend_segments(self, *, final: bool) -> None:
        """Close as many stable segments as the parsed pages allow.

        A segment is only closed on a page boundary that starts a fresh packet,
        so every segment holds whole Vorbis packets — otherwise afconvert would
        drop a truncated packet and the seam would click.
        """
        pages = self.ogg.pages
        if self.ogg.first_audio_page is None:
            return
        sr = self.ogg.sample_rate or 44100
        if self._open_start_byte is None:
            self._open_start_byte = pages[self.ogg.first_audio_page].start
            self._open_begin_granule = 0
            self._cursor_page = self.ogg.first_audio_page

        i = max(self._cursor_page, self.ogg.first_audio_page)
        while i < len(pages):
            p = pages[i]
            target = _FIRST_SEG_SEC if not self.segments else _SEG_SEC
            dur = (p.granule - self._open_begin_granule) / sr if p.granule > 0 else 0
            can_close_here = dur >= target and (
                (i + 1 < len(pages) and not pages[i + 1].continued)
            )
            if can_close_here:
                self.segments.append(
                    _Segment(
                        index=len(self.segments),
                        start_byte=self._open_start_byte,
                        end_byte=pages[i + 1].start,
                        nominal_dur=round(dur, 3),
                    )
                )
                self._open_start_byte = pages[i + 1].start
                self._open_begin_granule = p.granule
                self._cursor_page = i + 1
                i += 1
                continue
            i += 1
        self._cursor_page = max(self._cursor_page, self.ogg.first_audio_page)

        if final and self._open_start_byte is not None:
            last = pages[-1] if pages else None
            end_byte = last.end if last else self._open_start_byte
            end_granule = last.granule if last and last.granule > 0 else 0
            dur = max((end_granule - self._open_begin_granule) / sr, 0.05)
            if end_byte > self._open_start_byte:
                self.segments.append(
                    _Segment(
                        index=len(self.segments),
                        start_byte=self._open_start_byte,
                        end_byte=end_byte,
                        nominal_dur=round(dur, 3),
                    )
                )
            self._open_start_byte = None

    def _transcode(self, seg: _Segment) -> Path:
        header = self.ogg.header_blob
        body = bytes(self.ogg.buf[seg.start_byte : seg.end_byte])
        base = _CACHE_DIR / f"{self.raw_id}_{self.quality}_{seg.index}"
        ogg_path = base.with_suffix(".ogg")
        aac_path = base.with_suffix(".aac")
        ogg_path.write_bytes(header + body)
        try:
            subprocess.run(
                [
                    "afconvert",
                    str(ogg_path),
                    str(aac_path),
                    "-d",
                    _QUALITY_AAC_FORMAT[self.quality],
                    "-f",
                    "adts",
                    "-b",
                    str(_QUALITY_AAC_BITRATE[self.quality]),
                ],
                check=True,
                capture_output=True,
                timeout=60,
            )
        finally:
            ogg_path.unlink(missing_ok=True)
        if not aac_path.exists() or aac_path.stat().st_size == 0:
            raise RuntimeError("afconvert produced empty ADTS")
        return aac_path

    async def segment_bytes(self, index: int) -> bytes:
        self.touch()
        # Wait until this segment is transcoded and ready (or the job ends).
        while not self.complete and (
            index >= len(self.segments) or not self.segments[index].ready
        ):
            await self._progress.wait()
        if index >= len(self.segments) or not self.segments[index].ready:
            raise IndexError(index)
        path = self._seg_files[index]
        return path.read_bytes()

    async def media_playlist(self) -> str:
        self.touch()
        await self.ensure_started()
        # Block until at least the first segment is transcoded (or the job
        # finishes/fails), so iOS gets a playable playlist on the first request.
        deadline = time.monotonic() + 25.0
        while not self._ready_segments() and not self.complete:
            if time.monotonic() > deadline:
                break
            await self._progress.wait()
        ready = self._ready_segments()
        # A failed job must surface as an ERROR, never as a shorter song. The
        # old check only raised when NO segments were ready — a job that died
        # mid-download emitted VOD+ENDLIST over its partial prefix, so the
        # player believed the track simply ended and auto-advanced to the next
        # song at 40%. Raising instead lets the client's error path retry
        # against a fresh job (see get_job's failed-job eviction).
        if self.failed:
            raise self.failed
        finished = self.complete
        target = max((int(s.duration) + 1 for s in ready), default=int(_SEG_SEC) + 1)
        lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            f"#EXT-X-TARGETDURATION:{target}",
            "#EXT-X-MEDIA-SEQUENCE:0",
            "#EXT-X-PLAYLIST-TYPE:" + ("VOD" if finished else "EVENT"),
        ]
        for seg in ready:
            lines.append(f"#EXTINF:{seg.duration:.3f},")
            # profile_id must ride on every segment URI — the segment endpoint
            # requires it, and HLS players don't inherit the playlist's query.
            # `v` is a cache-buster: the segment *format* changed (ID3 timestamp
            # tag added), and old copies were cached for a day, so bump this
            # whenever the bytes a given seg index produces change.
            lines.append(
                f"{self.quality}/seg{seg.index}.aac"
                f"?profile_id={self.profile_id}&v={_SEG_CACHE_VERSION}"
            )
        if finished:
            lines.append("#EXT-X-ENDLIST")
        return "\n".join(lines) + "\n"

    def _ready_segments(self) -> list[_Segment]:
        """Contiguous prefix of transcoded segments (HLS must have no gaps)."""
        out: list[_Segment] = []
        for seg in self.segments:
            if not seg.ready:
                break
            out.append(seg)
        return out

    def cleanup(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
        for p in self._seg_files.values():
            p.unlink(missing_ok=True)


_jobs: dict[tuple[int, str, str], HlsJob] = {}
_jobs_lock = asyncio.Lock()


async def get_job(profile_id: int, raw_id: str, quality: str) -> HlsJob:
    if quality not in _QUALITY_FORMAT:
        raise ValueError(f"bad quality {quality}")
    key = (profile_id, raw_id, quality)
    async with _jobs_lock:
        job = _jobs.get(key)
        # A failed job is a dead end — every playlist poll would re-raise the
        # same stored exception forever. Evict it so a retry (user taps play
        # again, or the client's error handler reloads) builds a fresh job.
        if job is not None and job.failed is not None:
            job.cleanup()
            _jobs.pop(key, None)
            job = None
        if job is None:
            job = HlsJob(profile_id, raw_id, quality)
            _jobs[key] = job
            # Evict least-recently-used jobs past the cap.
            if len(_jobs) > _MAX_JOBS:
                for old_key, old in sorted(
                    _jobs.items(), key=lambda kv: kv[1].last_used
                )[: len(_jobs) - _MAX_JOBS]:
                    old.cleanup()
                    _jobs.pop(old_key, None)
        job.touch()
    await job.ensure_started()
    return job


def master_playlist(raw_id: str, profile_id: int | None) -> str:
    q = f"?profile_id={profile_id}" if profile_id is not None else ""
    lines = ["#EXTM3U", "#EXT-X-VERSION:3"]
    for quality in ("160", "320"):
        lines.append(
            f"#EXT-X-STREAM-INF:BANDWIDTH={_QUALITY_BANDWIDTH[quality]},"
            f"CODECS=\"mp4a.40.2\""
        )
        lines.append(f"{quality}.m3u8{q}")
    return "\n".join(lines) + "\n"
