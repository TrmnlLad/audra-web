# Audra — Audio Visualizer

> Companion to `ARCHITECTURE.md`. Covers the analysis layer (`src/lib/audio/`)
> and the renderer (`src/components/visualizer/`) as they exist in the running
> build.

---

## 1. What ships

| | |
|---|---|
| Analysis | `src/lib/audio/` — framework-agnostic DSP, 46 unit tests |
| Renderer | `src/components/visualizer/` — raw WebGL2, no Three.js |
| Scenes | **Ribbon** (default), **Cymatics**, **Orb** |
| Chrome | Pure-CSS Liquid Glass + album-derived ambient backdrop (§12) |
| Surfaces | Mobile now-playing, desktop fullscreen, desktop now-playing panel |
| Loading | Everything heavy behind `React.lazy` |

### Bundle impact

Measured with `npm run build`, gzip via `gzip -c`.

| Chunk | Before | After | Delta |
|---|---|---|---|
| `index.js` (main) | 382,408 / **115,810 gz** | 391,494 / **119,578 gz** | +9,086 / **+3,768 gz** |
| `VisualizerStage.js` (lazy) | — | 74,942 / **24,579 gz** | new |
| `FullscreenVisualizer.js` (lazy) | — | 7,412 / **2,546 gz** | new |
| `index.css` | 66,657 / 11,251 gz | 75,257 / 12,619 gz | +8,600 / +1,368 gz |

The DSP, the WebGL renderer and every scene live in `VisualizerStage.js` and are
downloaded only when a visualizer first mounts. Verified absent from the main
chunk: `getByteFrequencyData`, `transformFeedbackVaryings`, `EXT_color_buffer`,
`createImageBitmap`.

The +3.8 KB gzip in the main chunk is the unavoidable integration surface: the
frame bus, the settings store, the error boundary, the static fallback, the
scene switcher and its icons. It is **not** zero, and the acceptance criterion
asked for zero — see §9.

---

## 2. Audio graph contract

```
<audio> ──> MediaElementAudioSourceNode ──> AnalyserNode ──> ctx.destination
                     │
                     └──> ChannelSplitter ──> analyserL/R ──> gain(0) ──> destination
```

Three rules, all enforced in `src/lib/audio/graph.ts`:

1. **`createMediaElementSource()` runs once per element, ever.** A second call
   throws `InvalidStateError`. Guarded by a module-level `WeakMap`, not a ref,
   because React 19 StrictMode double-invokes effects in dev.

2. **The chain must terminate at `ctx.destination`.** Once the source exists all
   audio routes through the graph; if it does not reach the destination,
   playback goes silent with no error. The destination connection is made before
   anything that can fail, and there is a rescue path that wires the source
   straight through if analyser setup throws.

3. **The context must be running.** A suspended `AudioContext` with a media
   source means silence. Every plausible wake signal resumes it: the element's
   `play`/`playing` events, `visibilitychange`, the context's own `statechange`,
   and the first pointer/key event.

### Gesture gating

The graph is **not built until a user gesture has occurred** (or the element is
already playing, which implies one). `canStartAudioGraph()` enforces this.

This is not a nicety. The desktop panel visualizer mounts on app load, long
before any click. Building the graph then would reroute the element's audio into
a context that cannot be resumed yet — `currentTime` would advance with no
sound. Until the gate opens the engine synthesises frames, so the visualizer
animates rather than sitting frozen.

### The CORS landmine

`AnalyserNode` returns uniform zeros — silently — when the media element is
cross-origin. `ARCHITECTURE.md` already made the whole playback path same-origin
(`/api/preview` and `/api/stream/{id}`), so this is solved upstream and nothing
here adds `crossOrigin` to the element.

The engine still watches for it: if the spectrum reads all-zero for 2.5 s while
the element is playing, it logs a warning and switches to synthesis. `frame.synthetic`
exposes that state, and the dev harness displays it. **Verified `synthetic: false`
against a real Spotify-sourced stream.**

---

## 3. Analysis (`src/lib/audio/`)

One `requestAnimationFrame` loop, shared by every surface via refcount
(`acquireAudioEngine` / `releaseAudioEngine`). One frame object, mutated in
place — the hot loop allocates nothing. The loop stops entirely when the
document is hidden.

### Signals on `AudioFrame`

| Field | Meaning |
|---|---|
| `bands` (64) | Constant-Q log-spaced, per-band normalised, envelope-followed |
| `peaks` | Slow-decaying peak hold per band |
| `groups` | `sub` / `bass` / `lowMid` / `mid` / `presence` / `air` |
| `rms`, `peak`, `level`, `crest` | Loudness, instantaneous peak, pre-gain level, punch |
| `flux`, `onset`, `isOnset` | Full-spectrum spectral flux + adaptive-threshold onset |
| `kick`, `snare`, `hat` (+`is*`) | Per-instrument onsets from band-limited flux |
| `vocal`, `chop`, `isChop`, `tonality` | Pitched mid-range energy and its attacks |
| `lead`, `keys`, `sustain`, `harmonicity` | Played lines vs held chords, separated by character |
| `pitch`, `pitchHz`, `pitchClass`, `pitchConfidence` | Dominant fundamental via Harmonic Product Spectrum |
| `bpm`, `beatPhase`, `tempoConfidence` | Autocorrelated tempo + phase clock |
| `pump` | Sidechain-style recovery envelope, 0 on the beat → 1 between |
| `impact` | Fast-vs-slow energy ratio; spikes on drops |
| `centroid` | Spectral brightness |
| `stereoWidth` | 1 − L/R correlation |
| `energy` | Slow-integrated loudness |
| `wave` | Conditioned time-domain line (see §4) |
| `synthetic` | True when frames are fabricated rather than measured |

### Design decisions worth knowing

**Constant-Q bands, not raw bins.** FFT bins are linear, hearing is logarithmic.
Raw bins cram the bottom two octaves into one bar and leave the top half of the
display permanently dead.

**Per-band normalisation, not one global gain.** Music has ~40 dB less energy at
12 kHz than at 80 Hz. A single gain leaves the treble flat no matter how bright
the track. Each band tracks its own rolling ceiling; the result is blended 68%
toward normalised so the real spectral shape survives.

**Frame-rate-independent smoothing everywhere.** Every time constant is `dt`-based
(`y += (x−y)·(1−e^(−dt/τ))`). A fixed per-frame alpha makes a 120 Hz display
animate at double speed. There is a unit test pinning 30/60/120 Hz to the same
result.

**Onsets by spectral flux, not amplitude.** Modern masters are compressed to
within a few dB of the ceiling, so a kick barely moves the RMS. Flux measures
*change*, which survives compression. The threshold is a rolling median, not a
constant.

**Per-instrument separation.** A single generic onset makes everything react to
everything. Kick (20–130 Hz), snare (180–450 Hz) and hat (6–14 kHz) run separate
detectors on band-limited flux, with cooldowns matched to how fast each can
realistically repeat.

**Pitch by Harmonic Product Spectrum, not loudest peak.** A pitched sound puts
energy at f, 2f, 3f…, so multiplying the spectrum by downsampled copies of
itself reinforces the true fundamental. Taking the loudest bin instead reports
the second harmonic whenever it happens to dominate, which for most real
instruments is often — there is a test pinning exactly that case. The search
starts at 150 Hz: below that the kick wins the product outright on any dance
track, and the "melody" reads as 70 Hz forever.

**Leads and keys separated by character, not band.** A synth lead and a held pad
routinely occupy the same octaves, so a frequency split cannot tell them apart.
`lead` is bright tonal energy with a fast attack; `keys` is sustained polyphonic
tonal energy, where sustain is a dwell timer (how long tonal content has been
continuously held) and polyphony is a spectral peak count. Both had to be
retuned after the first pass saturated on a dense mix and pegged at 1.0.

**Vocals gated on tonality.** A snare and a sung note occupy the same octaves at
the same level, so band energy alone fires on both. What separates them is that
one is harmonic and the other is noise — `spectralPeakiness()` measures the
spread of the dB spectrum as a cheap stand-in for spectral flatness.

**Two bugs the tests caught.** `bestLag` normalised by overlap length, which
cancelled the autocorrelation's natural decay and let a harmonic beat the
fundamental (it locked to 3× the true period). And the auto-gain ceiling left a
−28 dBFS master rendering visibly dead. Both are pinned by tests now.

### Tests

```bash
npm run test:audio     # node --test, no runner, no new dependencies
```

46 tests over the pure maths: band mapping, envelope followers, flux/onset,
tempo autocorrelation, auto-gain, the waveform pipeline and pitch detection. They run under Node
24's native TypeScript type-stripping — deliberate, given this repo has no
version control and a live deployment on the same machine.

---

## 4. Waveform conditioning (`src/lib/audio/waveform.ts`)

What the Ribbon scene draws is **not** the raw waveform. Raw PCM at 60 fps is
visually incoherent — dense, and violently jittery because each frame samples a
different window.

```
PCM ─> peak-preserving decimation ─> temporal EMA ─> Savitzky-Golay
    ─> spring simulation ─> Catmull-Rom subdivision ─> slope/velocity/curvature
```

Each stage earns its place:

- **Peak-preserving decimation.** Averaging a PCM window toward its mean
  destroys transients: the mean of a window containing a kick is close to the
  mean of one without. Taking the extreme keeps the punch.
- **Temporal EMA** (0.84) removes frame-to-frame jitter. Single biggest
  contributor to the line looking smooth rather than noisy.
- **Savitzky-Golay** (7-point quadratic) smooths *along* the line without
  flattening peaks, which is exactly what a box blur would do. A test pins this:
  an isolated peak retains >0.3 where a 7-point box blur would leave ~0.14.
- **Spring** (stiffness 0.15, damping 0.82, fixed 120 Hz steps) gives the line
  inertia so it overshoots and settles instead of snapping.
- **Catmull-Rom** interpolates *through* every control point, turning 160
  control points into 1,280 render points.

Outputs `points`, `slope`, `velocity` and `curvature` — everything the scene
needs for tangents, normals, inherited motion and transient detection.

---

## 5. Renderer and the capability ladder

```
WebGPU (probed, not implemented) → WebGL2 → Canvas2D → static CSS gradient
```

**Why raw WebGL2 and not Three.js.** The app ships one ~382 KB chunk with no
code splitting; Three plus its WebGPU renderer would roughly double first load
for a feature most sessions never open. Everything the scenes need — transform
feedback for particles, a couple of FBOs, a bloom chain — is a few hundred lines
against the raw API, and none of it benefits from a scene graph, a material
system or a loader stack.

**Why the ladder stops at WebGL2.** WebGPU is probed (`hasWebGPU()`) and
reported, but not implemented. The two target platforms are macOS Safari and an
installed iOS PWA, and neither ships it. `VisualizerRenderer` is an interface, so
adding a WebGPU backend later is a drop-in.

**Transform feedback, not ping-pong float textures.** Transform feedback is core
WebGL2 with no extensions. `EXT_color_buffer_float` is not guaranteed on iOS
Safari, and half-float positions in a [−1,1] domain quantise badly enough to show
as visible particle jitter.

**One canvas, one context type — forever.** Once `getContext('webgl2')` succeeds
on an element, `getContext('2d')` on that same element returns `null` for the
life of the page. So when WebGL2 initialises and *then* fails, `createRenderer`
returns null rather than attempting 2D on a poisoned canvas; the caller must
retry on a fresh canvas with `forceCanvas2D`. This was found by the leak test —
without it the Canvas2D rung is unreachable in exactly the case it exists for.

### Post-processing

Scene → offscreen target → bright pass (½ res) → separable blur ×N (¼ res) →
composite. Composite does ACES tone mapping, radial chromatic aberration, film
grain scaled by luminance, and a vignette. RGBA16F targets when
`EXT_color_buffer_float`/`_half_float` is present, RGBA8 otherwise.

### Quality tiers

Auto-detected from `hardwareConcurrency`, `deviceMemory` and `pointer: coarse`,
deliberately pessimistic on touch hardware. `AdaptiveQuality` watches achieved
frame interval and downgrades after 1.8 s of sustained overrun, upgrading only
after 12 s of headroom and never back above a tier it already lost. User-
overridable (Auto / Low / Medium / High / Ultra) from the fullscreen settings menu.

`prefers-reduced-motion` is honoured by every scene through a `calm` multiplier
that lowers amplitude and slows morphing — never by freezing, which reads as
broken.

---

## 6. Scenes

All three run a fixed-timestep accumulator with a clamped step count, so
returning from a background tab cannot run hundreds of steps, and all damping is
exponential in `dt` — unconditionally dissipative, so nothing can gain energy
over a long session.

### Ribbon (default)

The conditioned waveform uploaded to a 1×N RGBA16F texture each frame. Two passes
read it: a triangle strip extruding the line along its normal into a ribbon, and
GPU particles that spring onto the line, inherit its tangent as flow and its
vertical velocity as motion, and drift along it.

Particles bind to a **parametric** position rather than searching for the nearest
point on the curve — O(1) instead of O(line length), and it lets them flow
*along* the ribbon, which is the effect worth having. Bass stretches the line;
curvature widens the spread and thickens the ribbon; hats add turbulence.

### Cymatics

A Chladni plate: `cos(nπx)cos(mπy) − cos(mπx)cos(nπy)`, with particles doing
gradient descent on `|f|` toward the nodal lines under damping and a thermal
random walk whose temperature is the track's energy. `n` and `m` are driven by
spectral content and left fractional, so the pattern morphs continuously between
modes rather than snapping.

Everything the analyser exposes has a distinct job here, so different genres
look different rather than louder:

| Signal | Behaviour |
|---|---|
| `pitch` | Drives the mode numbers directly — the plate follows the melody. This is the actual physics: a plate's modes are set by its driving frequency. |
| `keys` / `harmonicity` | Superposes a **second mode a perfect fifth above**, so a held chord builds visibly richer interference than a single line. |
| `sustain` | Raises the gathering force and calms agitation, so pads resolve into crisp nodal lines while percussive passages stay agitated. |
| `pitchClass` | Selects a point on a loop through the album palette — a melody moves the colour and a repeated note returns to the same one. |
| `kick` | Radial scatter. |
| `chop` | Tangential twist, direction flipping each time. Orthogonal to the kick, so you can see which fired. |
| `lead` | Brightness flash and faster morphing. |
| `hat` / `impact` | Thermal agitation and mode jumps. |

Mode numbers are clamped to 1.5–10. Past roughly mode 11 the nodal cells fall
below a few pixels and the plate degenerates into uniform speckle — the
structure is still mathematically there, but invisible.

### Orb

A subdivided icosahedron displaced along its normals by fractal noise plus the
spectrum mapped onto latitude (bass at the equator, air toward the poles). Flat-
shaded from screen-space derivatives, with a tight fresnel rim. Camera distance
is derived from aspect ratio so it frames identically on a desktop and a portrait
phone.

The spectrum is cubed before displacing: auto-gain pushes most bands near the top
of their range, so raw values differ by only a few percent across the sphere and
displacing by them directly gives a featureless, uniformly-lit ball.

---

## 7. Surfaces

| Surface | Where | Notes |
|---|---|---|
| Mobile now-playing | `components/mobile/NowPlayingScreen.tsx` | Full-bleed behind a scrim; tap the artwork for immersive mode |
| Desktop fullscreen | `components/visualizer/FullscreenVisualizer.tsx` | Wired to the previously inert `Maximize2` button in `PlayerBar` |
| Desktop panel | `components/rightpanel/RightPanel.tsx` | Ambient stage behind the artwork, toggleable |
| Player bar | `components/player/PlayerBar.tsx` | Hairline of light along the top edge, driven by the frame bus |

The player-bar treatment reads from `lib/audio/bus.ts`, which is empty until a
visualizer has run — so it costs nothing and simply does not appear for users who
never open one.

`PlayerContext` gained exactly one thing: `audioElementRef`. No other change.

---

## 8. Failure containment

**This app has no other error boundary, and the single `HTMLAudioElement` lives
inside `PlayerProvider`.** An unhandled render error below the provider unmounts
it, destroys the element and stops playback. A shader bug would not just break
the visuals — it would cut the music off mid-track.

Two independent paths, because they catch different things:

1. `VisualizerBoundary` — a React error boundary around the whole subtree,
   failing closed to an album-tinted static gradient.
2. `VisualizerStage` catches throws from inside the render loop itself. Those
   happen in a `requestAnimationFrame` callback, which React boundaries cannot
   see; after 3 consecutive failures the canvas unmounts to the same gradient.

The engine also try/catches every consumer callback, so a misbehaving scene
cannot stop analysis.

The fallback is deliberately not a "something went wrong" state — it is an
album-tinted ambient backdrop, so a user on hardware that cannot run WebGL2 sees
something intentional rather than an empty black panel.

---

## 9. Verified, and not

**Verified**
- `npx tsc -b`, `npm run lint`, `npm run build` clean (3 pre-existing lint
  warnings in `contexts/`, none from this work)
- 46/46 DSP unit tests
- Analyser receives non-zero data on a real Spotify-sourced stream —
  `synthetic: false`, 60 fps, tempo locked, palette extracted from real artwork
- Kick/snare/hat/chop detectors separating on a real EDM track
- 50 renderer create/dispose cycles with no WebGL context exhaustion
- Album-art palette extraction against a real cross-origin Spotify cover
- Code splitting: no DSP, GL or scene code in the main chunk

**Not verified — needs a human**
- The three in-app surfaces have not been driven end-to-end, because the auth
  portal needs a PIN. All scene work was validated through `dev/viz-harness.html`,
  which drives the real engine and renderer against a real track from the Sloth
  profile, but the React integration itself is unexercised.
- iOS PWA behaviour, thermals, and ≥50 fps on device
- 10-minute continuous playback
- Media Session / lock-screen controls after the graph is built
- Cold vs warm service-worker cache for palette extraction

**Known weaknesses**
- **Tempo estimation is unstable on dense mixes.** Measured 139 → 112 → 164 BPM
  across runs on the same track (true value ≈139). The pump therefore keys
  primarily off the directly-measured kick envelope and only lets the beat clock
  contribute above 0.35 confidence, so a wrong BPM degrades anticipation rather
  than making the scene breathe at an audibly wrong rate.
- **Main bundle grew 3.8 KB gzip**, against an acceptance criterion of zero. The
  integration surface (bus, settings, boundary, fallback, switcher) has to be
  eager for the surfaces to exist at all. Reducible by lazy-loading the switcher.
- The Orb is the least developed of the three scenes.

---

## 10. Adding a scene

1. Add an entry to `src/components/visualizer/scenes/meta.ts`.
2. Implement a `SceneFactory` in a file beside it.
3. Register it in `FACTORIES` in `scenes/index.ts`.
4. Add an icon to `SCENE_ICONS` in `SceneSwitcher.tsx`.

`meta.ts` is deliberately import-free: the switcher renders from it, and if it
reached into the registry every shader would land in the main bundle.

A scene implements `resize`, `setQuality`, `update(frame, palette)` and
`dispose`. `update` is called with the post-processing target already bound.
Own your fixed-timestep accumulator, damp everything, and dispose every GPU
resource you create.

## 11. Dev harness

```bash
npx vite --port 5199
open http://localhost:5199/dev/viz-harness.html?scene=ribbon&tier=high
```

Drives the real engine and renderer against a real track from the running
backend (`?profile=3` = Sloth, `?track=` by index or id), with a live readout of
every analysis signal and a renderer create/dispose leak check. Lives in `dev/`,
which is outside `tsconfig.app.json`'s `include` and is not part of
`npm run build`.

---

## 12. Liquid Glass chrome

The nav chrome uses a pure-CSS glass system (`.glass` and variants in
`index.css`) plus an album-derived ambient backdrop.

### True refraction (§12.1) and why it is split by engine

`src/lib/glass/` implements the model from
[kube.io/blog/liquid-glass-css-svg](https://kube.io/blog/liquid-glass-css-svg/):
a bezel height profile, surface normals by numerical differentiation, and
Snell's law to compute how far the backdrop bends at each point across the edge.

```
profile f(x)  ->  normal = (-f', 1)  ->  theta1 = acos(n.y)
              ->  Snell: sin(theta2) = (n1/n2) sin(theta1)
              ->  displacement = thickness * tan(theta1 - theta2)
              ->  encode: R = 128 + x*127, G = 128 + y*127
```

Default profile is the **squircle** (`(1-(1-x)^4)^0.25`) rather than a circle —
its flatter falloff produces a gentler displacement gradient, which reads as a
lens instead of a hard ring. There is a test pinning that property.

The article solves circles only and notes other shapes "require preliminary
calculations". `sdRoundedRect` + its gradient are that calculation, which is
what lets the same optics wrap a bar, a panel or a pill.

**The split.** `backdrop-filter: url(#filter)` is Chromium-only, so:

| Engine | What it gets |
|---|---|
| Chromium | Real refraction — `feImage` → 3× `feDisplacementMap`/`feColorMatrix` (chromatic aberration) → 2× `feBlend` → `feGaussianBlur`, applied as `backdrop-filter` |
| WebKit / Gecko | The **same physics**, rasterised as a specular map and painted as a highlight layer |

That second row is the point. Safari cannot displace a backdrop, but it can
paint a highlight computed from real bezel normals — so the rim wraps the
corners and concentrates where the surface faces the light, which a
hand-authored gradient cannot do. Both engines are lit from the same direction
by the same surface; only the displacement is missing on WebKit.

Detection is `CSS.supports` **plus** a WebKit exclusion. Safari returns true for
the syntax while never applying it, so the exclusion is load-bearing — without
it Safari gets a filter that erases the backdrop instead of refracting it.

`color-interpolation-filters="sRGB"` is set explicitly: filters default to
linearRGB, which gamma-mangles the 128-is-neutral encoding and shifts the whole
backdrop rather than bending only the bezel.

Maps are regenerated on resize (`ResizeObserver`, rAF-debounced) because
`backdrop-filter` does not rescale its filter images to the element.

23 unit tests cover the optics: profile monotonicity, unit-length normals, zero
refraction on a flat surface, linear scaling with thickness, no bend when
n1 == n2, neutral-value encoding, SDF sign/gradient, and specular falloff.

```bash
npm run test:glass    # optics
npm test              # optics + DSP, 69 tests
```

### Why no library

Every well-known Liquid Glass library — [rdev/liquid-glass-react](https://github.com/rdev/liquid-glass-react),
[nikdelvin/liquid-glass](https://github.com/nikdelvin/liquid-glass) — gets its
refraction from `backdrop-filter: url(#svg-filter)` driving an
`feDisplacementMap`. **Safari does not support that**
([WebKit bug 245510](https://bugs.webkit.org/show_bug.cgi?id=245510)), and
neither does Firefox; it is effectively Chromium-only. This app's primary
targets are macOS Safari and an installed iOS PWA, so those libraries would ship
bytes and complexity to deliver plain frosted glass on the exact devices that
matter most.

The cross-browser alternatives ([samasante/liquid-glass](https://github.com/samasante/liquid-glass),
[PallavAg/liquid-glass-web-react](https://github.com/PallavAg/liquid-glass-web-react))
avoid `backdrop-filter` entirely by rasterising the live DOM behind the element
and filtering that copy. That works everywhere but is the wrong trade here: this
chrome sits over a WebGL canvas running at 60 fps, and re-rasterising the
backdrop every frame on a phone already running a particle simulation is the
thermal failure mode the quality tiers exist to avoid.

Total cost of the CSS approach: **+4.8 KB raw / +0.7 KB gzip of CSS**, and ~0.9 KB
of JS for the ambient backdrop component.

### What actually produces the effect

In order of how much each contributes:

1. **`saturate()` on the backdrop filter.** This is what separates glass from
   fog, and it is the step most implementations skip.
2. **A directional specular rim.** `.glass::before` is a 1px gradient border
   masked to the edge with `mask-composite`, brightest at the top-left and
   falling away around the curve — what a real bevel catching a light source
   does. Single biggest "Apple" tell.
3. **A gradient fill**, so the surface has a light direction instead of a flat tint.
4. **A soft drop shadow** to lift it off whatever it sits on.

Variants: `.glass-panel` (large surfaces — more body, less blur), `.glass-content`
(the reading surface, most opaque), `.glass-field` (inset wells for search, with
the specular at the *bottom* since light comes from inside), `.glass-bar` and
`.glass-dock` (edge-mounted, rim only where an edge reads).

### The ambient backdrop

`components/ui/AmbientBackdrop.tsx` renders the current track's cover art
oversized, blurred to 90px and dimmed, over a seeded palette gradient.

This is not decoration — it is what makes the glass mean anything. `backdrop-filter`
blurs what is *behind* an element, and the shell's bars and panels were flex
siblings of the content, so without it they were blurring flat black and the
whole system read as "slightly transparent". Note it needs no CORS cooperation:
drawing a cross-origin image is always allowed, only reading its pixels back is
not (that path is `palette.ts`).

Cost is near zero at rest — the blur is recomputed only on track change, and the
idle drift animates `transform` alone so the compositor never re-filters.

### Mobile chrome floats

`.mobile-topbar` and `.mobile-bottom-chrome` are now absolutely positioned over
the scroll area rather than being flex siblings of it, and `.mobile-scroll`
reserves room via `--topbar-height` / `--dock-height`. Both bars publish their
own height with a `ResizeObserver`, so the reservation stays correct when the
mini player appears and disappears.

This is the iOS-native pattern, and it is also the only way the mobile glass has
anything to blur. Scroll and tap semantics are untouched — only the scroller's
padding changed.
