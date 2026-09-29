import { useId } from 'react'
import { cn } from '@/lib/cn'

interface AudraLogoProps {
  /** Rendered width/height in px. */
  size?: number
  className?: string
}

/** Audra mark: sky-blue gradient disc, atom orbits, centered "A", breathing glow ring. */
export function AudraLogo({ size = 28, className }: AudraLogoProps) {
  const gradId = useId()

  return (
    <span
      className={cn('audra-logo-wrap', className)}
      style={{ width: size, height: size }}
    >
      <span className="audra-logo-ring" aria-hidden />
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        className="relative z-10 shrink-0"
        aria-hidden
      >
        <defs>
          <linearGradient
            id={gradId}
            x1="3"
            y1="2"
            x2="21"
            y2="22"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#e0f2fe" />
            <stop offset="38%" stopColor="#7dd3fc" />
            <stop offset="72%" stopColor="#38bdf8" />
            <stop offset="100%" stopColor="#0284c7" />
          </linearGradient>
        </defs>

        <circle cx="12" cy="12" r="12" fill={`url(#${gradId})`} />

        <ellipse
          cx="12"
          cy="12"
          rx="8.6"
          ry="3.15"
          fill="none"
          stroke="rgba(255,255,255,0.9)"
          strokeWidth="1.05"
        />
        <ellipse
          cx="12"
          cy="12"
          rx="8.6"
          ry="3.15"
          fill="none"
          stroke="rgba(255,255,255,0.72)"
          strokeWidth="1.05"
          transform="rotate(60 12 12)"
        />
        <ellipse
          cx="12"
          cy="12"
          rx="8.6"
          ry="3.15"
          fill="none"
          stroke="rgba(255,255,255,0.72)"
          strokeWidth="1.05"
          transform="rotate(-60 12 12)"
        />

        <circle cx="20.2" cy="12" r="1.05" fill="#f0f9ff" />
        <circle cx="7.2" cy="15.4" r="0.9" fill="#f0f9ff" opacity="0.95" />
        <circle cx="7.2" cy="8.6" r="0.9" fill="#f0f9ff" opacity="0.95" />

        <text
          x="12"
          y="15.6"
          textAnchor="middle"
          fontSize="10.5"
          fontWeight="800"
          fill="#0c4a6e"
          fontFamily="Figtree, Inter, system-ui, sans-serif"
        >
          A
        </text>
      </svg>
    </span>
  )
}
