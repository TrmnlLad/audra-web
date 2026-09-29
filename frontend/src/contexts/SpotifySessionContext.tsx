import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { Profile } from '@/api/profiles'
import { refreshSpotifySession } from '@/api/spotifyAuth'
import { clearSpotifySessionError, onSpotifySessionError } from '@/lib/spotifySessionBus'

interface SpotifySessionState {
  needsReconnect: boolean
  message: string | null
  clear: () => void
}

const SpotifySessionContext = createContext<SpotifySessionState>({
  needsReconnect: false,
  message: null,
  clear: () => {},
})

export function useSpotifySession() {
  return useContext(SpotifySessionContext)
}

interface SpotifySessionProviderProps {
  profile: Profile
  children: ReactNode
}

export function SpotifySessionProvider({
  profile,
  children,
}: SpotifySessionProviderProps) {
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    return onSpotifySessionError((detail) => {
      if (detail.code === 'cleared') {
        setNeedsReconnect(false)
        setMessage(null)
        return
      }
      setNeedsReconnect(detail.reconnect !== false)
      setMessage(
        detail.message ??
          'Your Spotify session expired. Reconnect in Profile settings.',
      )
    })
  }, [])

  useEffect(() => {
    if (!profile.spotify_connected || profile.metadata_source !== 'spotify') {
      return
    }
    let cancelled = false
    refreshSpotifySession(profile.id)
      .then(() => {
        if (!cancelled) {
          clearSpotifySessionError()
        }
      })
      .catch(() => {
        // A failed warm refresh is surfaced when metadata calls 401.
      })
    return () => {
      cancelled = true
    }
  }, [profile.id, profile.spotify_connected, profile.metadata_source])

  return (
    <SpotifySessionContext.Provider
      value={{
        needsReconnect,
        message,
        clear: clearSpotifySessionError,
      }}
    >
      {children}
    </SpotifySessionContext.Provider>
  )
}
