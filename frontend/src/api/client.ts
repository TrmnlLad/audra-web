import axios from 'axios'
import { isSpotifySessionError } from '@/lib/apiError'
import { notifySpotifySessionError } from '@/lib/spotifySessionBus'

/** Shared axios instance. Requests hit `/api/*` and are proxied to FastAPI. */
export const api = axios.create({
  baseURL: '/api',
  headers: { 'Content-Type': 'application/json' },
  timeout: 20_000,
})

api.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      if (isSpotifySessionError(error)) {
        const detail = error.response.data?.detail
        if (typeof detail === 'object' && detail !== null) {
          notifySpotifySessionError(detail as {
            code?: string
            message?: string
            reconnect?: boolean
          })
        }
      }
    }
    return Promise.reject(error)
  },
)
