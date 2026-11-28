"""Tests for multi-device sessions and playback handoff."""
from __future__ import annotations

import asyncio
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from app import crud, models


class _Row:
    def __init__(self, last_seen):
        self.last_seen = last_seen


class OnlineWindowTest(unittest.TestCase):
    """A device is online only if it beat recently — but the window is generous
    enough that one dropped request does not blink it out of the picker."""

    def test_fresh_heartbeat_is_online(self) -> None:
        row = _Row(datetime.now(timezone.utc))
        self.assertTrue(crud.device_is_online(row))

    def test_within_window_is_online(self) -> None:
        row = _Row(datetime.now(timezone.utc) - timedelta(seconds=30))
        self.assertTrue(crud.device_is_online(row))

    def test_beyond_window_is_offline(self) -> None:
        row = _Row(datetime.now(timezone.utc) - timedelta(seconds=120))
        self.assertFalse(crud.device_is_online(row))

    def test_naive_timestamp_is_treated_as_utc(self) -> None:
        # SQLite hands back naive datetimes; comparing them to an aware "now"
        # would raise, which would take out the whole device list.
        row = _Row(datetime.now(timezone.utc).replace(tzinfo=None))
        self.assertTrue(crud.device_is_online(row))

    def test_missing_timestamp_is_offline(self) -> None:
        self.assertFalse(crud.device_is_online(_Row(None)))

    def test_window_is_longer_than_the_client_beat(self) -> None:
        # Client beats every 15s; the window must tolerate at least one miss.
        self.assertGreaterEqual(crud.DEVICE_ONLINE_WINDOW_SEC, 30)


class TransferCapTest(unittest.TestCase):
    """A handoff carries the queue; it must stay a reasonable payload."""

    @staticmethod
    def _window(tracks, idx):
        from app.routers.devices import _MAX_TRANSFER_TRACKS

        start = max(0, min(idx, len(tracks) - 1))
        return tracks[start : start + _MAX_TRANSFER_TRACKS]

    def test_window_starts_at_the_playing_track(self) -> None:
        """The current track must survive the trim — truncating from the top
        would hand over a queue that starts somewhere else entirely."""
        tracks = [{"id": f"t{i}"} for i in range(200)]
        self.assertEqual(self._window(tracks, 150)[0]["id"], "t150")
        self.assertEqual(self._window(tracks, 0)[0]["id"], "t0")

    def test_window_never_exceeds_the_cap(self) -> None:
        from app.routers.devices import _MAX_TRANSFER_TRACKS

        tracks = [{"id": f"t{i}"} for i in range(200)]
        self.assertEqual(len(self._window(tracks, 0)), _MAX_TRANSFER_TRACKS)
        # Near the end there is simply less left, which is correct: everything
        # from the current track forward.
        self.assertEqual(len(self._window(tracks, 190)), 10)


class CommandModelTest(unittest.TestCase):
    def test_command_table_names(self) -> None:
        self.assertEqual(models.Device.__tablename__, "devices")
        self.assertEqual(models.DeviceCommand.__tablename__, "device_commands")


if __name__ == "__main__":
    unittest.main()


class _FakeDevice:
    """Stand-in for an ORM row, so state rules can be tested without a schema."""

    def __init__(self, **kw):
        self.profile_id = 1
        self.is_playing = False
        self.track_id = None
        self.track_title = None
        self.track_artist = None
        self.track_cover = None
        self.position_sec = 0
        self.duration_sec = 0
        self.volume = 100
        self.last_command_id = 0
        self.last_seen = None
        self.__dict__.update(kw)


class _FakeDb:
    def __init__(self, row):
        self._row = row
        self.commits = 0

    def get(self, _model, _pk):
        return self._row

    def commit(self):
        self.commits += 1


class AckMonotonicityTest(unittest.TestCase):
    """The ack counter is what a remote control waits on before believing a
    report. If a stale beat could lower it, the controller would wait forever
    and eventually snap back to the state it had already replaced on screen."""

    def _touch(self, row, last_command_id):
        crud.touch_device(
            _FakeDb(row),
            device_id="d",
            profile_id=1,
            is_playing=True,
            track_id="t",
            track_title="T",
            track_artist="A",
            position_sec=10,
            last_command_id=last_command_id,
        )

    def test_ack_advances(self) -> None:
        row = _FakeDevice(last_command_id=3)
        self._touch(row, 7)
        self.assertEqual(row.last_command_id, 7)

    def test_ack_never_regresses(self) -> None:
        # A beat already in flight when command 7 executed still reports 3.
        row = _FakeDevice(last_command_id=7)
        self._touch(row, 3)
        self.assertEqual(row.last_command_id, 7)

    def test_volume_is_clamped(self) -> None:
        row = _FakeDevice()
        crud.touch_device(
            _FakeDb(row),
            device_id="d",
            profile_id=1,
            is_playing=False,
            track_id=None,
            track_title=None,
            track_artist=None,
            position_sec=0,
            volume=140,
        )
        self.assertEqual(row.volume, 100)


class FingerprintTest(unittest.TestCase):
    """The watch fingerprint decides when other screens are woken. Too eager
    and every device beat wakes everyone; too lazy and a song change never
    reaches the other room."""

    @staticmethod
    def _read(**kw):
        from app.schemas import DeviceRead

        base = dict(
            id="mac",
            name="Mac",
            kind="laptop",
            online=True,
            is_playing=True,
            track_id="t1",
            track_title="Amanda",
            position_sec=30,
            duration_sec=200,
            volume=80,
            last_command_id=0,
        )
        base.update(kw)
        return DeviceRead(**base)

    def _fp(self, *devices):
        from app.routers.devices import _fingerprint

        return _fingerprint(list(devices))

    def test_identical_state_is_identical(self) -> None:
        self.assertEqual(self._fp(self._read()), self._fp(self._read()))

    def test_track_change_is_visible(self) -> None:
        self.assertNotEqual(
            self._fp(self._read()), self._fp(self._read(track_id="t2", track_title="Foreplay"))
        )

    def test_pause_is_visible(self) -> None:
        self.assertNotEqual(self._fp(self._read()), self._fp(self._read(is_playing=False)))

    def test_seek_is_visible(self) -> None:
        self.assertNotEqual(self._fp(self._read()), self._fp(self._read(position_sec=120)))

    def test_going_offline_is_visible(self) -> None:
        # Derived from wall-clock age rather than an event, but it flips once
        # per transition and the picker has to show it.
        self.assertNotEqual(self._fp(self._read()), self._fp(self._read(online=False)))

    def test_ack_is_visible(self) -> None:
        # Without this a controller could never learn its command landed.
        self.assertNotEqual(self._fp(self._read()), self._fp(self._read(last_command_id=4)))


class LongPollTest(unittest.IsolatedAsyncioTestCase):
    """Command delivery is a *long* poll: the request parks on the server and is
    released by the event itself. That is what makes a pause tapped on a phone
    stop the music in the next room now rather than on the next tick."""

    def setUp(self) -> None:
        from app.routers import devices as mod

        # Presence is covered by PresenceTest; here every device is registered.
        patcher = mock.patch.object(mod, "_presence", lambda _id: (1, True))
        patcher.start()
        self.addCleanup(patcher.stop)

    async def test_a_waiting_command_returns_at_once(self) -> None:
        from app.routers import devices as mod
        from app.schemas import DeviceCommandOut

        queued = [DeviceCommandOut(id=1, command="pause", payload=None)]
        with mock.patch.object(mod, "_drain", lambda _id: queued):
            loop = asyncio.get_running_loop()
            started = loop.time()
            out = await mod.poll_commands("d1", wait=20.0)
        self.assertEqual([c.command for c in out], ["pause"])
        # Never parks when there is already something to say.
        self.assertLess(loop.time() - started, 0.5)

    async def test_an_empty_budget_expires_empty_handed(self) -> None:
        from app.routers import devices as mod

        with mock.patch.object(mod, "_drain", lambda _id: []):
            out = await mod.poll_commands("d2", wait=0.2)
        self.assertEqual(out, [])

    async def test_a_command_queued_mid_wait_wakes_the_poll(self) -> None:
        from app.routers import devices as mod
        from app.schemas import DeviceCommandOut

        pending: list[DeviceCommandOut] = []

        def drain(_id):
            out = list(pending)
            pending.clear()
            return out

        async def queue_soon():
            await asyncio.sleep(0.05)
            pending.append(DeviceCommandOut(id=9, command="seek", payload={"position": 61}))
            mod._waiter("d3").set()

        with mock.patch.object(mod, "_drain", drain):
            loop = asyncio.get_running_loop()
            started = loop.time()
            waker = asyncio.create_task(queue_soon())
            out = await mod.poll_commands("d3", wait=20.0)
            await waker
        elapsed = loop.time() - started

        self.assertEqual([c.command for c in out], ["seek"])
        self.assertEqual(out[0].payload, {"position": 61})
        # Comfortably under the backstop re-read interval, which is the proof
        # that the event released it rather than a periodic poll finding it.
        self.assertLess(elapsed, mod._RECHECK_SEC)


class WatchTest(unittest.IsolatedAsyncioTestCase):
    """The same primitive keeps two screens in step: a watcher parks until the
    state it is already showing stops being the current one."""

    @staticmethod
    def _snapshot(fingerprint: str):
        from app.schemas import DeviceListRead

        return DeviceListRead(fingerprint=fingerprint, devices=[])

    async def test_a_first_call_returns_immediately(self) -> None:
        from app.routers import devices as mod

        with mock.patch.object(mod, "_snapshot", lambda _p: self._snapshot("abc")):
            out = await mod.watch_devices(profile_id=1, fingerprint="", wait=20.0)
        self.assertEqual(out.fingerprint, "abc")

    async def test_changed_state_returns_immediately(self) -> None:
        from app.routers import devices as mod

        with mock.patch.object(mod, "_snapshot", lambda _p: self._snapshot("new")):
            out = await mod.watch_devices(profile_id=1, fingerprint="old", wait=20.0)
        self.assertEqual(out.fingerprint, "new")

    async def test_unchanged_state_parks_then_returns_on_change(self) -> None:
        from app.routers import devices as mod

        state = {"fp": "same"}

        async def change_soon():
            await asyncio.sleep(0.05)
            state["fp"] = "moved"
            mod._state_waiter(7).set()

        with mock.patch.object(mod, "_snapshot", lambda _p: self._snapshot(state["fp"])):
            loop = asyncio.get_running_loop()
            started = loop.time()
            waker = asyncio.create_task(change_soon())
            out = await mod.watch_devices(profile_id=7, fingerprint="same", wait=20.0)
            await waker
        self.assertEqual(out.fingerprint, "moved")
        self.assertLess(loop.time() - started, mod._RECHECK_SEC)

    async def test_unchanged_state_gives_up_at_the_deadline(self) -> None:
        from app.routers import devices as mod

        with mock.patch.object(mod, "_snapshot", lambda _p: self._snapshot("same")):
            out = await mod.watch_devices(profile_id=8, fingerprint="same", wait=0.2)
        # Returns the state anyway, so a client that missed a wake still resyncs.
        self.assertEqual(out.fingerprint, "same")


class PositionAgeTest(unittest.TestCase):
    """Every reported position carries how stale it is.

    A device only reports when something changes, so a row can be many seconds
    old by the time another session reads it. Without an age, that session has
    no way to tell a fresh position from a stale one — it rebases its clock onto
    a moment that has already passed, and drags the synced lyrics back with it.
    Measured server-side precisely so no client clock is involved.
    """

    def _age(self, last_seen):
        from app.routers.devices import _position_age_ms

        return _position_age_ms(_Row(last_seen))

    def test_a_fresh_report_has_no_age(self) -> None:
        self.assertLess(self._age(datetime.now(timezone.utc)), 500)

    def test_a_stale_report_is_measured(self) -> None:
        age = self._age(datetime.now(timezone.utc) - timedelta(seconds=12))
        self.assertGreaterEqual(age, 11_500)
        self.assertLessEqual(age, 12_500)

    def test_naive_timestamps_are_treated_as_utc(self) -> None:
        # SQLite hands back naive datetimes; a wrong assumption here would put
        # every mirrored clock hours out.
        naive = (datetime.now(timezone.utc) - timedelta(seconds=5)).replace(tzinfo=None)
        self.assertLessEqual(abs(self._age(naive) - 5_000), 500)

    def test_age_never_goes_negative(self) -> None:
        # A row written a moment in the future must not rewind anyone's clock.
        self.assertEqual(self._age(datetime.now(timezone.utc) + timedelta(seconds=5)), 0)

    def test_absurd_ages_are_capped(self) -> None:
        from app.routers.devices import _MAX_POSITION_AGE_MS

        self.assertEqual(
            self._age(datetime.now(timezone.utc) - timedelta(days=3)),
            _MAX_POSITION_AGE_MS,
        )

    def test_a_missing_timestamp_is_not_aged(self) -> None:
        self.assertEqual(self._age(None), 0)


def _memory_sessionmaker():
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.database import Base

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


class _DbTest(unittest.TestCase):
    def setUp(self) -> None:
        self.Session = _memory_sessionmaker()
        self.db = self.Session()
        self.db.add(models.Profile(id=1, username="u", display_name="U", accent_color="#000"))
        self.db.commit()

    def tearDown(self) -> None:
        self.db.close()

    def touch(self, device_id: str, **kw) -> None:
        base = dict(
            device_id=device_id, profile_id=1, is_playing=False, track_id=None,
            track_title=None, track_artist=None, position_sec=0,
        )
        base.update(kw)
        crud.touch_device(self.db, **base)


class HeartbeatUpsertTest(_DbTest):
    """A heartbeat from a device with no row must recreate it. It used to be
    dropped silently, and since registration only runs on page load, a PWA whose
    register call failed stayed invisible to every other device indefinitely."""

    def test_missing_row_is_created_from_the_beat(self) -> None:
        self.touch("dev-phone-1", name="iPhone", kind="phone", is_playing=True, track_id="t1")
        row = self.db.get(models.Device, "dev-phone-1")
        self.assertIsNotNone(row)
        self.assertEqual((row.name, row.kind, row.is_playing), ("iPhone", "phone", True))
        self.assertTrue(crud.device_is_online(row))

    def test_legacy_beat_without_identity_still_creates_a_row(self) -> None:
        self.touch("dev-legacy-1")
        row = self.db.get(models.Device, "dev-legacy-1")
        self.assertEqual((row.name, row.kind), ("Device", "desktop"))

    def test_rename_travels_on_the_beat(self) -> None:
        self.touch("dev-mac-0001", name="Mac", kind="laptop")
        self.touch("dev-mac-0001", name="Studio Mac", kind="laptop")
        self.assertEqual(self.db.get(models.Device, "dev-mac-0001").name, "Studio Mac")


class PresenceTest(_DbTest):
    """A parked command poll is proof of life. Hidden desktop tabs throttle
    timers to once a minute — longer than the online window — while their
    network loop keeps turning, so presence must come from the poll too."""

    def test_poll_refreshes_last_seen(self) -> None:
        self.db.add(models.Device(
            id="dev-mac-0002", profile_id=1, name="Mac", kind="laptop",
            last_seen=datetime.now(timezone.utc) - timedelta(minutes=5),
        ))
        self.db.commit()
        self.assertEqual(crud.mark_device_seen(self.db, "dev-mac-0002"), (1, False))
        self.assertTrue(crud.device_is_online(self.db.get(models.Device, "dev-mac-0002")))
        # Second poll: already online.
        self.assertEqual(crud.mark_device_seen(self.db, "dev-mac-0002"), (1, True))

    def test_unknown_device_is_reported(self) -> None:
        self.assertIsNone(crud.mark_device_seen(self.db, "dev-nobody-1"))


class UnregisteredPollTest(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_device_gets_410_to_re_register(self) -> None:
        from fastapi import HTTPException

        from app.routers import devices as mod

        with mock.patch.object(mod, "_presence", lambda _id: None):
            with self.assertRaises(HTTPException) as ctx:
                await mod.poll_commands("dev-gone-1", wait=0)
        self.assertEqual(ctx.exception.status_code, 410)

    async def test_a_device_coming_back_wakes_watchers(self) -> None:
        from app.routers import devices as mod

        event = mod._state_waiter(77)
        event.clear()
        with mock.patch.object(mod, "_presence", lambda _id: (77, False)), \
                mock.patch.object(mod, "_drain", lambda _id: []):
            await mod.poll_commands("dev-back-1", wait=0)
        self.assertTrue(event.is_set())


class CommandExpiryTest(_DbTest):
    """Commands mean "now". One queued for a sleeping laptop must not start
    music out of nowhere when the lid opens an hour later."""

    def test_expired_commands_are_dropped_fresh_ones_delivered(self) -> None:
        self.db.add(models.Device(id="dev-mac-0003", profile_id=1, name="Mac", kind="laptop"))
        self.db.commit()
        old = datetime.now(timezone.utc) - timedelta(seconds=crud.COMMAND_TTL_SEC + 30)
        self.db.add(models.DeviceCommand(device_id="dev-mac-0003", command="transfer", created_at=old))
        self.db.add(models.DeviceCommand(device_id="dev-mac-0003", command="pause"))
        self.db.commit()
        out = crud.consume_device_commands(self.db, "dev-mac-0003")
        self.assertEqual([c.command for c in out], ["pause"])
        # Both are gone: the stale one must not come back on the next poll.
        self.assertEqual(crud.consume_device_commands(self.db, "dev-mac-0003"), [])


class VisibleListTest(unittest.TestCase):
    """The picker shows every live device and one row per offline identity."""

    @staticmethod
    def _d(id_: str, name: str, kind: str, online: bool):
        from app.schemas import DeviceRead

        return DeviceRead(id=id_, name=name, kind=kind, online=online, is_playing=False)

    def test_offline_ghosts_collapse(self) -> None:
        from app.routers.devices import _visible

        rows = [
            self._d("a", "iPhone", "phone", True),
            self._d("b", "iPhone", "phone", False),
            self._d("c", "iPhone", "phone", False),
            self._d("d", "Mac", "laptop", False),
            self._d("e", "Mac", "laptop", False),
        ]
        self.assertEqual([d.id for d in _visible(rows)], ["a", "d"])

    def test_two_live_devices_with_one_name_both_show(self) -> None:
        from app.routers.devices import _visible

        rows = [self._d("a", "iPhone", "phone", True), self._d("b", "iPhone", "phone", True)]
        self.assertEqual(len(_visible(rows)), 2)

    def test_old_devices_are_not_listed(self) -> None:
        Session = _memory_sessionmaker()
        db = Session()
        db.add(models.Profile(id=1, username="u", display_name="U", accent_color="#000"))
        db.commit()
        db.add(models.Device(
            id="dev-old-0001", profile_id=1, name="Old", kind="desktop",
            last_seen=datetime.now(timezone.utc) - timedelta(days=crud.DEVICE_LIST_MAX_AGE_DAYS + 1),
        ))
        db.add(models.Device(id="dev-new-0001", profile_id=1, name="New", kind="laptop"))
        db.commit()
        self.assertEqual([d.id for d in crud.list_devices(db, 1)], ["dev-new-0001"])
        db.close()


class CommandExpiryOnDeviceTest(_DbTest):
    """The device enforces the expiry too: a reply delivered to a frozen phone
    must not start music when it wakes long after."""

    def test_drained_commands_carry_their_expiry(self) -> None:
        from app.routers import devices as mod

        self.db.add(models.Device(id="dev-mac-0009", profile_id=1, name="Mac", kind="laptop"))
        self.db.add(models.DeviceCommand(device_id="dev-mac-0009", command="pause"))
        self.db.commit()
        with mock.patch.object(mod, "SessionLocal", self.Session):
            out = mod._drain("dev-mac-0009")
        self.assertEqual(len(out), 1)
        now_ms = datetime.now(timezone.utc).timestamp() * 1000
        self.assertAlmostEqual(out[0].expires_at_ms - now_ms, crud.COMMAND_TTL_SEC * 1000, delta=5_000)

    def test_cancel_withdraws_everything_pending(self) -> None:
        self.db.add(models.Device(id="dev-phone-09", profile_id=1, name="iPhone", kind="phone"))
        for c in ("transfer", "pause"):
            self.db.add(models.DeviceCommand(device_id="dev-phone-09", command=c))
        self.db.commit()
        self.assertEqual(crud.clear_device_commands(self.db, "dev-phone-09"), 2)
        self.assertEqual(crud.consume_device_commands(self.db, "dev-phone-09"), [])


class TelemetryRaceTest(_DbTest):
    def test_a_lost_insert_race_is_retried_not_dropped(self) -> None:
        from sqlalchemy.exc import IntegrityError

        from app.routers import devices as mod
        from app.schemas import DeviceHeartbeat

        calls = {"n": 0}
        real = crud.record_listen_beat

        def flaky(db, **kw):
            calls["n"] += 1
            if calls["n"] == 1:
                raise IntegrityError("insert", {}, Exception("UNIQUE constraint failed"))
            return real(db, **kw)

        self.db.add(models.Device(id="dev-race-001", profile_id=1, name="iPhone", kind="phone"))
        self.db.commit()
        beat = DeviceHeartbeat(device_id="dev-race-001", profile_id=1, is_playing=True,
                               track_id="spotify:t", position_sec=3, duration_sec=200)
        with mock.patch.object(crud, "record_listen_beat", flaky):
            mod._record_listen_beat(self.db, beat)
        self.assertEqual(calls["n"], 2)
        self.assertIsNotNone(crud.get_open_listen_session(self.db, "dev-race-001"))


class MonotonicCommandIdTest(unittest.TestCase):
    """Command ids are ack tokens and must never be reused — even after the
    queue drains, and even on a database created before AUTOINCREMENT."""

    def _legacy_engine(self):
        from sqlalchemy import create_engine, text
        from sqlalchemy.pool import StaticPool

        engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        with engine.begin() as c:
            c.execute(text("CREATE TABLE devices (id VARCHAR(64) PRIMARY KEY, last_command_id INTEGER NOT NULL DEFAULT 0)"))
            c.execute(text("INSERT INTO devices VALUES ('phone', 76)"))
            c.execute(text("CREATE TABLE device_commands (id INTEGER NOT NULL, device_id VARCHAR(64) NOT NULL,"
                           " command VARCHAR(24) NOT NULL, payload TEXT, created_at DATETIME NOT NULL, PRIMARY KEY (id))"))
            c.execute(text("CREATE INDEX ix_device_commands_device_id ON device_commands (device_id)"))
        return engine

    def test_legacy_table_is_rebuilt_and_ids_start_above_every_ack(self) -> None:
        from sqlalchemy import text

        from app import main

        engine = self._legacy_engine()
        with mock.patch.object(main, "engine", engine):
            main._migrate_monotonic_command_ids()
            main._migrate_monotonic_command_ids()  # idempotent
        with engine.begin() as c:
            c.execute(text("INSERT INTO device_commands (device_id, command, created_at) VALUES ('phone','pause', CURRENT_TIMESTAMP)"))
            first = c.execute(text("SELECT MAX(id) FROM device_commands")).scalar()
            c.execute(text("DELETE FROM device_commands"))
            c.execute(text("INSERT INTO device_commands (device_id, command, created_at) VALUES ('phone','play', CURRENT_TIMESTAMP)"))
            second = c.execute(text("SELECT MAX(id) FROM device_commands")).scalar()
            indexed = c.execute(text("SELECT COUNT(*) FROM sqlite_master WHERE name='ix_device_commands_device_id'")).scalar()
        self.assertGreater(first, 76)
        self.assertGreater(second, first)  # not reused after the queue drained
        self.assertEqual(indexed, 1)

    def test_new_databases_get_autoincrement_from_the_model(self) -> None:
        Session = _memory_sessionmaker()
        db = Session()
        ddl = db.execute(__import__("sqlalchemy").text(
            "SELECT sql FROM sqlite_master WHERE name='device_commands'")).scalar()
        self.assertIn("AUTOINCREMENT", ddl.upper())
        db.close()


def test_command_log_line_names_the_song_and_target():
    from app.routers.devices import _describe_command

    body = {
        "queue": [{"id": "spotify:a"}, {"id": "spotify:b"}],
        "index": 1,
        "position": 0,
        "playing": True,
    }
    assert _describe_command(body) == "track=spotify:b position=0 playing=True"
    assert _describe_command({"to": "abc"}) == "to=abc"
    assert _describe_command({"queue": [{"id": "x"}], "index": 9}) == "track=x"
    assert _describe_command({}) == ""


def test_youtube_traffic_is_pinned_to_one_ip_family(monkeypatch):
    from app.services import http_client, ytdlp

    monkeypatch.setattr(http_client, "YOUTUBE_IP_FAMILY", "4")
    assert http_client.youtube_source_address() == "0.0.0.0"
    assert ytdlp._family_args() == ("--force-ipv4",)
    monkeypatch.setattr(http_client, "YOUTUBE_IP_FAMILY", "6")
    assert http_client.youtube_source_address() == "::"
    assert ytdlp._family_args() == ("--force-ipv6",)
    monkeypatch.setattr(http_client, "YOUTUBE_IP_FAMILY", "auto")
    assert http_client.youtube_source_address() is None
    assert ytdlp._family_args() == ()


def test_enqueue_is_a_device_command():
    import pytest
    from pydantic import ValidationError

    from app.schemas import DeviceCommandIn

    cmd = DeviceCommandIn(command="enqueue", payload={"queue": [{"id": "spotify:a"}], "mode": "next"})
    assert cmd.command == "enqueue"
    with pytest.raises(ValidationError):
        DeviceCommandIn(command="shuffle-everything")


def test_up_next_is_mirrored_and_wakes_watchers():
    """A device's queue reaches the screens controlling it, and a change to it
    changes the fingerprint so a parked watcher wakes."""
    from app.routers import devices as router
    from app.schemas import DeviceHeartbeat, DeviceRead

    def beat(**kw):
        return DeviceHeartbeat(device_id="phone-1234", profile_id=1, **kw)

    def read():
        return DeviceRead(
            id="phone-1234",
            name="iPhone",
            kind="phone",
            online=True,
            is_playing=True,
            up_next=router._UP_NEXT.get("phone-1234", (None, 0))[0],
            up_next_total=router._UP_NEXT.get("phone-1234", (None, 0))[1],
        )

    router._UP_NEXT.pop("phone-1234", None)
    # An older build does not report a queue: unknown, not empty.
    router._store_up_next(beat())
    assert read().up_next is None

    router._store_up_next(beat(up_next=[], up_next_total=0))
    before = router._fingerprint([read()])
    assert read().up_next == []

    router._store_up_next(
        beat(up_next=[{"id": "spotify:a", "title": "A", "queued": True}], up_next_total=12)
    )
    after = read()
    assert [i.id for i in after.up_next] == ["spotify:a"]
    assert after.up_next[0].queued is True
    assert after.up_next_total == 12
    assert router._fingerprint([after]) != before
    router._UP_NEXT.pop("phone-1234", None)
