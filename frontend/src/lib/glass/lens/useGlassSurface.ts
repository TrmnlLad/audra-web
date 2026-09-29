/**
 * The lens's optics on a glass surface over live content: bars, fields, buttons.
 *
 * WebGL cannot read the page behind an element, so the backdrop stays with
 * `backdrop-filter` (frost everywhere, refraction on Chromium). This hook adds
 * a canvas behind the element's content and paints the rest of the material
 * with the shared compositor's surface pass (see `SURFACE_FRAGMENT`): bevel,
 * Fresnel, specular, rim and counter-rim, caustic, dispersion, touch glow — lit
 * by the one global light (`light.ts`) and tinted by the ambient wash.
 *
 * Nothing draws at rest. A surface redraws when it resizes, when the light or
 * ambient colour changes, or while a press animates, and only while on screen.
 * The CSS rim stays until the first successful draw (`glass--shader`), so a
 * missing WebGL context never leaves a surface without an edge.
 */

import { useEffect, type RefObject } from 'react'
import { lensCompositor, type LensClient } from './compositor'
import { approach, glassDpr } from './mapping'
import { glassEnv, glassLight, liftEnv, subscribeGlass } from '../light'

export interface GlassSurfaceOptions {
  disabled?: boolean
  /** Rim band width, CSS px (clamped to the shape's radius). */
  bezel?: number
  /** Glass height, CSS px — how steep the rim curves, so how bright it lights. */
  thickness?: number
  /** Overall intensity of the optics, 0..1+. */
  strength?: number
  /**
   * Edges that run off-screen on a full-bleed bar. They are pushed outside the
   * canvas, so only the edges that meet content get a rim.
   */
  open?: Partial<Record<'top' | 'right' | 'bottom' | 'left', boolean>>
  /**
   * What the rim reflects, raw 0..1 rgb — e.g. a tile's own cover colour.
   * Defaults to the global ambient wash.
   */
  env?: [number, number, number] | null
}

function prefers(query: string): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(query).matches
}

export function useGlassSurface(
  ref: RefObject<HTMLElement | null>,
  options: GlassSurfaceOptions = {},
): void {
  const { disabled = false, bezel = 14, thickness = 10, strength = 1 } = options
  const open = options.open ?? {}
  const openKey = `${open.top ? 1 : 0}${open.right ? 1 : 0}${open.bottom ? 1 : 0}${open.left ? 1 : 0}`
  const envKey = options.env ? options.env.map((c) => c.toFixed(3)).join(',') : ''

  useEffect(() => {
    const el = ref.current
    if (disabled || !el || typeof window === 'undefined') return
    if (prefers('(prefers-reduced-transparency: reduce)')) return
    if (!lensCompositor.surfaceAvailable) return
    const reduceMotion = prefers('(prefers-reduced-motion: reduce)')
    const envOverride = envKey
      ? liftEnv(envKey.split(',').map(Number) as [number, number, number])
      : null

    const canvas = document.createElement('canvas')
    canvas.className = 'glass-surface-canvas'
    canvas.setAttribute('aria-hidden', 'true')
    // No backing store until first drawn: a hidden tile button should not hold
    // the default 300×150.
    canvas.width = 0
    canvas.height = 0
    el.insertBefore(canvas, el.firstChild)
    const ctx = canvas.getContext('2d')
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative'

    let visible = true
    let dirty = true
    let drewOnce = false
    let progress = reduceMotion ? 1 : 0
    let press = 0
    let pressTarget = 0
    let touch: [number, number] = [0, 0]
    let last = 0

    const reveal = el.closest('.play-reveal')
    const group = reveal ? (el.closest('.group') ?? reveal) : null
    /** A reveal-hidden button is skipped until shown; it redraws on reveal. */
    const shown = () =>
      !reveal ||
      reveal.classList.contains('play-reveal--active') ||
      (group as Element).matches(':hover') ||
      el.matches(':focus-visible')

    const render = () => {
      if (!ctx) return
      const dpr = glassDpr(window.devicePixelRatio)
      const cw = el.offsetWidth
      const ch = el.offsetHeight
      const w = Math.max(2, Math.round(cw * dpr))
      const h = Math.max(2, Math.round(ch * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      const cs = getComputedStyle(el)
      const rawRadius = parseFloat(cs.borderTopLeftRadius) || 0
      const radius = Math.min(rawRadius, cw / 2, ch / 2)
      const band = Math.max(4, Math.min(bezel, Math.max(radius, 4) * 0.9, ch / 2))

      // Push open edges off-canvas by more than the rim band.
      const pad = (band + radius + 4) * dpr
      const x0 = open.left ? -pad : 0
      const x1 = open.right ? w + pad : w
      const y0 = open.top ? -pad : 0
      const y1 = open.bottom ? h + pad : h

      const l = glassLight()
      const lz = 0.66
      const n = Math.hypot(l.x, l.y, lz) || 1
      const ok = lensCompositor.drawSurface(ctx, {
        res: [w, h],
        center: [(x0 + x1) / 2, (y0 + y1) / 2],
        half: [(x1 - x0) / 2, (y1 - y0) / 2],
        radius: radius * dpr,
        bezel: band * dpr,
        thickness: Math.min(thickness, band) * dpr,
        light: [l.x / n, l.y / n, lz / n],
        env: envOverride ?? glassEnv(),
        strength,
        dpr,
        progress,
        touch,
        press,
      })
      // Tracks every draw, not just the first: a lost context leaves the
      // canvas blank, and the CSS rim must come back rather than leave the
      // surface flat.
      if (ok !== drewOnce) {
        drewOnce = ok
        el.classList.toggle('glass--shader', ok)
      }
    }

    const client: LensClient = {
      invalidate: () => {
        dirty = true
      },
      frame: (now) => {
        const dt = last ? Math.min(64, now - last) : 16
        last = now
        const was = [progress, press]
        progress = reduceMotion ? 1 : approach(progress, 1, dt, 90)
        press = approach(press, pressTarget, dt, pressTarget > press ? 40 : 200)
        const moving = was[0] !== progress || was[1] !== press
        if (!visible || el.classList.contains('glass--lens') || !shown()) {
          // Try again when it comes back; do not burn frames meanwhile.
          dirty = true
          return false
        }
        if (moving || dirty) {
          dirty = false
          render()
        }
        return moving
      },
    }

    const kick = () => {
      dirty = true
      lensCompositor.schedule(client)
    }

    const io =
      'IntersectionObserver' in window
        ? new IntersectionObserver((entries) => {
            visible = entries.some((e) => e.isIntersecting)
            if (visible && dirty) kick()
          })
        : null
    io?.observe(el)
    const ro = new ResizeObserver(kick)
    ro.observe(el)
    const unsubscribe = subscribeGlass(kick)
    const unregister = lensCompositor.register(client)

    const onDown = (event: PointerEvent) => {
      const r = el.getBoundingClientRect()
      const dpr = glassDpr(window.devicePixelRatio)
      touch = [
        ((event.clientX - r.left) / Math.max(1, r.width)) * el.offsetWidth * dpr,
        ((event.clientY - r.top) / Math.max(1, r.height)) * el.offsetHeight * dpr,
      ]
      pressTarget = 1
      kick()
    }
    const onUp = () => {
      pressTarget = 0
      kick()
    }
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
    el.addEventListener('pointerleave', onUp)
    group?.addEventListener('pointerenter', kick)
    el.addEventListener('focusin', kick)
    const mo = reveal ? new MutationObserver(kick) : null
    if (reveal && mo) mo.observe(reveal, { attributes: true, attributeFilter: ['class'] })

    kick()

    return () => {
      unregister()
      unsubscribe()
      io?.disconnect()
      ro.disconnect()
      mo?.disconnect()
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
      el.removeEventListener('pointerleave', onUp)
      group?.removeEventListener('pointerenter', kick)
      el.removeEventListener('focusin', kick)
      el.classList.remove('glass--shader')
      canvas.width = 0
      canvas.height = 0
      canvas.remove()
    }
    // openKey stands in for `open`, which callers pass inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, disabled, bezel, thickness, strength, openKey, envKey])
}
