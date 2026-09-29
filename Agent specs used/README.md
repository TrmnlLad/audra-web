# Audra — Fullstack Music Web App

A Spotify-style music app: a Vite + React + TypeScript + Tailwind frontend over
an **async FastAPI** backend that resolves **real audio**. Metadata and cover art
come from **Deezer**; full tracks are resolved from **YouTube via `yt-dlp`** and
served through a local **Range-aware streaming proxy** (with a Deezer 30s preview
fallback). Liked songs, playlists, and recently-played are persisted per profile
in **SQLite (WAL)**. Users **create a local profile first**, then enter the app.

> Legal note: full-track YouTube streaming is against YouTube's ToS and is only
> appropriate for local/personal use. The Deezer preview path is the legal
> fallback. No mock data ships in the running app.

## Stack

| Layer    | Tech                                                                 |
| -------- | -------------------------------------------------------------------- |
| Frontend | React 19, TypeScript (strict), Vite, Tailwind CSS, lucide-react      |
| Backend  | FastAPI (async), SQLAlchemy 2.0, Pydantic v2, httpx, SQLite (WAL)    |
| Audio    | `yt-dlp` binary + streaming proxy → HTML5 `<audio>`                  |
| Metadata | Deezer public API (no key)                                           |

## Prerequisites

- Node 18+, Python 3.12+ (3.14 OK), and **`yt-dlp` on `PATH`**
  (`brew install yt-dlp`). `ffmpeg` is **not** required.

## Project structure

```
Audra/
├── frontend/src/
│   ├── api/         client, profiles, catalog, library
│   ├── contexts/    PlayerContext (audio engine), LibraryContext (likes/playlists)
│   ├── hooks/       useProfile, useAsyncData
│   ├── layouts/     MusicLayout (providers + Shell: view/history/search)
│   ├── components/  ui, sidebar, topbar, main, views, rightpanel, player
│   ├── pages/       CreateProfile
│   └── types/       Track/Album/Artist/Home/StreamInfo/Playlist/View
└── backend/app/
    ├── main.py      lifespan (httpx client + tables) + routers
    ├── database.py  engine + WAL pragmas
    ├── models.py    Profile, LikedTrack, Playlist, PlaylistTrack, RecentlyPlayed, StreamCache
    ├── schemas.py   Pydantic
    ├── crud.py      sync DB ops
    ├── services/    deezer.py, ytdlp.py, cache.py
    └── routers/     profiles.py, catalog.py, library.py
```

## Run it (two terminals)

### 1. Backend (port 8234)

```bash
cd backend
# venv was created with uv; if starting fresh:
#   uv venv .venv && uv pip install --python .venv -r requirements.txt
./.venv/bin/python -m uvicorn app.main:app --reload --port 8234
```

API docs: http://127.0.0.1:8234/docs. SQLite file `backend/audra.db` is created
on first run.

> Port 8234 avoids colliding with other local services (8000/8001 are in use). If
> you change it, update the `/api` proxy `target` in `frontend/vite.config.ts`.

### 2. Frontend

```bash
cd frontend
npm install      # first time only
npm run dev
```

Open the printed URL (Vite auto-picks a free port). `/api/*` is proxied to the
backend, so no CORS setup is needed in dev — and the `<audio>` element streams
same-origin through the proxy (enables seeking).

## Flow

1. **Create profile** (username, display name, optional bio / genre / accent).
   Persisted to SQLite; id cached in `localStorage` so returning users skip it.
2. **Home** shows Deezer charts + new releases + your recently-played.
3. **Search** (top bar) hits Deezer live. Click an album/artist to browse.
4. **Play** any track → backend resolves the best YouTube audio (cached), the
   proxy streams it, and the player gives you seek / volume / next-prev /
   auto-advance.
5. **Library**: heart any track (Liked Songs), create playlists and add tracks
   via the `···` menu — all persisted per profile.

## Key API endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/search?q=` | search tracks/albums/artists |
| GET | `/api/home` | charts + new releases |
| GET | `/api/albums/{id}` · `/api/artists/{id}` · `/api/tracks/{id}` | detail |
| GET | `/api/tracks/{id}/stream-info` | resolve + container/duration |
| GET | `/api/stream/{id}` | Range-aware audio proxy |
| —   | `/api/profiles/{pid}/liked`, `/playlists`, `/recently-played` | per-profile library |
| —   | `/api/profiles`, `/api/profiles/{id}` | profile CRUD |

See `ARCHITECTURE.md` for the full design, concurrency model, and invariants.
See `SPOTIFY.md` for Spotify auth/GQL integration and postmortems (home spinner, PIN login, rate limits).
```
