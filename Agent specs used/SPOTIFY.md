# Spotify integration — architecture & incident notes

> Audience: anyone debugging Spotify metadata, library sync, or “stuck loading”
> issues. This doc covers **what broke**, **why**, and **what we changed**.

---

## How Spotify works in Audra

Audra does **not** use the public Spotify Web API for metadata. That API is
rate-limited aggressively and does not match what the web player sees.

Instead we mirror the **Spotify web player**:

| Layer | What it does |
| ----- | ------------ |
| **Auth** (`sp_dc` cookie) | User pastes their `sp_dc` cookie; backend exchanges it for a short-lived Bearer token via Spotify’s token endpoint + TOTP (`spotify_auth.py`, `spotify_totp.py`). |
| **Session headers** | Bearer + `Client-Token` for Pathfinder GQL (`spotify_session.py`). Cached ~20 min per profile. |
| **Pathfinder GQL** | Persisted GraphQL queries against `api-partner.spotify.com/pathfinder` — search, home, album, artist (`spotify_gql.py` + `spotify_gql_mapper.py`). |
| **Track fallback** | oEmbed for title/art, then GQL search to refine (`spotify_page.py`). |
| **Library sync** | Liked tracks, playlists, recents pulled via GQL and stored in SQLite (`spotify_library.py`, `POST /api/spotify/auth/sync`). |
| **Provider** | `SpotifyProvider` implements the same interface as Deezer (`spotify.py`). |

Audio playback is unchanged: **YouTube via yt-dlp** + local stream proxy. Spotify
only supplies metadata and library import.

Key files:

```
backend/app/services/spotify*.py
backend/app/routers/spotify_auth.py
backend/app/profile_response.py          # login payload shape
frontend/src/api/spotifyAuth.ts
frontend/src/lib/buildQuickAccess.ts     # home quick-access tiles
frontend/src/components/views/HomeView.tsx
```

---

## Incident 1 — Home stuck on “Loading your music…”

**When:** After playing a track, navigating back to Home (desktop + mobile).

**Symptom:** Full-page spinner forever. `GET /api/home?profile_id=N` hung 120s+;
even `/api/health` stopped responding.

### Root causes (three layers)

1. **SQLite connection pool exhaustion (backend)**  
   FastAPI’s `Depends(get_db)` kept a DB session open for the **entire**
   request. Catalog endpoints then called Spotify over the network (5–30s) while
   still holding a connection. Playback (`_resolve_playable`) did the same during
   `get_track()`. With `pool_size=10` + `max_overflow=20`, a few concurrent
   play + home + library requests wedged the server.

2. **Expensive, uncached Spotify home fetch**  
   `get_home()` fired parallel Pathfinder queries and extra playlist fetches
   (`_home_quick_tracks`) on every load. Quick-access tiles already come from
   local liked/recents in the UI — the extra fetches were redundant.

3. **Frontend all-or-nothing gate**  
   `HomeView` waited for **home + recents + liked** before rendering. `useAsyncData`
   reset to `loading: true` on every remount (no stale data). Axios had **no
   timeout**, so a wedged backend meant an infinite spinner.

### Fixes

| Area | Change |
| ---- | ------ |
| **DB lifecycle** | `_catalog_provider_scoped()` opens DB, resolves provider, **closes DB before HTTP** (`catalog.py`). Same pattern in `_resolve_playable` and `spotify_session.get_spotify_headers()`. |
| **Home caching** | In-memory `metadata_cache` on Spotify home, TTL **15 min** (`spotify.py`). |
| **Cheaper home** | Fetch main home feed first; whats-new is optional with **8s cap**. Removed `_home_quick_tracks()`. |
| **Auth storms** | Per-profile `asyncio.Lock` on token refresh; header + client-token caches (`spotify_auth.py`, `spotify_session.py`). |
| **Server timeout** | `/api/home` wrapped in `asyncio.wait_for(..., 25s)` → HTTP 504 instead of hang. |
| **Frontend resilience** | Axios **20s timeout** (`client.ts`). `useAsyncData` supports `keepPreviousData` + `sessionStorage` cache for home (`HomeView.tsx`). Spinner only when home data is **null**. |

### Verify

```bash
curl -m 5 http://127.0.0.1:8234/api/health
curl -m 30 -w "\n%{time_total}s\n" "http://127.0.0.1:8234/api/home?profile_id=3"
# Second call should be ~0ms (cache hit)
```

If health times out, the backend is wedged — restart uvicorn on **8234** only
(never `pkill -f uvicorn` broadly; other projects use uvicorn too).

---

## Incident 2 — Every profile showed “Incorrect PIN”

**When:** After Spotify work landed; login appeared broken for all users.

**Symptom:** Valid PIN → UI error “Incorrect PIN”. DB `pin_hash` values were fine.

**Cause:** Login returned the raw SQLAlchemy `Profile` ORM object. The model has a
relationship attribute `metadata_source` (object). `ProfileRead` expects
`metadata_source` as a **string**. Pydantic serialization blew up → HTTP 500 →
frontend treated it as auth failure.

**Fix:** `profile_to_read()` in `profile_response.py` builds an explicit
`ProfileRead` (string `metadata_source`, `spotify_connected` flag). Used by
`auth.py` login/set-pin and `profiles.py`.

---

## Incident 3 — Home quick-access mixed Deezer + Spotify tracks

**When:** Profile set to Spotify metadata; first quick-access row showed Deezer IDs.

**Cause:** `buildQuickAccess()` merged liked/recents from SQLite without filtering
by active metadata source.

**Fix:** `trackMatchesMetadataSource()` in `buildQuickAccess.ts` — Spotify
profiles only show `spotify:` IDs; Deezer profiles hide `spotify:` prefixed IDs.
`HomeView` / `MainView` pass `metadataSource` from the profile.

---

## Rate limiting — design choices

Spotify’s web session is sensitive to burst traffic. Mitigations in code:

1. **GQL only** — no REST catalog calls for browse/search/home.
2. **Aggressive caching** — home 15 min, search 5 min, track/album/artist 30 min.
3. **Don’t hold DB during I/O** — frees connections so parallel requests don’t
   queue behind stuck sessions.
4. **Single token refresh** — per-profile lock prevents N concurrent TOTP exchanges.
5. **Header reuse** — Bearer + Client-Token cached; invalidate and retry once on
   auth errors in `pathfinder_query()`.
6. **Optional enrichment** — whats-new feed skipped if slow; UI still renders from
   cached home + local library.

If Spotify starts returning 401/403, reconnect `sp_dc` in profile settings and
run library sync.

---

## Cloudflare quick tunnel (502 Bad Gateway)

Unrelated to Spotify logic but common when sharing the app remotely.

The quick tunnel (`*.trycloudflare.com`) proxies to **`http://127.0.0.1:4173`**
— Vite **preview**, not the dev server on 5173.

| Process | Port | Role |
| ------- | ---- | ---- |
| uvicorn | 8234 | API |
| `npm run preview` | 4173 | Frontend + `/api` proxy (tunnel target) |
| `cloudflared tunnel --url http://127.0.0.1:4173` | — | Public URL |

**502** means Cloudflare is up but **4173 is down**. Restart preview; only start a
**new** tunnel if the `cloudflared` process died (new random hostname).

```bash
cd backend && ./.venv/bin/python -m uvicorn app.main:app --reload --port 8234
cd frontend && npm run preview -- --host 127.0.0.1 --port 4173
cloudflared tunnel --url http://127.0.0.1:4173   # only if tunnel process missing
```

See `frontend/vite.config.ts` (`preview` block) for proxy + `allowedHosts`.

---

## Session stability (401 / reconnect)

Spotify web-player sessions have **two layers**:

| Layer | Lifetime | Refresh |
| ----- | -------- | ------- |
| **Access token** (Bearer) | ~1 hour | Auto re-exchanged from stored `sp_dc` |
| **`sp_dc` cookie** | Days–weeks | User must paste a fresh cookie |

### What we do automatically

1. **Proactive refresh** — access tokens refresh **12 minutes before** expiry
   (`spotify_auth.py`, `_TOKEN_REFRESH_LEEWAY`).
2. **Background keeper** — every 3 minutes, warm sessions for all connected profiles
   (`spotify_session_keeper.py`, started in `main.py` lifespan).
3. **Pathfinder retry** — on 401/UNAUTHENTICATED: invalidate header cache → retry →
   force `sp_dc` re-exchange → retry (`spotify_gql.pathfinder_query`, 3 attempts).
4. **Stale metadata fallback** — if auth fails but we have cached home/search/album
   data from the last 24h, serve that instead of a hard error (`spotify.py`
   `_cached_fetch` + `cache.get_stale`).
5. **Structured API errors** — HTTP 401 returns:
   ```json
   { "code": "spotify_reconnect_required", "message": "...", "reconnect": true }
   ```
6. **Manual refresh** — `POST /api/spotify/auth/refresh?profile_id=N` (no new cookie).
7. **Frontend** — proactive refresh on app load; global reconnect banner; human
   error copy instead of raw axios 401 text.

### When user must reconnect

If `sp_dc` itself expired (Spotify logged out, password change, cookie rotated),
automatic refresh cannot recover. The UI shows **“Spotify session expired”** with a
**Reconnect** button → Profile → paste fresh `sp_dc`.

### Verify session health

```bash
curl -X POST "http://127.0.0.1:8234/api/spotify/auth/refresh?profile_id=3"
curl "http://127.0.0.1:8234/api/spotify/auth/status?profile_id=3"
```

---

## Audio resolution (YouTube / yt-dlp)

Metadata comes from Spotify (or Deezer); **audio** is always resolved separately
via `yt-dlp` searching YouTube (`backend/app/services/ytdlp.py`).

### How matching works

1. Several queries per track (ISRC when present, `artist title official audio`,
   Topic-style queries, plain `title artist`).
2. Up to ~24 deduped search results are ranked.
3. **Positive signals:** title token overlap, artist in uploader/title, YouTube
   `- Topic` channels, “official audio/video”, duration within ~12s of catalog.
4. **Negative signals:** interview, podcast, producer breakdown, reaction,
   cover/remix, duration 2×+ longer than the song (typical for interviews).
5. After resolve, reject URLs whose audio duration is >45s off from catalog;
   try the next candidate. Stale DB cache entries with bad duration are dropped
   on the next play (`catalog.py`).

### If a track still plays the wrong video

- Play again — bad cache should re-resolve automatically.
- Ensure catalog `duration` is populated (Spotify GQL path sets it; oEmbed-only
  tracks rank worse without duration).
- ISRC in metadata gives the best YouTube hit when available.

---

## Related docs

- `ARCHITECTURE.md` — ports, invariants, overall topology
- `music-app-apis-reference.md` — external API notes
