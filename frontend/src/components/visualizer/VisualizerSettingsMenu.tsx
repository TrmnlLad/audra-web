import { useEffect, useRef, useState } from 'react'
import { Check, Settings2 } from 'lucide-react'
import { cn } from '@/lib/cn'
import { setVisualizerSettings, useVisualizerSettings } from './settings'
import type { QualityPreference } from './types'
import type { VisualizerStats } from './VisualizerStage'

const QUALITY_OPTIONS: ReadonlyArray<{ value: QualityPreference; label: string; hint: string }> = [
  { value: 'auto', label: 'Auto', hint: 'Matches your device, drops under load' },
  { value: 'low', label: 'Low', hint: 'Longest battery life' },
  { value: 'medium', label: 'Medium', hint: 'Balanced' },
  { value: 'high', label: 'High', hint: 'Full bloom and depth' },
  { value: 'ultra', label: 'Ultra', hint: 'Maximum particle count' },
]

interface VisualizerSettingsMenuProps {
  stats?: VisualizerStats | null
  className?: string
}

/** Quality, master switch and the performance readout. */
export function VisualizerSettingsMenu({ stats, className }: VisualizerSettingsMenuProps) {
  const settings = useVisualizerSettings()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Swallow it, or the fullscreen overlay above would close too.
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        type="button"
        aria-label="Visualizer settings"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={cn('viz-icon-btn', open && 'viz-icon-btn--active')}
      >
        <Settings2 size={18} />
      </button>

      {open ? (
        <div role="menu" className="viz-menu">
          <p className="viz-menu__label">Quality</p>
          {QUALITY_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={settings.quality === option.value}
              onClick={() => setVisualizerSettings({ quality: option.value })}
              className="viz-menu__item"
            >
              <span className="viz-menu__check">
                {settings.quality === option.value ? <Check size={14} /> : null}
              </span>
              <span className="min-w-0">
                <span className="block text-label font-semibold text-content">{option.label}</span>
                <span className="block text-caption text-muted">{option.hint}</span>
              </span>
            </button>
          ))}

          <div className="viz-menu__divider" />

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={settings.enabled}
            onClick={() => setVisualizerSettings({ enabled: !settings.enabled })}
            className="viz-menu__item"
          >
            <span className="viz-menu__check">
              {settings.enabled ? <Check size={14} /> : null}
            </span>
            <span className="text-label font-semibold text-content">Visualizer on</span>
          </button>

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={settings.showStats}
            onClick={() => setVisualizerSettings({ showStats: !settings.showStats })}
            className="viz-menu__item"
          >
            <span className="viz-menu__check">
              {settings.showStats ? <Check size={14} /> : null}
            </span>
            <span className="text-label font-semibold text-content">Show performance</span>
          </button>

          {settings.showStats && stats ? (
            <p className="viz-menu__stats">
              {stats.fps} fps · {stats.renderMs} ms · {stats.renderer} · {stats.tier}
              {stats.bpm > 0 ? ` · ${stats.bpm} bpm` : ''}
              {stats.measuring ? '' : ' · synthesised'}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
