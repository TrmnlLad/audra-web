import { api } from './client'
import type { Track } from '@/types'

/** One upcoming song as a device reports it, for screens controlling it. */
export interface QueueItem {
  id: string
  title: string
  artist?: string | null
  cover?: string | null
  explicit?: boolean
  /** Queued by hand rather than just the rest of the album or playlist. */
  queued?: boolean
}

export interface RemoteDevice {
  id: string
  name: string
  kind: 'phone' | 'tablet' | 'laptop' | 'desktop'
  online: boolean
  is_playing: boolean
  track_id?: string | null
  track_title?: string | null
  track_artist?: string | null
  track_cover?: string | null
  position_sec: number
  /** Same position at millisecond resolution; 0 on a device that predates it. */
  position_ms: number
  /** How long ago the server saw that position measured. */
  position_age_ms: number
  duration_sec: number
  volume: number
  /** Highest command id this device has executed — the optimistic-UI ack. */
  last_command_id: number
  /** What plays next there; null/absent from a build that does not report it. */
  up_next?: QueueItem[] | null
  /** Length of the whole up-next list (`up_next` may be its first part). */
  up_next_total?: number
}

export interface DeviceSnapshot {
  /** Opaque; hand it back to `watchDevices` to park until state changes. */
  fingerprint: string
  devices: RemoteDevice[]
}

export interface TransferPayload {
  queue: Track[]
  index: number
  position: number
  playing: boolean
}

export type DeviceCommandName =
  | 'transfer'
  | 'play'
  | 'pause'
  | 'next'
  | 'prev'
  | 'seek'
  | 'volume'
  | 'yield'
  /** Add `queue[0]` to the device's queue: `mode` "next" plays it next. */
  | 'enqueue'

export interface DeviceCommand {
  id: number
  command: DeviceCommandName
  /** Epoch ms after which this must not run (a reply delivered to a frozen phone). */
  expires_at_ms?: number | null
  payload?:
    | (Partial<TransferPayload> & {
        position?: number
        value?: number
        /** For `yield`: the device asking playback to come back to it. */
        to?: string
        /** For `enqueue`: "next" (play next) or "end" (add to queue). */
        mode?: 'next' | 'end'
      })
    | null
}

export async function registerDevice(params: {
  deviceId: string
  profileId: number
  name: string
  kind: string
}): Promise<RemoteDevice> {
  const { data } = await api.post<RemoteDevice>('/devices/register', {
    device_id: params.deviceId,
    profile_id: params.profileId,
    name: params.name,
    kind: params.kind,
  })
  return data
}

export interface HeartbeatParams {
  deviceId: string
  profileId: number
  isPlaying: boolean
  trackId?: string | null
  trackTitle?: string | null
  trackArtist?: string | null
  trackCover?: string | null
  positionSec: number
  durationSec: number
  volume: number
  lastCommandId: number
  /** Identity rides on every beat, so a missing row is recreated, not ignored. */
  name?: string
  kind?: string
  /** This device's upcoming songs, so a controlling screen can show them. */
  upNext?: QueueItem[]
  upNextTotal?: number
}

/** The wire shape of a heartbeat — one builder so every sender agrees. */
export function heartbeatBody(params: HeartbeatParams) {
  return {
    device_id: params.deviceId,
    profile_id: params.profileId,
    is_playing: params.isPlaying,
    track_id: params.trackId ?? null,
    track_title: params.trackTitle ?? null,
    track_artist: params.trackArtist ?? null,
    track_cover: params.trackCover ?? null,
    position_sec: Math.round(params.positionSec),
    // Whole seconds carry up to half a second of error, which is enough to
    // highlight the wrong lyric line on a mirroring screen.
    position_ms: Math.round(params.positionSec * 1000),
    duration_sec: Math.round(params.durationSec),
    volume: Math.round(params.volume),
    last_command_id: params.lastCommandId,
    name: params.name ?? null,
    kind: params.kind ?? null,
    up_next: params.upNext ?? null,
    up_next_total: params.upNextTotal ?? 0,
  }
}

/** The server no longer knows this device (410 from the command poll). */
export function isUnregistered(err: unknown): boolean {
  return (err as { response?: { status?: number } } | null)?.response?.status === 410
}

/**
 * Report state and get the profile's device list back in one round trip.
 * Folded together because the picker wants peers exactly as often as we beat.
 */
export async function heartbeat(params: HeartbeatParams): Promise<RemoteDevice[]> {
  const { data } = await api.post<RemoteDevice[]>('/devices/heartbeat', heartbeatBody(params))
  return data
}

/**
 * Send a heartbeat that survives the page going away.
 *
 * A normal request from a `pagehide` handler is cancelled with the document;
 * `sendBeacon` is queued by the browser and delivered after. Same endpoint,
 * same body, response ignored — the server folds it into play-through
 * telemetry exactly like any other beat. Returns false when the browser
 * refused to queue it, so the caller can fall back to a normal request.
 */
export function heartbeatBeacon(params: HeartbeatParams): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
    return false
  }
  const blob = new Blob([JSON.stringify(heartbeatBody(params))], {
    type: 'application/json',
  })
  try {
    return navigator.sendBeacon('/api/devices/heartbeat', blob)
  } catch {
    return false
  }
}

/**
 * Long-poll the profile's devices: returns as soon as the state differs from
 * `fingerprint`, or empty-handed when the wait budget runs out.
 */
export async function watchDevices(params: {
  profileId: number
  fingerprint: string
  waitSec: number
  signal?: AbortSignal
}): Promise<DeviceSnapshot> {
  const { data } = await api.get<DeviceSnapshot>('/devices/watch', {
    params: {
      profile_id: params.profileId,
      fingerprint: params.fingerprint,
      wait: params.waitSec,
    },
    timeout: (params.waitSec + 15) * 1000,
    signal: params.signal,
  })
  return data
}

/** Queue a command for another device; resolves to the ack id. */
export async function sendDeviceCommand(
  targetDeviceId: string,
  command: DeviceCommandName,
  payload?: Record<string, unknown>,
): Promise<number> {
  const { data } = await api.post<{ id: number }>(
    `/devices/${encodeURIComponent(targetDeviceId)}/command`,
    { command, payload: payload ?? null },
  )
  return data.id
}

/** Withdraw everything still queued for a device that is not answering. */
export async function cancelDeviceCommands(targetDeviceId: string): Promise<void> {
  await api.delete(`/devices/${encodeURIComponent(targetDeviceId)}/commands`)
}

/** Fetch and consume this device's pending commands, parking until one lands. */
export async function pollDeviceCommands(
  deviceId: string,
  waitSec = 0,
  signal?: AbortSignal,
): Promise<DeviceCommand[]> {
  const { data } = await api.get<DeviceCommand[]>(
    `/devices/${encodeURIComponent(deviceId)}/commands`,
    {
      params: waitSec ? { wait: waitSec } : undefined,
      timeout: (waitSec + 15) * 1000,
      signal,
    },
  )
  return data
}
