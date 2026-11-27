import { useRef } from 'react'
import { Aperture, BadgeCheck, Image as ImageIcon, X } from 'lucide-react'
import { fetchArtist } from '@/api/catalog'
import { useAsyncData } from '@/hooks/useAsyncData'
import { CoverArt } from '@/components/ui/CoverArt'
import { IconButton } from '@/components/ui/IconButton'
import { LyricsView } from '@/components/player/LyricsView'
import { cn } from '@/lib/cn'
import { Visualizer } from '@/components/visualizer/Visualizer'
import {
  setVisualizerSettings,
  useVisualizerSettings,
} from '@/components/visualizer/settings'
import { useAudioPulse } from '@/lib/audio/pulse'
import { trackCover } from '@/lib/trackCover'
import { usePlaybackSurface } from '@/hooks/usePlayback'
import { QueueList } from '@/components/queue/QueueList'

export type PanelTab = 'about' | 'lyrics' | 'queue'

interface RightPanelProps {
  profileId: number
  /** The open tab; the layout owns it so the player's Queue button can pick it. */
  tab: PanelTab
  onTabChange: (tab: PanelTab) => void
  onClose: () => void
  onOpenArtist: (id: string) => void
  onOpenAlbum: (id: string) => void
}

export function RightPanel({
  profileId,
  tab,
  onTabChange,
  onClose,
  onOpenArtist,
  onOpenAlbum,
}: RightPanelProps) {
  // What the panel describes is whatever is playing, on whichever device —
  // reading the local element here is what left the lyrics tab blank on a
  // session that was acting as a remote.
  const { track: current } = usePlaybackSurface()
  const { enabled, panelAmbient } = useVisualizerSettings()
  const artRef = useRef<HTMLDivElement>(null)
  const ambient = enabled && panelAmbient
  useAudioPulse(artRef, ambient)

  const artistId = current?.artist_id ?? null
  const artist = useAsyncData(
    () => (artistId ? fetchArtist(artistId, profileId) : Promise.resolve(null)),
    [artistId, profileId],
  )

  const cover = current ? trackCover(current) : null

  return (
    <aside className="shell-panel flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-line/60 px-4 py-3">
        <h2 className="line-clamp-1 text-title font-bold text-content">
          {current ? current.title : 'Now playing'}
        </h2>
        <IconButton label="Close panel" onClick={onClose} className="h-8 w-8">
          <X size={18} />
        </IconButton>
      </div>

      {current ? (
        <div className="flex shrink-0 gap-1 border-b border-line/60 px-3 py-2">
          {(['about', 'lyrics', 'queue'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => onTabChange(t)}
              aria-pressed={tab === t}
              className={cn(
                'rounded-pill px-3 py-1 text-label font-semibold capitalize transition-colors',
                tab === t
                  ? 'bg-white/10 text-content'
                  : 'text-subdued hover:text-content',
              )}
            >
              {t}
            </button>
          ))}
        </div>
      ) : null}

      {!current ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center">
          <p className="text-label text-muted">Play a track to see what's on.</p>
        </div>
      ) : tab === 'queue' ? (
        <QueueList className="min-h-0 flex-1 overflow-y-auto px-2 pb-4" />
      ) : tab === 'lyrics' ? (
        <LyricsView
          track={current}
          profileId={profileId}
          variant="panel"
          className="px-3"
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          {/* Ambient stage: the simulation runs behind the artwork rather than
              replacing it, so the panel keeps its usual scan-ability while it
              is visible during normal use. */}
          <div className="viz-panel">
            {ambient ? (
              <Visualizer surface="panel" seed={current.id} className="viz-panel__canvas" />
            ) : null}
            <div ref={artRef} className={ambient ? 'viz-art viz-panel__art' : 'viz-panel__art'}>
              <CoverArt
                src={cover}
                alt={current.title}
                seed={current.id}
                className="h-full w-full rounded-tile shadow-card"
              />
            </div>
            <button
              type="button"
              onClick={() => setVisualizerSettings({ panelAmbient: !panelAmbient })}
              aria-label={ambient ? 'Show album art only' : 'Show visualizer'}
              aria-pressed={ambient}
              title={ambient ? 'Show album art only' : 'Show visualizer'}
              className="viz-panel__toggle"
            >
              {ambient ? <ImageIcon size={14} /> : <Aperture size={14} />}
            </button>
          </div>
          <div className="mt-4 mb-8 w-full">
            <p className="truncate text-section font-bold text-content">{current.title}</p>
            <button
              type="button"
              onClick={() => current.artist_id && onOpenArtist(current.artist_id)}
              className="mt-1 block max-w-full truncate text-left text-body text-subdued transition-colors hover:text-content hover:underline"
            >
              {current.artist}
            </button>
          </div>

          {artist.data ? (
            <section className="w-full">
              <h3 className="mb-3 text-title font-bold text-content">About the artist</h3>
              <div className="w-full overflow-hidden rounded-card bg-surface">
                <button
                  type="button"
                  onClick={() => onOpenArtist(artist.data!.id)}
                  className="block w-full"
                >
                  <CoverArt
                    src={artist.data.picture_large ?? artist.data.picture}
                    alt={artist.data.name}
                    kind="artist"
                    seed={artist.data.id}
                    className="aspect-video w-full rounded-none object-cover"
                  />
                </button>
                <div className="p-4">
                  <div className="flex items-center gap-2">
                    <p className="text-title font-bold text-content">{artist.data.name}</p>
                    <BadgeCheck
                      size={18}
                      className="shrink-0 text-audra"
                      aria-label="Verified artist"
                    />
                  </div>
                  {artist.data.fans ? (
                    <p className="mt-1 text-label text-subdued">
                      {artist.data.fans.toLocaleString()} monthly listeners
                    </p>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => onOpenArtist(artist.data!.id)}
                    className="mt-4 rounded-pill border border-line px-5 py-2 text-label font-bold text-content transition-colors hover:border-content"
                  >
                    Follow
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {artist.data && artist.data.top_tracks.length > 0 ? (
            <section className="mt-6 w-full">
              <h3 className="mb-2 text-title font-bold text-content">Popular tracks</h3>
              <div className="space-y-0.5">
                {artist.data.top_tracks.slice(0, 5).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => t.album_id && onOpenAlbum(t.album_id)}
                    className="flex w-full items-center gap-3 rounded-card p-2 text-left card-hover"
                  >
                    <CoverArt
                      src={trackCover(t)}
                      alt={t.title}
                      seed={t.id}
                      className="h-10 w-10"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="line-clamp-1 text-label font-medium text-content">
                        {t.title}
                      </span>
                      <span className="line-clamp-1 text-caption text-subdued">
                        {t.artist}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          ) : null}

          <section className="mt-6 w-full">
            <h3 className="mb-2 text-title font-bold text-content">Next in queue</h3>
            <p className="text-label text-muted">
              Queue management coming soon — keep listening to build your flow.
            </p>
          </section>
        </div>
      )}
    </aside>
  )
}
