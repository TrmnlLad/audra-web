"""Ranking heuristics for YouTube stream resolution."""
from __future__ import annotations

from app.schemas import Track
from app.services.ytdlp import Candidate, _rank


def test_rank_prefers_official_audio_over_interview() -> None:
    track = Track(
        id="spotify:abc",
        title="Redbone",
        artist="Childish Gambino",
        duration=326,
    )
    candidates = [
        Candidate(
            video_id="interview",
            title="Producer Ludwig Göransson on making Redbone | Interview",
            uploader="Red Bull Music Academy",
            duration=1842,
        ),
        Candidate(
            video_id="official",
            title="Childish Gambino - Redbone (Official Audio)",
            uploader="Childish Gambino - Topic",
            duration=327,
        ),
        Candidate(
            video_id="plain",
            title="Redbone",
            uploader="Some Fan Channel",
            duration=320,
        ),
    ]
    ranked = _rank(candidates, track)
    assert ranked[0].video_id == "official"


def test_rank_penalizes_long_podcast_style_uploads() -> None:
    track = Track(id="1", title="Blinding Lights", artist="The Weeknd", duration=200)
    good = Candidate(
        video_id="good",
        title="The Weeknd - Blinding Lights (Official Audio)",
        uploader="The Weeknd - Topic",
        duration=203,
    )
    bad = Candidate(
        video_id="bad",
        title="The Weeknd explains Blinding Lights in interview",
        uploader="Music Podcast",
        duration=3600,
    )
    assert _rank([bad, good], track)[0].video_id == "good"
