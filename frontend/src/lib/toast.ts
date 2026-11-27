/**
 * One-line confirmations ("Added to queue · Undo").
 *
 * A module-level store rather than a context: anything can confirm an action
 * (a row's menu, a sheet, the player) without threading a provider through
 * it, and the single `<Toaster>` renders whatever is current. One toast at a
 * time; a new one replaces the last, so rapid queueing never stacks a wall.
 */
import { useSyncExternalStore } from 'react'

export interface Toast {
  id: number
  message: string
  /** A second, quieter line: usually the song's title. */
  detail?: string
  action?: { label: string; run: () => void }
}

const DURATION_MS = 3_500
const DURATION_WITH_ACTION_MS = 5_000

let current: Toast | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let nextId = 1
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function showToast(toast: Omit<Toast, 'id'>): void {
  if (timer) clearTimeout(timer)
  current = { ...toast, id: nextId++ }
  emit()
  timer = setTimeout(dismissToast, toast.action ? DURATION_WITH_ACTION_MS : DURATION_MS)
}

export function dismissToast(): void {
  if (timer) clearTimeout(timer)
  timer = null
  if (current === null) return
  current = null
  emit()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useToast(): Toast | null {
  return useSyncExternalStore(subscribe, () => current, () => null)
}
