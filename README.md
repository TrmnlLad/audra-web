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

Read this before changing anything.

1. **This repo is a copy of the production code, not a connection to it.**
   Production runs on the owner's Mac from a local working tree. GitHub is not
   wired to it: there is no CI/CD, no deploy hook, no auto-pull. Pushing,
   merging, or opening a pull request here **does not change the live site**.
2. **Changes reach production only when the owner ships them.** The owner
   pulls `main` into the production tree, runs the tests, restarts the backend,
   and rebuilds the frontend. Treat `main` as "what will ship on the next
   deploy": anything merged there will eventually run for real users.
3. **Work on a branch and open a pull request.** Don't push straight to
   `main`. The owner reviews, merges, and deploys.
4. **Your copy is fully separate from production.**
   - It creates its own empty database. No production users, playlists,
     listening history, or credentials are in this repo, and your instance
     can't see them.
   - Accounts you create locally exist only on your machine.
   - Your instance makes its own requests to Spotify and YouTube from your own
     IP address. It doesn't share production's sessions or rate limits.
5. **Don't point tools at the production domain.** No load tests, scrapers, or
   API experiments against the live site. Real people use it. Test against
   your own instance.
6. **Some files contain production-specific values you'll need to change:**
   - `deploy/*.sh` and `deploy/*.plist`: absolute paths (`/Users/…/Audra`) and
     macOS service names.
   - `frontend/vite.config.ts`: `allowedHosts` lists the production domain. Add
     your own domain, or it will be refused.
   - Changing these for your own setup is fine. Just don't include those edits
     in pull requests.
7. **Never commit secrets or data.** `.gitignore` already excludes
   `credentials.json`, `*.db` / `*.db-wal` / `*.db-shm`, `.env*`, backups, and
   logs. Keep it that way. If you ever commit a secret by accident, tell the
   owner immediately; deleting the file in a later commit doesn't remove it
   from history.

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
SQLAlchemy, Pydantic, httpx, cryptography, and **yt-dlp ≥ 2026.8.19**.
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
4. Push your branch and open a pull request. Say what changed, why, and how
   you tested it (for UI changes include the browser or device).
5. The owner reviews, merges, and deploys to production. See the production
   section at the top.

This is a private repository. Don't share the code or access outside the
agreement you have with the owner.
