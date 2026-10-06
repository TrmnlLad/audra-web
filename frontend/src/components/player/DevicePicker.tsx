import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  Laptop2,
  Loader2,
  Monitor,
  Smartphone,
  Tablet,
  X,
} from 'lucide-react'
import type { RemoteDevice } from '@/api/devices'
import { useDevices } from '@/contexts/DeviceContext'
import { usePlayer } from '@/contexts/PlayerContext'
import { cn } from '@/lib/cn'
import { formatTime } from '@/lib/time'
import { detectDeviceKind } from '@/lib/deviceIdentity'
import { useBackDismiss } from '@/lib/appHistory'

interface DevicePickerProps {
  open: boolean
  onClose: () => void
}

function DeviceIcon({ kind, size = 20 }: { kind: RemoteDevice['kind']; size?: number }) {
  if (kind === 'phone') return <Smartphone size={size} />
  if (kind === 'tablet') return <Tablet size={size} />
  if (kind === 'desktop') return <Monitor size={size} />
  return <Laptop2 size={size} />
}

/** Three bars that only move while something is actually playing. */
function PlayingBars() {
  return (
    <span className="device-bars" aria-label="Playing">
      <i />
      <i />
      <i />
    </span>
  )
}

/**
 * "Connect to a device" — pick where playback happens.
 *
 * Shows this device plus every other session signed in to the same profile,
 * with what each is playing. Choosing another device hands the queue over at
 * the exact position and stops local audio, so sound never comes from two
 * places at once. The row with the check is wherever the music currently is,
 * which is also how you get it back: tap this device.
 */
export function DevicePicker({ open, onClose }: DevicePickerProps) {
  useBackDismiss(open, onClose, 'device-picker')
  const { deviceName, others, remote, transferringTo, selectDevice, playHere } =
    useDevices()
  const { current, isPlaying } = usePlayer()
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const t = window.setTimeout(() => closeRef.current?.focus(), 120)
    return () => {
      document.body.style.overflow = prev
      window.clearTimeout(t)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !transferringTo) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, transferringTo])

  if (!open) return null

  const activeId = remote?.device.id ?? null
  const online = others.filter((d) => d.online)
  const offline = others.filter((d) => !d.online)
  // Something has to be loaded *somewhere* for a pick to mean anything: here,
  // on the device being controlled, or on the device being tapped (which
  // connects to it).
  const canTransfer = !!current || !!remote?.track
  const anyMusic = canTransfer || online.some((d) => !!d.track_id)
  const selfKind = detectDeviceKind()

  const handlePick = async (target: RemoteDevice) => {
    if (transferringTo || target.id === activeId) return
    await selectDevice(target.id)
    onClose()
  }

  const handlePlayHere = () => {
    if (transferringTo || !remote) return
    void playHere()
    onClose()
  }

  return createPortal(
    <div
      className="device-picker-root"
      role="presentation"
      onMouseDown={transferringTo ? undefined : onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="device-picker-title"
        className="device-picker-dialog"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="device-picker-header">
          <div className="min-w-0 flex-1">
            <h2 id="device-picker-title" className="device-picker-title">
              {remote ? 'Playing on another device' : 'Connect to a device'}
            </h2>
            <p className="device-picker-subtitle">
              {anyMusic
                ? 'Pick where the music plays.'
                : 'Play something first to hand it off.'}
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            disabled={!!transferringTo}
            aria-label="Close"
            className="device-picker-close"
          >
            <X size={20} />
          </button>
        </header>

        <div className="device-picker-body">
          {/* This device — always first, always present. While the music is
              elsewhere this row is the way home, so it stays a real button. */}
          {remote ? (
            <button
              type="button"
              onClick={handlePlayHere}
              className="device-row device-row--action"
            >
              <span className="device-row__icon">
                <DeviceIcon kind={selfKind} />
              </span>
              <div className="min-w-0 flex-1 text-left">
                <p className="device-row__name">{deviceName}</p>
                <p className="device-row__meta">This device · tap to play here</p>
              </div>
              <span className="device-row__dot" aria-hidden />
            </button>
          ) : (
            <div className="device-row device-row--current" aria-current="true">
              <span className="device-row__icon device-row__icon--active">
                <DeviceIcon kind={selfKind} />
              </span>
              <div className="min-w-0 flex-1 text-left">
                <p className="device-row__name">{deviceName}</p>
                <p className="device-row__meta">
                  This device
                  {isPlaying && current ? ` · playing ${current.title}` : ''}
                </p>
              </div>
              {isPlaying ? <PlayingBars /> : <Check size={18} className="shrink-0 text-audra" />}
            </div>
          )}

          {online.length > 0 ? (
            <p className="device-picker-section">Available</p>
          ) : null}
          {online.map((d) => {
            const busy = transferringTo === d.id
            const isActive = d.id === activeId
            return (
              <button
                key={d.id}
                type="button"
                disabled={!!transferringTo || isActive || (!canTransfer && !d.track_id)}
                onClick={() => void handlePick(d)}
                className={cn(
                  'device-row device-row--action',
                  isActive && 'device-row--current',
                )}
                aria-current={isActive || undefined}
              >
                <span
                  className={cn(
                    'device-row__icon',
                    isActive && 'device-row__icon--active',
                  )}
                >
                  <DeviceIcon kind={d.kind} />
                </span>
                <div className="min-w-0 flex-1 text-left">
                  <p className="device-row__name">{d.name}</p>
                  <p className="device-row__meta">
                    {d.is_playing && d.track_title
                      ? `${d.track_title}${
                          d.duration_sec
                            ? ` · ${formatTime(d.position_sec)} / ${formatTime(d.duration_sec)}`
                            : ''
                        }`
                      : d.track_title
                        ? `Paused · ${d.track_title}`
                        : isActive
                          ? 'Paused'
                          : 'Ready'}
                  </p>
                </div>
                {busy ? (
                  <Loader2 size={18} className="shrink-0 animate-spin text-subdued" />
                ) : d.is_playing ? (
                  <PlayingBars />
                ) : isActive ? (
                  <Check size={18} className="shrink-0 text-audra" />
                ) : (
                  <span className="device-row__dot" aria-hidden />
                )}
              </button>
            )
          })}

          {offline.length > 0 ? (
            <>
              <p className="device-picker-section">Not available</p>
              {offline.map((d) => (
                <div key={d.id} className="device-row device-row--offline">
                  <span className="device-row__icon">
                    <DeviceIcon kind={d.kind} />
                  </span>
                  <div className="min-w-0 flex-1 text-left">
                    <p className="device-row__name">{d.name}</p>
                    <p className="device-row__meta">Offline</p>
                  </div>
                </div>
              ))}
            </>
          ) : null}

          {others.length === 0 ? (
            <p className="device-picker-hint">
              Open Audra on another device while signed in as the same profile
              and it will appear here.
            </p>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
