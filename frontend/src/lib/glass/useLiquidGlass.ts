/**
 * Attaches the Liquid Glass refraction model to an existing element.
 *
 * ## Two paths, one model
 *
 * The technique from https://kube.io/blog/liquid-glass-css-svg/ needs
 * `backdrop-filter: url(#filter)`, which **only Chromium implements** — Safari
 * and Firefox parse the value and never apply it (WebKit bug 245510). Since
 * this app's primary targets are macOS Safari and an installed iOS PWA, a
 * Chromium-only implementation would miss the users who matter most.
 *
 * So the model is split rather than the feature:
 *
 *  - **Chromium** gets the real thing: the displacement map drives
 *    `feDisplacementMap` over the live backdrop, with optional per-channel
 *    chromatic aberration and the specular blended on top.
 *  - **Everywhere else** still gets the *physics-derived specular map* — the
 *    same Snell-and-normals computation, rasterised and painted as a highlight
 *    layer instead of used to displace pixels.
 *
 * That second path is the point. The rim it produces is generated from the real
 * bezel geometry, so the highlight wraps the corners and concentrates where the
 * surface actually faces the light, which a hand-authored CSS gradient cannot
 * do. Both engines end up lit from the same direction by the same surface —
 * only the refraction itself is missing on WebKit.
 */

import { useEffect, useRef, type RefObject } from 'react'
import { buildGlassMaps, DEFAULT_GLASS_OPTIONS, supportsBackdropSvgFilter } from './maps'
import type { GlassMapOptions } from './maps'

let filterCounter = 0
let defsHost: SVGSVGElement | null = null

/** Shared, off-screen <svg> that holds every generated filter. */
function getDefsHost(): SVGSVGElement {
  if (defsHost && defsHost.isConnected) return defsHost
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('width', '0')
  svg.setAttribute('height', '0')
  // sRGB is not optional: filters default to linearRGB, which gamma-mangles the
  // 128-is-neutral encoding and shifts the whole backdrop instead of bending
  // only the bezel.
  svg.setAttribute('color-interpolation-filters', 'sRGB')
  svg.style.cssText =
    'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none'
  document.body.appendChild(svg)
  defsHost = svg
  return svg
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function el(name: string, attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(SVG_NS, name)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

export interface LiquidGlassOptions extends Partial<Omit<GlassMapOptions, 'width' | 'height'>> {
  /** Frost applied after refraction, in pixels. */
  blur?: number
  /**
   * Split the refraction per colour channel. Costs two extra displacement
   * passes, so it is worth it on small bars and wasteful on large panels.
   */
  chromatic?: boolean
  /** Strength of the specular layer, 0..1. */
  specularOpacity?: number
  /** Skip everything (e.g. reduced motion, or the surface is off). */
  disabled?: boolean
  /**
   * CSS filter functions appended after the SVG refraction on Chromium.
   * Small lenses sitting on already-glassed bars want brightness as well as
   * saturation, or the double-darkened backdrop reads as a grey disc.
   */
  postFilter?: string
}

/**
 * Generate and attach glass to `ref`. Regenerates on resize, because the map is
 * built at the element's real pixel size — the article notes that
 * `backdrop-filter` does not rescale its filter images to the element, so a map
 * built for one size is simply wrong at another.
 */
export function useLiquidGlass(
  ref: RefObject<HTMLElement | null>,
  options: LiquidGlassOptions = {},
): void {
  // Hold options in a ref so a caller passing an object literal does not
  // re-run the (expensive) map generation on every render.
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    const element = ref.current
    if (!element) return
    if (optionsRef.current.disabled) return
    if (typeof window === 'undefined') return

    const canRefract = supportsBackdropSvgFilter()
    const id = `liquid-glass-${(filterCounter += 1)}`
    let filter: SVGElement | null = null
    let frame = 0
    let lastKey = ''

    const build = (width: number, height: number) => {
      const opts = optionsRef.current
      const key = `${Math.round(width)}x${Math.round(height)}:${opts.radius}:${opts.bezel}:${opts.thickness}:${opts.profile}`
      if (key === lastKey) return
      lastKey = key

      const maps = buildGlassMaps({
        ...DEFAULT_GLASS_OPTIONS,
        ...opts,
        width,
        height,
      })
      if (!maps) return

      // Physics-derived specular, available to both paths.
      element.style.setProperty('--glass-specular', `url("${maps.specular}")`)
      element.style.setProperty(
        '--glass-specular-opacity',
        String(opts.specularOpacity ?? 0.38),
      )
      element.classList.add('glass--mapped')

      if (!canRefract) return

      const host = getDefsHost()
      filter?.remove()

      const blur = opts.blur ?? 8
      const f = el('filter', {
        id,
        x: '0',
        y: '0',
        width: '100%',
        height: '100%',
        filterUnits: 'objectBoundingBox',
        primitiveUnits: 'userSpaceOnUse',
        'color-interpolation-filters': 'sRGB',
      })

      f.appendChild(
        el('feImage', {
          href: maps.displacement,
          x: '0',
          y: '0',
          width: String(maps.width),
          height: String(maps.height),
          preserveAspectRatio: 'none',
          result: 'map',
        }),
      )

      if (opts.chromatic) {
        // Three passes at slightly different scales, each isolated to one
        // channel and screened back together. Longer wavelengths bend least,
        // so red gets the smallest scale — the same reason a prism splits.
        const channels: Array<[string, number, string]> = [
          ['R', maps.scale * 0.92, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'],
          ['G', maps.scale, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'],
          ['B', maps.scale * 1.08, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'],
        ]
        for (const [name, scale, matrix] of channels) {
          f.appendChild(
            el('feDisplacementMap', {
              in: 'SourceGraphic',
              in2: 'map',
              scale: String(scale),
              xChannelSelector: 'R',
              yChannelSelector: 'G',
              result: `disp${name}`,
            }),
          )
          f.appendChild(
            el('feColorMatrix', {
              in: `disp${name}`,
              type: 'matrix',
              values: matrix,
              result: `chan${name}`,
            }),
          )
        }
        f.appendChild(
          el('feBlend', { in: 'chanR', in2: 'chanG', mode: 'screen', result: 'rg' }),
        )
        f.appendChild(
          el('feBlend', { in: 'rg', in2: 'chanB', mode: 'screen', result: 'refracted' }),
        )
      } else {
        f.appendChild(
          el('feDisplacementMap', {
            in: 'SourceGraphic',
            in2: 'map',
            scale: String(maps.scale),
            xChannelSelector: 'R',
            yChannelSelector: 'G',
            result: 'refracted',
          }),
        )
      }

      f.appendChild(
        el('feGaussianBlur', {
          in: 'refracted',
          stdDeviation: String(blur),
          result: 'frosted',
        }),
      )

      host.appendChild(f)
      filter = f

      // Saturation stays in CSS: it is what makes glass read as glass, and
      // running it here would put it before the blur rather than after.
      const post = opts.postFilter ?? 'saturate(180%)'
      element.style.backdropFilter = `url(#${id}) ${post}`
      ;(element.style as CSSStyleDeclaration & { webkitBackdropFilter?: string })
        .webkitBackdropFilter = `url(#${id}) ${post}`
      element.classList.add('glass--refract')
    }

    const measure = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) return
      build(rect.width, rect.height)
    }

    // Debounce to a frame: rebuilding the map is a full per-pixel pass, and a
    // window drag fires resize continuously.
    const schedule = () => {
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }

    measure()
    const observer = new ResizeObserver(schedule)
    observer.observe(element)

    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      filter?.remove()
      element.classList.remove('glass--refract', 'glass--mapped')
      element.style.removeProperty('--glass-specular')
      element.style.removeProperty('--glass-specular-opacity')
      element.style.backdropFilter = ''
      ;(element.style as CSSStyleDeclaration & { webkitBackdropFilter?: string })
        .webkitBackdropFilter = ''
    }
  }, [ref])
}
