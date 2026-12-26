import { useEffect, useState, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { supervisionService } from '../services/api'
import { Users2, Highlighter, ArrowRight, Calendar, List } from 'lucide-react'
import './SessionWorkspace.css'
import './SessionPlanner.css'

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#f43f5e', '#6366f1', '#14b8a6', '#8b5cf6']

interface SupSession {
  id: number; date: string | null; type: string | null
  supervisor: string | null; patient_pseudonyms: string[]
  patient_count: number; highlight_count: number
}

export default function SupervisionList() {
  const [rows, setRows] = useState<SupSession[]>([])
  const [loading, setLoading] = useState(true)
  const [viewMode, setViewMode] = useState<'list' | 'calendar'>('calendar')
  const [currentMonth, setCurrentMonth] = useState(new Date())

  useEffect(() => {
    supervisionService.listSessions()
      .then(({ data }) => setRows(data))
      .finally(() => setLoading(false))
  }, [])

  const supervisorColorMap = useMemo(() => {
    const names = Array.from(new Set(rows.map(r => r.supervisor).filter(Boolean))) as string[]
    return names.reduce((acc, name, idx) => { acc[name] = COLORS[idx % COLORS.length]; return acc }, {} as Record<string, string>)
  }, [rows])

  // Helper to format date as YYYY-MM-DD in local time
  const formatDateLocal = (date: Date) => {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  const getCalendarDays = (date: Date) => {
    const year = date.getFullYear()
    const month = date.getMonth()
    const firstDay = new Date(year, month, 1)
    const lastDay = new Date(year, month + 1, 0)

    const days: (Date | null)[] = []
    // Monday-start padding: getDay() 0=Sun..6=Sat → shift so 0=Mon..6=Sun
    const startDay = (firstDay.getDay() + 6) % 7
    for (let i = 0; i < startDay; i++) days.push(null)
    for (let d = new Date(firstDay); d <= lastDay; d.setDate(d.getDate() + 1)) days.push(new Date(d))
    return days
  }

  const getSessionsForDate = (date: string) => rows.filter(r => r.date === date)

  const calendarDays = getCalendarDays(currentMonth)

  return (
    <div className="ws-wrap">
      <div className="ws-head">
        <h1>Supervision</h1>
        <div className="ws-segment" style={{ marginLeft: 'auto' }}>
          <button className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>
            <List size={13} style={{ verticalAlign: -2 }} /> Liste
          </button>
          <button className={viewMode === 'calendar' ? 'active' : ''} onClick={() => setViewMode('calendar')}>
            <Calendar size={13} style={{ verticalAlign: -2 }} /> Kalender
          </button>
        </div>
      </div>
      <p className="ws-sub">Alle Supervisionssitzungen. Öffnen zum Vorbereiten und Durchführen.</p>

      {loading ? (
        <div className="ws-loading">Lade…</div>
      ) : rows.length === 0 ? (
        <div className="ws-card">
          <p className="prep-empty" style={{ padding: 0 }}>
            Noch keine Supervisionssitzungen. Lege eine Sitzung vom Typ „Supervision“ in der{' '}
            <Link className="list-link" to="/sessions">Sitzungsverwaltung</Link> an.
          </p>
        </div>
      ) : viewMode === 'calendar' ? (
        <div className="ws-card" style={{ padding: 24 }}>
          <div className="calendar-header">
            <button onClick={() => { const p = new Date(currentMonth); p.setMonth(p.getMonth() - 1); setCurrentMonth(p) }}>
              ← Vorheriger
            </button>
            <h2>{currentMonth.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' })}</h2>
            <button onClick={() => { const n = new Date(currentMonth); n.setMonth(n.getMonth() + 1); setCurrentMonth(n) }}>
              Nächster →
            </button>
          </div>
          <div className="calendar-grid">
            {['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map(day => (
              <div key={day} className="calendar-day-header">{day}</div>
            ))}
            {calendarDays.map((day, index) => {
              if (!day) return <div key={`empty-${index}`} className="calendar-day empty"></div>
              const dateStr = formatDateLocal(day)
              const daySessions = getSessionsForDate(dateStr)
              const isToday = dateStr === formatDateLocal(new Date())

              return (
                <div key={index} className={`calendar-day ${isToday ? 'today' : ''}`}>
                  <div className="calendar-day-number">{day.getDate()}</div>
                  <div className="calendar-sessions">
                    {daySessions.map(r => (
                      <Link
                        key={r.id}
                        to={`/session/${r.id}`}
                        className="calendar-session"
                        title={`${r.type || ''} - ${r.supervisor || ''}`}
                        style={{
                          display: 'block',
                          textDecoration: 'none',
                          backgroundColor: (r.supervisor && supervisorColorMap[r.supervisor]) || COLORS[0],
                          color: '#fff',
                          textShadow: '0 0 2px rgba(0,0,0,0.5)',
                        }}
                      >
                        {r.supervisor || r.type || 'Supervision'}
                      </Link>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <table className="list-table">
          <thead>
            <tr>
              <th>Datum</th><th>Typ</th><th>Supervisor:in</th><th>Patient:innen</th>
              <th>Highlights</th><th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id}>
                <td>{r.date}</td>
                <td>{r.type}</td>
                <td>{r.supervisor || <span style={{ color: 'var(--muted-2)' }}>—</span>}</td>
                <td><Users2 size={13} style={{ verticalAlign: -2 }} /> {r.patient_pseudonyms.join(', ') || r.patient_count}</td>
                <td><Highlighter size={13} style={{ verticalAlign: -2 }} /> {r.highlight_count}</td>
                <td><Link className="list-link" to={`/session/${r.id}`}>Öffnen <ArrowRight size={12} style={{ verticalAlign: -1 }} /></Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
