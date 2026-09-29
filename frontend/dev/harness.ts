/**
 * Development harness for the visualizer.
 *
 * Not part of the app or the production build (Vite only builds index.html, and
 * tsconfig.app.json only includes src/). It exists so the WebGL and DSP paths
 * can be driven against real tracks from the running Audra backend without
 * going through the auth portal.
 *
 * Run:  npx vite --port 5199
 *       http://localhost:5199/dev/viz-harness.html?scene=drift&tier=high
 *
 * Query params: scene, tier, profile (default 3 = Sloth), track (index or id).
 */

import { acquireAudioEngine } from '@/lib/audio/engine'
import type { AudioFrame } from '@/lib/audio/types'
import { createRenderer, type VisualizerRenderer } from '@/components/visualizer/renderer'
import { extractPalette, seededPalette } from '@/components/visualizer/palette'
import { qualitySettings } from '@/components/visualizer/quality'
import { SCENE_META } from '@/components/visualizer/scenes/meta'
import type { Palette, QualityTier } from '@/components/visualizer/types'

const logEl = document.getElementById('log') as HTMLPreElement
const statsEl = document.getElementById('stats') as HTMLElement
const metersEl = document.getElementById('meters') as HTMLElement
const canvas = document.getElementById('c') as HTMLCanvasElement

function log(message: string): void {
  logEl.textContent += `${message}\n`
  console.log('[harness]', message)
}

window.addEventListener('error', (event) => log(`ERROR: ${event.message}`))
window.addEventListener('unhandledrejection', (event) => log(`REJECTION: ${String(event.reason)}`))

const params = new URLSearchParams(location.search)
const PROFILE_ID = Number(params.get('profile') ?? 3)

let sceneId = SCENE_META.some((m) => m.id === params.get('scene'))
  ? (params.get('scene') as string)
  : SCENE_META[0].id
let tier: QualityTier = (['low', 'medium', 'high', 'ultra'] as const).includes(
  params.get('tier') as QualityTier,
)
  ? (params.get('tier') as QualityTier)
  : 'high'

// --- Real audio from the running app ----------------------------------------

interface Track {
  id: string
  title: string
  artist: string
  cover?: string | null
  cover_large?: string | null
}

const audio = new Audio()
audio.loop = true
audio.preload = 'auto'
audio.crossOrigin = null

let palette: Palette = seededPalette('harness')
let currentTrack: Track | null = null

/**
 * Load a track through the same same-origin path the app uses. The Vite dev
 * server proxies /api to the backend, so `/api/stream/{id}` is same-origin here
 * exactly as it is in production — which is what keeps the analyser fed rather
 * than returning silence from a CORS-tainted element.
 */
async function loadTrack(): Promise<void> {
  const liked: Track[] = await fetch(`/api/profiles/${PROFILE_ID}/liked`).then((r) => r.json())
  if (liked.length === 0) throw new Error('profile has no liked tracks')

  const wanted = params.get('track')
  let track: Track
  if (wanted && /^\d+$/.test(wanted) && Number(wanted) < liked.length) {
    track = liked[Number(wanted)]
  } else if (wanted) {
    track = liked.find((t) => t.id === wanted) ?? liked[0]
  } else {
    // Default to something with an unambiguous four-on-the-floor kick.
    track =
      liked.find((t) => /fred again/i.test(t.artist)) ??
      liked.find((t) => /major lazer|crystal castles/i.test(t.artist)) ??
      liked[0]
  }

  currentTrack = track
  log(`track: ${track.artist} — ${track.title}`)
  log('resolving stream (yt-dlp/spotify may take a few seconds)...')

  // Warm the backend cache first; the element would otherwise error out while
  // resolution is still in flight.
  const info = await fetch(
    `/api/tracks/${encodeURIComponent(track.id)}/stream-info?profile_id=${PROFILE_ID}`,
  ).then((r) => r.json())
  log(`stream ready: ${info.source} ${info.container} ${info.bitrate}kbps ${info.duration}s`)

  audio.src = `/api/stream/${encodeURIComponent(track.id)}?profile_id=${PROFILE_ID}`
  audio.load()

  void extractPalette(track.cover_large ?? track.cover, track.id).then((p) => {
    palette = p
    log(`palette: ${p.derived ? 'from artwork' : 'seeded fallback'}`)
  })
}

// --- Renderer ---------------------------------------------------------------

let renderer: VisualizerRenderer | null = null

function build(): void {
  renderer?.dispose()
  renderer = createRenderer(canvas, {
    quality: qualitySettings(tier),
    surface: 'fullscreen',
    reducedMotion: false,
    sceneId,
    onContextLost: () => log('CONTEXT LOST'),
  })
  if (!renderer) {
    log('FATAL: no renderer available (ladder exhausted)')
    return
  }
  renderer.resize(window.innerWidth, window.innerHeight)
  log(`renderer=${renderer.kind} scene=${renderer.sceneId} tier=${tier}`)
}

build()
window.addEventListener('resize', () => renderer?.resize(window.innerWidth, window.innerHeight))

// --- Controls ---------------------------------------------------------------

const scenesEl = document.getElementById('scenes') as HTMLElement
for (const meta of SCENE_META) {
  const button = document.createElement('button')
  button.textContent = meta.name
  button.className = meta.id === sceneId ? 'on' : ''
  button.onclick = () => {
    sceneId = meta.id
    try {
      renderer?.setScene(meta.id)
      log(`scene -> ${meta.id}`)
    } catch (error) {
      log(`SCENE SWITCH FAILED: ${String(error)}`)
    }
    for (const sibling of scenesEl.children) sibling.classList.remove('on')
    button.classList.add('on')
  }
  scenesEl.appendChild(button)
}

const tiersEl = document.getElementById('tiers') as HTMLElement
for (const value of ['low', 'medium', 'high', 'ultra'] as const) {
  const button = document.createElement('button')
  button.textContent = value
  button.className = value === tier ? 'on' : ''
  button.onclick = () => {
    tier = value
    try {
      renderer?.setQuality(qualitySettings(value))
      log(`tier -> ${value}`)
    } catch (error) {
      log(`QUALITY CHANGE FAILED: ${String(error)}`)
    }
    for (const sibling of tiersEl.children) sibling.classList.remove('on')
    button.classList.add('on')
  }
  tiersEl.appendChild(button)
}

// Context-leak check: browsers cap live WebGL contexts per page, so a renderer
// that fails to release its context makes every later open silently fail.
;(document.getElementById('churn') as HTMLButtonElement).onclick = () => {
  log('churning 50 renderer lifecycles...')
  for (let i = 0; i < 50; i += 1) {
    const throwaway = createRenderer(document.createElement('canvas'), {
      quality: qualitySettings('low'),
      surface: 'panel',
      reducedMotion: false,
      sceneId,
    })
    if (!throwaway) {
      log(`FAILED to create renderer on iteration ${i} — context leak`)
      return
    }
    throwaway.resize(64, 64)
    throwaway.dispose()
  }
  build()
  log('churn OK — 50 create/dispose cycles, no context exhaustion')
}

// --- Engine -----------------------------------------------------------------

const BAR_COUNT = 64
const bars: HTMLElement[] = []
for (let i = 0; i < BAR_COUNT; i += 1) {
  const bar = document.createElement('i')
  bar.style.height = '1px'
  metersEl.appendChild(bar)
  bars.push(bar)
}

const engine = acquireAudioEngine(audio)
let fps = 60
let clock = 0
let kicks = 0
let hats = 0
let chops = 0

engine.subscribe((frame: AudioFrame) => {
  if (frame.isKick) kicks += 1
  if (frame.isHat) hats += 1
  if (frame.isChop) chops += 1
  fps += (1 / Math.max(frame.dt, 1e-4) - fps) * 0.05

  try {
    renderer?.render(frame, palette)
  } catch (error) {
    log(`RENDER THREW: ${String(error)}`)
    renderer = null
  }

  clock += frame.dt
  if (clock >= 0.25) {
    clock = 0
    const bar = (v: number) => '█'.repeat(Math.round(v * 10)).padEnd(10, '·')
    statsEl.innerHTML =
      `<b>${fps.toFixed(0)}</b> fps · render <b>${renderer?.lastRenderMs.toFixed(2) ?? '—'}</b> ms` +
      ` · ${currentTrack ? currentTrack.title.slice(0, 22) : '—'}<br>` +
      `bpm <b>${frame.bpm.toFixed(0)}</b> (conf ${frame.tempoConfidence.toFixed(2)}) · phase ${frame.beatPhase.toFixed(2)}<br>` +
      `pump <b>${bar(frame.pump)}</b> ${frame.pump.toFixed(2)}<br>` +
      `kick <b>${bar(frame.kick)}</b> snare ${bar(frame.snare)}<br>` +
      `hat  <b>${bar(frame.hat)}</b> impact ${bar(frame.impact)}<br>` +
      `<span style="color:#fbbf24">vocal <b>${bar(frame.vocal)}</b> chop ${bar(frame.chop)} tonal ${frame.tonality.toFixed(2)}</span><br>` +
      `<span style="color:#86efac">lead <b>${bar(frame.lead)}</b> keys ${bar(frame.keys)}</span><br>` +
      `<span style="color:#86efac">sust ${bar(frame.sustain)} harm ${bar(frame.harmonicity)}</span><br>` +
      `<span style="color:#c4b5fd">pitch <b>${frame.pitchHz.toFixed(0)}Hz</b> class ${frame.pitchClass.toFixed(2)} conf ${frame.pitchConfidence.toFixed(2)}</span><br>` +
      `rms ${frame.rms.toFixed(2)} · peak ${frame.peak.toFixed(2)} · crest ${frame.crest.toFixed(2)}<br>` +
      `width ${frame.stereoWidth.toFixed(2)} · centroid ${frame.centroid.toFixed(2)} · gain ${frame.gain.toFixed(2)}<br>` +
      `bass ${frame.groups.bass.toFixed(2)} · mid ${frame.groups.mid.toFixed(2)} · air ${frame.groups.air.toFixed(2)}<br>` +
      `kicks <b>${kicks}</b> · hats ${hats} · chops <b>${chops}</b> · synthetic <b>${frame.synthetic}</b>`
    for (let i = 0; i < bars.length; i += 1) {
      bars[i].style.height = `${Math.max(1, (frame.bands[i] ?? 0) * 34)}px`
    }
  }
})

// A trusted click anywhere on the page satisfies the autoplay gate.
document.addEventListener(
  'pointerdown',
  () => {
    if (audio.paused && audio.src) {
      void audio.play().then(() => log('playback started')).catch((e) => log(`PLAY FAILED: ${e}`))
      engine.resume()
    }
  },
  { once: true },
)

log(`harness booting — scene=${sceneId} tier=${tier} profile=${PROFILE_ID}`)
void loadTrack()
  .then(() => log('click anywhere to play'))
  .catch((error) => log(`TRACK LOAD FAILED: ${String(error)}`))
