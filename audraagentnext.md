# Audra Agent Next — Free Account Audio Streaming

> **Mission**: Obtain full-length, decrypted audio for Spotify free accounts (profile_id=4, "e68").
> **Current State**: 128KB unencrypted preview via head-files. Full-length requires key deobfuscation.
> **Blocker**: Playplay obfuscated key → AES-128-CTR key requires native VM execution.

---

## 1. Current Working State

### What Works (Verified, Tests Passing)

| Component | Status | Details |
|-----------|--------|---------|
| Head-files endpoint | ✅ Live | `http://heads-fa.spotify.com/head/{file_id}` returns 131,072 bytes unencrypted OggS |
| Playplay HTTP | ✅ Returns keys | `POST /playplay/v1/key/{file_id}` returns obfuscated 16-byte key |
| Mercury metadata | ✅ Works | Track info, file_ids, formats all accessible |
| CDN storage-resolve | ✅ Works | Returns encrypted CDN URLs (2 URLs, both AES-CTR encrypted) |
| GQL library | ✅ Works | 50 liked tracks enumerated |
| login5 token exchange | ✅ Works | Returns valid OAuth tokens |
| sp_dc → access_token | ✅ Works | Token exchange via `app.services.spotify_auth` |

### Test Suite (10 tests, all passing)

```bash
cd backend && .venv/bin/python3 -m unittest tests.test_e68_integration.E68IntegrationTest -v
```

Tests: `test_monkey_patch_callback_queue`, `test_decrypt_synthetic_chunk`, `test_auth_exchange`, `test_get_valid_token`, `test_head_files_unencrypted`, `test_head_files_resolver_integration`, `test_mercury_metadata`, `test_mercury_audio_key_returns_error`, `test_resolve_via_resolve_function`, `test_spclient_storage_resolve`

### Code Integration Points

| File | Role |
|------|------|
| `backend/app/services/spotify_stream.py` | Main pipeline. `_resolve_via_head_files()` at fallback position 2c. `_try_playplay_key()` in `_try_audio_key_http()`. |
| `backend/app/services/spotify_playplay.py` | Playplay HTTP request + deobfuscation dispatch (subprocess → unplayplay) |
| `backend/app/services/spotify_auth.py` | sp_dc → access_token exchange |
| `backend/tests/test_e68_integration.py` | Integration tests including head-files |

---

## 2. Root Cause Analysis

### Why Mercury Audio Keys Fail (Error Code 1)

Free accounts are **server-side blocked** from Mercury audio key requests. This is intentional, not a protocol bug. Confirmed by:
- All 18 device types fail identically
- All request format variations fail (suffix 0-0xFFFF)
- Token-direct vs stored-credential sessions both fail
- Premium account (profile_id=1) works on same code path
- `hm://keymaster/*` returns 403 for free accounts
- `hm://playplay/v1` returns 403 for free accounts

### Platform DRM Architecture

| Platform | DRM | Key Source | Notes |
|----------|-----|-----------|-------|
| Windows Desktop | **Playplay** (custom VM) | `Spotify.dll` embedded token + VM bytecode | unplayplay package targets this |
| macOS Desktop | **Widevine CDM** (CEF built-in) | Chromium Embedded Framework | NOT Playplay — no tokens in binary |
| Web Player | **CENC/Widevine** | Browser's Widevine CDM | `@webgate/widevine-license/v1/audio/license` |
| Android | **Playplay** | `liborbit-jni.so` embedded token | Same VM approach as Windows |
| iOS | **FairPlay** (likely) | Apple's DRM | Unexplored |

### Playplay Request/Response Format

**Request** (protobuf, 30 bytes):
```
Field 1 (varint): version = 3
Field 2 (bytes, 16): token = 01a7cbe0d515351f69c2abf73b337a6b
Field 4 (varint): interactivity = 1 (INTERACTIVE)
Field 5 (varint): content_type = 1 (AUDIO_TRACK)
Field 6 (varint): timestamp = unix timestamp
```

**Response** (protobuf, 24 bytes):
```
Field 1 (bytes, 16): obfuscated_key = e41b3ab871d5b085ecbf8f10830bcbe1
Field 2 (bytes, 4): cache_key = a0136fb9
```

**Working token**: `01a7cbe0d515351f69c2abf73b337a6b` (version 3)
**Legacy token**: `01e132cae527bd21620e822f58514932` (version 2, returns 403)
**unplayplay default**: `02811027c51620c0fd36cd1de59e227a` (version 2, different binary)

### Audio Decryption Parameters

```
Algorithm: AES-128-CTR
Key: 16 bytes (from Playplay deobfuscation)
IV/Counter: 72E067FBDDCBCF77EBE8BC643F630D93 (fixed, from unplayplay consts)
CDN data format: [16-byte IV][ciphertext...]
```

---

## 3. Next Steps — Priority Order

### Step 1: Windows DLL Route (Highest Probability)

**Prerequisites**: Windows machine or VM with Spotify installed.

1. Download Spotify for Windows v1.2.88.485 (or matching SHA256 `ed3b378d428c8b1034203d62676a0e77cdae157ef70acbbd30be1ba08b8fd045`)
2. Extract `Spotify.dll` from `C:\Users\{user}\AppData\Roaming\Spotify\Spotify.dll`
3. Place at `backend/Spotify.dll`
4. Verify: `cd backend && .venv/bin/python3 -c "from unplayplay import KeyEmu; emu = KeyEmu('Spotify.dll'); print('OK')"`
5. Test: `cd backend && .venv/bin/python3 -m unittest tests.test_e68_integration.E68IntegrationTest.test_resolve_via_resolve_function -v`

The `unplayplay` package (already installed) will automatically use `Spotify.dll` if present. No code changes needed.

**If version mismatch**: The `unplayplay` package validates SHA256. You may need to:
- Find the exact version 1.2.88.485
- Or patch `unplayplay/consts.py` with the new SHA256 and function addresses (requires RE of the new DLL)

### Step 2: Android liborbit-jni.so Route

**Prerequisites**: Android device/emulator with Spotify installed, OR Spotify APK download.

1. **Option A — Extract from device**:
   ```bash
   # On rooted Android or emulator
   adb pull /data/app/com.spotify.music/lib/arm64-v8a/liborbit-jni.so ./liborbit-jni.so
   ```

2. **Option B — Extract from APK**:
   - Download Spotify APK from APKMirror or similar
   - `unzip -j spotify.apk "lib/arm64-v8a/liborbit-jni.so"`

3. **Analyze the binary**:
   - The Playplay token is embedded in `liborbit-jni.so`
   - The VM bytecode is ARM64 (same as our macOS host)
   - Use `strings liborbit-jni.so | grep -i playplay` to find token references
   - Use Ghidra/IDA to find the VM functions

4. **Execute with Unicorn ARM64**:
   - Modify `unplayplay` to use `UC_ARCH_ARM64` instead of `UC_ARCH_X86`
   - Map the `.so` as ELF (not PE)
   - Update function addresses for ARM64
   - The `unplayplay/emu/hooks/hook_amd64.py` needs an ARM64 equivalent

**Alternative**: Write a minimal ARM64 emulator harness:
```python
from unicorn import Uc, UC_ARCH_ARM64, UC_MODE_ARM
from unicorn.arm64_const import UC_ARM64_REG_X0, UC_ARM64_REG_X1

# Map the .so
# Set up stack
# Call vm_object_transform(vm_obj, obfuscated_key, derived_key, init_value)
# Read result from derived_key
```

### Step 3: Widevine CDM Route (Browser Emulation)

**Prerequisites**: Android emulator with Spotify, or physical Android device.

1. **Extract CDM**:
   ```bash
   # Using keydive (https://github.com/hyugogirubato/keydive)
   keydive -aw  # Extracts CDM from Android device via adb
   # Produces device.wvd and device.json
   ```

2. **Use with pywidevine**:
   ```python
   from pywidevine import Cdm, PSSH, Device
   
   device = Device.load("device.wvd")
   cdm = Cdm.from_device(device)
   session_id = cdm.open()
   
   # Get PSSH from Spotify manifest
   pssh = PSSH(widevine_pssh_bytes)
   challenge = cdm.get_license_challenge(session_id, pssh)
   
   # Send to Spotify license server
   resp = requests.post(
       "https://spclient.wg.spotify.com/widevine-license/v1/audio/license",
       headers={"Authorization": f"Bearer {token}"},
       data=challenge
   )
   
   cdm.parse_license(session_id, resp.content)
   keys = cdm.get_keys(session_id)
   # Extract CONTENT key for AES-128-CTR decryption
   ```

**Key detail**: The PSSH comes from the track manifest, which requires the `video-manifest-url` endpoint or the web player's manifest request.

### Step 4: Alternative Unencrypted Endpoints (Speculative)

These are **unverified** leads worth probing:

| Endpoint | Rationale |
|----------|-----------|
| `http://heads-fa.spotify.com/head/{file_id}?full=1` | Already returns 128KB, but maybe full=1 unlocks more |
| `http://heads-fa.spotify.com/head/{file_id}?offset=N&length=M` | Range-based continuation |
| `https://audio-fa.scdn.co/audio/{file_id}?key={key}` | CDN with embedded key param |
| `https://spclient.wg.spotify.com/storage-resolve/files/audio/interactive/{file_id}?format=raw` | Raw/unencrypted variant |
| `https://spclient.wg.spotify.com/storage-resolve/v2/files/audio/interactive/11/{file_id}?version=10000000&product=9&platform=39&alt=json` | votify-style URL |
| `https://p.scdn.co/mp3-preview/{file_id}` | Preview endpoint (404 for our track, but might work for others) |
| `https://spclient.wg.spotify.com/widevine-license/v1/unauth/audio/license` | Unauthenticated Widevine (episodes only?) |

**Probing method**: For each, try GET with `Authorization: Bearer {token}`, `Client-Token: {client_token}`, and check if response starts with `OggS` (unencrypted) or is a valid audio stream.

### Step 5: Podcast/Episode Route (Unexplored)

The web player JS shows episodes use an **unauthenticated** Widevine endpoint:
```
https://spclient.wg.spotify.com/widevine-license/v1/unauth/audio/license
```

Podcasts/episodes might have different (or no) encryption. Test:
1. Find a podcast episode in the free account's library
2. Get its file_id via Mercury metadata
3. Try the unauth Widevine endpoint
4. Try head-files for the episode file_id
5. Check if episodes are encrypted differently

### Step 6: Local Cache Analysis

Spotify caches audio files locally. Check:
- `~/Library/Caches/com.spotify.client/` (macOS)
- `~/.cache/spotify/` (Linux)
- `%APPDATA%\Spotify\cache` (Windows)

Cache files might be:
- Unencrypted (if cached after decryption)
- Encrypted with a locally-stored key
- In a proprietary format that can be reverse-engineered

### Step 7: Network Traffic Analysis

Capture actual Spotify desktop/mobile traffic:
```bash
# Using mitmproxy
mitmproxy --mode transparent --showhost

# Or using Wireshark with SSLKEYLOGFILE
SSLKEYLOGFILE=~/ssl_keys.log /Applications/Spotify.app/Contents/MacOS/Spotify
```

Look for:
- Where the AES key is transmitted (if at all)
- Whether the client requests keys via a different endpoint
- Whether there's a fallback unencrypted stream
- What the actual Playplay request/response looks like from the official client

---

## 4. Technical Reference

### Key Constants

```python
# Playplay
PLAYPLAY_TOKEN_V3 = bytes.fromhex("01a7cbe0d515351f69c2abf73b337a6b")
PLAYPLAY_TOKEN_V2 = bytes.fromhex("01e132cae527bd21620e822f58514932")
PLAYPLAY_TOKEN_UNPLAYPLAY = bytes.fromhex("02811027c51620c0fd36cd1de59e227a")

# Audio AES
AUDIO_AES_IV = int.from_bytes(bytes.fromhex("72E067FBDDCBCF77EBE8BC643F630D93"), "big")
AUDIO_AES_KEY_SIZE = 16

# unplayplay
SP_CLT_VERSION = "1.2.88.485"
SP_CLT_SHA2 = bytes.fromhex("ED3B378D428C8B1034203D62676A0E77CDAE157EF70ACBBD30BE1BA08B8FD045")
VM_INIT_VALUE = bytes.fromhex("8df84f8c610a1ab4c449a214fb08305e")

# Endpoints
HEAD_FILES_URL = "http://heads-fa.spotify.com/head/{file_id}"
PLAYPLAY_URL = "https://gew4-spclient.spotify.com/playplay/v1/key/{file_id}"
WIDEVINE_AUDIO_URL = "https://spclient.wg.spotify.com/widevine-license/v1/audio/license"
WIDEVINE_UNAUTH_URL = "https://spclient.wg.spotify.com/widevine-license/v1/unauth/audio/license"
STORAGE_RESOLVE_URL = "https://spclient.wg.spotify.com/storage-resolve/files/audio/interactive/{file_id}"
```

### Free Account Attributes (from Mercury)

```python
{
    'type': 'free',
    'catalogue': 'free',
    'player-license': 'on-demand',
    'streaming': '1',
    'on-demand': '1',
    'prefetch-keys': '1',
    'key-caching-max-count': '10000',
    'high-bitrate': '0',
    'audio-preview-url-template': 'https://p.scdn.co/mp3-preview/{id}',
    'head-files-url': 'http://heads-fa.spotify.com/head/{file_id}',
    'widevine-license-url': 'https://spclient.wg.spotify.com/widevine-license/v1/video/license',
    'video-manifest-url': 'https://spclient.wg.spotify.com/manifests/v6/{type}/sources/{source_id}/options/supports_drm',
    'financial-product': 'pr:free,tc:0',
}
```

### Sample Data (Track "4svFtvFAitlF833rgaDW22")

```python
gid = bytes.fromhex("928964dc4ebd417dadebb1f2ae726e0e")
file_id = bytes.fromhex("274d2c11fa5c9058db74a1b31ed21b2fcce6627c")
file_id_hex = "274d2c11fa5c9058db74a1b31ed21b2fcce6627c"
format = 2  # OGG 320k
duration_ms = 269493

# Playplay response
obfuscated_key = bytes.fromhex("e41b3ab871d5b085ecbf8f10830bcbe1")
cache_key = bytes.fromhex("a0136fb9")

# CDN
cdn_url = "https://audio4-fa.scdn.co/audio/274d2c11fa5c9058db74a1b31ed21b2fcce6627c?{token}"
cdn_iv = bytes.fromhex("177e246c6cb9d71318c6c4cd2108f32b")
cdn_size = 11712876  # bytes

# Head file
head_url = "http://heads-fa.spotify.com/head/274d2c11fa5c9058db74a1b31ed21b2fcce6627c"
head_size = 131072  # bytes
head_ogg_pages = 37  # complete OggS pages
```

### Available File IDs (from metadata)

```python
# Format 2 (OGG 320k)
file_id_2 = "274d2c11fa5c9058db74a1b31ed21b2fcce6627c"
# Format 1 (OGG 160k)  
file_id_1 = "bbe4f4fb9dbdde7e..."
# Format 0 (OGG 96k)
file_id_0 = "4d9dfdcc8e7b8bbd..."
# Format 8 (MP4)
file_id_8 = "0c951030a625e5fc..."
```

---

## 5. Environment Setup

```bash
# Working directory
cd /Users/chato/Desktop/Audra/backend

# Python venv (Python 3.14, uv-managed)
.venv/bin/python3

# Key packages installed
uv pip install unplayplay    # Playplay VM emulation (needs Windows DLL)
uv pip install pywidevine    # Widevine CDM (needs device file)
uv pip install re-unplayplay # Deprecated, do not use

# Protobuf version: 3.20.3 (compatible with librespot)

# Test command
.venv/bin/python3 -m unittest tests.test_e68_integration.E68IntegrationTest -v

# Spotify desktop binary (macOS ARM64)
/Applications/Spotify.app/Contents/MacOS/Spotify  # 40MB Mach-O, NO Playplay

# CEF Framework (has Widevine CDM embedded)
/Applications/Spotify.app/Contents/Frameworks/Chromium Embedded Framework.framework
```

---

## 6. Dead Ends (Do Not Retry)

| Approach | Result | Why It Failed |
|----------|--------|---------------|
| Mercury audio keys (all formats) | Error code 1 | Server-side block for free accounts |
| Grain fingerprint in ClientHello | Auth succeeds, keys still fail | Fingerprint not the issue |
| App key in ClientResponseEncrypted | Not sent by modern librespot either | Modern Spotify doesn't require it |
| keymaster Mercury endpoints | 403 | Exists but forbidden for free |
| Dealer WebSocket commands | 1003 Unsupported message type | Dealer is server→client push only |
| connect-state HTTP | 500/400 | Token type rejected |
| track-playback HTTP | 400 INVALID_USER | Token type rejected |
| Simple XOR/hash KDF | No match | Playplay uses VM, not simple crypto |
| lfs_secret KDF | No match | Not the key derivation mechanism |
| CDN URL parameter manipulation | 403/404 | Signed tokens required |
| macOS binary Playplay search | Not found | macOS doesn't use Playplay |
| Widevine with dummy body | 400 | Needs real CDM license request |
| re-unplayplay | Deprecated | Package abandoned |
| spotify-dl-cli | DMCA'd | Repo blocked by Spotify |

---

## 7. Agent Handoff Checklist

- [ ] Read this document fully
- [ ] Run test suite: `cd backend && .venv/bin/python3 -m unittest tests.test_e68_integration.E68IntegrationTest -v`
- [ ] Verify head-files works: `test_head_files_unencrypted` passes
- [ ] Choose next step (Windows DLL / Android / Widevine / Alternative)
- [ ] If Windows DLL: place `Spotify.dll` in `backend/` and test
- [ ] If Android: extract `liborbit-jni.so` and analyze with Ghidra
- [ ] If Widevine: extract CDM with `keydive -aw` and use pywidevine
- [ ] If alternative: probe speculative endpoints from Step 4
- [ ] Update this document with findings
