// Rasterizes icon-src.svg into the PNG icons referenced by the PWA manifest
// and iOS. Run: `node scripts/gen-icons.mjs` (re-run if the source changes).
import { Resvg } from '@resvg/resvg-js'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const svg = readFileSync(new URL('icon-src.svg', root))

/** [output path relative to frontend/, pixel size] */
const targets = [
  ['public/pwa-192.png', 192],
  ['public/pwa-512.png', 512],
  ['public/maskable-512.png', 512],
  ['public/apple-touch-icon.png', 180],
]

for (const [out, size] of targets) {
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: size } })
  const png = resvg.render().asPng()
  const dest = fileURLToPath(new URL(out, root))
  writeFileSync(dest, png)
  console.log(`wrote ${out} (${size}px, ${png.length} bytes)`)
}
