import { useEffect, useState, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { sessionService, patientService, aiService } from '../services/api'
import { suggestEpmForPatient, billingCodeForEpm } from '../utils/epm'
import { FileText, Calendar, List, Download, Upload, Plus, X, Sparkles, AlertTriangle, Loader2, ChevronLeft, ChevronRight } from 'lucide-react'
import './Page.css'
import './SessionPlanner.css'

// ── AI-classified event (from the classify-calendar-events endpoint) ─────────

interface ClassifiedEvent {
  index: number
  summary: string
  date: string
  time: string | null
  duration_hours: number
  session_type_code: string
  patient_ids: number[]
  patient_pseudonyms: string[]
  epm: string | null
  billing_code: string | null
  notes: string
  confidence: 'high' | 'medium' | 'low'
  selected: boolean
}

// ── ICS parsing (Google Calendar export / ICS file) ──────────────────────────

interface IcsEvent {
  summary: string
  description: string
  date: string          // YYYY-MM-DD
  time: string | null   // HH:MM
  durationHours: number
  selected: boolean
}

function unescapeIcs(v: string): string {
  return v.replace(/\\n/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\')
}

function parseIcsDate(v: string): { date: string; time: string | null; ts: number } | null {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/)
  if (!m) return null
  const [, y, mo, d, h, mi] = m
  if (h !== undefined) {
    // Times with Z are UTC — convert to local so calendar entries land on the right slot
    const dt = m[7] === 'Z'
      ? new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi))
      : new Date(+y, +mo - 1, +d, +h, +mi)
    const pad = (n: number) => String(n).padStart(2, '0')
    return {
      date: `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`,
      time: `${pad(dt.getHours())}:${pad(dt.getMinutes())}`,
      ts: dt.getTime(),
    }
  }
  return { date: `${y}-${mo}-${d}`, time: null, ts: new Date(+y, +mo - 1, +d).getTime() }
}

function parseIcs(text: string): IcsEvent[] {
  // RFC 5545 line unfolding: continuation lines start with space/tab
  const lines = text.replace(/\r\n[ \t]/g, '').replace(/\r/g, '').split('\n')
  const events: IcsEvent[] = []
  let cur: any = null
  for (const line of lines) {
    if (line.startsWith('BEGIN:VEVENT')) { cur = {}; continue }
    if (line.startsWith('END:VEVENT')) {
      if (cur?.start) {
        const duration = cur.end && cur.end.ts > cur.start.ts
          ? Math.min(8, (cur.end.ts - cur.start.ts) / 3600000)
          : 1.0
        events.push({
          summary: cur.summary || '(Ohne Titel)',
          description: cur.description || '',
          date: cur.start.date,
          time: cur.start.time,
          durationHours: Math.round(duration * 100) / 100,
          selected: true,
        })
      }
      cur = null
      continue
    }
    if (!cur) continue
    const idx = line.indexOf(':')
    if (idx === -1) continue
    const key = line.slice(0, idx).split(';')[0].toUpperCase()
    const value = line.slice(idx + 1)
    if (key === 'SUMMARY') cur.summary = unescapeIcs(value)
    else if (key === 'DESCRIPTION') cur.description = unescapeIcs(value)
    else if (key === 'DTSTART') cur.start = parseIcsDate(value)
    else if (key === 'DTEND') cur.end = parseIcsDate(value)
  }
  return events.sort((a, b) => a.date.localeCompare(b.date))
}

export default function SessionPlanner() {
  const navigate = useNavigate()
  const [sessions, setSessions] = useState<any[]>([])
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [sessionStatuses, setSessionStatuses] = useState<any[]>([])
  const [patients, setPatients] = useState<any[]>([])
  const [billingCodes, setBillingCodes] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [viewMode, setViewMode] = useState<'calendar' | 'list'>('calendar')
  const [editingSession, setEditingSession] = useState<any>(null)
  const [selectedDate, setSelectedDate] = useState<string>(new Date().toISOString().split('T')[0])
  const [sessionForm, setSessionForm] = useState({
    session_type_id: 0,
    session_status_id: 0,
    date: new Date().toISOString().split('T')[0],
    time: '10:00',
    duration_hours: 1.0,
    patient_ids: [] as number[],
    billing_code: '' as string | null,
    notes: '',
    cost_override: null as number | null,
    revenue_override: null as number | null,
    is_recurring: false,
    recurrence_interval: 'weekly' as 'daily' | 'weekly' | 'monthly' | 'custom',
    recurrence_interval_days: 7,
    recurrence_end_date: '',
    epm: '' as string | null
  })

  useEffect(() => {
    loadData()
  }, [])

  const loadData = async () => {
    try {
      const [typesRes, statusesRes, patientsRes, sessionsRes, codesRes] = await Promise.all([
        sessionService.getSessionTypes(),
        sessionService.getSessionStatuses(),
        patientService.getPatients(),
        sessionService.getSessions(),
        sessionService.getBillingCodes()
      ])
      setSessionTypes(typesRes.data)
      setSessionStatuses(statusesRes.data)
      setPatients(patientsRes.data)
      setSessions(sessionsRes.data)
      setBillingCodes(codesRes.data)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const [epmHint, setEpmHint] = useState('')

  // ICS calendar import (Google Calendar etc.)
  const icsInputRef = useRef<HTMLInputElement>(null)
  const [importEvents, setImportEvents] = useState<IcsEvent[] | null>(null)
  const [importing, setImporting] = useState(false)
  // Cut-off date filter for the import preview (empty = no bound)
  const [importFrom, setImportFrom] = useState('')
  const [importUntil, setImportUntil] = useState('')

  // AI classification step
  const [classifiedEvents, setClassifiedEvents] = useState<ClassifiedEvent[] | null>(null)
  const [classifying, setClassifying] = useState(false)
  const [classifyWarning, setClassifyWarning] = useState<string | null>(null)

  const handleIcsFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const text = await file.text()
    const events = parseIcs(text)
    if (events.length === 0) {
      alert('Keine Termine in der Datei gefunden.')
      return
    }
    // Pre-deselect events that look like duplicates (same date + already imported summary)
    const marked = events.map(ev => ({
      ...ev,
      selected: !sessions.some(s => s.date === ev.date && (s.notes || '').includes(ev.summary)),
    }))
    setImportFrom('')
    setImportUntil('')
    setImportEvents(marked)
  }

  // Cut-off filter: recompute selection from date bounds. In-range non-duplicate
  // events get selected, out-of-range deselected. Empty bound = unbounded.
  const applyImportRange = (from: string, to: string) => {
    setImportEvents(prev => prev?.map(ev => {
      const inRange = (!from || ev.date >= from) && (!to || ev.date <= to)
      const isDup = sessions.some(s => s.date === ev.date && (s.notes || '').includes(ev.summary))
      return { ...ev, selected: inRange && !isDup }
    }) ?? null)
  }

  const handleStartAiClassification = async () => {
    if (!importEvents) return
    const toClassify = importEvents.filter(ev => ev.selected)
    if (toClassify.length === 0) { setImportEvents(null); return }
    setClassifying(true)
    setClassifyWarning(null)
    try {
      const res = await aiService.classifyCalendarEvents(
        toClassify.map(ev => ({
          summary: ev.summary,
          description: ev.description,
          date: ev.date,
          time: ev.time,
          duration_hours: ev.durationHours,
        }))
      )
      const data = res.data
      if (data.warning) setClassifyWarning(data.warning)
      setClassifiedEvents(
        (data.classified || []).map((c: any) => ({ ...c, selected: true }))
      )
      setImportEvents(null)
    } catch (err) {
      console.error('AI classification failed:', err)
      // Fallback: pass through with no classification
      setClassifyWarning('KI-Analyse fehlgeschlagen. Bitte manuell prüfen.')
      setClassifiedEvents(
        toClassify.map((ev, i) => ({
          index: i,
          summary: ev.summary,
          date: ev.date,
          time: ev.time,
          duration_hours: ev.durationHours,
          session_type_code: sessionTypes[0]?.code || 'EINZEL_THERAPIE',
          patient_ids: [],
          patient_pseudonyms: [],
          epm: null,
          billing_code: null,
          notes: ev.summary,
          confidence: 'low' as const,
          selected: true,
        }))
      )
      setImportEvents(null)
    } finally {
      setClassifying(false)
    }
  }

  const handleImportClassified = async () => {
    if (!classifiedEvents) return
    const toImport = classifiedEvents.filter(ev => ev.selected)
    if (toImport.length === 0) { setClassifiedEvents(null); return }
    setImporting(true)
    let ok = 0
    try {
      const plannedId = sessionStatuses.find(s => s.code === 'PLANNED')?.id || sessionStatuses[0]?.id
      for (const ev of toImport) {
        try {
          const typeObj = sessionTypes.find(t => t.code === ev.session_type_code)
          await sessionService.createSession({
            session_type_id: typeObj?.id || sessionTypes[0]?.id,
            session_status_id: plannedId,
            date: ev.date,
            start_time: ev.time,
            duration_hours: ev.duration_hours,
            patient_ids: ev.patient_ids,
            epm: ev.epm || null,
            billing_code: ev.billing_code || null,
            notes: ev.notes ? `${ev.notes}\n(Importiert aus Kalender)` : '(Importiert aus Kalender)',
          })
          ok++
        } catch { /* skip failed event, continue */ }
      }
    } finally {
      setImporting(false)
      setClassifiedEvents(null)
      setClassifyWarning(null)
      alert(`${ok} von ${toImport.length} Terminen importiert.`)
      loadData()
    }
  }

  // Auto-determine the next EPM from the patient's last EPM-bearing session.
  // Only when creating (not editing) — manual overwrite always possible.
  const applyEpmSuggestion = async (patientId: number, patientList: any[]) => {
    try {
      const res = await sessionService.getSessions()
      const { suggestion, lastEpm } = suggestEpmForPatient(res.data || [], patientId)
      if (!suggestion) return
      setSessionForm(prev => ({
        ...prev,
        epm: suggestion,
        billing_code: billingCodeForEpm(suggestion) || prev.billing_code,
      }))
      setEpmHint(lastEpm
        ? `Auto: letzte Sitzung war ${lastEpm} → ${suggestion}${lastEpm === 'P5' ? ' (P6 manuell möglich)' : ''}`
        : 'Auto: erste Sitzung → P1')
    } catch { /* suggestion is best-effort */ }
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      if (editingSession) {
        // Update existing session
        const isPartOfSeries = editingSession.session_series_id !== null && editingSession.session_series_id !== undefined
        let updateSeries = false

        if (isPartOfSeries) {
          updateSeries = confirm('Diese Sitzung ist Teil einer Serie. Sollen die Änderungen auf alle Sitzungen der Serie angewendet werden?')
        }

        const updateData: any = {
          session_type_id: sessionForm.session_type_id,
          session_status_id: sessionForm.session_status_id,
          date: sessionForm.date,
          // time: sessionForm.time || null, // Time not supported in backend model
          duration_hours: sessionForm.duration_hours,
          notes: sessionForm.notes || null,
          cost_override: sessionForm.cost_override || null,
          revenue_override: sessionForm.revenue_override || null,
          billing_code: sessionForm.billing_code || null,
          patient_ids: sessionForm.patient_ids,
          epm: sessionForm.epm || null,
          update_series: updateSeries
        }

        await sessionService.updateSession(editingSession.id, updateData)
        alert('Sitzung aktualisiert')
      } else if (sessionForm.is_recurring) {
        // Create recurring session series
        const recurrenceData = {
          ...sessionForm,
          date: sessionForm.date,
          recurrence_interval: sessionForm.recurrence_interval,
          recurrence_interval_days: sessionForm.recurrence_interval === 'custom' ? sessionForm.recurrence_interval_days : undefined,
          recurrence_end_date: sessionForm.recurrence_end_date || null
        }
        await sessionService.createRecurringSession(recurrenceData)
        alert('Wiederkehrende Sitzung erstellt')
      } else {
        // Create single session
        const sessionData = {
          ...sessionForm,
          date: sessionForm.date
        }
        await sessionService.createSession(sessionData)
        alert('Sitzung hinzugefügt')
      }
      setShowForm(false)
      setEditingSession(null)
      loadData()
    } catch (error) {
      console.error('Error saving session:', error)
      alert('Fehler beim Speichern')
    }
  }

  const handleEdit = (session: any) => {
    setEditingSession(session)
    setSessionForm({
      session_type_id: session.session_type_id,
      session_status_id: session.session_status_id,
      date: session.date,
      time: '10:00',
      duration_hours: session.duration_hours,
      patient_ids: session.patient_ids || [],
      billing_code: session.billing_code || '',
      notes: session.notes || '',
      cost_override: session.cost_override,
      revenue_override: session.revenue_override,
      is_recurring: false,
      recurrence_interval: 'weekly',
      recurrence_interval_days: 7,
      recurrence_end_date: '',
      epm: session.epm || ''
    })
    setShowForm(true)
  }

  const handleDelete = async (session: any) => {
    const isPartOfSeries = session.session_series_id !== null && session.session_series_id !== undefined
    let deleteSeries = false

    if (isPartOfSeries) {
      deleteSeries = confirm('Diese Sitzung ist Teil einer Serie. Möchten Sie alle Sitzungen der Serie löschen?')
    } else {
      if (!confirm('Sitzung wirklich löschen?')) return
    }

    try {
      await sessionService.deleteSession(session.id, deleteSeries)
      alert('Sitzung gelöscht')
      loadData()
    } catch (error) {
      console.error('Error deleting session:', error)
      alert('Fehler beim Löschen')
    }
  }

  const getSessionsForDate = (date: string) => {
    return sessions.filter(s => s.date === date)
  }

  // Helper to format date as YYYY-MM-DD in local time
  const formatDateLocal = (date: Date) => {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  const handleExportCalendar = () => {
    let icsContent = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//TheraTrack//Calendar//DE\r\nCALSCALE:GREGORIAN\r\n"
    
    sessions.forEach(session => {
      const type = sessionTypes.find(t => t.id === session.session_type_id)
      const patientNames = (session.patient_ids || []).map((id: number) => {
        const p = patients.find(pat => pat.id === id)
        return p ? p.pseudonym : '?'
      }).join(', ')

      const summary = patientNames
        ? `${patientNames}${session.epm ? ` (${session.epm})` : ''} - ${type?.name || 'Sitzung'}`
        : (type?.name || 'Sitzung')
      
      const dtstamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'
      const dtstart = session.date.replace(/-/g, '')
      
      const endDate = new Date(session.date)
      endDate.setDate(endDate.getDate() + 1)
      const dtend = endDate.toISOString().split('T')[0].replace(/-/g, '')

      let description = `Status: ${sessionStatuses.find(s => s.id === session.session_status_id)?.name || ''}`
      if (session.duration_hours) description += `\\nDauer: ${session.duration_hours}h`
      if (session.notes) description += `\\n\\nNotizen:\\n${session.notes.replace(/\n/g, '\\n')}`

      icsContent += "BEGIN:VEVENT\r\n"
      icsContent += `UID:theratrack-session-${session.id}@theratrack\r\n`
      icsContent += `DTSTAMP:${dtstamp}\r\n`
      icsContent += `DTSTART;VALUE=DATE:${dtstart}\r\n`
      icsContent += `DTEND;VALUE=DATE:${dtend}\r\n`
      icsContent += `SUMMARY:${summary}\r\n`
      icsContent += `DESCRIPTION:${description}\r\n`
      icsContent += "END:VEVENT\r\n"
    })

    icsContent += "END:VCALENDAR"

    const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' })
    const url = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'theratrack_kalender.ics'
    a.click()
    window.URL.revokeObjectURL(url)
  }

  const getCalendarDays = (date: Date) => {
    const year = date.getFullYear()
    const month = date.getMonth()
    const firstDay = new Date(year, month, 1)
    const lastDay = new Date(year, month + 1, 0)

    const days: (Date | null)[] = []

    // Calculate padding for start of month (Monday start)
    // getDay(): 0=Sun, 1=Mon ... 6=Sat
    // We want 0=Mon ... 6=Sun
    const startDay = (firstDay.getDay() + 6) % 7
    for (let i = 0; i < startDay; i++) {
      days.push(null)
    }

    for (let d = new Date(firstDay); d <= lastDay; d.setDate(d.getDate() + 1)) {
      days.push(new Date(d))
    }
    return days
  }

  const [currentMonth, setCurrentMonth] = useState(new Date())
  const days = getCalendarDays(currentMonth)

  if (loading) return <div className="loading">Lade Daten...</div>

  return (
    <div className="page">
      <div className="page-header">
        <h1>Sitzungsplaner</h1>
        <div style={{ display: 'flex', gap: '12px' }}>
          <div className="ws-segment">
            <button
              className={viewMode === 'calendar' ? 'active' : ''}
              onClick={() => setViewMode('calendar')}
            >
              <Calendar size={14} /> Kalender
            </button>
            <button
              className={viewMode === 'list' ? 'active' : ''}
              onClick={() => setViewMode('list')}
            >
              <List size={14} /> Liste
            </button>
          </div>
          <input ref={icsInputRef} type="file" accept=".ics,text/calendar" style={{ display: 'none' }} onChange={handleIcsFile} />
          <button className="btn" onClick={() => icsInputRef.current?.click()} title="ICS-Datei aus Google Calendar (Einstellungen → Exportieren) importieren">
            <Upload size={14} /> Kalender importieren (ICS)
          </button>
          <button className="btn" onClick={handleExportCalendar}>
            <Download size={14} /> Kalender exportieren (ICS)
          </button>
          <button className="btn primary" onClick={() => {
            setShowForm(true)
            setSessionForm({
              session_type_id: sessionTypes[0]?.id || 0,
              session_status_id: sessionStatuses.find(s => s.code === 'PLANNED')?.id || sessionStatuses[0]?.id || 0,
              date: selectedDate,
              time: '10:00',
              duration_hours: 1.0,
              patient_ids: [],
              billing_code: '',
              notes: '',
              cost_override: null,
              revenue_override: null,
              is_recurring: false,
              recurrence_interval: 'weekly',
              recurrence_interval_days: 7,
              recurrence_end_date: '',
              epm: ''
            })
          }}>
            <Plus size={14} /> Neue Sitzung hinzufügen
          </button>
        </div>
      </div>

      {/* ICS import preview */}
      {importEvents && (
        <div className="modal-backdrop" onClick={() => setImportEvents(null)}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '700px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <h2 style={{ margin: 0 }}>Kalender-Import ({importEvents.filter(e => e.selected).length}/{importEvents.length} ausgewählt)</h2>
                <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--muted)' }}>
                  Termine werden als geplante Sitzungen angelegt. Mögliche Duplikate sind abgewählt. Patient/Typ/EPM danach pro Sitzung zuordnen.
                </p>
              </div>
              <button className="btn icon" onClick={() => !classifying && setImportEvents(null)} disabled={classifying}><X size={16} /></button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', padding: '10px 24px', borderBottom: '1px solid var(--border)', fontSize: '13px' }}>
              <span style={{ color: 'var(--muted)' }}>Zeitraum:</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                Von
                <input
                  type="date"
                  value={importFrom}
                  disabled={classifying}
                  onChange={e => { setImportFrom(e.target.value); applyImportRange(e.target.value, importUntil) }}
                  className="ws-input" style={{ fontSize: '12px', padding: '4px 6px' }}
                />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                Bis
                <input
                  type="date"
                  value={importUntil}
                  disabled={classifying}
                  onChange={e => { setImportUntil(e.target.value); applyImportRange(importFrom, e.target.value) }}
                  className="ws-input" style={{ fontSize: '12px', padding: '4px 6px' }}
                />
              </label>
              {(importFrom || importUntil) && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={classifying}
                  onClick={() => { setImportFrom(''); setImportUntil(''); applyImportRange('', '') }}
                >
                  Alle
                </button>
              )}
            </div>
            <div className="ws-modal-body" style={{ maxHeight: '55vh', position: 'relative' }}>
              {classifying && (
                <div style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(255, 255, 255, 0.7)', zIndex: 10, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(2px)' }}>
                  <div className="ai-spinner" style={{ marginBottom: '12px', color: 'var(--violet)' }}><Sparkles size={32} /></div>
                  <div style={{ color: 'var(--violet)', fontWeight: 600, fontSize: '15px' }}>KI analysiert Termine…</div>
                  <div style={{ color: 'var(--muted)', fontSize: '12px', marginTop: '4px' }}>Das kann einen Moment dauern</div>
                </div>
              )}
              {importEvents.map((ev, i) => (
                <label key={i} style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 12px', background: 'var(--surface)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)', marginBottom: '8px', cursor: 'pointer', opacity: ev.selected ? 1 : 0.55 }}>
                  <input
                    type="checkbox"
                    checked={ev.selected}
                    onChange={() => setImportEvents(prev => prev!.map((p, pi) => pi === i ? { ...p, selected: !p.selected } : p))}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ev.summary}</div>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <Calendar size={11} /> {ev.date}{ev.time ? ` · ${ev.time} Uhr` : ''} · {ev.durationHours}h
                    </div>
                  </div>
                </label>
              ))}
            </div>
            <div className="ws-modal-foot">
              <button onClick={() => setImportEvents(null)} disabled={classifying} className="btn">Abbrechen</button>
              <button
                onClick={handleStartAiClassification}
                disabled={classifying || importEvents.filter(e => e.selected).length === 0}
                className="btn ai"
              >
                {classifying ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    Analysiere…
                  </>
                ) : (
                  <><Sparkles size={14} /> {importEvents.filter(e => e.selected).length} Termine analysieren</>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* AI classification review modal */}
      {classifiedEvents && (
        <div className="modal-backdrop" onClick={() => { setClassifiedEvents(null); setClassifyWarning(null); }}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '1000px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <h2 style={{ margin: 0 }}>KI-Analyse — {classifiedEvents.filter(e => e.selected).length}/{classifiedEvents.length} ausgewählt</h2>
                <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--muted)' }}>
                  Die KI hat Patienten, Sitzungstypen und EPM-Codes zugeordnet. Bitte prüfe und korrigiere die Vorschläge.
                </p>
              </div>
              <button className="btn icon" onClick={() => { setClassifiedEvents(null); setClassifyWarning(null); }}><X size={16} /></button>
            </div>

            {classifyWarning && (
              <div style={{ padding: '10px 24px', background: 'var(--warn-soft)', color: 'var(--warn-text)', fontSize: '13px', borderBottom: '1px solid #fde68a', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <AlertTriangle size={14} /> {classifyWarning}
              </div>
            )}

            <div className="ws-modal-body" style={{ maxHeight: '60vh', overflowX: 'auto' }}>
              <table className="list-table" style={{ fontSize: '13px' }}>
                <thead>
                  <tr>
                    <th>
                      <input type="checkbox" checked={classifiedEvents.every(e => e.selected)} onChange={e => setClassifiedEvents(prev => prev!.map(p => ({ ...p, selected: e.target.checked })))} />
                    </th>
                    <th style={{ whiteSpace: 'nowrap' }}>Datum</th>
                    <th style={{ whiteSpace: 'nowrap' }}>Uhrzeit</th>
                    <th>Termin</th>
                    <th>Sitzungstyp</th>
                    <th>Patient</th>
                    <th>EPM</th>
                    <th>Abr.code</th>
                    <th style={{ textAlign: 'center' }}>KI</th>
                  </tr>
                </thead>
                <tbody>
                  {classifiedEvents.map((ev, i) => (
                    <tr key={i} style={{ opacity: ev.selected ? 1 : 0.5 }}>
                      <td>
                        <input type="checkbox" checked={ev.selected} onChange={() => setClassifiedEvents(prev => prev!.map((p, pi) => pi === i ? { ...p, selected: !p.selected } : p))} />
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{ev.date}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{ev.time || '—'}</td>
                      <td style={{ fontWeight: 500, maxWidth: '150px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={ev.summary}>{ev.summary}</td>
                      <td>
                        <select
                          value={ev.session_type_code}
                          onChange={e => setClassifiedEvents(prev => prev!.map((p, pi) => pi === i ? { ...p, session_type_code: e.target.value } : p))}
                          className="ws-select" style={{ fontSize: '12px', padding: '4px 6px', minWidth: '120px' }}
                        >
                          {sessionTypes.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                        </select>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px', maxWidth: '140px' }}>
                          {patients.map(p => {
                            const isActive = ev.patient_ids.includes(p.id)
                            return (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => {
                                  const newIds = isActive
                                    ? ev.patient_ids.filter(id => id !== p.id)
                                    : [...ev.patient_ids, p.id]
                                  const newPseudonyms = newIds.map(id => patients.find(pt => pt.id === id)?.pseudonym || '').filter(Boolean)
                                  setClassifiedEvents(prev => prev!.map((item, pi) => pi === i ? { ...item, patient_ids: newIds, patient_pseudonyms: newPseudonyms } : item))
                                }}
                                className={`chip-toggle ${isActive ? 'active' : ''}`}
                              >
                                {p.pseudonym}
                              </button>
                            )
                          })}
                        </div>
                      </td>
                      <td>
                        <input
                          type="text"
                          value={ev.epm || ''}
                          onChange={e => {
                            const val = e.target.value
                            let bc = ev.billing_code
                            if (val) {
                              const upper = val.toUpperCase()
                              if (upper.startsWith('P')) {
                                bc = ['P1', 'P2'].includes(upper) ? '35151' : '35150'
                              } else if (upper.startsWith('T')) {
                                try {
                                  const num = parseInt(upper.substring(1))
                                  if (num >= 1 && num <= 12) bc = '35421'
                                  else if (num >= 13 && num <= 24) bc = '35422'
                                  else bc = '35425'
                                } catch { /* ignore */ }
                              }
                            }
                            setClassifiedEvents(prev => prev!.map((p, pi) => pi === i ? { ...p, epm: val || null, billing_code: bc } : p))
                          }}
                          placeholder="T1, P1…"
                          className="ws-input" style={{ fontSize: '12px', padding: '4px 6px', width: '55px' }}
                        />
                      </td>
                      <td>
                        <select
                          value={ev.billing_code || ''}
                          onChange={e => setClassifiedEvents(prev => prev!.map((p, pi) => pi === i ? { ...p, billing_code: e.target.value || null } : p))}
                          className="ws-select" style={{ fontSize: '12px', padding: '4px 6px', minWidth: '80px' }}
                        >
                          <option value="">—</option>
                          {billingCodes.map(c => <option key={c.code} value={c.code}>{c.code}</option>)}
                        </select>
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <span
                          title={ev.confidence === 'high' ? 'Hohe Konfidenz' : ev.confidence === 'medium' ? 'Mittlere Konfidenz' : 'Niedrige Konfidenz — bitte prüfen'}
                          style={{
                            display: 'inline-block', width: '8px', height: '8px', borderRadius: '50%',
                            background: ev.confidence === 'high' ? '#22c55e' : ev.confidence === 'medium' ? '#eab308' : '#ef4444',
                          }}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="ws-modal-foot">
              <button onClick={() => { setClassifiedEvents(null); setClassifyWarning(null); }} className="btn">Abbrechen</button>
              <button
                onClick={handleImportClassified}
                disabled={importing || classifiedEvents.filter(e => e.selected).length === 0}
                className="btn primary"
              >
                {importing ? <><Loader2 size={14} className="animate-spin" /> Importiere…</> : `${classifiedEvents.filter(e => e.selected).length} Termine importieren`}
              </button>
            </div>
          </div>
        </div>
      )}

      {showForm && (
        <div className="modal-backdrop" onClick={() => { setShowForm(false); setEditingSession(null); }}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '800px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div>
                <h2 style={{ margin: 0 }}>{editingSession ? 'Sitzung bearbeiten' : 'Neue Sitzung planen'}</h2>
              </div>
              <button
                onClick={() => { setShowForm(false); setEditingSession(null); }}
                  className="btn icon"
              ><X size={16} /></button>
            </div>
            <div className="ws-modal-body" style={{ maxHeight: '70vh' }}>
              <form id="planner-form" onSubmit={handleSave}>
                <div className="form-grid">
              <div className="form-group">
                <label>Sitzungstyp *</label>
                <select
                  value={sessionForm.session_type_id}
                  onChange={(e) => setSessionForm({ ...sessionForm, session_type_id: parseInt(e.target.value) })}
                  required
                >
                  {sessionTypes.map(type => (
                    <option key={type.id} value={type.id}>{type.name}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label>Status *</label>
                <select
                  value={sessionForm.session_status_id}
                  onChange={(e) => setSessionForm({ ...sessionForm, session_status_id: parseInt(e.target.value) })}
                  required
                >
                  {sessionStatuses.map(status => (
                    <option key={status.id} value={status.id}>{status.name}</option>
                  ))}
                </select>
              </div>
              <div className="form-group">
                <label>Datum *</label>
                <input
                  type="date"
                  value={sessionForm.date}
                  onChange={(e) => setSessionForm({ ...sessionForm, date: e.target.value })}
                  required
                />
              </div>
              <div className="form-group">
                <label>Uhrzeit</label>
                <input
                  type="time"
                  value={sessionForm.time}
                  onChange={(e) => setSessionForm({ ...sessionForm, time: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label>Dauer (Stunden) *</label>
                <input
                  type="number"
                  step="0.1"
                  value={sessionForm.duration_hours}
                  onChange={(e) => setSessionForm({ ...sessionForm, duration_hours: parseFloat(e.target.value) })}
                  required
                />
              </div>
              <div className="form-group">
                <label>Patienten</label>
                <div className="patient-selector">
                  {patients.map(patient => (
                    <label key={patient.id} className="patient-checkbox">
                      <input
                        type="checkbox"
                        checked={sessionForm.patient_ids.includes(patient.id)}
                        onChange={(e) => {
                          if (e.target.checked) {
                            const newIds = [...sessionForm.patient_ids, patient.id]
                            setSessionForm({ ...sessionForm, patient_ids: newIds })
                            // Auto-suggest next EPM when exactly one patient is selected (create only)
                            if (!editingSession && newIds.length === 1) applyEpmSuggestion(patient.id, patients)
                          } else {
                            setSessionForm({ ...sessionForm, patient_ids: sessionForm.patient_ids.filter(id => id !== patient.id) })
                            setEpmHint('')
                          }
                        }}
                      />
                      <span>{patient.pseudonym}</span>
                    </label>
                  ))}
                  {patients.length === 0 && <p className="ws-empty">Keine Patienten vorhanden</p>}
                </div>
              </div>
              <div className="form-group">
                <label>EPM Code (EBM-Kürzel)</label>
                <input
                  type="text"
                  value={sessionForm.epm || ''}
                  onChange={(e) => {
                    const val = e.target.value
                    let newBillingCode = sessionForm.billing_code

                    // Auto-suggest billing code
                    if (val) {
                      const upper = val.toUpperCase()
                      if (upper.startsWith('P')) {
                        if (['P1', 'P2'].includes(upper)) newBillingCode = '35151'
                        else newBillingCode = '35150'
                      } else if (upper.startsWith('T')) {
                        try {
                          const num = parseInt(upper.substring(1))
                          if (num >= 1 && num <= 12) newBillingCode = '35421'
                          else if (num >= 13 && num <= 24) newBillingCode = '35422'
                          else newBillingCode = '35425'
                        } catch (err) {
                          // ignore parsing error
                        }
                      }
                    }

                    setSessionForm({ ...sessionForm, epm: val, billing_code: newBillingCode || '' })
                    setEpmHint('')
                  }}
                  placeholder="z.B. T1, P1"
                />
                {epmHint && (
                  <div className="ws-hint" style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <Sparkles size={12} /> {epmHint}
                  </div>
                )}
              </div>
              <div className="form-group">
                <label>Abrechnungscode</label>
                <select
                  value={sessionForm.billing_code || ''}
                  onChange={(e) => setSessionForm({ ...sessionForm, billing_code: e.target.value || null })}
                >
                  <option value="">Kein Abrechnungscode</option>
                  {billingCodes.map(code => (
                    <option key={code.id} value={code.code}>{code.code} - {code.description}</option>
                  ))}
                </select>
                {sessionForm.billing_code && (() => {
                  const selectedCode = billingCodes.find(c => c.code === sessionForm.billing_code)
                  return selectedCode && selectedCode.description ? (
                    <div className="info-box">
                      <strong>Beschreibung:</strong> {selectedCode.description}
                    </div>
                  ) : null
                })()}
              </div>
            </div>
            <div className="form-group">
              <label>
                <input
                  type="checkbox"
                  checked={sessionForm.is_recurring}
                  onChange={(e) => setSessionForm({ ...sessionForm, is_recurring: e.target.checked })}
                />
                Wiederkehrende Sitzung
              </label>
            </div>
            {sessionForm.is_recurring && (
              <>
                <div className="form-group">
                  <label>Wiederholungsintervall *</label>
                  <select
                    value={sessionForm.recurrence_interval}
                    onChange={(e) => setSessionForm({
                      ...sessionForm,
                      recurrence_interval: e.target.value as 'daily' | 'weekly' | 'monthly' | 'custom'
                    })}
                    required
                  >
                    <option value="daily">Täglich</option>
                    <option value="weekly">Wöchentlich</option>
                    <option value="monthly">Monatlich</option>
                    <option value="custom">Alle X Tage</option>
                  </select>
                </div>
                {sessionForm.recurrence_interval === 'custom' && (
                  <div className="form-group">
                    <label>Anzahl Tage *</label>
                    <input
                      type="number"
                      min="1"
                      value={sessionForm.recurrence_interval_days}
                      onChange={(e) => setSessionForm({ ...sessionForm, recurrence_interval_days: parseInt(e.target.value) || 7 })}
                      required
                    />
                  </div>
                )}
                <div className="form-group">
                  <label>Enddatum</label>
                  <input
                    type="date"
                    value={sessionForm.recurrence_end_date}
                    onChange={(e) => setSessionForm({ ...sessionForm, recurrence_end_date: e.target.value })}
                  />
                </div>
              </>
            )}
            <div className="form-group">
              <label>Notizen</label>
              <textarea
                value={sessionForm.notes}
                onChange={(e) => setSessionForm({ ...sessionForm, notes: e.target.value })}
                rows={4}
              />
            </div>
              </form>
            </div>
            <div className="ws-modal-foot">
              <button className="btn" type="button" onClick={() => {
                setShowForm(false)
                setEditingSession(null)
              }}>
                Abbrechen
              </button>
              {editingSession && (
                <button
                  className="btn"
                  type="button"
                  onClick={() => navigate(`/session/${editingSession.id}?tab=protocol`)}
                  title="Protokoll erstellen"
                >
                  <FileText size={14} /> Protokoll erstellen
                </button>
              )}
              <button className="btn primary" style={{ margin: 0 }} type="submit" form="planner-form">
                {editingSession ? 'Aktualisieren' : 'Speichern'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="content-card" style={{ padding: '30px' }}>
        <div className="calendar-header">
          <button onClick={() => {
            const prev = new Date(currentMonth)
            prev.setMonth(prev.getMonth() - 1)
            setCurrentMonth(prev)
          }}>
            <ChevronLeft size={14} /> Vorheriger
          </button>
          <h2>
            {currentMonth.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' })}
          </h2>
          <button onClick={() => {
            const next = new Date(currentMonth)
            next.setMonth(next.getMonth() + 1)
            setCurrentMonth(next)
          }}>
            Nächster <ChevronRight size={14} />
          </button>
        </div>
        
        {viewMode === 'calendar' ? (
          <div className="calendar-grid">
            {['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map(day => (
              <div key={day} className="calendar-day-header">{day}</div>
            ))}
            {days.map((day, index) => {
              if (!day) {
                return <div key={`empty-${index}`} className="calendar-day empty"></div>
              }
              const dateStr = formatDateLocal(day)
              const daySessions = getSessionsForDate(dateStr)
              const isToday = dateStr === formatDateLocal(new Date())

              return (
                <div
                  key={index}
                  className={`calendar-day ${isToday ? 'today' : ''}`}
                  onClick={() => {
                    setSelectedDate(dateStr)
                    setShowForm(true)
                    setSessionForm({
                      ...sessionForm,
                      date: dateStr
                    })
                  }}
                >
                  <div className="calendar-day-number">{day.getDate()}</div>
                  <div className="calendar-sessions">
                    {daySessions.map(session => {
                      const typeIndex = sessionTypes.findIndex(t => t.id === session.session_type_id)
                      const type = typeIndex >= 0 ? sessionTypes[typeIndex] : null

                      // Resolve patient names
                      const patientNames = (session.patient_ids || []).map((id: number) => {
                        const p = patients.find(pat => pat.id === id)
                        return p ? p.pseudonym : '?'
                      }).join(', ')

                      // Construct display text: "Patient (EPM)" or fallback to Type Name
                      const displayText = patientNames
                        ? `${patientNames}${session.epm ? ` (${session.epm})` : ''}`
                        : (type?.name || 'Sitzung')

                      return (
                        <div
                          key={session.id}
                          className="calendar-session"
                          title={`${type?.name || ''} - ${displayText}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleEdit(session)
                          }}
                          style={{
                            cursor: 'pointer',
                            backgroundColor: COLORS[typeIndex >= 0 ? typeIndex % COLORS.length : 0],
                            color: '#fff',
                            textShadow: '0 0 2px rgba(0,0,0,0.5)',
                            fontSize: '0.75em', // Slightly smaller font for longer name
                            padding: '2px 4px',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis'
                          }}
                        >
                          {displayText}
                          {session.has_protocol && (
                            <button
                              className="calendar-session-protocol"
                              onClick={(e) => {
                                e.stopPropagation()
                                navigate(`/session/${session.id}?tab=protocol`)
                              }}
                              title="Protokoll öffnen"
                              style={{ marginLeft: 4, verticalAlign: -1, opacity: 0.85 }}
                            >
                              <FileText size={10} />
                            </button>
                          )}
                          <button
                            className="calendar-session-delete"
                            onClick={(e) => {
                              e.stopPropagation()
                              handleDelete(session)
                            }}
                            title="Löschen"
                          >
                            <X size={10} />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="ws-table-scroll">
            <table className="list-table">
              <thead>
                <tr>
                  <th>Datum</th>
                  <th>Zeit</th>
                  <th>Typ</th>
                  <th>Patient(en)</th>
                  <th>EPM</th>
                  <th style={{ textAlign: 'right' }}>Aktionen</th>
                </tr>
              </thead>
              <tbody>
                {(() => {
                  const mStart = new Date(currentMonth.getFullYear(), currentMonth.getMonth(), 1)
                  const mEnd = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 0)
                  const monthSessions = sessions.filter(s => {
                    const d = new Date(s.date)
                    return d >= mStart && d <= mEnd
                  }).sort((a, b) => {
                    const d1 = new Date(a.date + 'T' + (a.start_time || '00:00'))
                    const d2 = new Date(b.date + 'T' + (b.start_time || '00:00'))
                    return d1.getTime() - d2.getTime()
                  })

                  if (monthSessions.length === 0) {
                    return (
                      <tr>
                        <td colSpan={6} className="muted" style={{ padding: '32px', textAlign: 'center' }}>
                          Keine Sitzungen in diesem Monat geplant.
                        </td>
                      </tr>
                    )
                  }

                  return monthSessions.map(session => {
                    const typeIndex = sessionTypes.findIndex(t => t.id === session.session_type_id)
                    const type = typeIndex >= 0 ? sessionTypes[typeIndex] : null
                    const typeColor = COLORS[typeIndex >= 0 ? typeIndex % COLORS.length : 0]
                    
                    const patientNames = (session.patient_ids || []).map((id: number) => {
                      const p = patients.find(pat => pat.id === id)
                      return p ? p.pseudonym : '?'
                    }).join(', ')

                    return (
                      <tr key={session.id}>
                        <td style={{ fontWeight: 500 }}>
                          {new Date(session.date).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' })}
                          {session.has_protocol && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation()
                                navigate(`/session/${session.id}?tab=protocol`)
                              }}
                              className="icon-link"
                              title="Protokoll öffnen"
                              style={{ marginLeft: 6, verticalAlign: -2 }}
                            >
                              <FileText size={12} style={{ color: 'var(--violet)' }} />
                            </button>
                          )}
                        </td>
                        <td>
                          {session.start_time ? session.start_time : '—'}
                          {session.duration_hours ? ` (${session.duration_hours}h)` : ''}
                        </td>
                        <td>
                          <span className="ws-pill" style={{ background: `${typeColor}20`, color: typeColor }}>
                            {type?.name || 'Sitzung'}
                          </span>
                        </td>
                        <td>
                          {patientNames || '—'}
                        </td>
                        <td>
                          {session.epm || '—'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <span className="row-actions" style={{ justifyContent: 'flex-end' }}>
                            <button className="btn sm" onClick={() => handleEdit(session)}>Bearbeiten</button>
                            <button className="btn sm danger" onClick={() => handleDelete(session)}>Löschen</button>
                          </span>
                        </td>
                      </tr>
                    )
                  })
                })()}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="content-card" style={{ padding: '24px 30px' }}>
        <h2 style={{ fontSize: '16px', color: 'var(--text)', margin: '0 0 16px 0' }}>Legende</h2>
        <div className="legend">
          {sessionTypes.map((type, index) => (
            <div key={type.id} className="legend-item">
              <div className="legend-color" style={{ backgroundColor: COLORS[index % COLORS.length] }}></div>
              <span>{type.name}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#f43f5e', '#6366f1', '#14b8a6', '#8b5cf6']
