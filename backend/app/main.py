"""Audra backend: Spotify metadata + YouTube streaming pipeline + library."""
from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import select, text

from .database import Base, SessionLocal, engine
from . import models  # noqa: F401 — register all ORM tables before create_all
from .routers import (
    auth,
    catalog,
    devices,
    hls,
    library,
    listening,
    profiles,
    spotify_auth,
)
from .services import http_client, playback_resolver, youtube_fast, ytdlp
from .services.spotify_session_keeper import spotify_session_keeper
from .services.spotify_guest_pool_keeper import spotify_guest_pool_keeper


def _configure_logging() -> None:
    """Give the app's own loggers a handler and an INFO level.

    uvicorn configures only the `uvicorn.*` loggers, so without this everything
    this app logs below WARNING is discarded — which is why the per-request
    playback telemetry in `catalog._proxy_response` would otherwise only ever
    be visible on the failure branch. Seeing the healthy lines is the point:
    "this listener received 4 MB in 1.2s" is what makes a stalled stream stand
    out. Nothing else in the logging tree is touched.
    """
    logger = logging.getLogger("app")
    if logger.handlers:
        return
    handler = logging.StreamHandler()
    handler.setFormatter(
        logging.Formatter("%(levelname)s:    %(name)s %(message)s")
    )
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False


_configure_logging()


def _migrate_pin_hash() -> None:
    """Add profiles.pin_hash to pre-auth databases (no Alembic in this app)."""
    with engine.begin() as conn:
        cols = {row[1] for row in conn.execute(text("PRAGMA table_info(profiles)"))}
        if "pin_hash" not in cols:
            conn.execute(text("ALTER TABLE profiles ADD COLUMN pin_hash VARCHAR(255)"))


def _migrate_playlist_accent() -> None:
    """Add playlists.accent_color for custom playlist page gradients."""
    with engine.begin() as conn:
        cols = {row[1] for row in conn.execute(text("PRAGMA table_info(playlists)"))}
        if "accent_color" not in cols:
            conn.execute(
                text(
                    "ALTER TABLE playlists ADD COLUMN accent_color VARCHAR(9) "
                    "NOT NULL DEFAULT '#1db954'"
                )
            )


def _migrate_spotify_client_id() -> None:
    """Add profile_spotify_auth.spotify_client_id for Client-Token requests."""
    with engine.begin() as conn:
        cols = {
            row[1]
            for row in conn.execute(text("PRAGMA table_info(profile_spotify_auth)"))
        }
        if cols and "spotify_client_id" not in cols:
            conn.execute(
                text(
                    "ALTER TABLE profile_spotify_auth "
                    "ADD COLUMN spotify_client_id VARCHAR(64)"
                )
            )


def _migrate_playlist_spotify_uri() -> None:
    """Add playlists.spotify_uri for Spotify library import deduplication."""
    with engine.begin() as conn:
        cols = {row[1] for row in conn.execute(text("PRAGMA table_info(playlists)"))}
        if cols and "spotify_uri" not in cols:
            conn.execute(
                text("ALTER TABLE playlists ADD COLUMN spotify_uri VARCHAR(128)")
            )


def _migrate_device_remote_state() -> None:
    """Add the columns remote control needs to devices created before it."""
    additions = {
        "track_cover": "ALTER TABLE devices ADD COLUMN track_cover VARCHAR(600)",
        "duration_sec": (
            "ALTER TABLE devices ADD COLUMN duration_sec INTEGER NOT NULL DEFAULT 0"
        ),
        "volume": (
            "ALTER TABLE devices ADD COLUMN volume INTEGER NOT NULL DEFAULT 100"
        ),
        "position_ms": (
            "ALTER TABLE devices ADD COLUMN position_ms INTEGER NOT NULL DEFAULT 0"
        ),
        "last_command_id": (
            "ALTER TABLE devices ADD COLUMN last_command_id INTEGER NOT NULL DEFAULT 0"
        ),
    }
    with engine.begin() as conn:
        cols = {row[1] for row in conn.execute(text("PRAGMA table_info(devices)"))}
        if not cols:
            return
        for column, ddl in additions.items():
            if column not in cols:
                conn.execute(text(ddl))


def _migrate_monotonic_command_ids() -> None:
    """Make device command ids strictly increasing, forever.

    Ids are ack tokens: a device reports the highest id it has executed, and a
    controller treats "reported >= sent" as done. The table was created without
    AUTOINCREMENT, so SQLite reused ids once consumed rows were deleted, and a
    fresh command could be "acknowledged" before it was ever read. Rebuilds the
    table with AUTOINCREMENT (once) and, on every boot, keeps its sequence above
    every id any device has acknowledged.
    """
    with engine.begin() as conn:
        row = conn.execute(
            text("SELECT sql FROM sqlite_master WHERE type='table' AND name='device_commands'")
        ).first()
        if row is None:
            return
        if "AUTOINCREMENT" not in (row[0] or "").upper():
            conn.execute(text(
                "CREATE TABLE device_commands_new ("
                " id INTEGER PRIMARY KEY AUTOINCREMENT,"
                " device_id VARCHAR(64) NOT NULL,"
                " command VARCHAR(24) NOT NULL,"
                " payload TEXT,"
                " created_at DATETIME NOT NULL)"
            ))
            conn.execute(text(
                "INSERT INTO device_commands_new (id, device_id, command, payload, created_at)"
                " SELECT id, device_id, command, payload, created_at FROM device_commands"
            ))
            conn.execute(text("DROP TABLE device_commands"))
            conn.execute(text("ALTER TABLE device_commands_new RENAME TO device_commands"))
            conn.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_device_commands_device_id"
                " ON device_commands (device_id)"
            ))
        floor = conn.execute(text(
            "SELECT MAX(COALESCE((SELECT MAX(last_command_id) FROM devices), 0),"
            " COALESCE((SELECT MAX(id) FROM device_commands), 0))"
        )).scalar() or 0
        current = conn.execute(
            text("SELECT seq FROM sqlite_sequence WHERE name='device_commands'")
        ).scalar()
        if current is None:
            conn.execute(
                text("INSERT INTO sqlite_sequence (name, seq) VALUES ('device_commands', :s)"),
                {"s": floor},
            )
        elif current < floor:
            conn.execute(
                text("UPDATE sqlite_sequence SET seq = :s WHERE name='device_commands'"),
                {"s": floor},
            )


def _migrate_listen_sessions() -> None:
    """Ensure the play-through table and its open-session guard exist.

    Additive only. `create_all` creates `listen_sessions` on a database that
    predates it, but never adds an index to a table that already exists — so
    the partial unique index (one open session per device) is asserted here
    explicitly. Safe to run on every boot.
    """
    with engine.begin() as conn:
        tables = {
            row[0]
            for row in conn.execute(
                text("SELECT name FROM sqlite_master WHERE type = 'table'")
            )
        }
        if "listen_sessions" not in tables:
            return
        conn.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ux_listen_sessions_open_device "
                "ON listen_sessions (device_id) WHERE ended_at IS NULL"
            )
        )


def _migrate_retire_deezer() -> None:
    """Move every profile off the removed Deezer source (idempotent).

    Deezer was removed as a metadata provider. Profiles still set to it, and
    profiles that never chose (which used to default to Deezer), are moved to
    the Spotify guest pool — the same source a newly created profile gets.
    """
    with engine.begin() as conn:
        tables = {
            row[0]
            for row in conn.execute(text("SELECT name FROM sqlite_master WHERE type='table'"))
        }
        if "profile_metadata_sources" not in tables:
            return
        conn.execute(
            text(
                "UPDATE profile_metadata_sources SET source = 'spotify_guest' "
                "WHERE source NOT IN ('spotify', 'spotify_guest')"
            )
        )
        conn.execute(
            text(
                "INSERT INTO profile_metadata_sources (profile_id, source, updated_at) "
                "SELECT id, 'spotify_guest', CURRENT_TIMESTAMP FROM profiles "
                "WHERE id NOT IN (SELECT profile_id FROM profile_metadata_sources)"
            )
        )


def _warm_stream_memory_cache() -> None:
    """Hydrate the in-process stream cache from SQLite on boot (instant replays)."""
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc)
    db = SessionLocal()
    try:
        rows = db.scalars(
            select(models.StreamCache).where(models.StreamCache.expires_at > now)
        ).all()
        for row in rows:
            expires = row.expires_at
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=timezone.utc)
            ytdlp.remember(
                ytdlp.ResolvedStream(
                    track_id=row.track_id,
                    video_id=row.video_id,
                    url=row.stream_url,
                    container=row.container,
                    codec=row.codec,
                    bitrate=row.bitrate,
                    duration=row.duration,
                    expires_at=expires,
                )
            )
    finally:
        db.close()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Tables (no migrations; see ARCHITECTURE.md).
    Base.metadata.create_all(bind=engine)
    _migrate_pin_hash()
    _migrate_playlist_accent()
    _migrate_spotify_client_id()
    _migrate_playlist_spotify_uri()
    _migrate_device_remote_state()
    _migrate_listen_sessions()
    _migrate_monotonic_command_ids()
    _migrate_retire_deezer()
    _warm_stream_memory_cache()
    # One shared async client for the streaming proxy and CDN reads.
    client = httpx.AsyncClient(
        timeout=httpx.Timeout(15.0, connect=10.0, read=60.0),
        limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
        follow_redirects=True,
        headers={"Accept": "application/json"},
    )
    http_client.set_client(client)
    keeper = asyncio.create_task(spotify_session_keeper())
    pool_keeper = asyncio.create_task(spotify_guest_pool_keeper())
    # Re-extracts recently played tracks before their signed URLs expire, so
    # yesterday's songs are still instant this morning.
    refresher = asyncio.create_task(playback_resolver.refresher())
    try:
        yield
    finally:
        refresher.cancel()
        pool_keeper.cancel()
        keeper.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await refresher
        with contextlib.suppress(asyncio.CancelledError):
            await pool_keeper
        with contextlib.suppress(asyncio.CancelledError):
            await keeper
        await youtube_fast.aclose()
        await client.aclose()


app = FastAPI(title="Audra API", version="2.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=(
        r"https://[a-z0-9-]+\.trycloudflare\.com"
        r"|https://([a-z0-9-]+\.)?kurtschrute\.xyz"
        r"|http://(localhost|127\.0\.0\.1):\d+"
    ),
    allow_methods=["*"],
    allow_headers=["*"],
)


# Also the deploy agent's post-deploy check (deploy/deployer.py): a deploy that
# leaves this endpoint unhealthy is rolled back automatically.
@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(auth.router)
app.include_router(profiles.router)
app.include_router(spotify_auth.router)
app.include_router(catalog.router)
app.include_router(devices.router)
app.include_router(listening.router)
app.include_router(hls.router)
app.include_router(library.router)
