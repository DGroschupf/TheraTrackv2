import { NavLink, Outlet } from 'react-router-dom'
import type { LucideIcon } from 'lucide-react'
import '../pages/Page.css'

export interface SectionTab {
  /** Route path relative to the section root; '' is the index tab. */
  to: string
  label: string
  icon: LucideIcon
}

// One nav entry, several views. The sidebar lists only the section; the views
// inside it are tabs, so the sidebar stays short while every view keeps its own
// URL (deep links and the browser's back button work as before).
export function SectionTabs({ title, tabs }: { title?: string; tabs: SectionTab[] }) {
  return (
    <>
      <div className="page section-tabs-bar">
        {title && <h1 className="section-title">{title}</h1>}
        <div className="ws-tabs">
          {tabs.map(t => {
            const Icon = t.icon
            return (
              <NavLink
                key={t.to || 'index'}
                to={t.to}
                end={t.to === ''}
                className={({ isActive }) => `ws-tab ${isActive ? 'active' : ''}`}
              >
                <Icon size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
                {t.label}
              </NavLink>
            )
          })}
        </div>
      </div>
      <Outlet />
    </>
  )
}

export default SectionTabs
