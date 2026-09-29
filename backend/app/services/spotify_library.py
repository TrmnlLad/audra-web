"""Import a Spotify library (liked songs, playlists, recents) into Audra.

Runs as a **background job**, not inline on the request. A real library is
thousands of playlist tracks and takes minutes to page out of Pathfinder —
far longer than any sane client timeout. `POST /api/spotify/auth/sync` starts
the job and returns immediately; the client polls
`GET /api/spotify/auth/sync/status` for progress.

Two rules keep this from taking the whole backend down with it:

1. **No synchronous DB work on the event loop.** `crud` commits per row, so a
   few thousand inserts run straight through the loop and starve `/api/health`
   — at which point the launchd watchdog restarts the process mid-import.
   Every write here goes through `run_in_threadpool` with its own Session,
   batched so each page is one transaction.
2. **Network fetches are bounded-parallel.** Playlists are fetched with a
   semaphore rather than one at a time, and a single failing playlist is
   logged and skipped instead of aborting the whole import.
"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime
from dataclasses import dataclass, field
from typing import Any

from starlette.concurrency import run_in_threadpool

from .. import crud
from ..database import SessionLocal
from ..schemas import TrackSnapshot
from .cache import metadata_cache
from .spotify_gql import (
    fetch_library_playlists_page,
    fetch_library_tracks_page,
    fetch_playlist_full,
    fetch_recent_tracks,
)
from .spotify_gql_mapper import (
    map_library_track_item,
    map_playlist_gql,
    track_to_snapshot,
)
from .spotify_totp import SpotifyAuthError

logger = logging.getLogger(__name__)

# Spotify tolerates a handful of concurrent Pathfinder reads comfortably;
# beyond this it starts throttling and the import gets slower, not faster.
_PLAYLIST_CONCURRENCY = 5
_PAGE_LIMIT = 50
# Sanity bound, not a product limit. The old value (40) silently truncated
# real libraries — profiles here already carry 42+ playlists.
_MAX_PLAYLISTS = 500
_RECENTS_LIMIT = 20


@dataclass(slots=True)
class SpotifySyncResult:
    liked_imported: int = 0
    playlists_imported: int = 0
    playlist_tracks_imported: int = 0
    recents_imported: int = 0


@dataclass(slots=True)
class SyncProgress:
    """Live state of one profile's import. Mutated in place by the worker."""

    profile_id: int
    state: str = "running"  # running | done | error
    phase: str = "starting"  # starting | liked | playlists | recents | done
    liked_imported: int = 0
    playlists_imported: int = 0
    playlist_tracks_imported: int = 0
    recents_imported: int = 0
    playlists_total: int = 0
    playlists_done: int = 0
    playlists_failed: int = 0
    error: str | None = None
    started_at: float = field(default_factory=time.monotonic)
    finished_at: float | None = None

    @property
    def elapsed_sec(self) -> float:
        end = self.finished_at if self.finished_at is not None else time.monotonic()
        return round(end - self.started_at, 1)

    def as_result(self) -> SpotifySyncResult:
        return SpotifySyncResult(
            liked_imported=self.liked_imported,
            playlists_imported=self.playlists_imported,
            playlist_tracks_imported=self.playlist_tracks_imported,
            recents_imported=self.recents_imported,
        )


_jobs: dict[int, SyncProgress] = {}
_tasks: dict[int, asyncio.Task[None]] = {}


def get_sync_progress(profile_id: int) -> SyncProgress | None:
    return _jobs.get(profile_id)


def is_sync_running(profile_id: int) -> bool:
    task = _tasks.get(profile_id)
    return task is not None and not task.done()


async def start_library_sync(profile_id: int) -> SyncProgress:
    """Start an import, or return the in-flight one.

    Idempotent by design: double-clicking "Sync library" (or reconnecting while
    a sync is already running) must not launch a second importer against the
    same profile.
    """
    if is_sync_running(profile_id):
        return _jobs[profile_id]
    progress = SyncProgress(profile_id=profile_id)
    _jobs[profile_id] = progress
    _tasks[profile_id] = asyncio.create_task(_run_sync(profile_id, progress))
    return progress


async def _run_sync(profile_id: int, p: SyncProgress) -> None:
    try:
        p.phase = "liked"
        await _sync_liked(profile_id, p)
        p.phase = "playlists"
        await _sync_playlists(profile_id, p)
        p.phase = "recents"
        await _sync_recents(profile_id, p)
        metadata_cache.delete(f"spotify:home:{profile_id}")
        p.phase = "done"
        p.state = "done"
        logger.info(
            "library sync done for profile %s in %ss: %s liked, %s playlists "
            "(%s tracks), %s recents, %s playlists failed",
            profile_id,
            p.elapsed_sec,
            p.liked_imported,
            p.playlists_imported,
            p.playlist_tracks_imported,
            p.recents_imported,
            p.playlists_failed,
        )
    except SpotifyAuthError as exc:
        p.state = "error"
        p.error = str(exc) or "Spotify session expired — reconnect and try again."
        logger.warning("library sync auth failure for profile %s: %s", profile_id, exc)
    except asyncio.CancelledError:
        p.state = "error"
        p.error = "Sync was cancelled."
        raise
    except Exception as exc:  # noqa: BLE001 — surfaced to the client verbatim
        p.state = "error"
        p.error = f"{type(exc).__name__}: {exc}"
        logger.exception("library sync failed for profile %s", profile_id)
    finally:
        p.finished_at = time.monotonic()


# --------------------------------------------------------------------------- #
# DB writes — every one of these runs in a worker thread with its own Session
# --------------------------------------------------------------------------- #
def _persist_liked(
    profile_id: int, entries: list[tuple[TrackSnapshot, datetime | None]]
) -> int:
    db = SessionLocal()
    try:
        return crud.add_liked_bulk(db, profile_id, entries)
    finally:
        db.close()


def _persist_playlist(
    profile_id: int,
    uri: str,
    name: str,
    description: str | None,
    snaps: list[TrackSnapshot],
) -> None:
    db = SessionLocal()
    try:
        crud.upsert_spotify_playlist(
            db,
            profile_id,
            spotify_uri=uri,
            name=name,
            description=description,
            tracks=snaps,
        )
    finally:
        db.close()


def _persist_recents(profile_id: int, snaps: list[TrackSnapshot]) -> int:
    db = SessionLocal()
    try:
        for snap in snaps:
            crud.add_recent(db, profile_id, snap)
        return len(snaps)
    finally:
        db.close()


# --------------------------------------------------------------------------- #
# Liked songs
# --------------------------------------------------------------------------- #
def _added_at(item: dict[str, Any]) -> datetime | None:
    """Spotify's own 'date added' for a liked track.

    Carried through to `liked_tracks.created_at` so Audra's Liked Songs sorts
    exactly like Spotify's. Without it the list ends up in *insertion* order —
    which, because the importer walks newest-first, renders the library
    upside-down.
    """
    raw = (item.get("addedAt") or {}).get("isoString")
    if not raw:
        return None
    try:
        return datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None


async def _sync_liked(profile_id: int, p: SyncProgress) -> None:
    offset = 0
    while True:
        page = await fetch_library_tracks_page(
            profile_id, offset=offset, limit=_PAGE_LIMIT
        )
        block = _library_block(page, "tracks")
        items = block.get("items") or []
        if not items:
            break

        # Every item is passed through — not just unseen ones — so existing
        # rows get their created_at backfilled from Spotify's addedAt.
        entries: list[tuple[TrackSnapshot, datetime | None]] = []
        for item in items:
            track = map_library_track_item(item)
            if track is None:
                continue
            entries.append((track_to_snapshot(track), _added_at(item)))

        if entries:
            p.liked_imported += await run_in_threadpool(
                _persist_liked, profile_id, entries
            )

        total = int(block.get("totalCount") or 0)
        offset += len(items)
        if total and offset >= total:
            break


def _library_block(page: dict[str, Any], key: str) -> dict[str, Any]:
    me = ((page.get("data") or {}).get("me")) or {}
    library = me.get("library") or {}
    block = library.get(key) or {}
    return block if isinstance(block, dict) else {}


# --------------------------------------------------------------------------- #
# Playlists
# --------------------------------------------------------------------------- #
async def _collect_playlist_uris(profile_id: int) -> list[str]:
    uris: list[str] = []
    seen: set[str] = set()
    offset = 0
    while len(uris) < _MAX_PLAYLISTS:
        page = await fetch_library_playlists_page(
            profile_id, offset=offset, limit=_PAGE_LIMIT
        )
        me = ((page.get("data") or {}).get("me")) or {}
        block = me.get("libraryV3") or {}
        items = block.get("items") or []
        if not items:
            break
        for item in items:
            uri = ((item.get("item") or {}).get("_uri")) or ""
            if not uri.startswith("spotify:playlist:") or uri in seen:
                continue
            seen.add(uri)
            uris.append(uri)
            if len(uris) >= _MAX_PLAYLISTS:
                break
        total = int(block.get("totalCount") or 0)
        offset += len(items)
        if total and offset >= total:
            break
    return uris


async def _sync_playlists(profile_id: int, p: SyncProgress) -> None:
    uris = await _collect_playlist_uris(profile_id)
    p.playlists_total = len(uris)
    if not uris:
        return

    sem = asyncio.Semaphore(_PLAYLIST_CONCURRENCY)

    async def one(uri: str) -> None:
        async with sem:
            try:
                data = await fetch_playlist_full(profile_id, uri, own_session=True)
                name, description, tracks = map_playlist_gql(data)
                snaps = [track_to_snapshot(t) for t in tracks]
                await run_in_threadpool(
                    _persist_playlist, profile_id, uri, name, description, snaps
                )
                p.playlists_imported += 1
                p.playlist_tracks_imported += len(snaps)
            except SpotifyAuthError:
                raise
            except Exception:  # noqa: BLE001 — one bad playlist must not abort
                p.playlists_failed += 1
                logger.warning(
                    "skipping playlist %s for profile %s", uri, profile_id,
                    exc_info=True,
                )
            finally:
                p.playlists_done += 1

    results = await asyncio.gather(
        *(one(uri) for uri in uris), return_exceptions=True
    )
    # An expired session will fail every playlist — surface it rather than
    # reporting a "successful" import that silently wrote nothing.
    for res in results:
        if isinstance(res, SpotifyAuthError):
            raise res


# --------------------------------------------------------------------------- #
# Recently played
# --------------------------------------------------------------------------- #
async def _sync_recents(profile_id: int, p: SyncProgress) -> None:
    tracks = await fetch_recent_tracks(
        profile_id, limit=_RECENTS_LIMIT, own_session=True
    )
    if not tracks:
        return
    # Reversed so the most recently played lands last (newest `played_at`).
    snaps = [track_to_snapshot(t) for t in reversed(tracks)]
    p.recents_imported = await run_in_threadpool(_persist_recents, profile_id, snaps)


# --------------------------------------------------------------------------- #
# Convenience: run to completion (used by internal callers / tests)
# --------------------------------------------------------------------------- #
async def sync_library(profile_id: int) -> SpotifySyncResult:
    """Run an import to completion and return the counts."""
    progress = await start_library_sync(profile_id)
    task = _tasks.get(profile_id)
    if task is not None:
        await asyncio.shield(task)
    if progress.state == "error" and progress.error:
        raise RuntimeError(progress.error)
    return progress.as_result()
