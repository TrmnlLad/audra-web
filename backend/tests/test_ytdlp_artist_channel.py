"""Regression tests for artist-channel ranking in the YouTube resolver.

Playing Boston's "Amanda" resolved to a random reupload — "Boston | Amanda
official video hd" by "ivan tro tv" — instead of Boston's own upload. Two
things combined to cause it:

  * YouTube Music's auto-generated artist channel came back from flat search as
    the bare artist name ("Boston"), not "Boston - Topic", so the topic test
    never matched and the strongest available signal scored nothing.
  * Reuploads gamed `_GOOD_TITLE_PHRASES` — any channel can put "official
    video" in a title — which was enough to outscore the real thing.

The fix makes an artist-channel match outweigh title-text bonuses. These tests
are pure scoring/offline (no network) so they stay fast and deterministic.

Stdlib unittest — pytest is not installed in the production venv.
"""
from __future__ import annotations

import unittest

from app.schemas import Track
from app.services.ytdlp import (
    Candidate,
    _artist_parts,
    _is_artist_channel,
    _rank,
    _rank_score,
)


def _track(title: str, artist: str, duration: int) -> Track:
    return Track(id="test:1", title=title, artist=artist, duration=duration)


def _cand(title: str, uploader: str, duration: int) -> Candidate:
    return Candidate(
        video_id=title[:8], title=title, uploader=uploader, duration=duration
    )


class IsArtistChannelTest(unittest.TestCase):
    def test_bare_artist_name_matches(self) -> None:
        """The exact failing case: flat search reports the channel as "Boston"."""
        self.assertTrue(_is_artist_channel("Boston", _artist_parts("Boston")))

    def test_topic_suffix_matches(self) -> None:
        self.assertTrue(_is_artist_channel("Boston - Topic", _artist_parts("Boston")))

    def test_official_and_vevo_suffixes_match(self) -> None:
        self.assertTrue(_is_artist_channel("Queen Official", _artist_parts("Queen")))
        self.assertTrue(_is_artist_channel("Rihanna VEVO", _artist_parts("Rihanna")))

    def test_unrelated_channel_does_not_match(self) -> None:
        """Suffix-stripping must not turn a reupload into an artist channel."""
        self.assertFalse(_is_artist_channel("Rock Songs", _artist_parts("Queen")))
        self.assertFalse(_is_artist_channel("ivan tro tv", _artist_parts("Boston")))
        self.assertFalse(
            _is_artist_channel("Stereo Classics", _artist_parts("Boston"))
        )

    def test_multi_artist_field_matches_any_part(self) -> None:
        parts = _artist_parts("Calvin Harris, Rihanna")
        self.assertTrue(_is_artist_channel("Rihanna", parts))

    def test_empty_uploader_is_not_a_match(self) -> None:
        self.assertFalse(_is_artist_channel("", _artist_parts("Boston")))


class AmandaRankingTest(unittest.TestCase):
    """The reported bug, reproduced with the real candidate set."""

    def setUp(self) -> None:
        self.track = _track("Amanda", "Boston", 272)
        self.official = _cand("Amanda", "Boston", 257)
        self.reupload = _cand(
            "Boston | Amanda official video hd", "ivan tro tv", 257
        )
        self.others = [
            _cand("Boston - Amanda (2021 Remaster)", "Stereo Classics", 257),
            _cand("Boston - Amanda (Lyrics)", "ALL MIXED", 258),
            _cand(
                "Boston   Amanda video audio edited & remastered HQ",
                "Mauricio batista de queiroz",
                261,
            ),
        ]

    def test_artist_channel_outranks_official_video_reupload(self) -> None:
        self.assertGreater(
            _rank_score(self.official, self.track),
            _rank_score(self.reupload, self.track),
        )

    def test_artist_channel_ranks_first_overall(self) -> None:
        candidates = [self.reupload, *self.others, self.official]
        self.assertIs(_rank(candidates, self.track)[0], self.official)

    def test_artist_channel_beats_every_other_candidate(self) -> None:
        best_other = max(
            _rank_score(c, self.track) for c in [self.reupload, *self.others]
        )
        self.assertGreater(_rank_score(self.official, self.track), best_other)


class ArtistChannelDoesNotOverrideSanityTest(unittest.TestCase):
    def test_wrong_duration_still_loses(self) -> None:
        """An artist-channel upload of the wrong length (live cut, interview)
        must not win on the channel bonus alone."""
        track = _track("Amanda", "Boston", 272)
        long_live = _cand("Amanda (Live 1987 full set)", "Boston", 1800)
        good_other = _cand("Boston - Amanda", "Stereo Classics", 271)
        self.assertGreater(
            _rank_score(good_other, track), _rank_score(long_live, track)
        )


if __name__ == "__main__":
    unittest.main()
