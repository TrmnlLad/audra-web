"""Regression + resilience tests for the search path.

Search went down in production because a *partial* GraphQL response — populated
`data` alongside an `errors` array naming one broken sub-resolver — was treated
as a total failure. Everything here exists to keep that class of outage from
recurring, and to pin the fallbacks that keep search answering when upstream
misbehaves.

Stdlib unittest on purpose: pytest is not installed in the production venv and
this must stay runnable with `.venv/bin/python -m unittest discover tests`.
(pytest collects TestCase classes too, if it is ever added.)
"""
from __future__ import annotations

import asyncio
import time
import unittest
from typing import Any
from unittest import mock

import httpx

from app.services import spotify as spotify_provider
from app.services.spotify_gql import transport as spotify_gql
from app.services.cache import TTLCache
from app.services.spotify_gql import _has_payload, pathfinder_query
from app.services.spotify_gql_mapper import map_search_gql
from app.services.spotify_totp import SpotifyAuthError


# --------------------------------------------------------------------------- #
# The exact upstream shape that caused the outage.
#
# Captured from live Spotify while its search.topResults.featured resolver was
# broken: one error, every section we actually render still populated.
# --------------------------------------------------------------------------- #
def _degraded_search_body(n: int = 3) -> dict[str, Any]:
    # Field shapes captured from the live upstream rather than guessed: tracks
    # arrive wrapped in {"track": ...}, albums and artists arrive bare.
    def track(i: int) -> dict[str, Any]:
        return {
            "track": {
                "uri": f"spotify:track:t{i}",
                "id": f"t{i}",
                "name": f"Track {i}",
                "duration": {"totalMilliseconds": 244_266},
                "artists": {"items": [{"uri": "spotify:artist:a1", "profile": {"name": "Artist"}}]},
                "albumOfTrack": {
                    "uri": "spotify:album:al1",
                    "name": "Album",
                    "coverArt": {"sources": [{"url": "https://img/1.jpg"}]},
                },
            }
        }

    return {
        "data": {
            "search": {
                "albums": {"totalCount": n, "items": [
                    {"uri": f"spotify:album:al{i}", "name": f"Album {i}",
                     "artists": {"items": [{"uri": "spotify:artist:a1", "profile": {"name": "Artist"}}]},
                     "coverArt": {"sources": [{"url": "https://img/a.jpg"}]},
                     "date": {"year": 2010}}
                    for i in range(n)
                ]},
                "artists": {"totalCount": n, "items": [
                    {"uri": f"spotify:artist:a{i}", "profile": {"name": f"Artist {i}"},
                     "visuals": {"avatarImage": {"sources": [{"url": "https://img/p.jpg"}]}}}
                    for i in range(n)
                ]},
                "tracks": {"totalCount": n, "items": [track(i) for i in range(n)]},
                # The resolver that failed. Null data, plus an entry in `errors`.
                "topResults": None,
                "podcasts": None,
                "episodes": {"totalCount": 0, "items": []},
                "genres": {"totalCount": 0, "items": []},
                "playlists": {"totalCount": 0, "items": []},
            }
        },
        "errors": [
            {
                "message": "Exception while fetching data (/search/topResults/featured) : Server error",
                "path": ["search", "topResults", "featured"],
            }
        ],
        "extensions": {},
    }


class HasPayloadTest(unittest.TestCase):
    """The discriminator between a partial response and a dead one."""

    def test_absent_or_empty_is_not_payload(self) -> None:
        self.assertFalse(_has_payload(None))
        self.assertFalse(_has_payload({}))
        self.assertFalse(_has_payload([]))

    def test_all_null_tree_is_not_payload(self) -> None:
        self.assertFalse(_has_payload({"search": {"tracks": None, "albums": None}}))
        self.assertFalse(_has_payload({"a": [None, None], "b": {"c": None}}))

    def test_any_populated_leaf_is_payload(self) -> None:
        self.assertTrue(_has_payload({"search": {"tracks": None, "albums": {"items": [1]}}}))

    def test_falsy_leaves_still_count_as_payload(self) -> None:
        # 0 / "" / False are legitimate upstream values, not absence. Treating
        # them as "no data" would fail a response that genuinely resolved.
        self.assertTrue(_has_payload({"totalCount": 0}))
        self.assertTrue(_has_payload({"name": ""}))
        self.assertTrue(_has_payload({"explicit": False}))

    def test_real_degraded_body_is_payload(self) -> None:
        self.assertTrue(_has_payload(_degraded_search_body()["data"]))


class _FakeClientCM:
    async def __aenter__(self) -> object:
        return object()

    async def __aexit__(self, *_: object) -> bool:
        return False


class _FakeHeaders:
    def as_dict(self) -> dict[str, str]:
        return {"authorization": "Bearer test"}


class PathfinderPartialErrorTest(unittest.IsolatedAsyncioTestCase):
    """pathfinder_query must distinguish 'partly broken' from 'dead'."""

    def _patch(self, body: dict[str, Any]) -> Any:
        async def fake_execute(*_a: object, **_k: object) -> dict[str, Any]:
            return body

        async def fake_headers(*_a: object, **_k: object) -> _FakeHeaders:
            return _FakeHeaders()

        return mock.patch.multiple(
            spotify_gql,
            _execute_pathfinder=fake_execute,
            resolve_pathfinder_headers=fake_headers,
            _spotify_client=lambda: _FakeClientCM(),
            profile_uses_guest_metadata=lambda _pid: False,
            invalidate_pathfinder_headers=lambda *_a, **_k: None,
            # The third attempt force-refreshes the profile's token. Unmocked,
            # that ran a real Spotify token exchange for profile 3 against the
            # real database every time the suite ran on the production machine.
            force_refresh_token=mock.AsyncMock(return_value=None),
        )

    async def _run(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._patch(body):
            return await pathfinder_query(
                3, operation_name="searchDesktop", variables={}, sha256_hash="x"
            )

    async def test_partial_response_is_returned_not_raised(self) -> None:
        """THE regression: populated data + one failed resolver must survive."""
        body = await self._run(_degraded_search_body())
        self.assertIn("data", body)
        self.assertIsNotNone(body["data"]["search"]["tracks"])

    async def test_partial_response_still_maps_to_full_results(self) -> None:
        """End to end: the degraded body must produce real search results."""
        body = await self._run(_degraded_search_body(n=3))
        results = map_search_gql(body)
        self.assertEqual(len(results.tracks), 3)
        self.assertEqual(len(results.albums), 3)
        self.assertEqual(len(results.artists), 3)

    async def test_totally_null_data_still_raises(self) -> None:
        """A genuinely dead response must not be dressed up as success."""
        dead = {
            "data": {"search": {"tracks": None, "albums": None, "artists": None}},
            "errors": [{"message": "Server error", "path": ["search"]}],
        }
        with self.assertRaises(httpx.HTTPStatusError):
            await self._run(dead)

    async def test_missing_data_key_still_raises(self) -> None:
        with self.assertRaises(httpx.HTTPStatusError):
            await self._run({"errors": [{"message": "Server error"}]})

    async def test_auth_error_is_not_masked_by_partial_data(self) -> None:
        """Auth failures must still trigger reconnect, never be served as partial."""
        body = _degraded_search_body()
        body["errors"] = [{"message": "Invalid auth token", "path": ["search"]}]
        with self.assertRaises(SpotifyAuthError):
            await self._run(body)

    async def test_clean_response_passes_through(self) -> None:
        clean = {"data": {"search": {"tracks": {"items": [], "totalCount": 0}}}}
        self.assertEqual(await self._run(clean), clean)


def _tracks_failed_body() -> dict[str, Any]:
    """The case that has not happened yet: the *rendered* Songs section fails
    while Artists and Albums come back fine."""
    body = _degraded_search_body(n=3)
    body["data"]["search"]["tracks"] = None
    body["errors"] = [
        {
            "message": "Exception while fetching data (/search/tracks) : Failed to fetch",
            "path": ["search", "tracks"],
        }
    ]
    return body


def _episodes_only_failed_body() -> dict[str, Any]:
    """The noise case from the production log: a section Audra never renders."""
    body = _degraded_search_body(n=3)
    body["data"]["search"]["episodes"] = None
    body["data"]["search"]["topResults"] = {"items": []}
    body["errors"] = [
        {
            "message": "Exception while fetching data (/_entities) : Failed to fetch",
            "path": ["search", "episodes", "items", i],
        }
        for i in range(3)
    ]
    return body


class DegradedContractTest(unittest.IsolatedAsyncioTestCase):
    """A partial response must say *which* rendered section is missing, and a
    section Audra does not render must not be mistaken for degradation."""

    def _patch(self, body: dict[str, Any]) -> Any:
        return PathfinderPartialErrorTest._patch(self, body)  # type: ignore[arg-type]

    async def test_failed_tracks_section_is_named(self) -> None:
        with self._patch(_tracks_failed_body()):
            body = await pathfinder_query(3, operation_name="searchDesktop", variables={}, sha256_hash="x")
        results = map_search_gql(body)
        self.assertEqual(results.degraded, ["tracks"])
        self.assertEqual(results.tracks, [])
        self.assertEqual(len(results.albums), 3)
        self.assertEqual(len(results.artists), 3)
        self.assertFalse(results.stale)

    async def test_failed_rendered_section_still_warns(self) -> None:
        with self._patch(_tracks_failed_body()):
            with self.assertLogs("app.services.spotify_gql", level="WARNING"):
                await pathfinder_query(3, operation_name="searchDesktop", variables={}, sha256_hash="x")

    async def test_episodes_only_failure_is_not_degraded_and_does_not_warn(self) -> None:
        with self._patch(_episodes_only_failed_body()):
            with self.assertNoLogs("app.services.spotify_gql", level="WARNING"):
                body = await pathfinder_query(3, operation_name="searchDesktop", variables={}, sha256_hash="x")
        results = map_search_gql(body)
        self.assertEqual(results.degraded, [])
        self.assertEqual(len(results.tracks), 3)

    def test_clean_body_is_not_degraded(self) -> None:
        clean = _degraded_search_body(n=2)
        clean.pop("errors")
        self.assertEqual(map_search_gql(clean).degraded, [])

    def test_all_sections_failed_maps_to_empty_lists_not_an_exception(self) -> None:
        body = _degraded_search_body(n=1)
        for name in ("tracks", "albums", "artists"):
            body["data"]["search"][name] = None
        body["errors"] = [{"message": "x", "path": ["search", n]} for n in ("tracks", "albums", "artists")]
        results = map_search_gql(body)
        self.assertEqual(results.degraded, ["tracks", "albums", "artists"])
        self.assertEqual((results.tracks, results.albums, results.artists), ([], [], []))


class DegradedCacheTtlTest(unittest.IsolatedAsyncioTestCase):
    """A degraded answer is cached for 30s, not the full five minutes, so the
    next search retries upstream instead of serving the gap."""

    def setUp(self) -> None:
        self.provider = spotify_provider.SpotifyProvider(3)
        self.cache = TTLCache()
        patch = mock.patch.object(spotify_provider, "metadata_cache", self.cache)
        patch.start()
        self.addCleanup(patch.stop)

    async def _search_returning(self, body: dict[str, Any]):
        async def fake(*_a: object, **_k: object) -> dict[str, Any]:
            return body

        with mock.patch.object(spotify_provider, "search_desktop", fake):
            return await self.provider.search("hotel california", limit=20)

    def _ttl_remaining(self, key: str) -> float:
        expires_at, _ = self.cache._store[key]
        return expires_at - time.monotonic()

    async def test_degraded_response_gets_the_short_ttl(self) -> None:
        results = await self._search_returning(_tracks_failed_body())
        self.assertEqual(results.degraded, ["tracks"])
        key = "spotify:search:3:hotel california:20"
        self.assertLessEqual(self._ttl_remaining(key), spotify_provider._SEARCH_DEGRADED_TTL)
        self.assertGreater(self._ttl_remaining(key), spotify_provider._SEARCH_DEGRADED_TTL - 5)

    async def test_clean_response_keeps_the_full_ttl(self) -> None:
        clean = _degraded_search_body(n=2)
        clean.pop("errors")
        await self._search_returning(clean)
        key = "spotify:search:3:hotel california:20"
        self.assertGreater(self._ttl_remaining(key), spotify_provider._SEARCH_DEGRADED_TTL)

    async def test_cache_key_ignores_case_and_whitespace(self) -> None:
        calls = 0

        async def fake(*_a: object, **_k: object) -> dict[str, Any]:
            nonlocal calls
            calls += 1
            clean = _degraded_search_body(n=1)
            clean.pop("errors")
            return clean

        with mock.patch.object(spotify_provider, "search_desktop", fake):
            await self.provider.search("Hotel California", limit=20)
            await self.provider.search("hotel california ", limit=20)
            await self.provider.search("  HOTEL   california", limit=20)
        self.assertEqual(calls, 1)

    async def test_upstream_query_is_sent_as_typed(self) -> None:
        seen: list[str] = []

        async def fake(_pid: int, query: str, **_k: object) -> dict[str, Any]:
            seen.append(query)
            clean = _degraded_search_body(n=1)
            clean.pop("errors")
            return clean

        with mock.patch.object(spotify_provider, "search_desktop", fake):
            await self.provider.search("Hotel California", limit=20)
        self.assertEqual(seen, ["Hotel California"])

    async def test_stale_result_is_flagged_on_a_copy(self) -> None:
        from app.schemas import SearchResults

        key = "spotify:search:3:hotel california:20"
        cached = SearchResults()
        self.cache.set(key, cached, ttl=-1)

        async def boom(*_a: object, **_k: object) -> dict[str, Any]:
            raise httpx.ConnectError("no route")

        with mock.patch.object(spotify_provider, "search_desktop", boom):
            got = await self.provider.search("hotel california", limit=20)
        self.assertTrue(got.stale)
        self.assertFalse(cached.stale)  # the cached instance was not mutated


class CacheStaleGraceTest(unittest.TestCase):
    """get() must not destroy the entry that get_stale() depends on."""

    def test_get_does_not_evict_expired_entry(self) -> None:
        cache = TTLCache()
        cache.set("k", "value", ttl=-1)  # already expired
        self.assertIsNone(cache.get("k"))
        # This is the regression: get() used to pop the entry, so the stale
        # fallback silently returned None forever.
        self.assertEqual(cache.get_stale("k", grace_sec=3600), "value")

    def test_fresh_entry_returned_by_both(self) -> None:
        cache = TTLCache()
        cache.set("k", "value", ttl=60)
        self.assertEqual(cache.get("k"), "value")
        self.assertEqual(cache.get_stale("k"), "value")

    def test_beyond_grace_is_evicted(self) -> None:
        cache = TTLCache()
        cache.set("k", "value", ttl=-100)
        self.assertIsNone(cache.get_stale("k", grace_sec=10))
        self.assertIsNone(cache.get_stale("k", grace_sec=10_000))  # truly gone


class CachedFetchFallbackTest(unittest.IsolatedAsyncioTestCase):
    """Upstream failures must degrade to stale results, not to an error page."""

    def setUp(self) -> None:
        self.provider = spotify_provider.SpotifyProvider(3)
        self.cache = TTLCache()
        self._patch = mock.patch.object(spotify_provider, "metadata_cache", self.cache)
        self._patch.start()
        self.addCleanup(self._patch.stop)

    async def _fetch_raising(self, exc: BaseException) -> Any:
        async def boom() -> Any:
            raise exc

        return await self.provider._cached_fetch("key", 300.0, boom)

    async def test_success_is_cached(self) -> None:
        async def ok() -> str:
            return "fresh"

        self.assertEqual(await self.provider._cached_fetch("key", 300.0, ok), "fresh")
        self.assertEqual(self.cache.get("key"), "fresh")

    async def test_http_error_falls_back_to_stale(self) -> None:
        self.cache.set("key", "stale-value", ttl=-1)
        got = await self._fetch_raising(
            httpx.HTTPStatusError(
                "boom",
                request=httpx.Request("GET", "https://x"),
                response=httpx.Response(500),
            )
        )
        self.assertEqual(got, "stale-value")

    async def test_transport_error_falls_back_to_stale(self) -> None:
        self.cache.set("key", "stale-value", ttl=-1)
        got = await self._fetch_raising(httpx.ConnectError("no route"))
        self.assertEqual(got, "stale-value")

    async def test_timeout_falls_back_to_stale(self) -> None:
        self.cache.set("key", "stale-value", ttl=-1)
        self.assertEqual(await self._fetch_raising(TimeoutError()), "stale-value")

    async def test_auth_error_still_falls_back_to_stale(self) -> None:
        self.cache.set("key", "stale-value", ttl=-1)
        got = await self._fetch_raising(SpotifyAuthError("nope"))
        self.assertEqual(got, "stale-value")

    async def test_error_without_stale_propagates(self) -> None:
        """No cached value means the caller must still learn it failed."""
        with self.assertRaises(httpx.ConnectError):
            await self._fetch_raising(httpx.ConnectError("no route"))


class SearchTimeoutTest(unittest.IsolatedAsyncioTestCase):
    """A hung upstream must not hold a worker slot open indefinitely."""

    async def test_hung_upstream_raises_timeout(self) -> None:
        async def never_returns(*_a: object, **_k: object) -> dict[str, Any]:
            await asyncio.sleep(30)
            raise AssertionError("should have timed out")

        provider = spotify_provider.SpotifyProvider(3)
        with (
            mock.patch.object(spotify_provider, "search_desktop", never_returns),
            mock.patch.object(spotify_provider, "_SEARCH_TIMEOUT_SEC", 0.05),
        ):
            started = time.monotonic()
            with self.assertRaises(TimeoutError):
                await provider._search_live("anything", limit=20)
            # Bounded by the timeout, not by the upstream sleep.
            self.assertLess(time.monotonic() - started, 5.0)

    async def test_timeout_prefers_stale_over_failing(self) -> None:
        """Timeout inside _cached_fetch so it can still serve the last good hit."""
        cache = TTLCache()
        provider = spotify_provider.SpotifyProvider(3)

        async def never_returns(*_a: object, **_k: object) -> dict[str, Any]:
            await asyncio.sleep(30)
            raise AssertionError("unreachable")

        with (
            mock.patch.object(spotify_provider, "metadata_cache", cache),
            mock.patch.object(spotify_provider, "search_desktop", never_returns),
            mock.patch.object(spotify_provider, "_SEARCH_TIMEOUT_SEC", 0.05),
        ):
            key = "spotify:search:3:daft punk:20"
            cache.set(key, "previous-results", ttl=-1)
            self.assertEqual(await provider.search("daft punk", limit=20), "previous-results")


if __name__ == "__main__":
    unittest.main()
