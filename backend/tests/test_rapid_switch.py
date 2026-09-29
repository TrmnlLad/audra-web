"""Rapid-fire track switching must not degrade playback.

The incident (2026-09-24): a listener skipping quickly through songs filled the
fast path's single connection pool with the resolves of songs already skipped
past. Three `PoolTimeout`s opened the breaker for ten minutes and every cold
track fell back to the 10–25 s yt-dlp path; the only three foreground slots were
meanwhile held by abandoned taps.
"""
from __future__ import annotations

import asyncio
import time
import unittest
from unittest import mock

import httpx

from app.schemas import Track
from app.services import playback_resolver, youtube_fast, ytdlp


class BreakerClassificationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.breaker = youtube_fast._Breaker("test")

    def test_transient_failures_open_only_briefly(self) -> None:
        for _ in range(youtube_fast._Breaker.THRESHOLD):
            self.breaker.failure("ReadTimeout", transient=True)
        self.assertFalse(self.breaker.allow())
        remaining = self.breaker.open_until - time.monotonic()
        self.assertLessEqual(remaining, youtube_fast._Breaker.TRANSIENT_COOLDOWN_SEC + 0.1)

    def test_structural_failures_open_for_the_long_cooldown(self) -> None:
        for _ in range(youtube_fast._Breaker.THRESHOLD):
            self.breaker.failure("http 500")
        remaining = self.breaker.open_until - time.monotonic()
        self.assertGreater(remaining, youtube_fast._Breaker.TRANSIENT_COOLDOWN_SEC)

    def test_a_failure_after_the_cooldown_reopens(self) -> None:
        """It used to open only when the count hit the threshold *exactly*, so
        after the first cooldown it could never open again."""
        for _ in range(youtube_fast._Breaker.THRESHOLD):
            self.breaker.failure("http 500")
        self.breaker.open_until = 0  # cooldown lapsed
        self.assertTrue(self.breaker.allow())
        self.breaker.failure("http 500")
        self.assertFalse(self.breaker.allow())

    async def test_pool_timeout_never_counts_against_the_path(self) -> None:
        class Saturated:
            is_closed = False

            async def post(self, *a, **k):
                raise httpx.PoolTimeout("pool full")

        with mock.patch.object(youtube_fast, "search_breaker", self.breaker), \
                mock.patch.object(youtube_fast, "_get_client", lambda *a: Saturated()), \
                mock.patch.object(ytdlp, "throttle", mock.AsyncMock()), \
                mock.patch.object(ytdlp, "bot_blocked", lambda: False):
            for _ in range(10):
                self.assertIsNone(await youtube_fast.search("song"))
        self.assertTrue(self.breaker.allow())
        self.assertEqual((self.breaker.failures, self.breaker.transient_failures), (0, 0))


class LaneTest(unittest.TestCase):
    """A tap and a guess never share a connection pool."""

    def test_foreground_and_speculative_lanes(self) -> None:
        token = ytdlp.current_priority.set(ytdlp.PriorityRef(ytdlp.Priority.FOREGROUND))
        try:
            self.assertEqual(youtube_fast._lane(), "fg")
        finally:
            ytdlp.current_priority.reset(token)
        for prio in (ytdlp.Priority.PREFETCH, ytdlp.Priority.BACKGROUND):
            token = ytdlp.current_priority.set(ytdlp.PriorityRef(prio))
            try:
                self.assertEqual(youtube_fast._lane(), "bg")
            finally:
                ytdlp.current_priority.reset(token)
        # Outside any job (a stream request's bridge) it is someone's tap.
        self.assertEqual(youtube_fast._lane(), "fg")

    def test_lanes_are_separate_pools(self) -> None:
        async def run():
            fg, bg = youtube_fast._get_client("fg"), youtube_fast._get_client("bg")
            self.assertIsNot(fg, bg)
            await youtube_fast.aclose()

        asyncio.run(run())


def _job(key: str) -> playback_resolver.Job:
    loop = asyncio.get_running_loop()
    return playback_resolver.Job(
        key=key,
        track=Track(id=key, title="t", artist="a"),
        prio=ytdlp.PriorityRef(ytdlp.Priority.FOREGROUND),
        pick=loop.create_future(),
        full=loop.create_future(),
    )


class NewestTapWinsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        playback_resolver._fg_by_profile.clear()

    async def test_a_newer_tap_demotes_the_skipped_song(self) -> None:
        a, b = _job("spotify:a"), _job("spotify:b")
        a.upgrade()
        playback_resolver.claim_foreground(7, a)
        playback_resolver.claim_foreground(7, b)
        self.assertEqual(a.prio.value, ytdlp.Priority.PREFETCH)
        self.assertFalse(a.fg_counted)
        self.assertEqual(b.prio.value, ytdlp.Priority.FOREGROUND)

    async def test_a_demoted_job_hands_back_its_slot(self) -> None:
        a = _job("spotify:held")
        await ytdlp._resolve_semaphore.acquire()
        a._held = ytdlp._resolve_semaphore  # type: ignore[attr-defined]
        before = ytdlp._resolve_semaphore._value
        a.demote()
        self.assertEqual(ytdlp._resolve_semaphore._value, before + 1)
        self.assertIsNone(a._held)  # type: ignore[attr-defined]

    async def test_another_listener_keeps_a_shared_job_urgent(self) -> None:
        shared, other = _job("spotify:shared"), _job("spotify:other")
        playback_resolver.claim_foreground(1, shared)
        playback_resolver.claim_foreground(2, shared)
        playback_resolver.claim_foreground(1, other)
        self.assertEqual(shared.prio.value, ytdlp.Priority.FOREGROUND)

    async def test_a_finished_job_is_left_alone(self) -> None:
        done, nxt = _job("spotify:done"), _job("spotify:next")
        done.full.set_result(None)
        playback_resolver.claim_foreground(3, done)
        playback_resolver.claim_foreground(3, nxt)
        self.assertEqual(done.prio.value, ytdlp.Priority.FOREGROUND)

    async def test_the_last_of_ten_taps_is_admitted_while_skipped_taps_wait(self) -> None:
        """Three slots, ten taps: the one the listener landed on must not queue."""
        sem = asyncio.Semaphore(3)
        with mock.patch.object(ytdlp, "_resolve_semaphore", sem):
            held = [_job(f"spotify:h{i}") for i in range(3)]
            for j in held:
                await playback_resolver._admit(j)
            waiting = [_job(f"spotify:w{i}") for i in range(6)]
            tasks = [asyncio.create_task(playback_resolver._admit(j)) for j in waiting]
            await asyncio.sleep(0.05)
            last = _job("spotify:landed")
            for j in held + waiting:
                playback_resolver.claim_foreground(9, j)
            playback_resolver.claim_foreground(9, last)
            await asyncio.wait_for(playback_resolver._admit(last), timeout=1.0)
            self.assertIs(last._held, sem)  # type: ignore[attr-defined]
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


if __name__ == "__main__":
    unittest.main()
