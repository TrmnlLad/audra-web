import { useId, useRef, useState } from 'react'
import { cn } from '@/lib/cn'

interface SliderProps {
  value: number
  max: number
  label: string
  onChange: (value: number) => void
  /** Live preview while dragging (seek scrub). */
  onInput?: (value: number) => void
  /**
   * When true, `onChange` is only fired on commit (pointer/mouse up).
   * Use for audio seek so mobile browsers don't spam seek requests mid-drag.
   */
  commitOnRelease?: boolean
  /**
   * Fill colour. `neutral` is the seek style: grey at rest, accent on
   * hover/drag. `audra` is brand blue at rest — volume uses it, and it must be
   * coloured at rest because touch devices have no hover state to reveal it.
   */
  tone?: 'neutral' | 'audra'
  className?: string
}

/**
 * Accessible range slider with optional commit-on-release for touch seek.
 * Uses a single native range input (no duplicate pointer handlers).
 */
export function Slider({
  value,
  max,
  label,
  onChange,
  onInput,
  commitOnRelease = false,
  tone = 'neutral',
  className,
}: SliderProps) {
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [scrub, setScrub] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)

  const display = scrub ?? value
  const pct = max > 0 ? (display / max) * 100 : 0

  const handleInput = (next: number) => {
    if (commitOnRelease) {
      setScrub(next)
      onInput?.(next)
    } else {
      onChange(next)
      onInput?.(next)
    }
  }

  const commit = (next: number) => {
    setScrub(null)
    setDragging(false)
    onChange(next)
  }

  return (
    <div
      className={cn(
        'group/slider relative flex h-6 touch-none items-center',
        dragging && 'is-dragging',
        className,
      )}
    >
      <input
        ref={inputRef}
        id={id}
        type="range"
        min={0}
        max={max}
        step={1}
        value={display}
        aria-label={label}
        onPointerDown={() => setDragging(true)}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => {
          setDragging(false)
          setScrub(null)
        }}
        onInput={(e) => handleInput(Number(e.currentTarget.value))}
        onChange={(e) => {
          const next = Number(e.currentTarget.value)
          if (commitOnRelease) commit(next)
          else onChange(next)
        }}
        className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0"
      />
      <div className="pointer-events-none relative h-1 w-full overflow-visible rounded-pill bg-white/30">
        <div
          className={cn(
            'absolute left-0 top-0 h-full rounded-pill transition-colors',
            tone === 'audra'
              ? 'bg-audra group-hover/slider:bg-audra-light peer-focus-visible:bg-audra-light group-[.is-dragging]/slider:bg-audra-light'
              : 'bg-subdued group-hover/slider:bg-accent peer-focus-visible:bg-accent group-[.is-dragging]/slider:bg-accent',
          )}
          style={{ width: `${pct}%` }}
        />
        <div
          className="slider-thumb absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-content shadow"
          style={{ left: `${pct}%` }}
        />
      </div>
    </div>
  )
}
