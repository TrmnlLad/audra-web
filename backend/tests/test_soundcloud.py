"""SoundCloud as a search/browse catalog whose tracks play through YouTube.

What matters most is the title and artist handed to the YouTube resolver:
SoundCloud uploads are titled by whoever posted them ("ZAYN - PILLOWTALK" by a
fan account), so searching with the uploader as artist finds the wrong thing.
"""
import asyncio

import httpx
import pytest

from app.routers import catalog
from app.services import soundcloud
from app.services.ids import canonical_track_id, parse_entity_id


def _track(**over):
    base = {
        "id": 253794446,
        "title": "PILLOWTALK",
        "duration": 30000,
        "full_duration": 203000,
        "artwork_url": "https://i1.sndcdn.com/artworks-abc-large.jpg",
        "playback_count": 1200,
        "user": {"id": 77, "username": "ZAYN", "avatar_url": "https://i1.sndcdn.com/avatars-x-large.jpg"},
        "publisher_metadata": {},
    }
    base.update(over)
    return base


def test_artist_dash_title_uploads_are_split():
    assert soundcloud.clean_title_artist("ZAYN - PILLOWTALK", "fan account") == ("PILLOWTALK", "ZAYN")


def test_label_artist_field_wins_and_is_not_repeated_in_title():
    assert soundcloud.clean_title_artist("ZAYN – PILLOWTALK", "label", "ZAYN") == ("PILLOWTALK", "ZAYN")


def test_plain_title_keeps_uploader_as_artist():
    assert soundcloud.clean_title_artist("housewife x pillowtalk", "euro") == ("housewife x pillowtalk", "euro")


def test_upload_noise_is_dropped():
    title, artist = soundcloud.clean_title_artist("Song (FREE DOWNLOAD)", "dj")
    assert (title, artist) == ("Song", "dj")


def test_preview_only_track_uses_its_full_length():
    t = soundcloud.map_track(_track())
    assert t is not None
    assert t.id == "soundcloud:253794446"
    assert t.duration == 203  # the real song, not the 30 s preview
    assert t.artist_id == "soundcloud:77"
    assert t.cover.endswith("-t300x300.jpg") and t.cover_large.endswith("-t500x500.jpg")


def test_track_without_art_falls_back_to_the_uploaders_picture():
    t = soundcloud.map_track(_track(artwork_url=None))
    assert t is not None and "avatars-x-t300x300" in t.cover


def test_bare_id_stub_is_not_a_track():
    assert soundcloud.map_track({"id": 5}) is None


def test_soundcloud_ids_are_canonical_and_parse_as_soundcloud():
    assert canonical_track_id("soundcloud:123") == "soundcloud:123"
    assert parse_entity_id("soundcloud:123") == ("soundcloud", "123")


def test_soundcloud_ids_route_to_soundcloud_whatever_the_profile_prefers():
    assert catalog._catalog_provider_scoped(3, None, "soundcloud:9") is soundcloud.PROVIDER
    assert catalog._playlist_uri("soundcloud:9") == "soundcloud:playlist:9"
    assert catalog._playlist_uri("spotify:abc") == "spotify:playlist:abc"


def test_a_failed_section_is_degraded_not_fatal(monkeypatch):
    async def fake_api(path, params=None):
        if path == "/search/users":
            raise httpx.ConnectError("down")
        if path == "/search/tracks":
            return {"collection": [_track()]}
        return {"collection": []}

    monkeypatch.setattr(soundcloud, "_api", fake_api)
    out = asyncio.run(soundcloud.search("degraded-test-query"))
    assert out.degraded == ["artists"]
    assert [t.id for t in out.tracks] == ["soundcloud:253794446"]


def test_set_tracks_are_filled_in_from_id_stubs_in_order(monkeypatch):
    async def fake_api(path, params=None):
        assert path == "/tracks"
        assert params["ids"] == "2,3"
        return [_track(id=3, title="Third"), _track(id=2, title="Second")]

    monkeypatch.setattr(soundcloud, "_api", fake_api)
    items = [_track(id=1, title="First"), {"id": 2}, {"id": 3}]
    out = asyncio.run(soundcloud._full_tracks(items))
    assert [t.title for t in out] == ["First", "Second", "Third"]


@pytest.mark.parametrize("status", [401, 403])
def test_a_refused_client_id_is_refreshed_once(monkeypatch, status):
    calls = {"scrape": 0, "get": 0}

    async def scrape():
        calls["scrape"] += 1
        return f"id{calls['scrape']}"

    class Resp:
        def __init__(self, code):
            self.status_code = code

        def raise_for_status(self):
            if self.status_code >= 400:
                raise httpx.HTTPStatusError("x", request=None, response=None)

        def json(self):
            return {"ok": True}

    class Client:
        async def get(self, url, params=None, **_):
            calls["get"] += 1
            return Resp(status if params["client_id"] == "id1" else 200)

    monkeypatch.setattr(soundcloud, "_client_id", None)
    monkeypatch.setattr(soundcloud, "_scrape_client_id", scrape)
    monkeypatch.setattr(soundcloud, "_http", lambda: Client())
    assert asyncio.run(soundcloud._api("/x")) == {"ok": True}
    assert calls == {"scrape": 2, "get": 2}
