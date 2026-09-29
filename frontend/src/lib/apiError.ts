import axios from 'axios'

export interface ApiErrorDetail {
  code?: string
  message?: string
  reconnect?: boolean
}

export function parseApiError(
  err: unknown,
  fallback = 'Something went wrong.',
): { text: string; detail: ApiErrorDetail | null } {
  if (axios.isAxiosError(err)) {
    const raw = err.response?.data?.detail
    if (typeof raw === 'object' && raw !== null) {
      const detail = raw as ApiErrorDetail
      const text =
        (typeof detail.message === 'string' && detail.message) ||
        fallback
      return { text, detail }
    }
    if (typeof raw === 'string' && raw) {
      return { text: raw, detail: null }
    }
    if (err.message) {
      return { text: err.message, detail: null }
    }
  }
  if (err instanceof Error && err.message) {
    return { text: err.message, detail: null }
  }
  return { text: fallback, detail: null }
}

export function isSpotifyReconnectError(err: unknown): boolean {
  const { detail } = parseApiError(err)
  return (
    detail?.reconnect === true ||
    detail?.code === 'spotify_reconnect_required'
  )
}

export function isSpotifySessionError(err: unknown): boolean {
  const { detail } = parseApiError(err)
  return (
    detail?.code === 'spotify_reconnect_required' ||
    detail?.code === 'spotify_session_error'
  )
}
