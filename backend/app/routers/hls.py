"""Retired HLS endpoints.

These served progressive Spotify playback: librespot fetched the encrypted OGG,
which was segmented and transcoded to iOS-playable ADTS AAC. Spotify is now a
metadata/search catalog only — all audio comes from YouTube via
`/api/stream/{id}`, which browsers stream natively over byte ranges — so there
is nothing for this pipeline to do.

They are kept as fast, dependency-free 410s rather than deleted because stale
browser bundles still poll them. That distinction matters: the live handlers
called into librespot, and each failing bootstrap (`BadCredentials`) blocked the
event loop long enough to starve the yt-dlp subprocess pipes, which made YouTube
resolution time out for *every* user. Answering immediately removes that
coupling; clients on the current bundle never call these at all.
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/hls", tags=["hls"])

_GONE = "HLS playback retired — all audio is served from /api/stream."


@router.get("/{raw_id}/master.m3u8")
async def master(raw_id: str, profile_id: int | None = None) -> None:
    raise HTTPException(status_code=410, detail=_GONE)


@router.get("/{raw_id}/{quality}.m3u8")
async def media(
    raw_id: str, quality: str, profile_id: int | None = None
) -> None:
    raise HTTPException(status_code=410, detail=_GONE)


@router.get("/{raw_id}/{quality}/{segname}")
async def segment(
    raw_id: str, quality: str, segname: str, profile_id: int | None = None
) -> None:
    raise HTTPException(status_code=410, detail=_GONE)
