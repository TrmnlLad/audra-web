# BRIEF: Physics-Driven Audio Visualizers for Audra

You are building a **GPU-accelerated, physics-simulated audio visualizer system** for
Audra — a production React 19 music streaming PWA running live on the owner's machine
and served over a Cloudflare tunnel. Real users, real traffic, real playback. Nothing
you ship may degrade audio.

Read `ARCHITECTURE.md` in the repo root first. It is current and accurate.

Your mandate: make something that looks like it belongs in a flagship music app —
where the motion is *physically simulated*, not keyframed, and locks to the music so
tightly it feels like the audio is causing the geometry rather than decorating it.

---

## 1. Stack and ground truth

| | |
|---|---|
| Frontend | React **19.2**, Vite **8.1**, TypeScript ~6.0 **strict**, Tailwind **3.4** |
| Root | `/Users/chato/Desktop/Audra/frontend` |
| Alias | `@` → `./src` |
| Lint | `oxlint` (`npm run lint`) |
| Serving | prod build in `dist/`, served by `vite preview` on `:4173` |
| No | react-router, Redux, react-query, existing code-splitting |

**Verify with:**
```bash
cd frontend && npx tsc -b && npm run lint && npm run build
```

**Deploy** (the launchd wrapper deliberately skips rebuilds, so build explicitly):
```bash
cd frontend && npm run build
launchctl kickstart -k gui/$(id -u)/com.audra.frontend
```

---

## 2. Where the audio lives

`src/contexts/PlayerContext.tsx` (~594 lines) owns a **single `HTMLAudioElement`**,
created once in a `useEffect` (~line 348) and alive for the app's lifetime.

`usePlayer()` exposes: `current: Track | null`, `isPlaying`, `loading`, `elapsed`,
`duration`, `volume` (0–100), `source: 'youtube' | 'preview' | 'spotify' | null`,
`queue`, plus `playTracks / playTrack / toggle / next / prev / seek / setVolume`.

The element is **not** currently exposed. You will need to expose it — a
`audioElementRef` on the context, or a dedicated `useAudioAnalyser()` hook that
PlayerContext feeds. Keep the change additive; do not restructure the player.

### 2.1 The `MediaElementAudioSourceNode` rules — read twice

```ts
// createMediaElementSource() may be called ONCE per element, ever.
// Calling it twice throws InvalidStateError.
// Once called, ALL audio routes through the graph — if you do not connect to
// ctx.destination, playback goes SILENT with no error.
const ctx = new AudioContext()
const src = ctx.createMediaElementSource(audioEl)   // once, store in a ref
const analyser = ctx.createAnalyser()
src.connect(analyser)
analyser.connect(ctx.destination)                    // NON-NEGOTIABLE
```

Under React 19 StrictMode double-invocation in dev, a naive effect will call this
twice and throw. Guard with a module-level or ref-held singleton.

`AudioContext` starts **suspended** and must be `resume()`d from a user gesture. The
app already has gesture entry points (play button, the mobile `TapSurface`). Hook
resume there — do not spam `resume()` in a rAF loop.

---

## 3. ✅ The CORS landmine — already solved for you, do not undo it

`AnalyserNode` returns **all zeros, silently, with no error** when the media element's
stream is CORS-tainted. This would have been the single biggest time sink in this task,
so it has been fixed ahead of you.

**Background.** `PlayerContext.loadIndex` plays `track.preview` **first** for instant
~0 ms audio, then swaps to the full stream in the background at the preview's playhead.
Preview MP3s live on `cdnt-preview.dzcdn.net` and `p.scdn.co` — cross-origin. So the
opening seconds of nearly every track used to be un-analysable, which would have given
you a visualizer that is dead on track start and mysteriously wakes up a few seconds
later.

**What now exists (already shipped and verified in prod):**

| Phase | URL | Origin | Analyser |
|---|---|---|---|
| Preview | `/api/preview?url=<encoded>` | **same-origin** | ✅ |
| Full stream | `/api/stream/{id}` | **same-origin** | ✅ |

- `backend/app/routers/catalog.py` → `GET /api/preview` — Range-aware passthrough with
  a strict CDN host allowlist (it takes a caller-supplied URL and the app is reachable
  over a public tunnel, so anything else would be an open proxy / SSRF hole). Returns
  `Cache-Control: public, max-age=3600` — preview bytes are static, so replays are free.
- `frontend/src/api/catalog.ts` → `previewUrl(preview)` rewrites a CDN URL to the
  proxied path; pass-through for anything already same-origin.
- `PlayerContext` uses it at the single preview assignment site.

**The whole playback path is now same-origin and analysable, start to finish.** You do
**not** need `crossOrigin` on the audio element, and you should **not** add it — the
element is same-origin, so the attribute buys nothing and risks breaking loads.

**Do not** revert `PlayerContext` to assigning `track.preview` directly, and **do not**
add CDN hosts to the allowlist without checking they are actually preview CDNs.

Still verify before shipping: a `getByteFrequencyData` array that is uniformly zero
while audio is audible is the signature of a tainted graph. If you ever see it, you
have reintroduced a cross-origin source.

---

## 4. Build a real DSP layer, not `getByteFrequencyData` straight into a shader

This is the difference between "reacts to music" and "feels *inevitable*." Build
`src/lib/audio/` as a reusable analysis module, framework-agnostic and unit-testable.

**Required signals:**

1. **Log-spaced bands.** FFT bins are linear; hearing is logarithmic. Map to 24–64
   bands across ~30 Hz–16 kHz with constant-Q spacing. Never render raw bins.
2. **Envelope followers, per band.** Fast attack / slow release
   (`attack ≈ 5–20 ms`, `release ≈ 120–400 ms`). This alone is most of the
   "satisfying" feel — raw values jitter, envelopes punch and bloom.
3. **Frame-rate-independent smoothing.** Use `dt`, not a fixed alpha:
   `y += (x - y) * (1 - Math.exp(-dt / tau))`. A 120 Hz display must not animate
   twice as fast as 60 Hz.
4. **Onset / beat detection via spectral flux** — positive-rectified bin-to-bin
   difference, summed, then adaptive-median thresholded. Amplitude thresholds are not
   good enough; they miss beats in compressed masters.
5. **BPM estimate + phase.** Autocorrelate the flux signal. Expose a `beatPhase`
   (0→1 sawtooth) so simulations can anticipate the next beat rather than only react —
   anticipation is what makes it feel locked in.
6. **Spectral centroid** ("brightness") and **RMS loudness** — drive colour temperature
   and global energy respectively.
7. **Band groups**: `sub` (20–60), `bass` (60–250), `lowMid` (250–500), `mid`
   (500–2k), `presence` (2k–6k), `air` (6k–16k). Physics forces map to these.
8. **Auto-gain / normalisation.** A quiet track must not produce a dead visualizer.
   Track a rolling loudness percentile and normalise, with a slow time constant.

Expose one object per frame, e.g.
`{ bands: Float32Array, groups: {...}, flux, isOnset, bpm, beatPhase, centroid, rms, dt }`.

Run analysis in a **single rAF loop** shared by all visualizers. Never one per
component. Consider an `AudioWorklet` if you need sample-accurate onsets.

---

## 5. Rendering: capability ladder, mandatory

Feature-detect and degrade. The owner runs macOS/Safari and an installed iOS PWA;
WebGPU availability is not guaranteed.

```
WebGPU (navigator.gpu)  →  WebGL2  →  Canvas2D  →  static CSS gradient
```

Three.js is acceptable (it has a WebGPU renderer), as is raw WebGL2 or a thin custom
WebGPU layer. Justify your choice.

**Bundle discipline:** the current JS bundle is ~382 KB (117 KB gzip) and the app has
**zero code-splitting** — every view ships in the main chunk. Three.js would roughly
double first load. The visualizer **must** be lazy-loaded via `React.lazy` +
`Suspense` (or dynamic `import()`), so users who never open it never download it.
Report before/after bundle sizes.

---

## 6. Physics — simulate, don't animate

"Physics-based" means an integrator advancing state under forces, with the audio
injecting energy. No CSS keyframes pretending to be physics. Pick 2–3 and make them
exceptional rather than shipping six mediocre ones.

**Strong candidates:**

- **Cymatics / Chladni plates** — *the* physically honest choice: standing-wave modes
  on a vibrating plate, nodal lines from `cos(nπx)cos(mπy) − cos(mπx)cos(nπy)`, with
  `n,m` driven by dominant frequency and particles migrating to nodes. Sand-on-steel,
  literally what sound does to matter.
- **GPU particle field + curl-noise advection** — 10⁵–10⁶ particles in ping-pong
  textures / storage buffers. Bass = radial impulse, air = turbulence scale, onsets =
  divergence bursts. Verlet or semi-implicit Euler.
- **SPH / position-based fluid** — a metaball fluid whose surface tension and viscosity
  ride the low end. Expensive; gorgeous.
- **Spring-mass lattice / cloth** — a mesh where each vertex is a damped oscillator
  tuned to a frequency band. Bass ripples propagate as real waves. Cheap, extremely
  satisfying, superb on mobile.
- **Boids with audio-driven cohesion** — flocking whose separation/alignment weights
  track spectral centroid; onsets scatter the flock, then it re-coheres.
- **N-body / gravitational orbits** — masses at band centroids, trails via feedback
  buffer.
- **Wave equation on a 2D grid** — finite-difference `∂²u/∂t² = c²∇²u`, audio injected
  as source terms. Real propagating wavefronts, reflection, interference.

**Requirements regardless of choice:**
- Fixed-timestep accumulator for the integrator (decouple simulation from render rate);
  clamp `dt` so a background tab doesn't explode the sim on return.
- Energy must **dissipate** — damping everywhere, or it blows up within a minute.
  Test with 10 minutes of continuous playback.
- Motion continues *between* beats. Something that only twitches on onsets looks cheap.

---

## 7. Where it mounts

### Mobile — `src/components/mobile/NowPlayingScreen.tsx`
Full-screen overlay (`z-50`), opened by tapping the `MiniPlayer`. This is the hero
surface: the visualizer should sit behind/around the album art and own the screen.
Respect the safe-area insets and the visual-viewport lock (`.mobile-shell`,
`useMobileViewport`) — see ARCHITECTURE.md §6.3. Do not break scroll or tap handling;
`TapSurface` uses a 10px movement threshold and pointer capture.

### Desktop — two options, do at least one
1. **`src/components/rightpanel/RightPanel.tsx`** — the "now playing" context column
   (280–360px). An always-on ambient visualizer here is high-value: it's visible during
   normal use.
2. **Fullscreen mode — the best hook in the codebase.** `PlayerBar.tsx` (~lines
   159–189) already renders **inert** buttons for Fullscreen / Now-playing-view / PiP
   with **no `onClick` handlers**. Wire the fullscreen button to a full-viewport
   visualizer overlay. The affordance already exists and currently does nothing.

Also consider a subtle reactive treatment in `PlayerBar` itself (a progress bar that
breathes with the low end) — restraint here reads as polish.

---

## 8. Design language — match the app, don't fight it

Tokens live in `frontend/tailwind.config.ts`:

```
base #000000   panel #121212   surface #181818   elevated #1f1f1f
content #ffffff  subdued #a7a7a7  muted #6a6a6a
accent #1db954 (hover #1ed760)   tint #5a3a8e   liked #4f1fd6
font: Plus Jakarta Sans
```

Near-black surfaces, green accent, purple tint. **Album-art-derived palettes are
encouraged** — extract 2–3 dominant colours and drive the simulation's colour field,
so each track feels distinct.

> **CORS gotcha #2:** cover art is cross-origin (`i.scdn.co`, `image-cdn-ak.spotifycdn.com`,
> `cdn-images.dzcdn.net`). Canvas pixel readback requires `crossOrigin="anonymous"` on
> the image **and** the CDN's CORS headers. Worse: `public/sw.js` (~lines 94–112) caches
> cross-origin images **cache-first, including opaque responses** — an opaque cached
> response taints the canvas even if the network response would not have. Fetch palette
> source images with explicit CORS mode, or extract server-side. Verify on a **cold and
> a warm** service-worker cache.

Aesthetic target: restrained and expensive. Deep blacks, bloom, film grain, subtle
chromatic aberration, real depth of field. Avoid rainbow hue-cycling and the classic
"bar spectrum" — unless you make bars so good they transcend the cliché.

---

## 9. Performance budget — non-negotiable

- **60 fps** desktop; **≥50 fps** on an iPhone PWA. Instrument and report.
- **Stop the rAF loop when hidden.** `document.hidden` / `visibilitychange` → pause
  render *and* simulation. PlayerContext already has a `visibilitychange` handler for
  playback recovery — coexist, don't clobber it.
- Pause when the visualizer is off-screen (e.g. NowPlayingScreen closed).
- Cap `devicePixelRatio` (≈2) and offer a resolution scale.
- **Thermal/battery:** an iOS PWA that cooks the phone is a failure. Add a quality
  tier (auto-detected + user-overridable) and degrade particle counts under load.
- Zero allocations in the hot loop — no `new`/array literals per frame.
- Dispose all GPU resources on unmount. Verify no context leak after opening/closing
  the visualizer 50 times.

---

## 10. Do not break these

Violating any of these is a failed change.

1. **Audio is sacred.** If the visualizer throws, audio must keep playing. There is
   **no React error boundary anywhere in this app** (ARCHITECTURE.md §9, R4), and the
   audio element lives inside `PlayerProvider` — an unhandled render error unmounts the
   provider and **kills playback**. Ship a dedicated error boundary around the
   visualizer that fails to a static gradient. This is mandatory, not optional.
2. **Never call `createMediaElementSource` more than once** on the element, and always
   terminate the graph at `ctx.destination`.
3. **Do not touch the generation-counter logic** in PlayerContext (`playGenerationRef`,
   `activeAudioGenerationRef`, `isCurrentGeneration()`). Every audio event handler is
   guarded by it; it is the defence against rapid-track-switch races.
4. **Do not intercept `/api/*` in the service worker.** Range requests and seeking
   depend on it (`public/sw.js` line ~55). If you touch `sw.js`, bump `VERSION` or
   installed PWAs keep the old shell.
5. **Preserve iOS behaviour:** `playsinline`, `navigator.audioSession.type = 'playback'`,
   and the rule that iOS ignores `HTMLAudioElement.volume` (see
   `src/lib/mediaCapabilities.ts`).
6. **Respect `prefers-reduced-motion`** — calm, low-amplitude variant; never fully
   static (that reads as broken), never vestibular-triggering.
7. **Strict TS, no `any`.** Match existing conventions; snake_case API fields are
   mirrored 1:1 from the backend with no mapping layer.
8. Do not restructure PlayerContext, the routing (`View` union in `src/types/index.ts`),
   or the responsive split.

---

## 11. Deliverables

1. `src/lib/audio/` — analyser + DSP, framework-agnostic, with unit tests for the pure
   maths (log band mapping, envelope followers, flux/onset, BPM).
2. `src/components/visualizer/` — renderer abstraction + 2–3 physics scenes + the error
   boundary + quality tiers.
3. Mobile integration in `NowPlayingScreen`.
4. Desktop integration — `RightPanel` and/or the fullscreen mode off the existing inert
   `PlayerBar` button.
5. A **scene registry** so new simulations are drop-in, and a way to switch scenes.
6. `VISUALIZER.md` documenting: architecture, the audio-graph contract, the CORS
   strategy you chose and why, perf numbers (fps + bundle delta, before/after), the
   capability ladder, and how to add a scene.

## 12. Acceptance criteria

- [ ] `npx tsc -b && npm run lint && npm run build` all clean
- [ ] Analyser proven to receive **non-zero** data on a real stream (not just preview)
- [ ] Preview→full-stream transition is visually seamless (no dead opening seconds)
- [ ] Audio unaffected: play / pause / seek / next / prev / volume / Media Session /
      lock-screen controls all still work
- [ ] Deliberately throw inside a scene → audio keeps playing, fallback renders
- [ ] 10 minutes continuous playback: no drift, no energy blow-up, no leak
- [ ] Backgrounding the tab/app stops the loop; returning resumes cleanly
- [ ] Works on desktop Safari/Chrome **and** the installed iOS PWA
- [ ] `prefers-reduced-motion` honoured
- [ ] Initial bundle unchanged for users who never open the visualizer (lazy-loaded)

---

## 13. Working notes

The owner runs this in production on their own machine. Before restarting services or
changing anything backend-side, say so. Frontend rebuilds are safe; remember the
launchd wrapper skips the build, so `npm run build` explicitly, then kickstart.

There is **no git in this repo**. A full snapshot exists at `backupcopyprod/` — do not
modify or delete it. Given no version control, prefer additive new files over rewriting
existing ones, and keep changes to `PlayerContext.tsx` minimal and surgical.

Go make something people screenshot.
