#!/bin/zsh
# Install Audra launchd services (backend :8234, frontend preview :4173).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$HOME/bin"
cp "$ROOT/audra-backend.sh" "$HOME/bin/audra-backend.sh"
cp "$ROOT/audra-frontend.sh" "$HOME/bin/audra-frontend.sh"
cp "$ROOT/audra-health-watch.sh" "$HOME/bin/audra-health-watch.sh"
cp "$ROOT/audra-playback-probe.sh" "$HOME/bin/audra-playback-probe.sh"
chmod +x "$HOME/bin/audra-backend.sh" "$HOME/bin/audra-frontend.sh" \
  "$HOME/bin/audra-health-watch.sh" "$HOME/bin/audra-playback-probe.sh"

for label in com.audra.backend com.audra.frontend com.audra.health-watch com.audra.playback-probe; do
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
done

cp "$ROOT/com.audra.backend.plist" "$AGENTS/"
cp "$ROOT/com.audra.frontend.plist" "$AGENTS/"
cp "$ROOT/com.audra.health-watch.plist" "$AGENTS/"
cp "$ROOT/com.audra.playback-probe.plist" "$AGENTS/"
launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.audra.backend.plist"
launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.audra.frontend.plist"
launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.audra.health-watch.plist"
launchctl bootstrap "gui/$(id -u)" "$AGENTS/com.audra.playback-probe.plist"
echo "Audra services installed. Logs: /tmp/audra-backend.log /tmp/audra-health-watch.log /tmp/audra-playback-probe.log"
