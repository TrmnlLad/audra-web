#!/bin/zsh
# Daily end-to-end playback probe with self-healing yt-dlp upgrade.
#
# The 2026-08 outage: YouTube changed which player client yt-dlp's defaults
# resolve through (ANDROID_VR), and that client's googlevideo URLs 403 any
# request beyond ~1MiB. /api/health stayed green the whole time because it
# never touches audio. This probe exercises the REAL playback path — resolve a
# canonical audio URL with the venv yt-dlp and fetch a >1MiB byte range, the
# exact request shape that broke. On failure it upgrades yt-dlp (the venv
# console script is spawned per call, so an upgrade applies to the running
# backend immediately, no restart) and re-probes. If the upgrade doesn't fix
# it, the log line says manual intervention is needed.
set -uo pipefail

VENV="/Users/chato/Desktop/Audra/backend/.venv"
LOG="/tmp/audra-playback-probe.log"
UV="/opt/homebrew/bin/uv"
# Canonical, permanently-available long video (>1MiB of audio at 130kbps).
PROBE_VIDEO="dQw4w9WgXcQ"
FORMAT="bestaudio[acodec^=mp4a][abr>=100]/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$LOG"; }

probe() {
  local url
  url=$("$VENV/bin/yt-dlp" --no-warnings --quiet --no-playlist \
      --socket-timeout 15 --retries 2 -f "$FORMAT" -j \
      "https://www.youtube.com/watch?v=$PROBE_VIDEO" 2>/dev/null \
    | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["url"])' 2>/dev/null)
  [[ -n "$url" ]] || return 1
  # >1MiB bounded range: the request shape that failed during the outage.
  curl -sf -m 25 -o /dev/null -H "Range: bytes=1048576-1572863" "$url"
}

if probe; then
  exit 0
fi

log "playback probe FAILED (yt-dlp $("$VENV/bin/yt-dlp" --version 2>/dev/null)) — attempting self-heal via yt-dlp upgrade"
if "$UV" pip install --python "$VENV/bin/python" --upgrade yt-dlp >> "$LOG" 2>&1; then
  log "yt-dlp upgraded to $("$VENV/bin/yt-dlp" --version 2>/dev/null)"
else
  log "yt-dlp upgrade FAILED — check network/uv"
fi

if probe; then
  log "playback probe OK after upgrade — self-healed, no action needed"
else
  log "playback probe STILL FAILING after upgrade — manual intervention needed (see backend stream upstream errors)"
fi
