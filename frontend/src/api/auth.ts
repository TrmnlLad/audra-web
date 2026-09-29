import { api } from './client'
import type { Profile } from './profiles'

export interface LookupResult {
  exists: boolean
  has_pin: boolean
  display_name: string | null
  accent_color: string | null
}

/** Check whether a username exists and whether it already has a PIN. */
export async function lookupUser(username: string): Promise<LookupResult> {
  const { data } = await api.post<LookupResult>('/auth/lookup', { username })
  return data
}

/** First-time PIN setup for a legacy profile (no PIN yet). Logs the user in. */
export async function setPin(username: string, pin: string): Promise<Profile> {
  const { data } = await api.post<Profile>('/auth/set-pin', { username, pin })
  return data
}

/** Verify username + PIN and return the profile. */
export async function login(username: string, pin: string): Promise<Profile> {
  const { data } = await api.post<Profile>('/auth/login', { username, pin })
  return data
}

/** Extract a human-friendly error message from an axios error. */
export function authErrorMessage(err: unknown, fallback: string): string {
  if (
    typeof err === 'object' &&
    err !== null &&
    'response' in err &&
    // @ts-expect-error narrow axios error shape at runtime
    err.response?.data?.detail
  ) {
    // @ts-expect-error narrowed above
    const detail = err.response.data.detail
    if (typeof detail === 'string') return detail
    if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg)
  }
  return fallback
}
