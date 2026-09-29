import { Loader2 } from 'lucide-react'

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-20 text-subdued">
      <Loader2 className="animate-spin" size={20} />
      <span className="text-label">{label}</span>
    </div>
  )
}

export function ErrorState({
  message,
  title = 'Something went wrong',
  action,
}: {
  message: string
  title?: string
  action?: { label: string; onClick: () => void }
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
      <p className="text-title font-bold text-content">{title}</p>
      <p className="max-w-md text-label text-subdued">{message}</p>
      {action ? (
        <button
          type="button"
          onClick={action.onClick}
          className="rounded-full bg-content px-5 py-2 text-label font-semibold text-base"
        >
          {action.label}
        </button>
      ) : null}
    </div>
  )
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-20 text-center">
      <p className="text-title font-bold text-content">{title}</p>
      {hint ? <p className="max-w-md text-label text-subdued">{hint}</p> : null}
    </div>
  )
}
