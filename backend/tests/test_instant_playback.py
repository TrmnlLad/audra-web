"""Instant playback: fast paths, stitching, hedged extraction, shared jobs.

Everything that makes a cold tap fast has a way to make it *wrong* instead —
a stitched response with a seam, a guess that starves a tap, a prefetch that
overwrites a pin. Each rule is pinned here without touching the network.
"""
from __future__ import annotations

import asyncio
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import httpx

from app.schemas import Track
from app.services import playback_resolver, stream_stitch, youtube_fast, ytdlp


def _track(**kw) -> Track:
    base = dict(id="spotify:t1", title="80 Dime Bagz", artist="Chris Travis", duration=307)
    base.update(kw)
    return Track(**base)


def _cand(vid: str, title: str = "80 Dime Bagz", uploader: str = "Chris Travis - Topic", duration: int = 307):
    return ytdlp.Candidate(video_id=vid, title=title, uploader=uploader, duration=duration)


def _resolved(vid: str, *, duration: int = 307, url: str | None = None) -> ytdlp.ResolvedStream:
    return ytdlp.ResolvedStream(
        track_id="spotify:t1",
        video_id=vid,
        url=url or f"https://rr.googlevideo.com/videoplayback?id={vid}&itag=140&clen=3000",
        container="m4a",
        codec="mp4a.40.2",
        bitrate=129,
        duration=duration,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=5),
    )


# --------------------------------------------------------------------------- #
# youtube_fast parsing
# --------------------------------------------------------------------------- #
def _renderer(vid, title, owner, length):
    return {
        "videoRenderer": {
            "videoId": vid,
            "title": {"runs": [{"text": title}]},
            "ownerText": {"runs": [{"text": owner}]},
            "lengthText": {"simpleText": length},
        }
    }


SEARCH_BODY = {
    "contents": {
        "twoColumnSearchResultsRenderer": {
            "primaryContents": {
                "sectionListRenderer": {
                    "contents": [
                        {"itemSectionRenderer": {"contents": [
                            _renderer("Yvdu4Mf98EY", "80 Dime Bagz", "Chris Travis - Topic", "5:08"),
                            {"adSlotRenderer": {}},
                            _renderer("KM0-x7I8KQo", "Chris Travis - 80 Dime Bagz (Lyrics)", "Lyric Vault", "5:07"),
                            _renderer("Yvdu4Mf98EY", "dupe", "x", "1:00"),
                            _renderer("longlong123", "Mix", "Someone", "1:02:03"),
                        ]}}
                    ]
                }
            }
        }
    }
}


class ParseTest(unittest.TestCase):
    def test_length(self) -> None:
        self.assertEqual(youtube_fast.parse_length("5:08"), 308)
        self.assertEqual(youtube_fast.parse_length("1:02:03"), 3723)
        self.assertEqual(youtube_fast.parse_length("LIVE"), 0)
        self.assertEqual(youtube_fast.parse_length(None), 0)

    def test_search_keeps_rank_order_and_dedupes(self) -> None:
        got = youtube_fast.parse_search(SEARCH_BODY, limit=6)
        self.assertEqual([c.video_id for c in got], ["Yvdu4Mf98EY", "KM0-x7I8KQo", "longlong123"])
        self.assertEqual(got[0].uploader, "Chris Travis - Topic")
        self.assertEqual(got[0].duration, 308)

    def test_search_respects_limit(self) -> None:
        self.assertEqual(len(youtube_fast.parse_search(SEARCH_BODY, limit=1)), 1)

    def test_player_ok_yields_itag_140_bridge(self) -> None:
        body = {
            "playabilityStatus": {"status": "OK"},
            "streamingData": {"adaptiveFormats": [
                {"itag": 251, "url": "https://x/251", "contentLength": "999"},
                {"itag": 140, "url": "https://x/140?clen=4987887", "contentLength": "4987887",
                 "mimeType": 'audio/mp4; codecs="mp4a.40.2"', "averageBitrate": 129000,
                 "approxDurationMs": "308000"},
            ]},
        }
        bridge = youtube_fast.parse_player(body, "Yvdu4Mf98EY")
        self.assertIsNotNone(bridge)
        self.assertEqual(bridge.clen, 4987887)
        self.assertEqual(bridge.codec, "mp4a.40.2")
        self.assertEqual(bridge.bitrate, 129)
        self.assertEqual(bridge.duration, 308)

    def test_player_not_ok_is_none(self) -> None:
        self.assertIsNone(youtube_fast.parse_player({"playabilityStatus": {"status": "LOGIN_REQUIRED"}}, "v"))

    def test_player_without_itag_140_is_none(self) -> None:
        body = {"playabilityStatus": {"status": "OK"},
                "streamingData": {"adaptiveFormats": [{"itag": 251, "url": "u", "contentLength": "5"}]}}
        self.assertIsNone(youtube_fast.parse_player(body, "v"))


class BreakerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.breaker = youtube_fast._Breaker("test")

    def test_opens_after_threshold_and_closes_on_success(self) -> None:
        for _ in range(youtube_fast._Breaker.THRESHOLD - 1):
            self.breaker.failure("x")
        self.assertTrue(self.breaker.allow())
        self.breaker.failure("x")
        self.assertFalse(self.breaker.allow())
        self.breaker.open_until = 0
        self.breaker.success()
        self.assertTrue(self.breaker.allow())
        self.assertEqual(self.breaker.failures, 0)

    async def test_open_breaker_means_none_so_caller_falls_back(self) -> None:
        with mock.patch.object(youtube_fast, "search_breaker", self.breaker):
            self.breaker.open_until = time.monotonic() + 60
            self.assertIsNone(await youtube_fast.search("anything"))

    async def test_genuinely_empty_search_is_an_answer(self) -> None:
        """An obscure song's query can match nothing. That must neither fall
        back to a slow yt-dlp search nor count toward tripping the breaker."""
        empty_page = {"estimatedResults": "0", "contents": {"twoColumnSearchResultsRenderer": {}}}
        transport = httpx.MockTransport(lambda req: httpx.Response(200, json=empty_page))
        client = httpx.AsyncClient(transport=transport)
        with (
            mock.patch.object(youtube_fast, "search_breaker", self.breaker),
            mock.patch.object(youtube_fast, "_get_client", lambda: client),
            mock.patch.object(ytdlp, "throttle", mock.AsyncMock()),
        ):
            self.assertEqual(await youtube_fast.search("x"), [])
        self.assertEqual(self.breaker.failures, 0)
        await client.aclose()

    async def test_empty_parse_is_none_not_empty(self) -> None:
        """A layout change must fall back to yt-dlp, not read as 'no song'."""
        transport = httpx.MockTransport(lambda req: httpx.Response(200, json={"contents": {}}))
        client = httpx.AsyncClient(transport=transport)
        with (
            mock.patch.object(youtube_fast, "search_breaker", self.breaker),
            mock.patch.object(youtube_fast, "_get_client", lambda: client),
            mock.patch.object(ytdlp, "throttle", mock.AsyncMock()),
        ):
            self.assertIsNone(await youtube_fast.search("x"))
        self.assertEqual(self.breaker.failures, 1)
        await client.aclose()


# --------------------------------------------------------------------------- #
# Stitching
# --------------------------------------------------------------------------- #
FILE = bytes(range(256)) * 12  # 3072 bytes, every offset distinguishable
BRIDGE_END = 1023  # bridge trusted for bytes 0..1023


def _source(data: bytes, *, stop_at: int | None = None, chunk: int = 100, calls: list | None = None):
    async def gen(a: int, b: int):
        if calls is not None:
            calls.append((a, b))
        end = b if stop_at is None else min(b, stop_at - 1)
        pos = a
        while pos <= end:
            nxt = min(pos + chunk, end + 1)
            yield data[pos:nxt]
            pos = nxt

    return gen


async def _collect(it) -> bytes:
    out = bytearray()
    async for chunk in it:
        out.extend(chunk)
    return bytes(out)


class StitchTest(unittest.IsolatedAsyncioTestCase):
    async def _run(self, first, last, *, bridge_stop=None):
        bcalls, fcalls = [], []
        body = await _collect(
            stream_stitch.stitched(
                first=first,
                last=last,
                bridge_end=BRIDGE_END,
                bridge=_source(FILE, stop_at=bridge_stop, calls=bcalls),
                full=_source(FILE, calls=fcalls),
            )
        )
        return body, bcalls, fcalls

    async def test_whole_file_is_seamless(self) -> None:
        body, bcalls, fcalls = await self._run(0, len(FILE) - 1)
        self.assertEqual(body, FILE)
        self.assertEqual(bcalls, [(0, BRIDGE_END)])
        self.assertEqual(fcalls, [(BRIDGE_END + 1, len(FILE) - 1)])

    async def test_range_inside_bridge_never_touches_full(self) -> None:
        body, _, fcalls = await self._run(0, 1)
        self.assertEqual(body, FILE[0:2])
        self.assertEqual(fcalls, [])

    async def test_range_crossing_the_limit(self) -> None:
        body, _, fcalls = await self._run(900, 1500)
        self.assertEqual(body, FILE[900:1501])
        self.assertEqual(fcalls, [(1024, 1500)])

    async def test_bridge_dropping_early_continues_at_the_exact_byte(self) -> None:
        body, _, fcalls = await self._run(0, len(FILE) - 1, bridge_stop=437)
        self.assertEqual(body, FILE)
        self.assertEqual(fcalls, [(437, len(FILE) - 1)])

    async def test_range_past_bridge_uses_full_only(self) -> None:
        body, bcalls, _ = await self._run(2000, 2999)
        self.assertEqual(body, FILE[2000:3000])
        self.assertEqual(bcalls, [])

    def test_parse_range(self) -> None:
        self.assertEqual(stream_stitch.parse_range(None, 100), (0, 99))
        self.assertEqual(stream_stitch.parse_range("bytes=0-", 100), (0, 99))
        self.assertEqual(stream_stitch.parse_range("bytes=10-19", 100), (10, 19))
        self.assertEqual(stream_stitch.parse_range("bytes=90-500", 100), (90, 99))
        self.assertIsNone(stream_stitch.parse_range("bytes=-10", 100))  # suffix
        self.assertIsNone(stream_stitch.parse_range("bytes=0-1,5-6", 100))
        self.assertIsNone(stream_stitch.parse_range("bytes=100-", 100))
        self.assertIsNone(stream_stitch.parse_range("bytes=0-", 0))

    def test_headers(self) -> None:
        status, h = stream_stitch.response_headers(0, 99, 100, ranged=False, content_type="audio/mp4")
        self.assertEqual((status, h["Content-Length"]), (200, "100"))
        self.assertNotIn("Content-Range", h)
        status, h = stream_stitch.response_headers(10, 19, 100, ranged=True, content_type="audio/mp4")
        self.assertEqual((status, h["Content-Range"], h["Content-Length"]), (206, "bytes 10-19/100", "10"))


class UpstreamSourceTest(unittest.IsolatedAsyncioTestCase):
    def _client(self, status: int, data: bytes = b"") -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(status, content=data)))

    async def _url(self) -> str:
        return "https://rr.googlevideo.com/x"

    async def test_tolerant_source_stops_cleanly_on_403(self) -> None:
        client = self._client(403)
        src = stream_stitch.upstream_source(client, self._url, user_agent="ua", tolerant=True, label="b")
        self.assertEqual(await _collect(src(0, 10)), b"")
        await client.aclose()

    async def test_strict_source_raises_on_403(self) -> None:
        client = self._client(403)
        src = stream_stitch.upstream_source(client, self._url, user_agent="ua", tolerant=False, label="f")
        with self.assertRaises(httpx.HTTPStatusError):
            await _collect(src(0, 10))
        await client.aclose()

    async def test_206_is_streamed(self) -> None:
        client = self._client(206, b"abcdef")
        src = stream_stitch.upstream_source(client, self._url, user_agent="ua", tolerant=False, label="f")
        self.assertEqual(await _collect(src(0, 5)), b"abcdef")
        await client.aclose()


# --------------------------------------------------------------------------- #
# ytdlp: fast search first, seeding, hedged extraction, priority
# --------------------------------------------------------------------------- #
class FlatSearchTest(unittest.IsolatedAsyncioTestCase):
    async def test_fast_result_skips_ytdlp(self) -> None:
        slow = mock.AsyncMock(return_value=[])
        with (
            mock.patch.object(youtube_fast, "search", mock.AsyncMock(return_value=[_cand("a")])),
            mock.patch.object(ytdlp, "_ytdlp_search", slow),
        ):
            got = await ytdlp._flat_search("q")
        self.assertEqual([c.video_id for c in got], ["a"])
        slow.assert_not_called()

    async def test_fast_none_falls_back_to_ytdlp(self) -> None:
        with (
            mock.patch.object(youtube_fast, "search", mock.AsyncMock(return_value=None)),
            mock.patch.object(ytdlp, "_ytdlp_search", mock.AsyncMock(return_value=[_cand("b")])),
        ):
            got = await ytdlp._flat_search("q")
        self.assertEqual([c.video_id for c in got], ["b"])

    async def test_confident_seed_means_no_search(self) -> None:
        searched = mock.AsyncMock(return_value=[])
        with mock.patch.object(ytdlp, "_flat_search", searched):
            got = await ytdlp._collect_candidates(_track(), seed=[_cand("seeded")])
        self.assertEqual([c.video_id for c in got], ["seeded"])
        searched.assert_not_called()

    async def test_fast_path_runs_queries_in_parallel_and_stops_on_confidence(self) -> None:
        running = 0
        peak = 0
        asked: list[str] = []

        async def search(q, limit=6):
            nonlocal running, peak
            asked.append(q)
            n = len(asked)  # this call's position, fixed before yielding
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.05)
            running -= 1
            # Only the third query of the first batch finds the real upload.
            if n == 3:
                return [_cand("real")]
            return [_cand(f"junk{n}", title="Podcast Episode", uploader="Random")]

        breaker = youtube_fast._Breaker("t")
        with (
            mock.patch.object(ytdlp, "_flat_search", search),
            mock.patch.object(youtube_fast, "search_breaker", breaker),
        ):
            got = await ytdlp._collect_candidates(_track())
        self.assertGreater(peak, 1)  # concurrent, not sequential
        self.assertLessEqual(len(asked), ytdlp._FAST_BATCH)  # never started batch two
        self.assertIn("real", [c.video_id for c in got])

    async def test_unconvincing_seed_still_searches(self) -> None:
        searched = mock.AsyncMock(return_value=[_cand("real")])
        with mock.patch.object(ytdlp, "_flat_search", searched):
            got = await ytdlp._collect_candidates(
                _track(), seed=[_cand("x", title="Unrelated Podcast Episode", uploader="Random")]
            )
        self.assertIn("real", [c.video_id for c in got])
        searched.assert_called()


class ExtractBestTest(unittest.IsolatedAsyncioTestCase):
    def _pick(self):
        return ytdlp.Pick(
            video_id="a", confident=True, shortlist=[_cand("a"), _cand("b"), _cand("c")]
        )

    async def test_good_primary_is_the_only_extraction(self) -> None:
        calls: list[str] = []

        async def extract(_tid, vid):
            calls.append(vid)
            return _resolved(vid)

        with mock.patch.object(ytdlp, "extract", extract):
            got = await ytdlp.extract_best(_track(), self._pick())
        self.assertEqual(got.video_id, "a")
        self.assertEqual(calls, ["a"])

    async def test_failed_primary_extracts_runners_up_in_parallel(self) -> None:
        running = 0
        peak = 0

        async def extract(_tid, vid):
            nonlocal running, peak
            if vid == "a":
                return None
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.05)
            running -= 1
            return _resolved(vid)

        with mock.patch.object(ytdlp, "extract", extract):
            got = await ytdlp.extract_best(_track(), self._pick())
        self.assertEqual(got.video_id, "b")  # rank order, not finish order
        self.assertEqual(peak, 2)

    async def test_wrong_length_is_rejected(self) -> None:
        async def extract(_tid, vid):
            return _resolved(vid, duration=307 if vid == "c" else 3600)

        with mock.patch.object(ytdlp, "extract", extract):
            got = await ytdlp.extract_best(_track(), self._pick())
        self.assertEqual(got.video_id, "c")

    async def test_stalled_primary_is_hedged_without_waiting_for_it(self) -> None:
        async def extract(_tid, vid):
            if vid == "a":
                await asyncio.sleep(10)  # hung extraction
            return _resolved(vid)

        with (
            mock.patch.object(ytdlp, "extract", extract),
            mock.patch.object(ytdlp, "_HEDGE_AFTER_SEC", 0.05),
        ):
            started = time.monotonic()
            got = await ytdlp.extract_best(_track(), self._pick())
        self.assertIn(got.video_id, {"b", "c"})
        self.assertLess(time.monotonic() - started, 1.0)

    async def test_stalled_primary_still_wins_if_it_finishes_first(self) -> None:
        async def extract(_tid, vid):
            await asyncio.sleep(0.1 if vid == "a" else 0.5)
            return _resolved(vid)

        with (
            mock.patch.object(ytdlp, "extract", extract),
            mock.patch.object(ytdlp, "_HEDGE_AFTER_SEC", 0.05),
        ):
            got = await ytdlp.extract_best(_track(), self._pick())
        self.assertEqual(got.video_id, "a")


class PriorityTest(unittest.IsolatedAsyncioTestCase):
    async def test_prefetch_waits_while_foreground_runs(self) -> None:
        order: list[str] = []

        async def prefetch():
            ytdlp.current_priority.set(ytdlp.PriorityRef(ytdlp.Priority.PREFETCH))
            await ytdlp.throttle(fast=True)
            order.append("prefetch")

        with (
            mock.patch.object(ytdlp, "_FAST_MIN_INTERVAL_SEC", 0),
            mock.patch.object(ytdlp, "_YTDLP_MIN_INTERVAL_SEC", 0),
        ):
            ytdlp.foreground_started()
            try:
                task = asyncio.create_task(prefetch())
                await asyncio.sleep(0.2)
                self.assertEqual(order, [])  # still yielding
                order.append("foreground")
            finally:
                ytdlp.foreground_finished()
            await asyncio.wait_for(task, timeout=2)
        self.assertEqual(order, ["foreground", "prefetch"])

    async def test_background_yields_to_prefetch_too(self) -> None:
        async def upkeep():
            ytdlp.current_priority.set(ytdlp.PriorityRef(ytdlp.Priority.BACKGROUND))
            await ytdlp.throttle(fast=True)

        with mock.patch.object(ytdlp, "_FAST_MIN_INTERVAL_SEC", 0):
            ytdlp.prefetch_started()
            try:
                task = asyncio.create_task(upkeep())
                await asyncio.sleep(0.15)
                self.assertFalse(task.done())
            finally:
                ytdlp.prefetch_finished()
            await asyncio.wait_for(task, timeout=1)

    async def test_prefetch_does_not_wait_on_other_prefetch(self) -> None:
        async def guess():
            ytdlp.current_priority.set(ytdlp.PriorityRef(ytdlp.Priority.PREFETCH))
            await ytdlp.throttle(fast=True)

        with mock.patch.object(ytdlp, "_FAST_MIN_INTERVAL_SEC", 0):
            ytdlp.prefetch_started()
            try:
                await asyncio.wait_for(guess(), timeout=0.5)
            finally:
                ytdlp.prefetch_finished()

    async def test_upgrade_releases_a_waiting_prefetch(self) -> None:
        ref = ytdlp.PriorityRef(ytdlp.Priority.PREFETCH)

        async def job():
            ytdlp.current_priority.set(ref)
            await ytdlp.throttle(fast=True)

        with mock.patch.object(ytdlp, "_FAST_MIN_INTERVAL_SEC", 0):
            ytdlp.foreground_started()
            try:
                task = asyncio.create_task(job())
                await asyncio.sleep(0.1)
                self.assertFalse(task.done())
                ref.value = ytdlp.Priority.FOREGROUND  # listener tapped it
                await asyncio.wait_for(task, timeout=1)
            finally:
                ytdlp.foreground_finished()


# --------------------------------------------------------------------------- #
# playback_resolver jobs
# --------------------------------------------------------------------------- #
class ResolverJobTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        playback_resolver._jobs.clear()
        self.addCleanup(playback_resolver._jobs.clear)
        self.persisted: list[ytdlp.ResolvedStream] = []
        patches = [
            mock.patch.object(playback_resolver, "_known_video", lambda _k: None),
            mock.patch.object(playback_resolver, "_persist", self.persisted.append),
            mock.patch.object(ytdlp, "remember", lambda _r: None),
            mock.patch.object(ytdlp, "get_cached", lambda _k: None),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    async def test_concurrent_callers_share_one_job(self) -> None:
        picks = 0

        async def pick(track, seed=None):
            nonlocal picks
            picks += 1
            await asyncio.sleep(0.05)
            return ytdlp.Pick(video_id="a", confident=True, shortlist=[_cand("a")], duration=307)

        with (
            mock.patch.object(ytdlp, "pick", pick),
            mock.patch.object(ytdlp, "extract_best", mock.AsyncMock(return_value=_resolved("a"))),
        ):
            j1 = playback_resolver.start(_track())
            j2 = playback_resolver.start(_track())
            self.assertIs(j1, j2)
            got = await j1.full
        self.assertEqual(picks, 1)
        self.assertEqual(got.video_id, "a")
        self.assertEqual(got.track_id, "spotify:t1")
        self.assertEqual(len(self.persisted), 1)
        self.assertNotIn("spotify:t1", playback_resolver._jobs)  # cleaned up

    async def test_pick_is_available_before_extraction_finishes(self) -> None:
        release = asyncio.Event()

        async def extract_best(track, chosen):
            await release.wait()
            return _resolved("a")

        with (
            mock.patch.object(ytdlp, "pick", mock.AsyncMock(return_value=ytdlp.Pick("a", False, [_cand("a")], 307))),
            mock.patch.object(ytdlp, "extract_best", extract_best),
        ):
            job = playback_resolver.start(_track())
            chosen = await asyncio.wait_for(job.pick, timeout=1)
            self.assertEqual(chosen.video_id, "a")
            self.assertFalse(chosen.confident)
            self.assertFalse(job.full.done())
            release.set()
            await job.full

    async def test_known_video_skips_search(self) -> None:
        pick = mock.AsyncMock()
        with (
            mock.patch.object(playback_resolver, "_known_video", lambda _k: "known1"),
            mock.patch.object(ytdlp, "pick", pick),
            mock.patch.object(ytdlp, "extract", mock.AsyncMock(return_value=_resolved("known1"))),
        ):
            job = playback_resolver.start(_track())
            got = await job.full
        pick.assert_not_called()
        self.assertEqual(got.video_id, "known1")
        self.assertEqual(job.origin, "known")

    async def test_dead_known_video_falls_back_to_search(self) -> None:
        with (
            mock.patch.object(playback_resolver, "_known_video", lambda _k: "gone"),
            mock.patch.object(ytdlp, "extract", mock.AsyncMock(return_value=None)),
            mock.patch.object(ytdlp, "pick", mock.AsyncMock(return_value=ytdlp.Pick("new", True, [_cand("new")]))),
            mock.patch.object(ytdlp, "extract_best", mock.AsyncMock(return_value=_resolved("new"))),
        ):
            got = await playback_resolver.start(_track()).full
        self.assertEqual(got.video_id, "new")

    async def test_crash_resolves_waiters_with_none(self) -> None:
        with mock.patch.object(ytdlp, "pick", mock.AsyncMock(side_effect=RuntimeError("boom"))):
            job = playback_resolver.start(_track())
            self.assertIsNone(await asyncio.wait_for(job.pick, timeout=1))
            self.assertIsNone(await asyncio.wait_for(job.full, timeout=1))

    async def test_foreground_upgrades_a_running_prefetch(self) -> None:
        release = asyncio.Event()

        async def pick(track, seed=None):
            await release.wait()
            return ytdlp.Pick("a", True, [_cand("a")])

        with (
            mock.patch.object(ytdlp, "pick", pick),
            mock.patch.object(ytdlp, "extract_best", mock.AsyncMock(return_value=_resolved("a"))),
        ):
            pre = playback_resolver.start(_track(), priority=ytdlp.Priority.PREFETCH)
            await asyncio.sleep(0.05)
            fg = playback_resolver.start(_track(), priority=ytdlp.Priority.FOREGROUND)
            self.assertIs(pre, fg)
            self.assertEqual(pre.prio.value, ytdlp.Priority.FOREGROUND)
            release.set()
            await pre.full

    async def test_newer_batch_cancels_queued_guesses(self) -> None:
        gate = asyncio.Semaphore(0)  # prefetch slot never frees: jobs stay queued
        with (
            mock.patch.object(playback_resolver, "_prefetch_slot", gate),
            mock.patch.object(ytdlp, "pick", mock.AsyncMock(return_value=None)),
        ):
            first = [_track(id=f"spotify:old{i}") for i in range(3)]
            self.assertEqual(playback_resolver.schedule_prefetch(first, batch="search:3"), 3)
            old_jobs = [playback_resolver._jobs[f"spotify:old{i}"] for i in range(3)]
            playback_resolver.schedule_prefetch([_track(id="spotify:new")], batch="search:3")
            await asyncio.sleep(0.05)
            self.assertTrue(all(j.task.cancelled() or j.task.done() for j in old_jobs))
            self.assertIn("spotify:new", playback_resolver._jobs)
            playback_resolver._jobs["spotify:new"].task.cancel()
            await asyncio.sleep(0)

    async def test_prefetch_skips_fresh_tracks(self) -> None:
        with mock.patch.object(ytdlp, "get_cached", lambda k: _resolved("a") if k == "spotify:t1" else None):
            started = playback_resolver.schedule_prefetch([_track()])
        self.assertEqual(started, 0)

    async def test_known_video_never_loads_metadata(self) -> None:
        loader = mock.AsyncMock(return_value=_track())
        with (
            mock.patch.object(playback_resolver, "_known_video", lambda _k: "known1"),
            mock.patch.object(ytdlp, "extract", mock.AsyncMock(return_value=_resolved("known1"))),
        ):
            job = playback_resolver.start(Track(id="spotify:t1", title="", artist=""), meta_loader=loader)
            await job.full
        loader.assert_not_called()

    async def test_search_loads_metadata_first(self) -> None:
        seen: list[str] = []

        async def pick(track, seed=None):
            seen.append(track.title)
            return ytdlp.Pick("a", True, [_cand("a")])

        with (
            mock.patch.object(ytdlp, "pick", pick),
            mock.patch.object(ytdlp, "extract_best", mock.AsyncMock(return_value=_resolved("a"))),
        ):
            job = playback_resolver.start(
                Track(id="spotify:t1", title="", artist=""),
                meta_loader=mock.AsyncMock(return_value=_track()),
            )
            await job.full
        self.assertEqual(seen, ["80 Dime Bagz"])
        self.assertEqual(job.track.id, "spotify:t1")

    async def test_metadata_error_is_kept_for_the_caller(self) -> None:
        from fastapi import HTTPException

        job = playback_resolver.start(
            Track(id="spotify:t1", title="", artist=""),
            meta_loader=mock.AsyncMock(side_effect=HTTPException(status_code=404, detail="nope")),
        )
        self.assertIsNone(await job.full)
        self.assertEqual(job.error.status_code, 404)

    async def test_prefetch_raises_a_background_job(self) -> None:
        release = asyncio.Event()

        async def pick(track, seed=None):
            await release.wait()
            return None

        with mock.patch.object(ytdlp, "pick", pick):
            job = playback_resolver.start(_track(), priority=ytdlp.Priority.BACKGROUND)
            playback_resolver.schedule_prefetch([_track()])
            self.assertEqual(job.prio.value, ytdlp.Priority.PREFETCH)
            release.set()
            await job.full

    def test_hints_round_trip_canonical(self) -> None:
        playback_resolver.remember_tracks([_track(id="spotify:hintme")])
        self.assertEqual(playback_resolver.hint("spotify:hintme").title, "80 Dime Bagz")
        self.assertIsNone(playback_resolver.hint("spotify:unknown"))


class RefreshTargetsTest(unittest.TestCase):
    def test_recent_and_expiring_only(self) -> None:
        from sqlalchemy import create_engine
        from sqlalchemy.orm import sessionmaker
        from app import models
        from app.database import Base

        engine = create_engine("sqlite://")
        Base.metadata.create_all(engine)
        db = sessionmaker(bind=engine)()
        now = datetime.now(timezone.utc)
        db.add(models.Profile(id=1, username="u", display_name="U", accent_color="#000"))
        db.commit()

        def play(tid, days_ago):
            db.add(models.RecentlyPlayed(profile_id=1, track_id=tid, title=tid, artist="A",
                                         duration=200, played_at=now - timedelta(days=days_ago)))

        def cache(tid, expires_in_min):
            db.add(models.StreamCache(track_id=tid, video_id="v" + tid, stream_url="u", container="m4a",
                                      bitrate=129, duration=200,
                                      expires_at=now + timedelta(minutes=expires_in_min)))

        play("spotify:expiring", 1); cache("spotify:expiring", 30)
        play("spotify:expired", 2); cache("spotify:expired", -600)
        play("spotify:fresh", 1); cache("spotify:fresh", 240)
        play("spotify:old", 30); cache("spotify:old", -600)
        play("spotify:neverresolved", 1)
        db.commit()

        got = {t.id for t in playback_resolver.refresh_targets(db, now=now)}
        self.assertEqual(got, {"spotify:expiring", "spotify:expired"})
        db.close()


# --------------------------------------------------------------------------- #
# /stream bridged path, end to end against fake upstreams
# --------------------------------------------------------------------------- #
class BridgedEndpointTest(unittest.IsolatedAsyncioTestCase):
    FILE = bytes((i * 7) % 256 for i in range(3_000_000))

    def _transport(self, *, full_clen: int | None = None):
        data = self.FILE

        def handler(request: httpx.Request) -> httpx.Response:
            first, last = stream_stitch.parse_range(request.headers.get("range"), len(data))
            if request.url.host == "bridge.example":
                if first >= youtube_fast.BRIDGE_LIMIT:
                    return httpx.Response(403)
                last = min(last, youtube_fast.BRIDGE_LIMIT - 1)
            return httpx.Response(206, content=data[first:last + 1])

        return httpx.MockTransport(handler)

    async def _serve(self, range_header: str | None, *, full_video: str = "vid", full_clen: int | None = None):
        from app.routers import catalog

        loop = asyncio.get_running_loop()
        job = playback_resolver.Job(
            key="spotify:t1",
            track=_track(),
            prio=ytdlp.PriorityRef(ytdlp.Priority.FOREGROUND),
            pick=loop.create_future(),
            full=loop.create_future(),
        )
        job.pick.set_result(ytdlp.Pick("vid", True, [_cand("vid")], 300))
        clen = full_clen if full_clen is not None else len(self.FILE)
        bridge = youtube_fast.Bridge(
            video_id="vid", url="https://bridge.example/a", clen=len(self.FILE),
            bitrate=129, codec="mp4a.40.2", duration=300, fetched_at=time.monotonic(),
        )

        async def finish_extraction():
            await asyncio.sleep(0.05)  # the full URL lands while bytes flow
            job.full.set_result(_resolved(full_video, url=f"https://full.example/b?clen={clen}"))

        client = httpx.AsyncClient(transport=self._transport())
        with (
            mock.patch.object(youtube_fast, "bridge", mock.AsyncMock(return_value=bridge)),
            mock.patch.object(catalog.http_client, "get_client", lambda: client),
        ):
            asyncio.create_task(finish_extraction())
            response = await catalog._bridged_stream("spotify:t1", job, range_header)
            self.assertIsNotNone(response)
            body = bytearray()
            error = None
            try:
                async for chunk in response.body_iterator:
                    body.extend(chunk)
            except stream_stitch.StitchMismatch as exc:
                error = exc
        await client.aclose()
        return response, bytes(body), error

    async def test_whole_file_request_is_one_seamless_200(self) -> None:
        response, body, error = await self._serve(None)
        self.assertIsNone(error)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-length"], str(len(self.FILE)))
        self.assertEqual(body, self.FILE)

    async def test_safari_probe_is_answered_from_the_bridge(self) -> None:
        response, body, _ = await self._serve("bytes=0-1")
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.headers["content-range"], f"bytes 0-1/{len(self.FILE)}")
        self.assertEqual(body, self.FILE[:2])

    async def test_open_ended_range_crosses_the_seam(self) -> None:
        response, body, _ = await self._serve("bytes=1000000-")
        self.assertEqual(response.status_code, 206)
        self.assertEqual(body, self.FILE[1_000_000:])

    async def test_dead_full_url_is_refreshed_and_the_seam_holds(self) -> None:
        """googlevideo intermittently issues URLs that 403 past 1 MiB. The
        stitched response must re-extract and continue at the exact byte."""
        from app.routers import catalog

        data = self.FILE

        def handler(request: httpx.Request) -> httpx.Response:
            first, last = stream_stitch.parse_range(request.headers.get("range"), len(data))
            if request.url.host == "bridge.example":
                last = min(last, youtube_fast.BRIDGE_LIMIT - 1)
            elif "dead" in str(request.url):
                return httpx.Response(403)
            return httpx.Response(206, content=data[first:last + 1])

        loop = asyncio.get_running_loop()
        job = playback_resolver.Job(
            key="spotify:t1", track=_track(), prio=ytdlp.PriorityRef(ytdlp.Priority.FOREGROUND),
            pick=loop.create_future(), full=loop.create_future(),
        )
        job.pick.set_result(ytdlp.Pick("vid", True, [_cand("vid")]))
        bridge = youtube_fast.Bridge("vid", "https://bridge.example/a", len(data), 129, "mp4a", 300, time.monotonic())

        async def finish_with_a_dead_url():
            await asyncio.sleep(0.05)
            job.full.set_result(_resolved("vid", url=f"https://full.example/dead?clen={len(data)}"))

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        fresh = _resolved("vid", url=f"https://full.example/alive?clen={len(data)}")
        extract = mock.AsyncMock(return_value=fresh)
        with (
            mock.patch.object(youtube_fast, "bridge", mock.AsyncMock(return_value=bridge)),
            mock.patch.object(catalog.http_client, "get_client", lambda: client),
            mock.patch.object(ytdlp, "extract", extract),
            mock.patch.object(catalog, "_write_cache", lambda _r: None),
            mock.patch.object(ytdlp, "remember", lambda _r: None),
        ):
            asyncio.create_task(finish_with_a_dead_url())
            response = await catalog._bridged_stream("spotify:t1", job, None)
            body = await _collect(response.body_iterator)
        await client.aclose()
        self.assertEqual(body, data)
        extract.assert_awaited_once_with("spotify:t1", "vid")  # same video, once

    async def test_different_video_aborts_rather_than_splicing(self) -> None:
        _, body, error = await self._serve(None, full_video="other")
        self.assertIsInstance(error, stream_stitch.StitchMismatch)
        self.assertEqual(body, self.FILE[: youtube_fast.BRIDGE_LIMIT])

    async def test_different_length_aborts(self) -> None:
        _, _, error = await self._serve(None, full_clen=123)
        self.assertIsInstance(error, stream_stitch.StitchMismatch)

    async def test_range_past_the_bridge_takes_the_ordinary_path(self) -> None:
        from app.routers import catalog

        loop = asyncio.get_running_loop()
        job = playback_resolver.Job(
            key="k", track=_track(), prio=ytdlp.PriorityRef(ytdlp.Priority.FOREGROUND),
            pick=loop.create_future(), full=loop.create_future(),
        )
        job.pick.set_result(ytdlp.Pick("vid", True, [_cand("vid")]))
        bridge = youtube_fast.Bridge("vid", "u", len(self.FILE), 129, "mp4a", 300, time.monotonic())
        with mock.patch.object(youtube_fast, "bridge", mock.AsyncMock(return_value=bridge)):
            self.assertIsNone(await catalog._bridged_stream("k", job, "bytes=2000000-"))


if __name__ == "__main__":
    unittest.main()


class StreamVersionGuardTest(unittest.TestCase):
    """One URL, one file. The version-picker loop (2026-09-28) came from
    serving a different video under a URL a media element had half-read."""

    def test_a_url_naming_another_version_is_refused(self) -> None:
        from fastapi import HTTPException

        from app.routers.catalog import _stale_version

        with self.assertRaises(HTTPException) as ctx:
            _stale_version("spotify:t", "LjhCEhWiKXk", "u7XjPmN-tHw")
        self.assertEqual(ctx.exception.status_code, 409)

    def test_matching_or_unversioned_urls_are_served(self) -> None:
        from app.routers.catalog import _stale_version

        _stale_version("spotify:t", "u7XjPmN-tHw", "u7XjPmN-tHw")
        _stale_version("spotify:t", None, "u7XjPmN-tHw")  # first play: no version yet
        _stale_version("spotify:t", "u7XjPmN-tHw", None)  # preview fallback has no video
