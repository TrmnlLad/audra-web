#!/bin/zsh
# Kill and relaunch Audra backend if /api/health stops responding (thread-pool hang).
set -euo pipefail
LABEL="gui/$(id -u)/com.audra.backend"
FAILS=0
while true; do
  if curl -sf -m 5 http://127.0.0.1:8234/api/health >/dev/null 2>&1; then
    FAILS=0
  else
    FAILS=$((FAILS + 1))
    if (( FAILS >= 3 )); then
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) audra backend unhealthy — restarting" >> /tmp/audra-health-watch.log
      launchctl kickstart -k "$LABEL" 2>/dev/null || true
      FAILS=0
      sleep 15
    fi
  fi
  sleep 30
done
