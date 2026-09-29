import type { ButtonHTMLAttributes, Ref } from 'react'
import { cn } from '@/lib/cn'

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Accessible label — required because the content is icon-only. */
  label: string
  active?: boolean
  /** React 19 ref-as-prop; flows through the spread onto the <button>. */
  ref?: Ref<HTMLButtonElement>
}

/** Icon-only, keyboard-focusable button with subtle hover/scale feedback. */
export function IconButton({
  label,
  active = false,
  className,
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      className={cn(
        'inline-flex items-center justify-center rounded-pill text-subdued transition-all duration-150',
        'hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40',
        'active:opacity-80 sm:active:scale-95',
        active && 'text-audra',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}
