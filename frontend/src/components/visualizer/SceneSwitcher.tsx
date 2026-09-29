import { Aperture, AudioLines, Orbit, Sparkles } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/cn'
// Metadata only — importing the registry here would pull every shader and
// simulation into the main bundle and defeat the lazy load.
import { SCENE_META } from './scenes/meta'
import { setVisualizerSettings, useVisualizerSettings } from './settings'

const SCENE_ICONS: Record<string, LucideIcon> = {
  ribbon: AudioLines,
  orb: Orbit,
  chladni: Aperture,
}

interface SceneSwitcherProps {
  variant?: 'bar' | 'compact'
  /** Which surface family's persisted scene this switcher controls. */
  target?: 'desktop' | 'mobile'
  className?: string
}

/**
 * Scene picker.
 *
 * Lives in its own file because it renders inside always-mounted chrome (the
 * mobile now-playing header), while the settings menu beside it is only ever
 * reachable from the lazy fullscreen surface. Keeping them together would have
 * dragged the menu into the main bundle.
 */
export function SceneSwitcher({
  variant = 'bar',
  target = 'desktop',
  className,
}: SceneSwitcherProps) {
  const settings = useVisualizerSettings()
  const sceneId = target === 'mobile' ? settings.sceneId : settings.sceneIdDesktop
  const compact = variant === 'compact'

  return (
    <div
      role="radiogroup"
      aria-label="Visualizer scene"
      className={cn('viz-switcher', compact && 'viz-switcher--compact', className)}
    >
      {SCENE_META.map((scene) => {
        const Icon = SCENE_ICONS[scene.id] ?? Sparkles
        const active = scene.id === sceneId
        return (
          <button
            key={scene.id}
            type="button"
            role="radio"
            aria-checked={active}
            title={scene.description}
            aria-label={scene.name}
            onClick={() =>
              setVisualizerSettings(
                target === 'mobile' ? { sceneId: scene.id } : { sceneIdDesktop: scene.id },
              )
            }
            className={cn('viz-switcher__item', active && 'viz-switcher__item--active')}
          >
            <Icon size={compact ? 17 : 16} strokeWidth={active ? 2.2 : 1.8} />
            {compact ? null : <span>{scene.name}</span>}
          </button>
        )
      })}
    </div>
  )
}
