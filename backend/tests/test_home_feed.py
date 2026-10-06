"""Per-profile home feeds: no profile ever sees another's listening.

The regression this pins: guest profiles were served one home feed scraped
from every connected Spotify account and merged, so a brand-new profile opened
on a relay owner's "Your favorite artists" and "More like …" rows. Now:

- a profile's taste is read from its own rows only;
- a profile with no history gets Spotify's logged-out editorial home;
- personal rows come from that taste plus public catalog data;
- personalised Spotify queries never travel through a relay account.

Fixtures mirror the Pathfinder shapes captured live on 2026-10-06.
"""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import httpx
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models
from app.database import Base
from app.schemas import Artist, CatalogPlaylist, HomeResponse, HomeSection, Track
from app.services import home_feed
from app.services.cache import TTLCache
from app.services.spotify_gql import transport
from app.services.spotify_gql_mapper import map_home_gql

NOW = datetime(2026, 10, 6, 12, 0, tzinfo=timezone.utc)
ALICE, BOB, NEWBIE = 1, 2, 3


def _sessionmaker() -> sessionmaker:
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def _snap(model, profile_id: int, n: int, artist: str, **extra):
    return model(
        profile_id=profile_id,
        track_id=f"spotify:{artist}-t{n}",
        title=f"{artist} song {n}",
        artist=artist.title(),
        artist_id=f"spotify:{artist}",
        album=f"{artist} album {n % 2}",
        album_id=f"spotify:{artist}-al{n % 2}",
        cover=f"https://i.scdn.co/image/{artist}{n}",
        duration=200,
        **extra,
    )


def _artist(aid: str, name: str | None = None) -> Artist:
    return Artist(id=f"spotify:{aid}", name=name or aid.title(), picture=f"https://i/{aid}")


def _graph(aid: str, related: list[str], *, top: int = 5) -> home_feed.ArtistGraph:
    artist = _artist(aid).model_copy(
        update={
            "top_tracks": [
                Track(id=f"spotify:{aid}-top{i}", title=f"{aid} hit {i}", artist=aid.title())
                for i in range(top)
            ]
        }
    )
    playlists = [
        CatalogPlaylist(id=f"spotify:thisis-{aid}", name=f"This Is {aid.title()}", official=True),
        CatalogPlaylist(id="spotify:rock-classics", name="Rock Classics", official=True),
        CatalogPlaylist(id=f"spotify:genre-{aid}", name=f"{aid} vibes", official=True),
    ]
    return home_feed.ArtistGraph(
        artist=artist, related=[_artist(r) for r in related], playlists=playlists
    )


EDITORIAL = HomeResponse(
    quick_access=[Track(id="spotify:trend1", title="Trending", artist="Star")],
    sections=[
        HomeSection(
            id="trending-tracks",
            heading="Trending songs",
            kind="track",
            tracks=[Track(id="spotify:trend1", title="Trending", artist="Star")],
        ),
        HomeSection(
            id="popular-radio-playlists",
            heading="Popular radio",
            kind="playlist",
            playlists=[CatalogPlaylist(id="spotify:radio1", name="Star Radio", official=True)],
        ),
    ],
)

GRAPHS = {
    "spotify:journey": _graph("journey", ["boston", "toto", "foreigner"]),
    "spotify:prince": _graph("prince", ["georgemichael", "journey", "madonna"]),
    "spotify:boston": _graph("boston", ["kansas", "styx", "toto"]),
    "spotify:toto": _graph("toto", ["chicago", "journey", "kansas"]),
    "spotify:georgemichael": _graph("georgemichael", ["wham", "prince", "sade"]),
    "spotify:kansas": _graph("kansas", ["styx", "boston", "rush"]),
    "spotify:chicago": _graph("chicago", ["earthwindfire", "toto", "kansas"]),
    "spotify:foreigner": _graph("foreigner", ["styx", "boston", "toto"]),
}


class _FeedTestBase(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.Session = _sessionmaker()
        db = self.Session()
        for pid, name in ((ALICE, "alice"), (BOB, "bob"), (NEWBIE, "newbie")):
            db.add(models.Profile(id=pid, username=name, display_name=name, accent_color="#000"))
        db.commit()
        # Alice: classic rock. Bob: Prince. Newbie: nothing at all.
        for n in range(4):
            db.add(
                _snap(models.RecentlyPlayed, ALICE, n, "journey",
                      played_at=NOW - timedelta(hours=n))
            )
        db.add(_snap(models.LikedTrack, ALICE, 9, "journey", created_at=NOW))
        db.add(_snap(models.LikedTrack, ALICE, 1, "toto", created_at=NOW))
        for n in range(3):
            db.add(
                _snap(models.RecentlyPlayed, BOB, n, "prince",
                      played_at=NOW - timedelta(hours=n))
            )
        db.add(_snap(models.LikedTrack, BOB, 5, "prince", created_at=NOW))
        db.commit()
        db.close()

        self.cache = TTLCache()
        self.graph_calls: list[str] = []

        async def fake_graph(artist_id: str):
            self.graph_calls.append(artist_id)
            return GRAPHS.get(artist_id)

        self.editorial = mock.AsyncMock(return_value=EDITORIAL)
        for patch in (
            mock.patch.object(home_feed, "SessionLocal", self.Session),
            mock.patch.object(home_feed, "metadata_cache", self.cache),
            mock.patch.object(home_feed, "artist_graph", side_effect=fake_graph),
            mock.patch.object(home_feed, "editorial_home", self.editorial),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def taste(self, pid: int) -> home_feed.Taste:
        db = self.Session()
        try:
            return home_feed.read_taste(db, pid, now=NOW)
        finally:
            db.close()


def _all_ids(home: HomeResponse) -> set[str]:
    ids = {t.id for t in home.quick_access}
    for s in home.sections:
        ids |= {t.id for t in s.tracks} | {a.id for a in s.albums}
        ids |= {a.id for a in s.artists} | {p.id for p in s.playlists}
        ids |= {t.artist_id for t in s.tracks if t.artist_id}
    return ids


def _headings(home: HomeResponse) -> list[str]:
    return [s.heading for s in home.sections]


class TasteIsolationTest(_FeedTestBase):
    def test_taste_comes_only_from_the_profiles_own_rows(self) -> None:
        alice, bob, newbie = self.taste(ALICE), self.taste(BOB), self.taste(NEWBIE)
        self.assertEqual([a.artist_id for a in alice.top_artists], ["spotify:journey", "spotify:toto"])
        self.assertEqual([a.artist_id for a in bob.top_artists], ["spotify:prince"])
        self.assertFalse(newbie.has_history)
        self.assertEqual(newbie.top_artists, [])
        self.assertEqual(newbie.recent_tracks, [])
        self.assertTrue(alice.known_track_ids.isdisjoint(bob.known_track_ids))

    def test_listen_sessions_credit_the_profiles_own_artist(self) -> None:
        db = self.Session()
        # Bob heard a Toto track he also liked; Alice's Toto like must not
        # leak into Bob's attribution — only Bob's own snapshot maps it.
        db.add(_snap(models.LikedTrack, BOB, 1, "toto", created_at=NOW - timedelta(days=400)))
        for i in range(6):
            db.add(models.ListenSession(
                profile_id=BOB, device_id=f"d{i}", track_id="spotify:toto-t1",
                started_at=NOW - timedelta(hours=i), last_beat_at=NOW, heard_ms=120_000,
                completed=True, ended_at=NOW,
            ))
        # A session for a track Bob never saved or tapped cannot be attributed.
        db.add(models.ListenSession(
            profile_id=BOB, device_id="dx", track_id="spotify:journey-t0",
            started_at=NOW, last_beat_at=NOW, heard_ms=120_000, ended_at=NOW,
        ))
        db.commit()
        db.close()
        bob = self.taste(BOB)
        self.assertEqual(bob.top_artists[0].artist_id, "spotify:toto")
        self.assertNotIn("spotify:journey", {a.artist_id for a in bob.top_artists})

    def test_short_listens_do_not_count(self) -> None:
        before = self.taste(BOB).top_artists[0].score
        db = self.Session()
        for i in range(20):
            db.add(models.ListenSession(
                profile_id=BOB, device_id=f"s{i}", track_id="spotify:prince-t0",
                started_at=NOW, last_beat_at=NOW, heard_ms=5_000, ended_at=NOW,
            ))
        db.commit()
        db.close()
        self.assertEqual(self.taste(BOB).top_artists[0].score, before)

    def test_legacy_ids_never_seed_anything(self) -> None:
        db = self.Session()
        db.add(models.LikedTrack(
            profile_id=NEWBIE, track_id="deezer:123", title="Old", artist="Old",
            artist_id="deezer:9", duration=100, created_at=NOW,
        ))
        db.commit()
        db.close()
        taste = self.taste(NEWBIE)
        self.assertEqual(taste.top_artists, [])

    def test_fingerprint_moves_with_likes_and_plays_only(self) -> None:
        before = self.taste(ALICE).fingerprint
        self.assertEqual(before, self.taste(ALICE).fingerprint)
        db = self.Session()
        db.add(_snap(models.LikedTrack, ALICE, 7, "boston", created_at=NOW))
        db.commit()
        db.close()
        self.assertNotEqual(before, self.taste(ALICE).fingerprint)
        # Another profile's activity never changes Alice's fingerprint.
        after = self.taste(ALICE).fingerprint
        db = self.Session()
        db.add(_snap(models.RecentlyPlayed, BOB, 8, "prince", played_at=NOW))
        db.commit()
        db.close()
        self.assertEqual(after, self.taste(ALICE).fingerprint)


class BuildHomeTest(_FeedTestBase):
    async def test_new_profile_gets_only_the_editorial_home(self) -> None:
        home = await home_feed.build_home(NEWBIE)
        self.assertEqual(home, home_feed.preview_home(EDITORIAL))
        self.assertEqual(self.graph_calls, [])

    async def test_new_profile_never_sees_other_profiles_listening(self) -> None:
        await home_feed.build_home(ALICE)
        await home_feed.build_home(BOB)
        newbie = await home_feed.build_home(NEWBIE)
        ids = _all_ids(newbie)
        for leaked in ("spotify:journey", "spotify:prince", "spotify:toto",
                       "spotify:journey-t0", "spotify:prince-t0"):
            self.assertNotIn(leaked, ids)
        for heading in _headings(newbie):
            self.assertNotIn("More like", heading)
            self.assertNotEqual(heading, "Your favorite artists")

    async def test_each_profile_sees_its_own_personal_rows(self) -> None:
        alice = await home_feed.build_home(ALICE)
        bob = await home_feed.build_home(BOB)
        a_heads, b_heads = _headings(alice), _headings(bob)
        self.assertIn("More like Journey", a_heads)
        self.assertNotIn("More like Prince", a_heads)
        self.assertIn("More like Prince", b_heads)
        self.assertNotIn("More like Journey", b_heads)
        fav = next(s for s in bob.sections if s.heading == "Your favorite artists")
        self.assertEqual([a.id for a in fav.artists], ["spotify:prince"])
        # Bob's own songs only in his quick-access grid.
        self.assertTrue(all(t.id.startswith("spotify:prince") for t in bob.quick_access))

    async def test_personal_rows_come_before_editorial_ones(self) -> None:
        heads = _headings(await home_feed.build_home(ALICE))
        self.assertEqual(heads[0], "Jump back in")
        self.assertLess(heads.index("Your favorite artists"), heads.index("Trending songs"))
        self.assertEqual(heads[-2:], ["Trending songs", "Popular radio"])

    async def test_recommendations_are_new_to_the_listener(self) -> None:
        alice = await home_feed.build_home(ALICE)
        rec = next(s for s in alice.sections if s.heading == "Recommended for today")
        taste = self.taste(ALICE)
        for t in rec.tracks:
            self.assertNotIn(t.id, taste.known_track_ids)
        # From related artists Alice has not played, never her own artists.
        self.assertTrue(all(not t.id.startswith(("spotify:journey", "spotify:toto")) for t in rec.tracks))

    async def test_rebuild_reuses_the_cached_feed_until_taste_changes(self) -> None:
        await home_feed.build_home(ALICE)
        calls = len(self.graph_calls)
        await home_feed.build_home(ALICE)
        self.assertEqual(len(self.graph_calls), calls)
        db = self.Session()
        db.add(_snap(models.LikedTrack, ALICE, 3, "boston", created_at=NOW))
        db.commit()
        db.close()
        await home_feed.build_home(ALICE)
        self.assertGreater(len(self.graph_calls), calls)

    async def test_one_cache_entry_per_profile(self) -> None:
        for n in range(5):
            db = self.Session()
            db.add(_snap(models.RecentlyPlayed, ALICE, 20 + n, "journey", played_at=NOW))
            db.commit()
            db.close()
            await home_feed.build_home(ALICE)
        keys = [k for k in self.cache._store if k.startswith("home:profile:")]
        self.assertEqual(keys, [f"home:profile:{ALICE}"])

    async def test_new_profile_with_editorial_down_is_an_error_not_someone_elses_feed(self) -> None:
        self.editorial.return_value = None
        with self.assertRaises(httpx.HTTPError):
            await home_feed.build_home(NEWBIE)

    async def test_personal_rows_survive_editorial_outage(self) -> None:
        self.editorial.return_value = None
        heads = _headings(await home_feed.build_home(ALICE))
        self.assertIn("Your favorite artists", heads)
        self.assertNotIn("Trending songs", heads)


class ShowAllTest(_FeedTestBase):
    """Home carries a preview of each row; "Show all" opens the full row."""

    def setUp(self) -> None:
        super().setUp()
        # Journey with 40 neighbours, like Spotify's real related-artists list.
        GRAPHS_BIG = dict(GRAPHS)
        GRAPHS_BIG["spotify:journey"] = _graph("journey", [f"band{i}" for i in range(40)])
        async def big_graph(aid: str):
            return GRAPHS_BIG.get(aid)

        graph_patch = mock.patch.object(home_feed, "artist_graph", side_effect=big_graph)
        graph_patch.start()
        self.addCleanup(graph_patch.stop)

    async def test_home_rows_are_previews_with_their_full_size(self) -> None:
        home = await home_feed.build_home(ALICE)
        row = next(s for s in home.sections if s.id == "more-like-journey")
        self.assertEqual(len(row.artists), home_feed.PREVIEW_LIMIT)
        self.assertEqual(row.total, 40)

    async def test_show_all_lists_the_whole_row(self) -> None:
        preview = await home_feed.build_home(ALICE)
        full = await home_feed.home_section(ALICE, "more-like-journey")
        self.assertEqual(len(full.artists), 40)
        self.assertEqual(full.total, 40)
        # Same row, same order: the page continues what the home row showed.
        row = next(s for s in preview.sections if s.id == "more-like-journey")
        self.assertEqual([a.id for a in full.artists[: len(row.artists)]], [a.id for a in row.artists])

    async def test_show_all_is_per_profile(self) -> None:
        self.assertIsNone(await home_feed.home_section(BOB, "more-like-journey"))
        self.assertIsNone(await home_feed.home_section(NEWBIE, "favorite-artists"))

    async def test_editorial_rows_open_in_full_for_a_new_profile(self) -> None:
        big = HomeResponse(sections=[HomeSection(
            id="popular-artists", heading="Popular artists", kind="artist",
            artists=[_artist(f"star{i}") for i in range(50)],
        )])
        self.editorial.return_value = big
        home = await home_feed.build_home(NEWBIE)
        self.assertEqual((len(home.sections[0].artists), home.sections[0].total), (12, 50))
        full = await home_feed.home_section(NEWBIE, "popular-artists")
        self.assertEqual(len(full.artists), 50)

    async def test_unknown_section_is_none(self) -> None:
        self.assertIsNone(await home_feed.home_section(ALICE, "nope"))



class SectionEndpointTest(unittest.IsolatedAsyncioTestCase):
    async def test_missing_section_is_404(self) -> None:
        from fastapi import HTTPException

        from app.routers import catalog

        provider = mock.Mock(get_home_section=mock.AsyncMock(return_value=None))
        with mock.patch.object(catalog, "_catalog_provider_scoped", return_value=provider):
            with self.assertRaises(HTTPException) as ctx:
                await catalog.home_section("gone", profile_id=1)
        self.assertEqual(ctx.exception.status_code, 404)

    async def test_section_is_returned(self) -> None:
        from app.routers import catalog

        section = HomeSection(id="s", heading="S", kind="track", tracks=[], total=0)
        provider = mock.Mock(get_home_section=mock.AsyncMock(return_value=section))
        with mock.patch.object(catalog, "_catalog_provider_scoped", return_value=provider):
            self.assertIs(await catalog.home_section("s", profile_id=1), section)
        provider.get_home_section.assert_awaited_once_with("s")

    async def test_own_account_home_and_section_share_one_fetch(self) -> None:
        from app.services import spotify as spotify_provider

        full = HomeResponse(sections=[HomeSection(
            id="row", heading="Row", kind="artist", artists=[_artist(f"a{i}") for i in range(30)],
        )])
        live = mock.AsyncMock(return_value=full)
        with (
            mock.patch.object(spotify_provider, "metadata_cache", TTLCache()),
            mock.patch.object(spotify_provider.SpotifyProvider, "_home_live", live),
        ):
            provider = spotify_provider.SpotifyProvider(9)
            home = await provider.get_home()
            section = await provider.get_home_section("row")
        self.assertEqual((len(home.sections[0].artists), home.sections[0].total), (12, 30))
        self.assertEqual(len(section.artists), 30)
        live.assert_awaited_once()


class PersonalSectionsTest(unittest.TestCase):
    def _taste(self, artists: list[str], **kw) -> home_feed.Taste:
        return home_feed.Taste(
            top_artists=[home_feed.ArtistAffinity(f"spotify:{a}", a.title(), 1.0) for a in artists],
            **kw,
        )

    def test_more_like_skips_artists_without_neighbours(self) -> None:
        graphs = {
            "spotify:a": _graph("a", []),
            "spotify:b": _graph("b", ["x", "y", "z"]),
            "spotify:c": _graph("c", ["x", "y", "w"]),
            "spotify:d": _graph("d", ["q", "r", "s"]),
            "spotify:e": _graph("e", ["t", "u", "v"]),
        }
        sections = home_feed.personal_sections(self._taste(list("abcde")), graphs, {})
        more = [s.heading for s in sections if s.heading.startswith("More like")]
        self.assertEqual(more, ["More like B", "More like C", "More like D"])

    def test_playlist_rows(self) -> None:
        graphs = {f"spotify:{a}": _graph(a, ["x", "y", "z"]) for a in "abc"}
        sections = {s.heading: s for s in home_feed.personal_sections(self._taste(list("abc")), graphs, {})}
        best = sections["Best of artists"]
        self.assertEqual(best.kind, "playlist")
        self.assertEqual([p.name for p in best.playlists], ["This Is A", "This Is B", "This Is C"])
        based = sections["Based on your recent listening"].playlists
        # Shared by all three artists, so it ranks first; no "This Is" here.
        self.assertEqual(based[0].name, "Rock Classics")
        self.assertFalse(any(p.name.startswith("This Is") for p in based))

    def test_quick_access_merges_releases_of_one_song(self) -> None:
        recent = [
            Track(id="spotify:single", title="The Lazy Song", artist="Bruno Mars"),
            Track(id="spotify:albumcut", title="The Lazy Song", artist="Bruno Mars"),
            Track(id="spotify:other", title="Grenade", artist="Bruno Mars"),
        ]
        quick = home_feed._quick_access(home_feed.Taste(recent_tracks=recent))
        self.assertEqual([t.id for t in quick], ["spotify:single", "spotify:other"])


class AnonymousTransportTest(unittest.IsolatedAsyncioTestCase):
    """Personalised queries must never be sent with a relay owner's token."""

    async def test_anonymous_queries_use_logged_out_headers_only(self) -> None:
        anon_headers = mock.Mock(as_dict=lambda: {"authorization": "Bearer anon"})
        sent: list[dict] = []

        async def fake_execute(client, url, headers, *args, **kwargs):
            sent.append(headers)
            return {"data": {"home": {}}}

        with (
            mock.patch.object(transport, "get_guest_headers", mock.AsyncMock(return_value=anon_headers)) as guest,
            mock.patch.object(transport, "resolve_pathfinder_headers", mock.AsyncMock()) as relay,
            mock.patch.object(transport, "profile_uses_guest_metadata", mock.Mock()) as uses_guest,
            mock.patch.object(transport, "_execute_pathfinder", side_effect=fake_execute),
        ):
            await transport.pathfinder_query(
                7, operation_name="home", variables={}, sha256_hash="h", anonymous=True
            )
        guest.assert_awaited_once()
        relay.assert_not_awaited()
        uses_guest.assert_not_called()
        self.assertEqual(sent, [{"authorization": "Bearer anon"}])

    async def test_anonymous_and_own_session_are_exclusive(self) -> None:
        with self.assertRaises(ValueError):
            await transport.pathfinder_query(
                1, operation_name="home", variables={}, sha256_hash="h",
                anonymous=True, own_session=True,
            )

    async def test_editorial_home_is_fetched_anonymously(self) -> None:
        body = {"data": {"home": {"sectionContainer": {"sections": {"items": []}}}}}
        fetch = mock.AsyncMock(return_value=body)
        with (
            mock.patch.object(home_feed, "fetch_home", fetch),
            mock.patch.object(home_feed, "metadata_cache", TTLCache()),
        ):
            await home_feed.editorial_home()
        self.assertTrue(fetch.await_args.kwargs.get("anonymous"))

    async def test_artist_graph_is_fetched_anonymously(self) -> None:
        overview = mock.AsyncMock(return_value={"data": {"artist": {"uri": "spotify:artist:x", "profile": {"name": "X"}}}})
        with (
            mock.patch.object(home_feed, "query_artist_overview", overview),
            mock.patch.object(home_feed, "metadata_cache", TTLCache()),
        ):
            graph = await home_feed.artist_graph("spotify:x")
        self.assertTrue(overview.await_args.kwargs.get("anonymous"))
        self.assertEqual(graph.artist.name, "X")

    async def test_guest_provider_home_is_the_per_profile_feed(self) -> None:
        from app.services.spotify_guest import SpotifyGuestProvider

        built = HomeResponse()
        with mock.patch.object(home_feed, "build_home", mock.AsyncMock(return_value=built)) as build:
            self.assertIs(await SpotifyGuestProvider(42).get_home(), built)
        build.assert_awaited_once_with(42)

    async def test_own_account_home_uses_its_own_session(self) -> None:
        from app.services import spotify as spotify_provider

        home = mock.AsyncMock(return_value={"data": {"home": {}}})
        new = mock.AsyncMock(return_value={})
        with (
            mock.patch.object(spotify_provider, "fetch_home", home),
            mock.patch.object(spotify_provider, "fetch_whats_new", new),
        ):
            await spotify_provider.SpotifyProvider(5)._home_live()
        self.assertTrue(home.await_args.kwargs.get("own_session"))
        self.assertTrue(new.await_args.kwargs.get("own_session"))


class ArtistGraphParsingTest(unittest.TestCase):
    def test_related_artists_and_featuring_playlists(self) -> None:
        body = {"data": {"artist": {
            "id": "0rvjqX7ttXeg3mTy8Xscbt", "uri": "spotify:artist:0rvjqX7ttXeg3mTy8Xscbt",
            "profile": {"name": "Journey"},
            "discography": {"topTracks": {"items": []}},
            "relatedContent": {
                "relatedArtists": {"totalCount": 40, "items": [{
                    "id": "6IRouO5mvvfcyxtPDKMYFN", "uri": "spotify:artist:6IRouO5mvvfcyxtPDKMYFN",
                    "profile": {"name": "Foreigner"},
                    "visuals": {"avatarImage": {"sources": [{"url": "https://i.scdn.co/image/f", "width": 640, "height": 640}]}},
                }]},
                "featuring": {"totalCount": 8, "items": [{
                    "uri": "spotify:playlist:37i9dQZF1DZ06evO0c4xR6", "id": "37i9dQZF1DZ06evO0c4xR6",
                    "owner": {"name": "Spotify"}, "name": "This Is Journey",
                    "description": "This is Journey.",
                    "images": {"totalCount": 1, "items": [{"sources": [{"url": "https://pickasso/x", "width": None, "height": None}]}]},
                }]},
            },
        }}}
        graph = home_feed.parse_artist_graph(body)
        self.assertEqual(graph.artist.name, "Journey")
        self.assertEqual([a.name for a in graph.related], ["Foreigner"])
        self.assertEqual(graph.related[0].id, "spotify:6IRouO5mvvfcyxtPDKMYFN")
        playlist = graph.playlists[0]
        self.assertEqual((playlist.id, playlist.name, playlist.official),
                         ("spotify:37i9dQZF1DZ06evO0c4xR6", "This Is Journey", True))
        self.assertEqual(playlist.cover, "https://pickasso/x")

    def test_missing_artist_is_none(self) -> None:
        self.assertIsNone(home_feed.parse_artist_graph({"data": {"artist": {}}}))


class HomePlaylistMappingTest(unittest.TestCase):
    def test_playlist_rows_are_kept(self) -> None:
        body = {"data": {"home": {"sectionContainer": {"sections": {"items": [
            {
                "uri": "spotify:section:0JQ5DAzQHECxDlYNI6xD1g",
                "data": {"__typename": "HomeGenericSectionData", "title": {"transformedLabel": "Featured Charts"}},
                "sectionItems": {"items": [
                    {"uri": "spotify:playlist:37i9dQZEVXbNG2KDcFcKOF", "content": {
                        "__typename": "PlaylistResponseWrapper",
                        "data": {
                            "__typename": "Playlist", "name": "Top Songs - Global",
                            "uri": "spotify:playlist:37i9dQZEVXbNG2KDcFcKOF",
                            "description": "Your weekly update.",
                            "ownerV2": {"data": {"__typename": "User", "name": "Spotify", "uri": "spotify:user:spotify"}},
                            "images": {"items": [{"sources": [{"url": "https://charts-images/x.jpg", "width": None, "height": None}]}]},
                        },
                    }},
                    # Not a playlist uri: nothing to open, so it is dropped.
                    {"uri": "spotify:station:x", "content": {
                        "__typename": "PlaylistResponseWrapper",
                        "data": {"__typename": "Playlist", "name": "Odd", "uri": "spotify:station:x"},
                    }},
                ]},
            },
        ]}}}}}
        home = map_home_gql(body)
        self.assertEqual(len(home.sections), 1)
        section = home.sections[0]
        self.assertEqual((section.kind, section.heading), ("playlist", "Featured Charts"))
        self.assertEqual([p.name for p in section.playlists], ["Top Songs - Global"])
        self.assertTrue(section.playlists[0].official)


if __name__ == "__main__":
    unittest.main()
