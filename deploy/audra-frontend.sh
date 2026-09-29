#!/bin/zsh
set -euo pipefail
ROOT="/Users/chato/Desktop/Audra"
cd "$ROOT/frontend"
# Skip rebuild on reboot so the site is back in seconds; set AUDRA_FORCE_BUILD=1 to rebuild.
if [[ ! -f dist/index.html ]] || [[ "${AUDRA_FORCE_BUILD:-}" == "1" ]]; then
  npm run build --silent
fi
exec npx vite preview --host 127.0.0.1 --port 4173
