"""An age-restricted video must not look like YouTube blocking the server.

Regression (2026-10-07): YouTube words both its anti-bot wall and its per-video
age gate as "Sign in to confirm…". The bot detector matched the shared
prefix, so one age-gated music video in someone's search results tripped the
server-wide anti-bot cooldown for 30s. That switches off the instant-start fast
path and spaces every extraction 2s apart, for every listener, and wastes a
3s back-off and a retry on a video that can never play. The fast path's
bridge also counted the age gate's LOGIN_REQUIRED as the client breaking.

Error texts are copied from the production log of that day.
"""
from __future__ import annotations

import unittest
from unittest import mock

from app.services import youtube_fast, ytdlp

AGE_GATE_YTDLP = (
    "ERROR: [youtube] HxilwT1sKSo: Sign in to confirm your age. Use --cookies-from-browser "
    "or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ"
)
BOT_WALL_YTDLP = (
    "ERROR: [youtube] abc123: Sign in to confirm you’re not a bot. Use --cookies-from-browser "
    "or --cookies for the authentication."
)


class ClassificationTest(unittest.TestCase):
    def test_bot_wall_is_a_bot_block(self) -> None:
        for text in (
            BOT_WALL_YTDLP,
            "Sign in to confirm you're not a bot",
            "Sign in to confirm you’re not a bot",
        ):
            self.assertTrue(ytdlp.is_bot_block_text(text), text)

    def test_age_gate_is_not_a_bot_block(self) -> None:
        for text in (
            AGE_GATE_YTDLP,
            "Sign in to confirm your age",
            "This video may be inappropriate for some users.",
            "Age-restricted video",
        ):
            self.assertFalse(ytdlp.is_bot_block_text(text), text)
            self.assertTrue(ytdlp.is_age_gate_text(text), text)

    def test_ordinary_failures_are_neither(self) -> None:
        text = "ERROR: [youtube] q7BmlOUk-II: This video is not available"
        self.assertFalse(ytdlp.is_bot_block_text(text))
        self.assertFalse(ytdlp.is_age_gate_text(text))


class ResolveVideoTest(unittest.IsolatedAsyncioTestCase):
    async def _resolve(self, stderr: str):
        extract = mock.AsyncMock(return_value=(1, b"", stderr.encode()))
        with (
            mock.patch.object(ytdlp, "_extract_once", extract),
            mock.patch.object(ytdlp, "_note_bot_block") as noted,
            mock.patch.object(ytdlp.asyncio, "sleep", mock.AsyncMock()) as slept,
        ):
            result = await ytdlp._resolve_video("spotify:t", "vid")
        return result, extract, noted, slept

    async def test_age_gate_fails_fast_without_a_global_cooldown(self) -> None:
        result, extract, noted, slept = await self._resolve(AGE_GATE_YTDLP)
        self.assertIsNone(result)
        noted.assert_not_called()
        slept.assert_not_awaited()
        self.assertEqual(extract.await_count, 1, "no pointless retry of an age-gated video")

    async def test_real_bot_wall_still_backs_off_and_retries(self) -> None:
        result, extract, noted, slept = await self._resolve(BOT_WALL_YTDLP)
        self.assertIsNone(result)
        self.assertGreaterEqual(noted.call_count, 1)
        slept.assert_awaited()
        self.assertEqual(extract.await_count, 2)


class BridgeTest(unittest.IsolatedAsyncioTestCase):
    async def _bridge(self, status: str, reason: str):
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {"playabilityStatus": {"status": status, "reason": reason}}
        client = mock.Mock(post=mock.AsyncMock(return_value=resp))
        with (
            mock.patch.object(youtube_fast, "_get_client", return_value=client),
            mock.patch.object(ytdlp, "throttle", mock.AsyncMock()),
            mock.patch.object(ytdlp, "note_bot_block") as noted,
            mock.patch.object(youtube_fast.bridge_breaker, "failure") as failed,
        ):
            result = await youtube_fast._fetch_bridge("vid")
        return result, noted, failed

    async def test_age_gated_video_does_not_count_against_the_bridge(self) -> None:
        result, noted, failed = await self._bridge("LOGIN_REQUIRED", "Sign in to confirm your age")
        self.assertIsNone(result)
        noted.assert_not_called()
        failed.assert_not_called()

    async def test_bot_wall_on_the_bridge_still_registers(self) -> None:
        result, noted, failed = await self._bridge(
            "LOGIN_REQUIRED", "Sign in to confirm you’re not a bot"
        )
        self.assertIsNone(result)
        noted.assert_called_once()
        failed.assert_called_once()

    async def test_unplayable_region_video_is_not_a_breaker_failure(self) -> None:
        _, noted, failed = await self._bridge("UNPLAYABLE", "The uploader has not made this video available in your country")
        noted.assert_not_called()
        failed.assert_not_called()
