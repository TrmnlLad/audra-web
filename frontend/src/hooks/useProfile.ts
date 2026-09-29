import { useCallback, useEffect, useState } from 'react'
import { getProfile, type Profile } from '@/api/profiles'

const SESSION_KEY = 'audra.session'
const LEGACY_KEY = 'audra.activeProfileId'
// Re-require a PIN login after this long. Keeps "sessions" from living forever
// while staying out of the way for active listeners.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

interface StoredSession {
  id: number
  ts: number
}

interface ProfileState {
  profile: Profile | null
  loading: boolean
  setProfile: (profile: Profile) => void
  logout: () => void
}

function readSession(): StoredSession | null {
  const raw = localStorage.getItem(SESSION_KEY)
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as StoredSession
      if (typeof parsed?.id === 'number' && typeof parsed?.ts === 'number') {
        return parsed
      }
    } catch {
      /* fall through */
    }
  }
  // Migrate the pre-auth format (a bare profile id).
  const legacy = localStorage.getItem(LEGACY_KEY)
  if (legacy && !Number.isNaN(Number(legacy))) {
    return { id: Number(legacy), ts: Date.now() }
  }
  return null
}

/**
 * Tracks the active profile. Restores a logged-in profile from a localStorage
 * session (with a TTL); when absent/expired the app shows the auth portal.
 */
export function useProfile(): ProfileState {
  const [profile, setProfileState] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)

  const persist = useCallback((id: number) => {
    const session: StoredSession = { id, ts: Date.now() }
    localStorage.setItem(SESSION_KEY, JSON.stringify(session))
    localStorage.removeItem(LEGACY_KEY)
  }, [])

  const logout = useCallback(() => {
    localStorage.removeItem(SESSION_KEY)
    localStorage.removeItem(LEGACY_KEY)
    setProfileState(null)
  }, [])

  useEffect(() => {
    const session = readSession()
    if (!session) {
      setLoading(false)
      return
    }
    if (Date.now() - session.ts > SESSION_TTL_MS) {
      // Session timed out — require a fresh PIN login.
      localStorage.removeItem(SESSION_KEY)
      localStorage.removeItem(LEGACY_KEY)
      setLoading(false)
      return
    }
    let cancelled = false
    getProfile(session.id)
      .then((p) => {
        if (!cancelled) {
          setProfileState(p)
          persist(p.id)
        }
      })
      .catch(() => {
        localStorage.removeItem(SESSION_KEY)
        localStorage.removeItem(LEGACY_KEY)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [persist])

  const setProfile = useCallback(
    (p: Profile) => {
      persist(p.id)
      setProfileState(p)
    },
    [persist],
  )

  return { profile, loading, setProfile, logout }
}
