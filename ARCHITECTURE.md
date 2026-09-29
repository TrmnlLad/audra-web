# Audra — Architecture & Engineering Specification

> **Audience:** engineers and LLM/SWE agents continuing work on this repository.
> This document describes how the system is wired **as it exists today**, verified
> against the running source, the live SQLite schema, and the installed launchd
> services — not against intent or older design notes.
>
> **Status:** production (single-machine, personal deployment). Running continuously
> under launchd on the owner's macOS machine.
>
> **Supersedes:** `Agent specs used/ARCHITECTURE.md` and `Agent specs used/README.md`.
> Those documents predate the Spotify integration, the auth/PIN system, the mobile
> PWA, the provider-abstraction layer, and the launchd deployment. Where they
> conflict with this document, **this document is correct**. They are retained only
> as historical design rationale.
>
> Load-bearing behavior that will break the app if changed is flagged **INVARIANT**.

> **Deezer was removed on 2026-09-22** (§5.5). Spotify is the only catalog; audio is
> YouTube-only (§5.7.0). Older sections below still describe Deezer where it used to
> sit — treat those passages as history; §5.5 is authoritative.

---

## Table of contents

1. [System overview](#1-system-overview)
2. [Runtime topology](#2-runtime-topology)
3. [Deployment & process management](#3-deployment--process-management)
4. [Repository layout](#4-repository-layout)
5. [Backend](#5-backend)
   - 5.1 [Application bootstrap & lifecycle](#51-application-bootstrap--lifecycle)
   - 5.2 [Data model](#52-data-model)
   - 5.3 [HTTP API surface](#53-http-api-surface)
   - 5.4 [Provider abstraction](#54-provider-abstraction)
   - 5.5 [Deezer provider](#55-deezer-provider)
   - 5.6 [Spotify integration](#56-spotify-integration)
   - 5.7 [Audio pipeline](#57-audio-pipeline-yt-dlp--streaming-proxy)
   - 5.8 [Caching architecture](#58-caching-architecture)
   - 5.9 [Identity, auth & cryptography](#59-identity-auth--cryptography)
   - 5.10 [Concurrency model](#510-concurrency-model)
6. [Frontend](#6-frontend)
7. [End-to-end data flows](#7-end-to-end-data-flows)
8. [Invariants & operational gotchas](#8-invariants--operational-gotchas)
9. [Known gaps & technical debt](#9-known-gaps--technical-debt)
10. [Extension guide](#10-extension-guide)

---

## 1. System overview

Audra is a **full-stack music streaming web application** — a Spotify-class UI backed
by a real metadata and audio-resolution pipeline. It runs as two long-lived local
processes plus a watchdog, serving a small, trusted group of users (family/friends
scale, ~5–6 concurrent profiles) over a Cloudflare tunnel.

### Core capabilities

| Capability | Implementation |
|---|---|
| **Catalog metadata** | Pluggable providers: **Deezer** (public API, no key), **Spotify** (per-profile authenticated), **Spotify Guest** (server-pooled sessions) |
| **Full-track audio** | Resolved from YouTube via the `yt-dlp` binary, relayed through a local Range-aware streaming proxy; Spotify native stream relay where available |
| **Fallback audio** | Deezer 30-second preview MP3 — guarantees the UI always has something playable |
| **Per-profile library** | Liked songs, playlists (CRUD), saved albums, recently-played — persisted in SQLite (WAL) |
| **Multi-profile auth** | Username + PBKDF2-hashed PIN, no shared account |
| **Spotify library import** | One-shot sync of liked tracks, playlists, and recents from a connected Spotify account |
| **Clients** | Responsive SPA — full desktop layout and a distinct installable mobile PWA |

### Design posture

- **No mock data.** Every track, image, artist, and section in the running app comes
  from a live provider through the backend.
- **Provider-agnostic core.** All providers normalize into the same Pydantic
  `Track`/`Album`/`Artist` shapes, so the UI and library never see provider-specific
  structures.
- **Composite entity IDs.** Every entity ID is `"{source}:{raw}"` (e.g.
  `deezer:903771442`, `spotify:4uLU6hMCjMI75M1A2tKUQC`), which is what allows one set
  of routes, one cache namespace, and one library schema to serve multiple providers.
- **Graceful degradation everywhere.** Stale-cache fallbacks on auth failure,
  preview-audio fallback on resolve failure, re-resolve-and-retry on CDN expiry.

> **Legal note (carried forward from the original spec, still applicable):** streaming
> full tracks sourced from YouTube violates YouTube's Terms of Service, and the
> Spotify integration uses undocumented internal endpoints. This is acceptable for the
> private, personal-scale deployment the owner chose. It is **not** suitable for
> public production without licensing. The Deezer preview path is the licensed-safe
> fallback.

---

## 2. Runtime topology

```
   Browser / installed PWA  (desktop + mobile)
              │
              │  https://<sub>.trycloudflare.com  or  https://*.kurtschrute.xyz
              ▼
     Cloudflare quick tunnel  ──────────────────────────┐
              │                                          │
              ▼                                          │
   vite preview  127.0.0.1:4173   ── proxy /api ─────────┤
   (serves frontend/dist, SPA)                           │
                                                         ▼
                                       FastAPI / uvicorn  127.0.0.1:8234
                                                │
                    ┌───────────────────────────┼───────────────────────────┐
                    ▼                           ▼                           ▼
            Deezer public API           Spotify internal APIs        yt-dlp subprocess
            (metadata + art +           (GraphQL catalog,            (YouTube audio URL
             30s previews)               auth, audio relay)           resolution)
                    │                           │                           │
                    └───────────────┬───────────┴───────────────────────────┘
                                    ▼
                        Range-aware streaming proxy
                        (httpx stream → client <audio>)
                                    │
                                    ▼
                          SQLAlchemy 2.0 → SQLite WAL
                             (backend/audra.db)
```

### Ports & bindings

| Process | Bind | Notes |
|---|---|---|
| Backend (uvicorn) | `127.0.0.1:8234` | **INVARIANT:** loopback only. Never bind `8000`/`8001` — those belong to the owner's other projects (a Telegram Mini App lives on `:8000`). |
| Frontend (vite preview) | `127.0.0.1:4173` | `strictPort: true` — fails loudly rather than drifting to another port. |
| Frontend (vite dev) | `0.0.0.0:5173` | `host: true` so LAN devices can reach the dev server. |

**INVARIANT:** the Vite `/api` proxy target must always equal the uvicorn port
(`frontend/vite.config.ts:23,38` → `http://127.0.0.1:8234`). Both `server` and
`preview` blocks carry the proxy; changing the backend port requires updating both.

**INVARIANT:** audio is always served **same-origin** through `/api/stream/{id}`.
This is what makes HTTP Range seeking work and sidesteps CORS and signed-URL expiry
on the upstream CDN. Never point an `<audio>` element at a raw upstream URL.

### Allowed origins

Two independent layers must agree for remote access to work:

1. **Vite `allowedHosts`** (`vite.config.ts:19,35`): `.trycloudflare.com`,
   `.kurtschrute.xyz`, `localhost`.
2. **Backend CORS** (`backend/app/main.py:131-140`), an `allow_origin_regex` (not a
   fixed list):
   ```
   https://[a-z0-9-]+\.trycloudflare\.com
   | https://([a-z0-9-]+\.)?kurtschrute\.xyz
   | http://(localhost|127\.0\.0\.1):\d+
   ```
   `allow_methods=["*"]`, `allow_headers=["*"]`. Note `allow_credentials` is **not**
   set (defaults to `False`) — the app carries no cookies of its own, so this is
   correct.

Because the tunnel hostname changes on every Cloudflare quick-tunnel restart, the
regex (rather than an allowlist) is deliberate.

---

## 3. Deployment & process management

Audra runs as **three launchd user agents** on macOS. Source of truth: `deploy/`.

### Services

| Label | Script | Purpose |
|---|---|---|
| `com.audra.backend` | `~/bin/audra-backend.sh` | `uvicorn app.main:app --host 127.0.0.1 --port 8234` from `backend/.venv` |
| `com.audra.frontend` | `~/bin/audra-frontend.sh` | Serves `frontend/dist` via `npx vite preview --host 127.0.0.1 --port 4173` |
| `com.audra.health-watch` | `~/bin/audra-health-watch.sh` | Watchdog — restarts the backend if it stops responding |

All three: `RunAtLoad=true`, `KeepAlive=true` (restart on crash), with
`ThrottleInterval` 5s / 10s / 30s respectively. `PATH` is pinned in the plists to
`/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` —
**this is how `yt-dlp` and `node` are found**; a launchd job does not inherit your
shell profile.

### Logs

| File | Contents |
|---|---|
| `/tmp/audra-backend.log` / `.err` | uvicorn stdout / stderr |
| `/tmp/audra-frontend.log` / `.err` | vite preview stdout / stderr |
| `/tmp/audra-health-watch.log` / `.err` | watchdog restart events |

### The watchdog (`deploy/audra-health-watch.sh`)

Polls `http://127.0.0.1:8234/api/health` every **30 s** with a 5 s timeout. After
**3 consecutive failures** it runs `launchctl kickstart -k gui/$(id -u)/com.audra.backend`,
logs a UTC-stamped line, resets the counter, and sleeps 15 s before resuming.

This exists to recover from a specific observed failure mode: **thread-pool
exhaustion hanging the backend** (the comment in the script names it directly). The
backend can be alive as a process but unable to serve requests — `KeepAlive` alone
would never notice, because the process hasn't died. The watchdog converts a soft
hang into a hard restart.

### Frontend build behavior

`deploy/audra-frontend.sh` **deliberately skips the build on boot** so the site is
back within seconds of a reboot. It only runs `npm run build` when `dist/index.html`
is missing, or when `AUDRA_FORCE_BUILD=1` is set.

> **Consequence:** after changing frontend source you must rebuild explicitly. A
> `launchctl kickstart` of `com.audra.frontend` alone will re-serve the **old**
> `dist/`. Use:
> ```bash
> cd frontend && npm run build
> launchctl kickstart -k gui/$(id -u)/com.audra.frontend
> # or: AUDRA_FORCE_BUILD=1 launchctl kickstart -k gui/$(id -u)/com.audra.frontend
> ```

### Install / reinstall

```bash
./deploy/install-services.sh
```
Copies the three scripts into `~/bin`, `chmod +x`, `launchctl bootout`s any existing
labels (ignoring errors), copies the plists into `~/Library/LaunchAgents/`, and
`launchctl bootstrap`s all three.

### Common operations

```bash
# Status
launchctl print gui/$(id -u)/com.audra.backend | head -20

# Restart a service
launchctl kickstart -k gui/$(id -u)/com.audra.backend

# Stop / start
launchctl bootout   gui/$(id -u)/com.audra.backend
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.audra.backend.plist

# Health
curl -s http://127.0.0.1:8234/api/health     # {"status":"ok"}

# Tail logs
tail -f /tmp/audra-backend.err
```

**INVARIANT:** never `pkill -f uvicorn` — the owner runs other uvicorn services on
this machine and the command string collides. Manage Audra only via its launchd
label or its own PID on `:8234`.

---

## 4. Repository layout

```
Audra/
├── ARCHITECTURE.md              ← this document
├── credentials.json             Spotify credential blob {username, credentials, type}
├── deploy/                      launchd plists + shell wrappers + installer
│   ├── audra-backend.sh  audra-frontend.sh  audra-health-watch.sh
│   ├── com.audra.{backend,frontend,health-watch}.plist
│   └── install-services.sh
├── Agent specs used/            HISTORICAL design notes (stale — see header)
│   ├── ARCHITECTURE.md  README.md  SPOTIFY.md
│   ├── AUDIO_EXTRACTION_PIPELINE.md  music-app-apis-reference.md
│   └── FRONTEND_CLONE.md  FRONTEND_POLISH_PROMPT.md
├── backend/
│   ├── requirements.txt         fastapi, uvicorn[standard], SQLAlchemy, pydantic,
│   │                            httpx, cryptography  (+ yt-dlp binary on PATH)
│   ├── audra.db (+ -wal, -shm)  SQLite, WAL mode, gitignored
│   ├── credentials.json         Spotify credential blob (backend-local copy)
│   ├── tests/                   stdlib unittest (`python -m unittest discover -s tests -t .`):
│   │                            search resilience + dedup, listening telemetry, devices,
│   │                            yt-dlp ranking/matching, lyrics, HLS, CDN resilience
│   └── app/
│       ├── main.py              lifespan, CORS, migrations, router registration
│       ├── database.py          engine, WAL pragmas, get_db dependency
│       ├── models.py            ORM models (see §5.2)
│       ├── schemas.py           Pydantic DTOs
│       ├── crud.py              synchronous DB operations
│       ├── security.py          PBKDF2 PIN hashing
│       ├── profile_response.py  ProfileRead assembly
│       ├── routers/             auth, profiles, spotify_auth, catalog, library,
│       │                        devices, listening, hls
│       └── services/            providers, Spotify stack (spotify_gql/ = transport +
│                                operations), search_dedup, yt-dlp, cache, crypto
└── frontend/
    ├── vite.config.ts  tailwind.config.ts  tsconfig*.json  .oxlintrc.json
    ├── index.html               PWA meta, Figtree font, iOS standalone tags
    ├── public/                  manifest.webmanifest, sw.js, icons
    ├── scripts/gen-icons.mjs    icon generation from icon-src.svg (@resvg/resvg-js)
    ├── dist/                    production build (served by vite preview)
    └── src/
        ├── main.tsx  App.tsx  pwa.ts  index.css
        ├── api/       client, auth, catalog, library, profiles, spotifyAuth
        ├── contexts/  PlayerContext, LibraryContext, SpotifySessionContext
        ├── hooks/     useProfile, useAsyncData, useBreakpoint, useMobileViewport
        ├── layouts/   MusicLayout
        ├── lib/       cn, time, apiError, trackCover, buildQuickAccess, …
        ├── pages/     AuthPortal, CreateProfile
        ├── types/     index.ts (domain types)
        └── components/  auth, main, mobile, player, playlist, rightpanel,
                         settings, sidebar, topbar, ui, views
```

---

## 5. Backend

**Stack:** FastAPI (`title="Audra API"`, `version="2.0.0"`) + SQLAlchemy 2.0 (typed
`Mapped`/`mapped_column`) + Pydantic v2 + httpx + SQLite (WAL). Python 3.14.

> **Environment note:** on Python 3.14 the bundled `pip`/`ensurepip` is broken on this
> machine. The venv was created with **`uv`**:
> ```bash
> uv venv .venv && uv pip install --python .venv -r requirements.txt
> ```
> `yt-dlp` is an external binary at `/opt/homebrew/bin/yt-dlp`, **not** a pip
> dependency. `ffmpeg` is **not** required — the pipeline proxies a single
> audio-only format, so there is never a merge step.

### 5.1 Application bootstrap & lifecycle

`main.py` is small and does exactly five things: run migrations, warm caches, create
the shared HTTP client, start background keepers, and mount routers.

**Startup sequence** (`main.py:98-126`, async `lifespan` context manager):

1. **`Base.metadata.create_all(bind=engine)`** (`main.py:101`) — creates any missing
   tables. `models` is imported at `main.py:14` *before* this call specifically so
   every ORM class is registered on `Base.metadata`.

2. **Four hand-rolled idempotent migrations.** There is **no Alembic**. Each opens
   `engine.begin()`, inspects `PRAGMA table_info(...)`, and `ALTER TABLE ... ADD COLUMN`
   only if the column is absent:

   | Function | Adds |
   |---|---|
   | `_migrate_pin_hash` (`main.py:21`) | `profiles.pin_hash VARCHAR(255)` |
   | `_migrate_playlist_accent` (`main.py:29`) | `playlists.accent_color VARCHAR(9) NOT NULL DEFAULT '#1db954'` |
   | `_migrate_spotify_client_id` (`main.py:42`) | `profile_spotify_auth.spotify_client_id VARCHAR(64)` |
   | `_migrate_playlist_spotify_uri` (`main.py:58`) | `playlists.spotify_uri VARCHAR(128)` |

   > **INVARIANT — how to evolve the schema:** `create_all` never alters an existing
   > table. Adding a column to a table that already exists in a deployed `audra.db`
   > **requires a matching `_migrate_*` function here**, called from `lifespan`. The
   > old spec's advice to "just delete `audra.db`" is **obsolete and destructive** —
   > the database now holds real user profiles, libraries, and Spotify credentials.

3. **`_warm_stream_memory_cache()`** (`main.py:68-95`) — selects every `StreamCache`
   row with `expires_at > now` and rehydrates the in-process yt-dlp memory cache via
   `ytdlp.remember(ytdlp.ResolvedStream(...))`, normalizing naive datetimes to UTC.
   This is why replaying a recently-played track after a restart is instant.

4. **One shared `httpx.AsyncClient`** (`main.py:108-113`):
   `timeout=Timeout(15.0, connect=10.0, read=60.0)`,
   `limits=Limits(max_connections=100, max_keepalive_connections=20)`,
   `follow_redirects=True`, default header `Accept: application/json`.
   Injected into the Deezer service with `deezer.set_client(client)` (`main.py:114`).

   > **INVARIANT:** this single client is reused for **both** Deezer metadata calls
   > **and** the audio streaming proxy (`catalog._open_upstream` retrieves it via
   > `deezer.get_client()`). Do not create per-request clients — it destroys the
   > keep-alive pool that makes range-seeking responsive.

5. **Two background keeper tasks** via `asyncio.create_task` (`main.py:115-116`):
   `spotify_session_keeper()` and `spotify_guest_pool_keeper()` — see §5.6.

**Shutdown** (`main.py:120-126`): both keepers are `.cancel()`ed and awaited under
`contextlib.suppress(asyncio.CancelledError)`, then `await client.aclose()`.

**Router registration** (`main.py:148-152`), in order: `auth`, `profiles`,
`spotify_auth`, `catalog`, `library`.

**Inline route:** `GET /api/health` → `{"status": "ok"}` (`main.py:143-145`). This is
the endpoint the launchd watchdog polls; keep it dependency-free and non-blocking.

There are **no custom exception handlers and no static mounts** — errors surface as
`HTTPException` raised in routers, and static assets are served by vite preview.

#### Database engine (`database.py`)

| Setting | Value | File:line |
|---|---|---|
| Path | `<backend>/audra.db` | `database.py:13-14` |
| URL | `sqlite:///<DB_PATH>` | `database.py:14` |
| Connect args | `check_same_thread=False`, `timeout=30` | `database.py:20-27` |
| Pool | `QueuePool`, `pool_size=10`, `max_overflow=20`, `pool_pre_ping=True` | `database.py:20-27` |
| Session factory | `sessionmaker(autocommit=False, autoflush=False)` | `database.py:40` |
| Base | `class Base(DeclarativeBase)` | `database.py:43-44` |
| DI dependency | `get_db()` generator, closes in `finally` | `database.py:47-53` |

**Per-connection PRAGMAs** (`database.py:30-38`, via `@event.listens_for(Engine, "connect")`):

```
journal_mode = WAL        -- concurrent readers alongside one writer
synchronous  = NORMAL     -- fsync tradeoff appropriate for WAL
foreign_keys = ON         -- REQUIRED: SQLite disables FK enforcement by default
busy_timeout = 30000      -- 30s, absorbs lock contention instead of erroring
```

> **INVARIANT:** `foreign_keys=ON` is what makes every `ON DELETE CASCADE` in the
> schema actually fire. Without it, deleting a profile silently orphans its entire
> library. Do not remove this pragma.

### 5.2 Data model

All user data is profile-scoped with `ON DELETE CASCADE`. Timestamps use
`_utcnow()` (`models.py`, timezone-aware UTC; SQLite hands them back naive, and every
reader re-attaches UTC before comparing).

#### Entity relationships

```
profiles (1)
   ├──(1:N)── liked_tracks              UNIQUE(profile_id, track_id)
   ├──(1:N)── playlists ──(1:N)── playlist_tracks   (ordered by position)
   ├──(1:N)── recently_played           (server-trimmed to newest 30; "what was tapped")
   ├──(1:N)── saved_albums              UNIQUE(profile_id, album_id)
   ├──(1:N)── devices ──(1:N)── device_commands     (consumed exactly once)
   ├──(1:N)── listen_sessions           (derived from heartbeats; "what was heard")
   ├──(1:1)── profile_metadata_sources  (which provider this profile browses with)
   └──(1:1)── profile_spotify_auth      (AES-GCM encrypted credentials)

stream_cache, track_video_choices, track_lyrics, lyrics_offsets
               — global, NOT profile-scoped, PK = track_id
```

#### `profiles` (`models.py:23-76`)

| Column | Type | Notes |
|---|---|---|
| `id` | Integer PK, indexed | |
| `username` | String(32), **unique**, indexed | matched case-insensitively at login |
| `display_name` | String(64) | |
| `pin_hash` | String(255), nullable | **NULL ⇒ legacy profile**, sets its PIN on first login |
| `bio` | Text, nullable | |
| `favorite_genre` | String(32), nullable | |
| `accent_color` | String(9), default `#1db954` | validated hex |
| `created_at` | DateTime(tz) | |

All child relationships use `cascade="all, delete-orphan"` + `passive_deletes=True`,
delegating cascade to SQLite.

#### `TrackSnapshotMixin` (`models.py:122-138`)

Shared denormalized track columns on `liked_tracks`, `playlist_tracks`, and
`recently_played`:

`track_id` String(64) **indexed**, `title` String(300), `artist` String(300),
`artist_id` String(64)?, `album` String(300)?, `album_id` String(64)?, `cover` Text?,
`cover_large` Text?, `duration` Integer=0, `isrc` String(16)?, `preview` Text?

> **Design rationale:** the library stores a **full snapshot of the track at save
> time**, not a foreign key to a catalog. This is deliberate — the catalog is remote
> and provider-dependent, so the library must render offline-of-provider without
> N+1 API calls, and a track must not vanish from a playlist because a provider
> delisted it. Library write endpoints therefore accept a `TrackSnapshot` body.

#### Remaining tables

| Table | Key columns | Notes |
|---|---|---|
| `liked_tracks` (`models.py:141`) | `id` PK, `profile_id` FK, `created_at` + mixin | `UNIQUE(profile_id, track_id)` = `uq_liked_profile_track` |
| `playlists` (`models.py:160`) | `name` String(120), `description` String(300)?, `accent_color` String(9), `spotify_uri` String(128)? **indexed** | `spotify_uri` is the dedup key for Spotify imports; `tracks` relationship is `order_by="PlaylistTrack.position"` |
| `playlist_tracks` (`models.py:188`) | `playlist_id` FK, `position` Integer, `added_at` + mixin | position assigned as `max(position)+1` on append |
| `recently_played` (`models.py:205`) | `profile_id` FK, `played_at` DateTime **indexed** + mixin | trimmed server-side to newest 30 |
| `saved_albums` (`models.py:221`) | `album_id` String(64) indexed, `title`, `artist`, `artist_id`?, `cover`?, `cover_large`?, `year`?, `track_count`? | `UNIQUE(profile_id, album_id)` = `uq_saved_profile_album` |
| `profile_metadata_sources` (`models.py:79`) | `profile_id` PK/FK, `source` String(16) default `"deezer"` | values: `deezer` \| `spotify` \| `spotify_guest` |
| `profile_spotify_auth` (`models.py:97`) | `profile_id` PK/FK, `encrypted_sp_dc` Text, `encrypted_access_token` Text?, `access_token_expires_at`?, `spotify_client_id` String(64)? | credentials AES-256-GCM encrypted at rest (§5.9) |
| `stream_cache` (`models.py:248`) | `track_id` String(64) **PK**, `video_id`, `stream_url` Text, `container`, `codec`?, `bitrate`, `duration`, `expires_at`, `resolved_at` | global resolved-audio cache; warmed into memory at boot |
| `listen_sessions` (`models.ListenSession`) | `id` PK, `profile_id` FK idx, `device_id` idx, `track_id` idx, `track_title`?, `track_artist`?, `track_cover`?, `started_at` idx, `last_beat_at`, `last_position_ms`, `last_playing`, `max_position_ms`, `heard_ms`, `duration_ms`, `completed`, `ended_at`? | **One row per (device, track) listening stretch, written by the heartbeat** (`crud.record_listen_beat`). Partial unique index `ux_listen_sessions_open_device` on `device_id WHERE ended_at IS NULL` = at most one open session per device. `heard_ms` = sum of forward deltas between consecutive beats whose *previous* beat was playing, each capped at elapsed wall time + 1.5 s (a suspended tab is not credited; a seek forward advances `max_position_ms` but credits nothing; a seek back changes nothing). `completed` = `max_position_ms ≥ 0.9 × duration_ms`. A device silent for > 2× `DEVICE_ONLINE_WINDOW_SEC` has its session closed lazily at `last_beat_at` on its next beat. Migration `_migrate_listen_sessions` asserts the index on boot. |

### 5.3 HTTP API surface

All routes are mounted under `/api`. **There is no authentication guard on any
endpoint** — see §5.9 for the (deliberate) trust model.

#### `auth` — prefix `/api/auth`

| Method | Path | Purpose | Request → Response | Errors |
|---|---|---|---|---|
| POST | `/api/auth/lookup` (`auth.py:34`) | Decide whether the UI shows "set a PIN" or "enter your PIN" | `AuthLookup{username}` → `AuthLookupResponse{exists, has_pin, display_name?, accent_color?}` | — |
| POST | `/api/auth/set-pin` (`auth.py:47`) | First-time PIN setup, **only** when `pin_hash IS NULL` | `PinPayload{username, pin}` → `ProfileRead` | 404 no user, 409 PIN already set |
| POST | `/api/auth/login` (`auth.py:67`) | Verify PIN | `PinPayload` → `ProfileRead` | 401 bad user or PIN |

Username lookup is case-insensitive via `func.lower(...)` (`_get_by_username`, `auth.py:27-31`).

#### `profiles` — prefix `/api/profiles`

| Method | Path | Purpose | Notes |
|---|---|---|---|
| GET | `/api/profiles` (`profiles.py:22`) | List all profiles, newest first | → `list[ProfileRead]` |
| POST | `/api/profiles` (`profiles.py:69`) | Create profile → **201** | `ProfileCreate`; hashes PIN; **initializes metadata source to `spotify_guest`** (`profiles.py:88`); 409 if username taken |
| GET | `/api/profiles/{profile_id}` (`profiles.py:59`) | Fetch one | 404 if missing |
| GET | `/api/profiles/{profile_id}/metadata-source` (`profiles.py:28`) | Current provider | → `MetadataSourceUpdate{source}` |
| PUT | `/api/profiles/{profile_id}/metadata-source` (`profiles.py:39`) | Change provider | 403 if switching to `spotify` without Spotify auth; 400 invalid source |

#### `spotify_auth` — prefix `/api/spotify/auth`

| Method | Path | Purpose | Notes |
|---|---|---|---|
| GET | `/api/spotify/auth/status` (`spotify_auth.py:39`) | Connection status | query `profile_id` → `SpotifyAuthStatus{connected, expires_at?}` |
| POST | `/api/spotify/auth/login-url` (`spotify_auth.py:51`) | Static Spotify accounts URL | → `SpotifyLoginUrl{url}` |
| POST | `/api/spotify/auth/refresh` (`spotify_auth.py:56`) | Proactively refresh the web-player token | 400 if not connected |
| POST | `/api/spotify/auth/callback` (`spotify_auth.py:76`) | Connect using an `sp_dc` cookie | `SpotifyAuthCallback{profile_id, sp_dc}`; schedules `refresh_guest_catalog_pool` **and** `_run_library_sync` as `BackgroundTasks` |
| POST | `/api/spotify/auth/sync` | **Start** a background library import; returns immediately | → `SpotifySyncStatus`. Idempotent — returns the in-flight job if one is running rather than starting a second |
| GET | `/api/spotify/auth/sync/status` | Poll import progress | query `profile_id` → `SpotifySyncStatus{state, phase, liked_imported, playlists_imported, playlist_tracks_imported, recents_imported, playlists_total, playlists_done, playlists_failed, elapsed_sec, error}` |
| POST | `/api/spotify/auth/logout` (`spotify_auth.py:113`) | Disconnect → **204** | reverts source `spotify`→`deezer`, invalidates the guest pool |

`_run_library_sync` opens its own `SessionLocal` (`spotify_auth.py:31-36`) because it
runs after the response has been returned.

#### `catalog` — prefix `/api`

Every catalog endpoint accepts optional `profile_id` and `source` query params, which
flow into `resolve_provider` (§5.4) via `_catalog_provider_scoped` (`catalog.py:124-133`).

| Method | Path | Purpose | Notes |
|---|---|---|---|
| GET | `/api/search` (`catalog.search`) | Search | `q` (min length 1), `limit=20` → `SearchResults{tracks, albums, artists, playlists, top_kind, degraded, stale}`. **`playlists`** are Spotify's public playlists — `official` (owner `spotify:user:spotify` or a `37i9dQZF1…` id: editorial and generated mixes) and community-curated — from `searchDesktop`'s `playlists` section (now a *rendered* section: its partial failures WARN and name `degraded`). **`top_kind`** is the entity type of Spotify's first top result (`track`/`artist`/`album`/`playlist`); the client leads with that section ("80s songs" → playlists, "drake" → artist). **Tracks are deduped per recording** at the router (`services/search_dedup.py`, provider-agnostic, first occurrence wins — see §5.6.7). `degraded` ⊆ `{tracks, albums, artists}` names rendered sections upstream failed to return; `stale=true` means the 24 h stale grace served it. Every section empty + `degraded` non-empty is **still 200** (the client shows an error with Retry, never "no results"). 504 on timeout with no stale copy, 502 on httpx error |
| GET | `/api/home` (`catalog.py:171`) | Home feed | → `HomeResponse`; wrapped in a **25 s `asyncio.wait_for`** → 504 on timeout, 502 on httpx error |
| GET | `/api/albums/{album_id}` (`catalog.py:190`) | Album detail | 404 if not found |
| GET | `/api/artists/{artist_id}` (`catalog.py:205`) | Artist detail | 404 if not found; `top_tracks` deduped per recording like search (album tracklists and playlists are **not** deduped — a playlist may legitimately hold a song twice) |
| GET | `/api/tracks/{track_id}` (`catalog.py:220`) | Track detail | provider chosen by ID-aware `_provider_for_track` (`catalog.py:136-149`) |
| GET | `/api/tracks/{track_id}/stream-info` (`catalog.stream_info`) | Duration + match confidence | → `StreamInfo{…, needs_choice}`. **Answers after the pick, not after extraction** (§5.7.0); extraction continues in the background |
| GET | `/api/stream/{track_id}` (`catalog.stream`) | **Range-aware audio proxy** | honors `Range`. Cold: serves the first MiB from the bridge URL and stitches the full URL on at the next byte (§5.7.0). Cached: on upstream 403/410, first re-extracts the **same** video, then (second failure) searches afresh |
| GET | `/api/catalog/playlists/{playlist_id}` (`catalog.catalog_playlist`) | **Public Spotify playlist** (editorial or community) + one page of tracks | `offset`, `limit≤200` (default 100) → `CatalogPlaylistPage{…CatalogPlaylist, tracks, offset, total, saved_playlist_id?}`. Read through the profile's access mode (never `own_session`); cached 15 min, shared across profiles. Tracks are **not** deduped (a playlist can hold a song twice). NotFound union → 404 |
| POST | `/api/profiles/{profile_id}/catalog-playlists/{playlist_id}` (`catalog.save_catalog_playlist`) | Copy a public playlist into the library | → `CatalogPlaylistSaved{playlist_id, track_count, truncated}`. Up to 1000 tracks, 200 per request. Upserts by `spotify_uri`, so saving again refreshes the same library playlist |
| POST | `/api/playback/prefetch` (`catalog.prefetch`) | Warm the first rows of a list | `{profile_id?, surface, tracks[≤20]}` → **202** `{scheduled}`. Resolves the first 5 at prefetch priority. Server-known metadata wins over the client's for the same id |
| GET | `/api/preview?url=` | **Same-origin proxy for 30s preview clips** | Range-aware; strict CDN host allowlist (`p.scdn.co`, `*.dzcdn.net`); `Cache-Control: public, max-age=3600` |

#### `library` — prefix `/api`

Every profile-scoped endpoint calls `_require_profile` (`library.py:26-30`, 404 if
absent). `_summary` (`library.py:33-42`) builds `PlaylistSummary` with
`track_count=len(pl.tracks)` and `cover=crud._playlist_cover(pl)` (first track's art).

**Liked songs**

| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/profiles/{profile_id}/liked` (`library.py:48`) | → `list[Track]` |
| GET | `/api/profiles/{profile_id}/liked/ids` (`library.py:54`) | → `list[str]` (drives every heart icon in the UI) |
| PUT | `/api/profiles/{profile_id}/liked` (`library.py:60`) | `TrackSnapshot` → 204 |
| DELETE | `/api/profiles/{profile_id}/liked/{track_id}` (`library.py:68`) | → 204 |

**Playlists**

| Method | Path | Body → Response |
|---|---|---|
| GET | `/api/profiles/{profile_id}/playlists` (`library.py:82`) | → `list[PlaylistSummary]` |
| POST | `/api/profiles/{profile_id}/playlists` (`library.py:88`) | `PlaylistCreate` → `PlaylistDetail` (201) |
| GET | `/api/playlists/{playlist_id}` (`library.py:110`) | → `PlaylistDetail` |
| PATCH | `/api/playlists/{playlist_id}` (`library.py:120`) | `PlaylistUpdate` → `PlaylistSummary` |
| DELETE | `/api/playlists/{playlist_id}` (`library.py:133`) | → 204 |
| POST | `/api/playlists/{playlist_id}/tracks` (`library.py:141`) | `TrackSnapshot` → 204 |
| DELETE | `/api/playlists/{playlist_id}/tracks/{track_id}` (`library.py:153`) | → 204 |

> ⚠️ The `/api/playlists/{id}` routes are **not profile-scoped and perform no
> ownership check**. Any caller holding a playlist id can read, mutate, or delete it.
> See §9.

**Recently played & saved albums**

| Method | Path | Notes |
|---|---|---|
| GET | `/api/profiles/{profile_id}/recently-played` (`library.py:169`) | `async`; enriches art via `enrich_tracks_art`, backfills covers through `crud.patch_recent_covers` in the threadpool |
| POST | `/api/profiles/{profile_id}/recently-played` (`library.py:188`) | `async`; `enrich_snapshot_art` before store; server trims to 30 |
| GET | `/api/profiles/{profile_id}/albums` (`library.py:203`) | `async`; `list_saved_albums_enriched` backfills missing artist from Deezer |
| GET | `/api/profiles/{profile_id}/albums/ids` (`library.py:213`) | → `list[str]` |
| PUT | `/api/profiles/{profile_id}/albums` (`library.py:221`) | `AlbumSnapshot` → 204 |
| DELETE | `/api/profiles/{profile_id}/albums/{album_id}` (`library.py:231`) | → 204 |

#### `devices` — prefix `/api/devices`

Pull-based multi-device sessions (`devices.py` module docstring). `POST /heartbeat`
reports this device's state and returns the profile's device list; **the same call
folds the beat into `listen_sessions`** via `crud.record_listen_beat`, inside the same
threadpool call as `touch_device`. Telemetry is wrapped: any exception is logged at
WARNING on `app.routers.devices` and the heartbeat still returns the device list. The
watch fingerprint (`_fingerprint`) reads only `DeviceRead`, so a telemetry write never
wakes a watcher. The client adds exactly two forced beats: one from the player's
track-ended path at `position = duration` (via the `audra:track-ended` window event,
`lib/playbackEvents.ts`), and one on `pagehide` / `visibilitychange → hidden` while
playing, sent with `navigator.sendBeacon` so a closing tab still lands it
(`api/devices.ts: heartbeatBeacon`).

**Reliability contract (2026-09-22 refactor):**

- **Heartbeat upserts.** It carries `name`/`kind`; a missing row is recreated
  (`crud.touch_device`). There is no separate register step on the client, so a
  failed register can no longer leave a device beating into nothing.
- **Presence comes from the command poll too.** Each poll calls
  `crud.mark_device_seen`; a device whose poll turns is online even when its
  timers are throttled (hidden desktop tabs). An unknown device gets **410** and
  the client re-beats (upsert) and polls again. A device coming back online wakes
  the profile's watchers at once.
- **The command loop is never gated on visibility.** A background desktop tab
  playing music obeys transfer/pause/skip. (A hidden iOS PWA is suspended by the
  OS regardless.)
- **Resume cuts stale requests.** `visibilitychange→visible`, `pageshow` and
  `online` abort both in-flight long polls and re-issue at once; heartbeats retry
  on 1→2→4…15 s backoff instead of waiting for the idle timer.
- **Commands expire** after `crud.COMMAND_TTL_SEC` (90 s) — never delivered late.
- **Listing:** devices unseen for `DEVICE_LIST_MAX_AGE_DAYS` (14) are hidden;
  offline rows duplicating a listed `(name, kind)` collapse (`devices._visible`).
- **Command ids are strictly increasing** (`device_commands` is AUTOINCREMENT;
  `main._migrate_monotonic_command_ids` rebuilt the legacy table and keeps the
  sequence above every device's `last_command_id`). Ids are ack tokens; before this
  SQLite reused them once the queue drained, so new commands looked pre-acknowledged.
- **Ack = execution, with a deadline.** A controller expects the target's
  `last_command_id` to reach the sent id within `ACK_EXPECT_MS` (3.5 s). Otherwise the
  target is *unresponsive* (asleep iPhone): if nothing is sounding, the controller
  withdraws the queue (`DELETE /api/devices/{id}/commands`) and plays here
  (`missedAckAction` → `take-over`); if the target is still sounding it shows
  "<device> isn't responding · Play here" rather than double-play.
- **Commands carry `expires_at_ms`** (created + `COMMAND_TTL_SEC`); a device skips
  (but acks) anything past it, so a reply delivered to a frozen phone never starts
  music when the phone wakes.
- **Picker semantics** (`lib/remotePlayback.ts: resolvePick`, Spotify Connect):
  music playing here → transfer; music on a controlled device → *relay* (`yield`
  with `to`, so the holder sends its real queue); tapped device holds the music →
  connect as remote; paused here → transfer and play.

#### Rapid-switch resilience (2026-09-24)

- `youtube_fast` has two connection pools: **fg** (taps, 12) and **bg** (prefetch /
  upkeep, 6, 1.5 s pool wait) chosen from `ytdlp.current_priority`.
- Breaker: `PoolTimeout` never counts (local saturation); transport errors are
  *transient* (20 s cooldown); structural failures keep 600 s. Re-opens after a lapse.
- **Newest tap wins:** `playback_resolver.claim_foreground(profile_id, job)` (called by
  `_start_resolution`) demotes the profile's previous foreground job to PREFETCH and
  hands back its `_resolve_semaphore` slot; `_admit` polls so a demoted waiter drops
  tier. Demoted jobs still finish and cache.
- Client (`PlayerContext`): `requestPlay` handles play() rejections (no silent
  spinners); a 10 s start watchdog reloads once, then shows "tap play to retry";
  `toggleLocal` reloads a detached/errored element instead of a no-op `play()`; the
  next track is warmed only after 4 s of playback.

#### Version-addressed stream URLs (2026-09-28)

`/api/stream/{track}?v=<video_id>` — each version of a song has its own URL. The
server raises **409** (`catalog._stale_version`) when `v` names a video other than
the one it would serve (cache hit, fresh pick, or a 403 re-resolve that changed
video), so one URL never yields two files. `StreamInfo.video_id` and `/choose`
report the version; the client remembers it (`lib/streamUrl.ts`) and builds URLs
with it. Why: before this, picking another version changed the file behind a URL
a media element had half-read; it stitched both files, requested ranges past the
end of the shorter one, and looped on HTTP 416. Client-side: a 409/error forgets
the version and reloads the current one; a frozen clock mid-song for 12 s reloads
from the same spot (max 2 per track); recovery reloads don't add to recents.

#### `listening` — prefix `/api/profiles`

Read side of play-through telemetry (`routers/listening.py`). Aggregation is in
Python over the window's rows (small per profile), off the loop via `run_in_threadpool`.

| Method | Path | Response |
|---|---|---|
| GET | `/api/profiles/{profile_id}/listening/tracks?days=30&limit=50` | `list[ListenTrackStat{track_id, title?, artist?, cover?, plays, completions, heard_sec, avg_completion_pct, last_played_at}]`, most recently heard first |
| GET | `/api/profiles/{profile_id}/listening/summary?days=30` | `ListenSummary{heard_sec, sessions, completions, distinct_tracks}` |

`recently_played` is deliberately **not** derived from this table: it is the "you
tapped this" list and the UI depends on its immediacy.

#### Pydantic schemas (`schemas.py`)

Validators (`schemas.py:9-17`): `_USERNAME_RE = ^[a-zA-Z0-9_.]+$`, `_HEX_RE` (3- or
6-digit `#hex`), `_PIN_RE = ^\d{4,6}$`.

- **Profile:** `ProfileCreate` (`:23`, username 3–32 + regex, display_name 1–64, pin
  4–6 digits, bio ≤300, genre ≤32, accent hex), `ProfileRead` (`:53`,
  `from_attributes=True`, plus derived `metadata_source` and `spotify_connected`),
  `MetadataSourceUpdate` (`:67`, pattern `^(deezer|spotify|spotify_guest)$`).
- **Spotify:** `SpotifyAuthCallback{profile_id, sp_dc(16–512)}`, `SpotifyLogout`,
  `SpotifyAuthStatus`, `SpotifySyncResult`, `SpotifyLoginUrl` (`:71-93`).
- **Auth:** `AuthLookup`, `AuthLookupResponse`, `PinPayload` (`:99-112`).
- **Catalog:** `Track` (`:125`), `Album` (`:139`), `Artist` (`:151`), `SearchResults`
  (`:161`; `degraded: list[str]` ⊆ `SEARCH_SECTIONS`, `stale: bool`), `HomeSection`
  (`:167`, `kind` ∈ track|album|artist), `HomeResponse` (`:176`), `StreamInfo` (`:182`).
- **Listening:** `ListenTrackStat`, `ListenSummary`.
- **Library:** `TrackSnapshot` (`:194`), `PlaylistCreate`, `PlaylistUpdate`,
  `PlaylistSummary`, `PlaylistDetail`, `AlbumSnapshot`, `SavedAlbumSummary` (`:194-276`).

`profile_response.profile_to_read(db, profile)` (`profile_response.py:11-22`) assembles
`ProfileRead`, computing `metadata_source` (via `crud.get_profile_metadata_source`,
defaulting to `"deezer"`) and `spotify_connected` (`crud.get_spotify_auth is not None`).
Used by both the auth and profiles routers.

#### CRUD layer (`crud.py`)

Synchronous, session-in functions designed to run in FastAPI's threadpool
(`crud.py:1-5`). `RECENTS_LIMIT = 30` (`:18`). Helpers `_apply_snapshot` (`:68`) and
`_snapshot_to_track` (`:82`) convert between `TrackSnapshot` and any mixin row.

| Area | Key functions |
|---|---|
| Stream cache | `get_cached_stream` (`:24`), `save_cached_stream` (`:43`, upsert with a 3-retry `IntegrityError` loop for concurrent-insert races) |
| Liked | `list_liked` (`:101`), `liked_ids` (`:110`), `add_liked` (`:119`, idempotent), `remove_liked` (`:134`) |
| Playlists | `_playlist_cover` (`:147`), `list_playlists` (`:151`, curated-with-tracks first then newest), `create_playlist` (`:169`), `get_playlist` (`:198`), `update_playlist` (`:202`), `delete_playlist` (`:220`), `add_playlist_track` (`:225`), `remove_playlist_track` (`:239`), `playlist_tracks` (`:249`), `find_playlist_by_spotify_uri` (`:253`), `replace_playlist_tracks` (`:264`), `upsert_spotify_playlist` (`:284`) |
| Recents | `list_recents` (`:313`, dedups by track_id, default limit 12), `add_recent` (`:331`), `patch_recent_covers` (`:339`), `_trim_recents` (`:371`, keeps newest 30) |
| Saved albums | `list_saved_albums` (`:405`), `saved_album_ids` (`:414`), `add_saved_album` (`:423`), `remove_saved_album` (`:455`), `patch_saved_album_artist` (`:465`), `list_saved_albums_enriched` (`:485`, **async** — repairs "Unknown Artist" rows from Deezer and persists the fix) |
| Metadata source | `get_profile_metadata_source` (`:519`), `set_profile_metadata_source` (`:524`) |
| Spotify auth | `get_spotify_auth` (`:537`), `save_spotify_auth` (`:541`), `save_spotify_client_id` (`:565`), `delete_spotify_auth` (`:574`), `invalidate_spotify_access_token` (`:581`), `list_spotify_connected_profile_ids` (`:592`) |

### 5.4 Provider abstraction

#### The contract (`provider_base.py`)

`MetadataProvider(ABC)` (`provider_base.py:9`) declares one class attribute and five
abstract coroutines. **It covers metadata only — audio is a separate subsystem and is
not part of any provider.**

| Member | Signature | Line |
|---|---|---|
| `name` | `str` class attr | `:12` |
| `search` | `async search(query, *, limit=20) -> SearchResults` | `:14` |
| `get_home` | `async get_home() -> HomeResponse` | `:17` |
| `get_album` | `async get_album(album_id: str) -> Album` | `:20` |
| `get_artist` | `async get_artist(artist_id: str) -> Artist` | `:23` |
| `get_track` | `async get_track(track_id: str) -> Track` | `:26` |

#### Implementations

| Provider | `name` | File | Notes |
|---|---|---|---|
| `SpotifyProvider` | `spotify` | `spotify.py:34` | Per-profile authenticated; full interface (`spotify.py:59-137`) |
| `SpotifyGuestProvider` | `spotify_guest` | `spotify_guest.py:18` | **Subclasses `SpotifyProvider`**; overrides `search`/`get_track`/`get_home` to use pooled server sessions and shared pool cache keys (`spotify_guest.py:22-46`); inherits `get_album`/`get_artist` |

#### Selection (`provider_registry.py`)

There is **no priority list or auto-discovery** — selection is an explicit factory
plus a per-request resolution chain. `VALID_SOURCES = {"deezer", "spotify", "spotify_guest"}` (`:15`).

**`get_provider(name, *, profile_id=None)`** (`:18`) — pure factory. `deezer` needs no
profile; `spotify` and `spotify_guest` **400** without a `profile_id`; unknown names **400**.

**`resolve_source_name(db, *, profile_id, source_override)`** (`:38`) — decides which
source wins, in strict priority order:

1. `source_override` if truthy (validated against `VALID_SOURCES`, else **400**) — `:44`
2. otherwise the profile's stored preference (`crud.get_profile_metadata_source`) — `:49`
3. otherwise the hard default **`"deezer"`** — `:52`

**`resolve_provider(db, *, profile_id, source_override)`** (`:55`) — resolves the name,
then enforces preconditions before instantiating:

- `spotify` → requires `profile_id` (400) **and** a stored auth row, else **403**
  "Connect Spotify…" (`:64-74`)
- `spotify_guest` → requires `profile_id` (400) **and** `pool_profile_count(db) != 0`,
  else **503** (no server-connected Spotify session available) (`:75-88`)

**ID-aware playback routing:** `_provider_for_track` (`catalog.py:136-149`) adds a
special case — if `track_id` parses to a `spotify:` entity **and** the profile's
preference is `spotify`/`spotify_guest`, it uses that Spotify provider; otherwise it
falls back to preference-or-Deezer.

#### Canonical IDs (`ids.py`)

Canonical form is `"{source}:{raw}"`. `VALID_SOURCES = {"deezer", "spotify"}` (`ids.py:4`)
— note this is **narrower** than the registry's set, because `spotify_guest` is a
*runtime access mode*, not an ID namespace; guest-fetched tracks still carry
`spotify:` IDs.

- `parse_entity_id(value, *, default_source="deezer")` (`:7`) — splits on the first
  `:`, but only treats it as prefixed when the source is valid **and** raw is
  non-empty. **Bare legacy IDs therefore default to Deezer**, which is what keeps
  pre-Spotify library rows working.
- `format_entity_id(source, raw_id)` (`:16`) — idempotent.
- `canonical_track_id(value)` (`:22`) — parse-then-format normalization.

### 5.5 Deezer — removed (2026-09-22)

Deezer is no longer a provider. `services/deezer.py` and `deezer_provider.py` are
deleted; the shared outbound client they hosted lives in `services/http_client.py`.

- **Sources:** `spotify` (own account) and `spotify_guest` (shared pool, the default).
  `_migrate_retire_deezer` moves any `deezer` preference, and any profile without one,
  to `spotify_guest` on boot. A `spotify` profile whose account is gone falls back to
  the pool instead of 403-ing (`provider_registry.resolve_provider`).
- **Legacy ids** (`deezer:…` or bare numeric; `ids.LEGACY_SOURCE`) survive only in
  library rows saved before the removal. Most were re-mapped to Spotify ids on
  2026-09-22 by exact match (normalised title + first artist + duration ±3 s): 41/46
  tracks, 19/22 saved albums. The rest **play from their library snapshot**
  (`catalog._resolve_meta` step 1; no snapshot → 404) and are **never looked up**:
  `_reject_legacy_id` returns 404 for legacy album / artist / track / playlist ids,
  because the Spotify provider would misread them. Deezer ids are numeric, so a bare
  base62 id is treated as Spotify, not legacy.
- The `/api/preview` allowlist no longer includes `*.dzcdn.net`.

### 5.6 Spotify integration

The largest and most fragile subsystem: a **reverse-engineered Spotify web-player
client**. It uses **no official Developer credentials, no OAuth app registration, and
no redirect URI**. It impersonates `open.spotify.com` at three distinct protocol
layers:

| Layer | Protocol | Endpoint |
|---|---|---|
| **Auth** | HTTPS + TOTP | `open.spotify.com/api/token`, `clienttoken.spotify.com/v1/clienttoken` |
| **Catalog** | GraphQL persisted queries | `api-partner.spotify.com/pathfinder/v1\|v2/query` |
| **Audio** | Spotify AP binary protocol (librespot) + CDN HTTPS | `ap-*.spotify.com` (Mercury / AudioKey), Spotify audio CDN |

> ⚠️ **Fragility warning.** This layer depends on hardcoded persisted-query hashes, a
> hardcoded web-player client version, and **two third-party community feeds** for
> Spotify's rotating TOTP secret. Any of these can break without warning when Spotify
> ships a release. If Spotify features break wholesale, suspect these first (§9).

#### 5.6.1 Connect flow

There is **no automated login**. A human copies their `sp_dc` cookie from browser
DevTools and posts it to `POST /api/spotify/auth/callback` (`routers/spotify_auth.py:76`).
`login_url` (`:51`) just returns the bare string `https://accounts.spotify.com/` — it
carries no OAuth parameters.

#### 5.6.2 TOTP (`spotify_totp.py`)

Spotify's `/api/token` requires a TOTP computed from a **rotating secret shipped inside
Spotify's JS bundle**. Audra does not extract it; it fetches community-maintained
secret tables, cached in-process for **15 minutes** (`_CACHE_TTL_SEC`, `:30`):

- `_SECRET_DICT_URL` — ThetaDev `secretDict.json` (`:23`), primary; version int → byte array
- `_GIST_NUANCE_URL` — GitHub gist fallback (`:26`), legacy plain-string secrets

`_totp_from_transformed_bytes` (`:71`) implements the SpotAPI transform — the
non-obvious part:

```python
transformed = [e ^ ((t % 33) + 9) for t, e in enumerate(secret_bytes)]
joined      = "".join(str(n) for n in transformed)    # decimal digits concatenated
hex_str     = joined.encode().hex()                    # ASCII of that string, hex'd
key         = base64.b32decode(base64.b32encode(bytes.fromhex(hex_str)) + pad)
counter     = struct.pack(">Q", ts_sec // 30)          # 30s step
digest      = hmac.new(key, counter, hashlib.sha1).digest()
```

Then standard RFC-4226 dynamic truncation, 6 digits (`:81-83`).
`list_secret_versions` (`:94`) returns `(version, secret)` **newest-first** so callers
can try multiple versions until one is accepted.

`SpotifyAuthError` (`:15`) carries a **`reconnect: bool`** flag that propagates all the
way to the HTTP response — this is what lets the UI distinguish "re-paste your cookie"
from "transient server problem".

#### 5.6.3 Access token (`spotify_auth.py`)

`exchange_token` (`:84`):

1. `normalize_sp_dc` (`:45`) accepts either a bare value or a full `sp_dc=...;`
   DevTools paste (regex-extracted); rejects anything under 16 chars.
2. Fetches **Spotify's server time** first (`SERVER_TIME_URL`, `:21`) so the TOTP
   counter matches Spotify's clock rather than the host's.
3. Brute-forces the matrix `{secret versions} × {reason=transport, reason=init}` (`:95-104`):
   ```
   GET https://open.spotify.com/api/token
       ?reason={transport|init}&productType=web-player
       &totp=<code>&totpServer=<code>&totpVer=<version>
   Cookie: sp_dc=<value>;
   ```
4. Accepts only responses whose `accessToken` is **longer than 50 chars** plus a valid
   `accessTokenExpirationTimestampMs` (`:111`) — this guards against truncated or
   anonymous-degraded tokens.
5. If any 401/403 was seen, the raised `SpotifyAuthError` gets `reconnect=True` (`:105-106,123-126`).

`_spotify_client` (`:55`) is a **dedicated** `httpx.AsyncClient` — it must *not*
inherit the Deezer client's `Accept: application/json` default. Headers pin a Chrome
124 Windows UA, `Accept: */*`, and `Referer`/`Origin` of `https://open.spotify.com`.

**Token lifecycle:**

- `get_valid_token` (`:140`) returns the stored token if fresh, using a **12-minute
  leeway** (`_TOKEN_REFRESH_LEEWAY`, `:31`) — tokens are re-exchanged 12 min before
  expiry.
- Per-profile `asyncio.Lock` (`_token_refresh_locks`, `:29`) with double-checked
  locking (`:149-156`) collapses a token stampede into one exchange.
- `force_refresh_token` (`:165`) — used after Pathfinder 401s; invalidates the session
  cache, nulls the DB token, re-exchanges.
- `_persist_token` (`:193`) stores **both** `sp_dc` and the access token encrypted (§5.9).

#### 5.6.4 Client token & headers (`spotify_session.py`)

Pathfinder rejects a bare Bearer — it also wants a `Client-Token`. `_fetch_client_token`
(`:72`) POSTs to `https://clienttoken.spotify.com/v1/clienttoken` with a fabricated
device fingerprint (`client_version` = hardcoded web-player build string `:23`;
`device_id` = a per-profile UUID4 memoized in `_DEVICE_IDS` `:28,51`, so a profile
presents a **stable device identity** across requests).

In-process caches, all keyed by `profile_id`: `_headers_cache` TTL **8 min** (`:24`),
`_client_token_cache` TTL **20 min** (`:133`), `_header_locks` per-profile with
double-checked locking (`:157-163`).

> **Design detail worth preserving:** `_build_headers` (`:105`) deliberately opens and
> **closes the DB session before any network I/O** (`:108-125`), so a slow Spotify call
> never pins a SQLAlchemy connection. If `spotify_client_id` is missing it self-heals
> by re-exchanging `sp_dc` purely to recover `clientId`, then persists it (`:113-123`).

`SpotifyHeaders.as_dict()` (`:37`) → `{Authorization: "Bearer …", Client-Token: …, Accept: application/json}`.

#### 5.6.5 Background keepers

| Keeper | File | Interval | Behavior |
|---|---|---|---|
| `spotify_session_keeper` | `spotify_session_keeper.py:16` | **180 s** (`:13`) | Sleeps *first*, then calls `warm_session` for every connected profile. `SpotifyAuthError` → warning; anything else → exception log. **One bad profile never kills the loop.** |
| `spotify_guest_pool_keeper` | `spotify_guest_pool_keeper.py:12` | **600 s** (`spotify_guest_pool.py:31`), after a 5 s startup delay (`:14`) | Calls `refresh_guest_catalog_pool()` in a try/except loop. |

`warm_session` (`spotify_auth.py:178`) is a no-op when the stored expiry still passes
the 12-min freshness test, so the 180 s tick is cheap and only re-exchanges in a
token's final 12 minutes.

#### 5.6.6 The guest pool (`spotify_guest_pool.py`)

**Why it exists** (`:1-6`): profiles with no Spotify account of their own reuse *other
users' connected sessions server-side*, so guests "never see login, cookies, or connect
flows." Both metadata **and** audio ride the relay.

**Deduplicated by account, not by profile.** `_spotify_account_fingerprint` (`:49`) =
`sha256(normalized_sp_dc)[:24]`; `list_pool_profile_ids` (`:60`) keeps the first profile
per fingerprint. This matters because two Audra profiles sharing one Spotify account
would otherwise fight over the same librespot connection (§5.6.9).

**Selection** — `pick_relay_profile_id` (`:76`), in precedence order:

1. **Env pin** — `AUDRA_SPOTIFY_AUDIO_RELAY_PROFILE_ID` (`:82`), honored only if that id is in the pool.
2. **Seeded / sticky** — `ids[seed % len(ids)]` (`:92`). Used for guest metadata so a
   given guest deterministically maps to the same relay, keeping its header cache warm.
3. **Round-robin** — a module-level `itertools.cycle`, rebuilt whenever the id tuple changes (`:94-100`).

`invalidate_guest_pool` (`:37`) drops the home cache and resets the cycle; called on
both connect and logout (`routers/spotify_auth.py:87,117`).

**Health-checking is implicit** — there is no dedicated probe. Metadata health comes
from `pathfinder_query`'s 3-attempt escalation; audio health from
`SpotifySessionManager.resolve`'s retry plus `invalidate_profile_session` on failure
(`catalog.py:352`); `_scrape` catches per-profile exceptions and simply contributes
nothing (`:172-174`).

**Size is unbounded** — it equals the number of distinct connected Spotify accounts.
`refresh_guest_catalog_pool` (`:145`) scrapes all relays concurrently via
`asyncio.gather` (`:176`) with an 8 s `wait_for` on the What's-New call only (`:163-166`).
`merge_home_responses` (`:123`) dedupes sections by `f"{kind}:{heading.lower()}"` and
quick-access tracks by id, capping at **16 quick-access / 24 sections** (`:140-141`),
cached at `spotify_guest:pool:home` for **900 s**.

`pool_profile_count` has exactly one caller: `provider_registry.resolve_provider:81`,
which returns **503** when it is zero. It is an admission gate, not a load-balancing input.

**Fully anonymous fallback** (`spotify_guest_session.py`): if no relay exists,
`_fetch_anonymous_token` (`:35`) runs the same TOTP handshake **with no Cookie header
at all** (`:50`), and tries `reason=init` *before* `transport` — the reverse of the
authenticated order, matching what an incognito `open.spotify.com` does.
`resolve_pathfinder_headers` (`:107`) is the dispatch point across all three modes.

#### 5.6.7 Catalog over GraphQL (`spotify_gql/`)

A package of two modules, both re-exported from `app.services.spotify_gql` so callers
never import the split:

- **`transport.py`** — `pathfinder_query` (URL choice, header resolution, 3-attempt
  auth escalation, partial-success policy) and `_execute_pathfinder`. Its logger is
  named `app.services.spotify_gql` on purpose. **Tests that patch the transport's
  collaborators patch `spotify_gql.transport`**, where the functions actually look
  them up.
- **`operations.py`** — the persisted-query hashes and one wrapper per operation,
  sharing `_data(body, *path)` for the `data.…` walk.

`fetch_recent_tracks` lives in `spotify_gql_mapper.py` next to
`extract_recent_tracks_from_home` (it is the same scan with network in the middle) and
is re-exported from the package for the library importer.

```
PATHFINDER_V1 = https://api-partner.spotify.com/pathfinder/v1/query
PATHFINDER_V2 = https://api-partner.spotify.com/pathfinder/v2/query
```

**Persisted-query hashes** (`operations.py`) — these are lifted from the web-player
bundle and are the single most likely thing to rot:

| Constant | Operation | Method |
|---|---|---|
| `HASH_SEARCH_DESKTOP` | `searchDesktop` | GET v1 |
| `HASH_QUERY_ARTIST_OVERVIEW` | `queryArtistOverview` | GET v1 |
| `HASH_GET_ALBUM` | `getAlbum` | **POST v2** |
| `HASH_FETCH_PLAYLIST` | `fetchPlaylist` | **POST v2** |
| `HASH_HOME` | `home` | GET v1 |
| `HASH_WHATS_NEW` | `queryWhatsNewFeed` | **POST v2** |
| `HASH_LIBRARY_TRACKS` | `fetchLibraryTracks` | GET v1 |
| `HASH_LIBRARY_V3` | `libraryV3` | GET v1 |

`_execute_pathfinder` (`:146`) builds the APQ envelope
`{operationName, variables, extensions.persistedQuery.{version:1, sha256Hash}}`.

> **Subtle but load-bearing:** for GET it serializes `variables` and `extensions` with
> **compact separators** `(",", ":")` before `urllib.parse.quote` (`:170-176`), because
> Spotify's cache key is the literal string. Adding whitespace breaks caching/matching.

`pathfinder_query` implements **3-attempt escalation**: attempt 0 uses cached
headers; attempt 1 invalidates and rebuilds headers; attempt 2 additionally calls
`force_refresh_token` — a full `sp_dc` re-exchange, resolved to the *relay* id for guest
profiles.

**Partial-data policy.** GraphQL is partial-success by design: Spotify routinely
returns populated `data` alongside an `errors` array naming the sub-resolvers that
failed. `pathfinder_query` returns such a body (`_has_payload` decides "partial" vs
"dead"); only a body with **no** usable leaf is converted into a synthetic
`httpx.HTTPStatusError(502)`. Logging is by consequence, not by occurrence:

| Failed path (searchDesktop) | Level | Why |
|---|---|---|
| `search.episodes.*`, `search.podcasts.*`, `search.topResults.*`, `search.genres.*`, `search.playlists.*`, `search.audiobooks.*`, `search.users.*`, `search.shows.*`, `search.chipOrder` | **DEBUG** | Audra never renders these; the user saw a full page |
| `search.tracks.*`, `search.albums.*`, `search.artists.*` | **WARNING** | a rendered section is missing |
| any path on any other operation | **WARNING** | unchanged |

The mapper turns the same `errors` into `SearchResults.degraded`
(`search_degraded_sections`: a rendered section named in an error path, or null while
errors are present). The provider (`SpotifyProvider._cached_fetch(..., degraded_ttl=)`)
caches a degraded answer for **30 s** instead of 300 s so the next search retries
upstream, and marks a stale-grace answer `stale=True` **on a copy** (the cached
instance may still be served fresh within its window). Search cache keys use
`search_cache_term(q)` (trim · casefold · collapse whitespace); the upstream request
still carries the query as typed.

**Search dedup (`services/search_dedup.py`).** Spotify returns one row per *release*
of a recording (album, single, every compilation and reissue) with distinct ids and
**no ISRC** on `searchDesktop`. `dedupe_tracks` keeps the first row of each recording:
same id → duplicate; same ISRC (Deezer supplies it) → duplicate regardless of title;
otherwise `(normalised title, first artist, duration within 3 s, explicit flag)`, where
the title keeps qualifiers that change the recording (`Live`, `Acoustic`, `Remix`,
`Sped Up`, `… Version`, `Instrumental`, `Demo`, `Radio Edit`) and drops those that do
not (`2013 Remaster`, `Single Version`, `Deluxe Edition`, `(feat. X)` only when X is
credited in the artist field). Unknown qualifiers are **kept** — merging two different
recordings is the worse error. `explicit=None` matches either known value. Applied at
the router for search tracks and artist top tracks, never to album tracklists or
playlists, and never inside the mapper — `SpotifyProvider._track_live` scans raw search
hits for an exact id and must not lose it.

**Pagination:** `get_album_full` (`:230`) and `fetch_playlist_full` (`:305`) loop 50 at
a time until `len(items) >= totalCount`, then splice the merged list back into a
synthetic single-page response.

`fetch_recent_tracks` (mapper) is heuristic — it scans home sections whose
`transformedLabel` matches `_RECENT_SECTION_TITLES` (defined once, in the mapper) and
applies the fixup `uri.replace("spotify:user:spotify:", "spotify:")`.

#### 5.6.8 Mappers

**`spotify_gql_mapper.py`** is the live mapper (GQL JSON → Audra schemas).
`map_track_gql` (`:57`) handles search/album/playlist/library shapes in one function,
with an artist fallback to the album's artists when track-level artists yield "Unknown
Artist" (`:63-66`). Because it is the single choke point for **every** Spotify track
shape, it is also where `_playcount(raw)` populates `Track.playcount` — which is why
artist top tracks and album tracks both get stream counts from one insertion.

> **Playcount shape varies by query and must be coerced:** `queryArtistOverview` returns
> it as a **string** (`"4360576639"`), `getAlbum` returns an **int** (`139539208`), and
> `searchDesktop` omits it entirely. `_playcount` coerces both, mapping anything
> unparseable or non-positive to `None` so the UI simply omits the column. It is a
> **catalog-response field only** — deliberately *not* added to `TrackSnapshot` or the
> ORM, so no migration is required and library rows are untouched (Spotify likewise
> shows plays only on artist/album pages). `_cover` (`:22`) picks `max(width)` for `cover_large` and
`min(width)` for the thumbnail. `_extract_isrc` (`:105`) probes
`playability.identifier.isrc` → `raw.isrc` → `external_ids.isrc`.

> **Notable modeling decision:** Spotify mixes albums and artists in a single home row
> (e.g. "More like Scorpions"), which Audra's `HomeSection.kind` cannot express. So
> `_parse_home_sections` (`:244`) **fans one Spotify row out into up to three sections**
> with ids `{base}-tracks` / `-albums` / `-artists`, sharing a heading (`:278-292`).
> This is why the frontend needs `dedupeHomeSections`.

`map_artist_overview_gql` (`:183`) composes artist + top tracks + `_collect_discography_albums`
(`:158`), which unions `popularReleases, albums, singles, compilations, latest`, dedupes
by id, and force-overwrites `artist`/`artist_id` via `model_copy` since discography
releases omit them. `map_home_gql` (`:296`) appends a synthetic "New Releases" section
from `whatsNewFeedItems` and back-fills `quick_access` from the first track-bearing
section if the primary pass found none (`:323-327`).

**`spotify_page.py`** — public, unauthenticated per-track metadata. Two sources:

- **`fetch_track_from_embed`** — parses the `__NEXT_DATA__` blob on
  `open.spotify.com/embed/track/{id}`. Authoritative **for that exact id**, returning
  name, artist + artist_id, real duration, a 640px cover *and* a preview MP3 URL. No
  auth required.
- **`fetch_track_from_oembed`** — `open.spotify.com/oembed`; title + thumbnail only,
  `duration=0`, and **no artist at all**. Last resort. Also backs cover-art enrichment
  (§5.6.11), which reads only the cover.

`spotify._track_live` resolves in this order: **exact search hit → embed → oEmbed**.

> **INVARIANT — never return the oEmbed stub as a track.** Search is keyed on *title*
> and cannot find every id: a regional relink or alternate release resolves to a
> *different* id for the same recording, so the exact-id scan misses. The old chain
> fell through to oEmbed in that case, which is why ordinary tracks rendered as
> **"Unknown Artist" with duration 0** (observed on Gucci Mane's "Point in My Life",
> id `2xQtvPCGfZWXccWCp9LYK4`, whose searchable twin is `2o2hrOq3vuQh8jmyx5eST6`).
> The embed page resolves the exact id and must stay ahead of oEmbed in the chain.
> Note the embed payload carries no `album`/`isrc`, which is why an exact search hit
> is still preferred when available.

#### 5.6.9 Audio streaming — the live path (`spotify_stream.py`)

**This is not HTTP.** It speaks Spotify's **binary access-point protocol** via
`librespot-python` (`:16-23`).

**Credential bootstrap** — `_bootstrap_stored_cred` (`:120`):

1. Wrap the web access token as `LoginCredentials(typ=AUTHENTICATION_SPOTIFY_TOKEN, …)` (`:124-127`).
2. `ApResolver.request("accesspoint")` returns candidate `host:port` APs (`:168`).
3. For each AP, **TCP-probe first** with a 5 s socket timeout (`:132-137`) — a cheap
   reachability check before the expensive handshake.
4. `_open_session` (`:99`) builds `Session.Inner(DeviceType.COMPUTER, "audra", "en", …)`,
   connects, authenticates, sleeps 0.25 s, asserts `is_valid()`.
5. Read `ap_welcome().reusable_auth_credentials` and rebuild a **long-lived stored
   credential** keyed by `canonical_username` (`:144-150`).

> **The key trick:** the ephemeral web token is traded *once* for reusable credentials
> that outlive it. Subsequent sessions never need the web token again.

**Sessions are keyed by Spotify canonical username, not `profile_id`** (`:56`, rationale
at `:57-63`) — two Audra profiles sharing one `sp_dc` would cause Spotify to kick the
older connection. `_account_key` (`:74`) falls back to `auth_data.hex()[:32]` when the
username is empty.

**Concurrency — deliberately and aggressively serialized:**

- `ThreadPoolExecutor(max_workers=1)` (`:71`) — "librespot sessions are not safe for concurrent use."
- A per-account `threading.RLock` (`_lock_for`, `:81`) held across the entire resolve.
- **Why** (`:248-249`): *concurrent Mercury / audio-key requests on one session corrupt
  the cipher ("Bad MAC")* — the AP link uses a stateful Shannon cipher whose nonce is a
  sequence counter, so interleaved sends desynchronize it.
- `_close_session_obj` (`:90`) always sleeps 0.5 s after close so the AP notices the
  disconnect before reconnecting.

> **INVARIANT:** do not parallelize `SpotifySessionManager`. The single worker and the
> per-account lock are correctness requirements, not performance tuning.

**`_resolve_one` (`:295`) — five steps:**

1. `TrackId.from_base62(id)` → internal GID.
2. **Metadata over Mercury** — `RawMercuryRequest.get(track.to_mercury_uri())` →
   `session.mercury().send_sync(req)`, parsed as `librespot.proto.Metadata_pb2.Track`
   (`:305-309`); falls back to the HTTP extended-metadata endpoint (`:314-317`).
3. **Pick a file** — `_pick_audio_file` (`:383`) merges `meta.file` with every
   `meta.alternative[].file`. With `browser=True` (the default) the preference list is
   **`[2, 1, 0]` — OGG_VORBIS 320/160/96 only**, returning `None` rather than falling
   back (`:394,401-402`).
   > **Why (`:392-393`):** *OGG decrypts to standard `OggS`. AAC decrypts to `SpAC`,
   > Spotify's proprietary container, which HTML5 `<audio>` cannot decode on any
   > platform.* The AAC-first `_FORMAT_PREFERENCE = [9, 8, 2, 1, 0]` (`:27`) is only
   > reachable via `browser=False`, which no caller passes.
4. **Audio key exchange** — `session.audio_key().get_audio_key(meta.gid, af.file_id)`
   (`:333`) returns a **16-byte AES key** bound to (track gid, file id).
5. **CDN resolution** — `GET /storage-resolve/files/audio/interactive/{file_id_hex}`,
   parsed as `StorageResolveResponse`, taking `cdnurl[0]` (`:340-352`) — a short-lived
   signed URL.

**Retry & fallback:** `resolve` (`:239`) retries once on connection-ish errors, closing
the account session first (`:266-275`), because `Session.is_valid()` does **not** detect
stale/half-open AP connections. `resolve_spotify_stream` (`:419`) runs the blocking work
in the single-worker pool under a **60 s** `asyncio.wait_for` (`:29-30,445`).
`resolve_spotify_stream_with_fallback` (`:480`) adds **sibling-track recovery**: if the
requested id has no OGG (regional relink / DRM-only), it searches `"{name} {artist}"`
and tries alternate ids gated by `_titles_match` (`:463`) and `_artists_match` (`:473`).

**Decryption** — `decrypt_chunk` (`:547`) → `AesAudioDecrypt(audio_key).decrypt_chunk(...)`.
Inside librespot: **AES-128-CTR** with a hardcoded base IV
`72 e0 67 fb dd cb cf 77 eb e8 bc 64 3f 63 0d 93`; per-chunk initial counter =
`iv_int + (131072 * chunk_index / 16)`, incremented by `0x100` every 4096 bytes.

> **INVARIANT:** because `ChannelManager.chunk_size = 128 KiB`, the caller's chunk index
> **must** be over 128 KiB boundaries — which is exactly why `spotify_browser._CHUNK_128K
> = 128 * 1024`. Any other chunk size silently produces garbage audio, not an error.

#### 5.6.10 Transcode & disk cache (`spotify_browser.py`)

> **Misleading name:** despite "browser", this is **not** a headless browser and has
> nothing to do with cookie harvesting. It is an OGG→M4A transcoder *for browser
> playback* (`:1-5`): *"Spotify's OGG variant plays in afplay/Safari but not in ffmpeg;
> macOS `afconvert` produces standard AAC/fMP4."*

`_download_decrypt_ogg` (`:60`):

1. Probe `Range: bytes=0-0`, parse total size from `Content-Range` (`:65-71`).
2. `num_chunks = ceil(total / 131072)`.
3. Sequentially fetch each 128 KiB range (`_fetch_cdn_range`, `:48`, **requires 206**),
   decrypt with the matching chunk index, append to file.

CDN requests carry only `User-Agent` and `Range` — **no auth headers**; the signed CDN
URL is the sole credential.

`_afconvert_to_m4a` (`:82`) shells out:
```
afconvert -f m4af -d aac -b 160000 <in.ogg> <out.m4a>     # check=True, timeout=180
```

**Caching & concurrency:**
- Disk cache at `{tempdir}/audra-spotify-m4a/{cache_key}.m4a` (`:24,40-45`) — persistent
  across restarts, **never evicted** (`invalidate_browser_m4a` `:154` only deletes on error).
- A dedicated `ThreadPoolExecutor(max_workers=2)` (`:28`) — *"afconvert is CPU-heavy and
  can run minutes — never use Starlette's shared pool."*
- `asyncio.Semaphore(2)` (`:29`) gates the whole download+transcode.
- `ensure_browser_m4a` (`:128`) does in-flight dedup via `_inflight` + a guard lock
  (`:31-32,135-151`) so concurrent listeners on one track share a single job.

#### 5.6.11 Relay selection, library sync & enrichment

**`spotify_audio_relay.resolve_spotify_audio_profile_id` (`:18`)** decides whose
librespot session decrypts a track: own auth row → use it; else metadata source is
`spotify`/`spotify_guest` → `pick_relay_profile_id(db, seed=profile_id)` (**sticky**, to
avoid session thrash); else unseeded round-robin; else `None`.

**`spotify_library`** runs the import as a **background job**, never inline on the
request. A real library is thousands of playlist tracks and takes far longer than any
client timeout, so `POST /sync` starts a job and the client polls `/sync/status`.

- **Job registry** — `_jobs`/`_tasks` keyed by `profile_id`; `start_library_sync` is
  idempotent (returns the in-flight job); `get_sync_progress` backs the status endpoint.
  `SyncProgress` is mutated in place by the worker and exposes `elapsed_sec`.
- `_sync_liked` — persists each page via `crud.add_liked_bulk` (one transaction per
  page), passing Spotify's own `addedAt.isoString` through as `created_at`.

  > **INVARIANT — preserve the source's "date added".** `crud.list_liked` orders by
  > `created_at DESC`. If the import stamps `now()` instead, the list comes out in
  > *insertion* order — and because the importer walks newest-first, that renders the
  > library **exactly upside-down**: the user's newest likes land at the bottom and look
  > missing. `add_liked_bulk` also **backfills** `created_at` on rows that already
  > exist, so re-running a sync repairs a library imported before this was tracked.
- `_sync_playlists` — collects all URIs first, then fetches with an
  `asyncio.Semaphore(_PLAYLIST_CONCURRENCY = 5)`. **Per-playlist failures are logged and
  skipped** (`playlists_failed`); only `SpotifyAuthError` aborts the run, since an
  expired session would otherwise "succeed" having written nothing.
  `_MAX_PLAYLISTS = 500` is a sanity bound — the previous `40` silently truncated real
  libraries.
- `_sync_recents` — inserts in **reverse** so the most recent lands last.

> **INVARIANT — personal-data reads must pin `own_session=True`.**
> `resolve_pathfinder_headers` routes *any* profile whose `metadata_source` is
> `spotify_guest` through the guest-pool relay. That is correct for catalog browsing
> (a profile with no account borrowing one) but catastrophic for a library import: the
> importer would write **the relay owner's** liked songs and playlists into someone
> else's account. `pathfinder_query(..., own_session=True)` bypasses relay selection and
> forces the profile's own credentials. Every library fetcher
> (`fetch_library_tracks_page`, `fetch_library_playlists_page`, `fetch_playlist_full`,
> `fetch_recent_tracks`) sets it. This was a real bug: a profile holding its own
> `sp_dc` but set to `spotify_guest` read a different account's library.

> **INVARIANT — no synchronous DB work on the event loop.** `crud` commits per row, so
> importing a few thousand tracks inline starves `/api/health`, and the launchd watchdog
> (§3) then restarts the backend *mid-import*. This was a real production failure. Every
> write in this module goes through `run_in_threadpool` with its own `SessionLocal`,
> batched per page. Measured: a 48-playlist / 3,148-track import completes in ~11 s with
> `/api/health` still answering in ~24 ms throughout.

**`track_enrichment.py`** fills **missing cover art for Spotify tracks only** — no ISRC
matching, no lyrics. `enrich_track_art` (`:25`) returns immediately if art exists or the
id isn't `spotify:`-prefixed (`:29-30`, so **Deezer tracks are never touched**), checks
the 24 h cache, then tries **oEmbed first (no session required)**, only falling back to
an authenticated `get_track` if a `profile_id` is available (`:46-52`).

#### 5.6.12 Error mapping (`spotify_http.py`)

An 18-line module providing exactly one function — **not** a client factory, and it
contains no retry logic (retries live in `pathfinder_query` and `SpotifySessionManager.resolve`):

```python
def raise_spotify_auth(exc: SpotifyAuthError) -> None:        # :9
    code = "spotify_reconnect_required" if exc.reconnect else "spotify_session_error"
    raise HTTPException(status_code=401, detail={
        "code": code, "message": str(exc), "reconnect": exc.reconnect,
    }) from exc
```

Always **401**, with a structured `detail` dict so the frontend can distinguish
"re-paste your `sp_dc`" (`reconnect: true`) from a transient server-side problem.
Called from 6 sites in `catalog.py` and 3 in `routers/spotify_auth.py`.

#### 5.6.13 Spotify audio byte path, end to end

**Phase 1 — `GET /api/tracks/{id}/stream-info`** (`catalog.py:499`)

```
_resolve_playable (catalog.py:385)
  └─ source == "spotify" and profile_id set
      ├─ resolve_spotify_audio_profile_id(db, profile_id)          [relay pick]
      └─ _resolve_spotify_cached(...)                              [catalog.py:314]
          ├─ cache hit within 600 s → return                       [_SPOTIFY_CACHE_TTL:69]
          ├─ in-flight? → await peer's future
          └─ resolve_spotify_stream_with_fallback
              └─ 1-worker thread pool → SpotifySessionManager.resolve
                  ├─ AP connect + stored-credential auth
                  ├─ Mercury → Metadata.Track protobuf
                  ├─ _pick_audio_file → OGG 320/160/96 only
                  ├─ get_audio_key(gid, file_id) → 16-byte AES key
                  └─ /storage-resolve/... → cdnurl[0]
      → _spotify_streams[cid] = (audio_key, cdn_url)               [catalog.py:406]

then: ensure_browser_m4a(cid, audio_key, cdn_url)                  [catalog.py:519]
  └─ N × (GET cdn_url Range → 206 → AES-CTR decrypt) → .ogg
  └─ afconvert -f m4af -d aac -b 160000 → .m4a on disk
```

Failure → `invalidate_browser_m4a` + **502** "Spotify playback preparation failed"
(`:520-525`).

**Phase 2 — `GET /api/stream/{cid}`** (`catalog.py:547`)

A fast path (`:558-572`) reuses the resolve cache if <600 s old. `_stream_spotify` (`:621`)
reads `(audio_key, cdn_url)` from `_spotify_streams`, calls `ensure_browser_m4a` again
(a no-op disk-cache hit after phase 1), and returns a **`FileResponse`**
(`media_type="audio/mp4"`, `Accept-Ranges: bytes`, `Cache-Control: no-store`).

> **Important behavioral difference from the YouTube path:** Spotify audio is **fully
> buffered, not streamed** — the entire track is downloaded, decrypted, and transcoded
> before a single byte reaches the client, and chunks are fetched **sequentially** with
> no pipelining. `stream-info` therefore blocks for the full duration of that work. This
> is the main reason first-play latency on a Spotify track is much higher than on a
> YouTube-resolved one. Non-Spotify sources take a genuinely streaming branch (`:583-618`).



### 5.7 Audio pipeline (yt-dlp + streaming proxy)

This is the most intricate subsystem in the app. It converts a catalog `Track` into a
byte stream the browser's `<audio>` element can seek through.

#### 5.7.0 Instant playback — read this first

Cold playback used to take ~4.5 s: a Spotify metadata fetch (~1.1 s), then a yt-dlp
subprocess search (~1.2 s), then a yt-dlp subprocess extract (~1.6–2 s), then the
client's second round trip. It now works like this, and **§5.7.1–5.7.2 below describe
the ranking internals, which are unchanged; their orchestration details are superseded
by this section.**

**One job per track** (`services/playback_resolver.py`). Every consumer — a tap, the
pointer-down warm-up, a prefetch, the refresher — calls `playback_resolver.start()` and
shares one `Job`, so YouTube is asked once. A job exposes two futures as soon as each
is known:

- `pick` — which video (search + rank). Instant when the video is **known**: a manual
  pin (`track_video_choices`) or the last resolve's `stream_cache.video_id`, **expired
  or not** (the URL expires; the match does not). Expired rows are therefore no longer
  deleted.
- `full` — the extracted full-length URL, persisted to memory + SQLite on arrival.

Metadata is **lazy**: a job for a known video never fetches title/artist. Otherwise
`_resolve_meta` tries, in order: the legacy-Deezer library snapshot, a **track hint**
(the `Track` exactly as the server last returned it from search / album / artist /
home / prefetch), the Spotify **embed page** (~0.13–0.45 s), then the provider (~1 s).

**Search** (`ytdlp._flat_search`) tries the direct innertube search in
`services/youtube_fast.py` first (~0.4 s over a warm keep-alive client) and falls back
to yt-dlp. With the fast path healthy, the query ladder runs in **parallel batches of
4** that stop at the first confident candidate (`_search_batch`). A genuinely empty
result (`estimatedResults: "0"`) is an answer; an unrecognised response shape is a
failure that trips the fast path's circuit breaker (3 failures → off for 10 min).

**Extraction** runs yt-dlp **in-process** on a per-thread `YoutubeDL` (warm TLS and
player-JS cache, ~1.1 s vs 1.6–2 s), with the subprocess as fallback
(`AUDRA_YTDLP_INPROC=0` forces it). `extract_best` extracts the pick; if it fails, the
runners-up are extracted **together** (rank order wins); if it stalls past 3 s, the
runners-up race it and the first usable answer wins.

**The bridge** (`youtube_fast.bridge`, `services/stream_stitch.py`). The innertube iOS
client returns a direct itag-140 URL in ~0.13 s. It is **byte-identical** to the file
yt-dlp extracts (same `clen`, same bytes) but googlevideo refuses any read starting at
or past **1 MiB** (`BRIDGE_LIMIT`), because its `n` parameter is not deciphered. A cold
`/stream` therefore serves bytes `0…1 MiB−1` from the bridge the moment the pick is
known, then continues **the same HTTP response** from the full URL at the exact next
byte. 1 MiB is ~60 s of audio, so extraction has ample time. The stitcher aborts rather
than splice if the full URL is a different video or a different `clen`; on a 403/410 at
the seam it re-extracts the **same** video and resumes (`recovering_source`). An aborted
response is short of its `Content-Length`, which the element retries, by which time the
ordinary cached path serves it.

**Priority** (`ytdlp.Priority`, `ytdlp.throttle`). All YouTube requests share one
spaced launch gate (0.35 s for yt-dlp, 0.12 s for a direct request, 2 s during the
anti-bot cooldown). `FOREGROUND` (someone is waiting) never yields; `PREFETCH` yields
while any foreground job runs; `BACKGROUND` (the refresher) also yields to prefetch.
Each tier has its own admission slot. A tap on a track already being prefetched
**upgrades** that job in place.

**Prefetch.** `/api/search` resolves its top 5 tracks and, alongside the Spotify call,
runs a direct YouTube search for the listener's raw query, whose results seed the top
track's candidates. `/api/home` resolves the first 4 quick-access tiles. The client's
`TrackList` posts the first 5 rows of album, artist, playlist, liked and recents views
to `POST /api/playback/prefetch`, and the player warms the **next queued track** the
same way (never as foreground: it competed with the tapped song). A newer batch from
the same profile and surface cancels the older batch's not-yet-started jobs.

**Refresher** (`playback_resolver.refresher`, started in the lifespan). Every 10 min,
re-extracts up to 20 tracks played in the last 7 days whose URL expires within the
hour, by video id alone, at `BACKGROUND` priority.

**Client** (`PlayerContext.warmThenPlay`). The `<audio>` source is attached
immediately; `stream-info` runs alongside it and now answers right after the **pick**
(duration, `needs_choice`). Only `play()` waits for it, so an uncertain match is still
asked about before it is heard.

**Measured on prod** (2026-09-22, tethered uplink):

| Case | Before | After |
|---|---|---|
| Warm / already resolved (server first byte) | 15 ms, or 4.3 s once expired | 46–100 ms |
| Tap from search, browser click → audible | ~4.5 s | 366–540 ms |
| Expired but known video (first byte) | ~4.3 s | 0.44–1.0 s |
| Deep link, never resolved, not hinted (first byte) | ~4.5 s | median 1.6 s |

Stitched responses were verified byte-identical to the full file on 9 of 9 cold
downloads (plus one aborted-and-recovered case that led to `recovering_source`).

#### 5.7.1 Resolution pipeline (`services/ytdlp.py`)

Documented at `ytdlp.py:3-9`: build queries → flat-search → rank → resolve best →
duration-reject → cache. The binary is `YTDLP_BIN` (`ytdlp.py:26`).

**Step 1 — Query construction** (`_build_queries`, `:214`). Ordered by descending
precision. Title is cleaned by `_clean_title` (`:200`, strips `feat`/`ft` parens) and
reduced to a `core` title by `_core_title` (`:204`, strips parenthetical suffixes and
`- YYYY Remaster` noise via `_REMASTER_SUFFIX_RE`):

1. `track.isrc` alone — highest precision available.
2. If `core != title`: `"{artist} {core} official audio"`, `"{artist} - {core}"`, `'"{core}" {artist}'`.
3. `"{artist} {title} official audio"`, `'"{title}" {artist} official audio'`,
   `"{artist} {core} topic"`, `"{artist} - {title}"`, `"{core} {artist}"`, and if an
   album is known, `"{artist} {core} {album}"`.

Deduped by the inner `add()` (`:221`).

**Step 2 — Candidate gathering** (`_collect_candidates`, `:376`):

- **Fast lane:** with an ISRC, search it first; if the top-ranked candidate already
  scores **≥ 4**, return immediately (`:390-395`).
- **Parallel batch:** top 3 (ISRC case) or top 4 queries via `asyncio.gather`
  (`:397-407`), deduped by `video_id` (`absorb`, `:382`), capped at
  `_MAX_CANDIDATES = 24` (`:61`).
- **Sequential fallback:** remaining queries run one at a time only if fewer than 4
  candidates were found (`:410-414`).

`_flat_search` (`:342`) runs `yt-dlp … --flat-playlist --dump-json "ytsearch{limit}:{query}"`
with `_SEARCH_LIMIT = 6` (`:60`) and a 12 s timeout, parsing NDJSON into
`Candidate(video_id, title, uploader, duration)` (`:162`).

**Step 3 — Ranking** (`_rank_score`, `:419`; `_rank`, `:309`). This heuristic is the
difference between playing the right song and playing a podcast interview about it.
The score is the sum of:

| Component | Rule | Line |
|---|---|---|
| **Title-token overlap** | Tokenize (normalize, lowercase, strip feat/parens/punct, drop 1-char tokens) both full and core title; take the **better** of the two. `-6` no overlap · `+6` overlap ≥ reference count · `+3` within 1 · else `+1` | `:249` |
| **Artist match** | `+2` if a normalized artist part appears in uploader **or** title; `+1` per ≥4-char stage-name fragment found in uploader. **`+5` per part when the uploader is a `"… - Topic"` channel** (YouTube's auto-generated official-audio channels) | `:269`, `:244` |
| **Duration proximity** | `ratio = cand/track`. **`-12` if `ratio > 2.2` or `< 0.45`** (kills interviews, live sets, full albums). Else by `diff`: `+5` ≤5 s · `+3` ≤12 s · `+1` ≤25 s · `-1` ≤45 s · `-8` >45 s | `:290` |
| **Exact substring** | `+3` if full or core title is a substring of the candidate title | `:429` |
| **Good phrases** | `+3` once for any of "official audio", "official video", "official music video", "provided to youtube" | `:431`, `:127` |
| **Bad phrases** | **`-8` each** across a ~40-entry list: interview, podcast, reaction, live, karaoke, type beat, sped/slowed, full album, mashup, cover-style noise | `:435`, `:66-109` |
| **Bad words** | `-3` if any title word ∈ {cover, remix, instrumental, acapella, 8d, nightcore, sped, slowed, reverb, extended, loop} | `:438`, `:111` |
| **Too short** | `-4` if candidate duration `< max(45, track.duration // 3)` | `:441` |

`_rank` (`:309`) sorts descending, then keeps only candidates within **6 points of the
best** as a quality floor, falling back to the full list if that filter empties it (`:316`).

> **Test coverage** (`backend/tests/test_ytdlp_rank.py`) locks in the two behaviors
> most likely to regress: an "Official Audio" upload on a `Childish Gambino - Topic`
> channel must outrank both a 1842 s producer interview and a plain-title fan upload
> (`:8-36`); and a 203 s official audio must beat a 3600 s "explains … in interview"
> upload (`:39-53`). These exercise the topic bonus, phrase penalties, and
> duration-ratio rejection together. **Extend these tests when touching the scorer.**

**Step 4 — Format extraction** (`_resolve_video`, `:472`). Runs
`yt-dlp -f "{_AUDIO_FORMAT}" -j <watch-url>` with a 22 s timeout.

```
_AUDIO_FORMAT = "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio"   # ytdlp.py:35
```

> **INVARIANT:** this selects a **single audio-only format**, which is precisely why
> **`ffmpeg` is not required** — there is never a mux/merge step. Changing this to a
> format expression that can select video or multiple streams will break playback on
> a machine without ffmpeg.

`_YTDLP_EXTRACT` deliberately omits an android-only player client because it "breaks
direct URLs" (`:49`). `_url_from_info` (`:459`) prefers `info["url"]`, else the first
format whose `vcodec` is none. The result is a `ResolvedStream` (`:146`) carrying
`url, container(ext), codec(acodec), bitrate(abr), duration, expires_at`.
`_parse_expiry` (`:448`) reads YouTube's `expire` query param **minus a 5-minute
safety margin**, defaulting to `_DEFAULT_TTL = 5 h` (`:36`).

**Step 5 — Orchestration** (`resolve`, `:514`):

- **Concurrency guards:** a global `_resolve_semaphore = Semaphore(6)` (`:28`) bounds
  concurrent yt-dlp subprocesses (sized for a full cohort cold-starting at once), plus
  a **per-track `asyncio.Lock`** (`_get_track_lock`, `:505`) with a double-checked
  memory-cache read (`:516-524`) so two simultaneous plays of the same track resolve
  once, not twice.
- Tries up to `_MAX_RESOLVE_ATTEMPTS = 5` (`:62`) ranked candidates, skipping any
  whose resolved duration fails `_duration_acceptable`
  (`|resolved − track| ≤ _DURATION_REJECT_SEC (60)`, `:320`), then caches and returns.
- `resolve_fresh` (`:580`) invalidates and re-resolves — used on 403/expiry.

**Key aliasing** (`get_cached` `:543`, `remember` `:558`, `invalidate` `:569`): each
entry is mirrored under `track_id`, `canonical_track_id`, and — for Deezer — both the
bare `raw` and `deezer:{raw}` forms, so legacy and canonical IDs hit the same entry.
`content_type_for` (`:170`) maps container → MIME for the proxy.

#### 5.7.2 Playback resolution (`routers/catalog.py`)

> **Superseded by §5.7.0.** Kept for the reasoning behind the preview fallback. Today:
> `_try_cached_playable` → `_start_resolution` (shared job, lazy metadata) →
> `_bridged_stream` (cold `/stream`) or `_playable_from_job` (waits for `full`) →
> `_fallback_or_fail` (preview, the job's own 404/auth error, or 502). Librespot
> matching below is retired; all audio is YouTube.

`_resolve_playable` (`catalog.py:385-496`) is the decision tree behind both
`/stream-info` and `/stream`:

1. Canonicalize the incoming id; compute cache-key variants (`_cache_key_variants`, `:74-81`).
2. **Spotify native stream** — via `_resolve_spotify_cached` (`:314-358`), which layers
   an in-process result cache **and** in-flight request dedup.
3. **Memory → SQLite cache** — `_try_cached_playable` (`:286-302`).
4. **Fresh yt-dlp resolve** — with an **adaptive timeout: 8 s if a Deezer preview
   fallback exists, 45 s if it does not** (`:51-52`, `:456-460`). The reasoning: when
   there's something playable to fall back to, fail fast; when there isn't, wait.
5. **Deezer 30 s preview** — last resort (`_preview_playable`, `:242-252`), with a
   45-minute TTL map `_PREVIEW_FALLBACK` (`:48-49`).

> **Spotify-connected profiles play *everything* through Spotify.** A legacy or
> otherwise non-Spotify track id (e.g. a Deezer id liked before the account was
> connected) is matched to the Spotify catalog by title+artist and streamed via
> librespot, *before* the yt-dlp pipeline is tried (`_resolve_via_spotify_match` +
> `_native_meta_for_match` in `catalog.py`). This exists because a Deezer-id track in a
> Spotify user's library used to 502 whenever yt-dlp was unavailable. Two invariants
> make it correct: (1) the match uses the track's **own-provider** (Deezer) metadata,
> not the profile's preferred provider — a Spotify provider misreads a bare Deezer id as
> a Spotify id; (2) the resolved stream is keyed on the **original request id**, not
> `meta.id` (which `_resolve_playable` reassigns), so `stream-info` and `/stream` agree.
> It only fires when the profile has a Spotify audio session (`resolve_spotify_audio_profile_id`
> ≠ None); pure-Deezer profiles are unaffected and still use yt-dlp.

#### 5.7.3 The streaming proxy (`catalog.stream`, `:547`)

`_open_upstream` (`:538`) opens the upstream byte stream using the **shared Deezer
httpx client**, forwarding the client's `Range` header. The response:

- Streams in **64 KiB chunks** (`:600-618`)
- Sets `Accept-Ranges: bytes` and `Cache-Control: no-store`
- Forwards `Content-Range` and `Content-Length`, preserving **206 Partial Content**
- On upstream **403/410** for a YouTube source: deletes the cache entry, calls
  `resolve_fresh`, and **retries once** (`:585-594`) — this transparently absorbs
  googlevideo signed-URL expiry
- Returns **502** on other upstream errors ≥ 400

> **INVARIANT — the entire playback path must stay same-origin.** Both `/api/stream/{id}`
> and `/api/preview?url=` proxy through the backend. This is not only about CORS on the
> `<audio>` element: a cross-origin source **taints the media element**, and a tainted
> element makes Web Audio's `AnalyserNode` return **all zeros, silently, with no error**.
> Because `PlayerContext` plays the preview *first* for instant audio, assigning
> `track.preview` (a Deezer/Spotify CDN URL) directly would silence frequency analysis
> for the opening seconds of every track. `previewUrl()` in `frontend/src/api/catalog.ts`
> rewrites it; do not bypass it.
>
> `/api/preview` takes a **caller-supplied URL**, so it enforces an allowlist
> (`p.scdn.co`, `*.dzcdn.net`, https only). Without it the endpoint is an open
> proxy / SSRF vector, and the app is reachable over a public tunnel. The suffix check
> is dot-prefixed so `evil-dzcdn.net` does not match.

> **INVARIANT:** `Accept-Ranges` + correct `Content-Range` passthrough is what makes
> the scrubber work. The service worker is explicitly written to **never intercept
> `/api/*`** (`public/sw.js:43-55`) for exactly this reason — a cached or buffered
> response would break Range semantics and seeking.

### 5.8 Caching architecture

Six distinct caches, each with a different lifetime and purpose. Knowing which one is
stale is usually the first step in debugging "wrong/missing data".

| # | Cache | Backing | Scope | TTL | Location |
|---|---|---|---|---|---|
| 1 | **Catalog metadata** | in-process `TTLCache` | global | 300 s default; **1800 s** for Deezer chart/editorial | `cache.py:52`, `deezer.py:53` |
| 2 | **Spotify catalog** | same `TTLCache` | shared pool keys `"{name}:pool:{suffix}"` | search 300 s, track 1800 s | `spotify_guest.py:20` |
| 3 | **Track cover art** | same `TTLCache` | key `"spotify:cover:{track.id}"` | **86 400 s (24 h)** | `track_enrichment.py:11,32,40` |
| 4 | **Resolved audio (memory)** | `dict` in `ytdlp` | global, multi-key aliased | until `expires_at` | `ytdlp.py:33` |
| 5 | **Resolved audio (durable)** | `stream_cache` SQLite table | global | until `expires_at`; warmed into #4 at boot | `models.py:248`, `main.py:68` |
| 6 | **Spotify stream resolve** | in-process dict + in-flight dedup | global | short | `catalog.py:66-71` |

**`TTLCache`** (`cache.py:9`) is a `dict[str, tuple[expires_at, value]]` guarded by a
`threading.Lock` (`:13-15`), timed on `time.monotonic()`.

Its most important feature is **`get_stale(key, grace_sec=86400)`** (`:28`) — returns
an entry that expired within the last 24 hours. Spotify providers call this when a
request fails with `SpotifyAuthError`, so **an expired Spotify session degrades to
day-old catalog data rather than an empty screen**. This is a core resilience
behavior; preserve it.

### 5.9 Identity, auth & cryptography

#### PIN authentication (`security.py`)

Standard library only — no passlib, no bcrypt.

```
Format:  pbkdf2_sha256$<iterations>$<salt_b64>$<hash_b64>      security.py:22-26
Params:  PBKDF2-HMAC-SHA256, 120_000 iterations, 16-byte salt  security.py:13-15
```

- `hash_pin(pin)` (`:18`) — fresh `os.urandom(16)` salt per PIN.
- `verify_pin(pin, stored)` (`:29`) — returns `False` on falsy/malformed input, rejects
  a wrong algorithm tag, and compares with **`hmac.compare_digest`** (constant-time).

#### The trust model — read this before adding endpoints

**There is no session token, cookie, or JWT for Audra's own authentication.** As the
`auth.py` docstring states (`:8-10`), the backend verifies the PIN and returns a
`ProfileRead`; the client persists `profile_id` in `localStorage` and passes it back
as a path or query parameter on every subsequent request.

The only DI dependency in the app is `get_db`. **No endpoint has an auth guard.**
Profile-scoped endpoints protect only against *missing* profiles (`_require_profile` →
404), not against impersonation — any client may assert any `profile_id`.

This is a deliberate consequence of the deployment target (a private tunnel shared
with a small trusted group), not an oversight. But it is the single most important
constraint to understand: **the PIN gates the UI, not the API.** See §9 for the
implications if this app is ever exposed more broadly.

#### Credential encryption (`crypto_util.py`)

**AES-256-GCM** (authenticated encryption) for Spotify credentials at rest — the
`sp_dc` cookie and access tokens in `profile_spotify_auth`.

- `_encryption_key()` (`:11`) reads **`AUDRA_ENCRYPTION_KEY`** (base64), requiring
  exactly **32 bytes** (`:16`). Absent that, it derives a key from
  `sha256(b"audra-dev-encryption-key")` (`:19`).
- `encrypt_text` (`:22`) — fresh 12-byte `os.urandom` nonce, returns
  `base64(nonce ‖ ciphertext)`.
- `decrypt_text` (`:28`) — splits the leading 12-byte nonce and decrypts. AAD unused.

> ⚠️ **`AUDRA_ENCRYPTION_KEY` is not set in any launchd plist.** The deployed backend
> is therefore running on the **hardcoded dev fallback key**, which is derived from a
> constant in source. Stored Spotify credentials are obfuscated, not meaningfully
> protected. See §9.

### 5.10 Concurrency model

The backend deliberately mixes async and sync, and getting this wrong is the most
likely way to hang the service in production.

- **Async vs sync split.** Network- and stream-facing endpoints (`catalog`) are
  `async def`. DB-only endpoints (`profiles`, `library`) are plain `def` and run in
  FastAPI's threadpool. `crud.py` is synchronous by design (`crud.py:1-5`).

  > **INVARIANT:** never touch a synchronous `Session` directly on the event loop.
  > Inside `async` handlers, DB work is wrapped in `run_in_threadpool(...)` opening its
  > own session — see `catalog.py:294,300,480,587` and `library.py:177`.

- **SQLite WAL + pooling.** WAL permits concurrent readers alongside a single writer;
  `pool_size=10, max_overflow=20` and a 30 s `busy_timeout` comfortably cover the
  5–6 concurrent-profile target.

- **Bounded external work.** `ytdlp._resolve_semaphore = Semaphore(6)` caps concurrent
  extraction subprocesses; per-track locks collapse duplicate resolves; Spotify
  resolution has its own in-flight dedup map (`catalog.py:69-71`).

- **Shared HTTP client.** One `AsyncClient` for Deezer *and* the streaming proxy,
  keep-alive pool 100/20.

> **Why the watchdog exists:** the failure mode this model is exposed to is
> **threadpool exhaustion**. If enough sync DB handlers block simultaneously (or a
> sync session is accidentally awaited on the loop), the process stays alive but stops
> answering — including `/api/health`. `deploy/audra-health-watch.sh` (§3) converts
> that into an automatic restart. If you find yourself adding blocking work, add it to
> the threadpool budget consciously.

---

## 6. Frontend

**Stack:** React 19.2 · Vite 8.1 · TypeScript ~6.0 (strict) · Tailwind 3.4 · axios 1.18 ·
lucide-react 1.21 · `clsx` + `tailwind-merge`. Linting via **oxlint**. ~7,500 LOC across
78 TS/TSX files.

> **Deliberately minimal dependencies:** there is **no react-router, no Redux/Zustand,
> and no react-query**. Navigation is custom view state (§6.2), server state is three
> React contexts plus a 61-line `useAsyncData` hook. Preserve this posture unless
> there's a compelling reason not to — it's a large part of why the bundle is small
> and the app starts instantly.

### 6.1 Bootstrap & auth gate

`main.tsx:7-13` is minimal: `createRoot(...).render(<StrictMode><App /></StrictMode>)`,
then `registerServiceWorker()` **outside** the render call (`:13`).

`App.tsx:12-32` is the only top-level branch and acts as the auth router:

| State | Renders |
|---|---|
| `loading` | `AuthShell` + spinner (`:15-25`) |
| `!profile` | `<AuthPortal onAuthed={setProfile} />` (`:28`) |
| authed | `<MusicLayout profile onLogout onProfileUpdate />` (`:31`) |

Session state comes from `useProfile()` (`hooks/useProfile.ts:46-104`): a `localStorage`
key **`audra.session`** holding `{id, ts}` with a **30-day TTL** (`:8`), plus migration
from the legacy bare-id key `audra.activeProfileId` (`:35-39`). On mount it re-fetches
`getProfile(session.id)` and re-persists the timestamp on success (`:76-89`); a failed
fetch clears the session.

**Provider nesting** (`layouts/MusicLayout.tsx:31-40`):

```
LibraryProvider          profileId={profile.id}     :32
└─ PlayerProvider        profileId={profile.id}     :33
   └─ SpotifySessionProvider profile={profile}      :34
      └─ Shell                                      :35
```

All three are keyed off `profile.id` and re-initialize on profile change. No provider
consumes a sibling, so the order isn't load-bearing — but `Shell` calls
`useSpotifySession()` (`:153`), so the session provider must wrap it.

**PWA registration** (`pwa.ts:9-42`): production-only (bails on `!import.meta.env.PROD`,
`:10`, so HMR is never shadowed by a cached shell); registers `/sw.js` at scope `/` on
`window.load`; auto-reloads once on `controllerchange` behind a `refreshing` flag
(`:18-23`); posts `'SKIP_WAITING'` when an update installs with an existing controller
(`:25-36`). Registration failures are swallowed.

### 6.2 The custom view-state router

There is **no URL routing at all** — no `history.pushState`, no hash. Navigation is
pure React state inside `Shell`.

**The `View` union** (`types/index.ts:109-116`), 7 members:

```ts
| { kind: 'home' }
| { kind: 'search';   query: string }
| { kind: 'liked' }
| { kind: 'album';    id: string }    // catalog id, may be spotify:-prefixed
| { kind: 'artist';   id: string }    // catalog id
| { kind: 'playlist'; id: number }    // local DB row id — NUMBER, not string
| { kind: 'profile' }
```

**Router state** (`MusicLayout.tsx:58-66`): `view`, `history: View[]` (back stack),
`forwardStack: View[]`, `query` (hoisted so TopBar and SearchView share it),
`mobileTab`, and the chrome toggles `panelOpen` / `drawerOpen` / `nowPlayingOpen` /
`createPlaylistOpen`.

| Primitive | Location | Behavior |
|---|---|---|
| `navigate(next)` | `:77-83` | Pushes *current* view onto `history` (inside the `setView` updater, so it reads the freshest value), sets `view`, **clears `forwardStack`** |
| `back()` | `:85-92` | Pops `history` tail into `view`, unshifts old view onto `forwardStack` |
| `forward()` | `:94-101` | Shifts `forwardStack` head into `view`, pushes old view onto `history` |
| `goHome()` | `:103-109` | **Resets both stacks**, view→home, clears `query`, `mobileTab='home'` |
| `onSearch(q)` | `:111-124` | Special-cased, below |

**Search navigation collapses consecutive search views into one history entry**: if the
current view is already `search`, it *replaces* the query without pushing history
(`:120`); otherwise it pushes the current view first (`:121-122`). Clearing the box pops
back to `home` only if you were on `search` (`:114`).

**Mobile tab dispatch** (`handleMobileTab`, `:126-136`) bypasses `navigate` entirely —
it calls `setView` directly, so **tab switches do not push history**. The `library` tab
doesn't change the view at all; it opens `LibraryDrawer`.

**`displayView` shim** (`:155-158`): on mobile, if `mobileTab === 'home'` but
`view.kind === 'search'`, render `home` instead — this keeps a stale search view from
leaking into the Home tab while preserving `query` for when Search is tapped again.

`MainView` (`components/main/MainView.tsx:99-142`) is the switch — seven
`view.kind === '…' &&` blocks. **No lazy loading**; all views ship in the main bundle.

### 6.3 Responsive architecture

#### Breakpoints (`hooks/useBreakpoint.ts:7-33`)

Resolved from **`window.visualViewport?.width ?? window.innerWidth`** (`:9`) — visual
viewport, not layout viewport, so an on-screen keyboard or pinch-zoom is accounted for.
Listens on `resize`, `orientationchange`, **and** `visualViewport.resize` (`:22-24`).

| Breakpoint | Width |
|---|---|
| `mobile` | `< 768` |
| `tablet` | `768 – 1023` |
| `laptop` | `1024 – 1279` |
| `desktop` | `≥ 1280` |

#### Visual-viewport lock (`hooks/useMobileViewport.ts:7-52`)

Invoked as `useMobileViewport(isMobile)` (`MusicLayout.tsx:56`). When enabled it:

1. Adds `.mobile-viewport-lock` to `<html>` (`:12`) → `overflow:hidden; overscroll-behavior:none` (`index.css:15-23`).
2. Writes six CSS custom properties from `visualViewport` (`:23-28`): `--vh`, `--vw`,
   `--vvh`, `--vvw`, `--vv-offset-top`, `--vv-offset-left`.
3. Re-syncs on `resize`, `orientationchange`, `visualViewport.resize`, **and
   `visualViewport.scroll`** (`:33-36`) — the scroll listener is what keeps fixed chrome
   pinned when iOS Safari rubber-bands.

`.mobile-shell` consumes these as `position:fixed` with `top/left/width/height` bound to
the visual viewport (`index.css:233-246`). Net effect: **the app is a fixed rectangle
pinned to the visual viewport, so hit targets never drift.** This, plus the locked
`viewport` meta in `index.html:8`, is the whole mobile-stability strategy — don't
unpick one part of it in isolation.

#### Layout grid

`Shell` forks at the root (`MusicLayout.tsx:161-166`): mobile → `mobile-shell bg-panel`
(fixed, viewport-locked); everything else → `h-dvh bg-base p-1.5 sm:p-2`.

The content grid (`:194-202`) uses Tailwind templates from `tailwind.config.ts:76-80`:

| Breakpoint | Columns |
|---|---|
| mobile | main only |
| tablet | `72px` icon rail + main |
| laptop | `minmax(220px,260px) minmax(0,1fr)` |
| desktop + panel | `minmax(220px,260px) minmax(0,1fr) minmax(280px,360px)` |

An effect auto-manages panel visibility (`:68-75`): entering `laptop` closes the right
panel, entering `desktop` opens it, leaving `mobile` force-closes the drawer and
now-playing screen. Two derived flags drive rendering:

- `showRightPanel = isDesktop && panelOpen` (`:151`) → **inline third column** (`:225-232`)
- `showRightOverlay = isLaptop && panelOpen` (`:152`) → **fixed overlay** with a
  `bg-black/50` scrim and a 360px right-docked panel (`:235-251`)

So on laptop the RightPanel is a modal drawer; on desktop it's a real column.

#### Desktop ⇄ mobile component split

```
Shell (MusicLayout.tsx:42)
├── TopBar ............... SHARED, internal fork at TopBar.tsx:49
├── SpotifyReconnectBanner  conditional, both        :185-192
├── grid
│   ├── Sidebar .......... DESKTOP/TABLET ONLY       :203-212  (rail | full)
│   ├── MainView ......... SHARED, isMobile prop     :214-223
│   │     └─ HomeView → forks to MobileHomeView      HomeView.tsx:121-138
│   └── RightPanel ....... DESKTOP ONLY (column)     :225-232
├── RightPanel overlay ... LAPTOP ONLY (fixed+scrim) :235-251
└── bottom chrome — hard fork at :253
    ├── MOBILE:  MobileBottomChrome (MiniPlayer + MobileTabBar)  :255-258
    │            NowPlayingScreen (overlay)                      :259-267
    │            LibraryDrawer (always mounted, CSS-translated)  :268-276
    └── DESKTOP: PlayerBar                                       :279-287
```

**Mobile-only:** `MobileBottomChrome`, `MiniPlayer`, `MobileTabBar`, `NowPlayingScreen`,
`LibraryDrawer`, and the entire `mobile/home/*` tree.
**Desktop/tablet-only:** `Sidebar` (though `LibraryDrawer` re-mounts it as
`variant="drawer"`), `PlayerBar`, `RightPanel`, `ContentRow`, `QuickAccessTile`.
**Shared with internal forks:** `TopBar`, `MainView`, `HomeView`.

> **Note the reuse pattern in `HomeView`:** it performs **all data loading**, then
> delegates wholesale to `MobileHomeView` (`HomeView.tsx:121-138`). The mobile home
> reuses the desktop's fetch logic and swaps only presentation. Follow this pattern for
> new dual-layout views rather than duplicating fetches.

`Sidebar` has three variants (`Sidebar.tsx:11`): `rail` (tablet, 72px icon column),
`full` (desktop), `drawer` (mobile — same as full, transparent, no header since
`LibraryDrawer` supplies one).

#### Touch & scroll discipline

A deliberate `touch-action` policy in `index.css`: `.mobile-scroll` → `pan-y` (`:255`),
buttons inside → `manipulation` (`:261-263`), `.tap-surface` inside → `auto` (`:265-267`),
fixed chrome buttons → `manipulation` (`:277-282`).

**`TapSurface`** (`components/ui/TapSurface.tsx:19-73`) makes cards tappable without
stealing scroll: pointer capture with a **10px movement threshold** (`:5,31-35`) — move
more than 10px in either axis and `onTap` is suppressed on pointerup (`:41`). It also
exposes **`onWarm`, fired on pointerdown**, which `TrackRow` uses to prefetch the stream
before the tap completes (`TrackRow.tsx:47`).

Bottom chrome: mini-player `52px` (`index.css:321`), tab row `49px` (`:305`), with
`env(safe-area-inset-bottom)` on the footer (`:296`) and `env(safe-area-inset-top)` on
the topbar (`:285`).

### 6.4 PlayerContext — the playback engine

`contexts/PlayerContext.tsx` (594 lines) is the largest and most subtle file in the
codebase: a **single `HTMLAudioElement` engine with a generation-counter concurrency
model**.

**Public API** (`PlayerApi`, `:44-53`) — state: `queue`, `current`, `isPlaying`,
`loading`, `elapsed`, `duration`, `volume` (0–100), `source: StreamSource|null`,
`error`, `profileId`. Actions: `playTracks(tracks, startIndex?)`, `playTrack(track)`,
`toggle()`, `next()`, `prev()`, `seek(seconds)`, `setVolume(value)`.

#### The generation model — the heart of the engine

The provider keeps 13 refs (`:65-81`). The critical three:

- **`playGenerationRef`** — incremented on **every** `loadIndex` call (`:124`); a local
  `isStale()` closure compares against the captured generation (`:125`).
- **`activeAudioGenerationRef`** — set only when audio is actually assigned a `src`
  (`:164,209`); reset to `0` on every track switch (`:146`).
- **`isCurrentGeneration()`** (`:354-356`) — `activeAudioGenerationRef === playGenerationRef && !== 0`.

> **INVARIANT:** **every single audio event handler is guarded by `isCurrentGeneration()`.**
> This is the core defense against rapid track-switching races — events from a
> superseded load are discarded rather than corrupting state. If you add an audio event
> listener, it must carry this guard.

`nextRef` / `prevRef` / `toggleRef` (`:75-77`, assigned `264,283,493`) let the audio
effect and Media Session handlers call the *latest* callbacks without re-subscribing.

#### `loadIndex(idx)` — the load pipeline (`:118-233`)

1. Bump generation; reset retry/near-end refs (`:124-129`).
2. Optimistic UI: set `current`, clear error, `loading=true`, `elapsed=0`,
   `duration = track.duration || 0` (`:130-137`).
3. Clear any pending `waiting` timer (`:139-142`).
4. **Hard-stop the outgoing track** — `stopAudio(audio)` = `pause()` +
   `removeAttribute('src')` + `load()` (`:112-116`, called `:145`), *"so switches never
   bleed or hang"*. Then `activeAudioGenerationRef = 0`.
5. Fire-and-forget `prefetchStream(track.id, profileId)` (`:148`).
6. Compute `fullUrl = streamUrl(track.id, profileId)` (`:150`).
7. **Branch on `track.preview`** (`:208-218`) — this is the app's headline latency trick:
   - **Preview exists** → immediately set `source='preview'`, assign
     `audio.src = track.preview`, play. **Audio starts in ~0 ms.** Then
     `warmThenPlay(audio.currentTime)` runs in the background and swaps in the full
     stream **resuming at the preview's playhead**.
   - **No preview** → `setSource(null)` and `warmThenPlay()` from 0.
8. **Async art enrichment + recents POST** (`:220-230`): `enrichTrackArt` re-fetches the
   track only if both `cover` and `cover_large` are missing; if it still matches the
   queue slot and gained artwork, it mutates `queueRef.current[idx]` in place and
   re-sets state. Then unconditionally fires `addRecent(profileId, enriched)`, errors
   swallowed.

`playFull(resumeAt, info)` (`:161-190`) double-guards staleness *and* that
`queueRef.current[idx].id` still matches (`:162`), claims the audio generation, derives
`StreamSource` (`spotify` | `preview` | fallback `youtube`, `:167-173`), assigns `src`,
and seeks — either immediately if `readyState >= HAVE_METADATA` or on a one-shot
`loadedmetadata` listener (`:179-187`).

#### Stream URL resolution — a two-step handshake

Owned by `api/catalog.ts`. **It is not a single call:**

1. **`GET /api/tracks/{id}/stream-info`** — this is what *triggers* backend resolution.
   Wrapped by **`waitForStream`** (`:153-171`) with:
   - **In-flight dedup** — a module-level `Map` keyed `${trackId}:${profileId}` (`:113,95-97`),
     so a pointerdown prefetch and the actual play share one promise.
   - **3 retries** (`:93`) with linear backoff `350ms * (attempt+1)` (`:99-103`).
   - **Source-aware timeouts** — **90 s** for `spotify:`-prefixed ids, **45 s** otherwise
     (`:115-118`), far beyond the 20 s axios default. This exists because the Spotify
     path is fully buffered (§5.6.13).
   - Abort detection via `isStreamWarmAbort` (`:105-110`); aborts rethrow without retry.
2. **`GET /api/stream/{id}?profile_id=N`** — built by `streamUrl()` (`:86-90`); the URL
   assigned to `audio.src`. Same-origin through the Vite proxy, untouched by the service
   worker, so Range/seek work.

`prefetchStream` (`:179-192`) does both halves: `waitForStream` **plus** a raw `fetch`
with `Range: bytes=0-65535` to prime the backend proxy (`:186-189`).

`normalizeStreamDuration` (`:79-83`) handles a real backend quirk — **librespot returns
milliseconds for Spotify**; anything `> 10_000` is divided by 1000.

#### Audio element lifecycle (`:347-478`)

Created **once** in an effect — `new Audio()`, `preload='auto'`, `playsinline='true'`
(required for iOS) (`:348-352`). Nine listeners (`:453-461`), all torn down plus
`stopAudio` on cleanup (`:463-476`).

| Event | Behavior |
|---|---|
| `timeupdate` (`:358`) | Sets `elapsed` unless seeking. **iOS near-end hack:** if `isIOS()` and `currentTime >= duration - 0.4`, calls `next()` — because iOS suspends JS before `ended` fires on screen lock (`:362-371`) |
| `loadedmetadata`/`durationchange` (`:374`) | Adopts real `audio.duration` when finite |
| `playing` (`:380`) | Clears waiting timer, `loading=false`, `isPlaying=true`, `error=null`, mediaSession `playing` |
| `waiting` (`:395`) | `loading=true` + arms a **15 s timeout that force-clears `loading`** so the spinner can't hang forever (`:399-401`) |
| `pause` (`:403`) | `isPlaying=false` |
| `ended` (`:411`) | Marks near-end handled, calls `nextRef.current()` |
| `seeked` (`:416`) | Syncs `elapsed`, calls `resumeIfNeeded` |
| `error` (`:421`) | See below |

**Error handling** (`:421-451`): guard on generation → `MEDIA_ERR_ABORTED` or a seek in
flight returns **silently** (`:426-430`, aborts during seeks are normal) → **one retry
per generation** (`:434`): `invalidateStreamWarm`, re-run `waitForStream`, then re-assign
`src` and play (`:435-445`) → otherwise set *"Sorry, we couldn't find a playable version
of this track."*, `stopAudio`, `isPlaying=false`.

> Note: on final failure the player **stops**; it does **not** auto-skip to the next
> track. That's a deliberate UX choice worth knowing before "fixing" it.

#### Queue model

A flat `Track[]` in `queueRef.current` (mirrored to state for rendering) plus an integer
`indexRef`. That is the entire model.

- `playTracks(tracks, startIndex=0)` (`:235-246`) — replaces the queue, clamps the index,
  **prefetches the target and the next track**, then `loadIndex`.
- `playTrack(track)` (`:248-251`) — `playTracks([track], 0)`.
- `next()` (`:253-262`) — `idx+1`; past the end → stop. **No wrap-around.**
- `prev()` (`:268-281`) — restart-vs-previous: `currentTime > 3` seeks to 0, else `idx-1`.
- **Lookahead prefetch** (`:480-484`) — an effect prefetches `queue[index + 1]`.

Callers build the queue contextually: `TrackList` passes its full array with the row
index (`TrackList.tsx:31`); `HomeView` builds a `quickQueue` from quick-access tiles
(`HomeView.tsx:115`).

> ⚠️ **Shuffle and repeat are NOT implemented.** The buttons exist in `PlayerBar`
> (`:103-105,125-127`) and `NowPlayingScreen` (`:81-83,96-98`) but have **no `onClick`
> and no backing state**. Same for Queue, Connect-to-device, PiP, and Fullscreen
> (`PlayerBar.tsx:159-189`), and RightPanel's queue section which reads *"Queue
> management coming soon."* (`RightPanel.tsx:139-144`). See §10.

#### Seeking (`:495-534`)

Clamps to `audio.duration`, records `shouldResumeAfterSeekRef`, sets `seekingRef`,
optimistically sets `elapsed`. If `readyState < HAVE_METADATA` it defers via a one-shot
`loadedmetadata` listener (`:522-525`); otherwise applies immediately and arms a **300 ms
watchdog** calling `resumeIfNeeded` in case `seeked` never fires (`:529-531`).

The `Slider` cooperates via **`commitOnRelease`** (`Slider.tsx:15,28`): while dragging it
holds a local `scrub` value and only calls `onChange` on the range input's `change`
event (`:80-84`), so mobile drags don't spam seeks.

#### Volume & iOS handling

`localStorage` key **`audra.volume`** (`:57`), default **70** when absent/invalid
(`:91-94`). `applyVolume` (`:96-102`) always sets `audio.muted = (clamped === 0)` but
only assigns `audio.volume` when `supportsSoftwareVolume()`.

`lib/mediaCapabilities.ts`: `isIOS()` (`:2-9`) tests UA **plus** the iPadOS-desktop-mode
case (`platform === 'MacIntel' && maxTouchPoints > 1`); `supportsSoftwareVolume()` =
`!isIOS()` (`:11-13`) because **iOS routes media volume to hardware keys and ignores
`HTMLAudioElement.volume`**; `configureIOSAudioSession()` (`:16-24`) sets
`navigator.audioSession.type = 'playback'` for background audio, called once (`PlayerContext.tsx:285-287`).
`VolumeControl` mirrors this — on iOS it renders mute plus *"Use your device volume
buttons"* instead of a slider (`:17-32`).

#### Media Session & visibility recovery

**Media Session** (`:289-324`): builds `MediaMetadata` (artwork only if the URL
`startsWith('http')`, declared `512x512 image/jpeg`), sets `playbackState`, registers
`play`/`pause`/`previoustrack`/`nexttrack` through the refs (`:313-316`), nulls them on
cleanup.

**Visibility recovery** (`:326-345`): on becoming visible, if the audio `ended` or is
within 0.25 s of the end, force `next()` (`:332-336`); otherwise if state says playing
but the element is paused, resume. Together with the iOS `timeupdate` hack this is a
**two-layer defense against mobile JS suspension** — both layers are needed.

### 6.5 LibraryContext

`contexts/LibraryContext.tsx` (212 lines). Holds saved-content state so any component
can check membership **synchronously**.

**State** (`:40-43`): `likedIds: Set<string>`, `playlists: PlaylistSummary[]`,
`savedAlbumIds: Set<string>`, `savedAlbums: SavedAlbumSummary[]`.

**Sync selectors** — `isLiked(id)` (`:75`) and `isAlbumSaved(id)` (`:76-79`) are O(1) Set
lookups, called per-row by `TrackRow.tsx:36`, `MiniPlayer.tsx:19`, `PlayerBar.tsx:55`.
This is why the ids are held as `Set`s rather than derived from the full lists.

**Two different mutation patterns coexist — know which you're extending:**

- **`toggleLike(track)`** (`:81-103`) — textbook optimistic: flip the Set immediately,
  `await` the API, and on throw **revert the exact flip** (`:93-100`). No refetch, silent
  failure.
- **`toggleSaveAlbum(album)`** (`:105-139`) — optimistically updates both `savedAlbumIds`
  and `savedAlbums`, then **reconciles with the server**: `await refreshSavedAlbums()` in
  *both* the success path and the catch (`:131-136`). **This is the more robust of the
  two patterns** — prefer it for new mutations.
- **Non-optimistic (write-then-refetch):** `createPlaylist` (`:141-148`, returns the new
  id), `addToPlaylist` (`:150-156`), `removePlaylist` (`:158-164`).

**Sorting** lives in `lib/librarySidebar.ts`: `sortUserPlaylists` puts populated
playlists (`track_count > 0`) above empty shells, then newest-first (`:15-22`);
`sortSavedAlbums` is newest-first by `saved_at` (`:24-28`);
`buildLibrarySidebarSections` (`:61-71`) returns the fixed order **Liked → user playlists
→ saved albums** with per-section query filtering.

> **Gotcha:** `LikedView` and `ProfileView` re-fetch on `likedIds.size` (`LikedView.tsx:19`,
> `ProfileView.tsx:50`) — a *size-based* cache key. Unliking A and liking B in the same
> tick leaves the size unchanged and will **not** retrigger the fetch.

### 6.6 SpotifySessionContext & the session bus

A deliberately decoupled pub/sub that lets **the axios layer signal React without
importing React**.

**`lib/spotifySessionBus.ts`** (26 lines) — a module-level `Set<listener>`:
`onSpotifySessionError(listener)` → unsubscribe (`:9-12`); `notifySpotifySessionError(detail)`
→ fan-out (`:14-22`); `clearSpotifySessionError()` → publishes the sentinel
`{code:'cleared', reconnect:false}` (`:24-26`).

**Trigger path** (`api/client.ts:12-29`): the response interceptor catches **any 401**,
runs `isSpotifySessionError(error)` (`lib/apiError.ts:43-49`, matching
`detail.code ∈ {spotify_reconnect_required, spotify_session_error}` — the exact codes the
backend emits in §5.6.12), and forwards the detail to the bus. **The error is always
re-rejected** (`:27`) so callers still see it.

**`contexts/SpotifySessionContext.tsx`** (79 lines):
- Default context value is a **no-op object rather than `null`** (`:12-16`), so
  `useSpotifySession()` is safe outside the provider — unlike the other two hooks, which
  throw.
- Subscription effect (`:34-47`): on `{code:'cleared'}` resets; otherwise sets
  `needsReconnect = detail.reconnect !== false` (**a missing `reconnect` field defaults
  to true**).
- Warm-refresh effect (`:49-66`): only when `profile.spotify_connected && metadata_source === 'spotify'`,
  calls `refreshSpotifySession`; on success clears the error. Failures are
  **intentionally silent** — they surface later when a metadata call 401s (`:61`).

**Banner** — `MusicLayout.tsx:185-192` requires **three** conditions:
`metadata_source === 'spotify'` **AND** `needsReconnect` **AND** a non-null `message`.

**Full loop:** any API 401 with a Spotify detail → interceptor → bus → context state →
banner → Profile view → `MetadataSourceSelector` → reconnect → `clearSpotifySessionError()`
(`MetadataSourceSelector.tsx:85`) → banner disappears.

### 6.7 API layer

**`api/client.ts`** (29 lines) is intentionally tiny:

```ts
export const api = axios.create({
  baseURL: '/api',                                   // :7
  headers: { 'Content-Type': 'application/json' },   // :8
  timeout: 20_000,                                   // :9
})
```

- **Relative `baseURL`** — no env var, no absolute host. Everything flows through the
  Vite proxy, which is what keeps audio same-origin.
- **Only one interceptor**, response-side, and it is purely *observational* — it never
  transforms or swallows (§6.6).
- **No request interceptor**, so there is **no auth header and no automatic `profile_id`
  injection**.

> **INVARIANT — the most important frontend convention:** every call passes `profile_id`
> explicitly. Catalog and spotifyAuth pass it as a **query param**; library and profiles
> pass it as a **path segment**; `connectSpotify`/`disconnectSpotify` pass it in the
> **body**. `catalogParams` (`catalog.ts:16-18`) makes it optional, so **omitting it fails
> silently rather than at the type level.** Any new API function must thread it manually.

| Module | Key exports |
|---|---|
| `catalog.ts` | `fetchHome`, `search` (limit hardcoded 20), `fetchAlbum`, `fetchArtist`, `fetchTrack`, `normalizeStreamDuration`, `streamUrl`, **`waitForStream`** (the primary resolver), `prefetchStream`, `invalidateStreamWarm`, `isStreamWarmAbort` |
| `auth.ts` | `lookupUser`, `setPin`, `login`, `authErrorMessage` (handles both string details and FastAPI validation arrays) |
| `library.ts` | `fetchLiked`, `fetchLikedIds`, `likeTrack`, `unlikeTrack`, `fetchPlaylists`, `createPlaylist`, `fetchPlaylist`, `deletePlaylist`, `addToPlaylist`, `fetchRecents`, `addRecent`, `fetchSavedAlbums`, `saveAlbum` (**explicitly whitelists the body**, deliberately omitting `tracks`), `unsaveAlbum` |
| `profiles.ts` | `createProfile`, `getProfile`, `setMetadataSource`; also **defines `Profile` / `MetadataSource` types** |
| `spotifyAuth.ts` | `fetchSpotifyLoginUrl`, `connectSpotify`, `syncSpotifyLibrary`, `refreshSpotifySession`, `disconnectSpotify` |

Spotify auth is **cookie-paste based, not OAuth**: the user opens Spotify's login in a
popup (`MetadataSourceSelector.tsx:139`) and pastes `sp_dc`. `normalizeSpDcInput`
(`:29-33`) strips quotes and regex-extracts the value from a full cookie string.

### 6.8 Views & component inventory

#### The seven views (`components/views/`)

| View | Data loaded | Notes |
|---|---|---|
| **`HomeView`** (`:56`) | **3 parallel `useAsyncData` calls** — `fetchHome`, `fetchRecents`, `fetchLiked`, all `keepPreviousData` (`:70-80`) | The **only view with a sessionStorage cache** (`audra:home:{profileId}`, `:15-34`). Builds quick-access from liked+recents+chart, filters recents to drop quick-access dupes (`:117-119`). Forks to `MobileHomeView` (`:121-138`). Spotify-expiry-aware error state with an "Open Profile" action (`:85-104`). |
| **`SearchView`** | `search(debounced, profileId)` on `[debounced, profileId, attempt]`, `keepPreviousData` | The query is **debounced 250 ms inside the view** (TopBar and history still update per keystroke); results stay on screen between keystrokes with an inline "Searching…" line instead of a spinner. Empty query → **no request**. Sections render independently: a section in `degraded` shows its heading plus a one-line notice with **Retry** (bypasses the debounce; the server's 30 s degraded TTL makes it reach upstream). `stale` → "Showing recent results — Spotify is slow right now". All sections empty and not degraded → `EmptyState`; all empty **and** degraded → `ErrorState` with Retry, never "No results". Rows keyed by `trackKeys` (`lib/trackKeys.ts`: the id, `#n` suffix only for a genuine repeat). Shared by mobile. |
| **`CatalogPlaylistView`** | `fetchCatalogPlaylist(id, profileId, offset)` | Public Spotify playlist page (`View.kind === 'catalogPlaylist'`): Official badge, plain-text description, curator · saves · song count, **Save to Your Library** / **In Your Library** + Update, TrackList (prefetched), and **Load more** by 100. Opened from the search Playlists grid, which shows 12 cards before "Show all" and is ordered by `sectionOrder(top_kind)` (`lib/searchOrder.ts`). |
| **`AlbumView`** (`:7`) | `fetchAlbum(id, profileId)` | `CollectionHero` + `TrackList` with `showCover={false}`. Falls back to the first track's artist when the album artist is "Unknown Artist" (`:16-20`). |
| **`ArtistView`** (`:15`) | `fetchArtist(id, profileId)` | Hero + "Popular" (top 10) + "Discography" grid with `showAddToLibrary` → `toggleSaveAlbum` (`:58-61`). |
| **`LikedView`** (`:8`) | `fetchLiked`, deps `[profileId, likedIds.size]` | `CollectionHero` with `seed="liked-songs"` for a stable gradient. |
| **`PlaylistView`** (`:14`) | `fetchPlaylist(id)` | Passes `accent_color` into the hero gradient (`:37`). Delete → `removePlaylist` then `onDeleted()` → navigates home. |
| **`ProfileView`** (`:31`) | `fetchLiked` + `fetchRecents`; playlists/albums from `useLibrary()` | Largest view (401 lines): accent hero, 4 `StatCard`s (incl. derived "liked minutes" `:80-82`), `MetadataSourceSelector`, account details, logout, library previews. **Contains a hardcoded easter egg**: `LOVE_NOTE_USERNAMES = ['MatryoshkaDoll6','Sloth']` (`:28`) renders a pink-hearts overlay + banner. |

`CollectionHero` (`:20`) is shared by Album/Artist/Liked/Playlist; it detects "is this
collection playing" by checking whether `current.id` is in `tracks` (`:31-32`) and
toggles vs. starts accordingly.

#### Shared content primitives (`components/main/`)

`MainView` (the view switch, owns `ContentFilter` state) · `TrackList` (each row's
`onPlay` calls `playTracks(tracks, i)` so the whole list becomes the queue, `:31`) ·
`TrackRow` (index↔play-icon hover swap, per-row spinner, like, `TrackMenu`; built on
`TapSurface` with `onWarm` → `prefetchStream`, `:47`) · `TrackMenu` (··· popover;
"New playlist" auto-names it `"{title} mix"`, `:28`) · `MediaCard` · `ContentRow` ·
`QuickAccessTile`.

#### Mobile (`components/mobile/`)

`MobileTabBar` (3 tabs, `aria-current="page"`) · `MiniPlayer` (52px strip; `null` with no
current track; subtitle is `error ?? (loading ? 'Loading…' : artist)`) · `NowPlayingScreen`
(full-screen `z-50` overlay) · `LibraryDrawer` (left slide-in; locks `body.overflow`,
Esc-to-close, `role="dialog" aria-modal`; **always mounted**, visibility is a CSS
translate) · `MobileBottomChrome` (owns the safe-area fill) · `mobile/home/*`
(`MobileHomeView` — presentational only, applies `dedupeHomeSections` **only when the
filter is `'All'`**, `:51`).

#### UI primitives (`components/ui/`)

`CoverArt` — image with a **deterministic gradient fallback**: an 8-entry palette
(`:15-24`) indexed by a `hash*31 + charCode` of the seed (`:26-32`); `onError` flips to
the fallback (`:46`); artists render `rounded-full`.
> **INVARIANT:** gradients are **only** a fallback for a missing/failed image URL — no
> gradient-only placeholder data exists in the app.

`Slider` (native range at `opacity-0` over a custom track; `commitOnRelease`) ·
`TapSurface` (§6.3) · `PlayButton` (variants `tile`/`hero`/`primary`) · `IconButton`
(**`label` is required** → `aria-label` + `title`) · `Status` (`Loading`/`ErrorState`/`EmptyState`) ·
`SpotifyReconnectBanner` · `PinInput` (segmented; multi-digit paste `:47-55`,
backspace-to-previous, arrow nav, `inputMode="numeric"`) · `AudraLogo` (inline SVG with a
`useId()`-scoped gradient id, safe for multiple instances).

#### Liquid glass (`lib/glass/`, `index.css`)

Three tiers, cheapest first:

- **CSS glass** (`.glass`, `.glass-bar/-panel/-content/-dock/-field/-button`, `.play-btn-glass`):
  low blur (6–16px on controls, 26–34px only on large reading surfaces), saturate ~175%,
  tint driven by `--ambient-luma` (AmbientBackdrop publishes the palette luminance), and a
  conic-gradient rim whose light direction is `--glass-light-angle` (`light.ts`,
  `installGlassLight()` in `main.tsx`; drifts toward the fine pointer). `--glass-rim` scales
  rim strength per surface. Presses grow (≈1.07, spring) with a glow at `--glass-press-x/y`.
  Honours `prefers-reduced-transparency` (solid), `prefers-contrast: more`, reduced motion.
- **SVG refraction** (`maps.ts`, Chromium only — `backdrop-filter: url()`): bars get an
  `feDisplacementMap` rim; Safari keeps the CSS tier (WebKit bug 245510).
- **WebGL lens** (`lens/`): play buttons that sit on album art render the art through a
  glass shader (`shader.ts`: SDF squircle rim, per-channel Snell refraction, Fresnel,
  specular + counter-rim, dimming, touch glow, `uProgress` materialise). One shared
  context (`compositor.ts`) copies into per-button 2D canvases (WebKit caps WebGL
  contexts at 16); textures are CORS-fetched 512² with an LRU of 16. Opt-in by markup:
  card root `data-glass-scope`, art `img[data-glass-backdrop]` (CoverArt sets it). If the
  button centre is not over the art (quick-access tiles) or WebGL is missing, CSS glass stays.
- **WebGL surface** (`lens/useGlassSurface.ts`, `SURFACE_FRAGMENT`): the same optics on
  glass over live content — top bars, search fields, home button, player bar, mobile dock,
  quick-tile play buttons. WebGL cannot read the DOM behind an element, so the blur stays
  with `backdrop-filter`; the shader paints bevel, rim/counter-rim, specular, Fresnel
  (tinted by `setGlassEnv` from AmbientBackdrop), caustic, hairline dispersion and touch
  glow into a `z-index:-1` canvas, lit by the global light (`subscribeGlass`). Full-bleed
  bars pass `open` edges so only content-facing edges get a rim. `glass--shader` hides the
  CSS rim/baked specular once drawn. Redraws only on resize, light/ambient change, press.

- **Tile glass** (`components/ui/TileGlass.tsx`): liked-song quick tiles (desktop
  `QuickAccessTile`, mobile `MobileQuickTile`) carry a glass layer tinted by *their own*
  cover (`useArtPalette` → shared `extractPalette` cache), not the playing track.
  `lib/glass/tint.ts: legibleTint` clamps each colour's luminance so bold white text
  clears 4.5:1; the WebGL surface pass adds the optics with `env` = that cover's colour.
  An accent "liquid" blob drifts (transform-only) on hover and on the current tile.

**Invariant:** never fade an ancestor of a backdrop-filtered element with `opacity` —
`opacity<1` makes it a Backdrop Root and the glass samples nothing, then snaps to the real
backdrop when the fade ends (the old "double render" on card hover). `.play-reveal` fades
its children instead.

#### Auth, playlist, settings pages

`AuthShell` (animated orbs + frosted glass) · `CreatePlaylistModal` (portaled to
`document.body`; loads liked+recents in parallel, auto-switches to Recent if no liked
songs, accent picker with live preview, body-scroll lock) · `MetadataSourceSelector`
(three options — Deezer / Spotify guest / Spotify connected; on connect it chains
connect → clear session error → set source → sync library → report counts, `:75-115`) ·
`AuthPortal` (a **3-step machine**: username lookup → PIN entry if `has_pin` (auto-submits
via `onComplete`) else first-time PIN setup with confirmation) · `CreateProfile`.

#### Pure helpers (`lib/`)

`cn` (clsx+twMerge) · `time.formatTime` · `trackCover` (prefers `cover_large`) ·
`libraryLabels` · `librarySidebar` · `apiError` · `spotifySessionBus` · `mediaCapabilities` ·
`playlistAccents` (8 swatches).

**`buildQuickAccess`** (`:32-54`) builds ≤8 tiles in strict priority **liked → recents →
chart**, deduping by id, and — critically — filters every candidate through
`trackMatchesMetadataSource` (`:14-22`), which checks the id's `spotify:` prefix against
the profile's active provider. **This is what prevents Deezer ids leaking into a Spotify
session and vice versa.**

**`dedupeHomeSections`** (`:10-28`) collapses sections sharing a heading
(case-insensitive), keeping the highest-priority kind per
`KIND_PRIORITY = {album:3, track:2, artist:1}`. This exists specifically to clean up the
fan-out described in §5.6.8. Mobile-only.

### 6.9 Domain types (`types/index.ts`)

*"Field names mirror the backend API 1:1"* (`:1`).

> **INVARIANT:** frontend types mirror the backend's **snake_case** exactly
> (`artist_id`, `cover_large`, `quick_access`, `top_tracks`, `stream_path`, …). **There
> is no mapping/camelCase layer anywhere.** Keep this when adding fields — introducing a
> mapper would mean touching every component.

- `MediaKind = 'playlist' | 'album' | 'artist' | 'song'` (`:3`); `ContentFilter` (`:5`);
  `StreamSource = 'youtube' | 'preview' | 'spotify'` (`:63`).
- **`Track`** (`:7-19`) — `id: string` (opaque, `spotify:`-prefixed when applicable),
  `title`, `artist`, optional `artist_id`/`album`/`album_id`/`cover`/`cover_large`/`isrc`/`preview`,
  **`duration: number` required**, plus `playcount?: number | null` — Spotify lifetime
  streams, `null` on Deezer and in search results (see §5.6.8). `TrackList` reserves the
  plays column for the whole list when *any* track carries one
  (`TrackList.tsx`), so rows stay aligned and Deezer lists render unchanged.
  **Two presentations, one data source** (`lib/formatCount.ts`): desktop gets a
  dedicated right-aligned column via `formatPlaycount` (grouped — "4,360,576,639");
  mobile has no room for a fifth column, so `formatPlaycountCompact` folds an
  abbreviated count into the existing subtitle line ("Drake · 4.4B plays"), switched
  purely by `sm:` visibility with no grid change. The compact form drops the decimal
  above 100 ("220M") and picks its unit on a rounding-aware threshold so 999,999
  renders "1M", not "1000K".
- **`Album`** (`:21-31`) — adds `year?`, `track_count?`, **`tracks: Track[]` required** →
  `Album` is always the *detail* shape.
- **`Artist`** (`:33-41`) — note `name` (not `title`) and `picture` (not `cover`); always
  detail (`top_tracks`, `albums` required).
- **`HomeSection`** (`:49-56`) — a **flattened union**: all three arrays always exist and
  `kind` says which to read.
- **`StreamInfo`** (`:65-73`) — the player reads only `source` and `duration`;
  `stream_path`/`container`/`codec`/`bitrate` are informational since the client builds
  its own URL via `streamUrl`.
- `PlaylistSummary` (`:75-83`, `id: number`), `PlaylistDetail` (`:85-87`),
  `CreatePlaylistPayload` (`:89-94`), `SavedAlbumSummary` (`:96-106`, album fields minus
  `tracks` plus `saved_at`).

**Types defined outside `types/index.ts`:** `Profile`/`MetadataSource`/`CreateProfileInput`
(`api/profiles.ts:3-24`), `LookupResult` (`api/auth.ts:4-9`), `SpotifyAuthStatus`/`SpotifySyncResult`
(`api/spotifyAuth.ts`), `QuickAccessItem` (`lib/buildQuickAccess.ts`), `Breakpoint`
(`hooks/useBreakpoint.ts:3`), `MobileTab` (`components/mobile/MobileTabBar.tsx:4`),
`ApiErrorDetail` (`lib/apiError.ts:3-7`).

`Profile` (`profiles.ts:5-15`) is the most load-bearing non-`types/` type — its
`metadata_source` and `spotify_connected` fields gate the entire Spotify reconnect flow.

### 6.10 Data fetching, build & PWA

**`useAsyncData`** (`hooks/useAsyncData.ts:20-61`) is the **only** data-fetching
abstraction — 61 lines, with no cache invalidation, no dedupe, and no refetch-on-focus.
Cache behavior is opt-in per call site via `keepPreviousData` (stale-while-revalidate)
and the `readCache`/`writeCache` pair (only `HomeView` uses it). Concurrency control is a
simple `cancelled` boolean (`:31,54-56`) — contrast with `PlayerContext`'s generation
counters, which are necessary there because audio events fire from a long-lived element.

**Build config** (`vite.config.ts`): `@vitejs/plugin-react`; alias `@` → `./src`;
`server` on `host: true` port 5173; `preview` on port 4173 with `strictPort: true`; both
carry `allowedHosts` and the `/api` proxy (§2).

**Tailwind** (`tailwind.config.ts`) defines the full design system: near-black surfaces
(`base #000`, `panel #121212`, `surface #181818`, `elevated #1f1f1f`), text roles
(`content`/`subdued`/`muted`), a green brand `accent` (`#1db954` / hover `#1ed760` /
press `#169c46`), gradient tints (`tint #5a3a8e`, `liked #4f1fd6`), Figtree font stack,
a semantic type scale (`caption`→`hero`), named spacing (`sidebar 220px`, `rail 72px`,
`player 90px`, `player-mobile 64px`, `topbar 64px`, `tab-bar 56px`), the three grid
templates, and `fade-in`/`slide-up` keyframes.

> Use these tokens for anything themeable rather than hardcoding hex values.

**Service worker** (`public/sw.js`, cache version `audra-v4-kurtschrute`):

| Request | Strategy |
|---|---|
| `/api/*` | **Never intercepted** (`:55`) — the single most important line in the file |
| Navigations | Network-first, falling back to cached `/index.html` (`:58-73`) |
| Same-origin assets | Stale-while-revalidate (`:76-91`) |
| Cross-origin images (Deezer CDN) | Cache-first, caches opaque responses (`:94-112`) |

`skipWaiting()` on install (`:22`) + `clients.claim()` on activate (`:34`), with
old-version cache eviction (`:28-33`).

> **INVARIANT:** bump `VERSION` (`sw.js:12`) whenever SW behavior changes — the activate
> handler evicts every cache not prefixed with the current version, which is the only
> mechanism that clears stale shells from installed PWAs.

**Manifest** (`public/manifest.webmanifest`): `display: standalone`, `theme/background
#121212`, icons at 192/512 plus a maskable 512. Icons are generated from `icon-src.svg`
by `scripts/gen-icons.mjs` using `@resvg/resvg-js`.

---

## 7. End-to-end data flows

### 7.1 Playing a track (the critical path)

```
 1. User taps a TrackRow
      ├─ pointerdown → TapSurface.onWarm → prefetchStream(id, profileId)
      │                                      ├─ waitForStream  → GET /api/tracks/{id}/stream-info
      │                                      └─ fetch Range: bytes=0-65535   (primes proxy)
      └─ pointerup (<10px movement) → onTap → playTracks(tracks, i)

 2. PlayerContext.playTracks → clamps index, prefetches [i] and [i+1] → loadIndex(i)

 3. loadIndex:  bump generation → optimistic UI → stopAudio(previous)
      ├─ track.preview EXISTS  → audio.src = preview; play()      ← audio starts ~0 ms
      │                          then warmThenPlay(currentTime) in background
      └─ no preview            → warmThenPlay(0)

 4. waitForStream (deduped, 3 retries, 45 s / 90 s-for-spotify timeout)
        → GET /api/tracks/{id}/stream-info
             backend _resolve_playable:
               Spotify?  → relay pick → librespot (Mercury → audio key → CDN)
                            → download + AES-CTR decrypt → afconvert → .m4a on disk
               cached?   → memory → SQLite stream_cache
               else      → yt-dlp: build queries → flat-search → rank → extract
               fallback  → Deezer 30 s preview

 5. playFull: guards (generation AND queue-slot id) → audio.src = /api/stream/{id}
              → seek to preview playhead if resuming → play()

 6. GET /api/stream/{id}
      Spotify → FileResponse(.m4a)             [fully buffered]
      else    → StreamingResponse, 64 KiB chunks, Range passthrough,
                403/410 → resolve_fresh → retry once

 7. On 'playing': loading=false, isPlaying=true, mediaSession='playing'
    Async: enrichTrackArt → maybe patch queue slot → POST /recently-played
```

### 7.2 Connecting Spotify

```
Profile view → MetadataSourceSelector → popup to accounts.spotify.com
  → user pastes sp_dc → normalizeSpDcInput → POST /api/spotify/auth/callback
      backend: normalize → fetch Spotify server time → TOTP brute-force
               ({secret versions} × {transport, init}) → accessToken + clientId
               → AES-GCM encrypt → profile_spotify_auth
               → BackgroundTasks: refresh_guest_catalog_pool + sync_library
  → frontend: clearSpotifySessionError() → setMetadataSource('spotify')
              → syncSpotifyLibrary() → report imported counts
```

### 7.3 Spotify session expiry & recovery

```
Any API call → 401 {detail:{code:'spotify_reconnect_required', reconnect:true}}
  → axios response interceptor (client.ts:12-29)
  → notifySpotifySessionError(detail)          [module bus, no React import]
  → SpotifySessionContext sets needsReconnect + message
  → MusicLayout renders SpotifyReconnectBanner (3 conditions must hold)
  → user clicks Reconnect → navigate({kind:'profile'})
  → re-paste sp_dc → clearSpotifySessionError() → banner disappears
```

Meanwhile, in the background: `spotify_session_keeper` (180 s) refreshes tokens in their
final 12 minutes, `pathfinder_query` escalates through 3 attempts, and any catalog read
that still fails degrades to **24-hour-stale cache** rather than an error page.

### 7.4 Provider selection on a catalog request

```
GET /api/search?q=…&profile_id=7&source=(optional)
  → resolve_source_name:  source_override ?? profile preference ?? "deezer"
  → resolve_provider preconditions:
        spotify       → needs profile_id (400) + auth row (403)
        spotify_guest → needs profile_id (400) + pool_profile_count != 0 (503)
  → get_provider(name, profile_id)
  → provider.search() → normalized SearchResults with canonical "source:raw" ids
```

---

## 8. Invariants & operational gotchas

Violating any of these breaks the app in a way that is hard to diagnose.

### Backend

1. **`foreign_keys=ON`** (`database.py:30-38`) — without it every `ON DELETE CASCADE`
   silently no-ops and deleting a profile orphans its library.
2. **Never touch a sync `Session` on the event loop** — wrap DB work in
   `run_in_threadpool`. This is the threadpool-exhaustion hang the watchdog exists for.
3. **Schema changes need a `_migrate_*` function** in `main.py` — `create_all` never
   alters existing tables, and the old "just delete `audra.db`" advice is now
   destructive.
4. **One shared `httpx.AsyncClient`** for Deezer *and* the streaming proxy — don't create
   per-request clients.
5. **`_AUDIO_FORMAT` must select a single audio-only stream** — this is why ffmpeg isn't
   required.
6. **Spotify audio chunking must be 128 KiB** — the AES-CTR counter derivation depends on
   it; any other size produces silent garbage.
7. **Never parallelize `SpotifySessionManager`** — the single worker + per-account RLock
   are correctness requirements (stateful Shannon cipher).
8. **Only OGG for Spotify playback** — AAC decrypts to Spotify's proprietary `SpAC`
   container, which no browser can decode.
9. **Preserve `get_stale` fallbacks** — they're what turn an expired Spotify session into
   day-old data instead of an empty screen.
10. **Never bind 8000/8001; never broad-`pkill -f uvicorn`** — other projects share the
    machine and the command string.
11. **Every YouTube request goes through `ytdlp.throttle()`**, and every speculative one
    runs under a `PREFETCH`/`BACKGROUND` `PriorityRef`. Unthrottled or foreground-by-
    default guesses are what earn the anti-bot wall and what starve a tap.
12. **The bridge never serves past `BRIDGE_LIMIT`, and a stitched response never
    changes files.** Same `video_id` and same `clen`, or abort. Re-extract only the
    same video at the seam.
13. **Do not delete expired `stream_cache` rows** on read — their `video_id` is what
    makes a re-play one extraction instead of a search.
14. **Never look up a legacy (`deezer:`/numeric) id.** Legacy tracks play from their
    library snapshot only; every lookup endpoint 404s them (`_reject_legacy_id`).
15. **Catalog playlists are read with the profile's access mode, never `own_session`.**
    `own_session=True` is for importing a user's *personal* library only.

### Frontend

11. **Every audio event handler must be guarded by `isCurrentGeneration()`.**
12. **Audio must stay same-origin** via `/api/stream/{id}` — and the service worker must
    keep ignoring `/api/*`, or Range seeking breaks.
13. **`profile_id` is threaded manually** on every API call — there is no interceptor;
    omissions fail silently.
14. **Frontend types mirror backend snake_case 1:1** — no mapping layer.
15. **Bump `sw.js` `VERSION`** when SW behavior changes, or installed PWAs keep the old
    shell.
16. **Rebuild the frontend explicitly** — `launchctl kickstart` alone re-serves the old
    `dist/`.
17. **Don't unpick the mobile viewport lock piecemeal** — the locked `viewport` meta,
    `.mobile-viewport-lock`, the six CSS custom properties, and the `visualViewport.scroll`
    listener are one system.

### Verification

```bash
# Types + build
cd frontend && npx tsc -b && npm run build && npm run lint

# Backend health + pipeline
curl -s http://127.0.0.1:8234/api/health
curl -s 'http://127.0.0.1:8234/api/search?q=conan%20gray' | head -c 200
curl -s http://127.0.0.1:8234/api/tracks/deezer:903771442/stream-info

# Range support (expect 206 + Content-Range)
curl -s -H 'Range: bytes=0-99' -D - -o /dev/null \
     http://127.0.0.1:8234/api/stream/deezer:903771442

# yt-dlp ranking tests
cd backend && ./.venv/bin/python -m pytest tests/ -v
```

---

## 9. Known gaps & technical debt

Documented so future work starts from an accurate picture. **Nothing here is currently
breaking production** — the app is stable — but each is a real constraint.

### Security

| # | Issue | Detail |
|---|---|---|
| S1 | **No API authentication** | `profile_id` is client-asserted with no token binding. The PIN gates the UI, not the API. Any caller can act as any profile. Deliberate for a private tunnel; **blocking for any wider exposure**. |
| S2 | **No ownership checks on `/api/playlists/{id}`** | These routes aren't profile-scoped — any caller with a playlist id can read, mutate, or delete it (`library.py:110-153`). |
| S3 | **`AUDRA_ENCRYPTION_KEY` is unset in production** | No launchd plist sets it, so `crypto_util` falls back to a key derived from a **hardcoded source constant**. Stored Spotify credentials are obfuscated, not protected. Fix: generate 32 random bytes, base64 them, add to `com.audra.backend.plist` `EnvironmentVariables` — then **re-encrypt or force reconnect**, since existing blobs are under the old key. |
| S4 | **CORS `allow_origin_regex` is broad** | Any `*.trycloudflare.com` subdomain is accepted — which is every Cloudflare quick tunnel, not just yours. Acceptable only because there's no cookie auth to steal. |

### Correctness & dead code

| # | Issue | Location |
|---|---|---|
| D1 | **`spotify_audio.py` is entirely dead** | Zero callers; imports a nonexistent `AudioFormat` symbol (`:104`); reads a nonexistent `alt_file` field (`:127,130`); its `invalidate_cache` pops a key shape that never matches (`:156`). Safe to delete. |
| D2 | **`spotify_metadata_pb2.py` / `.proto` are unused and unimportable** | The live path uses `librespot.proto.Metadata_pb2`. The vendored copy can't even import (protobuf runtime predates gencode 6.33.5). Safe to delete with D1. |
| D3 | **`spotify_mapper.py` is dead** | REST-era mapper with zero importers, superseded by `spotify_gql_mapper.py`. |
| D4 | **Three inconsistent format→container tables** | `spotify_stream.py:44,598` vs `spotify_audio.py:31` vs `spotify_metadata.proto:7`. Only the first is live, but the divergence is a trap. |
| D5 | **`range_header` accepted and ignored** in the Spotify stream branch | `catalog.py:621-645` — range handling falls entirely to Starlette's `FileResponse`. |
| D6 | **Reported bitrate is hardcoded 160** | `catalog.py:412,569`, regardless of whether the source was OGG 96/160/320. |
| D7 | **`Cache-Control: no-store` on a permanently-cached file** | The `.m4a` is never re-fetched, yet the client is told never to store it. |
| ~~D8~~ | ~~`crud.liked_ids` re-read inside the per-track import loop~~ | **Fixed** — see §5.6.11. Ids are read once into a set; inserts go through `crud.add_liked_bulk` (one transaction). |
| D9 | **`profile_uses_guest_metadata` opens a fresh DB session per call** | `spotify_guest_session.py:91`, called on every Pathfinder attempt. |
| D10 | **Unused frontend exports** | `fetchStreamInfo`, `ensureStreamReady`, `isAtLeast`, `listProfiles`, `getMetadataSource`, `fetchSavedAlbumIds`, `removeFromPlaylist`, `fetchSpotifyAuthStatus`; `useAsyncData`'s `sessionKey` option is declared but never read. |
| D11 | **`likedIds.size` as a cache key** | `LikedView.tsx:19`, `ProfileView.tsx:50` — a same-size swap won't retrigger the fetch. |

### Robustness & scale

| # | Issue | Detail |
|---|---|---|
| R1 | **Unbounded caches** | The M4A disk dir has **no eviction, size cap, or TTL**; `_spotify_streams`, `_DEVICE_IDS`, `_reentry_locks`, `_url_cache` grow forever in memory. On a long-lived process this is the most likely slow leak. |
| R2 | **Spotify audio is macOS-only** | `afconvert` is Darwin-only. The Spotify path cannot work on Linux as written. |
| R3 | **Spotify first-play latency** | Fully buffered + sequential chunk download + transcode before any byte reaches the client. |
| R4 | **No error boundary anywhere in React** | A render throw in any view unmounts the whole app — **including the audio element**, since it lives in `PlayerProvider`'s effect. Cheapest high-value fix in the codebase. |
| R5 | **External-dependency rot** | Hardcoded `_CLIENT_VERSION`, 8 persisted-query hashes, and reliance on **two third-party TOTP-secret feeds**. Any Spotify release can break these; check them first when Spotify features fail wholesale. |
| R6 | **Test coverage is uneven** | `backend/tests/` (stdlib unittest, ~180 cases) covers search resilience + dedup, the degraded contract, listening telemetry, devices, yt-dlp ranking/matching, lyrics, HLS delivery and CDN resilience; `frontend/tests/` (node:test) covers audio, glass, duration, remote playback and track keys. The Spotify audio path, library import and most React views have no tests. |
| R7 | **Frontend `credentials.json` at repo root** | A Spotify credential blob sits at both the repo root and `backend/`. It is **not** covered by `.gitignore` (which only ignores `*.db`, `.venv`, `node_modules`, `dist`). If this repo is ever pushed to a remote, that leaks. |

### Inert UI (present but non-functional)

Shuffle, repeat, queue management, connect-to-device, PiP, fullscreen, "Show all" links,
Follow (`RightPanel.tsx:96`), and the TopBar "Browse" glyph. All render; none have
handlers.

---

## 10. Extension guide

### Adding a metadata provider

1. Subclass `MetadataProvider` (`provider_base.py:9`) implementing all five coroutines,
   returning normalized `Track`/`Album`/`Artist`.
2. Prefix every id with your source via `format_entity_id`, and add the source to
   `ids.VALID_SOURCES` if it's a genuine ID namespace (not just an access mode).
3. Register it in `provider_registry.get_provider` and add it to `VALID_SOURCES` (`:15`).
4. Add any preconditions to `resolve_provider` (`:55`).
5. Extend the `MetadataSourceUpdate` pattern in `schemas.py:67` and the
   `MetadataSource` union in `api/profiles.ts:3`.
6. Add the option to `MetadataSourceSelector`.

### Implementing shuffle & repeat (the highest-value quick win)

Everything needed already exists — the queue lives in `PlayerContext` and the buttons are
already rendered.

1. Add `shuffle: boolean` and `repeat: 'off'|'all'|'one'` to `PlayerApi` (`:44-53`).
2. Keep an `orderRef: number[]` alongside `queueRef` — shuffle permutes the order, not
   the queue, so the displayed list stays stable.
3. Modify `next()` (`:253-262`) to consult `repeat` (currently it hard-stops past the
   end) and `prev()` accordingly.
4. Wire the existing buttons in `PlayerBar.tsx:103-105,125-127` and
   `NowPlayingScreen.tsx:81-83,96-98`.
5. Persist to `localStorage` alongside `audra.volume` (`:57`).

### Adding an error boundary (highest value / lowest effort)

Wrap `MainView` — **not** the providers — in a class error boundary, so a view crash
doesn't unmount `PlayerProvider` and kill audio. Reuse `Status.ErrorState` for the
fallback.

### Adding a queue UI

The data is already there (`queue` + the current index). Replace the placeholder in
`RightPanel.tsx:139-144`. Consider exposing `indexRef` as state first — it's currently
ref-only, so the UI can't observe position changes.

### Adding a new view

1. Add a member to the `View` union (`types/index.ts:109-116`).
2. Add a `view.kind === '…' &&` block in `MainView.tsx:99-142`.
3. Navigate via `navigate({kind:'…'})` — history is handled for you.
4. Load data with `useAsyncData`, passing `profileId` explicitly.
5. If it needs a mobile variant, follow `HomeView`'s pattern: fetch once, then delegate
   presentation.

### Adding a library feature

1. Model + `_migrate_*` in `main.py` if it's a new column.
2. CRUD functions in `crud.py` (synchronous).
3. Router endpoints (profile-scoped, `_require_profile`).
4. Pydantic schemas.
5. `api/library.ts` functions threading `profile_id`.
6. `LibraryContext` state — **prefer `toggleSaveAlbum`'s optimistic-plus-reconcile
   pattern** over `toggleLike`'s fire-and-forget.

### Bounding the M4A cache (recommended maintenance)

`spotify_browser._CACHE_DIR` grows without limit. A periodic sweep — LRU by `atime`
above a size cap — could run inside the existing `spotify_guest_pool_keeper` loop rather
than adding a fourth launchd service.

### Hardening for wider exposure

If Audra is ever exposed beyond a private tunnel, address in order: **S3** (set a real
`AUDRA_ENCRYPTION_KEY`), **S1** (issue a signed session token at login and derive
`profile_id` server-side instead of trusting the client), **S2** (ownership checks on
playlist routes), then **S4** (tighten CORS).
</content>
