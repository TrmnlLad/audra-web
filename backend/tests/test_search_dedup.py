"""Search must show each recording once.

The fixture is lifted from live production output for `q=hotel california` and
`q=blinding lights`: one recording, many release ids, no ISRC. Every rule in
`search_dedup.recording_key` is pinned here, and the live fixture asserts the
exact surviving ids so a regression in either direction (merging two different
recordings, or letting a duplicate through) fails loudly.
"""
from __future__ import annotations

import unittest

from app.schemas import Artist, SearchResults, Track
from app.services.search_dedup import (
    dedupe_artist_top_tracks,
    dedupe_search_results,
    dedupe_tracks,
    normalized_artist,
    normalized_title,
    recording_key,
)


def _t(
    id: str,
    title: str,
    artist: str = "Artist",
    *,
    album: str | None = None,
    duration: int = 200,
    isrc: str | None = None,
    explicit: bool | None = None,
) -> Track:
    return Track(
        id=id,
        title=title,
        artist=artist,
        album=album,
        duration=duration,
        isrc=isrc,
        explicit=explicit,
    )


# Live rows, in the order Spotify ranked them. Only the first of each
# recording should survive.
_EAGLES = [
    _t("spotify:40riOy7x9W7GXjyGp4pjAv", "Hotel California - 2013 Remaster", "Eagles",
       album="Hotel California (2013 Remaster)", duration=391),
    _t("spotify:4yS9mjJiE8dyC8EVg9vupQ", "Hotel California - 2013 Remaster", "Eagles",
       album="Legacy", duration=391),
    _t("spotify:5BLOXCKSpriar8wPQe93Rk", "Hotel California - 2013 Remaster", "Eagles",
       album="To the Limit: The Essential Collection", duration=391),
    _t("spotify:2vIRpCpsekN5TiWq3Ua2Ht", "Hotel California - 2013 Remaster", "Eagles",
       album="Eagles Greatest Hits Vol. 2", duration=391),
    _t("spotify:4Vn7TykT27PIygBiZjTR2s", "Hotel California - 2013 Remaster", "Eagles",
       album="The Very Best of the Eagles", duration=391),
    _t("spotify:21DMNxn3lLWYqaTm3MeGAn", "Hotel California - 2013 Remaster", "Eagles",
       album="40th Anniversary Expanded Edition", duration=391),
]

_BLINDING_LIGHTS = [
    _t("spotify:0VjIjW4GlUZAMYd2vXMi3b", "Blinding Lights", "The Weeknd",
       album="After Hours", duration=200),
    _t("spotify:0sf12qNH5qcw8qpgymFOqD", "Blinding Lights", "The Weeknd",
       album="Blinding Lights", duration=200),
    _t("spotify:kidzbop1", "Blinding Lights", "KIDZ BOP Kids",
       album="KIDZ BOP 2021", duration=181),
    _t("spotify:kidzbop2", "Blinding Lights", "KIDZ BOP Kids",
       album="KIDZ BOP Party Playlist!", duration=181),
    _t("spotify:kidzbop3", "Blinding Lights", "KIDZ BOP Kids",
       album="KIDZ BOP Ultimate Playlist", duration=182),
    _t("spotify:tebey1", "Blinding Lights (Country Version)", "Tebey",
       album="Blinding Lights (Country Version)", duration=191),
    _t("spotify:swims1", "Blinding Lights", "Teddy Swims",
       album="Blinding Lights", duration=213),
]


class LiveFixtureTest(unittest.TestCase):
    def test_hotel_california_collapses_to_one_row(self) -> None:
        out = dedupe_tracks(list(_EAGLES))
        self.assertEqual([t.id for t in out], ["spotify:40riOy7x9W7GXjyGp4pjAv"])

    def test_blinding_lights_keeps_each_distinct_recording(self) -> None:
        out = dedupe_tracks(list(_BLINDING_LIGHTS))
        self.assertEqual(
            [t.id for t in out],
            [
                "spotify:0VjIjW4GlUZAMYd2vXMi3b",  # The Weeknd, album cut first
                "spotify:kidzbop1",  # one Kidz Bop, not three
                "spotify:tebey1",  # country version is a re-recording
                "spotify:swims1",  # a cover is a different performer
            ],
        )

    def test_whole_fixture_is_stable_and_idempotent(self) -> None:
        rows = list(_EAGLES) + list(_BLINDING_LIGHTS)
        once = dedupe_tracks(rows)
        self.assertEqual(dedupe_tracks(once), once)
        # First occurrence wins and order is untouched.
        self.assertEqual(once[0].id, "spotify:40riOy7x9W7GXjyGp4pjAv")
        self.assertEqual(once[1].id, "spotify:0VjIjW4GlUZAMYd2vXMi3b")


class RecordingKeyRulesTest(unittest.TestCase):
    def test_same_id_twice_is_one_row(self) -> None:
        a = _t("x", "Song")
        self.assertEqual(len(dedupe_tracks([a, a])), 1)

    def test_same_isrc_is_one_row_regardless_of_title(self) -> None:
        a = _t("spotify:a1", "Song", isrc="USRC17607839")
        b = _t("spotify:a2", "Song (Remastered)", isrc="usrc17607839", duration=400)
        self.assertEqual([t.id for t in dedupe_tracks([a, b])], ["spotify:a1"])

    def test_isrc_beats_title_key(self) -> None:
        a = _t("spotify:a1", "Song", isrc="AAA")
        b = _t("spotify:a2", "Song", isrc="BBB")
        # Different ISRCs are different recordings even with identical titles.
        self.assertEqual(len(dedupe_tracks([a, b])), 2)

    def test_remaster_tags_are_the_same_master(self) -> None:
        variants = [
            "Hotel California",
            "Hotel California - 2013 Remaster",
            "Hotel California (Remastered 2019)",
            "Hotel California (Remastered)",
            "Hotel California - Single Version",
            "Hotel California (Album Version)",
            "Hotel California - 2013 Remaster (Deluxe Edition)",
            "Hotel California - From \"Some Film\" Soundtrack",
        ]
        keys = {recording_key(_t(f"id{i}", v, "Eagles", duration=391)) for i, v in enumerate(variants)}
        self.assertEqual(len(keys), 1, keys)

    def test_recording_changing_qualifiers_stay_apart(self) -> None:
        base = _t("b", "Song", "A", duration=200)
        for qualifier in (
            "Song - Live",
            "Song (Acoustic)",
            "Song - Remix",
            "Song (Sped Up)",
            "Song (Country Version)",
            "Song - Instrumental",
            "Song (Demo)",
            "Song - Radio Edit",
            "Song (Taylor's Version)",
        ):
            with self.subTest(qualifier=qualifier):
                other = _t("o", qualifier, "A", duration=200)
                self.assertNotEqual(recording_key(base), recording_key(other))

    def test_unknown_qualifier_is_kept_conservatively(self) -> None:
        a = _t("a", "Song", "A")
        b = _t("b", "Song (Bathroom Sessions)", "A")
        self.assertEqual(len(dedupe_tracks([a, b])), 2)

    def test_feat_is_dropped_only_when_credited_in_artist(self) -> None:
        credited = _t("a", "Song (feat. Guest)", "Main, Guest")
        plain = _t("b", "Song", "Main")
        self.assertEqual(recording_key(credited), recording_key(plain))

        uncredited = _t("c", "Song (feat. Guest)", "Main")
        self.assertNotEqual(recording_key(uncredited), recording_key(plain))

    def test_artist_normalisation_uses_first_artist(self) -> None:
        self.assertEqual(normalized_artist("Beyoncé & JAY-Z"), "beyonce")
        self.assertEqual(normalized_artist("A, B and C"), "a")
        self.assertEqual(normalized_artist("Drake feat. Future"), "drake")
        self.assertEqual(normalized_artist("Lil Nas X"), "lil nas x")

    def test_title_normalisation_strips_diacritics_and_case(self) -> None:
        self.assertEqual(normalized_title("Déjà Vu"), "deja vu")
        self.assertEqual(normalized_title("DÉJÀ VU - 2010 Remaster"), "deja vu")
        self.assertEqual(normalized_title("Déjà Vu (Live)"), "deja vu|live")

    def test_duration_tolerates_three_seconds(self) -> None:
        a = _t("a", "Song", "A", duration=391)
        b = _t("b", "Song", "A", duration=392)  # straddles a 3s bucket boundary
        c = _t("c", "Song", "A", duration=394)
        d = _t("d", "Song", "A", duration=395)
        self.assertEqual([t.id for t in dedupe_tracks([a, b])], ["a"])
        self.assertEqual([t.id for t in dedupe_tracks([a, c])], ["a"])
        self.assertEqual([t.id for t in dedupe_tracks([a, d])], ["a", "d"])
        # The printable key buckets, so far-apart durations never collide.
        self.assertNotEqual(recording_key(a), recording_key(_t("e", "Song", "A", duration=420)))

    def test_first_occurrence_wins(self) -> None:
        rows = [_t("second", "Song", album="Compilation"), _t("first", "Song", album="Album")]
        self.assertEqual([t.id for t in dedupe_tracks(rows)], ["second"])

    def test_explicit_and_clean_are_different_recordings(self) -> None:
        e = _t("e", "Song", explicit=True)
        c = _t("c", "Song", explicit=False)
        self.assertNotEqual(recording_key(e), recording_key(c))
        self.assertEqual(len(dedupe_tracks([e, c])), 2)

    def test_unknown_rating_matches_either(self) -> None:
        e = _t("e", "Song", explicit=True)
        c = _t("c", "Song", explicit=False)
        u = _t("u", "Song", explicit=None)
        self.assertEqual([t.id for t in dedupe_tracks([e, u])], ["e"])
        self.assertEqual([t.id for t in dedupe_tracks([u, c])], ["u"])
        self.assertEqual([t.id for t in dedupe_tracks([e, c, u])], ["e", "c"])

    def test_idempotent(self) -> None:
        rows = [
            _t("e", "Song", explicit=True),
            _t("u", "Song"),
            _t("c", "Song", explicit=False),
            _t("l", "Song - Live"),
            _t("l2", "Song (Live at Wembley)"),
        ]
        once = dedupe_tracks(rows)
        self.assertEqual(dedupe_tracks(once), once)


class BoundaryHelpersTest(unittest.TestCase):
    def test_search_results_tracks_deduped_albums_untouched(self) -> None:
        results = SearchResults(tracks=list(_EAGLES), albums=[], artists=[])
        out = dedupe_search_results(results)
        self.assertEqual(len(out.tracks), 1)
        self.assertEqual(out.degraded, [])

    def test_unchanged_results_are_returned_as_is(self) -> None:
        results = SearchResults(tracks=[_t("a", "One"), _t("b", "Two")])
        self.assertIs(dedupe_search_results(results), results)

    def test_artist_top_tracks_deduped(self) -> None:
        artist = Artist(id="ar", name="Eagles", top_tracks=list(_EAGLES))
        self.assertEqual(len(dedupe_artist_top_tracks(artist).top_tracks), 1)


if __name__ == "__main__":
    unittest.main()
