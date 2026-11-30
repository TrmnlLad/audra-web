# Audra

A self-hosted music streaming web app with **Spotify Connect-style multi-device playback**: start a song on your phone, move it to your laptop mid-track, and control either from the other. Installable as a PWA on iOS, Android and desktop.

![Audra home screen](docs/screenshots/home.jpg)

**In production use:** 20 profiles on 34 devices, 5,600+ listening sessions.

## Highlights

- **Cross-device playback.** Devices send heartbeats with their playback state and up-next queue; any device can take over, pause or skip on another. Monotonic command IDs, ack deadlines for sleeping devices, and newest-tap-wins rules keep rapid switching from racing.
- **Fast first audio.** A fast-start stream is stitched onto the full stream, and concurrent resolutions of the same track are de-duplicated into shared jobs with priority tiers.
- **Real queue.** Add to queue and Play next, with a live queue view that updates on every screen and across devices.
- **Synced lyrics and visuals.** Time-synced lyrics with per-track offset nudging, a WebGL audio visualizer, and a layered "liquid glass" UI.
- **Profiles.** PIN-protected profiles, each with its own library (liked songs, playlists, saved albums, recently played) and personalized home feed.
- **Ships itself.** Every merge to `main` is tested in CI, re-tested on the server, deployed, health-checked and rolled back automatically if unhealthy.

## Architecture

```mermaid
flowchart LR
  subgraph Clients["Clients (PWA)"]
    P[Phone]
    L[Laptop]
    T[Tablet]
  end

  CF[Cloudflare Tunnel<br/>HTTPS]

  subgraph Server["Home server (macOS)"]
    W[Vite preview<br/>static bundle + /api proxy]
    API[FastAPI backend]
    DB[(SQLite<br/>SQLAlchemy)]
    DEV[Device hub<br/>heartbeats, commands, queues]
    RES[Playback resolver<br/>shared jobs, priority tiers]
    CACHE[(Stream + lyrics cache)]
  end

  CAT[Catalog metadata]
  AUD[Audio providers]

  P & L & T -->|HTTPS| CF --> W --> API
  API --> DB
  API --> DEV
  API --> RES --> CACHE
  RES --> AUD
  API --> CAT
  DEV -. "playback commands<br/>(polled with ack deadlines)" .-> P & L & T
```

```mermaid
flowchart LR
  PR[Pull request] --> CI["GitHub Actions<br/>pytest, node:test, tsc, oxlint, build"]
  CI --> M[Merge to main]
  M --> AG[Deploy agent on server<br/>polls every 60 s]
  AG --> ST[Re-test in staging copy]
  ST --> D[Deploy + health check]
  D -->|unhealthy| RB[Automatic rollback]
  D --> S[Commit status<br/>deploy/production]
```

## Tech stack

| Layer | Tools |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind CSS, Web Audio, WebGL, PWA (service worker) |
| Backend | Python, FastAPI, SQLAlchemy, Pydantic, SQLite, httpx |
| Testing | pytest (350+ tests), node:test (230+ tests), TypeScript, oxlint |
| Infra | GitHub Actions, pull-based deploy agent (launchd), Cloudflare Tunnel |

## Run it locally

```bash
# backend
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --port 8234 --reload

# frontend (new terminal)
cd frontend
npm install
npm run dev
```

More detail (configuration, self-hosting, deploy pipeline, contribution rules) is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Project layout

```
backend/app/
  routers/    auth, profiles, catalog, library, devices, listening, hls
  services/   playback resolver, catalog clients, lyrics, home feed, caching
  models.py   SQLAlchemy models (profiles, library, devices, listen sessions)
frontend/src/
  contexts/   PlayerContext, DeviceContext (cross-device state)
  components/ player, queue, lyrics, visualizer, sidebar, mobile UI
deploy/       deploy agent and service definitions
```

## Note

A personal project built for learning. It is not affiliated with or endorsed by any music service, and it is not intended for redistributing copyrighted content.
