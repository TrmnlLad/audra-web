#!/bin/zsh
set -euo pipefail
ROOT="/Users/chato/Desktop/Audra"
cd "$ROOT/backend"
exec ./.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8234
