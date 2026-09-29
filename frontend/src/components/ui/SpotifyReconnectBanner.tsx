import { AlertCircle } from 'lucide-react'

interface SpotifyReconnectBannerProps {
  message: string
  onOpenProfile: () => void
}

export function SpotifyReconnectBanner({
  message,
  onOpenProfile,
}: SpotifyReconnectBannerProps) {
  return (
    <div
      role="alert"
      className="mx-3 mb-2 flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 sm:mx-4"
    >
      <AlertCircle className="mt-0.5 shrink-0 text-amber-400" size={18} />
      <div className="min-w-0 flex-1">
        <p className="text-label font-semibold text-content">
          Spotify session expired
        </p>
        <p className="mt-0.5 text-label text-subdued">{message}</p>
      </div>
      <button
        type="button"
        onClick={onOpenProfile}
        className="shrink-0 rounded-full bg-content px-4 py-1.5 text-label font-semibold text-base transition hover:scale-[1.02]"
      >
        Reconnect
      </button>
    </div>
  )
}
