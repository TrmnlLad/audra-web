import { useState } from 'react'
import { ChevronLeft, Loader2 } from 'lucide-react'
import type { Profile } from '@/api/profiles'
import { authErrorMessage, login, lookupUser, setPin as setPinApi } from '@/api/auth'
import { AuthShell } from '@/components/auth/AuthShell'
import { AudraLogo } from '@/components/ui/AudraLogo'
import { CreateProfile } from '@/pages/CreateProfile'
import { PinInput } from '@/components/ui/PinInput'
import { cn } from '@/lib/cn'

const PIN_LENGTH = 4
const DEFAULT_ACCENT = '#38bdf8'

interface AuthPortalProps {
  onAuthed: (profile: Profile) => void
}

/** Entry portal: log in with username + PIN, or switch to sign up. */
export function AuthPortal({ onAuthed }: AuthPortalProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login')

  if (mode === 'signup') {
    return (
      <CreateProfile onCreated={onAuthed} onSwitchToLogin={() => setMode('login')} />
    )
  }
  return <LoginView onAuthed={onAuthed} onSwitchToSignup={() => setMode('signup')} />
}

type Step = 'username' | 'enter' | 'setup'

function LoginView({
  onAuthed,
  onSwitchToSignup,
}: {
  onAuthed: (profile: Profile) => void
  onSwitchToSignup: () => void
}) {
  const [step, setStep] = useState<Step>('username')
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState<string | null>(null)
  const [accent, setAccent] = useState<string>(DEFAULT_ACCENT)
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resetToUsername = () => {
    setStep('username')
    setPin('')
    setConfirmPin('')
    setError(null)
  }

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault()
    const u = username.trim()
    if (u.length < 1 || busy) return
    setBusy(true)
    setError(null)
    try {
      const res = await lookupUser(u)
      if (!res.exists) {
        setError('No profile found with that username.')
        return
      }
      setDisplayName(res.display_name)
      setAccent(res.accent_color || DEFAULT_ACCENT)
      setPin('')
      setConfirmPin('')
      setStep(res.has_pin ? 'enter' : 'setup')
    } catch (err) {
      setError(authErrorMessage(err, 'Could not reach the server. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  const handleLogin = async (value?: string) => {
    const code = value ?? pin
    if (code.length !== PIN_LENGTH || busy) return
    setBusy(true)
    setError(null)
    try {
      const profile = await login(username.trim(), code)
      onAuthed(profile)
    } catch (err) {
      setError(authErrorMessage(err, 'Incorrect PIN. Try again.'))
      setPin('')
    } finally {
      setBusy(false)
    }
  }

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pin.length !== PIN_LENGTH) return
    if (pin !== confirmPin) {
      setError('Your PINs do not match.')
      return
    }
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const profile = await setPinApi(username.trim(), pin)
      onAuthed(profile)
    } catch (err) {
      setError(authErrorMessage(err, 'Could not set your PIN. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthShell accent={accent}>
      <div className="mb-6 flex flex-col items-center text-center">
        <AudraLogo size={48} className="mb-4" />
        {step === 'username' ? (
          <>
            <h1 className="text-section font-extrabold text-content">
              Welcome to Audra
            </h1>
            <p className="mt-1 text-label text-subdued">
              Log in to your profile to keep listening.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-section font-extrabold text-content">
              {displayName ? `Hi, ${displayName}` : 'Welcome back'}
            </h1>
            <p className="mt-1 text-label text-subdued">
              {step === 'setup'
                ? 'Set a PIN to secure your profile. You will use it to log in.'
                : 'Enter your PIN to continue.'}
            </p>
          </>
        )}
      </div>

      {step === 'username' ? (
        <form onSubmit={handleLookup} className="space-y-4">
          <label className="block">
            <span className="mb-1.5 block text-label font-semibold text-content">
              Username
            </span>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="your_username"
              autoComplete="username"
              autoCapitalize="none"
              autoFocus
              className={inputClass}
            />
          </label>

          {error ? <ErrorNote message={error} /> : null}

          <button
            type="submit"
            disabled={busy || username.trim().length < 1}
            className={primaryBtn(!busy && username.trim().length >= 1)}
          >
            {busy ? <Loader2 size={18} className="animate-spin" /> : null}
            Continue
          </button>

          <p className="pt-1 text-center text-label text-subdued">
            New to Audra?{' '}
            <button
              type="button"
              onClick={onSwitchToSignup}
              className="font-bold text-sky-300 underline-offset-2 hover:underline"
            >
              Create a profile
            </button>
          </p>
        </form>
      ) : null}

      {step === 'enter' ? (
        <div className="space-y-5">
          <PinInput
            value={pin}
            onChange={setPin}
            length={PIN_LENGTH}
            autoFocus
            disabled={busy}
            onComplete={handleLogin}
            ariaLabel="PIN"
          />
          {error ? <ErrorNote message={error} /> : null}
          <button
            type="button"
            onClick={() => handleLogin()}
            disabled={busy || pin.length !== PIN_LENGTH}
            className={primaryBtn(!busy && pin.length === PIN_LENGTH)}
          >
            {busy ? <Loader2 size={18} className="animate-spin" /> : null}
            Log in
          </button>
          <BackToUsername onClick={resetToUsername} username={username} />
        </div>
      ) : null}

      {step === 'setup' ? (
        <form onSubmit={handleSetup} className="space-y-5">
          <div>
            <span className="mb-1.5 block text-center text-label font-semibold text-content">
              Choose a {PIN_LENGTH}-digit PIN
            </span>
            <PinInput
              value={pin}
              onChange={setPin}
              length={PIN_LENGTH}
              autoFocus
              disabled={busy}
              ariaLabel="New PIN"
            />
          </div>
          <div>
            <span className="mb-1.5 block text-center text-label font-semibold text-content">
              Confirm PIN
            </span>
            <PinInput
              value={confirmPin}
              onChange={setConfirmPin}
              length={PIN_LENGTH}
              disabled={busy}
              ariaLabel="Confirm PIN"
            />
          </div>
          {error ? <ErrorNote message={error} /> : null}
          <button
            type="submit"
            disabled={busy || pin.length !== PIN_LENGTH || confirmPin.length !== PIN_LENGTH}
            className={primaryBtn(
              !busy && pin.length === PIN_LENGTH && confirmPin.length === PIN_LENGTH,
            )}
          >
            {busy ? <Loader2 size={18} className="animate-spin" /> : null}
            Set PIN & continue
          </button>
          <BackToUsername onClick={resetToUsername} username={username} />
        </form>
      ) : null}
    </AuthShell>
  )
}

function BackToUsername({
  onClick,
  username,
}: {
  onClick: () => void
  username: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mx-auto flex items-center gap-1 text-label text-subdued transition-colors hover:text-sky-300"
    >
      <ChevronLeft size={16} />
      Not {username}? Change username
    </button>
  )
}

function ErrorNote({ message }: { message: string }) {
  return (
    <p className="rounded-card bg-[#e8115b]/15 px-3 py-2 text-center text-label text-[#ff6b9d]">
      {message}
    </p>
  )
}

const inputClass = 'auth-input'

function primaryBtn(enabled: boolean): string {
  return cn(
    'auth-primary-btn flex w-full items-center justify-center gap-2 rounded-pill px-4 py-3 text-body',
    !enabled && 'opacity-45',
  )
}
