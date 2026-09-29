import { Loader2 } from 'lucide-react'
import { useProfile } from '@/hooks/useProfile'
import { AuthShell } from '@/components/auth/AuthShell'
import { AudraLogo } from '@/components/ui/AudraLogo'
import { AuthPortal } from '@/pages/AuthPortal'
import { MusicLayout } from '@/layouts/MusicLayout'

/**
 * App entry. Gates the music experience behind auth:
 * no active session -> AuthPortal (log in / sign up); otherwise -> the app.
 */
export default function App() {
  const { profile, loading, setProfile, logout } = useProfile()

  if (loading) {
    return (
      <AuthShell>
        <div className="flex flex-col items-center justify-center py-10 text-center">
          <AudraLogo size={56} className="mb-6" />
          <Loader2 size={28} className="animate-spin text-sky-400" />
          <p className="mt-4 text-label text-subdued">Loading your session…</p>
        </div>
      </AuthShell>
    )
  }

  if (!profile) {
    return <AuthPortal onAuthed={setProfile} />
  }

  return <MusicLayout profile={profile} onLogout={logout} onProfileUpdate={setProfile} />
}
