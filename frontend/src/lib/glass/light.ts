/**
 * The one light every glass surface is lit by.
 *
 * Apple's material is lit by a virtual environment light — above-left — that
 * shifts with the device, and every glass element answers to the *same* light,
 * which is much of why the system reads as one material rather than a set of
 * decorated boxes. Here that light is a single CSS custom property,
 * `--glass-light-angle`, that each surface's rim (see `.glass::before` in
 * index.css) is drawn from: a bright lobe on the edge facing the light and a
 * weaker counter-lobe opposite, where light passing through the glass catches
 * the far rim.
 *
 * On desktop with a fine pointer the light drifts with the cursor — a gentle
 * parallax across the whole window, never a spotlight — so the rims move
 * together as the hand moves. On touch screens, and under reduced motion, it
 * stays at rest.
 *
 * The same module records where a glass button was pressed
 * (`--glass-press-x/y`), so the CSS press glow can spread from the touch point
 * the way Apple's interactive glass does.
 */

/** Resting light direction (toward the light), screen space, y down. */
export const REST_LIGHT = { x: -0.55, y: -0.83 }
/** How far the pointer can swing the light, 0..1. */
const DRIFT = 0.55

let installed = false

/**
 * The light and ambient colour as numbers, for the WebGL surfaces (CSS reads
 * the same light through `--glass-light-angle`). Listeners are called at most
 * once per frame, from the pointermove rAF or from `setGlassEnv`.
 */
const state = { light: { ...REST_LIGHT }, env: [0.55, 0.62, 0.78] as [number, number, number] }
const listeners = new Set<() => void>()

export function glassLight(): { x: number; y: number } {
  return state.light
}

export function glassEnv(): [number, number, number] {
  return state.env
}

export function subscribeGlass(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

const notify = () => {
  for (const fn of listeners) fn()
}

/** The ambient wash colour (0..1 rgb) that grazing reflections pick up. */
export function setGlassEnv(r: number, g: number, b: number): void {
  state.env = liftEnv([r, g, b])
  notify()
}

/**
 * A colour as a reflection sees it: lifted toward white, because a reflection
 * at grazing incidence is brighter than its source, and a dark env would read
 * as a grey rim.
 */
export function liftEnv(rgb: [number, number, number]): [number, number, number] {
  const lift = (c: number) => 0.35 + c * 0.65
  return [lift(rgb[0]), lift(rgb[1]), lift(rgb[2])]
}

/** Conic-gradient angle (0° = up, clockwise) for a light direction. */
export function lightAngleDeg(x: number, y: number): number {
  const deg = (Math.atan2(x, -y) * 180) / Math.PI
  return (deg + 360) % 360
}

/** Light direction for a pointer at (px, py) in a (w × h) viewport. */
export function driftedLight(px: number, py: number, w: number, h: number): { x: number; y: number } {
  const ox = w > 0 ? px / w - 0.5 : 0
  const oy = h > 0 ? py / h - 0.5 : 0
  const x = REST_LIGHT.x + DRIFT * ox
  const y = REST_LIGHT.y + DRIFT * oy * 0.6
  const len = Math.hypot(x, y) || 1
  return { x: x / len, y: y / len }
}

const PRESSABLE = '.glass-button, .play-btn-glass, [data-glass-press]'

export function installGlassLight(): () => void {
  if (installed || typeof window === 'undefined') return () => {}
  installed = true
  const root = document.documentElement
  const set = (x: number, y: number) => {
    root.style.setProperty('--glass-light-angle', `${lightAngleDeg(x, y).toFixed(1)}deg`)
    state.light = { x, y }
    notify()
  }
  set(REST_LIGHT.x, REST_LIGHT.y)

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const fine = window.matchMedia?.('(pointer: fine)').matches

  let frame = 0
  let px = 0
  let py = 0
  const onMove = (event: PointerEvent) => {
    px = event.clientX
    py = event.clientY
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const l = driftedLight(px, py, window.innerWidth, window.innerHeight)
      set(l.x, l.y)
    })
  }
  if (fine && !reduced) window.addEventListener('pointermove', onMove, { passive: true })

  const onDown = (event: PointerEvent) => {
    const el = (event.target as Element | null)?.closest?.(PRESSABLE) as HTMLElement | null
    if (!el) return
    const r = el.getBoundingClientRect()
    el.style.setProperty('--glass-press-x', `${event.clientX - r.left}px`)
    el.style.setProperty('--glass-press-y', `${event.clientY - r.top}px`)
  }
  window.addEventListener('pointerdown', onDown, { passive: true, capture: true })

  return () => {
    installed = false
    if (frame) cancelAnimationFrame(frame)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerdown', onDown, { capture: true })
  }
}

/**
 * Relative luminance (0..1) of an sRGB colour given as 0..1 channels.
 * Drives adaptive tone: glass over a bright album wash dims more.
 */
export function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
