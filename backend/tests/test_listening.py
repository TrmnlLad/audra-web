"""Play-through telemetry derived from device heartbeats.

`recently_played` records what was tapped; `listen_sessions` records what was
heard. Every crediting rule in `crud.record_listen_beat` is pinned here
against an in-memory SQLite database, with the clock passed in explicitly so
wall-time comparisons are exact.
"""
from __future__ import annotations

import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import crud, models
from app.database import Base

T0 = datetime(2026, 9, 22, 12, 0, 0, tzinfo=timezone.utc)
TRACK = "spotify:t1"
DEVICE = "device-aaaaaaaa"
PROFILE = 1


def _memory_sessionmaker() -> sessionmaker:
    # One shared in-memory connection: the router opens its own Session per
    # call, and without StaticPool each would see a different empty database.
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


class _ListenTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.Session = _memory_sessionmaker()
        self.db = self.Session()
        # Profile first: `Device` has no relationship to `Profile`, so the unit
        # of work will not order the inserts and FK enforcement is on.
        self.db.add(
            models.Profile(id=PROFILE, username="u", display_name="U", accent_color="#000")
        )
        self.db.commit()
        self.db.add(models.Device(id=DEVICE, profile_id=PROFILE, name="Mac", kind="laptop"))
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()

    def beat(
        self,
        *,
        at_sec: float,
        position_sec: float,
        playing: bool = True,
        track: str | None = TRACK,
        duration_sec: int = 200,
        device: str = DEVICE,
    ):
        return crud.record_listen_beat(
            self.db,
            device_id=device,
            profile_id=PROFILE,
            track_id=track,
            is_playing=playing,
            position_ms=int(position_sec * 1000),
            duration_ms=duration_sec * 1000,
            track_title="Song",
            track_artist="Artist",
            now=T0 + timedelta(seconds=at_sec),
        )

    def sessions(self) -> list[models.ListenSession]:
        return list(
            self.db.query(models.ListenSession).order_by(models.ListenSession.id).all()
        )


class CreditingRulesTest(_ListenTestBase):
    def test_straight_play_credits_about_wall_time(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        for i in range(1, 17):  # 2.5s ticks, 40s of playback
            self.beat(at_sec=2.5 * i, position_sec=2.5 * i)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 40_000)
        self.assertEqual(s.max_position_ms, 40_000)
        self.assertFalse(s.completed)

    def test_seek_forward_advances_max_but_credits_nothing(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=2.5, position_sec=2.5)
        # Jumped a minute ahead in under a second.
        self.beat(at_sec=3, position_sec=62.5)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 2_500)
        self.assertEqual(s.max_position_ms, 62_500)
        # Playback continues from the new spot and is credited again.
        self.beat(at_sec=5.5, position_sec=65)
        self.assertEqual(s.heard_ms, 5_000)

    def test_seek_back_credits_nothing_and_reduces_nothing(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=10, position_sec=10)
        self.beat(at_sec=10.5, position_sec=2)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 10_000)
        self.assertEqual(s.max_position_ms, 10_000)
        # Replaying the same stretch counts again: it was heard again.
        self.beat(at_sec=13, position_sec=4.5)
        self.assertEqual(s.heard_ms, 12_500)

    def test_pause_credits_nothing(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=5, position_sec=5)
        # The pause beat itself credits the stretch played up to the pause.
        self.beat(at_sec=5.2, position_sec=5.2, playing=False)
        self.beat(at_sec=65, position_sec=5.2, playing=False)  # idle beat while paused
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 5_200)
        # Resume beat (the client reports the state change at once), then play.
        self.beat(at_sec=65.5, position_sec=5.2)
        self.assertEqual(s.heard_ms, 5_200)
        self.beat(at_sec=70.5, position_sec=10.2)
        self.assertEqual(s.heard_ms, 10_200)

    def test_seek_while_paused_is_not_credited_on_resume(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=5, position_sec=5)
        self.beat(at_sec=5.2, position_sec=5.2, playing=False)
        self.beat(at_sec=20, position_sec=120, playing=False)  # scrubbed while paused
        self.beat(at_sec=20.5, position_sec=120)  # resumed there
        self.beat(at_sec=22.5, position_sec=122)  # played two seconds from there
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 7_200)
        self.assertEqual(s.max_position_ms, 122_000)

    def test_track_change_closes_and_opens(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=30, position_sec=30)
        self.beat(at_sec=31, position_sec=0, track="spotify:t2")
        first, second = self.sessions()
        self.assertIsNotNone(first.ended_at)
        self.assertEqual(first.heard_ms, 30_000)
        self.assertIsNone(second.ended_at)
        self.assertEqual(second.track_id, "spotify:t2")
        self.assertEqual(second.heard_ms, 0)

    def test_paused_beat_from_a_second_source_does_not_split_a_playing_session(self) -> None:
        # A stale tab paused on another track shares this device id.
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=10, position_sec=10)
        self.beat(at_sec=11, position_sec=3.9, playing=False, track="spotify:stale")
        self.beat(at_sec=20, position_sec=20)
        self.beat(at_sec=31, position_sec=3.9, playing=False, track="spotify:stale")
        self.beat(at_sec=40, position_sec=40)
        (s,) = self.sessions()
        self.assertEqual(s.track_id, TRACK)
        self.assertIsNone(s.ended_at)
        self.assertEqual(s.heard_ms, 40_000)

    def test_paused_beat_never_opens_a_session(self) -> None:
        self.assertIsNone(self.beat(at_sec=0, position_sec=3.9, playing=False))
        self.assertIsNone(self.beat(at_sec=30, position_sec=3.9, playing=False))
        self.assertEqual(self.sessions(), [])
        self.beat(at_sec=31, position_sec=3.9)  # pressed play
        self.beat(at_sec=41, position_sec=13.9)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 10_000)

    def test_switching_tracks_while_paused_still_closes_the_old_session(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=10, position_sec=10, playing=False)  # paused
        self.beat(at_sec=12, position_sec=0, playing=False, track="spotify:t2")
        (s,) = self.sessions()
        self.assertIsNotNone(s.ended_at)

    def test_null_track_closes_open_session(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.assertIsNone(self.beat(at_sec=5, position_sec=0, track=None, playing=False))
        (s,) = self.sessions()
        self.assertIsNotNone(s.ended_at)

    def test_suspended_tab_gap_credits_only_the_delta(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=2.5, position_sec=2.5)
        # Tab suspended for a minute; audio only advanced three seconds.
        self.beat(at_sec=62.5, position_sec=5.5)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 5_500)

    def test_long_silence_ends_the_session_at_its_last_beat(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        self.beat(at_sec=10, position_sec=10)
        gap = crud.DEVICE_ONLINE_WINDOW_SEC * 2 + 5
        # Device vanished, then came back mid-song: that is a new session.
        self.beat(at_sec=10 + gap, position_sec=10 + gap)
        old, new = self.sessions()
        self.assertEqual(old.ended_at.replace(tzinfo=timezone.utc), T0 + timedelta(seconds=10))
        self.assertEqual(old.heard_ms, 10_000)
        self.assertEqual(new.heard_ms, 0)

    def test_ended_beat_sets_completed(self) -> None:
        self.beat(at_sec=0, position_sec=0, duration_sec=100)
        for i in range(1, 35):  # 85s of a 100s track: short of the 90% mark
            self.beat(at_sec=2.5 * i, position_sec=2.5 * i, duration_sec=100)
        (s,) = self.sessions()
        self.assertFalse(s.completed)
        # The forced beat from `onEnded`: position == duration.
        self.beat(at_sec=100, position_sec=100, duration_sec=100)
        self.assertTrue(s.completed)
        self.assertEqual(s.max_position_ms, 100_000)

    def test_forward_delta_larger_than_wall_time_is_a_seek(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        # 15s idle tick, but the position moved 30s: not credible.
        self.beat(at_sec=15, position_sec=30)
        (s,) = self.sessions()
        self.assertEqual(s.heard_ms, 0)
        self.assertEqual(s.max_position_ms, 30_000)

    def test_duration_is_learned_from_a_later_beat(self) -> None:
        self.beat(at_sec=0, position_sec=0, duration_sec=0)
        self.beat(at_sec=2.5, position_sec=2.5, duration_sec=237)
        (s,) = self.sessions()
        self.assertEqual(s.duration_ms, 237_000)

    def test_one_open_session_per_device_is_enforced_by_the_index(self) -> None:
        from sqlalchemy.exc import IntegrityError

        self.beat(at_sec=0, position_sec=0)
        self.db.add(
            models.ListenSession(
                profile_id=PROFILE, device_id=DEVICE, track_id="spotify:t9",
                started_at=T0, last_beat_at=T0,
            )
        )
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()


class HeartbeatResilienceTest(unittest.IsolatedAsyncioTestCase):
    """Telemetry must never cost a device its heartbeat."""

    def setUp(self) -> None:
        self.Session = _memory_sessionmaker()
        db = self.Session()
        db.add(models.Profile(id=PROFILE, username="u", display_name="U", accent_color="#000"))
        db.commit()
        db.add(models.Device(id=DEVICE, profile_id=PROFILE, name="Mac", kind="laptop"))
        db.commit()
        db.close()

    def _payload(self, **kw):
        from app.schemas import DeviceHeartbeat

        base = dict(
            device_id=DEVICE, profile_id=PROFILE, is_playing=True, track_id=TRACK,
            track_title="Song", track_artist="Artist", position_sec=10,
            position_ms=10_000, duration_sec=200, volume=80, last_command_id=0,
        )
        base.update(kw)
        return DeviceHeartbeat(**base)

    async def test_a_telemetry_exception_does_not_break_the_heartbeat(self) -> None:
        from app.routers import devices as mod

        def boom(*_a, **_k):
            raise RuntimeError("telemetry exploded")

        with (
            mock.patch.object(mod, "SessionLocal", self.Session),
            mock.patch.object(crud, "record_listen_beat", boom),
            self.assertLogs("app.routers.devices", level="WARNING") as logs,
        ):
            devices = await mod.heartbeat(self._payload())
        self.assertEqual([d.id for d in devices], [DEVICE])
        self.assertEqual(devices[0].position_sec, 10)  # touch_device still ran
        self.assertTrue(any("telemetry skipped" in line for line in logs.output))

    async def test_a_beat_writes_a_session_through_the_router(self) -> None:
        from app.routers import devices as mod

        with mock.patch.object(mod, "SessionLocal", self.Session):
            await mod.heartbeat(self._payload(position_sec=0, position_ms=0))
            # Real clock here: one second of position within the slack window.
            await mod.heartbeat(self._payload(position_sec=1, position_ms=1_000))
        db = self.Session()
        try:
            (s,) = db.query(models.ListenSession).all()
            self.assertEqual(s.track_id, TRACK)
            self.assertEqual(s.heard_ms, 1_000)
            self.assertEqual(s.track_title, "Song")
        finally:
            db.close()

    async def test_fingerprint_ignores_telemetry(self) -> None:
        """Watchers are woken by the fingerprint; a telemetry write must not
        change it, or every beat would re-render every other screen."""
        from app.routers import devices as mod

        with mock.patch.object(mod, "SessionLocal", self.Session):
            await mod.heartbeat(self._payload())
            before = mod._fingerprint(mod._snapshot(PROFILE).devices)
            # Same reported state, another beat → another telemetry write.
            await mod.heartbeat(self._payload())
            after = mod._fingerprint(mod._snapshot(PROFILE).devices)
        self.assertEqual(before, after)


class AggregationTest(_ListenTestBase):
    def test_tracks_and_summary(self) -> None:
        from app.routers.listening import aggregate_summary, aggregate_tracks

        # Two full listens of t1 and one abandoned t2 on a second device.
        self.db.add(models.Device(id="device-bbbbbbbb", profile_id=PROFILE, name="Phone", kind="phone"))
        self.db.commit()
        self.beat(at_sec=0, position_sec=0, duration_sec=100)
        for i in range(1, 41):
            self.beat(at_sec=2.5 * i, position_sec=2.5 * i, duration_sec=100)
        self.beat(at_sec=101, position_sec=0, track="spotify:t2", duration_sec=100)
        self.beat(at_sec=111, position_sec=10, track="spotify:t2", duration_sec=100)
        self.beat(at_sec=200, position_sec=0, duration_sec=100, device="device-bbbbbbbb")
        for i in range(1, 41):
            self.beat(at_sec=200 + 2.5 * i, position_sec=2.5 * i, duration_sec=100, device="device-bbbbbbbb")

        rows = crud.list_listen_sessions_since(self.db, PROFILE, T0 - timedelta(days=1))
        stats = aggregate_tracks(rows, limit=10)
        by_id = {s.track_id: s for s in stats}
        self.assertEqual(by_id[TRACK].plays, 2)
        self.assertEqual(by_id[TRACK].completions, 2)
        self.assertEqual(by_id[TRACK].heard_sec, 200)
        self.assertEqual(by_id[TRACK].avg_completion_pct, 100)
        self.assertEqual(by_id["spotify:t2"].plays, 1)
        self.assertEqual(by_id["spotify:t2"].completions, 0)
        self.assertEqual(by_id["spotify:t2"].avg_completion_pct, 10)
        # Most recently heard first.
        self.assertEqual(stats[0].track_id, TRACK)

        summary = aggregate_summary(rows)
        self.assertEqual(summary.sessions, 3)
        self.assertEqual(summary.completions, 2)
        self.assertEqual(summary.distinct_tracks, 2)
        self.assertEqual(summary.heard_sec, 210)

    def test_window_excludes_old_sessions(self) -> None:
        self.beat(at_sec=0, position_sec=0)
        rows = crud.list_listen_sessions_since(self.db, PROFILE, T0 + timedelta(days=1))
        self.assertEqual(rows, [])


if __name__ == "__main__":
    unittest.main()
