import { useEffect, useState, useMemo, useRef } from 'react'
import { Link } from 'react-router-dom'
import { utils, writeFile } from 'xlsx'
import { sessionService, patientService, educationService } from '../services/api'
import { suggestEpmForPatient, billingCodeForEpm } from '../utils/epm'
import ImportSessionModal from '../components/ImportSessionModal'
import {
  Plus, Upload, Download, BarChart3, Filter, Pencil, Trash2, Check, X,
  ArrowRight, Users2, FileText, Calendar, List, Zap, MoreHorizontal,
} from 'lucide-react'
import './SessionWorkspace.css'
import './SessionPlanner.css'

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#f43f5e', '#6366f1', '#14b8a6', '#8b5cf6']

export default function SessionManager() {
  const [sessions, setSessions] = useState<any[]>([])
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [sessionStatuses, setSessionStatuses] = useState<any[]>([])
  const [patients, setPatients] = useState<any[]>([])
  const [billingCodes, setBillingCodes] = useState<any[]>([])
  const [educationSettings, setEducationSettings] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [modalMode, setModalMode] = useState<'view' | 'edit'>('edit')
  const [editingSession, setEditingSession] = useState<any>(null)
  const [showQuarterBilling, setShowQuarterBilling] = useState(false)
  const [quarterYear, setQuarterYear] = useState(new Date().getFullYear())
  const [quarter, setQuarter] = useState(Math.floor((new Date().getMonth() + 3) / 3))
  const [quarterBillingData, setQuarterBillingData] = useState<any>(null)
  const [showCancelModal, setShowCancelModal] = useState(false)
  const [cancelSessionId, setCancelSessionId] = useState<number | null>(null)
  const [showImportModal, setShowImportModal] = useState(false)
  const [showToolsMenu, setShowToolsMenu] = useState(false)
  const toolsMenuRef = useRef<HTMLDivElement>(null)
  const [viewMode, setViewMode] = useState<'list' | 'calendar'>('calendar')
  const [currentMonth, setCurrentMonth] = useState(new Date())
  const [filters, setFilters] = useState({
    session_type_id: null as number | null,
    session_status_id: null as number | null,
    patient_id: null as number | null,
    start_date: '',
    end_date: ''
  })
  const [sessionForm, setSessionForm] = useState({
    session_type_id: 0,
    session_status_id: 0,
    date: new Date().toISOString().split('T')[0],
    start_time: '' as string,
    duration_hours: 1.0,
    notes: '',
    cost_override: null as number | null,
    revenue_override: null as number | null,
    billing_code: '' as string | null,
    patient_ids: [] as number[],
    epm: '' as string | null
  })

  useEffect(() => {
    loadData()
  }, [])

  useEffect(() => {
    if (!showToolsMenu) return
    const close = (e: MouseEvent) => {
      if (!toolsMenuRef.current?.contains(e.target as Node)) setShowToolsMenu(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [showToolsMenu])

  useEffect(() => {
    loadSessions()
    // Generate recurring sessions on load to ensure past dates are created
    sessionService.generateRecurringSessions().catch(err => {
      console.error('Error generating recurring sessions:', err)
    })
    // Transition past PLANNED sessions to TO_BE_CONFIRMED
    sessionService.transitionPastPlannedSessions().then(() => {
      loadSessions()
    }).catch(err => {
      console.error('Error transitioning past planned sessions:', err)
    })
  }, [filters])

  const loadData = async () => {
    try {
      const [typesRes, statusesRes, patientsRes, codesRes, settingsRes] = await Promise.all([
        sessionService.getSessionTypes(),
        sessionService.getSessionStatuses(),
        patientService.getPatients(),
        sessionService.getBillingCodes(),
        educationService.getSettings()
      ])
      setSessionTypes(typesRes.data)
      setSessionStatuses(statusesRes.data)
      setPatients(patientsRes.data)
      setBillingCodes(codesRes.data)
      setEducationSettings(settingsRes.data)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const loadSessions = async () => {
    try {
      const params: any = {}
      if (filters.session_type_id) params.session_type_id = filters.session_type_id
      if (filters.session_status_id) params.session_status_id = filters.session_status_id
      if (filters.patient_id) params.patient_id = filters.patient_id
      if (filters.start_date) params.start_date = filters.start_date
      if (filters.end_date) params.end_date = filters.end_date

      const response = await sessionService.getSessions(params)
      setSessions(response.data)
    } catch (error) {
      console.error('Failed to load sessions:', error)
    }
  }

  const [epmHint, setEpmHint] = useState('')

  // Auto-determine the next EPM from the patient's last EPM-bearing session.
  // Only when creating (not editing) — manual overwrite always possible.
  const applyEpmSuggestion = async (patientId: number) => {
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
      // Prepare data: convert empty strings to null and ensure correct types
      const formData: any = {
        session_type_id: sessionForm.session_type_id || undefined,
        session_status_id: sessionForm.session_status_id || undefined,
        date: sessionForm.date || undefined,
        start_time: sessionForm.start_time && sessionForm.start_time.trim() ? sessionForm.start_time.trim() : null,
        duration_hours: sessionForm.duration_hours || undefined,
        notes: sessionForm.notes && sessionForm.notes.trim() ? sessionForm.notes.trim() : null,
        cost_override: sessionForm.cost_override || null,
        revenue_override: sessionForm.revenue_override || null,
        billing_code: sessionForm.billing_code && sessionForm.billing_code.trim() ? sessionForm.billing_code.trim() : null,
        patient_ids: sessionForm.patient_ids && sessionForm.patient_ids.length > 0 ? sessionForm.patient_ids : [],
        epm: sessionForm.epm && sessionForm.epm.trim() ? sessionForm.epm.trim() : null
      }

      if (editingSession) {
        // Send all fields explicitly so clearing optional values (null) actually persists.
        // undefined values are dropped by JSON.stringify, null values are sent and clear the column.
        const updateData: any = {
          session_type_id: sessionForm.session_type_id || undefined,
          session_status_id: sessionForm.session_status_id || undefined,
          date: sessionForm.date || undefined,
          start_time: sessionForm.start_time?.trim() || null,
          duration_hours: sessionForm.duration_hours || undefined,
          notes: sessionForm.notes?.trim() || null,
          cost_override: sessionForm.cost_override ?? null,
          revenue_override: sessionForm.revenue_override ?? null,
          billing_code: sessionForm.billing_code?.trim() || null,
          patient_ids: sessionForm.patient_ids,
          epm: sessionForm.epm?.trim() || null,
        }

        await sessionService.updateSession(editingSession.id, updateData)
      } else {
        // For create, all required fields must be present
        if (!formData.session_type_id || !formData.session_status_id || !formData.date) {
          alert('Bitte füllen Sie alle Pflichtfelder aus')
          return
        }
        await sessionService.createSession(formData)
      }
      setShowForm(false)
      setEditingSession(null)
      loadSessions()
    } catch (error: any) {
      console.error('Error saving session:', error)
      console.error('Error response:', error.response?.data)

      let errorMsg = 'Fehler beim Speichern'

      if (error.response?.data) {
        const detail = error.response.data.detail
        if (Array.isArray(detail)) {
          // FastAPI validation errors
          errorMsg = detail.map((err: any) => {
            const field = err.loc?.join('.') || 'unknown'
            return `${field}: ${err.msg}`
          }).join('\n')
        } else if (typeof detail === 'string') {
          errorMsg = detail
        } else if (detail) {
          errorMsg = JSON.stringify(detail)
        }
      } else if (error.message) {
        errorMsg = error.message
      }

      alert(`Fehler beim Speichern:\n${errorMsg}`)
    }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Sitzung wirklich löschen?')) return
    try {
      await sessionService.deleteSession(id)
      loadSessions()
    } catch (error) {
      alert('Fehler beim Löschen')
    }
  }

  const handleQuickConfirm = async (sessionId: number) => {
    try {
      const completedStatus = sessionStatuses.find(s => s.code === 'COMPLETED')
      if (!completedStatus) {
        alert('Status "Abgeschlossen" nicht gefunden')
        return
      }
      await sessionService.updateSession(sessionId, { session_status_id: completedStatus.id })
      loadSessions()
    } catch (error) {
      console.error('Error confirming session:', error)
      alert('Fehler beim Bestätigen')
    }
  }

  const handleQuickCancel = (sessionId: number) => {
    setCancelSessionId(sessionId)
    setShowCancelModal(true)
  }

  const handleCancelChoice = async (choice: 'CANCELLED' | 'POSTPONED') => {
    if (!cancelSessionId) return
    try {
      const status = sessionStatuses.find(s => s.code === choice)
      if (!status) {
        alert(`Status "${choice}" nicht gefunden`)
        return
      }
      await sessionService.updateSession(cancelSessionId, { session_status_id: status.id })
      loadSessions()
    } catch (error) {
      console.error('Error cancelling session:', error)
      alert('Fehler beim Ändern des Status')
    } finally {
      setShowCancelModal(false)
      setCancelSessionId(null)
    }
  }

  const handleEdit = (session: any) => {
    setEditingSession(session)
    setSessionForm({
      session_type_id: session.session_type_id,
      session_status_id: session.session_status_id,
      date: session.date,
      start_time: session.start_time || '',
      duration_hours: session.duration_hours,
      notes: session.notes || '',
      cost_override: session.cost_override,
      revenue_override: session.revenue_override,
      billing_code: session.billing_code || '',
      patient_ids: session.patient_ids || [],
      epm: session.epm || ''
    })
    setModalMode('view')
    setShowForm(true)
  }

  const handleCancelForm = () => {
    if (editingSession) {
      // Revert any unsaved edits and drop back to the read-only view
      handleEdit(editingSession)
    } else {
      setShowForm(false)
      setEditingSession(null)
    }
  }

  const openNewForm = () => {
    setEditingSession(null)
    setEpmHint('')
    setSessionForm({
      session_type_id: sessionTypes[0]?.id || 0,
      session_status_id: sessionStatuses.find(s => s.code === 'COMPLETED')?.id || sessionStatuses[0]?.id || 0,
      date: new Date().toISOString().split('T')[0],
      start_time: '',
      duration_hours: 1.0,
      notes: '',
      cost_override: null,
      revenue_override: null,
      billing_code: '',
      epm: '',
      patient_ids: []
    })
    setModalMode('edit')
    setShowForm(true)
  }

  // Auto-calculate costs and revenue when session type or duration changes
  useEffect(() => {
    // Only auto-calculate if we have settings and we are NOT editing an existing session
    if (!showForm || !educationSettings || !sessionForm.session_type_id) return

    // If we are editing, we do not overwrite existing values automatically
    if (editingSession) return

    const selectedType = sessionTypes.find(t => t.id === sessionForm.session_type_id)
    if (!selectedType) return

    const duration = sessionForm.duration_hours || 0
    let calculatedCost = null
    let calculatedRevenue = null

    // Logic from backend/app/api/finances.py
    switch (selectedType.code) {
      case 'EINZEL_THERAPIE':
      case 'GRUPPEN_THERAPIE':
        calculatedRevenue = duration * (educationSettings.revenue_per_hour_private_therapy || 0)
        break
      case 'EINZEL_SUPERVISION':
        calculatedCost = duration * (educationSettings.costs_single_supervision_per_hour || 0)
        break
      case 'GRUPPEN_SUPERVISION':
        calculatedCost = duration * (educationSettings.costs_group_supervision_per_hour || 0)
        break
      case 'SELBSTERFAHRUNG':
        calculatedCost = duration * (educationSettings.costs_self_experience_per_hour || 0)
        break
      case 'SEMINAR_THEORIE':
        calculatedCost = duration * (educationSettings.costs_seminars_per_hour || 0)
        break
      default:
        break
    }

    // Only update if values are different to avoid infinite loops
    if (calculatedCost !== sessionForm.cost_override || calculatedRevenue !== sessionForm.revenue_override) {
      setSessionForm(prev => ({
        ...prev,
        cost_override: calculatedCost,
        revenue_override: calculatedRevenue
      }))
    }
  }, [sessionForm.session_type_id, sessionForm.duration_hours, educationSettings, showForm, editingSession, sessionTypes])

  const handleExport = () => {
    const data = sessions.map(s => {
      const type = sessionTypes.find(t => t.id === s.session_type_id)
      const status = sessionStatuses.find(st => st.id === s.session_status_id)
      const sessionPatients = s.patient_ids.map((pid: number) => {
        const p = patients.find(pat => pat.id === pid)
        return p ? p.pseudonym : ''
      }).filter(Boolean)

      return {
        'Datum': s.date,
        'Typ': type?.name || '',
        'Status': status?.name || '',
        'Dauer (h)': s.duration_hours,
        'Patienten': sessionPatients.join('; '),
        'Notizen': s.notes || '',
        'Kosten': s.cost_override || '',
        'Einnahmen': s.revenue_override || '',
        'Abrechnungscode': s.billing_code || ''
      }
    })

    const ws = utils.json_to_sheet(data)
    const wb = utils.book_new()
    utils.book_append_sheet(wb, ws, 'Sitzungen')
    writeFile(wb, `sitzungen_${new Date().toISOString().split('T')[0]}.xlsx`)
  }

  const handleLoadQuarterBilling = async () => {
    try {
      // Ensure year and quarter are numbers
      const yearNum = parseInt(String(quarterYear), 10)
      const quarterNum = parseInt(String(quarter), 10)

      if (isNaN(yearNum) || isNaN(quarterNum)) {
        alert('Bitte geben Sie ein gültiges Jahr und Quartal ein')
        return
      }

      const response = await sessionService.getQuarterBilling(yearNum, quarterNum)
      setQuarterBillingData(response.data)
      setShowQuarterBilling(true)
    } catch (error: any) {
      console.error('Error loading quarter billing:', error)
      console.error('Error response:', error.response?.data)

      let errorMsg = 'Fehler beim Laden der Quartalsabrechnung'

      if (error.response?.data) {
        const detail = error.response.data.detail
        if (Array.isArray(detail)) {
          // FastAPI validation errors
          errorMsg = detail.map((err: any) => {
            const field = err.loc?.join('.') || 'unknown'
            return `${field}: ${err.msg}`
          }).join('\n')
        } else if (typeof detail === 'string') {
          errorMsg = detail
        } else if (detail) {
          errorMsg = JSON.stringify(detail)
        }
      } else if (error.message) {
        errorMsg = error.message
      }

      alert(`Fehler beim Laden der Quartalsabrechnung:\n${errorMsg}`)
    }
  }

  const handleExportQuarterBilling = () => {
    if (!quarterBillingData) return

    const { data, billing_codes } = quarterBillingData

    // Transform data for Excel
    const excelData = data.map((row: any) => {
      const newRow: any = { 'Patient': row.patient }
      billing_codes.forEach((code: string) => {
        newRow[code] = (row[code] || 0)
      })
      newRow['Gesamt (h)'] = row.total_hours
      return newRow
    })

    // Add total row
    const totalRow: any = { 'Patient': 'Gesamt' }
    billing_codes.forEach((code: string) => {
      const total = data.reduce((sum: number, row: any) => sum + (row[code] || 0), 0)
      totalRow[code] = total
    })
    totalRow['Gesamt (h)'] = data.reduce((sum: number, row: any) => sum + row.total_hours, 0)
    excelData.push(totalRow)

    const ws = utils.json_to_sheet(excelData)
    const wb = utils.book_new()
    utils.book_append_sheet(wb, ws, `Q${quarter} ${quarterYear}`)
    writeFile(wb, `quartalsabrechnung_Q${quarter}_${quarterYear}.xlsx`)
  }

  // Optimization: Create lookup maps to avoid O(N) searches in render loop
  const sessionTypeMap = useMemo(() => {
    return sessionTypes.reduce((acc, type) => {
      acc[type.id] = type.name
      return acc
    }, {} as Record<number, string>)
  }, [sessionTypes])

  const sessionStatusMap = useMemo(() => {
    return sessionStatuses.reduce((acc, status) => {
      acc[status.id] = status.name
      return acc
    }, {} as Record<number, string>)
  }, [sessionStatuses])

  const sessionStatusCodeMap = useMemo(() => {
    return sessionStatuses.reduce((acc, status) => {
      acc[status.id] = status.code
      return acc
    }, {} as Record<number, string>)
  }, [sessionStatuses])

  const patientMap = useMemo(() => {
    return patients.reduce((acc, patient) => {
      acc[patient.id] = patient.pseudonym
      return acc
    }, {} as Record<number, string>)
  }, [patients])

  const billingCodeMap = useMemo(() => {
    return billingCodes.reduce((acc, code) => {
      acc[code.code] = code.description
      return acc
    }, {} as Record<string, string>)
  }, [billingCodes])

  // Status colour mapping for the row pills
  const statusPillClass = (code: string) => {
    switch (code) {
      case 'COMPLETED': return 'ws-pill green'
      case 'CANCELLED': return 'ws-pill red'
      case 'POSTPONED':
      case 'TO_BE_CONFIRMED': return 'ws-pill amber'
      case 'PLANNED': return 'ws-pill indigo'
      default: return 'ws-pill'
    }
  }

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

  const getSessionsForDate = (date: string) => sessions.filter(s => s.date === date)

  const openNewFormForDate = (date: string) => {
    setEditingSession(null)
    setEpmHint('')
    setSessionForm({
      session_type_id: sessionTypes[0]?.id || 0,
      session_status_id: sessionStatuses.find(s => s.code === 'PLANNED')?.id || sessionStatuses[0]?.id || 0,
      date,
      start_time: '',
      duration_hours: 1.0,
      notes: '',
      cost_override: null,
      revenue_override: null,
      billing_code: '',
      epm: '',
      patient_ids: []
    })
    setModalMode('edit')
    setShowForm(true)
  }

  const calendarDays = getCalendarDays(currentMonth)

  const totalHours = sessions.reduce((sum, s) => sum + s.duration_hours, 0)
  const totalCosts = sessions.reduce((sum, s) => sum + (s.cost_override || 0), 0)
  const totalRevenue = sessions.reduce((sum, s) => sum + (s.revenue_override || 0), 0)

  if (loading) return <div className="ws-wrap"><div className="ws-loading">Lade Daten…</div></div>

  return (
    <div className="ws-wrap">
      <div className="ws-head">
        <h1>Sitzungsverwaltung</h1>
      </div>
      <p className="ws-sub">Alle Sitzungen. Öffnen für Vorbereitung, Durchführung und Protokoll.</p>

      <div className="ws-toolbar">
        <div className="ws-segment">
          <button className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>
            <List size={13} style={{ verticalAlign: -2 }} /> Liste
          </button>
          <button className={viewMode === 'calendar' ? 'active' : ''} onClick={() => setViewMode('calendar')}>
            <Calendar size={13} style={{ verticalAlign: -2 }} /> Kalender
          </button>
        </div>
        <button className="btn primary" onClick={openNewForm}>
          <Plus size={15} /> Neue Sitzung
        </button>
        <div className="ws-menu-wrap" ref={toolsMenuRef}>
          <button className="btn" onClick={() => setShowToolsMenu(o => !o)}>
            <MoreHorizontal size={15} /> Weitere Aktionen
          </button>
          {showToolsMenu && (
            <div className="ws-menu">
              <button onClick={() => { setShowToolsMenu(false); setShowImportModal(true) }}>
                <Upload size={14} /> Import
              </button>
              <button onClick={() => { setShowToolsMenu(false); handleExport() }}>
                <Download size={14} /> Excel Export
              </button>
            </div>
          )}
        </div>
        <button className="btn" onClick={() => setShowQuarterBilling(!showQuarterBilling)}>
          <BarChart3 size={15} /> Quartalsabrechnung
        </button>
      </div>

      {/* Cancel reason modal */}
      {showCancelModal && (
        <div className="ws-modal-backdrop" onClick={() => { setShowCancelModal(false); setCancelSessionId(null) }}>
          <div className="ws-modal" style={{ maxWidth: 420 }} onClick={e => e.stopPropagation()}>
            <div className="ws-modal-head"><h2>Termin stornieren</h2></div>
            <div className="ws-modal-body">
              <p style={{ margin: 0 }}>Wie möchtest du den Termin markieren?</p>
            </div>
            <div className="ws-modal-foot">
              <button className="btn" onClick={() => { setShowCancelModal(false); setCancelSessionId(null) }}>
                Abbrechen
              </button>
              <button className="btn danger" onClick={() => handleCancelChoice('CANCELLED')}>
                <X size={14} /> Abgesagt
              </button>
              <button className="btn primary" onClick={() => handleCancelChoice('POSTPONED')}>
                Verschoben
              </button>
            </div>
          </div>
        </div>
      )}

      {showImportModal && (
        <ImportSessionModal
          onClose={() => setShowImportModal(false)}
          onImportComplete={loadSessions}
        />
      )}

      {showQuarterBilling && (
        <div className="ws-card" style={{ marginBottom: 20 }}>
          <h3>Quartalsabrechnung</h3>
          <div className="ws-filters" style={{ background: 'transparent', border: 'none', padding: 0 }}>
            <div className="ws-field">
              <label>Jahr</label>
              <input
                className="ws-input"
                type="number"
                value={quarterYear}
                onChange={(e) => setQuarterYear(parseInt(e.target.value) || new Date().getFullYear())}
                min="2020"
                max="2100"
              />
            </div>
            <div className="ws-field">
              <label>Quartal</label>
              <select className="ws-select" value={quarter} onChange={(e) => setQuarter(parseInt(e.target.value))}>
                <option value={1}>Q1 (Jan – Mär)</option>
                <option value={2}>Q2 (Apr – Jun)</option>
                <option value={3}>Q3 (Jul – Sep)</option>
                <option value={4}>Q4 (Okt – Dez)</option>
              </select>
            </div>
            <div className="ws-field" style={{ justifyContent: 'flex-end' }}>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn primary" onClick={handleLoadQuarterBilling}>Daten laden</button>
                {quarterBillingData && (
                  <button className="btn" onClick={handleExportQuarterBilling}>
                    <Download size={14} /> Export
                  </button>
                )}
              </div>
            </div>
          </div>

          {quarterBillingData && (
            <div className="ws-table-scroll" style={{ marginTop: 16 }}>
              <table className="list-table">
                <thead>
                  <tr>
                    <th>Patient</th>
                    {quarterBillingData.billing_codes.map((code: string) => (
                      <th key={code} style={{ textAlign: 'right' }}>{code}</th>
                    ))}
                    <th style={{ textAlign: 'right' }}>Gesamt (h)</th>
                  </tr>
                </thead>
                <tbody>
                  {quarterBillingData.data.length === 0 ? (
                    <tr>
                      <td colSpan={quarterBillingData.billing_codes.length + 2} className="muted" style={{ textAlign: 'center' }}>
                        Keine Daten für dieses Quartal
                      </td>
                    </tr>
                  ) : (
                    quarterBillingData.data.map((row: any, idx: number) => (
                      <tr key={idx}>
                        <td><strong>{row.patient}</strong></td>
                        {quarterBillingData.billing_codes.map((code: string) => (
                          <td key={code} className="num">{(row[code] || 0).toFixed(2)} h</td>
                        ))}
                        <td className="num" style={{ fontWeight: 700 }}>{row.total_hours.toFixed(2)} h</td>
                      </tr>
                    ))
                  )}
                </tbody>
                {quarterBillingData.data.length > 0 && (
                  <tfoot>
                    <tr style={{ fontWeight: 700, background: 'var(--surface-2)' }}>
                      <td>Gesamt</td>
                      {quarterBillingData.billing_codes.map((code: string) => {
                        const total = quarterBillingData.data.reduce((sum: number, row: any) => sum + (row[code] || 0), 0)
                        return <td key={code} className="num">{total.toFixed(2)} h</td>
                      })}
                      <td className="num">
                        {quarterBillingData.data.reduce((sum: number, row: any) => sum + row.total_hours, 0).toFixed(2)} h
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </div>
      )}

      {/* Filters */}
      <div className="ws-filters">
        <div className="ws-field">
          <label><Filter size={11} style={{ verticalAlign: -1 }} /> Sitzungstyp</label>
          <select
            className="ws-select"
            value={filters.session_type_id || ''}
            onChange={(e) => setFilters({ ...filters, session_type_id: e.target.value ? parseInt(e.target.value) : null })}
          >
            <option value="">Alle</option>
            {sessionTypes.map(type => (
              <option key={type.id} value={type.id}>{type.name}</option>
            ))}
          </select>
        </div>
        <div className="ws-field">
          <label>Status</label>
          <select
            className="ws-select"
            value={filters.session_status_id || ''}
            onChange={(e) => setFilters({ ...filters, session_status_id: e.target.value ? parseInt(e.target.value) : null })}
          >
            <option value="">Alle</option>
            {sessionStatuses.map(status => (
              <option key={status.id} value={status.id}>{status.name}</option>
            ))}
          </select>
        </div>
        <div className="ws-field">
          <label>Patient:in</label>
          <select
            className="ws-select"
            value={filters.patient_id || ''}
            onChange={(e) => setFilters({ ...filters, patient_id: e.target.value ? parseInt(e.target.value) : null })}
          >
            <option value="">Alle</option>
            {patients.map(patient => (
              <option key={patient.id} value={patient.id}>{patient.pseudonym}</option>
            ))}
          </select>
        </div>
        <div className="ws-field">
          <label>Von</label>
          <input
            className="ws-input"
            type="date"
            value={filters.start_date}
            onChange={(e) => setFilters({ ...filters, start_date: e.target.value })}
          />
        </div>
        <div className="ws-field">
          <label>Bis</label>
          <input
            className="ws-input"
            type="date"
            value={filters.end_date}
            onChange={(e) => setFilters({ ...filters, end_date: e.target.value })}
          />
        </div>
      </div>

      <div className="ws-stats">
        <div className="ws-stat">
          <div className="label">Sitzungen</div>
          <div className="value">{sessions.length}</div>
        </div>
        <div className="ws-stat">
          <div className="label">Stunden</div>
          <div className="value">{totalHours.toFixed(1)} h</div>
        </div>
        <div className="ws-stat">
          <div className="label">Kosten</div>
          <div className="value">{totalCosts.toFixed(2)} €</div>
        </div>
        <div className="ws-stat">
          <div className="label">Einnahmen</div>
          <div className="value">{totalRevenue.toFixed(2)} €</div>
        </div>
      </div>

      {/* Create / edit modal */}
      {showForm && (
        <div className="ws-modal-backdrop" onClick={() => { setShowForm(false); setEditingSession(null) }}>
          <div className="ws-modal" onClick={e => e.stopPropagation()}>
            <div className="ws-modal-head">
              <h2>{modalMode === 'view' ? 'Sitzung' : editingSession ? 'Sitzung bearbeiten' : 'Neue Sitzung'}</h2>
              <button
                className="btn icon"
                style={{ marginLeft: 'auto' }}
                onClick={() => { setShowForm(false); setEditingSession(null) }}
                title="Schließen"
              ><X size={16} /></button>
            </div>
            <div className="ws-modal-body">
            {modalMode === 'view' && editingSession ? (
              <div className="ws-view">
                <div className="ws-form-section">
                  <div className="ws-view-hero">
                    <span className={statusPillClass(sessionStatusCodeMap[editingSession.session_status_id] || '')}>
                      {sessionStatusMap[editingSession.session_status_id] || '—'}
                    </span>
                    <span className="ws-view-date">
                      {editingSession.date}{editingSession.start_time ? ` · ${editingSession.start_time}` : ''}
                    </span>
                  </div>
                  <div className="ws-view-row">
                    <span className="k">Sitzungstyp</span>
                    <span className="v">{sessionTypeMap[editingSession.session_type_id] || '—'}</span>
                  </div>
                  <div className="ws-view-row">
                    <span className="k">Dauer</span>
                    <span className="v">{editingSession.duration_hours} h</span>
                  </div>
                </div>

                <div className="ws-form-section">
                  <div className="ws-form-section-title"><Users2 size={12} /> Patient:innen</div>
                  <div className="ws-view-row">
                    <span className="v">
                      {(editingSession.patient_ids || []).map((pid: number) => patientMap[pid]).filter(Boolean).join(', ') || '—'}
                    </span>
                  </div>
                </div>

                <div className="ws-form-section">
                  <div className="ws-form-section-title"><BarChart3 size={12} /> Abrechnung</div>
                  <div className="ws-view-row">
                    <span className="k">EPM</span>
                    <span className="v">{editingSession.epm ? <span className="ws-pill violet">{editingSession.epm}</span> : '—'}</span>
                  </div>
                  <div className="ws-view-row">
                    <span className="k">Abrechnungscode</span>
                    <span className="v" title={billingCodeMap[editingSession.billing_code] || ''}>{editingSession.billing_code || '—'}</span>
                  </div>
                  <div className="ws-view-row">
                    <span className="k">Kosten</span>
                    <span className="v">{editingSession.cost_override ? `${editingSession.cost_override.toFixed(2)} €` : '—'}</span>
                  </div>
                  <div className="ws-view-row">
                    <span className="k">Einnahmen</span>
                    <span className="v">{editingSession.revenue_override ? `${editingSession.revenue_override.toFixed(2)} €` : '—'}</span>
                  </div>
                </div>

                {editingSession.notes && (
                  <div className="ws-form-section">
                    <div className="ws-form-section-title"><FileText size={12} /> Notizen</div>
                    <div className="ws-view-notes">{editingSession.notes}</div>
                  </div>
                )}
              </div>
            ) : (
              <form id="session-form" onSubmit={handleSave}>
                <div className="ws-form-section">
                  <div className="ws-form-section-title"><Calendar size={12} /> Termin</div>
                <div className="ws-form-grid">
                  <div className="ws-field">
                    <label>Sitzungstyp *</label>
                    <select
                      className="ws-select"
                      value={sessionForm.session_type_id}
                      onChange={(e) => setSessionForm({ ...sessionForm, session_type_id: parseInt(e.target.value) })}
                      required
                    >
                      {sessionTypes.map(type => (
                        <option key={type.id} value={type.id}>{type.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="ws-field">
                    <label>Status *</label>
                    <select
                      className="ws-select"
                      value={sessionForm.session_status_id}
                      onChange={(e) => setSessionForm({ ...sessionForm, session_status_id: parseInt(e.target.value) })}
                      required
                    >
                      {sessionStatuses.map(status => (
                        <option key={status.id} value={status.id}>{status.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="ws-field">
                    <label>Datum *</label>
                    <input
                      className="ws-input"
                      type="date"
                      value={sessionForm.date}
                      onChange={(e) => setSessionForm({ ...sessionForm, date: e.target.value })}
                      required
                    />
                  </div>
                  <div className="ws-field">
                    <label>Uhrzeit</label>
                    <input
                      className="ws-input"
                      type="time"
                      value={sessionForm.start_time || ''}
                      onChange={(e) => setSessionForm({ ...sessionForm, start_time: e.target.value })}
                      placeholder="HH:MM"
                    />
                  </div>
                  <div className="ws-field">
                    <label>Dauer (Stunden) *</label>
                    <input
                      className="ws-input"
                      type="number"
                      step="0.1"
                      value={sessionForm.duration_hours}
                      onChange={(e) => setSessionForm({ ...sessionForm, duration_hours: parseFloat(e.target.value) })}
                      required
                    />
                  </div>
                </div>
                </div>

                <div className="ws-form-section">
                  <div className="ws-form-section-title"><Users2 size={12} /> Patient:innen</div>
                  <div className="ws-field">
                    <div className="ws-check-list">
                      {patients.map(patient => (
                        <label key={patient.id} className="ws-check">
                          <input
                            type="checkbox"
                            checked={sessionForm.patient_ids.includes(patient.id)}
                            onChange={(e) => {
                              if (e.target.checked) {
                                const newIds = [...sessionForm.patient_ids, patient.id]
                                setSessionForm({ ...sessionForm, patient_ids: newIds })
                                // Auto-suggest next EPM when exactly one patient is selected (create only)
                                if (!editingSession && newIds.length === 1) applyEpmSuggestion(patient.id)
                              } else {
                                setSessionForm({ ...sessionForm, patient_ids: sessionForm.patient_ids.filter(id => id !== patient.id) })
                                setEpmHint('')
                              }
                            }}
                          />
                          <span>{patient.pseudonym}</span>
                        </label>
                      ))}
                      {patients.length === 0 && <span className="muted">Keine Patienten vorhanden</span>}
                    </div>
                  </div>
                </div>

                <div className="ws-form-section">
                  <div className="ws-form-section-title"><BarChart3 size={12} /> Abrechnung</div>
                <div className="ws-form-grid">
                  <div className="ws-field">
                    <label>EPM Code (EBM-Kürzel)</label>
                    <input
                      className="ws-input"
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
                            const num = parseInt(upper.substring(1))
                            if (num >= 1 && num <= 12) newBillingCode = '35421'
                            else if (num >= 13 && num <= 24) newBillingCode = '35422'
                            else if (!isNaN(num)) newBillingCode = '35425'
                          }
                        }

                        setSessionForm({ ...sessionForm, epm: val, billing_code: newBillingCode || '' })
                        setEpmHint('')
                      }}
                      placeholder="z.B. T1, P1"
                    />
                    {epmHint && <div className="ws-hint"><Zap size={12} style={{ verticalAlign: -2 }} /> {epmHint}</div>}
                  </div>
                  <div className="ws-field">
                    <label>Abrechnungscode</label>
                    <select
                      className="ws-select"
                      value={sessionForm.billing_code || ''}
                      onChange={(e) => setSessionForm({ ...sessionForm, billing_code: e.target.value || null })}
                    >
                      <option value="">Kein Abrechnungscode</option>
                      {billingCodes.map(code => (
                        <option key={code.id} value={code.code}>{code.code} – {code.description}</option>
                      ))}
                    </select>
                  </div>
                  <div className="ws-field">
                    <label>Kosten (Override)</label>
                    <input
                      className="ws-input"
                      type="number"
                      step="0.01"
                      value={sessionForm.cost_override || ''}
                      onChange={(e) => setSessionForm({ ...sessionForm, cost_override: e.target.value ? parseFloat(e.target.value) : null })}
                    />
                  </div>
                  <div className="ws-field">
                    <label>Einnahmen (Override)</label>
                    <input
                      className="ws-input"
                      type="number"
                      step="0.01"
                      value={sessionForm.revenue_override || ''}
                      onChange={(e) => setSessionForm({ ...sessionForm, revenue_override: e.target.value ? parseFloat(e.target.value) : null })}
                    />
                  </div>
                </div>
                </div>

                <div className="ws-form-section">
                  <div className="ws-form-section-title"><FileText size={12} /> Notizen</div>
                  <div className="ws-field">
                    <textarea
                      className="ws-textarea"
                      style={{ minHeight: 100 }}
                      value={sessionForm.notes}
                      onChange={(e) => setSessionForm({ ...sessionForm, notes: e.target.value })}
                    />
                  </div>
                </div>
              </form>
            )}
            </div>
            <div className="ws-modal-foot">
              {editingSession && (
                <button
                  type="button"
                  className="btn danger"
                  style={{ marginRight: 'auto' }}
                  onClick={() => {
                    if (confirm('Sitzung wirklich löschen?')) {
                      handleDelete(editingSession.id)
                      setShowForm(false)
                      setEditingSession(null)
                    }
                  }}
                >
                  <Trash2 size={14} /> Löschen
                </button>
              )}
              {modalMode === 'view' && editingSession ? (
                <>
                  <Link
                    to={`/session/${editingSession.id}?tab=protocol`}
                    className="btn"
                    onClick={() => { setShowForm(false); setEditingSession(null) }}
                  >
                    <FileText size={14} /> Protokoll
                  </Link>
                  <Link
                    to={`/session/${editingSession.id}`}
                    className="btn"
                    onClick={() => { setShowForm(false); setEditingSession(null) }}
                  >
                    Workspace öffnen <ArrowRight size={14} />
                  </Link>
                  <button type="button" className="btn" onClick={() => { setShowForm(false); setEditingSession(null) }}>
                    Schließen
                  </button>
                  <button type="button" className="btn primary" onClick={() => setModalMode('edit')}>
                    <Pencil size={14} /> Bearbeiten
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn" onClick={handleCancelForm}>
                    Abbrechen
                  </button>
                  <button type="submit" form="session-form" className="btn primary">
                    {editingSession ? 'Aktualisieren' : 'Sitzung hinzufügen'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {viewMode === 'calendar' ? (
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
                <div
                  key={index}
                  className={`calendar-day ${isToday ? 'today' : ''}`}
                  onClick={() => openNewFormForDate(dateStr)}
                >
                  <div className="calendar-day-number">{day.getDate()}</div>
                  <div className="calendar-sessions">
                    {daySessions.map(session => {
                      const typeIndex = sessionTypes.findIndex(t => t.id === session.session_type_id)
                      const type = typeIndex >= 0 ? sessionTypes[typeIndex] : null
                      const sessionPatients = (session.patient_ids || [])
                        .map((pid: number) => patientMap[pid]).filter(Boolean)
                      const displayText = sessionPatients.length > 0
                        ? `${sessionPatients.join(', ')}${session.epm ? ` (${session.epm})` : ''}`
                        : (type?.name || 'Sitzung')

                      return (
                        <div
                          key={session.id}
                          className="calendar-session"
                          title={`${type?.name || ''} - ${displayText}`}
                          onClick={(e) => { e.stopPropagation(); handleEdit(session) }}
                          style={{
                            cursor: 'pointer',
                            backgroundColor: COLORS[typeIndex >= 0 ? typeIndex % COLORS.length : 0],
                            color: '#fff',
                            textShadow: '0 0 2px rgba(0,0,0,0.5)',
                          }}
                        >
                          {displayText}
                          {session.has_protocol && (
                            <Link
                              to={`/session/${session.id}?tab=protocol`}
                              onClick={(e) => e.stopPropagation()}
                              title="Protokoll öffnen"
                              style={{ background: 'none', border: 'none', padding: 0, marginLeft: 4, display: 'inline-flex', verticalAlign: -1, opacity: 0.85 }}
                            >
                              <FileText size={10} />
                            </Link>
                          )}
                          <button
                            className="calendar-session-delete"
                            onClick={(e) => { e.stopPropagation(); handleDelete(session.id) }}
                            title="Löschen"
                          >
                            ×
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : sessions.length === 0 ? (
        <div className="ws-card">
          <p className="prep-empty" style={{ padding: 0 }}>Keine Sitzungen gefunden.</p>
        </div>
      ) : (
        <div className="ws-table-scroll">
          <table className="list-table">
            <thead>
              <tr>
                <th>Datum</th>
                <th>Typ</th>
                <th>Status</th>
                <th>Dauer</th>
                <th>Patient:innen</th>
                <th>EPM</th>
                <th>Abrechnung</th>
                <th style={{ textAlign: 'right' }}>Kosten</th>
                <th style={{ textAlign: 'right' }}>Einnahmen</th>
                <th className="sticky-end">Aktionen</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map(session => {
                const statusCode = sessionStatusCodeMap[session.session_status_id] || ''
                const sessionPatients = (session.patient_ids || [])
                  .map((pid: number) => patientMap[pid])
                  .filter(Boolean)
                return (
                  <tr key={session.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {session.date}{session.start_time ? ` · ${session.start_time}` : ''}
                      {session.has_protocol && (
                        <Link
                          to={`/session/${session.id}?tab=protocol`}
                          title="Protokoll öffnen"
                          style={{ marginLeft: 6, display: 'inline-flex', verticalAlign: -2 }}
                        >
                          <FileText size={12} style={{ color: 'var(--violet)' }} />
                        </Link>
                      )}
                    </td>
                    <td>{sessionTypeMap[session.session_type_id] || '—'}</td>
                    <td>
                      <span className={statusPillClass(statusCode)}>
                        {sessionStatusMap[session.session_status_id] || '—'}
                      </span>
                    </td>
                    <td>{session.duration_hours} h</td>
                    <td>
                      {sessionPatients.length > 0 ? (
                        <><Users2 size={13} style={{ verticalAlign: -2 }} /> {sessionPatients.join(', ')}</>
                      ) : <span className="muted">—</span>}
                    </td>
                    <td>{session.epm ? <span className="ws-pill violet">{session.epm}</span> : <span className="muted">—</span>}</td>
                    <td>
                      {session.billing_code
                        ? <span title={billingCodeMap[session.billing_code] || ''}>{session.billing_code}</span>
                        : <span className="muted">—</span>}
                    </td>
                    <td className="num">{session.cost_override ? `${session.cost_override.toFixed(2)} €` : <span className="muted">—</span>}</td>
                    <td className="num">{session.revenue_override ? `${session.revenue_override.toFixed(2)} €` : <span className="muted">—</span>}</td>
                    <td className="sticky-end">
                      <span className="row-actions">
                        <Link className="list-link" to={`/session/${session.id}`} title="Übersicht, Vorbereitung, Durchführung, Protokoll">
                          Öffnen <ArrowRight size={12} style={{ verticalAlign: -1 }} />
                        </Link>
                        <button className="btn icon" onClick={() => handleEdit(session)} title="Bearbeiten">
                          <Pencil size={14} />
                        </button>
                        {statusCode === 'PLANNED' && (
                          <button className="btn icon success" onClick={() => handleQuickConfirm(session.id)} title="Bestätigen">
                            <Check size={14} />
                          </button>
                        )}
                        {statusCode !== 'CANCELLED' && (
                          <button className="btn icon danger" onClick={() => handleQuickCancel(session.id)} title="Stornieren">
                            <X size={14} />
                          </button>
                        )}
                        <button className="btn icon danger" onClick={() => handleDelete(session.id)} title="Löschen">
                          <Trash2 size={14} />
                        </button>
                      </span>
                    </td>
                  </tr>

                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
