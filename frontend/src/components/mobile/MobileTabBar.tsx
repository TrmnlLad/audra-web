import { Home, Library, Search } from 'lucide-react'
import { cn } from '@/lib/cn'

export type MobileTab = 'home' | 'search' | 'library'

interface MobileTabBarProps {
  active: MobileTab
  onChange: (tab: MobileTab) => void
}

const TABS: { id: MobileTab; label: string; icon: typeof Home }[] = [
  { id: 'home', label: 'Home', icon: Home },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'library', label: 'Library', icon: Library },
]

/** Bottom navigation for mobile — Home, Search, Your Library. */
export function MobileTabBar({ active, onChange }: MobileTabBarProps) {
  return (
    <nav aria-label="Main navigation" className="mobile-tab-row">
      {TABS.map(({ id, label, icon: Icon }) => {
        const isActive = active === id
        return (
          <button
            key={id}
            type="button"
            onClick={() => onChange(id)}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'mobile-tab-btn',
              isActive ? 'text-content' : 'text-subdued active:text-content',
            )}
          >
            <Icon size={22} strokeWidth={isActive ? 2.5 : 2} />
            <span className="text-[10px] font-semibold leading-none tracking-wide">
              {label}
            </span>
          </button>
        )
      })}
    </nav>
  )
}
