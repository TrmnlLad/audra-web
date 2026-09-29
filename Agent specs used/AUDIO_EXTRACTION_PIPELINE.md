# Audra — Audio Extraction Pipeline (Technical Research Document)

> **Audience:** future SOTA agent models, reverse-engineering researchers, and senior
> engineers inheriting this codebase.
>
> **Status snapshot:** As of June 2026, Audra implements a **working end-to-end
> Spotify-sourced full-track playback pipeline** in the browser — metadata from
> Spotify Pathfinder GQL, audio from librespot session resolution + CDN AES-CTR
> decrypt + macOS `afconvert` transcode to standard M4A. This document explains
> *how* that was built, *what failed along the way*, and *what invariants must
> hold for it to keep working*.
>
> **Companion docs:** `ARCHITECTURE.md` (app topology), `SPOTIFY.md` (metadata/auth
> incidents). This file is specifically about **audio extraction and delivery**.

---

## 1. Executive summary

Audra is not a thin Spotify wrapper around YouTube. For profiles with
`metadata_source: "spotify"`, the **primary audio path is native Spotify CDN
audio**, obtained through the same cryptographic and protocol stack used by
third-party Spotify clients (librespot), then **re-shaped for HTML5 `<audio>`**
consumption.

At a high level:

```
User tap
  → GET /api/tracks/spotify:ID/stream-info?profile_id=N   (warm + prepare)
  → GET /api/stream/spotify:ID?profile_id=N               (byte-range M4A)
  → Browser <audio> plays audio/mp4 from same origin
```

**Why this is unusual:** Most “Spotify-like” hobby projects stop at metadata
scraping and delegate audio to YouTube (`yt-dlp`) or 30-second Deezer previews.
Audra’s Spotify profile path performs:

1. **Web-player authentication** (`sp_dc` → Bearer token, no official API key)
2. **Mercury + storage-resolve** via librespot (protobuf, audio keys, CDN URLs)
3. **AES-CTR chunk decryption** aligned to Spotify’s 128 KiB CDN blocks
4. **Container transcode** because decrypted Spotify OGG is not a standard OGG
   file decodable by browsers or ffmpeg
5. **Range-aware local file serve** so seeking works on iOS Safari and desktop

The result is **`source: "spotify"`** in `stream-info` responses, with
`container: "m4a"` and `codec: "mp4a"` — verified in production logs for
multi-profile concurrent use (e.g. Sloth `profile_id=3`, e68 `profile_id=4`).

**Fallback stack** (still present): YouTube via `yt-dlp` + Deezer 30s preview.
Used for Deezer-metadata profiles and when Spotify resolution fails.

---

## 2. System topology

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ Browser (React + HTML5 <audio>)                                             │
│  catalog.ts: waitForStream() → stream-info (90s timeout for spotify:)       │
│  PlayerContext.tsx: stopAudio on switch, generation guards, warm-before-play │
└───────────────────────────────┬─────────────────────────────────────────────┘
                                │ same-origin /api/*
                                ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ FastAPI catalog router (backend/app/routers/catalog.py)                     │
│  _resolve_playable()  — source selection                                    │
│  stream_info()        — triggers M4A preparation                            │
│  stream()             — FileResponse (Spotify) or proxy (YouTube/preview)     │
└───────┬──────────────────────────────┬───────────────────────────┬────────────┘
        │                              │                           │
        ▼                              ▼                           ▼
┌───────────────┐            ┌─────────────────────┐      ┌──────────────────┐
│ Spotify path  │            │ YouTube path        │      │ Deezer preview   │
│ librespot     │            │ yt-dlp subprocess   │      │ meta.preview URL │
│ spotify_browser│           │ signed googlevideo  │      │ 30s MP3          │
└───────────────┘            └─────────────────────┘      └──────────────────┘
```

### Metadata vs audio decoupling

| Concern | Spotify profile | Deezer profile |
|--------|-----------------|----------------|
| Search / home / album art | Pathfinder GQL (`spotify_gql.py`) | Deezer public API |
| Library (liked, playlists) | GQL import → SQLite | Local CRUD only |
| **Audio** | librespot → CDN decrypt → M4A | yt-dlp → YouTube CDN proxy |

Metadata and audio are **intentionally separate pipelines**. A track can be
discovered via Spotify GQL while audio still falls through to YouTube if
librespot resolution fails — but for stable Spotify profiles the happy path
never touches YouTube.

---

## 3. The Spotify audio pipeline (reverse-engineering deep dive)

This section is the core “assignment write-up”: what was reverse-engineered,
from what artifacts, and how it was stitched into a server.

### 3.1 Threat model & constraints

We needed **full-track playback in mobile Safari and desktop Chrome** without:

- A Spotify Developer app / Web Playback SDK (official SDK ≠ full arbitrary UI)
- Widevine CDM in the browser (Spotify’s primary AAC streams are DRM-wrapped)
- Shipping a native app (web-only target)

Therefore the approach mirrors **desktop Spotify connect clients**: establish a
**librespot session** authenticated as the user, request **audio keys** for a
track file, download **encrypted blobs from Akamai CDN**, decrypt server-side,
serve cleartext-ish audio to the browser in a **supported container**.

### 3.2 Authentication chain (prerequisite for audio keys)

Audio key exchange requires a valid Spotify **access point (AP) session**, not
merely a web Bearer token.

**Step A — Web player token (HTTP reverse engineering)**

| Endpoint | Purpose |
|----------|---------|
| `GET open.spotify.com/api/server-time` | Clock sync for TOTP |
| `GET open.spotify.com/api/token?reason=…&totp=…&totpVer=…` | Exchange `sp_dc` cookie for `accessToken` |

Implementation: `spotify_auth.py`, `spotify_totp.py`

The TOTP secret versions rotate; the code tries **newest secret versions first**
(learned from community Spotify web-player research and `hetu`/discord-player
ecosystem).

**Step B — librespot credential bootstrap**

A web API Bearer token alone is not a librespot `LoginCredentials` blob. Bootstrap flow
(`spotify_stream.py::_bootstrap_stored_cred`):

1. Connect to a Spotify AP from `ApResolver.request("accesspoint")`
2. Authenticate with `AUTHENTICATION_SPOTIFY_TOKEN` + Bearer bytes
3. Read `ap_welcome().reusable_auth_credentials` from the protobuf welcome packet
4. Store reusable credentials per `profile_id`
5. Open **fresh sessions** using stored creds on subsequent resolves

**Critical lesson:** Calling `session.reconnect()` on an existing librespot session
**races the packet-receiver thread** and caused hangs / corrupted state. The stable
pattern is: **close session → sleep 500ms → open new session** — never reconnect in-place.

### 3.3 Track resolution (Mercury + storage-resolve)

Once a session exists, per-track resolution (`_resolve_one`):

```
TrackId.from_base62(spotify_id)
  → Mercury GET spotify:track:…:…  (Metadata.Track protobuf)
  → pick AudioFile from meta.file / meta.alternative
  → session.audio_key().get_audio_key(gid, file_id)  → 16-byte AES key
  → GET /storage-resolve/files/audio/interactive/{file_id_hex}
  → StorageResolveResponse.cdnurl[0]
```

Outputs a `SpotifyStream` dataclass:

```python
@dataclass
class SpotifyStream:
    cdn_url: str
    audio_key: bytes
    file_id_hex: str
    gid_hex: str
    format: int          # Spotify AudioFile format enum
    container: str       # logical container hint
    duration: int
```

**Format enum (simplified):**

| Format codes | Container | Notes |
|--------------|-----------|-------|
| 0, 1, 2 | OGG Vorbis (encrypted) | 96 / 160 / 320 kbps tiers |
| 8, 9 | AAC (encrypted) | Decrypts to **SpAC**, not ADTS/AAC |
| 3–7 | MP3 variants | Rare in practice for interactive streams |

### 3.4 Format selection — the first browser trap

Initial `_FORMAT_PREFERENCE` favored AAC `[9, 8, 2, 1, 0]` under the assumption
that “AAC = Safari-friendly”. **Wrong for this pipeline.**

Empirical finding after decrypt:

| Format | First bytes after decrypt | Browser `<audio>` |
|--------|-------------------------|-------------------|
| AAC (8/9) | `SpAC` magic | **Fails everywhere** |
| OGG (2/1/0) | `OggS` magic | **Fails** (non-standard OGG variant) |

The `_pick_audio_file(..., browser=True)` path now **hard-prefers OGG `[2, 1, 0]`**
and returns `None` for AAC when preparing browser playback — forcing the transcode
path rather than serving undecodable SpAC.

### 3.5 CDN download + AES-CTR decrypt

Spotify serves audio in **128 KiB-aligned ciphertext blocks**. Implementation in
`spotify_browser.py`:

1. `Range: bytes=0-0` probe → parse `Content-Range: bytes 0-0/TOTAL`
2. For each chunk index `i`:
   - Fetch `bytes=[i*131072 .. min((i+1)*131072-1, TOTAL-1)]`
   - `AesAudioDecrypt(audio_key).decrypt_chunk(i, ciphertext)` (librespot)
3. Write concatenated decrypt output to a temp `.ogg` file

User-Agent spoofing: generic Chrome UA on CDN requests (some edges behave differently
without browser UA).

### 3.6 Container transcode — the second browser trap

**Problem:** Decrypted OGG begins with `OggS` but:

- `ffmpeg -i track.ogg` → **fails** (invalid OGG stream structure)
- `oggdec` → **fails**
- macOS `afplay track.ogg` → **plays correctly**

Conclusion: Spotify’s OGG is a **vendor variant** understood by Apple’s audio stack
but not by generic open-source demuxers.

**Solution:** macOS `afconvert`:

```bash
afconvert -f m4af -d aac -b 160000 input.ogg output.m4a
```

Produces standard **ISO BMFF** with `ftyp` box — verified by:

```bash
curl -s -H "Range: bytes=0-7" \
  "http://127.0.0.1:8234/api/stream/spotify:TRACK?profile_id=3" | xxd
# → 0000001c 66747970 ...  ("....ftyp")
```

Cached at: `/tmp/audra-spotify-m4a/{cache_key}.m4a`

**Deployment constraint:** `spotify_browser.py` is **macOS-only** today. Linux
production would need an alternate transcoder (likely a Spotify-aware decoder or
licensed different approach) — do not assume ffmpeg works without new RE.

### 3.7 HTTP API contract

**`GET /api/tracks/{id}/stream-info?profile_id=N`**

For Spotify success:

```json
{
  "track_id": "spotify:…",
  "source": "spotify",
  "container": "m4a",
  "codec": "mp4a",
  "bitrate": 160,
  "duration": 226,
  "stream_path": "/api/stream/spotify:…"
}
```

Side effect: calls `ensure_browser_m4a()` — **first play is slow** (10–20s:
resolve + full download + transcode). Cached replays are sub-second.

**`GET /api/stream/{id}?profile_id=N`**

Spotify path returns `FileResponse` with `audio/mp4`, **not** a live decrypt stream.
Range requests are handled by Starlette/uvicorn file serving.

YouTube/preview path returns `StreamingResponse` proxying remote URL with
`Accept-Ranges` pass-through.

### 3.8 Abandoned / partial approaches (do not resurrect blindly)

| Approach | File | Why abandoned |
|----------|------|---------------|
| `spclient.wg.spotify.com/metadata/4/track` + `alt_file` DRM-free URL | `spotify_audio.py` | Inconsistent; most catalog is Widevine `file` only |
| Serve raw decrypted OGG to browser | early catalog experiments | HTML5 cannot decode |
| Serve decrypted AAC (SpAC) | format preference bug | `SpAC` is not MP4/AAC |
| ffmpeg transcode OGG→AAC | `spotify_browser` comments | ffmpeg cannot demux Spotify OGG |
| `session.reconnect()` on failure | early librespot integration | Thread race, Bad MAC cascades |
| Live per-chunk decrypt streaming to browser | considered | Complexity + Safari buffering; M4A cache simpler |

---

## 4. Concurrency & session safety

### 4.1 The Bad MAC incident

**Symptom:** Intermittent `RuntimeError: Bad MAC` from librespot decrypt; empty
resolution; hung requests.

**Root cause:** librespot `Session` objects are **not thread-safe**. Concurrent
Mercury metadata + `get_audio_key` + storage-resolve on the **same session**
corrupts the audio cipher state.

**Fix (spotify_stream.py):**

- Per-profile `threading.RLock()` — all librespot I/O for profile N serializes
- `ThreadPoolExecutor(max_workers=1)` — global resolve queue (one librespot op at a time **process-wide**)
- Per-profile `Session` dict — Sloth and e68 do not share sessions
- On failure: `invalidate_profile_session()` → close + drop stored creds

**Implication:** Two users hitting **brand-new** tracks simultaneously may queue
behind each other for resolve/prep. **Playback of cached M4A is parallel.**

### 4.2 Inflight deduplication

| Layer | Mechanism |
|-------|-----------|
| Resolve cache | `_spotify_resolve_cache` TTL in `catalog.py` |
| Inflight resolve | `_spotify_resolve_inflight` asyncio.Future per cache_key |
| M4A build | `_inflight` dict in `spotify_browser.py` |
| Frontend warm | `inflightWarm` Map in `catalog.ts` |

### 4.3 SQLite + async pitfalls (audio-adjacent)

Holding DB connections during 30s yt-dlp or librespot resolve **wedged the server**
(see `SPOTIFY.md` Incident 1). Catalog code now **closes DB sessions before network I/O**.

---

## 5. YouTube extraction pipeline (fallback / Deezer profiles)

When `_resolve_playable` does not get a Spotify stream, it falls through to
`ytdlp.resolve(meta)` (`backend/app/services/ytdlp.py`).

### 5.1 Algorithm

1. **Query fan-out:** ISRC (if present), `artist title official audio`, Topic
   channel patterns, plain title searches
2. **Flat search:** `yt-dlp --flat-playlist` → up to ~24 deduped candidates
3. **Ranking:** token overlap, artist in uploader, `- Topic` channels, duration
   proximity, penalize interview/podcast/reaction phrases
4. **Resolve:** `bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio` — single
   stream, **no ffmpeg merge**
5. **Validate:** reject if resolved duration off by >45–60s from catalog
6. **Cache:** in-memory + SQLite `stream_cache` until URL expiry

### 5.2 Concurrency

`asyncio.Semaphore(6)` bounds simultaneous yt-dlp subprocesses — tuned for
5–6 local profiles cold-resolving at once.

### 5.3 Proxy semantics

`catalog.py` opens upstream with httpx streaming, forwards `Range`, sets
`Content-Type` from container, retries once on YouTube 403/410 with `force=True`.

---

## 6. Deezer preview fallback

If YouTube resolve times out or fails and `meta.preview` exists (Deezer metadata
path), `_preview_playable` returns a **30-second MP3** URL.

This guarantees *some* audio for UI demos but is not full-track.

---

## 7. Frontend playback orchestration

Key file: `frontend/src/contexts/PlayerContext.tsx`

Problems solved:

| UX bug | Fix |
|--------|-----|
| Tap song → infinite spinner | `waitForStream()` before `play()`; 90s Spotify timeout |
| Switch track → old audio keeps playing | `stopAudio()` on every switch |
| Stale handlers update wrong track | `playGenerationRef` / `activeAudioGenerationRef` guards |
| stream-info called N times | Shared `inflightWarm` promise in `catalog.ts` |

Audio element loads:

```ts
streamUrl(trackId, profileId)
// → /api/stream/spotify:ID?profile_id=N
```

Same-origin proxy avoids exposing expiring CDN/YouTube URLs to the browser.

---

## 8. Chronological battle log (struggles → wins)

This is the narrative a future agent needs to avoid re-learning painful lessons.

### Phase 0 — YouTube-only baseline

- Metadata: Deezer API
- Audio: yt-dlp + proxy
- Worked but wrong catalog for Spotify-native users

### Phase 1 — Spotify metadata integration

- Pathfinder GQL persisted queries (`spotify_gql.py`)
- `sp_dc` + TOTP token exchange
- Library sync into SQLite
- **Audio still YouTube** (`SPOTIFY.md` originally stated this)

### Phase 2 — “Play from Spotify” attempts

1. **spclient metadata `alt_file`** — rare, incomplete coverage
2. **librespot resolve + raw CDN proxy** — decrypt works, browser silent
3. **AAC format preference** — decrypt produced SpAC; `<audio>` broken
4. **OGG direct serve** — `OggS` header but non-standard pages; Safari/Chrome fail

### Phase 3 — Session stability crisis

- Concurrent taps → Bad MAC
- `reconnect()` → deadlocks
- **Fix:** per-profile locks, no reconnect, bootstrap creds, invalidate on error

### Phase 4 — Browser-compatible container

- ffmpeg/oggdec failure analysis
- afplay success → afconvert path
- **First confirmed full Spotify track in mobile Safari**

### Phase 5 — Production hardening

- `stream-info` prepares M4A; `/stream` serves file
- Removed iOS→YouTube skip for `spotify:` tracks
- Frontend warm-before-play + generation guards
- Multi-profile verification (Sloth + e68 concurrent `source: spotify` logs)
- Home Artists tab fix (metadata issue, not audio — but same GQL mapper family)

### Outstanding limitations

| Limitation | Impact |
|------------|--------|
| macOS `afconvert` | Linux deploy needs new transcoder strategy |
| First-play latency 10–20s | Full download + transcode before play |
| Global 1-worker librespot pool | Cold resolves serialize across profiles |
| `sp_dc` expiry | User must reconnect; no workaround |
| Legal/ToS | Personal-scale RE project; not production-licensed |

---

## 9. Verification playbook (for future agents)

### 9.1 Confirm Spotify source (not YouTube fallback)

```bash
curl -s "http://127.0.0.1:8234/api/tracks/spotify:TRACK_ID/stream-info?profile_id=3" \
  | python3 -m json.tool
# Expect: "source": "spotify", "container": "m4a"
```

### 9.2 Confirm M4A magic bytes

```bash
curl -s -H "Range: bytes=0-7" \
  "http://127.0.0.1:8234/api/stream/spotify:TRACK_ID?profile_id=3" | xxd
# Expect ftyp box (e.g. 0000001c 66747970 ...)
```

### 9.3 Confirm logs show no YouTube for Spotify profile

```
GET /api/tracks/spotify%3A…/stream-info?profile_id=3 → 200
GET /api/stream/spotify%3A…?profile_id=3 → 206 Partial Content
# Should NOT see /api/stream/youtube or yt-dlp-only paths for same taps
```

### 9.4 Concurrent profiles

```python
# Two profiles, parallel stream-info — both should return source=spotify
```

### 9.5 librespot session health

If 502s spike:

1. Check `sp_dc` / `POST /api/spotify/auth/refresh?profile_id=N`
2. Restart uvicorn on **8234 only** (never broad `pkill -f uvicorn`)
3. `invalidate_profile_session` happens automatically on timeouts

---

## 10. File map (audio-critical)

```
backend/app/routers/catalog.py          # _resolve_playable, stream_info, stream
backend/app/services/spotify_stream.py    # librespot sessions, resolve, decrypt_chunk
backend/app/services/spotify_browser.py   # CDN fetch, decrypt-to-disk, afconvert, M4A cache
backend/app/services/spotify_auth.py      # sp_dc → access token
backend/app/services/spotify_gql.py       # metadata only (Pathfinder)
backend/app/services/ytdlp.py             # YouTube fallback
backend/app/services/spotify_audio.py     # LEGACY spclient path — do not use as primary
frontend/src/api/catalog.ts               # waitForStream, inflight warm, timeouts
frontend/src/contexts/PlayerContext.tsx   # audio element lifecycle
```

---

## 11. Design invariants (do not break)

1. **Spotify `spotify:` tracks try librespot first** when `profile_id` is set and
   Spotify is connected (`catalog.py::_resolve_playable`).
2. **Never serve SpAC or raw Spotify OGG to `<audio>`** — always M4A cache path.
3. **Never call `session.reconnect()`** on librespot sessions — close and reopen.
4. **Serialize librespot I/O per profile** — one session, one lock.
5. **`stream-info` must complete M4A prep** before client sets `audio.src` (or
   `/stream` will 502 on first byte).
6. **Do not hold SQLite sessions open** across network/subprocess work.
7. **Range support** must be preserved for seeking (FileResponse for Spotify,
   proxy headers for YouTube).

---

## 12. Research methodology retrospective

How the reverse-engineering assignment was executed:

1. **Observe the official client** — Spotify web player network tab: Pathfinder
   GQL, token+TOTP, not public Web API.
2. **Reuse battle-tested primitives** — `librespot-python` for AP auth, Mercury,
   audio keys (standing on shoulders of the librespot/spotifyd community).
3. **Hypothesis-driven format testing** — decrypt samples, inspect magic bytes
   (`SpAC` vs `OggS` vs `ftyp`), test `<audio>`, `afplay`, `ffmpeg`, `oggdec`.
4. **Close the last mile for web** — when RE showed Spotify OGG is non-standard,
   pivot to Apple `afconvert` as a black-box transcoder rather than writing a
   custom OGG demuxer.
5. **Instrument everything** — HTTP logs, `source` field in JSON, xxd on bytes,
   per-profile isolation tests.
6. **Iterate on concurrency last** — functional extraction first, then fix Bad MAC
   and session races once load increased.

**Why “only of its kind” (careful claim):** We are not aware of another open
browser-based stack that combines **user `sp_dc` web sessions**, **librespot audio
keys**, **server-side decrypt**, and **HTML5 M4A delivery** without the official
Web Playback SDK. Commercial mirrors exist in gray areas; documented open repos
typically stop at YouTube. Treat this as **novel in composition**, not novel in
individual primitives.

---

## 13. Suggested next research directions

For a future agent improving this pipeline:

1. **Linux transcode** — evaluate `afconvert` alternatives without breaking
   Spotify OGG (possibly pipe through CoreAudio in a macOS worker, or fund a
   custom demuxer).
2. **Progressive / pseudo-streaming** — start playback before full file transcode
   completes (hard with afconvert; may need chunked M4A or Web Audio).
3. **Background prefetch** — queue `ensure_browser_m4a` for next track in player
   queue during current playback.
4. **Increase librespot pool workers** — only safe with **separate Session per
   worker**, not shared sessions.
5. **Formalize `spotify_audio.py` removal** or merge docs to avoid dual-path confusion.

---

*Document version: 2026-06-25 — reflects stable Spotify M4A pipeline as verified
in multi-profile production use.*
