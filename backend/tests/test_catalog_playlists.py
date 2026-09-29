"""Public Spotify playlists in search and on their own page.

Fixtures are the shapes captured from live Pathfinder on 2026-09-22: search
returns playlists bare (`name, uri, description, images, owner.name`), while
`fetchPlaylist` returns `playlistV2` with `ownerV2.data`, followers and
content. Both must describe the same playlist the same way.
"""
from __future__ import annotations

import unittest
from unittest import mock

import httpx

from app.schemas import CatalogPlaylist, SearchResults, Track
from app.services import spotify as spotify_provider
from app.services.cache import TTLCache
from app.services.search_dedup import dedupe_search_results
from app.services.spotify_gql_mapper import (
    map_catalog_playlist_gql,
    map_playlist_page_gql,
    map_search_gql,
    plain_text,
    search_top_kind,
)


def _search_item(uri, name, owner, cover="https://image-cdn-fa.spotifycdn.com/image/abc"):
    return {
        "name": name,
        "uri": uri,
        "description": 'Just chill &amp; relax... (Follow <a href="https://x">@us</a>)',
        "images": {"items": [{"sources": [{"url": cover, "width": None, "height": None}]}]},
        "owner": {"name": owner},
    }


EDITORIAL = _search_item("spotify:playlist:37i9dQZF1DX4UtSsGT1Sbe", "All Out 80s", "Spotify")
MIX = _search_item("spotify:playlist:37i9dQZF1EIdMIvQC4S2Ho", "Chill Good Vibes Mix", "Spotify")
COMMUNITY = _search_item("spotify:playlist:6IKQrtMc4c00YzONcUt7QH", "Chill Vibes 2026", "Electro Posé")
IMPOSTOR = _search_item("spotify:playlist:1cw6ovomzo6Smt8bhs4gXW", "Fake official", "Spotify")


def _track_item(i: int) -> dict:
    return {
        "itemV2": {
            "data": {
                "__typename": "Track",
                "uri": f"spotify:track:t{i}",
                "name": f"Song {i}",
                "duration": {"totalMilliseconds": 200_000},
                "artists": {"items": [{"uri": "spotify:artist:a", "profile": {"name": "Artist"}}]},
                "albumOfTrack": {"uri": "spotify:album:al", "name": "Album",
                                 "coverArt": {"sources": [{"url": "https://i.scdn.co/image/x", "width": 300}]}},
            }
        }
    }


def _playlist_body(n_tracks: int, *, total: int, typename: str = "Playlist") -> dict:
    items = [_track_item(i) for i in range(n_tracks)]
    items.insert(1, {"itemV2": {"data": {"__typename": "Episode", "uri": "spotify:episode:e"}}})
    return {
        "data": {
            "playlistV2": {
                "__typename": typename,
                "uri": "spotify:playlist:37i9dQZF1DX4UtSsGT1Sbe",
                "name": "All Out 80s",
                "description": "The biggest songs of the 1980s. Cover: <a href='x'>Madonna</a>",
                "followers": 10457383,
                "ownerV2": {"data": {"__typename": "User", "name": "Spotify", "uri": "spotify:user:spotify"}},
                "images": {"items": [{"sources": [{"url": "https://i.scdn.co/image/cover", "width": None}]}]},
                "content": {"totalCount": total, "items": items},
            }
        }
    }


class MapperTest(unittest.TestCase):
    def test_editorial_and_mix_are_official(self) -> None:
        self.assertTrue(map_catalog_playlist_gql(EDITORIAL).official)
        self.assertTrue(map_catalog_playlist_gql(MIX).official)

    def test_community_is_not(self) -> None:
        p = map_catalog_playlist_gql(COMMUNITY)
        self.assertFalse(p.official)
        self.assertEqual(p.owner, "Electro Posé")
        self.assertEqual(p.id, "spotify:6IKQrtMc4c00YzONcUt7QH")

    def test_owner_named_spotify_with_a_normal_id_is_not_trusted_from_the_page(self) -> None:
        # On the full page the owner uri is known; a user merely *named*
        # Spotify is not Spotify.
        raw = dict(IMPOSTOR, ownerV2={"data": {"name": "Spotify", "uri": "spotify:user:someone"}})
        raw.pop("owner")
        self.assertFalse(map_catalog_playlist_gql(raw).official)

    def test_description_is_plain_text(self) -> None:
        self.assertEqual(plain_text(COMMUNITY["description"]), "Just chill & relax... (Follow @us)")
        self.assertIsNone(plain_text(""))
        self.assertIsNone(plain_text("<br>"))

    def test_unsized_cover_is_still_used(self) -> None:
        p = map_catalog_playlist_gql(COMMUNITY)
        self.assertEqual(p.cover, "https://image-cdn-fa.spotifycdn.com/image/abc")
        self.assertEqual(p.cover_large, p.cover)

    def test_search_maps_playlists_and_top_kind(self) -> None:
        body = {
            "data": {
                "search": {
                    "tracks": {"items": []},
                    "albums": {"items": []},
                    "artists": {"items": []},
                    "playlists": {"totalCount": 55, "items": [EDITORIAL, COMMUNITY, {"name": "no uri"}]},
                    "topResults": {"items": [{"uri": "spotify:playlist:37i9dQZF1DX4UtSsGT1Sbe"}]},
                }
            }
        }
        results = map_search_gql(body)
        self.assertEqual([p.name for p in results.playlists], ["All Out 80s", "Chill Vibes 2026"])
        self.assertEqual(results.top_kind, "playlist")

    def test_top_kind_values(self) -> None:
        self.assertEqual(search_top_kind({"topResults": {"items": [{"uri": "spotify:artist:x"}]}}), "artist")
        self.assertEqual(search_top_kind({"topResults": {"items": [{"uri": "spotify:track:x"}]}}), "track")
        self.assertIsNone(search_top_kind({"topResults": {"items": []}}))
        self.assertIsNone(search_top_kind({}))

    def test_failed_playlist_section_is_degraded(self) -> None:
        body = {
            "data": {"search": {"tracks": {"items": []}, "playlists": None}},
            "errors": [{"message": "x", "path": ["search", "playlists", "items", 0]}],
        }
        self.assertEqual(map_search_gql(body).degraded, ["playlists"])

    def test_page_maps_header_and_tracks_skipping_episodes(self) -> None:
        page = map_playlist_page_gql(_playlist_body(3, total=150), offset=100)
        self.assertTrue(page.official)
        self.assertEqual(page.followers, 10457383)
        self.assertEqual(page.track_count, 150)
        self.assertEqual(page.total, 150)
        self.assertEqual(page.offset, 100)
        self.assertEqual([t.id for t in page.tracks], ["spotify:t0", "spotify:t1", "spotify:t2"])
        self.assertEqual(page.description, "The biggest songs of the 1980s. Cover: Madonna")

    def test_page_keeps_a_song_listed_twice(self) -> None:
        body = _playlist_body(2, total=3)
        body["data"]["playlistV2"]["content"]["items"].append(_track_item(0))
        page = map_playlist_page_gql(body, offset=0)
        self.assertEqual([t.id for t in page.tracks], ["spotify:t0", "spotify:t1", "spotify:t0"])


class SearchDedupTest(unittest.TestCase):
    def test_playlists_dedupe_by_id_but_not_by_name(self) -> None:
        a = CatalogPlaylist(id="spotify:a", name="Chill")
        b = CatalogPlaylist(id="spotify:b", name="Chill")
        out = dedupe_search_results(SearchResults(playlists=[a, b, a]))
        self.assertEqual([p.id for p in out.playlists], ["spotify:a", "spotify:b"])


class ProviderTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.cache = TTLCache()
        patch = mock.patch.object(spotify_provider, "metadata_cache", self.cache)
        patch.start()
        self.addCleanup(patch.stop)

    async def test_page_is_fetched_and_cached(self) -> None:
        calls = []

        async def fetch(pid, uri, *, offset, limit, **_):
            calls.append((pid, uri, offset, limit))
            return _playlist_body(2, total=2)

        with mock.patch.object(spotify_provider, "fetch_playlist_page", fetch):
            p = spotify_provider.SpotifyProvider(13)
            first = await p.get_playlist("spotify:37i9dQZF1DX4UtSsGT1Sbe", offset=0, limit=500)
            again = await p.get_playlist("spotify:37i9dQZF1DX4UtSsGT1Sbe", offset=0, limit=500)
        self.assertEqual(calls, [(13, "spotify:playlist:37i9dQZF1DX4UtSsGT1Sbe", 0, 200)])  # capped
        self.assertEqual(first, again)

    async def test_not_found_union_is_a_404(self) -> None:
        async def fetch(*_a, **_k):
            return {"data": {"playlistV2": {"__typename": "NotFound"}}}

        with mock.patch.object(spotify_provider, "fetch_playlist_page", fetch):
            with self.assertRaises(httpx.HTTPStatusError) as ctx:
                await spotify_provider.SpotifyProvider(13).get_playlist("spotify:gone")
        self.assertEqual(ctx.exception.response.status_code, 404)


class SaveEndpointTest(unittest.IsolatedAsyncioTestCase):
    async def test_save_pages_through_and_caps(self) -> None:
        from app.routers import catalog
        from app.schemas import CatalogPlaylistPage

        def page(offset: int, n: int) -> CatalogPlaylistPage:
            return CatalogPlaylistPage(
                id="spotify:p", name="Big", offset=offset, total=1500,
                tracks=[Track(id=f"spotify:t{offset + i}", title="s", artist="a") for i in range(n)],
            )

        provider = mock.Mock()
        provider.get_playlist = mock.AsyncMock(side_effect=lambda _id, offset, limit: page(offset, 200))
        saved = {}

        def fake_save(profile_id, first, tracks):
            saved["n"] = len(tracks)
            return 42

        with (
            mock.patch.object(catalog, "_catalog_provider_scoped", lambda *_: provider),
            mock.patch.object(catalog, "_save_copy", fake_save),
        ):
            out = await catalog.save_catalog_playlist(3, "spotify:p")
        self.assertEqual(out.playlist_id, 42)
        self.assertEqual(saved["n"], catalog._SAVE_MAX_TRACKS)
        self.assertTrue(out.truncated)
        self.assertEqual(provider.get_playlist.await_count, catalog._SAVE_MAX_TRACKS // 200)

    async def test_legacy_playlist_ids_are_refused(self) -> None:
        from fastapi import HTTPException

        from app.routers import catalog

        with self.assertRaises(HTTPException):
            await catalog.catalog_playlist("deezer:123")


if __name__ == "__main__":
    unittest.main()
