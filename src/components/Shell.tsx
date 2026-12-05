import * as React from 'react'
import {
  BookOpenCheck,
  CalendarDays,
  LayoutDashboard,
  Settings2,
  StickyNote,
  UserRound,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useApp } from '@/hooks/useApp'
import type { TranslationKey } from '@/i18n'

export type View = 'dashboard' | 'weeks' | 'templates' | 'profile' | 'settings'

type NavItem = { id: View; icon: React.ElementType; label: TranslationKey }

/** Die Arbeitsbereiche oben, Konto und Einstellungen unten — wie in Desktop-Programmen üblich. */
const NAV_MAIN: NavItem[] = [
  { id: 'dashboard', icon: LayoutDashboard, label: 'navDashboard' },
  { id: 'weeks', icon: CalendarDays, label: 'navWeeks' },
  { id: 'templates', icon: StickyNote, label: 'navTemplates' },
]

const NAV_BOTTOM: NavItem[] = [
  { id: 'profile', icon: UserRound, label: 'navProfile' },
  { id: 'settings', icon: Settings2, label: 'navSettings' },
]

const ORDER: View[] = [...NAV_MAIN, ...NAV_BOTTOM].map((item) => item.id)

/** Initialen für das kleine Profilbild — „Mustermann, Max“ ergibt „MM“. */
function initials(fullName: string): string {
  const parts = fullName
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!parts.length) return '?'
  return (parts[0][0] + (parts[1]?.[0] ?? '')).toLocaleUpperCase()
}

function NavButton({
  item,
  active,
  index,
  onClick,
}: {
  item: NavItem
  active: boolean
  index: number
  onClick: () => void
}) {
  const { t, settings } = useApp()
  const Icon = item.icon
  const ctrl = settings.language === 'de' ? 'Strg' : 'Ctrl'
  return (
    <button
      onClick={onClick}
      title={`${t(item.label)} (${ctrl}+${index + 1})`}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group relative flex h-9 items-center gap-3 rounded-md px-3 text-[13px] font-medium transition-colors',
        active
          ? 'bg-accent text-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      <span
        className={cn(
          'absolute inset-y-2 left-0 w-[3px] rounded-full bg-primary transition-opacity',
          active ? 'opacity-100' : 'opacity-0',
        )}
      />
      <Icon
        className={cn(
          'h-4 w-4 shrink-0 transition-colors',
          active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground',
        )}
      />
      {t(item.label)}
    </button>
  )
}

/**
 * Rahmen der App. Das Fenster hat keine native Titelleiste: links reicht die
 * Seitenleiste über die volle Höhe, rechts liegt ein schmaler Streifen zum
 * Verschieben, über dem Windows die drei Fensterknöpfe einblendet.
 */
export function Shell({
  view,
  onNavigate,
  children,
}: {
  view: View
  onNavigate: (view: View) => void
  children: React.ReactNode
}) {
  const { t, profile } = useApp()

  // Strg+1 … Strg+5 wechselt den Bereich, ohne zur Maus greifen zu müssen.
  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!event.ctrlKey || event.altKey || event.shiftKey) return
      const index = Number(event.key) - 1
      if (Number.isInteger(index) && index >= 0 && index < ORDER.length) {
        // Nicht mitten aus einem offenen Dialog heraus wegnavigieren.
        if (document.querySelector('[role="dialog"]')) return
        event.preventDefault()
        onNavigate(ORDER[index])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onNavigate])

  return (
    <div className="flex h-full bg-background">
      <aside className="flex w-60 shrink-0 flex-col border-r border-border/70 bg-sidebar">
        <div className="drag-region flex h-16 shrink-0 items-center gap-3 px-5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
            <BookOpenCheck className="h-[18px] w-[18px]" />
          </div>
          <div className="min-w-0 leading-tight">
            <div className="text-[14px] font-semibold tracking-tight">{t('appName')}</div>
            <div className="truncate text-[11px] text-muted-foreground">{t('appTagline')}</div>
          </div>
        </div>

        <nav className="flex flex-col gap-0.5 px-3 pt-3">
          {NAV_MAIN.map((item) => (
            <NavButton
              key={item.id}
              item={item}
              active={view === item.id}
              index={ORDER.indexOf(item.id)}
              onClick={() => onNavigate(item.id)}
            />
          ))}
        </nav>

        <div className="mt-auto">
          <nav className="flex flex-col gap-0.5 px-3 pb-3">
            {NAV_BOTTOM.map((item) => (
              <NavButton
                key={item.id}
                item={item}
                active={view === item.id}
                index={ORDER.indexOf(item.id)}
                onClick={() => onNavigate(item.id)}
              />
            ))}
          </nav>

          <div className="flex items-center gap-3 border-t border-border/70 px-5 py-3.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-secondary text-[11px] font-semibold text-secondary-foreground ring-1 ring-border">
              {initials(profile.fullName)}
            </div>
            <div className="min-w-0 leading-tight">
              <div className="truncate text-[13px] font-medium">{profile.fullName || '—'}</div>
              <div className="truncate text-[11px] text-muted-foreground">
                {profile.occupation || t('appTagline')}
              </div>
            </div>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Über diesem Streifen liegen rechts die Fensterknöpfe von Windows. */}
        <div className="drag-region h-10 shrink-0" />
        <main className="min-w-0 flex-1 overflow-y-auto">
          <div key={view} className="mx-auto w-full max-w-5xl animate-fade-in px-10 pb-12 pt-1">
            {children}
          </div>
        </main>
      </div>
    </div>
  )
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string
  description?: string
  actions?: React.ReactNode
}) {
  return (
    <div className="mb-7 flex items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-tight tracking-tight">{title}</h1>
        {description && <p className="mt-1.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  )
}
