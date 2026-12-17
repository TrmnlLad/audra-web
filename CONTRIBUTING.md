# Audra

A self-hosted music streaming web app. Search and browse a full music catalog,
build playlists, like songs, and play them in a fast, installable web app
(PWA) with synced lyrics, a live audio visualizer, and multi-device playback:
start a song on your phone and move it to your laptop mid-track.

- **Frontend:** React 19 + TypeScript + Vite + Tailwind, installable as a PWA
  (works on iOS/Android home screens and desktop).
- **Backend:** Python + FastAPI + SQLAlchemy on SQLite.
- **Catalog:** Spotify metadata (search, albums, artists, playlists, home feed).
- **Audio:** resolved per track from YouTube via `yt-dlp` and streamed through
  the backend.

---

## ⚠️ How this repository relates to the live production server

Read this before changing anything. **Merging to `main` deploys to the live
site automatically.**

```
 your branch ──push──▶ Pull request ──▶ CI (GitHub Actions)
                                          backend: import + pytest
                                          frontend: tests, type check, lint, build
                           │
                     review + merge
                           ▼
                         main ──▶ CI again on the merged commit
                           │
          prod deploy agent (on the production machine, checks every minute)
            1. main must fast-forward what production runs
            2. CI must be green on that exact commit
            3. tests re-run on the prod machine in a staging copy
            4. deploy → health check → automatic rollback if unhealthy
            5. result posted on the commit as  deploy/production ✓ / ✗
                           ▼
                     live site (usually within ~2–5 minutes of merging)
```

1. **Every push to a pull request runs CI** on GitHub's servers. Nothing from a
   PR runs on the production machine, and nothing is deployed until it's merged.
2. **Every merge to `main` goes live** once the checks above pass. There is no
   separate release step, so only merge what's ready for real users.
3. **Work on a branch and open a pull request.** Don't push straight to
   `main`. A red CI check means the PR must not be merged.
4. **What a deploy does to the live site:**
   - The backend restarts **only if `backend/` changed**. If someone is
     listening, the restart waits for a quiet moment, up to 15 minutes. A
     restart takes a few seconds.
   - The frontend is rebuilt **only if `frontend/` changed**. The new build is
     swapped in all at once, and open apps switch to it the next time they're
     idle; they never interrupt a song.
   - Changes to `deploy/` (the services themselves) are **not** applied
     automatically. The owner reinstalls them by hand.
   - If the health check fails, the previous version is restored
     automatically and the commit shows `deploy/production` ✗.
5. **Database changes must be additive.** Production data is never in this
   repo, and a rollback puts old code back on the *same* database.
   - Add tables and columns; never drop or rename them in the same change that
     stops using them.
   - Schema changes go in `backend/app/main.py` startup migrations and must be
     safe to run more than once.
6. **Your local copy is fully separate from production.** Its own empty
   database, its own accounts, its own Spotify/YouTube traffic from your IP.
   Don't point load tests, scrapers or API experiments at the production
   domain; real people use it.
7. **Some files contain production-specific values:**
   - `deploy/*` (paths, service names, the deploy agent's config);
   - `frontend/vite.config.ts` → `allowedHosts`.

   Change them for your own setup if you need to, but don't include those
   edits in pull requests.
8. **Never commit secrets or data.** `.gitignore` excludes `credentials.json`,
   `*.db*`, `.env*`, backups and logs. Keep it that way. If you commit a secret
   by accident, tell the owner immediately; deleting it in a later commit
   doesn't remove it from history.

**For the owner:**

- **Pause deploys:** `touch ~/.audra-deploy/PAUSED`. Remove the file to
  resume.
- **Log:** `/tmp/audra-deploy.log`.
- **Retry a failed commit:**
  `python3.14 ~/.audra-deploy/deployer.py --retry`.
- **Preview without changing anything:**
  `python3.14 ~/.audra-deploy/deployer.py --dry-run`.
- **Local edits block deploys.** The agent never overwrites uncommitted edits
  in the production folder. Commit and push them, or discard them, and the
  next cycle continues.

---

## Requirements

| Tool | Version | Notes |
|---|---|---|
| **Python** | 3.14 | For the backend. Production runs and tests on 3.14; older versions are untested. |
| **Node.js** | 20+ (production runs 24) | npm 10+. For building and serving the frontend. |
| **ffmpeg** | any recent | Recommended; install it on `PATH`. Some audio paths use it. |
| **Git** | any | |
| **OS** | macOS or Linux | Production runs on macOS; the `deploy/` scripts are macOS (`launchd`). On Linux use `systemd` (see below). Windows via WSL2 should work but is untested. |

**Python packages:** see `backend/requirements.txt`: FastAPI, Uvicorn,
SQLAlchemy, Pydantic, httpx, cryptography, and **yt-dlp ≥ 2026.12.12**.
yt-dlp must live **inside the backend's virtual environment**; the backend
calls it from there.

**Frontend packages:** see `frontend/package.json`: React, React DOM, axios,
lucide-react, clsx, tailwind-merge, plus Vite/TypeScript/Tailwind for the
build.

**Accounts:**

- **Spotify:** search, browse, and the home feed use Spotify's catalog.
  At least one profile on *your* instance needs to connect a Spotify account
  (in the app: **Settings → Spotify**). Other profiles on that instance then
  share that connection for browsing. A free account works for metadata.
  Sharing covers catalog reads only. Each profile's home feed is its own:
  a new profile sees Spotify's logged-out home, and personal rows are built
  from that profile's own likes and plays, never from the connected account's
  listening (`backend/app/services/home_feed.py`).
- **YouTube:** no account needed.

You are responsible for using Spotify and YouTube in line with their terms of
service and the laws where you host this.

---

## Quick start (local development)

```bash
git clone https://github.com/TrmnlLad/audra-web.git
cd audra-web
```

### 1. Backend

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install pytest        # for the test suite

# Required outside of throwaway local testing: see "Configuration".
export AUDRA_ENCRYPTION_KEY="$(python3 -c 'import os,base64;print(base64.b64encode(os.urandom(32)).decode())')"

uvicorn app.main:app --host 127.0.0.1 --port 8234 --reload
```

- On first start the backend creates `backend/audra.db` (SQLite) with all
  tables. There are no migrations to run.
- Health check: `curl http://127.0.0.1:8234/api/health` should return 200.

### 2. Frontend

In a second terminal:

```bash
cd frontend
npm install
npm run dev
```

- Open **http://localhost:5173**. The dev server forwards `/api` to the backend
  on port 8234, so both must be running.
- Create a profile, then connect Spotify in Settings so search works.
- The dev server listens on your LAN too, so phones on the same Wi-Fi can open
  `http://<your-computer's-ip>:5173`.

### 3. Tests and checks

Run these before opening a pull request. All must pass.

```bash
# Backend (from backend/, venv active)
python -m pytest -q

# Frontend (from frontend/)
npm test          # unit tests (Node's built-in runner)
npx tsc -b        # type check
npm run lint      # oxlint; don't add new warnings
npm run build     # production build must succeed
```

---

## Configuration

All configuration is through environment variables on the **backend**.

| Variable | Default | What it does |
|---|---|---|
| `AUDRA_ENCRYPTION_KEY` | built-in dev key | Base64 of **32 random bytes**. Encrypts stored Spotify session cookies. **Set it on any instance that holds real accounts.** The built-in fallback is in the source code, so it protects nothing. Generate one with the command in Quick start and keep it secret. If you change it later, stored Spotify connections can't be decrypted and must be reconnected. |
| `AUDRA_YT_FASTPATH` | `1` | `0` disables the fast YouTube lookup path and uses only `yt-dlp`. That's slower to start tracks but useful for debugging. |
| `AUDRA_YTDLP_INPROC` | `1` | `0` runs `yt-dlp` as a separate process per call instead of in-process. |
| `AUDRA_SPOTIFY_AUDIO_RELAY_PROFILE_ID` | *(unset)* | Advanced: pins which connected profile is used first for shared Spotify requests. |

Data lives in `backend/audra.db` (plus `-wal`/`-shm` files while running). Back
it up by copying it while the backend is stopped.

---

## Hosting your own instance

The production shape: the backend and a static frontend server run on one
machine, bound to `127.0.0.1`, and a tunnel or reverse proxy puts them on a
public HTTPS domain. HTTPS is required for installing the app (PWA) and for
the service worker.

### 1. Build and serve the frontend

```bash
cd frontend
npm ci
npm run build          # outputs frontend/dist/
npx vite preview --host 127.0.0.1 --port 4173
```

`vite preview` serves `dist/` and forwards `/api` to the backend on
`127.0.0.1:8234`. Add your domain to `preview.allowedHosts` in
`frontend/vite.config.ts` first.

Alternatively, serve `frontend/dist/` with any static web server (nginx,
Caddy) and reverse-proxy `/api/` to `http://127.0.0.1:8234`. If you do:

- Streaming needs `Range` requests passed through untouched.
- Turn off response buffering for `/api/stream/` and `/api/devices/`. Device
  sync uses long-polling of up to 25 s, so proxy read timeouts must be
  **≥ 60 s**.
- Serve `index.html`, `sw.js`, and `build.json` with `Cache-Control: no-cache`
  so clients pick up new builds.

### 2. Run the backend as a service

```bash
cd backend
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8234
```

Run it as a single process (one Uvicorn worker). Several features keep
in-memory state: device sync wake-ups, resolve jobs, caches.

**macOS (launchd):** `deploy/install-services.sh` installs four services:

- the backend on `:8234`;
- the frontend preview on `:4173`;
- a health watchdog that restarts the backend if `/api/health` stops
  answering;
- a daily playback probe that upgrades `yt-dlp` if YouTube breaks it.

**Edit the paths in `deploy/*.sh` and `deploy/*.plist` first.** Logs go to
`/tmp/audra-*.log`.

**Linux (systemd):** an equivalent unit:

```ini
[Unit]
Description=Audra backend
After=network-online.target

[Service]
WorkingDirectory=/opt/audra/backend
Environment=AUDRA_ENCRYPTION_KEY=<your key>
ExecStart=/opt/audra/backend/.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8234
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Make a second unit for the frontend (`npx vite preview …`), or use nginx or
Caddy as above.

### 3. Put it on the internet

Pick one:

- **Cloudflare Tunnel** (what production uses; no open ports needed): point a
  hostname at `http://127.0.0.1:4173`. Quick test without a domain:
  `cloudflared tunnel --url http://127.0.0.1:4173`. `*.trycloudflare.com` is
  already in `allowedHosts`.
- **Reverse proxy with HTTPS** (Caddy or nginx with Let's Encrypt) on a server
  or VPS.

Keep the backend on `127.0.0.1`; only the frontend server or proxy should be
reachable from outside.

### 4. Keep it healthy

- **yt-dlp:** YouTube changes often, and a stale yt-dlp is the most common
  reason playback stops. Upgrade regularly:
  `backend/.venv/bin/pip install -U yt-dlp` (no restart needed). The macOS
  playback probe does this automatically.
- **Deploying an update:** pull, run the tests, restart the backend, then
  `npm run build` in `frontend/`. Open apps reload onto the new build by
  themselves once they're idle; they never interrupt a song.
- **Security:** set `AUDRA_ENCRYPTION_KEY`. Keep the backend bound to
  localhost, and keep `audra.db` and any `credentials.json` out of backups you
  share.

---

## Project layout

```
backend/
  app/
    main.py            app startup, table creation, one-off schema migrations
    routers/           HTTP API (catalog, stream, library, devices, auth, …)
    services/          Spotify catalog, YouTube resolution (yt-dlp), streaming,
                       lyrics, playback resolver, caches
    models.py          SQLAlchemy tables
    schemas.py         API request/response models
  tests/               pytest suite
  requirements.txt
frontend/
  src/
    api/               typed API client
    components/        UI (player, library, search, mobile, visualizer, …)
    contexts/          player, playback, devices, profile state
    lib/               audio graph, liquid-glass rendering, helpers
  public/              PWA manifest, icons, service worker
  tests/               unit tests (node --test)
deploy/                macOS launchd services and health/playback probes
```

---

## Contributing

1. Create a branch off `main`: `git checkout -b fix/short-description`.
2. Keep changes focused. Match the surrounding code's style and comment
   density.
3. Run every check in **Tests and checks**. Add tests for bug fixes and new
   behaviour.
4. Push your branch and open a pull request. CI runs automatically. Say what
   changed, why, and how you tested it (for UI changes include the browser or
   device).
5. The owner reviews and merges. **Merging deploys to production
   automatically** (see the top of this file). Check the commit's
   `deploy/production` status afterwards.

This is a private repository. Don't share the code or access outside the
agreement you have with the owner.
