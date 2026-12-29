"""Spotify TOTP secret sources: the web-player bundle first, never a dead end."""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from app.services import spotify_totp as t

BUNDLE = (
    "var a=1;[{secret:'ab\\'c',version:60},{secret:\"xyz\",version:61}].map(e=>e);"
)
HTML = (
    '<script src="https://open.spotifycdn.com/cdn/build/web-player/web-player.3dc605a1.js">'
    '</script><script src="https://open.spotifycdn.com/cdn/build/web-player/other.js"></script>'
)


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(t, "_PERSIST_PATH", tmp_path / "spotify-secrets.json")
    monkeypatch.setattr(t, "_secret_cache", None)
    monkeypatch.setattr(t, "_secret_cache_expires", 0.0)


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_parse_bundle_secrets_reads_object_literals():
    assert t.parse_bundle_secrets(BUNDLE) == {
        "60": [ord(c) for c in "ab'c"],
        "61": [ord(c) for c in "xyz"],
    }


def test_web_player_is_the_primary_source_and_is_persisted():
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(str(req.url))
        if req.url.host == "open.spotify.com":
            return httpx.Response(200, text=HTML)
        if req.url.path.endswith("web-player.3dc605a1.js"):
            return httpx.Response(200, text=BUNDLE)
        return httpx.Response(404)

    async def run():
        async with _client(handler) as c:
            return await t.list_secret_versions(c)

    versions = asyncio.run(run())
    assert [v for v, _ in versions] == [61, 60]
    assert not any("thetadev" in u or "other.js" in u for u in seen)
    assert json.loads(t._PERSIST_PATH.read_text())["61"] == [ord(c) for c in "xyz"]


def test_all_sources_down_falls_back_to_last_good_then_builtin():
    t._PERSIST_PATH.write_text(json.dumps({"62": [1, 2, 3]}))

    async def run():
        async with _client(lambda req: httpx.Response(404)) as c:
            return await t.list_secret_versions(c)

    versions = asyncio.run(run())
    assert versions[0] == (62, bytearray([1, 2, 3]))
    assert {v for v, _ in versions} >= {59, 60, 61, 62}


def test_invalidate_forces_a_reread():
    calls = 0

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal calls
        if req.url.host == "open.spotify.com":
            calls += 1
            return httpx.Response(200, text=HTML)
        return httpx.Response(200, text=BUNDLE)

    async def run():
        async with _client(handler) as c:
            await t.list_secret_versions(c)
            await t.list_secret_versions(c)
            t.invalidate_secret_cache()
            await t.list_secret_versions(c)

    asyncio.run(run())
    assert calls == 2
