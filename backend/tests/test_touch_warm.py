"""Touch-down warming must never compete with the song the listener tapped.

Regression (2026-10-06, an Android listener): every finger landing on a row,
including the first touch of every scroll, went through `stream-info`, which
treats the request as a new tap: a foreground resolve plus `claim_foreground`,
which demotes whatever that profile was really waiting on. Scrolling search
results while a song resolved pushed the song to the back of the queue.

`POST /playback/warm/{id}` is the touch path: a prefetch-priority guess,
superseded by the next touch, that never claims the foreground.
"""
from __future__ import annotations

import asyncio
import unittest
from unittest import mock

from app.routers import catalog
from app.schemas import Track
from app.services import playback_resolver, ytdlp


def _job(key: str, prio: ytdlp.Priority = ytdlp.Priority.FOREGROUND) -> playback_resolver.Job:
    loop = asyncio.get_running_loop()
    return playback_resolver.Job(
        key=key,
        track=Track(id=key, title="t", artist="a"),
        prio=ytdlp.PriorityRef(prio),
        pick=loop.create_future(),
        full=loop.create_future(),
    )


class TouchWarmTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        playback_resolver._fg_by_profile.clear()
        self.started: list[dict] = []

        def fake_start(track, *, priority=ytdlp.Priority.FOREGROUND, seed=None, batch=None, **_):
            self.started.append({"id": track.id, "priority": priority, "batch": batch})
            job = _job(track.id, priority)
            job.batch = batch
            playback_resolver._jobs[job.key] = job
            return job

        self.jobs_backup = dict(playback_resolver._jobs)
        playback_resolver._jobs.clear()
        for patch in (
            mock.patch.object(playback_resolver, "start", side_effect=fake_start),
            mock.patch.object(playback_resolver, "_is_fresh", return_value=False),
            mock.patch.object(
                playback_resolver,
                "hint",
                side_effect=lambda tid: Track(id=tid, title="Song", artist="Artist")
                if tid != "spotify:unknown"
                else None,
            ),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self._restore_jobs)

    def _restore_jobs(self) -> None:
        playback_resolver._jobs.clear()
        playback_resolver._jobs.update(self.jobs_backup)
        playback_resolver._fg_by_profile.clear()

    async def test_touch_never_demotes_the_song_being_tapped(self) -> None:
        tapped = _job("spotify:tapped")
        tapped.upgrade()
        playback_resolver._jobs[tapped.key] = tapped
        playback_resolver.claim_foreground(18, tapped)

        # The listener scrolls the results while it resolves: three touches.
        for track_id in ("spotify:a", "spotify:b", "spotify:c"):
            await catalog.warm(track_id, profile_id=18)

        self.assertEqual(tapped.prio.value, ytdlp.Priority.FOREGROUND)
        self.assertIs(playback_resolver._fg_by_profile[18], tapped)

    async def test_touch_warms_at_prefetch_priority_in_a_per_profile_batch(self) -> None:
        result = await catalog.warm("spotify:a", profile_id=18)
        self.assertEqual(result, {"scheduled": 1})
        self.assertEqual(
            self.started,
            [{"id": "spotify:a", "priority": ytdlp.Priority.PREFETCH, "batch": "touch:18"}],
        )

    async def test_a_newer_touch_supersedes_an_unstarted_older_one(self) -> None:
        await catalog.warm("spotify:a", profile_id=18)
        older = playback_resolver._jobs["spotify:a"]
        older.task = mock.Mock()
        older.admitted = False
        await catalog.warm("spotify:b", profile_id=18)
        older.task.cancel.assert_called_once()

    async def test_other_profiles_touches_do_not_cancel_mine(self) -> None:
        await catalog.warm("spotify:a", profile_id=18)
        mine = playback_resolver._jobs["spotify:a"]
        mine.task = mock.Mock()
        mine.admitted = False
        await catalog.warm("spotify:b", profile_id=3)
        mine.task.cancel.assert_not_called()

    async def test_unknown_rows_are_not_warmed(self) -> None:
        self.assertEqual(await catalog.warm("spotify:unknown", profile_id=18), {"scheduled": 0})
        self.assertEqual(self.started, [])

    async def test_the_tap_upgrades_the_warmed_job(self) -> None:
        await catalog.warm("spotify:a", profile_id=18)
        job = playback_resolver._jobs["spotify:a"]
        self.assertEqual(job.prio.value, ytdlp.Priority.PREFETCH)
        # stream-info for the tap finds the running job and upgrades it in place.
        with mock.patch.object(ytdlp, "foreground_started"):
            _, tapped = await catalog._start_resolution("spotify:a", profile_id=18, source=None)
        self.assertIs(tapped, job)
        self.assertEqual(job.prio.value, ytdlp.Priority.FOREGROUND)
        self.assertIs(playback_resolver._fg_by_profile[18], job)
