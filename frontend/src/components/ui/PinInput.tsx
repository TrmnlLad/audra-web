import { useEffect, useRef } from 'react'
import { cn } from '@/lib/cn'

interface PinInputProps {
  value: string
  onChange: (next: string) => void
  length?: number
  autoFocus?: boolean
  disabled?: boolean
  /** Fired when the user fills the last digit. */
  onComplete?: (value: string) => void
  ariaLabel?: string
}

/**
 * Segmented numeric PIN entry. Mobile-friendly (numeric keypad), supports
 * paste, backspace, and arrow navigation across boxes.
 */
export function PinInput({
  value,
  onChange,
  length = 4,
  autoFocus = false,
  disabled = false,
  onComplete,
  ariaLabel = 'PIN',
}: PinInputProps) {
  const refs = useRef<Array<HTMLInputElement | null>>([])
  const digits = value.split('').slice(0, length)

  useEffect(() => {
    if (autoFocus) refs.current[0]?.focus()
  }, [autoFocus])

  const setDigit = (index: number, digit: string) => {
    const arr = value.split('')
    arr[index] = digit
    const next = arr.join('').slice(0, length)
    onChange(next)
    return next
  }

  const handleChange = (index: number, raw: string) => {
    const onlyDigits = raw.replace(/\D/g, '')
    if (!onlyDigits) return
    // Support pasting/typing multiple digits at once.
    if (onlyDigits.length > 1) {
      const merged = (value.slice(0, index) + onlyDigits)
        .replace(/\D/g, '')
        .slice(0, length)
      onChange(merged)
      const focusIdx = Math.min(merged.length, length - 1)
      refs.current[focusIdx]?.focus()
      if (merged.length >= length) onComplete?.(merged)
      return
    }
    const next = setDigit(index, onlyDigits)
    if (index < length - 1) refs.current[index + 1]?.focus()
    if (next.length >= length && !next.includes('')) onComplete?.(next)
  }

  const handleKeyDown = (
    index: number,
    e: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (e.key === 'Backspace') {
      e.preventDefault()
      if (digits[index]) {
        setDigit(index, '')
      } else if (index > 0) {
        setDigit(index - 1, '')
        refs.current[index - 1]?.focus()
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      refs.current[index - 1]?.focus()
    } else if (e.key === 'ArrowRight' && index < length - 1) {
      refs.current[index + 1]?.focus()
    }
  }

  return (
    <div className="flex items-center justify-center gap-2 sm:gap-3" role="group" aria-label={ariaLabel}>
      {Array.from({ length }).map((_, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el
          }}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          pattern="[0-9]*"
          maxLength={1}
          disabled={disabled}
          aria-label={`${ariaLabel} digit ${i + 1}`}
          value={digits[i] ?? ''}
          onChange={(e) => handleChange(i, e.target.value)}
          onKeyDown={(e) => handleKeyDown(i, e)}
          onFocus={(e) => e.target.select()}
          className={cn(
            'h-14 w-12 rounded-card border bg-elevated text-center text-2xl font-bold text-content',
            'transition-colors focus:border-white/60 focus:outline-none focus:ring-2 focus:ring-white/30',
            'sm:h-16 sm:w-14',
            digits[i] ? 'border-white/40' : 'border-line',
            disabled && 'opacity-50',
          )}
        />
      ))}
    </div>
  )
}
