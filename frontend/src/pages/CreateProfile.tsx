import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { createProfile, type Profile } from '@/api/profiles'
import { authErrorMessage } from '@/api/auth'
import { AuthShell } from '@/components/auth/AuthShell'
import { AudraLogo } from '@/components/ui/AudraLogo'
import { PinInput } from '@/components/ui/PinInput'
import { cn } from '@/lib/cn'

const ACCENTS = ['#38bdf8', '#5a3a8e', '#e8115b', '#f59b23', '#2d8eff', '#ff5e3a']
const PIN_LENGTH = 4

interface CreateProfileProps {
  onCreated: (profile: Profile) => void
  onSwitchToLogin?: () => void
}

/** Sign-up form: build a profile and set a login PIN. */
export function CreateProfile({ onCreated, onSwitchToLogin }: CreateProfileProps) {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [bio, setBio] = useState('')
  const [accent, setAccent] = useState<string>(ACCENTS[0])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canSubmit =
    username.trim().length >= 3 &&
    displayName.trim().length >= 1 &&
    pin.length === PIN_LENGTH &&
    confirmPin.length === PIN_LENGTH &&
    !submitting

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pin !== confirmPin) {
      setError('Your PINs do not match.')
      return
    }
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      const profile = await createProfile({
        username: username.trim(),
        display_name: displayName.trim(),
        pin,
        bio: bio.trim() || undefined,
        accent_color: accent,
      })
      onCreated(profile)
    } catch (err) {
      setError(
        authErrorMessage(
          err,
          'Could not create your profile. Is the backend running?',
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthShell accent={accent} maxWidth="lg">
      <div className="mb-6 flex flex-col items-center text-center">
        <AudraLogo size={48} className="mb-4" />
        <h1 className="text-section font-extrabold text-content">
          Create your Audra profile
        </h1>
        <p className="mt-1 text-label text-subdued">
          Set up your profile and a PIN to start listening.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <Field label="Username" hint="At least 3 characters" required>
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="lucid_dreamer"
            autoComplete="off"
            className={inputClass}
          />
        </Field>

        <Field label="Display name" required>
          <input
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="Skylar Vale"
            className={inputClass}
          />
        </Field>

        <Field label="Create a PIN" hint={`${PIN_LENGTH} digits`} required>
          <PinInput
            value={pin}
            onChange={setPin}
            length={PIN_LENGTH}
            ariaLabel="New PIN"
          />
        </Field>

        <Field label="Confirm PIN" required>
          <PinInput
            value={confirmPin}
            onChange={setConfirmPin}
            length={PIN_LENGTH}
            ariaLabel="Confirm PIN"
          />
        </Field>

        <Field label="Bio" hint="Optional">
          <textarea
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            placeholder="A short line about your taste in music…"
            rows={2}
            className={cn(inputClass, 'resize-none')}
          />
        </Field>

        <Field label="Accent color" group>
          <div className="flex flex-wrap gap-3">
            {ACCENTS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Accent ${c}`}
                onClick={() => setAccent(c)}
                style={{ backgroundColor: c }}
                className={cn(
                  'h-8 w-8 rounded-full transition-transform',
                  accent === c
                    ? 'scale-110 ring-2 ring-sky-300 ring-offset-2 ring-offset-transparent'
                    : 'hover:scale-105',
                )}
              />
            ))}
          </div>
        </Field>

        {error ? (
          <p className="rounded-card bg-[#e8115b]/15 px-3 py-2 text-label text-[#ff6b9d]">
            {error}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={!canSubmit}
          className={cn(
            'auth-primary-btn mt-2 flex w-full items-center justify-center gap-2 rounded-pill px-4 py-3 text-body',
          )}
        >
          {submitting ? (
            <>
              <Loader2 size={18} className="animate-spin" />
              Creating…
            </>
          ) : (
            'Create profile'
          )}
        </button>

        {onSwitchToLogin ? (
          <p className="pt-1 text-center text-label text-subdued">
            Already have a profile?{' '}
            <button
              type="button"
              onClick={onSwitchToLogin}
              className="font-bold text-sky-300 underline-offset-2 hover:underline"
            >
              Log in
            </button>
          </p>
        ) : null}
      </form>
    </AuthShell>
  )
}

const inputClass = 'auth-input'

interface FieldProps {
  label: string
  hint?: string
  required?: boolean
  /** Wraps several controls (e.g. swatch buttons). A <label> would forward
   *  taps on its text to the first control and silently pick it. */
  group?: boolean
  children: React.ReactNode
}

function Field({ label, hint, required, group, children }: FieldProps) {
  const Wrapper = group ? 'div' : 'label'
  return (
    <Wrapper className="block" {...(group ? { role: 'group', 'aria-label': label } : {})}>
      <span className="mb-1.5 flex items-center gap-2 text-label font-semibold text-content">
        {label}
        {required ? <span className="text-sky-400">*</span> : null}
        {hint ? <span className="font-normal text-muted">· {hint}</span> : null}
      </span>
      {children}
    </Wrapper>
  )
}
