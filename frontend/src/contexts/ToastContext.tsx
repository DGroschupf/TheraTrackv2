import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, AlertTriangle, Info, X } from 'lucide-react'
import { notificationService } from '../services/api'
import { useAuth } from './AuthContext'
import './Toast.css'

type ToastKind = 'success' | 'error' | 'info'

interface Toast {
  id: number
  message: string
  kind: ToastKind
}

interface ToastContextValue {
  showToast: (message: string, kind?: ToastKind, ttlMs?: number) => void
}

const ToastContext = createContext<ToastContextValue>({ showToast: () => {} })

export const useToast = () => useContext(ToastContext)

// How long a toast stays before auto-dismissing.
const DEFAULT_TTL_MS = 5000
// How often we ask the backend for new background-task events.
const POLL_INTERVAL_MS = 4000

let _nextId = 1

export function ToastProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const [toasts, setToasts] = useState<Toast[]>([])
  const timers = useRef<Record<number, ReturnType<typeof setTimeout>>>({})

  const dismiss = useCallback((id: number) => {
    setToasts(prev => prev.filter(t => t.id !== id))
    const timer = timers.current[id]
    if (timer) {
      clearTimeout(timer)
      delete timers.current[id]
    }
  }, [])

  const showToast = useCallback((message: string, kind: ToastKind = 'info', ttlMs = DEFAULT_TTL_MS) => {
    const id = _nextId++
    setToasts(prev => [...prev, { id, message, kind }])
    timers.current[id] = setTimeout(() => dismiss(id), ttlMs)
  }, [dismiss])

  // Clear pending timers on unmount.
  useEffect(() => () => { Object.values(timers.current).forEach(clearTimeout) }, [])

  // Global poller: turn backend background-task events into toasts, regardless of
  // which page is mounted. Only runs while logged in.
  const cursorRef = useRef<number | null>(null)
  useEffect(() => {
    if (!user) {
      cursorRef.current = null
      return
    }
    let alive = true

    const tick = async () => {
      try {
        // First sync after login: adopt the current cursor without replaying the
        // backlog, so only events from now on surface as toasts.
        const initial = cursorRef.current === null
        const { data } = await notificationService.poll(initial ? 0 : cursorRef.current!)
        if (!alive) return
        cursorRef.current = data.cursor
        if (initial) return
        for (const ev of data.events) {
          const kind: ToastKind =
            ev.type === 'summary_error' ? 'error'
            : ev.type === 'summary_done' ? 'success'
            : 'info'
          // Digests are frequent and low-stakes — dismiss them faster than a
          // summary-complete toast.
          const ttl = ev.type === 'digest_done' ? 3000 : DEFAULT_TTL_MS
          showToast(ev.message, kind, ttl)
        }
      } catch {
        /* locked / offline / transient — try again next tick */
      }
    }

    const interval = setInterval(tick, POLL_INTERVAL_MS)
    tick()
    return () => { alive = false; clearInterval(interval) }
  }, [user, showToast])

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <div className="app-toast-container">
        {toasts.map(t => (
          <div key={t.id} className={`app-toast app-toast--${t.kind}`} role="status">
            <span className="app-toast-icon">
              {t.kind === 'success' ? <CheckCircle2 size={16} />
                : t.kind === 'error' ? <AlertTriangle size={16} />
                : <Info size={16} />}
            </span>
            <span className="app-toast-msg">{t.message}</span>
            <button className="app-toast-close" onClick={() => dismiss(t.id)} aria-label="Schließen">
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}
