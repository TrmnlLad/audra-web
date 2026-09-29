import { defineConfig, type ResolvedConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Identifies this build to running sessions.
 *
 * Hashed asset filenames only help a page that reloads. A tab left open never
 * navigates, so it keeps executing the JS it started with — which is how one
 * device ends up behaving differently from another after a deploy. The app
 * polls this value and reloads itself when it changes.
 */
const BUILD_ID = Date.now().toString(36)

/**
 * Writes the build stamp, and substitutes it into the service worker.
 *
 * Follows the configured output directory rather than assuming `dist/`: the
 * deploy agent builds into `dist.next/` and swaps it in atomically, so a site
 * being rebuilt never serves a half-written directory.
 */
function buildStamp() {
  let outDir = ''
  return {
    name: 'audra-build-stamp',
    apply: 'build' as const,
    configResolved(config: ResolvedConfig) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      const dist = outDir || resolve(fileURLToPath(new URL('./dist', import.meta.url)))
      writeFileSync(
        resolve(dist, 'build.json'),
        JSON.stringify({ id: BUILD_ID }),
      )
      const sw = resolve(dist, 'sw.js')
      try {
        writeFileSync(
          sw,
          readFileSync(sw, 'utf8').replace('__BUILD_ID__', BUILD_ID),
        )
      } catch {
        /* no worker in this build — nothing to stamp */
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), buildStamp()],
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    // Listen on all interfaces so other devices on the LAN can reach the app.
    // (The /api proxy still talks to the backend on localhost, so the backend
    // itself stays bound to 127.0.0.1.)
    host: true,
    port: 5173,
    allowedHosts: ['.trycloudflare.com', '.kurtschrute.xyz', 'localhost'],
    proxy: {
      // Forward API calls to the FastAPI + SQLAlchemy backend.
      '/api': {
        target: 'http://127.0.0.1:8234',
        changeOrigin: true,
      },
    },
  },
  // `vite preview` serves the production build. Used for sharing the app over a
  // Cloudflare quick tunnel for remote QA: it proxies /api to the local backend
  // and accepts the tunnel's *.trycloudflare.com host.
  preview: {
    host: true,
    port: 4173,
    strictPort: true,
    allowedHosts: ['.trycloudflare.com', '.kurtschrute.xyz', 'localhost'],
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8234',
        changeOrigin: true,
      },
    },
  },
})
