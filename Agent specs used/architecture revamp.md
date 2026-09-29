# Architecture Revamp: Spotify Metadata Integration

> **Audience:** SOTA implementation agent / SWE continuing Audra.  
> **Goal:** Add Spotify as a per-profile toggleable metadata source alongside Deezer.  
> **Out of scope (this phase):** Spotify playlist import/transfer, syncing user Spotify library into Audra playlists, Spotify audio playback.  
> **Gold-standard reference:** [sonic-liberation/spotube-plugin-spotify](https://github.com/sonic-liberation/spotube-plugin-spotify) (v0.2.2, ~227★) — port its auth + Pathfinder GQL client to Python/FastAPI.

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Internet Research & Alternatives Evaluated](#2-internet-research--alternatives-evaluated)
3. [Current Audra Architecture (Baseline)](#3-current-audra-architecture-baseline)
4. [Target Architecture](#4-target-architecture)
5. [Gold Standard: spotube-plugin-spotify](#5-gold-standard-spotube-plugin-spotify)
6. [Spotify Authentication](#6-spotify-authentication)
7. [Spotify Metadata API Layer](#7-spotify-metadata-api-layer)
8. [Provider Abstraction Layer](#8-provider-abstraction-layer)
9. [Playback Decoupling (Critical)](#9-playback-decoupling-critical)
10. [Database Schema Changes](#10-database-schema-changes)
11. [API Contract Changes](#11-api-contract-changes)
12. [Frontend: Profile Toggle UI](#12-frontend-profile-toggle-ui)
13. [Nuclear / Spotube Pattern Alignment](#13-nuclear--spotube-pattern-alignment)
14. [Implementation Phases](#14-implementation-phases)
15. [Acceptance Criteria](#15-acceptance-criteria)
16. [Risks & Mitigations](#16-risks--mitigations)
17. [Appendices](#17-appendices)

---

## 1. Executive Summary

Audra today is a Deezer-metadata + YouTube-playback stack. Users want a **profile-level toggle** to browse/search with **Spotify’s catalog UX** (artists, albums, tracks, editorial home) while **keeping YouTube as the sole full-track audio source**.

The smoothest path is **not** to embed Spotube’s Hetu plugin runtime, but to **port** the plugin’s two proven layers into Audra’s existing FastAPI service:

| Layer | Reference | Audra target |
|-------|-----------|--------------|
| Auth | `src/segments/auth.ht` | `backend/app/services/spotify_auth.py` |
| Metadata | `src/segments/{search,album,artist,track,browse}.ht` + `converter/` | `backend/app/services/spotify.py` + `spotify_gql.py` + `spotify_mapper.py` |
| Provider routing | Nuclear `MetadataProvider` / Spotube plugin bridge | `provider_base.py` + `provider_registry.py` |
| Audio | Unchanged | `ytdlp.py` — ISRC-first resolve |

**Design invariants:**

- Metadata source is **per-profile** (`deezer` default, `spotify` optional).
- Catalog IDs are **source-scoped** — never mix Deezer and Spotify IDs on the same request without an explicit `source`.
- Spotify login is **per-profile**; tokens encrypted at rest.
- Library rows (liked, playlists, recents, saved albums) remain **denormalized snapshots** — switching metadata source does not rewrite existing library data.
- **Playlist transfer from a real Spotify account is explicitly deferred** (no `fetchPlaylist`, no OAuth library scopes in v1).

---

## 2. Internet Research & Alternatives Evaluated

### 2.1 Recommended: sonic-liberation/spotube-plugin-spotify

| | |
|---|---|
| **What** | Community Spotube metadata plugin (Hetu script + C++ wrapper) |
| **Stars / activity** | ~227★, active through Mar 2026 |
| **Why it wins** | Same architecture Audra needs: Spotify login → internal web-player token → Pathfinder GQL → normalized track/album/artist objects with **ISRC** for YouTube matching |
| **Caveats** | TOTP “nuance” secrets break when Spotify rotates; plugin issues (#52–#56) show 401/403 when tokens expire; community maintains gist fallbacks |
| **Audra use** | **Port logic, do not run the plugin** |

Related Spotube ecosystem (reference only):

- [KRTirtho/spotube](https://github.com/KRTirtho/spotube) — plugin host (Hetu), removed built-in Spotify API for legal reasons; BYO metadata via plugins.
- [KRTirtho/spotube-plugin-musicbrainz-listenbrainz](https://github.com/KRTirtho/spotube-plugin-musicbrainz-listenbrainz) — shows the metadata-plugin interface pattern (search, artist, album capabilities).
- [spotube.krtirtho.dev/docs/developing-plugins](https://spotube.krtirtho.dev/docs/developing-plugins/introduction/) — plugin capability model (`authentication`, `metadata`).

### 2.2 Nuclear (pattern reference, not Spotify implementation)

| | |
|---|---|
| **Docs** | [docs.nuclearplayer.com — Plugins and providers](https://docs.nuclearplayer.com/nuclear/core-concepts/plugins-and-providers) |
| **Model** | `MetadataProvider` vs `StreamingProvider`; user picks active source in “Sources” view; capabilities declared per provider |
| **Spotify status** | Legacy Nuclear Spotify search/import **broken** (404 API changes, maintainer moved to [NuclearPlayer/nuclear-xrd](https://github.com/NuclearPlayer/nuclear-xrd) rewrite). **Do not depend on Nuclear’s Spotify code.** |
| **Audra use** | Copy the **separation of concerns** and capability flags; implement natively in Python/TS |

### 2.3 spotDL/spotify-downloader (secondary reference)

| | |
|---|---|
| **Repo** | [spotDL/spotify-downloader](https://github.com/spotDL/spotify-downloader) (~25k★) |
| **Role** | Metadata from Spotify + match/download audio from YouTube |
| **Audra use** | Reference for **ISRC → YouTube** matching philosophy (Audra already does this in `ytdlp.py`). Not a metadata provider drop-in. |

### 2.4 SpotifyScraper (fallback tier)

| | |
|---|---|
| **Repo** | [AliAkhtari78/SpotifyScraper](https://github.com/AliAkhtari78/SpotifyScraper) |
| **Pros** | No OAuth for **public** search/album/artist; Python; typed models |
| **Cons** | Scrapes web-player embed token — brittle; ToS gray area; no personalized home feed; logged-in features need `sp_dc` anyway |
| **Audra use** | **Tier-2 fallback** if GQL + auth break; implement behind `SpotifyProvider` with feature flag `SPOTIFY_FALLBACK_SCRAPER=1` |

### 2.5 librespot / librespot-python (not recommended for Audra metadata)

| | |
|---|---|
| **Repos** | [librespot-org/librespot](https://github.com/librespot-org/librespot), [kokarare1212/librespot-python](https://github.com/kokarare1212/librespot-python) |
| **Pros** | Deep protocol access; Web API tokens via session |
| **Cons** | Premium-oriented; alpha Python port; metadata endpoints shifting (`extended-metadata` migrations, open bugs); account risk |
| **Audra use** | **Avoid for v1.** Revisit only if official Web API + spotube auth path fails. |

### 2.6 Official Spotify Web API (stability tier)

| | |
|---|---|
| **Docs** | [developer.spotify.com/documentation/web-api](https://developer.spotify.com/documentation/web-api) |
| **Pros** | Documented REST; stable search/album/artist/track |
| **Cons** | Requires Developer Dashboard app for some flows; rate limits; no rich `homeSections` editorial feed |
| **Audra use** | **Tier-1B:** use REST for search/detail if GQL hashes rot; same `accessToken` from spotube auth flow works on `api.spotify.com/v1/*` |

### 2.7 Decision matrix

| Option | Auth | Home feed | ISRC | Maintenance | Fit |
|--------|------|-----------|------|-------------|-----|
| **spotube-plugin-spotify (port)** | sp_dc + TOTP | ✅ GQL | ✅ | Community gist updates | **Primary** |
| Spotify Web API REST | Same token | ❌ (use Deezer home or static charts) | ✅ | Official docs | **Fallback** |
| SpotifyScraper | Optional | Limited | ✅ | Scraper breakage | **Emergency** |
| librespot-python | Premium session | ✅ | ✅ | High | **Defer** |
| Nuclear Spotify plugin | N/A | N/A | N/A | Abandoned | **Reject** |

---

## 3. Current Audra Architecture (Baseline)

```
Browser (Vite React, :5173+)
    │  /api/* proxied
    ▼
FastAPI (:8234) ── httpx ──► Deezer public API (metadata)
    │
    ├── catalog.py ──► deezer.search/home/album/artist/track
    ├── catalog.py ──► ytdlp.resolve(track) ──► YouTube CDN proxy
    └── library.py ──► SQLite (liked, playlists, recents, saved albums)
```

**Load-bearing files today:**

| Area | Path |
|------|------|
| Deezer client | `backend/app/services/deezer.py` |
| Catalog routes | `backend/app/routers/catalog.py` |
| YouTube resolve | `backend/app/services/ytdlp.py` |
| Schemas | `backend/app/schemas.py` (`Track`, `Album`, `Artist`, `HomeResponse`, `SearchResults`) |
| Profile UI | `frontend/src/components/views/ProfileView.tsx` |
| Catalog API client | `frontend/src/api/catalog.ts` |
| Types | `frontend/src/types/index.ts` |

**INVARIANT (do not break):** Backend binds **port 8234**; Vite proxy target must match; never `pkill -f uvicorn` broadly.

**Gap:** `catalog.py` endpoints are **global** — no `profile_id`, no `source`. `_resolve_playable()` **always** calls `deezer.get_track(track_id)` even if UI showed Spotify metadata.

---

## 4. Target Architecture

```
Frontend
  ProfileView ──► Metadata toggle [Deezer | Spotify]
  catalog.ts  ──► ?profile_id={id}  (and optional ?source= override)

FastAPI
  ┌─────────────────────────────────────────────────────────┐
  │ CatalogRouter                                            │
  │   resolve_provider(profile_id, source?) → MetadataProvider│
  └───────────────────────────┬─────────────────────────────┘
                              │
         ┌────────────────────┼────────────────────┐
         ▼                    ▼                    ▼
  DeezerProvider      SpotifyProvider      (future providers)
  (existing logic)    auth + gql/rest
         │                    │
         └────────┬───────────┘
                  ▼
         Normalized schemas (Track/Album/Artist/Home/Search)
                  │
  Stream path     ▼
  resolve_playable(track_id, source) ──► provider.get_track() ──► ytdlp (ISRC)
```

**User-visible behavior:**

1. Default: Deezer (zero config, today’s behavior).
2. User opens Profile → selects Spotify → prompted to connect Spotify account.
3. After connect: search, home, album/artist pages use Spotify IDs and artwork.
4. Play still resolves via YouTube using title/artist/ISRC from whichever provider supplied the track.
5. Existing liked songs/playlists keep their stored snapshots (mostly Deezer-origin IDs).

---

## 5. Gold Standard: spotube-plugin-spotify

### 5.1 Repo layout (port map)

```
spotube-plugin-spotify/
├── plugin.json
├── src/
│   ├── plugin.ht              → wire endpoints (skip)
│   ├── segments/
│   │   ├── auth.ht            → spotify_auth.py      ★
│   │   ├── search.ht          → spotify.py::search    ★
│   │   ├── album.ht           → spotify.py::get_album ★
│   │   ├── artist.ht          → spotify.py::get_artist★
│   │   ├── track.ht           → spotify.py::get_track ★
│   │   ├── browse.ht          → spotify.py::get_home  ★
│   │   ├── playlist.ht        → DEFERRED (out of scope)
│   │   └── user.ht            → DEFERRED (library import)
│   └── converter/             → spotify_mapper.py    ★
```

### 5.2 Plugin manifest (capabilities)

From `plugin.json`:

```json
{
  "abilities": ["authentication", "metadata"],
  "apis": ["webview", "localstorage", "timezone"]
}
```

Audra equivalents:

| Plugin API | Audra equivalent |
|------------|------------------|
| `webview` | Browser popup / modal with `accounts.spotify.com` |
| `localstorage` | SQLite `profile_spotify_auth` + encrypted fields |
| `timezone` | Server UTC + Spotify `server-time` endpoint |

---

## 6. Spotify Authentication

Reverse-engineered from `src/segments/auth.ht` (verified Mar 2026).

### 6.1 Flow

```
1. User logs in at https://accounts.spotify.com/ (popup WebView)
2. On success, extract cookie sp_dc from document.cookie
3. Fetch latest TOTP nuance secret (versioned)
4. GET https://open.spotify.com/api/server-time → serverTime (seconds)
5. Generate 6-digit TOTP (SHA1, 30s window) from nuance secret
6. GET https://open.spotify.com/api/token?reason=transport&productType=web-player
        &totp={code}&totpServer={code}&totpVer={nuance.v}
   Headers: Cookie: sp_dc={value};  User-Agent: (randomized string)
7. Response: { accessToken, accessTokenExpirationTimestampMs }
8. Schedule refresh before expiry (plugin uses Timer.periodic)
```

**Corrections vs older drafts:**

- Token exchange is **GET with query params**, not POST form body.
- Nuance is `{ "v": int, "s": string }`, not a raw base32 array.
- Cookie header format: `sp_dc=<value>;` (note semicolon).
- `totpVer` must match nuance version.

### 6.2 Nuance secret sourcing (operational)

Primary source in plugin (GitHub Gist):

```
https://api.github.com/gists/22ed9c6ba463899e933427f7de1f0eef
→ files["nuances.json"]["content"] → JSON array of {v, s}
→ pick max(v)
```

Community fallbacks when gist breaks (seen in issues #52, #55):

- `https://gist.githubusercontent.com/ryu7x/a622d4c1a12c36afdcf701201e9482a3/raw/.../nuance.json`
- [ryu7x/Lune-spotify-nuance](https://github.com/ryu7x/Lune-spotify-nuance)
- Extract fresh secrets from Spotify web bundles: [misiektoja/spotify_monitor secret grabber](https://github.com/misiektoja/spotify_monitor)

**Audra requirement:** Self-host `backend/data/spotify_nuances.json` and env `SPOTIFY_TOTP_NUANCE_URL` with ordered fallback list. Never hard-depend on a single third-party gist in production.

### 6.3 Storage model

```python
class ProfileSpotifyAuth(Base):
    __tablename__ = "profile_spotify_auth"
    profile_id: int  # PK, FK profiles.id CASCADE
    encrypted_sp_dc: str          # AES-256-GCM
    encrypted_access_token: str | None
    access_token_expires_at: datetime | None
    created_at / updated_at
```

`sp_dc` is the long-lived credential; `accessToken` is short-lived (~1h). Refresh = re-run nuance + TOTP + token GET.

### 6.4 Auth endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/spotify/auth/status?profile_id=` | `{ connected, expires_at }` |
| `POST` | `/api/spotify/auth/login-url` | `{ url: "https://accounts.spotify.com/" }` |
| `POST` | `/api/spotify/auth/callback` | Body: `{ profile_id, sp_dc }` — validate, encrypt, exchange token |
| `POST` | `/api/spotify/auth/logout` | Body: `{ profile_id }` — delete row |

### 6.5 Web login capture (frontend)

Audra is a **web SPA** (not Tauri). Practical approach:

1. `window.open` popup to Spotify Accounts.
2. Poll popup `location.href` for `accounts.spotify.com/.../status` (or listen `postMessage` if using redirect bridge page on same origin).
3. **Cookie limitation:** `sp_dc` is `HttpOnly` on Spotify’s domain — popup JS cannot read it on cross-origin pages.

**Required pattern (same as Spotube desktop WebView):**

- Option A: Backend-hosted **OAuth bridge page** on Audra origin that receives redirect and uses a server-side session (complex).
- Option B: **Manual cookie paste** (dev-only, bad UX).
- Option C (recommended): Small **local auth helper** route — user logs in via popup; Audra serves `/spotify-auth-capture.html` that Spotify redirects to with a one-time code; backend exchanges using PKCE-like flow…

**Pragmatic v1 (match spotube-plugin):** Use embedded **iframe modal** only works if Spotify allows framing (often blocked). **Use popup + backend proxy:**

Implement `POST /api/spotify/auth/callback` accepting `sp_dc` extracted by a **companion capture flow**:

1. Deploy minimal static page at `/spotify-callback` on Audra origin.
2. User installs no extension; instead open Spotube-style instructions: use browser devtools Application → Cookies → copy `sp_dc` (bad).

**Better v1:** Copy Spotube’s approach for **desktop WebView** — for **web**, use Spotify **official Authorization Code + PKCE** with a registered Audra dev app as **alternate path** when `AUDRA_SPOTIFY_CLIENT_ID` is set. The spotube TOTP path remains primary for “no dashboard” local use.

Document both paths in implementation:

| Path | When | Needs |
|------|------|-------|
| **TOTP + sp_dc** (spotube) | Personal/local, no Spotify app | User cookie capture mechanism |
| **OAuth PKCE** (official) | Production web | `SPOTIFY_CLIENT_ID`, redirect URI |

For cookie capture on web without extensions, the spotube plugin uses **native WebView with cookie API** — Audra web agent should implement a **temporary local Electron/Tauri sidecar** OR document that **first release targets desktop wrapper** OR use official OAuth.

**Agent instruction:** Implement backend TOTP token exchange first (testable via curl + manual `sp_dc`). Frontend: start with **“Paste sp_dc (advanced)”** dev panel behind flag, then ship official OAuth PKCE for production web.

### 6.6 Python sketch (token exchange)

```python
# backend/app/services/spotify_auth.py

async def fetch_latest_nuance(client: httpx.AsyncClient) -> dict:
    """Returns {"v": int, "s": str} with highest version."""
    ...

async def generate_totp(secret: str, server_time_sec: int) -> str:
    """SHA1, 6 digits, 30s interval — match hetu OTP util."""
    ...

async def exchange_token(client, sp_dc: str, nuance: dict) -> SpotifyToken:
    server_time = (await client.get(SERVER_TIME_URL)).json()["serverTime"]
    totp = await generate_totp(nuance["s"], server_time)
    url = (
        f"{TOKEN_URL}?reason=transport&productType=web-player"
        f"&totp={totp}&totpServer={totp}&totpVer={nuance['v']}"
    )
    resp = await client.get(
        url,
        headers={"Cookie": f"sp_dc={sp_dc};", "User-Agent": _random_ua()},
    )
    resp.raise_for_status()
    body = resp.json()
    return SpotifyToken(body["accessToken"], body["accessTokenExpirationTimestampMs"])
```

---

## 7. Spotify Metadata API Layer

### 7.1 Primary: Pathfinder persisted GraphQL

Same queries as spotube plugin (hashes extracted from Spotify web client; **will rot**):

| Feature | operationName | sha256Hash (snapshot — verify against plugin) |
|---------|---------------|-----------------------------------------------|
| Search | `searchDesktop` | `e16daf26e7470d4480cb8b00703acc48a1f57e6765dc0dd0ed7fc245b68b86a7` |
| Album | `getAlbum` | `0b8615e237558a1e3986aecf45cca16828be16c0aa20533ffbc4a5e6c770ea59` |
| Artist | `queryArtistOverview` | `3d8a7a2cfc1321a106aecff880c17148064b8800b5d140387ce262a5029a4066` |
| Artist albums | `queryArtistDiscographyAlbums` | `d56d86c36a8ba2bc274c8472e76049d9dee7c1dbced2b59e071b530b57c1fd1e` |
| Artist related | `queryArtistRelated` | `02fd5ea27accdccb0e65d8abcdbed44af057e378c1f46e63c9d6326b4d1e635d` |
| Home | `homeSections` | `62743352deb10b3e9f9d22350084075feb5f6ddd48601f7870c0c7531d36cfc0` |
| Track | `getTrack` | *(extract from plugin `track.ht`)* |

**Agent task:** Clone plugin repo; extract **current** hashes from `src/segments/*.ht` at implementation time — do not trust stale tables.

Request shape:

```python
POST https://api.spotify.com/v1/  # or xpui.app.spotify.com/pathfinder/v1/query
Authorization: Bearer {accessToken}
{
  "operationName": "...",
  "variables": { "uri": "spotify:album:..." },
  "extensions": { "persistedQuery": { "version": 1, "sha256Hash": "..." } }
}
```

### 7.2 Fallback: Spotify Web API REST

```http
GET /v1/search?q=...&type=track,album,artist&limit=20
GET /v1/albums/{id}
GET /v1/artists/{id}
GET /v1/artists/{id}/top-tracks?market=US
GET /v1/artists/{id}/albums
GET /v1/tracks/{id}
```

Use when GQL returns 4xx or hash mismatch. Home feed fallback: compose from `GET /v1/browse/new-releases` + `GET /v1/browse/featured-playlists` (public editorial; **not** user playlists).

### 7.3 Mapping to Audra schemas

`spotify_mapper.py` must output existing Pydantic models in `schemas.py`.

Track requirements for playback:

```python
Track(
    id=f"spotify:{spotify_id}",   # prefixed — see §8.3
    title=...,
    artist=...,
    artist_id=f"spotify:{...}",
    album=...,
    album_id=f"spotify:{...}",
    cover=..., cover_large=...,
    duration=seconds,
    isrc=...,        # REQUIRED for ytdlp ISRC-first search
    preview=None,    # Spotify previews optional; Audra uses YouTube
)
```

Extract ISRC from GQL `playability.identifier.isrc` (per plugin converter).

### 7.4 Caching

Reuse `backend/app/services/cache.py` (`metadata_cache`) with keys like:

```
spotify:gql:{operation}:{hash(variables)}
```

TTL: search 300s; album/artist 1800s; home 900s. Token cache in DB, not in-memory only.

---

## 8. Provider Abstraction Layer

### 8.1 Interface

```python
# backend/app/services/provider_base.py

class MetadataProvider(ABC):
    name: str  # "deezer" | "spotify"

    async def search(self, q: str, *, limit: int = 20) -> SearchResults: ...
    async def get_home(self) -> HomeResponse: ...
    async def get_album(self, album_id: str) -> Album: ...
    async def get_artist(self, artist_id: str) -> Artist: ...
    async def get_track(self, track_id: str) -> Track: ...
```

### 8.2 Registry

```python
# provider_registry.py
register("deezer", DeezerProvider)
register("spotify", SpotifyProvider)  # needs profile_id in ctor or context var
```

### 8.3 Canonical ID strategy (prefixed)

**Problem:** Deezer track `123` ≠ Spotify track `abc`.

**Solution:** Prefix IDs in API responses:

| Source | Example ID |
|--------|------------|
| Deezer | `deezer:3135556` |
| Spotify | `spotify:4uLU6hMCjMI75M1A2tKUQC` |

Rules:

- `get_album("spotify:xxx")` strips prefix, calls Spotify.
- Bare numeric IDs without prefix → treat as `deezer:` for **backward compatibility** with existing library rows.
- `strip_prefix(id) -> (source, raw_id)` utility in `backend/app/services/ids.py`.

### 8.4 Provider resolution

```python
async def resolve_provider(
    db: Session,
    profile_id: int | None,
    source_override: str | None = None,
) -> MetadataProvider:
    if source_override:
        return get_provider(source_override, profile_id=profile_id)
    if profile_id:
        pref = crud.get_profile_metadata_source(db, profile_id) or "deezer"
        return get_provider(pref, profile_id=profile_id)
    return get_provider("deezer")
```

**Catalog routes must accept `profile_id`** (query param, same pattern as `library.py`).

---

## 9. Playback Decoupling (Critical)

Today in `catalog.py`:

```python
meta = await deezer.get_track(track_id)  # hardcoded
```

**Must become:**

```python
source, raw_id = parse_track_id(track_id)
provider = get_provider(source, profile_id=profile_id)
meta = await provider.get_track(raw_id)
```

Stream cache key: use **full prefixed** `track_id` (`spotify:...` vs `deezer:...`) so caches do not collide.

YouTube resolution (`ytdlp.resolve`) already consumes `Track` with `title`, `artist`, `isrc` — **no change** to ranking logic.

Preview fallback: Deezer provides `preview` URL; Spotify usually does not — if YouTube fails and `preview` is None, return 502 (acceptable).

---

## 10. Database Schema Changes

### 10.1 `profile_metadata_sources`

```python
profile_id: int PK FK profiles.id
source: str  # "deezer" | "spotify", default "deezer"
updated_at: datetime
```

### 10.2 `profile_spotify_auth`

(See §6.3)

### 10.3 Migration

Follow existing pattern in `main.py` lifespan (like `playlists.accent_color`):

```python
def _migrate_spotify_tables():
    # CREATE TABLE IF NOT EXISTS ...
```

### 10.4 Profile schema extension

```python
class ProfileRead(BaseModel):
    ...
    metadata_source: str = "deezer"
    spotify_connected: bool = False
```

---

## 11. API Contract Changes

### 11.1 Modified catalog endpoints

All accept optional query params:

| Param | Purpose |
|-------|---------|
| `profile_id` | Resolve metadata preference from DB |
| `source` | Force `deezer` or `spotify` (debug / override) |

| Endpoint | Notes |
|----------|-------|
| `GET /api/search` | Provider-aware |
| `GET /api/home` | Spotify needs auth + GQL home |
| `GET /api/albums/{id}` | ID prefix or `source` required |
| `GET /api/artists/{id}` | same |
| `GET /api/tracks/{id}` | same |
| `GET /api/tracks/{id}/stream-info` | **provider-aware resolve** |
| `GET /api/stream/{id}` | **provider-aware resolve** |

### 11.2 New profile endpoints

| Method | Path | Body |
|--------|------|------|
| `GET` | `/api/profiles/{id}/metadata-source` | — |
| `PUT` | `/api/profiles/{id}/metadata-source` | `{ "source": "deezer" \| "spotify" }` |

Validation: reject `source=spotify` if `profile_spotify_auth` missing.

### 11.3 Error codes

| Code | Meaning |
|------|---------|
| `401` | Spotify token invalid — prompt re-login |
| `403` | Spotify selected but not connected |
| `502` | Provider upstream failure |
| `503` | GQL hash rot — surface “metadata temporarily unavailable” |

---

## 12. Frontend: Profile Toggle UI

### 12.1 Component: `MetadataSourceSelector`

Location: `frontend/src/components/settings/MetadataSourceSelector.tsx`  
Embedded in: `ProfileView.tsx` (settings section above logout).

UX:

```
┌─────────────────────────────────────────┐
│ Metadata source                          │
│ Where album art, search, and browse come │
│ from. Playback always uses YouTube.       │
│                                          │
│ (●) Deezer     No account needed         │
│ ( ) Spotify    Richer catalog            │
│                                          │
│ [ Connect Spotify ]  (if Spotify picked) │
└─────────────────────────────────────────┘
```

States:

- Spotify selected + not connected → block toggle completion, show connect CTA.
- Spotify connected → show green check + Disconnect.
- Switching Deezer → Spotify: confirm “Browse data will come from Spotify; your saved library stays as-is.”

### 12.2 API client changes

`frontend/src/api/catalog.ts` — thread `profileId` into all catalog calls:

```typescript
export async function fetchHome(profileId: number): Promise<HomeResponse> {
  const { data } = await api.get('/home', { params: { profile_id: profileId } })
  return data
}
```

`frontend/src/api/profiles.ts` — add metadata source + Spotify auth helpers.

`Profile` type — add `metadata_source`, `spotify_connected`.

### 12.3 Context

Option A: Extend `MusicLayout` / profile prop drilling (matches current style).  
Option B: `MetadataSourceContext` (cleaner for search/home/player).

**Recommendation:** `MetadataSourceContext` reading from `profile` + `GET metadata-source` on mount.

### 12.4 Navigation edge cases

Cards linking to album/artist must carry prefixed IDs from search results. No code path should strip prefix before API calls.

---

## 13. Nuclear / Spotube Pattern Alignment

| Concept | Spotube | Nuclear | Audra v1 |
|---------|---------|---------|----------|
| Metadata plugin | Hetu segments | npm plugin SDK | Native Python providers |
| User picks source | Plugin settings | Sources view | Profile toggle |
| Streaming separate | YouTube audio plugin | StreamingProvider | `ytdlp.py` (unchanged) |
| Capabilities | `abilities: [metadata]` | `artistBio`, `unified` search | Implement full search + detail + home |
| Pairing | Optional metadata↔audio lock | Paired providers | **No lock** — always YouTube audio |

Audra already documents patterns in `music-app-apis-reference.md` — keep in sync after implementation.

---

## 14. Implementation Phases

### Phase 0 — Spike (1–2 days)

- [ ] Manual test: `sp_dc` + TOTP → token via Python script
- [ ] Manual test: one GQL search + one REST search with token
- [ ] Extract live query hashes from plugin repo

### Phase 1 — Provider abstraction (2 days)

- [ ] `provider_base.py`, `provider_registry.py`, `ids.py`
- [ ] Refactor `deezer.py` → `DeezerProvider`
- [ ] `catalog.py` uses resolver; add `profile_id` param (Deezer only)

### Phase 2 — Schema + profile API (1 day)

- [ ] Models + migrations + CRUD
- [ ] `GET/PUT metadata-source`
- [ ] Extend `ProfileRead`

### Phase 3 — Spotify auth backend (2–3 days)

- [ ] `spotify_auth.py`, `crypto.py`, `routers/spotify_auth.py`
- [ ] Nuance self-host + fallbacks
- [ ] Token refresh + 401 retry middleware

### Phase 4 — Spotify provider core (3–4 days)

- [ ] `spotify_gql.py`, `spotify_mapper.py`, `spotify.py`
- [ ] search, track, album, artist
- [ ] REST fallback switch

### Phase 5 — Spotify home + playback wiring (2 days)

- [ ] `get_home()` via `homeSections`
- [ ] Fix `_resolve_playable` provider awareness
- [ ] Prefixed IDs end-to-end

### Phase 6 — Frontend toggle (2–3 days)

- [ ] `MetadataSourceSelector`
- [ ] Spotify connect flow (dev sp_dc → later OAuth)
- [ ] Update all `catalog.ts` callers with `profileId`

### Phase 7 — Hardening (2 days)

- [ ] Error states, loading skeletons
- [ ] Integration tests (both providers, stream with Spotify ISRC)
- [ ] Update `ARCHITECTURE.md`

**Total estimate:** ~15–18 dev days for one agent with repo context.

---

## 15. Acceptance Criteria

1. **Regression:** Default profile with no changes behaves exactly like today (Deezer metadata).
2. **Toggle:** Profile page switch persists across reloads (`profile_metadata_sources` row).
3. **Spotify browse:** With valid auth, search + album + artist + home return Spotify data and images.
4. **Playback:** Playing a Spotify-sourced track resolves YouTube audio; seek works via existing proxy.
5. **IDs:** No collision between `deezer:` and `spotify:` cache keys or library operations.
6. **Security:** `sp_dc` never returned to client after initial POST; encrypted at rest.
7. **Out of scope verified:** No UI or API for importing Spotify playlists in this phase.

---

## 16. Risks & Mitigations

| Risk | Mitigation |
|------|------------|
| GQL hash rotation | Hash table file in repo; CI smoke test; REST fallback |
| Nuance gist 404 | Self-hosted `spotify_nuances.json` + monitor script |
| Web `sp_dc` capture | Dev paste + official OAuth PKCE path for web prod |
| Spotify Developer Mode / rate limits | Same as official client; backoff; cache aggressively |
| Mixed library IDs | Snapshots are self-contained; new browsing uses active source only |
| Token expiry mid-session | Auto-refresh in `get_valid_token()`; retry once on 401 |
| Legal / ToS | User brings own account; no Spotify branding in UI; document personal use |

---

## 17. Appendices

### A. Environment variables

```bash
# Required for encryption
AUDRA_ENCRYPTION_KEY=base64_32_byte_key

# TOTP nuance sources (comma-separated URLs, first success wins)
SPOTIFY_TOTP_NUANCE_URLS=https://api.github.com/gists/22ed9c6ba463899e933427f7de1f0eef,...

# Optional official OAuth fallback (web)
SPOTIFY_CLIENT_ID=
SPOTIFY_REDIRECT_URI=http://127.0.0.1:5176/spotify/oauth/callback

# Optional emergency scraper
SPOTIFY_FALLBACK_SCRAPER=0
```

### B. New dependencies

```
cryptography>=42.0.0    # AES-GCM for sp_dc
```

(TOTP: implement with stdlib `hmac` + `hashlib` — no pyotp required.)

### C. Files to create

| File | Purpose |
|------|---------|
| `backend/app/services/provider_base.py` | ABC |
| `backend/app/services/provider_registry.py` | Registry |
| `backend/app/services/ids.py` | Prefix parse/format |
| `backend/app/services/spotify_auth.py` | TOTP + token |
| `backend/app/services/spotify_gql.py` | GQL client |
| `backend/app/services/spotify_mapper.py` | Response → schemas |
| `backend/app/services/spotify.py` | `SpotifyProvider` |
| `backend/app/services/crypto.py` | Encrypt/decrypt |
| `backend/app/routers/spotify_auth.py` | Auth routes |
| `frontend/src/components/settings/MetadataSourceSelector.tsx` | Toggle UI |
| `frontend/src/api/spotifyAuth.ts` | Auth client |
| `backend/data/spotify_nuances.json` | Self-hosted secrets |

### D. Files to modify

| File | Change |
|------|--------|
| `backend/app/services/deezer.py` | `DeezerProvider` class |
| `backend/app/routers/catalog.py` | Provider resolver + playback fix |
| `backend/app/routers/profiles.py` | metadata-source endpoints |
| `backend/app/models.py` | New tables |
| `backend/app/crud.py` | CRUD |
| `backend/app/schemas.py` | Profile fields |
| `backend/app/main.py` | Router + migrations |
| `frontend/src/components/views/ProfileView.tsx` | Embed selector |
| `frontend/src/api/catalog.ts` | `profile_id` param |
| `frontend/src/api/profiles.ts` | Extended Profile type |
| `frontend/src/types/index.ts` | Optional `source` on entities |
| `ARCHITECTURE.md` | Post-implementation sync |

### E. Deferred: Playlist transfer (future phase)

When implemented later, reference:

- spotube `playlist.ht` + `user.ht` (GQL `fetchPlaylist`, `fetchLibraryTracks`)
- spotDL playlist URL import
- Nuclear playlist import (legacy, broken — do not port)

Requirements for phase 2:

- OAuth scopes: `playlist-read-private`, `playlist-read-collaborative`
- New API: `POST /api/spotify/import/playlist` → creates Audra playlist from snapshot
- **Not** live sync — one-time import only

### F. Agent start command

```bash
# Verify baseline
cd backend && source .venv/bin/activate && uvicorn app.main:app --port 8234 --reload
cd frontend && npm run dev

# Begin Phase 0 spike
python scripts/spotify_auth_spike.py  # create during Phase 0
```

---

> **Handoff note:** Start with Phase 0 spike to validate token exchange before refactoring catalog. The highest-risk item is **web-based sp_dc capture** — backend metadata can be built and tested with a manual cookie while frontend auth UX is finalized.
