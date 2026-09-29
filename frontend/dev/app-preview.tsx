/**
 * Development preview of the real app shell.
 *
 * Mounts the actual `MusicLayout` against a real profile fetched from the
 * running backend, so chrome and layout work can be seen without going through
 * the auth portal. It only *reads* — it fetches a profile and renders. No
 * writes, no session, no data of any kind is created.
 *
 * Not part of the production build: Vite only builds index.html, and
 * tsconfig.app.json only includes src/.
 *
 * Run:  npx vite --port 5199
 *       http://localhost:5199/dev/app-preview.html?profile=3
 */

import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Profile } from '@/api/profiles'
import { MusicLayout } from '@/layouts/MusicLayout'
import '@/index.css'

const params = new URLSearchParams(location.search)
const PROFILE_ID = Number(params.get('profile') ?? 3)

function Preview() {
  const [profile, setProfile] = useState<Profile | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch(`/api/profiles/${PROFILE_ID}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      })
      .then(setProfile)
      .catch((e) => setError(String(e)))
  }, [])

  if (error) {
    return (
      <div style={{ padding: 24, color: '#fca5a5', font: '14px ui-monospace, monospace' }}>
        Failed to load profile {PROFILE_ID}: {error}
      </div>
    )
  }
  if (!profile) {
    return (
      <div style={{ padding: 24, color: '#a7a7a7', font: '14px ui-sans-serif, sans-serif' }}>
        Loading profile {PROFILE_ID}…
      </div>
    )
  }

  return (
    <MusicLayout
      profile={profile}
      onLogout={() => console.log('[preview] logout')}
      onProfileUpdate={(p) => console.log('[preview] profile update', p)}
    />
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <Preview />
  </StrictMode>,
)
