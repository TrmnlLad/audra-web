"""Regression tests for HLS delivery-mode selection and failure semantics.

Two production incidents pinned here:

1. A song "ended" at 40% and auto-advanced: an HLS job that failed mid-download
   emitted VOD+ENDLIST over its partial segment prefix, so the player believed
   the track was simply shorter. A failed job must surface as an ERROR (raise),
   and a failed job must be evicted so a retry builds a fresh one.

2. Stutter on broadband: HLS's live-edge design is only justified on links too
   slow to outrun realtime. /playback/mode must send fast origins down the
   whole-file path and only thin links down HLS.

Stdlib unittest — pytest is not installed in the production venv.
"""
from __future__ import annotations

import asyncio
import unittest
from unittest import mock

from app.services import spotify_hls
from app.services.spotify_hls import HlsJob, _Segment, get_job, playback_mode


def _ready_seg(index: int, duration: float = 10.0) -> _Segment:
    return _Segment(
        index=index,
        start_byte=0,
        end_byte=1,
        nominal_dur=duration,
        duration=duration,
        ready=True,
    )


class PlaybackModeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._ewma = spotify_hls._throughput_ewma_bps
        self._probe = spotify_hls._probe_done
        spotify_hls._probe_done = True  # never hit the network in tests
        self.addCleanup(self._restore)

    def _restore(self) -> None:
        spotify_hls._throughput_ewma_bps = self._ewma
        spotify_hls._probe_done = self._probe

    def test_fast_link_selects_file(self) -> None:
        spotify_hls._throughput_ewma_bps = 5_000_000.0
        self.assertEqual(asyncio.run(playback_mode())["mode"], "file")

    def test_thin_link_selects_hls(self) -> None:
        spotify_hls._throughput_ewma_bps = 45_000.0
        self.assertEqual(asyncio.run(playback_mode())["mode"], "hls")

    def test_threshold_boundary(self) -> None:
        spotify_hls._throughput_ewma_bps = spotify_hls._FILE_MODE_MIN_BPS
        self.assertEqual(asyncio.run(playback_mode())["mode"], "file")
        spotify_hls._throughput_ewma_bps = spotify_hls._FILE_MODE_MIN_BPS - 1
        self.assertEqual(asyncio.run(playback_mode())["mode"], "hls")


class FailedJobPlaylistTest(unittest.TestCase):
    def _job(self) -> HlsJob:
        job = HlsJob(1, "trackid", "160")
        job._started = True  # neuter ensure_started's network task
        return job

    def test_failed_job_raises_even_with_partial_segments(self) -> None:
        """Mid-download death must NOT truncate the song to its ready prefix."""
        job = self._job()
        job.segments = [_ready_seg(0), _ready_seg(1)]
        job.failed = RuntimeError("CDN died at 40%")
        job.complete = True
        with self.assertRaises(RuntimeError):
            asyncio.run(job.media_playlist())

    def test_completed_job_emits_endlist(self) -> None:
        job = self._job()
        job.segments = [_ready_seg(0), _ready_seg(1)]
        job.complete = True
        playlist = asyncio.run(job.media_playlist())
        self.assertIn("#EXT-X-ENDLIST", playlist)
        self.assertIn("#EXT-X-PLAYLIST-TYPE:VOD", playlist)
        self.assertEqual(playlist.count("#EXTINF"), 2)

    def test_growing_job_is_event_without_endlist(self) -> None:
        job = self._job()
        job.segments = [_ready_seg(0)]
        job.complete = False
        playlist = asyncio.run(job.media_playlist())
        self.assertNotIn("#EXT-X-ENDLIST", playlist)
        self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", playlist)


class FailedJobEvictionTest(unittest.TestCase):
    def setUp(self) -> None:
        spotify_hls._jobs.clear()
        self.addCleanup(spotify_hls._jobs.clear)
        patcher = mock.patch.object(
            HlsJob, "ensure_started", new=mock.AsyncMock()
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_failed_job_is_replaced_on_next_access(self) -> None:
        dead = HlsJob(1, "abc", "160")
        dead.failed = RuntimeError("boom")
        dead.complete = True
        spotify_hls._jobs[(1, "abc", "160")] = dead

        fresh = asyncio.run(get_job(1, "abc", "160"))
        self.assertIsNot(fresh, dead)
        self.assertIsNone(fresh.failed)

    def test_healthy_job_is_reused(self) -> None:
        job = asyncio.run(get_job(1, "abc", "160"))
        again = asyncio.run(get_job(1, "abc", "160"))
        self.assertIs(again, job)


if __name__ == "__main__":
    unittest.main()
