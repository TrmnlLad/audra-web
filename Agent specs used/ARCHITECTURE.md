# Audra — Architecture & Engineering Spec

> Audience: SWE agents / LLMs continuing work on this repo. This document is the
> source of truth for how the app is wired **right now**. Read it fully before
> editing. Load-bearing behavior is flagged as **INVARIANT**.

---

## 1. What this is

Audra is a **fullstack music-streaming web app**: a Spotify-style desktop UI
backed by a real metadata + audio pipeline.

- **Metadata/art:** Deezer public API (no key) — search, charts, albums,
  artists, tracks (incl. ISRC), cover art.
- **Audio:** **full tracks** resolved from YouTube via the `yt-dlp` binary, then
  served through a **local Range-aware streaming proxy**. If a YouTube resolve
  fails, the backend transparently falls back to Deezer's 30-second preview MP3
  so the UI always has audio.
- **Per-profile state:** Liked Songs, playlists (CRUD), and recently-played are
  persisted in **SQLite (WAL)**.
- **Gate:** a user must create a local profile before entering the app.

There is **no mock data** anywhere in the running app — every track, image,
artist, and section comes from the backend.

> Legal note: streaming full tracks from YouTube is against YouTube's ToS. This
> is acceptable for the local/personal-scale target the owner chose; it is **not**
> suitable for public production without licensing. The Deezer-preview path is
> the legal fallback.

### Two processes
- **Frontend** — Vite + React 19 + TypeScript (strict) + Tailwind SPA.
- **Backend** — async FastAPI + SQLAlchemy 2.0 + SQLite, plus the `yt-dlp`
  binary on `PATH`.

---

## 2. Runtime topology

```
Browser (http://localhost:5173+)
   │  fetch /api/*  (+ <audio src=/api/stream/{id}>)
   ▼
Vite dev server ── proxy /api ──►  FastAPI (uvicorn) 127.0.0.1:8234
                                     │   ├─ Deezer API (httpx, async)      [metadata + art]
                                     │   ├─ yt-dlp subprocess (bounded)    [resolve audio URL]
                                     │   └─ streaming proxy (httpx stream) ─► googlevideo CDN (Range)
                                     └─ SQLAlchemy ─► SQLite WAL (backend/audra.db)
```

- **Backend port: `8234`** (8000/8001 are used by *other* services on this
  machine — a "Telegram Mini App" lives on :8000). **INVARIANT: do not bind
  8000/8001 and never `pkill -f uvicorn` broadly** (it kills the owner's other
  projects that share the `uvicorn app.main:app` command string). Manage Audra's
  backend only by its own PID / the `127.0.0.1:8234` listener.
- **Frontend port:** Vite auto-increments from `5173`; on this machine it lands
  on **`5176`** (lower ports are taken).
- **Proxy:** `frontend/vite.config.ts` → `/api` → `http://127.0.0.1:8234`.
  **INVARIANT: proxy target must equal the uvicorn `--port`.**
- **Audio path:** the `<audio>` element loads `/api/stream/{trackId}` (same
  origin via the proxy). The backend proxies the bytes with HTTP Range support,
  which is what makes **seeking** work and sidesteps CORS/expiry on the raw
  googlevideo URL.

---

## 3. Repository layout

```
Audra/
├── ARCHITECTURE.md / README.md / SPOTIFY.md / FRONTEND_CLONE.md / music-app-apis-reference.md
├── frontend/
│   └── src/
│       ├── main.tsx, App.tsx (profile gate), index.css
│       ├── api/            client.ts, profiles.ts, catalog.ts, library.ts
│       ├── contexts/       PlayerContext.tsx, LibraryContext.tsx
│       ├── hooks/          useProfile.ts, useAsyncData.ts
│       ├── layouts/        MusicLayout.tsx  (providers + Shell: view/history/search)
│       ├── pages/          CreateProfile.tsx
│       ├── components/
│       │   ├── ui/         CoverArt, IconButton, PlayButton, Slider, Status
│       │   ├── sidebar/    Sidebar, LibraryRow
│       │   ├── topbar/     TopBar
│       │   ├── main/       MainView, ContentRow, MediaCard, QuickAccessTile,
│       │   │               TrackRow, TrackList, TrackMenu
│       │   ├── views/      HomeView, SearchView, AlbumView, ArtistView,
│       │   │               LikedView, PlaylistView, CollectionHero
│       │   ├── rightpanel/ RightPanel
│       │   └── player/     PlayerBar
│       ├── types/index.ts  (Track/Album/Artist/Home/StreamInfo/Playlist/View)
│       └── lib/            cn.ts, time.ts
└── backend/
    ├── requirements.txt    (fastapi, uvicorn[standard], SQLAlchemy, pydantic, httpx)
    ├── audra.db            (SQLite WAL; gitignored; auto-created)
    └── app/
        ├── main.py         (lifespan: httpx client + create_all; CORS; routers)
        ├── database.py     (engine + WAL pragmas + pooled get_db)
        ├── models.py       (Profile, LikedTrack, Playlist, PlaylistTrack,
        │                    RecentlyPlayed, StreamCache)
        ├── schemas.py      (Pydantic: Profile/Track/Album/Artist/Home/Stream/...)
        ├── crud.py         (sync DB ops: stream cache + library)
        ├── services/       deezer.py, ytdlp.py, cache.py
        └── routers/        profiles.py, catalog.py, library.py
```

---

## 4. Backend

### 4.1 Concurrency model (the important part)
- **Async vs sync split:** network/stream endpoints (`catalog`) are `async def`;
  DB-only endpoints (`profiles`, `library`) are sync `def` and run in FastAPI's
  threadpool. Inside async endpoints, DB work is wrapped in
  `run_in_threadpool(...)` opening its own `Session` (see `catalog._read_cache`).
  **INVARIANT: never touch a sync `Session` directly on the event loop.**
- **SQLite WAL** (`database.py` connect pragmas: `journal_mode=WAL`,
  `synchronous=NORMAL`, `busy_timeout=30000`, `foreign_keys=ON`) + a pooled
  engine (`pool_size=10, max_overflow=20`) → concurrent readers + one writer,
  which comfortably covers the 5-6 simultaneous-profile target.
- **yt-dlp bounding:** `services/ytdlp._resolve_semaphore = Semaphore(6)` caps
  concurrent extraction subprocesses (sized for a full cohort cold-starting at
  once). Per-track `asyncio.Lock`s ensure two plays of the same track resolve
  once, not twice.
- **Shared httpx client:** one `AsyncClient` created in `main.lifespan`, reused
  for Deezer *and* the streaming proxy (keep-alive pool of 100/20).

### 4.2 Metadata — `services/deezer.py`
- Normalizes Deezer JSON into our `Track/Album/Artist` (so the app never sees
  Deezer-specific shapes). `_get()` wraps every call in a `TTLCache`
  (`services/cache.py`): charts/editorial 30 min, everything else 5 min.
- `search()` and `get_artist()`/`get_home()` fan out with `asyncio.gather`.

### 4.3 Audio resolution — `services/ytdlp.py`
Pipeline (mirrors `music-app-apis-reference.md` §4-5):
1. Query = **ISRC first**, else `"{title} {artist}"` (ISRC falls back to
   title+artist if it yields nothing).
2. `yt-dlp --flat-playlist --dump-json "ytsearch5:{q}"` → candidates (fast,
   ~1.5s).
3. `_rank()` scores by artist-in-channel/title, title match, official/audio/
   lyric flags, **duration closeness**, and penalizes cover/remix/8d/sped-up.
4. `yt-dlp -f "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio" -j <url>` on the
   best (and a 2nd fallback) candidate → direct audio URL + container/codec/abr
   (~3s). **Single audio-only format ⇒ no ffmpeg merge needed.**
5. Expiry parsed from the URL's `expire` query param (minus a 5-min safety
   margin). Cached in-memory **and** in the `stream_cache` table.

### 4.4 HTTP API
| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{status:"ok"}` |
| GET | `/api/search?q=&limit=` | `{tracks,albums,artists}` |
| GET | `/api/home` | `{quick_access, sections[]}` (charts + new releases) |
| GET | `/api/albums/{id}` | album + ordered tracks |
| GET | `/api/artists/{id}` | artist + top_tracks + albums |
| GET | `/api/tracks/{id}` | normalized track (incl. ISRC) |
| GET | `/api/tracks/{id}/stream-info` | resolves (yt-dlp/preview), returns container/codec/duration + `stream_path` |
| GET | `/api/stream/{id}` | **Range-aware audio proxy**; re-resolves once on 403/410 |
| GET/PUT/DELETE | `/api/profiles/{pid}/liked[...]` | liked songs + `/liked/ids` |
| GET/POST | `/api/profiles/{pid}/playlists` | list / create |
| GET/PATCH/DELETE | `/api/playlists/{plid}` | detail / rename / delete |
| POST/DELETE | `/api/playlists/{plid}/tracks[/{trackId}]` | add / remove |
| GET/POST | `/api/profiles/{pid}/recently-played` | history (server trims to 30) |
| GET/POST | `/api/profiles` , GET `/api/profiles/{id}` | profile CRUD |

`stream-info` and `stream` take a Deezer track id; the backend looks up the
track metadata (cached) to build the resolve query, so playback endpoints are
**stateless** w.r.t. the client (no snapshot needed to play). Library
write-endpoints **do** accept a `TrackSnapshot` body so the library renders
without re-hitting Deezer.

### 4.5 Data model (SQLite)
`profiles` (unchanged) + `liked_tracks`, `playlists`, `playlist_tracks`,
`recently_played` (all carry a denormalized `TrackSnapshotMixin`: track_id,
title, artist, *_id, cover(_large), duration, isrc, preview), and `stream_cache`
(track_id PK → video_id, stream_url, container, codec, bitrate, duration,
expires_at). **INVARIANT — no migrations:** schema is `create_all()` only; on a
column change, delete `backend/audra.db` (auto-recreates).

---

## 5. Frontend

### 5.1 Control flow & state
- `App.tsx` → `useProfile()` gate (unchanged): no profile → `CreateProfile`;
  else → `MusicLayout`.
- `MusicLayout` mounts **`LibraryProvider` → `PlayerProvider` → `Shell`**.
  - **`Shell`** owns navigation: `view: View` (discriminated union: home |
    search | liked | album | artist | playlist), a `history` stack for the Back
    button, the search `query`, and `panelOpen`. There is still **no router** —
    navigation is `view` state + a manual history stack.
- **`PlayerContext`** (the audio engine): owns a single `new Audio()` element,
  `queue`/`current`/`isPlaying`/`loading`/`elapsed`/`duration`/`volume`.
  `playTracks(tracks, i)` sets `<audio>.src = /api/stream/{id}`; events
  (`timeupdate`/`loadedmetadata`/`playing`/`waiting`/`ended`/`error`) drive
  state; `ended`→auto-next; `error`→skip to next. Volume persists to
  `localStorage` (`audra.volume`). Recents are POSTed on each track start.
  **INVARIANT:** progress-bar max uses `<audio>.duration` when finite, else the
  Deezer `track.duration`.
- **`LibraryContext`**: `likedIds: Set`, `playlists`, optimistic `toggleLike`,
  `createPlaylist`/`addToPlaylist`/`removePlaylist`. Like-state is shared so
  every heart in the UI stays in sync.

### 5.2 Views (`components/views/`)
`HomeView` (quick-access top tracks + Recently played + filtered chart/release
sections), `SearchView` (live Deezer search; debounced via controlled TopBar
input), `AlbumView`, `ArtistView`, `LikedView`, `PlaylistView`. All track lists
go through `TrackList` → `TrackRow` (wired to the player; double-click or
play-button to play in context; heart; `TrackMenu` add-to-playlist). Detail
views share `CollectionHero`.

### 5.3 Images
`CoverArt` renders the real `<img>` (Deezer CDN) with **`onError` → deterministic
gradient fallback** keyed by a seed string. Artists render as circles.
**INVARIANT:** no gradient-only placeholder data remains; gradients are only the
fallback when an image URL is missing or fails.

### 5.4 API field naming
Frontend types mirror the backend **snake_case** 1:1 (`artist_id`, `cover_large`,
`quick_access`, `top_tracks`, `stream_path`, …) so there is **no mapping layer**.
Keep this when adding fields.

---

## 6. Conventions & invariants (read before editing)

1. Strict TS, no `any`; type props with `interface`; `@/` ⇒ `src/`.
2. Tailwind tokens only for themeable styles (`tailwind.config.ts`).
3. Backend: async for network/stream, sync (threadpool) for DB; never block the
   loop with a sync Session.
4. Bound external work — keep the yt-dlp semaphore; reuse the shared httpx
   client; cache metadata + stream resolutions.
5. No DB migrations → reset `audra.db` on schema changes.
6. Never bind 8000/8001; never broad-`pkill`; manage only Audra's own PID.
7. Verify with `npx tsc -b`, `npm run build`, and `curl` against `:8234`.
8. yt-dlp must be on `PATH` (`brew install yt-dlp`). ffmpeg is **not** required.

---

## 7. Extension pointers
- **Shuffle/repeat:** the player has the queue; add modes in `PlayerContext`.
- **Queue UI / "now playing" big view:** queue already exists in context.
- **Crossfade/EQ:** wrap the `<audio>` in Web Audio (`MediaElementSourceNode` →
  GainNode/BiquadFilter) per ref §6.2.
- **Profile edit / logout:** `useProfile.clearProfile()` exists; add UI in
  `TopBar`.
- **Search debounce:** currently fires per keystroke; add a debounce if Deezer
  rate limits bite.
- **Scrobbling/lyrics/radio:** see `music-app-apis-reference.md` §9 phase 4.

---

## 8. Environment notes & history
- **Python 3.14:** bundled pip/ensurepip is broken here; the venv was created
  with **`uv`** (`uv venv .venv && uv pip install --python .venv -r
  requirements.txt`). Pydantic/FastAPI are pinned to versions with cp314 wheels.
- **yt-dlp** binary at `/opt/homebrew/bin/yt-dlp`; **ffmpeg not installed** (not
  needed — we proxy a single audio-only format).
- **Ports:** Audra backend `8234`, frontend `5176`; `:8000` is the owner's
  Telegram app (left untouched). `lucide-react` is on the `1.x` line.

---

## 9. Run & verify
```bash
# Backend (terminal 1)
cd backend && ./.venv/bin/python -m uvicorn app.main:app --reload --port 8234
#   docs: http://127.0.0.1:8234/docs

# Frontend (terminal 2)
cd frontend && npm install && npm run dev

# Verify backend pipeline
curl -s http://127.0.0.1:8234/api/search?q=conan%20gray | head -c 200
curl -s http://127.0.0.1:8234/api/tracks/903771442/stream-info        # yt-dlp resolve
curl -s -H 'Range: bytes=0-99' -D - -o /dev/null \
     http://127.0.0.1:8234/api/stream/903771442                       # expect 206 + Content-Range
```
