import type { Config } from 'tailwindcss'

/**
 * Design tokens extracted from the reference music-app screenshot.
 * Dark, near-black surfaces with a green accent and a purple "now playing" tint.
 */
const config: Config = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  // `hover:` only where a real hover exists. On touch screens a tap leaves
  // :hover stuck on the element until the next tap elsewhere, so cards stayed
  // highlighted, buttons stayed scaled up and hidden controls stayed revealed.
  future: {
    hoverOnlyWhenSupported: true,
  },
  theme: {
    extend: {
      colors: {
        // App chrome / surfaces
        base: '#000000',
        panel: '#121212',
        surface: '#181818',
        'surface-hover': '#282828',
        elevated: '#1f1f1f',
        'elevated-hover': '#2a2a2a',
        line: '#282828',

        // Text roles
        content: '#ffffff',
        subdued: '#a7a7a7',
        muted: '#6a6a6a',

        // Brand accent
        accent: {
          DEFAULT: '#1db954',
          hover: '#1ed760',
          press: '#169c46',
        },

        // Brand blue — the logo's own gradient stops (see AudraLogo.tsx).
        audra: {
          DEFAULT: '#38bdf8',
          light: '#7dd3fc',
          deep: '#0284c7',
        },

        // Gradient tints
        tint: '#5a3a8e',
        liked: '#4f1fd6',
      },
      fontFamily: {
        sans: [
          'Plus Jakarta Sans',
          'Figtree',
          'Inter',
          '-apple-system',
          'BlinkMacSystemFont',
          'Segoe UI',
          'Roboto',
          'Helvetica Neue',
          'Arial',
          'sans-serif',
        ],
      },
      // Optical tracking: small text stays open for legibility, large/bold text
      // tightens progressively. This is what gives dense player UIs their
      // "sleek" feel — headings set at default tracking read loose and webby.
      fontSize: {
        caption: ['11px', { lineHeight: '16px', letterSpacing: '0.01em' }],
        label: ['13px', { lineHeight: '16px' }],
        body: ['14px', { lineHeight: '20px', letterSpacing: '-0.006em' }],
        title: ['16px', { lineHeight: '22px', letterSpacing: '-0.011em' }],
        section: [
          '24px',
          { lineHeight: '28px', fontWeight: '700', letterSpacing: '-0.018em' },
        ],
        hero: [
          '48px',
          { lineHeight: '54px', fontWeight: '800', letterSpacing: '-0.035em' },
        ],

        // Tailwind's own large steps, re-declared with identical sizes and
        // line-heights but optical tracking added. CollectionHero and
        // ProfileView set their big titles with these raw steps rather than
        // the semantic scale, so without this the largest headings on
        // artist/album/playlist pages would stay untracked.
        '2xl': ['1.5rem', { lineHeight: '2rem', letterSpacing: '-0.018em' }],
        '3xl': ['1.875rem', { lineHeight: '2.25rem', letterSpacing: '-0.022em' }],
        '4xl': ['2.25rem', { lineHeight: '2.5rem', letterSpacing: '-0.026em' }],
        '5xl': ['3rem', { lineHeight: '1', letterSpacing: '-0.032em' }],
        '6xl': ['3.75rem', { lineHeight: '1', letterSpacing: '-0.038em' }],
        '7xl': ['4.5rem', { lineHeight: '1', letterSpacing: '-0.042em' }],
      },
      borderRadius: {
        card: '8px',
        tile: '4px',
        pill: '9999px',
      },
      boxShadow: {
        card: '0 8px 24px rgba(0,0,0,0.5)',
        player: '0 -1px 0 rgba(255,255,255,0.06)',
        'card-lift': '0 16px 32px rgba(0,0,0,0.45)',
      },
      spacing: {
        sidebar: '220px',
        rail: '72px',
        player: '90px',
        'player-mobile': '64px',
        topbar: '64px',
        'tab-bar': '56px',
      },
      gridTemplateColumns: {
        app: 'minmax(220px, 260px) minmax(0, 1fr) minmax(280px, 360px)',
        'app-narrow': '72px minmax(0, 1fr)',
        'app-no-right': 'minmax(220px, 260px) minmax(0, 1fr)',
      },
      backgroundImage: {
        'liked-tile': 'linear-gradient(135deg, #7dd3fc 0%, #0284c7 100%)',
        'sky-gradient':
          'linear-gradient(145deg, #e0f2fe 0%, #7dd3fc 38%, #38bdf8 72%, #0284c7 100%)',
        'sky-gradient-hover':
          'linear-gradient(145deg, #bae6fd 0%, #38bdf8 55%, #0369a1 100%)',
        'panel-tint':
          'linear-gradient(180deg, rgba(90,58,142,0.55) 0%, rgba(18,18,18,0) 240px)',
        'hero-tint':
          'linear-gradient(180deg, rgba(90,58,142,0.45) 0%, rgba(18,18,18,0) 260px)',
      },
      transitionTimingFunction: {
        smooth: 'cubic-bezier(0.3, 0, 0.2, 1)',
      },
      keyframes: {
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'slide-up': {
          from: { transform: 'translateY(8px)', opacity: '0' },
          to: { transform: 'translateY(0)', opacity: '1' },
        },
      },
      animation: {
        'fade-in': 'fade-in 200ms ease-out',
        'slide-up': 'slide-up 250ms ease-out',
      },
    },
  },
  plugins: [],
}

export default config
