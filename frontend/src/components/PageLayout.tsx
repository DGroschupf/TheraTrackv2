import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import LoginPage from '../pages/LoginPage'
import SetupPage from '../pages/SetupPage'
import RecoveryCodeGate from './RecoveryCodeGate'
import PatientChatWidget from './PatientChatWidget'
import { ChatAssistantProvider } from '../contexts/ChatAssistantContext'
import { LogOut, PanelLeftClose, PanelLeftOpen, Settings } from 'lucide-react'
import { NAV_ENTRIES } from '../navigation'
import { getModulePrefs } from '../utils/modulePrefs'
import './Layout.css'

export const PageLayout = () => {
  const { user, isLoading, needsSetup, pendingRecoveryCode, acknowledgeRecovery, logout } = useAuth()
  const location = useLocation()
  const [isCollapsed, setIsCollapsed] = useState(false)
  const [modules, setModules] = useState(getModulePrefs)

  // Settings writes the prefs and fires this event, so the sidebar updates
  // without a reload.
  useEffect(() => {
    const sync = () => setModules(getModulePrefs())
    window.addEventListener('tt:modules-changed', sync)
    return () => window.removeEventListener('tt:modules-changed', sync)
  }, [])

  // A section stays highlighted while any of its tabs is open.
  const isActive = (path: string) =>
    path === '/' ? location.pathname === '/' : location.pathname.startsWith(path)

  const entries = NAV_ENTRIES.filter(e => !e.module || modules[e.module])

  // App-wide scroll memory: every route restores where you left off if you
  // come back within 90s, otherwise (or on first visit this session) it
  // starts at the top. Keyed on pathname so it works for every page, not
  // just tabs within a single page.
  const routeScrollRef = useRef<Record<string, { top: number; ts: number }>>({})
  const prevPathRef = useRef(location.pathname)
  const SCROLL_MEMORY_MS = 90_000

  useLayoutEffect(() => {
    const container = document.querySelector('.main-content') as HTMLElement | null
    if (!container) return

    const prevPath = prevPathRef.current
    if (prevPath !== location.pathname) {
      routeScrollRef.current[prevPath] = { top: container.scrollTop, ts: Date.now() }
    }

    const saved = routeScrollRef.current[location.pathname]
    const recent = saved && Date.now() - saved.ts < SCROLL_MEMORY_MS
    container.scrollTop = recent ? saved.top : 0
    prevPathRef.current = location.pathname
  }, [location.pathname])

  if (isLoading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <p>Lade...</p>
      </div>
    )
  }

  if (needsSetup) {
    return <SetupPage />
  }

  // After setup, show the one-time recovery code before the app (even though the
  // user is already authenticated).
  if (pendingRecoveryCode) {
    return <RecoveryCodeGate code={pendingRecoveryCode} onAcknowledge={acknowledgeRecovery} />
  }

  if (!user) {
    return <LoginPage />
  }

  return (
    <ChatAssistantProvider>
      <div className="layout">
        <nav className={`sidebar ${isCollapsed ? 'collapsed' : ''}`}>
          <div className="sidebar-header">
            <div className="sidebar-header-top">
              {!isCollapsed && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <img src="./1-f8094381.ico" alt="Logo" style={{ width: '28px', height: '28px' }} />
                  <h1>TheraTrack</h1>
                </div>
              )}
              {isCollapsed && (
                <img src="./1-f8094381.ico" alt="Logo" style={{ width: '28px', height: '28px', marginBottom: '16px' }} />
              )}
              <button 
                className="sidebar-toggle-btn" 
                onClick={() => setIsCollapsed(!isCollapsed)}
                title={isCollapsed ? "Sidebar aufklappen" : "Sidebar einklappen"}
              >
                {isCollapsed ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}
              </button>
            </div>
            <p className="user-info">{user.username}</p>
          </div>
          <ul className="nav-menu">
            {entries.map(entry => {
              const Icon = entry.icon
              return (
                <li key={entry.to}>
                  <Link to={entry.to} className={isActive(entry.to) ? 'active' : ''} title={entry.label}>
                    <Icon size={18} />
                    <span>{entry.label}</span>
                  </Link>
                </li>
              )
            })}
            <li className="nav-spacer" />
            <li>
              <Link to="/einstellungen" className={isActive('/einstellungen') ? 'active' : ''} title="Einstellungen">
                <Settings size={18} />
                <span>Einstellungen</span>
              </Link>
            </li>
          </ul>
          <button onClick={logout} className="logout-btn" title="Abmelden">
            <LogOut size={18} />
            <span>Abmelden</span>
          </button>
        </nav>
        <main className="main-content">
          <Outlet />
        </main>
      </div>
      <PatientChatWidget />
    </ChatAssistantProvider>
  )
}
