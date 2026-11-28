import { clsx, type ClassValue } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

/**
 * tailwind-merge only knows Tailwind's stock font sizes. Without this it reads
 * our semantic sizes (`text-label`, `text-caption`, ...) as colours, so
 * `cn('text-label', 'text-content')` silently dropped the size.
 * Keep in step with `theme.extend.fontSize` in tailwind.config.ts.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ['caption', 'label', 'body', 'title', 'section', 'hero'] },
  },
})

/** Merge conditional class names, resolving Tailwind conflicts. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
