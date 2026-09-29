"""Regression tests for recording-identity matching in the YouTube ranker.

The ranker resolves a Spotify catalog track to a YouTube upload. Getting the
*song* right is not enough — YouTube carries the official master alongside live
cuts, covers, karaoke backings and sped-up edits, and playing one of those
instead is the failure a listener actually notices.

Two bugs are pinned here:

  * Variant markers live in parentheses ("(Live)", "(cover)"), and the ranker's
    `_normalize` strips parenthetical suffixes. Detecting variants on the
    normalised text therefore saw nothing, so a cover scored as highly as the
    real recording and the "bare exact title" bonus was handed to
    "Amanda (Live in Boston 1987)".
  * Title text is free-form and anyone can type "official video" into it, so it
    must never outweigh channel identity, which only the artist controls.

Matching is SYMMETRIC: if the catalog track is itself a live or acoustic cut,
that version is the one we want and the studio take is the mismatch.

Stdlib unittest — pytest is not installed in the production venv. Pure scoring,
no network.
"""
from __future__ import annotations

import unittest

from app.schemas import Track
from app.services.ytdlp import (
    Candidate,
    _rank_all,
    _rank_score,
    _variant_set,
    is_confident,
)


def _track(title: str, artist: str, duration: int, album: str | None = None) -> Track:
    return Track(id="test:1", title=title, artist=artist, duration=duration, album=album)


def _cand(title: str, uploader: str, duration: int) -> Candidate:
    return Candidate(
        video_id=title[:11] or "x", title=title, uploader=uploader, duration=duration
    )


AMANDA = _track("Amanda", "Boston", 272, "Third Stage")


class VariantDetectionTest(unittest.TestCase):
    def test_parenthesised_markers_are_seen(self) -> None:
        """The original bug: `_normalize` strips "(cover)", hiding the variant."""
        self.assertIn("cover", _variant_set("Boston - Amanda (cover)"))
        self.assertIn("live", _variant_set("Amanda (Live in Boston 1987)"))
        self.assertIn("karaoke", _variant_set("Amanda - Boston (Karaoke Version)"))

    def test_multi_word_phrases_are_seen(self) -> None:
        self.assertIn("sped up", _variant_set("Amanda (sped up)"))
        self.assertIn("in the style of", _variant_set("Amanda (in the style of Boston)"))

    def test_substrings_do_not_false_positive(self) -> None:
        """Whole-token matching: "discover" is not a cover."""
        self.assertEqual(_variant_set("Discover the Delivery"), frozenset())

    def test_remaster_is_not_a_variant(self) -> None:
        # Boston's "Amanda" exists on YouTube only as a remaster; treating that
        # as a variant would reject the genuine article.
        self.assertEqual(_variant_set("Boston - Amanda (2021 Remaster)"), frozenset())


class OfficialRecordingRankingTest(unittest.TestCase):
    def test_artist_channel_beats_title_keyword_stuffing(self) -> None:
        official = _cand("Amanda", "Boston", 257)
        stuffed = _cand("Boston | Amanda official video hd", "ivan tro tv", 257)
        self.assertGreater(_rank_score(official, AMANDA), _rank_score(stuffed, AMANDA))

    def test_cover_loses_to_every_real_version(self) -> None:
        cover = _cand("Boston - Amanda (cover)", "SomeGuy Music", 260)
        reupload = _cand("Boston - Amanda (2021 Remaster)", "Stereo Classics", 257)
        self.assertGreater(_rank_score(reupload, AMANDA), _rank_score(cover, AMANDA))
        self.assertFalse(is_confident(cover, AMANDA))

    def test_karaoke_is_rejected(self) -> None:
        karaoke = _cand("Amanda - Boston (Karaoke Version)", "Sing King", 258)
        self.assertLess(_rank_score(karaoke, AMANDA), 0)
        self.assertFalse(is_confident(karaoke, AMANDA))

    def test_live_cut_from_the_artist_is_not_auto_played(self) -> None:
        """Right artist, right song, wrong recording — must not be confident."""
        live = _cand("Amanda (Live in Boston 1987)", "Boston", 270)
        self.assertFalse(is_confident(live, AMANDA))

    def test_wrong_song_by_right_artist_is_rejected(self) -> None:
        other = _cand("More Than a Feeling", "Boston", 285)
        self.assertFalse(is_confident(other, AMANDA))

    def test_official_studio_upload_is_confident(self) -> None:
        self.assertTrue(is_confident(_cand("Amanda", "Boston", 257), AMANDA))

    def test_topic_channel_is_confident(self) -> None:
        self.assertTrue(is_confident(_cand("Amanda", "Boston - Topic", 257), AMANDA))

    def test_ranking_puts_the_official_upload_first(self) -> None:
        pool = [
            _cand("Boston - Amanda (cover)", "SomeGuy Music", 260),
            _cand("Boston | Amanda official video hd", "ivan tro tv", 257),
            _cand("Amanda", "Boston", 257),
            _cand("Amanda - Boston (Karaoke Version)", "Sing King", 258),
        ]
        self.assertEqual(_rank_all(pool, AMANDA)[0].uploader, "Boston")


class SymmetricVariantTest(unittest.TestCase):
    """A live/acoustic catalog track should PREFER the matching recording."""

    def test_live_track_prefers_the_live_version(self) -> None:
        live_track = _track("Amanda - Live", "Boston", 270)
        live = _cand("Amanda (Live in Boston 1987)", "Boston", 270)
        studio = _cand("Amanda", "Boston", 257)
        self.assertGreater(
            _rank_score(live, live_track), _rank_score(studio, live_track)
        )

    def test_studio_track_prefers_the_studio_version(self) -> None:
        live = _cand("Amanda (Live in Boston 1987)", "Boston", 270)
        studio = _cand("Amanda", "Boston", 257)
        self.assertGreater(_rank_score(studio, AMANDA), _rank_score(live, AMANDA))


class ConfidenceGateTest(unittest.TestCase):
    def test_duration_mismatch_blocks_confidence(self) -> None:
        """A high score with the wrong length means the wrong cut (extended mix,
        album rip) — never auto-play it."""
        long_cut = _cand("Amanda", "Boston", 600)
        self.assertGreaterEqual(_rank_score(long_cut, AMANDA), 0)
        self.assertFalse(is_confident(long_cut, AMANDA))

    def test_unknown_durations_do_not_block_confidence(self) -> None:
        # Some catalog rows carry no duration; the gate must not deadlock on it.
        no_dur = _track("Amanda", "Boston", 0)
        self.assertTrue(is_confident(_cand("Amanda", "Boston", 257), no_dur))



class SearchRecallTest(unittest.TestCase):
    """Finding the song at all — the step before ranking it.

    "Life Or Death" by Magnus Ferrell offered five wrong options because the
    search never surfaced the right video. Two causes, both about the query
    budget rather than the scoring:

      * The two queries that run in parallel were near-duplicates — both
        "official audio" shapes — returning an identical result set, so half
        the budget was spent twice.
      * Escalation to the remaining queries was gated on candidate COUNT. Four
        videos from the artist's channel (none of them the song) satisfied it,
        so the plain "Artist - Title" query that finds the track never ran.
    """

    def test_first_two_queries_have_different_shapes(self) -> None:
        from app.services.ytdlp import _build_queries

        track = _track("Life Or Death", "Magnus Ferrell", 189, "Life Or Death")
        first, second = _build_queries(track)[:2]
        self.assertNotEqual(first, second)
        # One keyword-stuffed, one bare "Artist - Title" — the bare form is what
        # finds releases by artists who are not household names.
        self.assertIn("official audio", first)
        self.assertNotIn("official audio", second)
        self.assertEqual(second, "Magnus Ferrell - Life Or Death")

    def test_plain_artist_title_query_runs_early(self) -> None:
        from app.services.ytdlp import _build_queries

        track = _track("Life Or Death", "Magnus Ferrell", 189)
        self.assertIn("Magnus Ferrell - Life Or Death", _build_queries(track)[:2])

    def test_wrong_songs_by_the_right_artist_are_not_confident(self) -> None:
        """The count gate treated these as success; the confidence gate must not.

        Each is a real upload from Magnus Ferrell's own channel, so artist
        authority is maximal — only the title and duration say they are the
        wrong song.
        """
        track = _track("Life Or Death", "Magnus Ferrell", 189, "Life Or Death")
        for title, dur in [
            ("Magnus Ferrell - New Sensation (Visualizer)", 178),
            ("Magnus Ferrell - Ain't The Feeling", 175),
            ("Asleep Talking - Magnus Ferrell (visualizer)", 157),
            ("VLOG 5: STUDIO WORK", 182),
        ]:
            with self.subTest(title=title):
                self.assertFalse(
                    is_confident(_cand(title, "Magnus Ferrell", dur), track)
                )

    def test_the_real_upload_is_confident(self) -> None:
        track = _track("Life Or Death", "Magnus Ferrell", 189, "Life Or Death")
        self.assertTrue(
            is_confident(_cand("Life Or Death", "Magnus Ferrell", 190), track)
        )

    def test_slowed_reverb_edit_of_the_right_song_is_rejected(self) -> None:
        track = _track("Life Or Death", "Magnus Ferrell", 189, "Life Or Death")
        edit = _cand(
            "Life Or Death - Magnus Ferrell (Slowed and Reverb)", "CLUB AQUA", 253
        )
        self.assertFalse(is_confident(edit, track))


class SequelAndSpanishTitleTest(unittest.TestCase):
    """Adjacent songs, and titles that are not plain ASCII.

    Junior H's "Pakas en las Rakas" resolved to "Pacas en las Rakas II" — the
    sequel — and did so *confidently*, so the listener was never offered the
    shortlist. The sequel sits on the artist's own channel while the original
    is only on his label's, so channel authority (the ranker's strongest
    signal) actively pointed the wrong way. Title text was the only thing that
    could tell them apart, and a one-character spelling drift plus a roman
    numeral was not enough to do it.
    """

    TRACK = _track("Pakas en las Rakas", "Junior H", 250, "Atrapado en un Sueño")

    def test_sequel_marker_detected(self) -> None:
        from app.services.ytdlp import _sequel_marker

        self.assertEqual(_sequel_marker("Pacas en las Rakas II"), "2")
        self.assertEqual(_sequel_marker("Song Pt. 3"), "3")
        self.assertIsNone(_sequel_marker("Pakas en las Rakas"))

    def test_single_letter_and_years_are_not_sequels(self) -> None:
        """Guards against false positives that would reject correct matches."""
        from app.services.ytdlp import _sequel_marker

        self.assertIsNone(_sequel_marker("Malibu X"))   # a name, not part 10
        self.assertIsNone(_sequel_marker("Song 2020"))  # a year

    def test_sequel_on_the_artist_channel_loses_to_the_real_song(self) -> None:
        sequel = _cand("Pacas en las Rakas II", "Junior H", 258)
        real = _cand(
            "Junior H - Pakas en las Rakas (Letra/Lyric Video)",
            "Prajin Music Group",
            251,
        )
        self.assertGreater(_rank_score(real, self.TRACK), _rank_score(sequel, self.TRACK))

    def test_sequel_is_never_auto_played(self) -> None:
        sequel = _cand("Pacas en las Rakas II", "Junior H", 258)
        self.assertFalse(is_confident(sequel, self.TRACK))

    def test_the_real_upload_is_confident(self) -> None:
        real = _cand(
            "Junior H - Pakas en las Rakas (Letra/Lyric Video)",
            "Prajin Music Group",
            251,
        )
        self.assertTrue(is_confident(real, self.TRACK))

    def test_pitch_shifted_reupload_is_rejected(self) -> None:
        """432hz retunes are endemic in regional-Mexican uploads."""
        shifted = _cand("Pakas en las Rakas - Junior H (432hz)", "Rel Mex 432hz", 251)
        self.assertFalse(is_confident(shifted, self.TRACK))

    def test_accents_fold_so_spanish_titles_match(self) -> None:
        """Uploaders drop accents; the catalog keeps them. Both must match."""
        from app.services.ytdlp import _fold_diacritics, _title_fidelity

        self.assertEqual(_fold_diacritics("Corazón"), "Corazon")
        self.assertEqual(_title_fidelity("Corazon Serrano", "Corazón"), 1.0)

    def test_unrelated_title_fails_fidelity(self) -> None:
        from app.services.ytdlp import _title_fidelity

        self.assertLess(
            _title_fidelity("Se Amerita - Junior H", "Pakas en las Rakas"), 0.82
        )


class ExplicitRatingTest(unittest.TestCase):
    """Censored uploads are a different master, not a cosmetic difference.

    Lil Tecca's "SHOW ME UP" resolved to a bleeped upload. Spotify reports the
    rating per track (`contentRating: {label: "EXPLICIT"}`) and we were simply
    discarding it, so the ranker had no way to tell the radio edit from the
    album version. The flag now drives both the resolver and the "E" badge.
    """

    EXPLICIT = _track("SHOW ME UP", "Lil Tecca", 166)
    EXPLICIT.explicit = True
    CLEAN = _track("Clean Song", "Someone", 200)
    CLEAN.explicit = False
    UNKNOWN = _track("Mystery", "Someone", 200)  # provider gave no rating

    def test_clean_upload_rejected_for_an_explicit_track(self) -> None:
        for title in [
            "Lil Tecca - Show Me Up (Clean)",
            "Show Me Up - Censored",
            "Lil Tecca - Show Me Up (Radio Edit)",
            "Show Me Up (Bleeped)",
        ]:
            with self.subTest(title=title):
                cand = _cand(title, "Lil Tecca", 167)
                self.assertFalse(is_confident(cand, self.EXPLICIT))

    def test_untagged_upload_is_still_the_normal_case(self) -> None:
        """Most correct uploads say nothing about rating — they must not be
        penalised for the omission."""
        cand = _cand("Show Me Up", "Lil Tecca", 167)
        self.assertTrue(is_confident(cand, self.EXPLICIT))

    def test_explicit_upload_mildly_penalised_for_a_clean_track(self) -> None:
        from app.services.ytdlp import _censorship_penalty

        self.assertEqual(
            _censorship_penalty("Clean Song (Explicit)", self.CLEAN), -6
        )

    def test_unknown_rating_never_penalises(self) -> None:
        """None means "the provider did not say" — guessing would reject good
        matches on sources that report no rating at all (legacy library rows)."""
        from app.services.ytdlp import _censorship_penalty

        self.assertEqual(_censorship_penalty("Mystery (Clean)", self.UNKNOWN), 0)

    def test_clean_is_matched_as_a_whole_word(self) -> None:
        from app.services.ytdlp import _censorship_of

        self.assertIsNone(_censorship_of("Cleaning Out My Closet"))
        self.assertEqual(_censorship_of("Song (Clean)"), "clean")

    def test_parenthesised_rating_is_visible(self) -> None:
        """`_normalize` strips parentheses, which is where these labels live."""
        from app.services.ytdlp import _censorship_of

        self.assertEqual(_censorship_of("SHOW ME UP (Clean)"), "clean")
        self.assertEqual(_censorship_of("SHOW ME UP (Explicit)"), "explicit")


class MetaVideoTest(unittest.TestCase):
    """Videos ABOUT a song must never outrank the song.

    Bart Baker's "Royals Parody" resolved to "Royals Parody DELETED by Lorde's
    Publisher" — a video about the takedown. Meta videos are the worst case for
    this ranker by construction: they sit on the artist's OWN channel and
    repeat the song title verbatim, so channel authority (+12) and title
    overlap both point at them. The penalty therefore has to exceed what
    authority grants, or the two strongest signals conspire.
    """

    TRACK = _track("Royals Parody", "Bart Baker", 158)

    def test_takedown_video_loses_to_the_song(self) -> None:
        meta = _cand("Royals Parody DELETED by Lorde's Publisher", "Bart Baker", 133)
        song = _cand('Lorde - "Royals" PARODY', "Bart Baker", 240)
        self.assertGreater(_rank_score(song, self.TRACK), _rank_score(meta, self.TRACK))

    def test_announcement_video_is_rejected(self) -> None:
        hype = _cand("ROYALS PARODY IS BACK!!! WE WON!!!", "Bart Baker", 88)
        self.assertLess(_rank_score(hype, self.TRACK), 0)
        self.assertFalse(is_confident(hype, self.TRACK))

    def test_meta_videos_are_never_auto_played(self) -> None:
        for title in [
            "Royals Parody DELETED by Lorde's Publisher",
            "Why I Deleted Royals Parody",
            "Royals Parody - Copyright Claim Explained",
        ]:
            with self.subTest(title=title):
                self.assertFalse(
                    is_confident(_cand(title, "Bart Baker", 158), self.TRACK)
                )

    def test_a_song_whose_own_name_matches_is_not_punished(self) -> None:
        """Symmetric check: "The King Is Back" is a real title, not a meta video."""
        track = _track("The King Is Back", "Someone", 200)
        cand = _cand("The King Is Back", "Someone", 200)
        self.assertTrue(is_confident(cand, track))

if __name__ == "__main__":
    unittest.main()
