"""Tests for LRC parsing and provider-fanout duration selection."""
from __future__ import annotations

import unittest

from app.services.lyrics import (
    LyricsResult,
    LyricLine,
    parse_lrc,
    _duration_gap,
)


class ParseLrcTest(unittest.TestCase):
    def test_basic_timestamps(self) -> None:
        lines = parse_lrc("[00:08.05]She wanna blow me up\n[00:11.33]Again")
        self.assertEqual(lines[0], LyricLine(8050, "She wanna blow me up"))
        self.assertEqual(lines[1], LyricLine(11330, "Again"))

    def test_millisecond_and_centisecond_precision(self) -> None:
        # 2-digit fraction is centiseconds, 3-digit is milliseconds.
        self.assertEqual(parse_lrc("[01:02.5]x")[0].time_ms, 62500)
        self.assertEqual(parse_lrc("[01:02.500]x")[0].time_ms, 62500)
        self.assertEqual(parse_lrc("[01:02.05]x")[0].time_ms, 62050)

    def test_metadata_tags_are_skipped(self) -> None:
        # [ar:], [length:] carry no valid mm:ss and must not become lines.
        lines = parse_lrc("[ar:Lil Tecca]\n[length:02:46]\n[00:01.00]Real line")
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0].text, "Real line")

    def test_multiple_timestamps_per_line_expand(self) -> None:
        lines = parse_lrc("[00:10.00][00:40.00]Chorus")
        self.assertEqual(len(lines), 2)
        self.assertEqual([ln.time_ms for ln in lines], [10000, 40000])

    def test_output_is_time_sorted(self) -> None:
        lines = parse_lrc("[00:30.00]b\n[00:10.00]a")
        self.assertEqual([ln.text for ln in lines], ["a", "b"])

    def test_blank_lyric_lines_preserved_as_rests(self) -> None:
        lines = parse_lrc("[00:05.00]\n[00:07.00]word")
        self.assertEqual(lines[0].text, "")


class DurationGapTest(unittest.TestCase):
    def _result(self, dur: int) -> LyricsResult:
        return LyricsResult(source="lrclib", synced=[LyricLine(0, "x")], provider_duration=dur)

    def test_gap_is_absolute(self) -> None:
        self.assertEqual(_duration_gap(self._result(166), 170), 4)
        self.assertEqual(_duration_gap(self._result(174), 170), 4)

    def test_missing_duration_scores_zero_gap(self) -> None:
        self.assertEqual(_duration_gap(self._result(0), 170), 0)
        self.assertEqual(_duration_gap(self._result(170), 0), 0)


if __name__ == "__main__":
    unittest.main()


class ScaleMathTest(unittest.TestCase):
    """The duration-ratio correction: map LRC timeline onto the streamed audio."""

    def _scale(self, yt: int, src: int) -> float:
        # Mirror the clamp in the endpoint without importing FastAPI wiring.
        from app.routers.catalog import _LYRICS_SCALE_MIN, _LYRICS_SCALE_MAX

        if not yt or not src:
            return 1.0
        return max(_LYRICS_SCALE_MIN, min(_LYRICS_SCALE_MAX, yt / src))

    def test_gente_nueva_case(self) -> None:
        # 140s master, 148s YouTube upload → stretch ~5.7%.
        self.assertAlmostEqual(self._scale(148, 140), 1.0571, places=3)

    def test_clamped_when_duration_is_garbage(self) -> None:
        # A wrong video (double length) must not multiply timing by 2×.
        self.assertEqual(self._scale(300, 140), 1.25)
        self.assertEqual(self._scale(40, 140), 0.75)

    def test_no_scale_without_both_durations(self) -> None:
        self.assertEqual(self._scale(0, 140), 1.0)
        self.assertEqual(self._scale(148, 0), 1.0)
