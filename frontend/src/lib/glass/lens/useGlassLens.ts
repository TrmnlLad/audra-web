/**
 * Real refraction for a control that sits on album art, on every engine.
 *
 * Safari cannot refract a live backdrop (`backdrop-filter: url()` is
 * Chromium-only, WebKit bug 245510), but a play button on a card does not need
 * a live backdrop: what is under it is one known image. So the lens renders
 * that image through a glass shader (see `shader.ts`) into a canvas inside the
 * button — true rim refraction, edge dispersion, Fresnel, and a moving light,
 * identical in Safari and Chromium.
 *
 * Opt-in by markup, so the hook needs no props threaded through the tree:
 *   - the card carries `data-glass-scope`
 *   - its art `<img>` carries `data-glass-backdrop` (CoverArt always does)
 * If the button's centre is not over that art (a quick-access tile puts the
 * button beside the art), or WebGL is unavailable, or the user prefers
 * reduced transparency, nothing happens and the CSS glass stays as it was.
 *
 * The CSS glass also stays until the lens has actually drawn a frame, so a
 * slow texture never leaves a hole where the button should be.
 */

import { useEffect, type RefObject } from 'react'
import { lensCompositor, type LensClient } from './compositor'
import { approach, centreInside, coverMapping, glassDpr, lensGeometry } from './mapping'

export interface GlassLensOptions {
  disabled?: boolean
  /** Brand tint laid over the glass: rgb 0..1 and amount 0..1. */
  tint?: [number, number, number, number]
}

/** Default light: above and to the left, like the rest of the glass. */
const REST_LIGHT: [number, number] = [-0.5, -0.66]
/** How long after a layout-affecting event the lens keeps redrawing, so it
 *  stays registered with the art through CSS transitions (reveal, hover scale). */
const SETTLE_MS = 420

function prefers(query: string): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(query).matches
}

export function useGlassLens(
  ref: RefObject<HTMLElement | null>,
  options: GlassLensOptions = {},
): void {
  const { disabled = false } = options
  const tint = options.tint ?? [0.49, 0.83, 0.99, 0.06]
  const tintKey = tint.join(',')

  useEffect(() => {
    const button = ref.current
    if (disabled || !button || typeof window === 'undefined') return
    if (prefers('(prefers-reduced-transparency: reduce)')) return
    const scope = button.closest<HTMLElement>('[data-glass-scope]')
    if (!scope) return

    const reduceMotion = prefers('(prefers-reduced-motion: reduce)')
    const finePointer = prefers('(pointer: fine)')

    let canvas: HTMLCanvasElement | null = null
    let ctx: CanvasRenderingContext2D | null = null
    let url: string | null = null
    let rejected = false
    let drewOnce = false
    let dirty = true

    let progress = 0
    let target = 0
    let light: [number, number] = [...REST_LIGHT]
    let lightTarget: [number, number] = [...REST_LIGHT]
    let press = 0
    let pressTarget = 0
    let touch: [number, number] = [0, 0]
    let settleUntil = 0
    let last = 0

    const art = () => scope.querySelector<HTMLImageElement>('img[data-glass-backdrop]')

    /** Decide once whether this button sits on art at all. */
    const accept = (): boolean => {
      if (rejected) return false
      if (canvas) return true
      const img = art()
      if (!img || !(img.currentSrc || img.src)) return false
      if (!centreInside(button.getBoundingClientRect(), img.getBoundingClientRect())) {
        rejected = true
        return false
      }
      if (!lensCompositor.available) {
        rejected = true
        return false
      }
      canvas = document.createElement('canvas')
      canvas.className = 'glass-lens-canvas'
      canvas.setAttribute('aria-hidden', 'true')
      button.insertBefore(canvas, button.firstChild)
      ctx = canvas.getContext('2d')
      url = img.currentSrc || img.src
      void lensCompositor.load(url).then(() => {
        dirty = true
        kick(0)
      })
      return true
    }

    const shown = (): boolean => {
      if (button.matches(':focus-visible')) return true
      const reveal = button.closest('.play-reveal')
      if (!reveal) return true
      return reveal.classList.contains('play-reveal--active') || scope.matches(':hover')
    }

    const client: LensClient = {
      invalidate: () => {
        dirty = true
      },
      frame: (now) => {
        const dt = last ? Math.min(64, now - last) : 16
        last = now

        const was = [progress, light[0], light[1], press]
        progress = reduceMotion ? target : approach(progress, target, dt, 70)
        light = [approach(light[0], lightTarget[0], dt, 90), approach(light[1], lightTarget[1], dt, 90)]
        // Press rises fast and settles slower — Apple's glass "energises" on
        // touch and lets the light fade out.
        press = approach(press, pressTarget, dt, pressTarget > press ? 40 : 180)
        const moving =
          was[0] !== progress || was[1] !== light[0] || was[2] !== light[1] || was[3] !== press
        const settling = now < settleUntil

        if (!canvas || !ctx || !url) return false
        const source = lensCompositor.source(url)
        if (!source) return moving || settling

        if (moving || settling || dirty) {
          dirty = false
          render(source)
        }
        return moving || settling
      },
    }

    const render = (source: NonNullable<ReturnType<typeof lensCompositor.source>>) => {
      if (!canvas || !ctx) return
      const img = art()
      if (!img) return
      const dpr = glassDpr(window.devicePixelRatio)
      const w = Math.max(2, Math.round(button.offsetWidth * dpr))
      const h = Math.max(2, Math.round(button.offsetHeight * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
      if (progress <= 0.001) {
        ctx.clearRect(0, 0, w, h)
        return
      }
      const geo = lensGeometry(w, h, dpr)
      const uv = coverMapping(
        button.getBoundingClientRect(),
        img.getBoundingClientRect(),
        img.naturalWidth,
        img.naturalHeight,
        w,
        h,
      )
      const len = Math.hypot(light[0], light[1]) || 1
      const lz = 0.66
      const norm = Math.hypot(light[0] / len, light[1] / len, lz)
      const ok = lensCompositor.draw(ctx, source, {
        res: [w, h],
        half: geo.half,
        radius: geo.radius,
        bezel: geo.bezel,
        thickness: geo.thickness,
        ior: 1.5,
        // Subtle: Apple turned dispersion down in 26.2 for legibility.
        dispersion: 0.028,
        uv,
        frost: geo.frost,
        lodBias: 0,
        light: [light[0] / len / norm, light[1] / len / norm, lz / norm],
        tint: tint,
        saturation: 1.5,
        brightness: 1.06,
        // The dimming layer Apple puts under clear glass over media, so the
        // white glyph stays legible over a bright cover.
        dim: 0.14,
        dpr,
        progress,
        touch,
        press,
      })
      // The class hides the CSS glass, so it must track *every* draw: if the
      // GPU context is gone (iOS reclaims it under memory pressure), the
      // canvas is blank and the CSS glass has to come back.
      if (ok !== drewOnce) {
        drewOnce = ok
        button.classList.toggle('glass--lens', ok)
      }
    }

    const kick = (settleMs: number) => {
      if (settleMs) settleUntil = Math.max(settleUntil, performance.now() + settleMs)
      lensCompositor.schedule(client)
    }

    const sync = () => {
      const next = shown() ? 1 : 0
      if (next === 1 && !accept()) return
      if (!canvas) return
      if (next !== target) {
        target = next
        if (!next) {
          lightTarget = [...REST_LIGHT]
          pressTarget = 0
        }
      }
      kick(SETTLE_MS)
    }

    const onMove = (event: PointerEvent) => {
      if (!canvas || reduceMotion || !finePointer) return
      const r = button.getBoundingClientRect()
      const dx = event.clientX - (r.left + r.width / 2)
      const dy = event.clientY - (r.top + r.height / 2)
      const len = Math.hypot(dx, dy)
      // The light sits where the pointer is: the rim facing the cursor lights up.
      lightTarget = len > 1 ? [dx / len, dy / len] : [...REST_LIGHT]
      kick(0)
    }

    const onDown = (event: PointerEvent) => {
      if (!canvas) return
      const r = button.getBoundingClientRect()
      const dpr = glassDpr(window.devicePixelRatio)
      touch = [
        ((event.clientX - r.left) / Math.max(1, r.width)) * button.offsetWidth * dpr,
        ((event.clientY - r.top) / Math.max(1, r.height)) * button.offsetHeight * dpr,
      ]
      pressTarget = 1
      kick(SETTLE_MS)
    }
    const onUp = () => {
      pressTarget = 0
      kick(SETTLE_MS)
    }

    // Visible cards warm their texture ahead of the hover, so the first
    // reveal already has glass instead of popping in a frame late.
    const io =
      'IntersectionObserver' in window
        ? new IntersectionObserver(
            (entries) => {
              if (entries.some((e) => e.isIntersecting) && !rejected) {
                const img = art()
                const src = img?.currentSrc || img?.src
                if (src && finePointer) void lensCompositor.load(src)
              }
            },
            { rootMargin: '200px' },
          )
        : null
    io?.observe(scope)

    const ro = new ResizeObserver(() => {
      dirty = true
      if (canvas) kick(60)
    })
    ro.observe(button)

    // The reveal is driven by a class the card toggles (active track on touch).
    const reveal = button.closest('.play-reveal')
    const mo = reveal ? new MutationObserver(sync) : null
    if (reveal && mo) mo.observe(reveal, { attributes: true, attributeFilter: ['class'] })

    const unregister = lensCompositor.register(client)
    scope.addEventListener('pointerenter', sync)
    scope.addEventListener('pointerleave', sync)
    scope.addEventListener('focusin', sync)
    scope.addEventListener('focusout', sync)
    scope.addEventListener('pointermove', onMove)
    button.addEventListener('pointerdown', onDown)
    button.addEventListener('pointerup', onUp)
    button.addEventListener('pointercancel', onUp)
    button.addEventListener('pointerleave', onUp)
    // A card already revealed at mount (the playing track) needs its lens now.
    requestAnimationFrame(sync)

    return () => {
      unregister()
      io?.disconnect()
      ro.disconnect()
      mo?.disconnect()
      scope.removeEventListener('pointerenter', sync)
      scope.removeEventListener('pointerleave', sync)
      scope.removeEventListener('focusin', sync)
      scope.removeEventListener('focusout', sync)
      scope.removeEventListener('pointermove', onMove)
      button.removeEventListener('pointerdown', onDown)
      button.removeEventListener('pointerup', onUp)
      button.removeEventListener('pointercancel', onUp)
      button.removeEventListener('pointerleave', onUp)
      button.classList.remove('glass--lens')
      if (canvas) {
        // Release the backing store now; Safari counts every live canvas
        // toward a hard memory ceiling.
        canvas.width = 0
        canvas.height = 0
        canvas.remove()
      }
    }
    // tintKey stands in for `tint`, which callers often pass inline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, disabled, tintKey])
}
