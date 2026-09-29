# Music App Metadata & Playback API Reference

> Reverse-engineered from **Spotube** (Flutter/Dart) and **Nuclear** (Tauri/React/TypeScript) — two open-source music streaming clients that use YouTube as a streaming source and pluggable metadata providers.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Metadata Provider System](#2-metadata-provider-system)
3. [Streaming / Audio Source System](#3-streaming--audio-source-system)
4. [YouTube Stream Resolution (The Core)](#4-youtube-stream-resolution-the-core)
5. [Track Matching: Spotify-to-YouTube Mapping](#5-track-matching-spotify-to-youtube-mapping)
6. [Audio Playback Pipeline](#6-audio-playback-pipeline)
7. [Plugin Systems](#7-plugin-systems)
8. [Data Models](#8-data-models)
9. [Implementation Guide](#9-implementation-guide)
10. [Key Libraries & Dependencies](#10-key-libraries--dependencies)

---

## 1. Architecture Overview

### Spotube (Dart/Flutter)

| Aspect | Detail |
|--------|--------|
| **Language** | Dart (95%), Flutter 3.29+ |
| **State** | Riverpod (flutter_riverpod, hooks_riverpod) |
| **Routing** | auto_route |
| **DB** | drift (SQLite ORM) for caching |
| **HTTP** | Dio (globalDio singleton) |
| **Audio** | media_kit (MPV-based) |
| **Plugin Engine** | Hetu Script (bytecode VM) |
| **Platforms** | Android, iOS, Windows, macOS, Linux, Web |

```
lib/
  services/
    metadata/             -- Hetu plugin bridge & endpoints
    youtube_engine/       -- YouTube resolvers (3 engines)
    sourced_track/        -- Track matching & ranking
    audio_player/         -- Audio abstraction layer
    audio_services/       -- OS integration (background, SMTC)
    dio/                  -- Global HTTP client
  provider/
    metadata_plugin/      -- Plugin lifecycle management
    youtube_engine/       -- Engine selection provider
    audio_player/         -- Player state providers
```

### Nuclear (TypeScript/Rust/Tauri)

| Aspect | Detail |
|--------|--------|
| **Language** | TypeScript (88%), Rust (9%) |
| **Desktop Shell** | Tauri v2 (Rust backend + React WebView) |
| **State** | Zustand stores + React Query |
| **Routing** | TanStack Router |
| **Build** | pnpm monorepo + Turborepo |
| **Audio** | HTML5 `<audio>` + Web Audio API + HLS.js + MSE |
| **Plugin Engine** | JavaScript (esbuild-compiled, sandboxed) |
| **Platforms** | Windows, macOS, Linux |

```
packages/
  player/                 -- Main Tauri desktop app (React UI + Rust backend)
    src-tauri/
      src/
        ytdlp.rs          -- Rust yt-dlp search/stream extraction
        stream_server.rs  -- Local audio stream proxy (Axum)
    src/
      services/
        metadataHost.ts   -- Metadata provider delegation
        streamingHost.ts  -- Stream resolution & retry logic
        providersHost.ts  -- Provider registration/activation
        ytdlpHost.ts      -- TypeScript bridge for yt-dlp
  hifi/                   -- Audio playback engine
  model/                  -- Domain types
  plugin-sdk/             -- Plugin SDK
```

---

## 2. Metadata Provider System

Both apps use a **pluggable metadata provider** architecture. Metadata comes from external sources like MusicBrainz, Last.fm, Deezer, Discogs — NOT from the app itself.

### 2.1 Common Pattern

```
User searches → MetadataHost delegates to active MetadataProvider plugin
              → Plugin calls external API (MusicBrainz, Last.fm, etc.)
              → Returns normalized results
```

### 2.2 Spotube's Approach (Hetu Script Plugins)

Metadata is fetched through **Hetu Script bytecode plugins** that run in a sandboxed VM. The app ships with a default "MusicBrainz & ListenBrainz" plugin.

**Plugin entry point** (`spotube-plugin-musicbrainz-listenbrainz/src/plugin.ht`):
```javascript
class BrainzMetadataProviderPlugin {
  var lbApi: HttpClient  // https://api.listenbrainz.org/1
  var mbApi: HttpClient  // https://musicbrainz.org/ws/2

  construct (){
    mbApi = HttpClient(HttpBaseOptions(baseUrl: "https://musicbrainz.org/ws/2"))
    lbApi = HttpClient(HttpBaseOptions(baseUrl: "https://api.listenbrainz.org/1"))
    // ...initialize 8 endpoint classes
  }
}
```

**Plugin wire-up in app** (`lib/services/metadata/metadata.dart`):
- `MetadataPlugin.create()` loads `.smplug` bytecode into Hetu runtime
- Creates bridge instances for: `MetadataPluginSearchEndpoint`, `MetadataPluginAlbumEndpoint`, `MetadataPluginArtistEndpoint`, `MetadataPluginBrowseEndpoint`, `MetadataPluginPlaylistEndpoint`, `MetadataPluginTrackEndpoint`, `MetadataPluginUserEndpoint`, `MetadataPluginCore`

**API endpoints used by default plugin:**
| API | Base URL | Purpose |
|-----|----------|---------|
| MusicBrainz | `https://musicbrainz.org/ws/2` | Artist/album/track metadata |
| ListenBrainz | `https://api.listenbrainz.org/1` | User data, scrobbling, radio, playlists |
| CoverArtArchive | (from MusicBrainz) | Album art |
| Wikidata/Wikimedia | (from MusicBrainz) | Artist images |

**Key: No Spotify API keys needed.** Metadata is entirely from MusicBrainz/ListenBrainz.

### 2.3 Nuclear's Approach (JavaScript Plugins)

Nuclear uses a plugin SDK where metadata providers are **external npm packages** installed from a built-in plugin store.

**MetadataProvider type** (`packages/plugin-sdk/src/types/search.ts`):
```typescript
interface MetadataProvider extends ProviderDescriptor<'metadata'> {
  searchCapabilities: SearchCapability[];
  artistMetadataCapabilities: ArtistCapability[];
  albumMetadataCapabilities: AlbumCapability[];
  streamingProviderId?: string;  // auto-pair with streaming provider

  search(params: SearchParams): Promise<SearchResults>;
  searchArtists?(params: SearchParams): Promise<Artist[]>;
  searchAlbums?(params: SearchParams): Promise<Album[]>;
  searchTracks?(params: SearchParams): Promise<Track[]>;
  searchPlaylists?(params: SearchParams): Promise<Playlist[]>;
  fetchArtistBio?(id: string): Promise<ArtistBio>;
  fetchArtistTopTracks?(id: string): Promise<Track[]>;
  fetchArtistAlbums?(id: string): Promise<Album[]>;
  fetchAlbumDetails?(query: AlbumDetailsQuery): Promise<Album>;
}
```

**MetadataHost** (`packages/player/src/services/metadataHost.ts`):
```typescript
function createMetadataHost(): MetadataHost {
  return {
    search(params) {
      const provider = providersHost.getActive('metadata');
      if (provider.searchCapabilities.includes('unified')) {
        return provider.search(params);   // single call for all types
      } else {
        // parallel searches per category
        return mergeResults(
          provider.searchArtists?.(params),
          provider.searchAlbums?.(params),
          provider.searchTracks?.(params),
          provider.searchPlaylists?.(params)
        );
      }
    },
    fetchArtistBio(id) {
      return withArtistCapability('artistBio', id);
    },
    fetchAlbumDetails(query) {
      return withAlbumCapability('albumDetails', query);
    }
  };
}
```

Known metadata plugins (external repos):
- **nuclear-plugin-discogs** — reference implementation
- **Last.fm plugin** — scrobbling + metadata
- **MusicBrainz plugin** — metadata
- **Deezer plugin** — album/artist/track data

### 2.4 What You Need to Build

A metadata provider needs to implement these operations:

```
SEARCH:
  search(query)           → { tracks, albums, artists, playlists }
  searchTracks(query)     → Track[]
  searchAlbums(query)     → Album[]
  searchArtists(query)    → Artist[]
  searchPlaylists(query)  → Playlist[]

DETAIL:
  getTrack(id)            → Track (with album, artists, ISRC)
  getAlbum(id)            → Album (with track list, art)
  getArtist(id)           → Artist (with bio, images)
  getPlaylist(id)         → Playlist (with tracks)

BROWSE/EXPLORE:
  getBrowseSections()     → Section[] (new releases, recommendations, moods)
  getArtistTopTracks(id)  → Track[]
  getArtistAlbums(id)     → Album[]
  getRelatedArtists(id)   → Artist[]

USER:
  getSavedTracks()        → Track[]
  getSavedAlbums()        → Album[]
  getSavedPlaylists()     → Playlist[]
  saveTrack/Album/Playlist(id)
  unsaveTrack/Album/Playlist(id)
```

---

## 3. Streaming / Audio Source System

This is how the app resolves a music track into a playable audio URL.

### 3.1 Common Pattern

```
Track (title + artist + album) 
  → StreamingProvider.searchForTrack(track) 
  → YouTube search 
  → Rank results, pick best match
  → Resolve stream URL (direct audio URL from YouTube) 
  → Play via audio engine
```

### 3.2 Spotube's Audio Source Plugin (`spotube-plugin-youtube-audio`)

**Plugin entry** (`src/segments/audio_source.ht`):

```javascript
class AudioSourceEndpoint {
  var yt: YouTubeEngine

  // Search for matching YouTube videos
  fun matches(track: Map) -> List {
    final artists = track["artists"].map((a)=> a["name"]).join(", ")
    final hasISRC = track["isrc"] != null && track["isrc"].isNotEmpty;
    return yt.search(
      hasISRC ? track["isrc"] : "${track["name"]} ${artists}"
    ).then((res){
      if(res.isEmpty && hasISRC) {
        return yt.search("${track["name"]} ${artists}")
          .then((res)=> Converter.toSpotubeMatchObject(res))
      }
      return Converter.toSpotubeMatchObject(res)
    })
  }

  // Resolve stream URLs for a YouTube video
  fun streams(match: Map) -> List {
    return yt.streamManifest(match["id"]).then((manifest){
      return manifest.map((stream){
        return {
          "url": stream["url"],
          "container": stream["container"],
          "type": "lossless",
          "codec": "aac",
          "bitrate": stream["bitrate"],
        }
      }).toList()
    })
  }
}
```

**Search strategy:**
1. If track has **ISRC code** (International Standard Recording Code) → search YouTube by ISRC first
2. If ISRC search returns nothing → fall back to `"{track name} {artist names}"`
3. No ISRC → directly search `"{track name} {artist names}"`

**No custom ranking/scoring in the plugin itself** — the first YouTube result is treated as best match. The app handles ranking (see section 5).

### 3.3 Nuclear's Streaming Provider

**StreamingProvider type** (`packages/plugin-sdk/src/types/streaming.ts`):
```typescript
interface StreamingProvider extends ProviderDescriptor<'streaming'> {
  searchForTrack(artist: string, title: string, album?: string): Promise<StreamCandidate[]>;
  getStreamUrl(candidateId: string): Promise<Stream>;

  // v2 (preferred, receives full Track object)
  searchForTrackV2?(track: Track): Promise<StreamCandidate[]>;
  getStreamUrlV2?(candidate: StreamCandidate): Promise<Stream>;
}
```

**StreamingHost** (`packages/player/src/services/streamingHost.ts`):
```typescript
function createStreamingHost(): StreamingHost {
  return {
    async resolveCandidatesForTrack(track) {
      const provider = providersHost.getActive('streaming');
      return provider.searchForTrackV2
        ? provider.searchForTrackV2(track)
        : provider.searchForTrack(track.artist, track.title, track.album);
    },
    async resolveStreamForCandidate(candidate) {
      if (isStreamExpired(candidate.stream)) { /* re-resolve with retry */ }
      return withRetry(() => provider.getStreamUrlV2(candidate));
    }
  };
}
```

### 3.4 What You Need to Build

A streaming provider needs:

```typescript
searchForTrack(track: { title, artist, album?, isrc?, duration? }) 
  → StreamCandidate[]  // ranked best-first

getStreamUrl(candidateId: string) 
  → Stream { url, container, codec, bitrate, duration }

// Each StreamCandidate should have:
{
  id: string,             // unique ID for this candidate
  title: string,          // YouTube video title
  artist: string,         // Channel/video author
  duration: number,       // in seconds
  thumbnail?: string,     // video thumbnail URL
  uri?: string,           // external URL (youtube.com/watch?v=...)
  stream?: Stream         // pre-resolved stream (optional)
}
```

---

## 4. YouTube Stream Resolution (The Core)

This is the most critical piece — how to get playable audio URLs from YouTube without API keys.

### 4.1 Spotube's Three-Engine Architecture

Spotube provides 3 interchangeable YouTube engines, selected at runtime via user preference (`lib/provider/youtube_engine/youtube_engine.dart`):

```dart
if (engineMode == YoutubeClientEngine.newPipe && NewPipeEngine.isAvailableForPlatform) {
  return NewPipeEngine();
} else if (engineMode == YoutubeClientEngine.ytDlp && YtDlpEngine.isAvailableForPlatform) {
  return YtDlpEngine();
} else {
  return YouTubeExplodeEngine();  // default, all platforms
}
```

**Common interface** (`lib/services/youtube_engine/youtube_engine.dart`):
```dart
abstract interface class YouTubeEngine {
  Future<Video> getVideo(String videoId);
  Future<StreamManifest> getStreamManifest(String videoId);
  Future<(Video, StreamManifest)> getVideoWithStreamInfo(String videoId);
  Future<List<Video>> searchVideos(String query);
  void dispose();
}
```

#### Engine 1: YouTubeExplodeEngine (Default, All Platforms)

**File**: `lib/services/youtube_engine/youtube_explode_engine.dart`

- Uses `youtube_explode_dart` package (v3.1.0)
- **No API key required** — scrapes YouTube's internal endpoints
- Runs heavy operations in a **separate Dart Isolate** (`IsolatedYoutubeExplode`) to avoid blocking UI
- Uses `YoutubeApiClient.ios`, `YoutubeApiClient.androidVr`, `YoutubeApiClient.android` as client types (rotates to avoid blocking)
- Stream manifest: Filters audio-only streams with bitrate >= 40960 bps, categorizes as "high"/"medium"/"low" quality

```dart
// Simplified: YouTubeExplodeEngine.getStreamManifest(videoId)
Future<StreamManifest> getStreamManifest(String videoId) async {
  final manifest = await isolate.getManifest(videoId);  // runs in isolate
  return StreamManifest(
    streams: manifest.audioOnly
      .where((s) => s.bitrate >= 40960)
      .map((s) => StreamInfo(
        url: s.url,
        container: s.container.name,  // "mp4" or "webm"
        bitrate: s.bitrate,
        codec: s.codec,
      ))
      .toList()
  );
}
```

#### Engine 2: YtDlpEngine (Desktop Only)

**File**: `lib/services/youtube_engine/yt_dlp_engine.dart`

- Wraps the `yt-dlp` command-line binary via a Dart package
- **Search**: `yt-dlp --flat-playlist --dump-json "ytsearch10:$query"`
- **Stream manifest**: `yt-dlp -f "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio" --dump-json --no-playlist $videoUrl`
- Parses JSON output for audio-only formats
- Extra args: `--no-check-certificate`, `--geo-bypass`, `--quiet`, `--ignore-errors`

```dart
// Simplified: YtDlpEngine.searchVideos(query)
Future<List<Video>> searchVideos(String query) async {
  final json = await YtDlp.instance.extractInfoString([
    "--flat-playlist", "--dump-json",
    "ytsearch10:$query",
  ]);
  // Parse NDJSON (one JSON object per line)
  return json.split('\n')
    .where((l) => l.isNotEmpty)
    .map((l) => Video.fromJson(jsonDecode(l)))
    .toList();
}
```

#### Engine 3: NewPipeEngine (Android & Desktop)

**File**: `lib/services/youtube_engine/newpipe_engine.dart`

- Wraps the [NewPipeExtractor](https://github.com/TeamNewPipe/NewPipeExtractor) library
- For Android: uses JNI bindings to the Java/Kotlin extractor
- For desktop: uses a native binary that wraps the extractor
- **Search**: `NewPipeExtractor.search(query, SearchContentFilters.videos)`
- **Stream manifest**: `NewPipeExtractor.getVideoInfo(videoId)`, extracts `audioStreams` with fallback to `videoStreams`

### 4.2 Nuclear's yt-dlp Integration (Rust)

Nuclear uses yt-dlp but invokes it from **Rust** (Tauri backend), making it more performant.

**File**: `packages/player/src-tauri/src/ytdlp.rs`

```rust
// Search YouTube
#[tauri::command]
fn ytdlp_search(query: String, max_results: u32) -> Result<Vec<SearchResult>, String> {
    let output = std::process::Command::new("yt-dlp")
        .args(["--flat-playlist", "--dump-json",
               &format!("ytsearch{}:{}", max_results, query)])
        .output()?;
    // Parse NDJSON output
    Ok(output.stdout
        .lines()
        .filter_map(|line| serde_json::from_str::<SearchResult>(line).ok())
        .collect())
}

// Get stream URL
#[tauri::command]
fn ytdlp_get_stream(video_id: String) -> Result<YtdlpStreamInfo, String> {
    let url = format!("https://www.youtube.com/watch?v={}", video_id);
    let output = std::process::Command::new("yt-dlp")
        .args(["-f", "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio",
               "--dump-json", "--no-playlist", &url])
        .output()?;
    // Parse JSON output, extract best audio stream URL
    let info: YtdlpInfo = serde_json::from_slice(&output.stdout)?;
    let best_format = info.formats.iter()
        .filter(|f| f.acodec != "none")
        .max_by_key(|f| f.abr as u32)?;
    Ok(YtdlpStreamInfo {
        stream_url: best_format.url.clone(),
        duration: info.duration,
        title: info.title,
        container: best_format.ext.clone(),
        codec: best_format.acodec.clone(),
    })
}
```

Nuclear also auto-downloads the yt-dlp binary on first run (`ytdlp_setup.rs`).

### 4.3 Engine Comparison

| Engine | Platform | API Key? | Mechanism | Pros | Cons |
|--------|----------|----------|-----------|------|------|
| YouTubeExplode (youtube_explode_dart) | All | No | Scrapes YouTube inner API | No external deps, fast | Can be blocked, needs maintenance |
| yt-dlp | Desktop | No | Binary wrapper | Most reliable, feature-rich | Requires binary, large |
| NewPipeExtractor | Android/Desktop | No | Java/Kotlin library | Battle-tested, active development | Platform-specific |
| Piped API | Any | No | Fetches from public Piped instances | Decentralized, no blocking | Depends on third-party infra |

### 4.4 What You Need to Build

**Option A: yt-dlp (recommended for desktop)**
```
Search:   yt-dlp --flat-playlist --dump-json "ytsearch10:{query}"
          → Parse NDJSON → Video[]

Stream:   yt-dlp -f "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio" 
                 --dump-json --no-playlist "{videoUrl}"
          → Parse JSON → extract format with best audio → StreamInfo{url, container, codec, bitrate}

Download: yt-dlp -f "bestaudio[ext=m4a]" -o "{output}" "{videoUrl}"
```

**Option B: youtube_explode_dart (for Dart/Flutter)**
```dart
final yt = YoutubeExplode();
var searchResults = await yt.search(query);           // List<Video>
var manifest = await yt.videos.streamsClient.getManifest(videoId);  // StreamManifest
var audioStreams = manifest.audioOnly;                 // filter by bitrate
```

**Option C: Custom Piped API client**
```
GET https://pipedapi.kavin.rocks/search?q={query}&filter=videos
  → JSON → items[].url → extract videoId

GET https://pipedapi.kavin.rocks/streams/{videoId}
  → JSON → audioStreams[].url (direct audio URLs)
```

---

## 5. Track Matching: Spotify-to-YouTube Mapping

### 5.1 Spotube's Source Matching (`lib/services/sourced_track/sourced_track.dart`)

The full pipeline:

```dart
class SourcedTrack {
  Track track;            // the original Spotify/MusicBrainz track
  Track sibling;          // the matched YouTube video (as pseudo-track)
  List<StreamInfo> streams;  // resolved audio URLs

  static Future<SourcedTrack> fetchFromTrack(Track track) async {
    // 1. Check DB cache for existing match
    final cached = await db.sourceMatchTable.findByTrackId(track.id);
    if (cached != null) return deserializeAndVerify(cached);

    // 2. No cache → search YouTube via audio source plugin
    final siblings = await fetchSiblings(track);

    // 3. Rank results, pick best
    final ranked = rankResults(siblings, track);
    final best = ranked.first;

    // 4. Cache the match
    await db.sourceMatchTable.insert(track.id, best.id, ...);

    // 5. Fetch stream manifest
    final streams = await best.refreshStream();
    return SourcedTrack(track: track, sibling: best, streams: streams);
  }
}
```

### 5.2 Ranking Algorithm

**File**: `lib/services/sourced_track/sourced_track.dart` (lines ~95-125)

```dart
static List<MatchResult> rankResults(List<MatchResult> results, Track track) {
  return results.map((result) {
    int score = 0;
    final videoTitle = result.title.toLowerCase();
    final trackName = track.name.toLowerCase();
    final artistNames = track.artists.map((a) => a.name.toLowerCase());

    // +1 per artist name matching video artist/channel
    if (artistNames.any((a) => result.artist.toLowerCase().contains(a))) score++;

    // +1 per artist name appearing in video title
    for (final artist in artistNames) {
      if (videoTitle.contains(artist)) score++;
    }

    // +1 per track name appearing in video title
    if (videoTitle.contains(trackName)) score++;

    // +3 for title containing the track name
    if (videoTitle.contains(trackName)) score += 3;

    // +1 for "official video/audio/lyric" flags
    if (videoTitle.contains('official') || 
        videoTitle.contains('audio') || 
        videoTitle.contains('lyric')) score++;

    // +2 for official flag + title match together
    if ((videoTitle.contains('official') || 
         videoTitle.contains('audio') || 
         videoTitle.contains('lyric')) && 
        videoTitle.contains(trackName)) score += 2;

    return (result: result, score: score);
  })
  .sort((a, b) => b.score.compareTo(a.score))
  .map((r) => r.result)
  .toList();
}
```

### 5.3 Nuclear's Approach

Nuclear delegates matching entirely to the streaming plugin (e.g., the YouTube plugin). The plugin uses yt-dlp to search YouTube and the yt-dlp ranking determines the best match. There is no additional scoring layer in the app itself.

### 5.4 ISRC-Based Matching

If a track has an ISRC code, it's the most reliable way to find the exact recording on YouTube:
- Search YouTube by ISRC: `yt-dlp "ytsearch1:{isrc}"`
- ISRC searches often return the official upload
- Fall back to `"{title} {artist}"` if ISRC returns nothing

### 5.5 What You Need to Build

```
function findBestMatch(track, candidates):
  1. If track has ISRC:
     a. Search YouTube by ISRC
     b. If results found → pick first (it's usually the exact master recording)
     c. If no results → fall through to step 2
  2. Search by "{track.name} {track.artists.join(', ')}" 
  3. Rank results by:
     - Title similarity (fuzzy match track name in video title)
     - Artist name presence in video title/channel
     - Official/audio/lyric flags
     - Duration closeness (optional, useful for remixes)
     - View count (optional, tiebreaker)
  4. Pick highest-scoring result
  5. Cache the mapping: (track_id → video_id) for future lookups
  6. Resolve stream URL for the selected video
```

---

## 6. Audio Playback Pipeline

### 6.1 Spotube's Stack (media_kit / MPV-based)

```
SpotubeMedia(track, uri: "http://localhost:PORT/stream/{trackId}")
  → CustomPlayer (extends media_kit Player)
    → Audio normalization (mpv dynaudnorm)
    → Configurable demuxer buffer size
    → Network timeout config
  → AudioPlayerInterface / SpotubeAudioPlayer
    → openPlaylist(), play(), pause(), seek(), etc.
  → AudioServices (platform integration)
    → Mobile: audio_service package (background, notifications)
    → Desktop: smtc_windows (Windows media controls)
```

**Stream serving**: Spotube runs a local HTTP server that serves audio at `http://localhost:{port}/stream/{trackId}`. This allows the audio player to stream from localhost rather than directly from YouTube, enabling:
- Consistent URI scheme regardless of source
- Easier seeking via HTTP Range requests
- CORS bypass

### 6.2 Nuclear's Stack (HTML5 Audio + Web Audio API)

```
Stream URL (from yt-dlp / streaming provider)
  → Local Axum proxy server (stream_server.rs:9100-9109)
    → GET /stream/{base64_url}
    → Forwards Range headers, CORS headers
  → <Sound> React component (packages/hifi/src/Sound.tsx)
    → Creates hidden <audio> element
    → Connects to Web Audio API (MediaElementAudioSourceNode)
    → Optional HLS.js for HLS streams
    → Optional MSE for fragmented MP4
  → Audio DSP plugins (Web Audio API nodes):
    → Volume (GainNode)
    → Equalizer (BiquadFilter[] multi-band)
    → Stereo Panner
    → Destination (AudioContext.destination)
  → CrossfadeSound (dual-buffer crossfade between tracks)
```

**Why proxy through localhost?** YouTube's direct audio URLs often have CORS restrictions and short expiration times. Proxying through a local server:
- Strips CORS issues
- Enables HTTP Range requests for seeking
- Allows URL expiration handling (re-fetch on expiry)

### 6.3 URL Expiration Handling

YouTube stream URLs expire. Both apps handle this:
- **Spotube**: `SourcedTrack.refreshStream()` HEAD-requests each URL, filters dead ones (status >= 400), re-fetches if all dead
- **Nuclear**: `isStreamExpired()` check in streamingHost.ts, configurable `playback.streamExpiryMs` setting, re-resolves with exponential backoff on failure

### 6.4 What You Need to Build

```
1. Get stream URL from YouTube (via yt-dlp / youtube_explode / Piped)
2. [Optional] Proxy through local server for CORS + Range support
3. Initialize audio player with the URL:
   - Desktop: MPV/libmpv, FFmpeg, or HTML5 Audio
   - Mobile: ExoPlayer (Android), AVPlayer (iOS)
   - Web: HTML5 Audio + Web Audio API
4. Handle:
   - Play/Pause/Seek/Stop
   - Volume control
   - Track progression (auto-next)
   - Crossfade between tracks
   - URL expiration (re-fetch when needed)
   - Background playback (mobile)
   - Lock screen / system media controls
   - Audio focus (mobile: pause when other app plays)
```

---

## 7. Plugin Systems

### 7.1 Spotube (Hetu Script Bytecode)

**Plugin format**: `.smplug` file (zip archive containing):
- `plugin.json` — metadata
- `plugin.out` — compiled Hetu bytecode
- `assets/` — optional assets

**plugin.json example** (`spotube-plugin-youtube-audio`):
```json
{
  "version": "1.0.0",
  "name": "YouTube Audio",
  "entryPoint": "YouTubeAudioSourcePlugin",
  "apis": ["localstorage"],
  "abilities": ["audio-source"],
  "pluginApiVersion": "2.0.0"
}
```

**Ability types**: `authentication`, `scrobbling`, `metadata`, `audio-source`

**Plugin lifecycle** (`lib/provider/metadata_plugin/metadata_plugin_provider.dart`):
1. Load default plugins from assets
2. Download plugins from GitHub/Codeberg
3. Extract `.smplug` → verify signature
4. Compile Hetu bytecode or load pre-compiled
5. Create `MetadataPlugin` instance → wire up all endpoints
6. Register in plugin DB
7. Check for updates periodically

**Available APIs inside plugins**: `HttpClient`, `LocalStorage`, `Webview`, `Timezone`, `YouTubeEngine`

### 7.2 Nuclear (JavaScript/TypeScript Plugins)

**Plugin format**: Standard npm package with:
- `package.json` with `nuclear` field
- Compiled JS entry point

**Plugin manifest**:
```typescript
interface PluginManifest {
  name: string;
  version: string;
  entryPoint: string;
  providerKinds: ProviderKind[];  // 'metadata' | 'streaming' | 'scrobbling' | ...
}
```

**Plugin compilation**: Plugins are compiled via esbuild with sandboxing, limiting access to the `NuclearPluginAPI` object which provides: `http`, `storage`, `ytdlp`, `metadata`, `streaming`, `window`, `events`, etc.

### 7.3 Alternative: Static Providers (Simpler)

If you don't need a full plugin system, you can hardcode providers:
- **Metadata**: Just use MusicBrainz API + Last.fm API directly
- **Streaming**: Just use yt-dlp directly
- This is what most simpler music apps do

---

## 8. Data Models

### 8.1 Track

```typescript
interface Track {
  id: string;              // MusicBrainz MBID or unique ID
  name: string;            // Track title
  artists: Artist[];       // May have multiple
  album?: Album;           // Parent album
  duration: number;        // milliseconds
  trackNumber?: number;
  discNumber?: number;
  isrc?: string;           // International Standard Recording Code (critical for YouTube matching)
  explicit?: boolean;
  thumbnail?: string;      // Album art URL
}
```

### 8.2 Album

```typescript
interface Album {
  id: string;
  name: string;
  artists: Artist[];
  year?: number;
  tracks?: Track[];
  images: Image[];         // Various sizes
  type?: string;           // "album", "single", "ep", "compilation"
}
```

### 8.3 Artist

```typescript
interface Artist {
  id: string;
  name: string;
  images?: Image[];
  bio?: string;
  genres?: string[];
  monthlyListeners?: number;
}
```

### 8.4 Stream

```typescript
interface Stream {
  url: string;             // Direct audio URL (may expire)
  container: string;       // "mp4", "webm"
  codec: string;           // "aac", "opus", "vorbis"
  bitrate: number;         // bits per second
  sampleRate?: number;
  bitDepth?: number;
  duration?: number;       // seconds
  expiry?: number;         // timestamp when URL expires
}
```

### 8.5 Playlist

```typescript
interface Playlist {
  id: string;
  name: string;
  description?: string;
  owner: User;
  tracks: Track[];
  collaborative?: boolean;
  public?: boolean;
  thumbnail?: string;
  trackCount: number;
}
```

---

## 9. Implementation Guide

### Phase 1: Basic Metadata Provider

```
1. Choose a metadata source:
   - MusicBrainz (free, open, comprehensive but slower)
   - Deezer (fast, good coverage, no auth needed for basic search)
   - Last.fm (good for artist images, bios, similar artists)
   - Discogs (good for obscure/release data)

2. Implement these endpoints:
   GET search/tracks?q={query}    → Track[]
   GET search/albums?q={query}    → Album[]
   GET search/artists?q={query}   → Artist[]
   GET track/{id}                 → Track (with ISRC, album, artists)
   GET album/{id}                 → Album (with track list, art)
   GET artist/{id}                → Artist (with bio, images)

3. Image resolution:
   - Albums: CoverArtArchive (https://coverartarchive.org/release-group/{mbid})
     → { "images": [{ "image": "url", "thumbnails": { "250": "url", "500": "url" } }] }
   - Artists: Wikipedia/Wikidata → Wikimedia Commons
     → MB artist → url-rels → Wikidata QID → P18 claim → Commons image URL
```

### Phase 2: YouTube Audio Source

```
1. Choose a YouTube resolution strategy:
   - Option A: yt-dlp (best for reliability, desktop only)
   - Option B: youtube_explode_dart (pure Dart, all platforms)
   - Option C: Piped API (decentralized, all platforms)
   - Option D: NewPipeExtractor (Android, desktop)

2. Implement search & stream resolution:
   searchVideos(query) → [{ id, title, author, duration, thumbnail }]
   getStreamManifest(videoId) → [{ url, container, codec, bitrate }]

3. Implement track-to-video matching:
   - ISRC-first strategy
   - Title + artist fallback
   - Ranking/scoring algorithm
   - Result caching (DB or key-value store)
```

### Phase 3: Playback

```
1. Choose audio playback library:
   - Desktop: MPV/libmpv, SDL, or FFmpeg-based
   - Mobile: ExoPlayer (Android), AVPlayer (iOS)
   - Web: HTML5 Audio + Web Audio API
   - Cross-platform: media_kit (Flutter), Howler.js (web)

2. Implement:
   - Play/Pause/Stop/Seek
   - Queue management
   - Volume control
   - Track progression
   - Stream URL handling (expiry, re-fetch)
   - Error handling (dead URLs, network issues)

3. Advanced:
   - Audio normalization (EBU R128 / dynaudnorm)
   - Crossfade
   - Gapless playback
   - Equalizer
   - Background playback (mobile)
   - System media controls (Windows SMTC, macOS MPRemoteCommandCenter)
   - Discord Rich Presence
```

### Phase 4: User Features

```
1. Saved tracks/albums/artists
2. Playlists (CRUD)
3. Scrobbling (Last.fm / ListenBrainz)
4. Radio/Recommendations (ListenBrainz LB-Radio)
5. Lyrics (LRCLIB, Genius, Musixmatch)
6. Offline downloads
```

---

## 10. Key Libraries & Dependencies

### Spotube's Stack

| Package | Purpose |
|---------|---------|
| `youtube_explode_dart` | YouTube scraping (no API key) |
| `media_kit` / `media_kit_libs_audio` | Audio playback (MPV-based) |
| `dio` | HTTP client |
| `drift` | SQLite ORM for caching |
| `flutter_riverpod` / `hooks_riverpod` | State management |
| `audio_service` | Mobile background playback |
| `smtc_windows` | Windows media controls |
| `envied` | Environment variable management |
| `yt_dlp_dart` | yt-dlp Dart wrapper |

### Nuclear's Stack

| Package | Purpose |
|---------|---------|
| `yt-dlp` (binary) | YouTube search + stream extraction |
| `@tauri-apps/api` | Tauri IPC with Rust backend |
| `zustand` | State management |
| `@tanstack/react-router` | Routing |
| `hls.js` | HLS streaming in browser |
| `tone.js` or Web Audio API | Audio DSP |
| `react` | UI |
| `esbuild` | Plugin compilation |
| `axum` (Rust) | Local stream proxy server |
| `reqwest` (Rust) | HTTP client in Rust backend |

### Recommended for Your Stack

| Need | Recommended |
|------|-------------|
| YouTube extraction | **yt-dlp** (most reliable) + fallback to **Piped API** |
| Music metadata | **MusicBrainz API** + **CoverArtArchive** + **Last.fm** |
| Audio playback (desktop) | **libmpv** via FFI, or **SDL** |
| Audio playback (web) | **HTML5 Audio** + **Web Audio API** + **HLS.js** |
| Audio playback (mobile) | **ExoPlayer** (Android), **AVPlayer** (iOS) |
| Caching | **SQLite** |
| State management | **Zustand** (TS) or **Riverpod** (Dart) |
| ISRC → YouTube | Search by ISRC directly on YouTube |

---

## Appendix: Key API Endpoints

### MusicBrainz API
```
GET https://musicbrainz.org/ws/2/recording?query={search}&fmt=json
GET https://musicbrainz.org/ws/2/recording/{mbid}?inc=artist-credits+releases+isrcs&fmt=json
GET https://musicbrainz.org/ws/2/artist/{mbid}?inc=url-rels&fmt=json
GET https://musicbrainz.org/ws/2/release-group/{mbid}?fmt=json
GET https://musicbrainz.org/ws/2/release?query=rgid:{group_mbid}&fmt=json
```

### CoverArtArchive
```
GET https://coverartarchive.org/release-group/{mbid}/front  (redirects to image)
GET https://coverartarchive.org/release-group/{mbid}        (returns JSON with all images)
```

### ListenBrainz API
```
POST https://api.listenbrainz.org/1/submit-listens          (scrobble)
GET  https://api.listenbrainz.org/1/user/{user}/fresh_releases
GET  https://api.listenbrainz.org/1/explore/lb-radio?prompt={prompt}
GET  https://api.listenbrainz.org/1/validate-token?token={token}
```

### Piped API (decentralized YouTube proxy)
```
GET https://pipedapi.kavin.rocks/search?q={query}&filter=videos
GET https://pipedapi.kavin.rocks/streams/{videoId}
GET https://pipedapi.kavin.rocks/next/results/{videoId}
```

### Last.fm API
```
GET https://ws.audioscrobbler.com/2.0/?method=artist.getinfo&artist={name}&api_key={key}&format=json
GET https://ws.audioscrobbler.com/2.0/?method=track.search&track={query}&api_key={key}&format=json
```

---

## Data Flow Diagram (Summary)

```
┌─────────────────────────────────────────────────────────────────┐
│                        USER INTERFACE                           │
│  Search, Browse, Library, Player Controls                        │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│                    METADATA HOST/PLUGIN                          │
│  Delegates to active metadata provider plugin                    │
│  MusicBrainz, Last.fm, Deezer, Discogs...                       │
│  Returns: Track, Album, Artist, Playlist objects                 │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼ (user clicks play)
┌─────────────────────────────────────────────────────────────────┐
│                    STREAMING HOST/PLUGIN                         │
│  Takes Track → searches YouTube via yt-dlp/Piped/etc.           │
│  Ranks results → picks best match                                │
│  Resolves stream URL from YouTube video                         │
│  Returns: Stream { url, container, codec, bitrate }              │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│              LOCAL STREAM PROXY (optional)                       │
│  Proxies audio through localhost:PORT/stream/{trackId}           │
│  Handles: CORS, Range requests, URL expiry                       │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│                   AUDIO PLAYBACK ENGINE                          │
│  media_kit (Flutter) / HTML5 Audio (Web) / ExoPlayer (Android)   │
│  Play/Pause/Seek/Volume/Crossfade/Background                     │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│              PLATFORM INTEGRATION                                │
│  System Media Controls, Notifications, Discord RP, Scrobbling    │
└─────────────────────────────────────────────────────────────────┘
```
