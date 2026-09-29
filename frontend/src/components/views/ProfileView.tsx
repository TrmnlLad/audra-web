import { CalendarDays, Clock, Disc3, Heart, ListMusic, LogOut, Music2 } from 'lucide-react'
import type { Profile } from '@/api/profiles'
import { fetchLiked, fetchRecents } from '@/api/library'
import { useAsyncData } from '@/hooks/useAsyncData'
import { useBreakpoint } from '@/hooks/useBreakpoint'
import { useLibrary } from '@/contexts/LibraryContext'
import { playlistLibrarySubtitle } from '@/lib/libraryLabels'
import { albumCover } from '@/lib/trackCover'
import { MediaCard } from '@/components/main/MediaCard'
import { TrackList } from '@/components/main/TrackList'
import { Loading } from '@/components/ui/Status'
import { MetadataSourceSelector } from '@/components/settings/MetadataSourceSelector'
import { cn } from '@/lib/cn'

interface ProfileViewProps {
  profile: Profile
  onOpenLiked: () => void
  onOpenAlbum: (id: string) => void
  onOpenPlaylist: (id: number) => void
  onLogout: () => void
  onProfileUpdate: (profile: Profile) => void
}

const PREVIEW_LIMIT = 5

// --- Targeted "love note" easter egg --------------------------------------- //
// Renders a pink-hearts background + message on ONE profile only, matched by
// username. Set to the preview account first; flip to the real one when ready.
const LOVE_NOTE_USERNAMES = ['MatryoshkaDoll6', 'Sloth'] // Matryoshka, Sid_man
const LOVE_NOTE_TEXT = 'I love you Akina'

export function ProfileView({
  profile,
  onOpenLiked,
  onOpenAlbum,
  onOpenPlaylist,
  onLogout,
  onProfileUpdate,
}: ProfileViewProps) {
  const { likedIds, userPlaylists, savedAlbums, refreshPlaylists, refreshLiked } =
    useLibrary()
  const isMobile = useBreakpoint() === 'mobile'

  const handleLibrarySynced = () => {
    void refreshPlaylists()
    void refreshLiked()
  }

  const { data: liked, loading } = useAsyncData(
    () => fetchLiked(profile.id),
    [profile.id, likedIds.size],
  )
  const { data: recents } = useAsyncData(
    () => fetchRecents(profile.id),
    [profile.id],
  )

  const likedTracks = liked ?? []
  const recentTracks = recents ?? []
  const accent = profile.accent_color || '#1db954'
  const initial = profile.display_name.trim().charAt(0).toUpperCase() || 'A'
  const showLoveNote = LOVE_NOTE_USERNAMES.some(
    (u) => u.toLowerCase() === profile.username.toLowerCase(),
  )

  const created = new Date(profile.created_at)
  const joined = created.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  })
  const joinedFull = created.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
  const daysOnAudra = Math.max(
    0,
    Math.floor((Date.now() - created.getTime()) / 86_400_000),
  )
  // Real-ish derived "minutes of liked music" from saved track durations.
  const likedMinutes = Math.round(
    likedTracks.reduce((sum, t) => sum + (t.duration || 0), 0) / 60,
  )

  return (
    <div className={cn('relative pb-10', showLoveNote && 'isolate')}>
      {showLoveNote ? <LoveNote /> : null}
      <div className="relative z-10">
      {/* Hero */}
      <div
        className={cn(
          'flex flex-col items-center gap-4 px-4 pb-6 pt-8 sm:flex-row sm:items-end sm:gap-6 sm:px-6 sm:pb-8 sm:pt-16',
          isMobile && 'pt-6',
        )}
        style={{
          backgroundImage: `linear-gradient(180deg, ${accent}40 0%, ${accent}14 45%, rgba(18,18,18,0) 100%)`,
        }}
      >
        <div
          className={cn(
            'flex shrink-0 items-center justify-center rounded-full font-extrabold text-white shadow-card',
            isMobile ? 'h-24 w-24 text-4xl' : 'h-36 w-36 text-6xl sm:h-44 sm:w-44 sm:text-7xl',
          )}
          style={{
            backgroundImage: `linear-gradient(145deg, ${accent} 0%, ${accent}66 100%)`,
          }}
          aria-hidden
        >
          {initial}
        </div>
        <div className="min-w-0 pb-1 text-center sm:text-left">
          <p className="text-label font-semibold text-content">Profile</p>
          <h1
            className={cn(
              'mt-1 line-clamp-2 break-words font-extrabold text-content',
              isMobile ? 'text-3xl' : 'mt-2 text-4xl sm:text-5xl md:text-7xl',
            )}
          >
            {profile.display_name}
          </h1>
          <p className="mt-3 text-label text-subdued">@{profile.username}</p>
          {profile.bio ? (
            <p className="mx-auto mt-3 max-w-md text-body text-content/90 sm:mx-0">
              {profile.bio}
            </p>
          ) : null}
          <p className="mt-4 flex flex-wrap items-center justify-center gap-x-1.5 text-label text-subdued sm:justify-start">
            <span className="font-semibold text-content">{userPlaylists.length}</span>
            Playlists
            <span className="px-1 text-muted">·</span>
            <span className="font-semibold text-content">{likedTracks.length}</span>
            Liked songs
            <span className="px-1 text-muted">·</span>
            <span className="font-semibold text-content">{savedAlbums.length}</span>
            Albums
          </p>
        </div>
      </div>

      {/* Stat cards */}
      <div className="grid grid-cols-2 gap-2 px-4 pt-2 sm:gap-3 sm:px-6 md:grid-cols-4">
        <StatCard icon={<Heart size={18} />} label="Liked songs" value={`${likedTracks.length}`} accent={accent} />
        <StatCard icon={<ListMusic size={18} />} label="Playlists" value={`${userPlaylists.length}`} accent={accent} />
        <StatCard icon={<Disc3 size={18} />} label="Saved albums" value={`${savedAlbums.length}`} accent={accent} />
        <StatCard icon={<Clock size={18} />} label="Liked minutes" value={`${likedMinutes}`} accent={accent} />
      </div>

      {showLoveNote ? <LoveNoteBanner /> : null}

      <div className="px-4 sm:px-6">
        <MetadataSourceSelector
          profile={profile}
          onProfileUpdate={onProfileUpdate}
          onLibrarySynced={handleLibrarySynced}
        />
      </div>

      {/* Account details */}
      <section className="px-4 pt-8 sm:px-6">
        <h2 className="mb-3 text-section font-bold text-content">Account details</h2>
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-card bg-line sm:grid-cols-2">
          <DetailRow icon={<CalendarDays size={16} />} label="Member since" value={joinedFull} />
          <DetailRow icon={<Music2 size={16} />} label="Username" value={`@${profile.username}`} />
          <DetailRow icon={<Clock size={16} />} label="Days on Audra" value={`${daysOnAudra} ${daysOnAudra === 1 ? 'day' : 'days'}`} />
          <DetailRow icon={<Heart size={16} />} label="Plan" value="Audra Free" />
        </div>
        <p className="mt-2 px-1 text-label text-muted">
          Joined {joined} · Account #{profile.id}
        </p>
        <button
          type="button"
          onClick={onLogout}
          className="mt-4 inline-flex items-center gap-2 rounded-pill border border-line bg-elevated px-5 py-2.5 text-label font-bold text-content transition-colors hover:bg-elevated-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
        >
          <LogOut size={16} />
          Log out
        </button>
      </section>

      {/* Liked songs preview */}
      {loading ? (
        <Loading />
      ) : likedTracks.length > 0 ? (
        <section className="px-2 pt-8 sm:px-4">
          <SectionHeader title="Liked songs" onShowAll={onOpenLiked} />
          <TrackList tracks={likedTracks.slice(0, PREVIEW_LIMIT)} />
        </section>
      ) : null}

      {userPlaylists.length > 0 ? (
        <section className="px-2 pt-8 sm:px-4">
          <SectionHeader title="Your playlists" />
          <CardGrid>
            {userPlaylists.slice(0, 6).map((p) => (
              <MediaCard
                key={p.id}
                title={p.name}
                subtitle={playlistLibrarySubtitle(p.track_count)}
                image={p.cover}
                kind="playlist"
                onOpen={() => onOpenPlaylist(p.id)}
              />
            ))}
          </CardGrid>
        </section>
      ) : null}

      {savedAlbums.length > 0 ? (
        <section className="px-2 pt-8 sm:px-4">
          <SectionHeader title="Saved albums" />
          <CardGrid>
            {savedAlbums.slice(0, 6).map((a) => (
              <MediaCard
                key={a.id}
                title={a.title}
                subtitle={a.artist}
                image={albumCover(a)}
                kind="album"
                onOpen={() => onOpenAlbum(a.id)}
              />
            ))}
          </CardGrid>
        </section>
      ) : null}

      {/* Recently played */}
      {recentTracks.length > 0 ? (
        <section className="px-2 pt-8 sm:px-4">
          <SectionHeader title="Recently played" />
          <TrackList tracks={recentTracks.slice(0, PREVIEW_LIMIT)} prefetchSurface="recents" />
        </section>
      ) : null}
      </div>
    </div>
  )
}

/**
 * Decorative full-bleed background for the targeted profile: a soft field of
 * pink hearts plus a repeating "I love you Akina" watermark. Purely cosmetic
 * (pointer-events-none) and sits behind the profile content.
 */
function LoveNote() {
  // Scattered hearts: [left％, top％, size, opacity, durationS, delayS, rotateDeg]
  const hearts: ReadonlyArray<
    readonly [number, number, number, number, number, number, number]
  > = [
    [6, 8, 26, 0.5, 5.5, 0, -12],
    [18, 26, 18, 0.4, 6.5, 0.8, 8],
    [30, 12, 32, 0.55, 5, 1.4, -6],
    [44, 30, 20, 0.45, 7, 0.3, 10],
    [58, 10, 24, 0.5, 6, 1.1, -10],
    [72, 24, 30, 0.5, 5.8, 0.6, 6],
    [86, 9, 22, 0.45, 6.8, 1.8, -8],
    [12, 48, 28, 0.5, 6.2, 2.2, 12],
    [34, 56, 18, 0.4, 5.4, 0.9, -14],
    [50, 46, 34, 0.55, 6.6, 1.5, 4],
    [66, 58, 22, 0.45, 5.2, 0.4, -6],
    [82, 50, 28, 0.5, 7.2, 2, 10],
    [8, 74, 24, 0.5, 6, 1.2, -10],
    [26, 84, 30, 0.5, 5.6, 0.7, 8],
    [48, 76, 20, 0.45, 6.9, 1.9, -12],
    [64, 88, 26, 0.5, 5.3, 1, 6],
    [80, 78, 32, 0.55, 6.4, 0.5, -8],
    [92, 64, 18, 0.4, 7, 2.4, 12],
  ]

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
    >
      {/* Soft pink glow wash */}
      <div className="absolute inset-0 bg-gradient-to-b from-pink-500/15 via-pink-400/5 to-transparent" />

      {/* Repeating watermark text */}
      <div className="absolute inset-0 flex select-none flex-col justify-center gap-8 [transform:rotate(-12deg)_scale(1)]">
        {Array.from({ length: 7 }).map((_, row) => (
          <p
            key={row}
            className="whitespace-nowrap text-center text-2xl font-extrabold tracking-wide text-pink-400/15 sm:text-3xl"
          >
            {`${LOVE_NOTE_TEXT}\u2003\u2003`.repeat(8)}
          </p>
        ))}
      </div>

      {/* Floating hearts */}
      {hearts.map(([left, top, size, opacity, dur, delay, rot], i) => (
        <Heart
          key={i}
          className="love-heart absolute text-pink-400"
          style={
            {
              left: `${left}%`,
              top: `${top}%`,
              width: size,
              height: size,
              color: '#ff7eb6',
              opacity,
              '--heart-dur': `${dur}s`,
              '--heart-delay': `${delay}s`,
              '--heart-rot': `${rot}deg`,
            } as React.CSSProperties
          }
          fill="currentColor"
          strokeWidth={0}
        />
      ))}
    </div>
  )
}

/** Solid, readable "I love you Akina" banner shown in the content flow. */
function LoveNoteBanner() {
  return (
    <div className="flex flex-col items-center gap-2 px-4 pt-8 text-center sm:px-6">
      <Heart className="text-pink-400" size={34} fill="currentColor" strokeWidth={0} />
      <p className="text-3xl font-extrabold text-pink-300 drop-shadow-[0_2px_12px_rgba(244,114,182,0.45)] sm:text-4xl">
        {LOVE_NOTE_TEXT}
      </p>
    </div>
  )
}

function StatCard({
  icon,
  label,
  value,
  accent,
}: {
  icon: React.ReactNode
  label: string
  value: string
  accent: string
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-card bg-surface/70 p-3 sm:gap-3 sm:p-4">
      <span
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white sm:h-10 sm:w-10"
        style={{ backgroundColor: accent }}
      >
        {icon}
      </span>
      <div className="min-w-0">
        <p className="text-title font-extrabold leading-none text-content">{value}</p>
        <p className="mt-1 line-clamp-1 text-label text-subdued">{label}</p>
      </div>
    </div>
  )
}

function DetailRow({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode
  label: string
  value: string
}) {
  return (
    <div className="flex items-center gap-3 bg-panel px-4 py-3">
      <span className="text-subdued">{icon}</span>
      <span className="text-label text-subdued">{label}</span>
      <span className="ml-auto truncate text-label font-semibold text-content">
        {value}
      </span>
    </div>
  )
}

function SectionHeader({
  title,
  onShowAll,
}: {
  title: string
  onShowAll?: () => void
}) {
  return (
    <div className="mb-1 flex items-baseline justify-between px-1">
      <h2 className="text-section font-bold text-content">{title}</h2>
      {onShowAll ? (
        <button type="button" onClick={onShowAll} className="section-link">
          Show all
        </button>
      ) : null}
    </div>
  )
}

function CardGrid({ children }: { children: React.ReactNode }) {
  return (
    <div
      className={cn(
        'grid grid-cols-2 gap-x-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6',
      )}
    >
      {children}
    </div>
  )
}
