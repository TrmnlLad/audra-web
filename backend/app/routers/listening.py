"""Read side of play-through telemetry.

Writes happen inside the device heartbeat (`devices._touch_and_list` →
`crud.record_listen_beat`); this router only aggregates `listen_sessions`.
Kept apart from `devices.py` so that file stays about devices.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Query
from fastapi.concurrency import run_in_threadpool

from .. import crud, models
from ..database import SessionLocal
from ..schemas import ListenSummary, ListenTrackStat

router = APIRouter(prefix="/api/profiles", tags=["listening"])


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _completion_pct(row: models.ListenSession) -> float | None:
    if row.duration_ms <= 0:
        return None
    return min(100.0, 100.0 * row.max_position_ms / row.duration_ms)


def aggregate_tracks(rows: list[models.ListenSession], *, limit: int) -> list[ListenTrackStat]:
    """Per-track totals, most recently played first. Pure, for tests."""
    by_track: dict[str, list[models.ListenSession]] = defaultdict(list)
    for row in rows:
        by_track[row.track_id].append(row)

    stats: list[ListenTrackStat] = []
    for track_id, sessions in by_track.items():
        # Rows arrive newest first, so the head carries the freshest snapshot.
        latest = sessions[0]
        pcts = [p for p in (_completion_pct(s) for s in sessions) if p is not None]
        last_at = max(_aware(s.last_beat_at) or _aware(s.started_at) for s in sessions)
        stats.append(
            ListenTrackStat(
                track_id=track_id,
                title=latest.track_title,
                artist=latest.track_artist,
                cover=latest.track_cover,
                plays=len(sessions),
                completions=sum(1 for s in sessions if s.completed),
                heard_sec=sum(int(s.heard_ms or 0) for s in sessions) // 1000,
                avg_completion_pct=round(sum(pcts) / len(pcts)) if pcts else 0,
                last_played_at=last_at,
            )
        )
    stats.sort(key=lambda s: s.last_played_at, reverse=True)
    return stats[:limit]


def aggregate_summary(rows: list[models.ListenSession]) -> ListenSummary:
    return ListenSummary(
        heard_sec=sum(int(r.heard_ms or 0) for r in rows) // 1000,
        sessions=len(rows),
        completions=sum(1 for r in rows if r.completed),
        distinct_tracks=len({r.track_id for r in rows}),
    )


def _load(profile_id: int, days: int) -> list[models.ListenSession]:
    since = datetime.now(timezone.utc) - timedelta(days=days)
    db = SessionLocal()
    try:
        return crud.list_listen_sessions_since(db, profile_id, since)
    finally:
        db.close()


@router.get("/{profile_id}/listening/tracks", response_model=list[ListenTrackStat])
async def listening_tracks(
    profile_id: int,
    days: int = Query(30, ge=1, le=365),
    limit: int = Query(50, ge=1, le=500),
) -> list[ListenTrackStat]:
    """What this profile actually heard, per track, over the last `days`."""
    rows = await run_in_threadpool(_load, profile_id, days)
    return aggregate_tracks(rows, limit=limit)


@router.get("/{profile_id}/listening/summary", response_model=ListenSummary)
async def listening_summary(
    profile_id: int,
    days: int = Query(30, ge=1, le=365),
) -> ListenSummary:
    rows = await run_in_threadpool(_load, profile_id, days)
    return aggregate_summary(rows)
