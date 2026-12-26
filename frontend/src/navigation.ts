import {
  LayoutDashboard, CalendarDays, CalendarClock, FileText, Users,
  GraduationCap, TrendingUp, LineChart, SlidersHorizontal,
  ClipboardList, PieChart, GitMerge, BookOpen,
} from 'lucide-react'
import type { SectionTab } from './components/SectionTabs'
import type { ModulePrefs } from './utils/modulePrefs'

// Single source of truth for the app's navigation: the sidebar renders the
// sections, the router renders the tabs. Adding a view means adding a tab here
// and a nested route in App.tsx — the sidebar length stays constant.

export const SESSION_TABS: SectionTab[] = [
  { to: '', label: 'Vergangene', icon: CalendarDays },
  { to: 'planner', label: 'Planer', icon: CalendarClock },
]

export const EDUCATION_TABS: SectionTab[] = [
  { to: '', label: 'Fortschritt', icon: TrendingUp },
  { to: 'prognose', label: 'Prognose', icon: LineChart },
  { to: 'settings', label: 'Vorgaben', icon: SlidersHorizontal },
]

export const SUPERVISION_TABS: SectionTab[] = [
  { to: '', label: 'Übersicht', icon: ClipboardList },
  { to: 'supervisors', label: 'Supervisor:innen', icon: Users },
]

export const FINANCE_TABS: SectionTab[] = [
  { to: '', label: 'Übersicht', icon: PieChart },
  { to: 'szenarien', label: 'Szenarien', icon: GitMerge },
]

export interface NavEntry {
  to: string
  label: string
  icon: typeof LayoutDashboard
  /** Optional modules can be switched off in Einstellungen → Module. */
  module?: keyof ModulePrefs
}

export const NAV_ENTRIES: NavEntry[] = [
  { to: '/', label: 'Heute', icon: LayoutDashboard },
  { to: '/sessions', label: 'Sitzungen', icon: CalendarDays },
  { to: '/dokumentation', label: 'Dokumentation', icon: FileText },
  { to: '/patients', label: 'Patienten', icon: Users },
  { to: '/ausbildung', label: 'Ausbildung', icon: GraduationCap },
  { to: '/supervision', label: 'Supervision', icon: ClipboardList, module: 'supervision' },
  { to: '/finanzen', label: 'Finanzen', icon: PieChart, module: 'finanzen' },
  { to: '/wiki', label: 'Wiki', icon: BookOpen, module: 'werkzeuge' },
]

export const MODULE_LABELS: Record<keyof ModulePrefs, { label: string; hint: string }> = {
  supervision: {
    label: 'Supervision',
    hint: 'Supervisionstermine vorbereiten und Supervisor:innen verwalten.',
  },
  finanzen: {
    label: 'Finanzen',
    hint: 'Einnahmen, Ausgaben, Steuerplanung und Szenarien.',
  },
  werkzeuge: {
    label: 'Wiki',
    hint: 'Eigene Dokumente mit KI-Suche (RAG).',
  },
}
