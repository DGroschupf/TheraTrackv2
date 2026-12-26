import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, Link } from 'react-router-dom'
import { protocolService, sessionService, patientService } from '../services/api'
import ProtocolEditorPanel, { stripHtml } from '../components/ProtocolEditorPanel'
import { suggestEpmForPatient } from '../utils/epm'
import DiagnosenTab from '../components/DiagnosenTab'
import AntraegeTab from '../components/AntraegeTab'
import WordImportModal from '../components/WordImportModal'
import BulkWordImportModal from '../components/BulkWordImportModal'
import SessionRecording from './SessionRecording'
import {
  ArrowLeft, LayoutList, LayoutGrid, List, Trash2, FileText, FolderOpen, Plus, X,
  Calendar, User, Zap, ClipboardList, ArrowRight, AlertCircle, MoreHorizontal,
  SlidersHorizontal,
} from 'lucide-react'
import './Page.css'
import './ProtocolEditor.css'
import './SessionWorkspace.css'

export default function SessionProtocols() {
  // View state: 'list' or 'editor'
  const [view, setView] = useState<'list' | 'editor'>('list')
  const [topTab, setTopTab] = useState<'protokolle' | 'diagnosen' | 'antraege' | 'aufnahmen'>('protokolle')

  // List view state
  const [allProtocols, setAllProtocols] = useState<any[]>([])
  const [filterText, setFilterText] = useState('')
  const [epmFilter, setEpmFilter] = useState('')
  const [patientFilter, setPatientFilter] = useState('')
  const [listLoading, setListLoading] = useState(true)
  const [layout, setLayout] = useState<'grid' | 'list'>(
    () => (localStorage.getItem('protocolListLayout') as 'grid' | 'list') || 'grid'
  )

  const changeLayout = (mode: 'grid' | 'list') => {
    setLayout(mode)
    localStorage.setItem('protocolListLayout', mode)
  }

  // Session selector for new protocol
  const [showSessionSelector, setShowSessionSelector] = useState(false)
  const [sessionFilterText, setSessionFilterText] = useState('')
  const [showWordImport, setShowWordImport] = useState(false)
  const [showBulkWordImport, setShowBulkWordImport] = useState(false)
  const [showPendingProtocols, setShowPendingProtocols] = useState(false)
  const [pendingFilterText, setPendingFilterText] = useState('')
  const [showImportMenu, setShowImportMenu] = useState(false)
  const importMenuRef = useRef<HTMLDivElement>(null)
  // Patient- and EPM-filter live in a popover instead of two always-visible
  // dropdowns — the toolbar is a search field plus actions again.
  const [showFilterMenu, setShowFilterMenu] = useState(false)
  const filterMenuRef = useRef<HTMLDivElement>(null)

  // Quick "new protocol for a patient" — the session is created automatically.
  const [newPatientId, setNewPatientId] = useState<number | ''>('')
  const [newDate, setNewDate] = useState(() => new Date().toISOString().split('T')[0])
  const [creating, setCreating] = useState(false)

  // Editor state — the editing surface itself lives in ProtocolEditorPanel
  const [sessions, setSessions] = useState<any[]>([])
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [sessionStatuses, setSessionStatuses] = useState<any[]>([])
  const [patients, setPatients] = useState<any[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<number | null>(null)
  const [hasChanges, setHasChanges] = useState(false)
  const [antraegePatientId, setAntraegePatientId] = useState<number | null>(null)

  const location = useLocation()

  // Per-tab scroll memory: restore where we left off if we come back within
  // 90s, otherwise (or on first visit this session) start at the top.
  const tabScrollRef = useRef<Record<string, { top: number; ts: number }>>({})
  const SCROLL_MEMORY_MS = 90_000

  const switchTab = (tab: typeof topTab) => {
    const container = document.querySelector('.main-content') as HTMLElement | null
    if (container) tabScrollRef.current[topTab] = { top: container.scrollTop, ts: Date.now() }
    setTopTab(tab)
  }

  useLayoutEffect(() => {
    const container = document.querySelector('.main-content') as HTMLElement | null
    if (!container) return
    const saved = tabScrollRef.current[topTab]
    const recent = saved && Date.now() - saved.ts < SCROLL_MEMORY_MS
    container.scrollTop = recent ? saved.top : 0
  }, [topTab])

  useEffect(() => {
    if (!showFilterMenu) return
    const onDown = (e: MouseEvent) => {
      if (!filterMenuRef.current?.contains(e.target as Node)) setShowFilterMenu(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showFilterMenu])

  useEffect(() => {
    if (!showImportMenu) return
    const close = (e: MouseEvent) => {
      if (!importMenuRef.current?.contains(e.target as Node)) setShowImportMenu(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [showImportMenu])

  useEffect(() => {
    loadAllProtocols()
    loadSessions()

    // Check if we were redirected here to create a specific protocol
    if (location.state?.sessionId) {
      openSession(location.state.sessionId)
      // Clear state so we don't reopen it on refresh
      window.history.replaceState({}, document.title)
    } else if (location.state?.tab) {
      // Redirected to a specific tab (e.g. Anträge from PatientManagement)
      setTopTab(location.state.tab)
      if (location.state.patientId) setAntraegePatientId(location.state.patientId)
      window.history.replaceState({}, document.title)
    }
  }, [])

  const loadAllProtocols = async () => {
    setListLoading(true)
    try {
      const response = await protocolService.getAllProtocols()
      setAllProtocols(response.data || [])
    } catch (error) {
      console.error('Failed to load protocols:', error)
    } finally {
      setListLoading(false)
    }
  }

  const loadSessions = async () => {
    try {
      const [sessionsRes, typesRes, patientsRes, statusesRes] = await Promise.all([
        sessionService.getSessions(),
        sessionService.getSessionTypes(),
        patientService.getPatients(),
        sessionService.getSessionStatuses(),
      ])
      setSessions(sessionsRes.data)
      setSessionTypes(typesRes.data)
      setPatients(patientsRes.data)
      setSessionStatuses(statusesRes.data)
    } catch (error) {
      console.error('Failed to load sessions:', error)
    }
  }

  const handleDeleteProtocol = async (e: React.MouseEvent, p: any) => {
    e.stopPropagation()
    if (!confirm(`Protokoll "${p.protocol_title || 'Ohne Titel'}" (${p.session_date}) wirklich löschen?`)) return
    try {
      await protocolService.deleteProtocol(p.session_id)
      setAllProtocols(prev => prev.filter(x => x.id !== p.id))
    } catch (error) {
      console.error('Failed to delete protocol:', error)
      alert('Löschen fehlgeschlagen.')
    }
  }

  const openSession = (sessionId: number) => {
    setSelectedSessionId(sessionId)
    setShowSessionSelector(false)
    setSessionFilterText('')
    setHasChanges(false)
    setView('editor')
  }

  // Create a protocol straight from a patient: a session is spun up behind the
  // scenes (date defaults to today, type & EPM inferred from the patient's
  // history) and the editor opens on it. The date can be changed later, or the
  // session reassigned, in Sitzungen — none of that blocks writing now.
  const handleCreateForPatient = async () => {
    if (!newPatientId || creating) return
    setCreating(true)
    try {
      const pid = newPatientId as number
      const { suggestion } = suggestEpmForPatient(sessions, pid)

      // Type: the patient's most recent session type, else the first
      // non-supervision type, else whatever exists first.
      const patientSessions = sessions
        .filter(s => (s.patient_ids || []).includes(pid))
        .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
      const lastSession = patientSessions[patientSessions.length - 1]
      const lastTypeId = lastSession?.session_type_id || null
      const lastDuration = lastSession?.duration_hours
      const nonSupervision = sessionTypes.find(t => !((t.code || '').includes('SUPERVISION')))
      // Never inherit a Supervision type from the last session — supervision
      // sessions aren't tied to a patient's treatment, so defaulting to it here
      // silently mislabels the new session.
      const lastTypeIsSupervision = (sessionTypes.find(t => t.id === lastTypeId)?.code || '').includes('SUPERVISION')
      const typeId = (lastTypeId && !lastTypeIsSupervision ? lastTypeId : null) || nonSupervision?.id || sessionTypes[0]?.id
      const completed = sessionStatuses.find(s => s.code === 'COMPLETED')

      const res = await sessionService.createSession({
        session_type_id: typeId,
        session_status_id: completed?.id || sessionStatuses[0]?.id,
        date: newDate || new Date().toISOString().split('T')[0],
        duration_hours: lastDuration || 1,
        patient_ids: [pid],
        epm: suggestion || null,
      })
      const newId = res.data?.id
      if (!newId) throw new Error('no id')
      setNewPatientId('')
      openSession(newId)
    } catch {
      alert('Sitzung konnte nicht angelegt werden.')
    } finally {
      setCreating(false)
    }
  }

  const handleBackToList = () => {
    if (hasChanges && !confirm('Ungespeicherte Änderungen verwerfen?')) return
    setView('list')
    setSelectedSessionId(null)
    setHasChanges(false)
    loadAllProtocols()
  }

  // Distinct EPM values present in the current protocol list, for the filter dropdown.
  const epmOptions = Array.from(new Set(allProtocols.map(p => p.epm).filter(Boolean))).sort()
  const activeFilterCount = (patientFilter ? 1 : 0) + (epmFilter ? 1 : 0)

  // Sessions that already happened but have no protocol yet
  const existingProtocolSessionIds = new Set(allProtocols.map(p => p.session_id))
  const today = new Date().toISOString().slice(0, 10)
  const pendingSessions = sessions
    .filter(s => {
      if (!s.date || s.date > today || existingProtocolSessionIds.has(s.id)) return false
      const type = sessionTypes.find(t => t.id === s.session_type_id)
      return type?.code === 'EINZEL_THERAPIE'
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1))
  const filteredPendingSessions = pendingSessions.filter(session => {
    if (!pendingFilterText.trim()) return true
    const search = pendingFilterText.toLowerCase()
    const type = sessionTypes.find(t => t.id === session.session_type_id)
    const typeName = type?.name || 'Sitzung'
    const sessionPatients = (session.patient_ids || []).map((pid: number) => {
      const p = patients.find(pat => pat.id === pid)
      return p ? p.pseudonym : ''
    }).filter(Boolean).join(', ')
    return (
      (session.date || '').toLowerCase().includes(search) ||
      typeName.toLowerCase().includes(search) ||
      sessionPatients.toLowerCase().includes(search) ||
      (session.epm || '').toLowerCase().includes(search)
    )
  })

  // Filter protocols
  const filteredProtocols = allProtocols.filter(p => {
    if (epmFilter && p.epm !== epmFilter) return false
    if (patientFilter && !(p.patient_names || []).includes(patientFilter)) return false
    if (!filterText) return true
    const search = filterText.toLowerCase()
    return (
      (p.protocol_title || '').toLowerCase().includes(search) ||
      (p.session_type || '').toLowerCase().includes(search) ||
      (p.session_date || '').includes(search) ||
      (p.patient_names || []).some((name: string) => name.toLowerCase().includes(search))
    )
  })

  // ============ LIST VIEW ============
  if (view === 'list') {
    return (
      <div className="page">
        <h1>Dokumentation</h1>

        <div className="ws-tabs">
          {(['protokolle', 'diagnosen', 'antraege', 'aufnahmen'] as const).map(tab => (
            <button
              key={tab}
              className={`ws-tab ${topTab === tab ? 'active' : ''}`}
              onClick={() => switchTab(tab)}
            >
              {tab === 'protokolle' ? 'Protokolle'
                : tab === 'diagnosen' ? 'Diagnosen'
                : tab === 'antraege' ? 'Anträge & Berichte'
                : 'Aufnahmen'}
            </button>
          ))}
        </div>

        {/* Diagnosen tab — kept mounted (not just hidden by `&&`) so its own data/scroll
            state survives switching away and back, matching the tab scroll memory below. */}
        <div style={{ flex: 1, minHeight: 0, display: topTab === 'diagnosen' ? 'block' : 'none' }}>
          <DiagnosenTab />
        </div>

        {/* Aufnahmen tab — the recording studio (freie Aufnahme ohne Sitzung,
            Transkript-Archiv, Protokollentwurf). Recording *inside* a session
            lives in the Sitzungs-Arbeitsraum; this is the cross-session view.
            Mounted lazily: it asks for the microphone only once opened. */}
        {topTab === 'aufnahmen' && (
          <div style={{ flex: 1, minHeight: 0 }}>
            <SessionRecording embedded onOpenProtocol={openSession} />
          </div>
        )}

        {/* Anträge tab — kept mounted for the same reason. */}
        <div style={{ flex: 1, minHeight: 0, display: topTab === 'antraege' ? 'block' : 'none' }}>
          <AntraegeTab patients={patients} initialPatientId={antraegePatientId} />
        </div>

        {/* Protocol list — kept mounted, just hidden when another tab is active */}
        <div style={{ display: topTab === 'protokolle' ? 'block' : 'none' }}>

        {/* Top bar: search + new button */}
        <div className="protocol-list-header">
          <input
            type="text"
            className="protocol-search-input"
            style={{ flex: '2 1 320px' }}
            placeholder="Suche nach Patient, Sitzungstyp, Titel oder Datum..."
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
          />
          <div className="pe-menu-wrap" ref={filterMenuRef}>
            <button
              className={`btn ${activeFilterCount > 0 ? 'primary' : ''}`}
              onClick={() => setShowFilterMenu(o => !o)}
              title="Nach Patient:in und EPM filtern"
            >
              <SlidersHorizontal size={15} /> Filter
              {activeFilterCount > 0 && <span className="pending-protocols-count">{activeFilterCount}</span>}
            </button>
            {showFilterMenu && (
              <div className="pe-menu filter-menu">
                <label className="filter-menu-label">Patient:in</label>
                <select
                  className="ws-select"
                  value={patientFilter}
                  onChange={e => setPatientFilter(e.target.value)}
                >
                  <option value="">Alle Patient:innen</option>
                  {patients.map(p => (
                    <option key={p.id} value={p.pseudonym}>{p.pseudonym}</option>
                  ))}
                </select>
                <label className="filter-menu-label">EPM</label>
                <select
                  className="ws-select"
                  value={epmFilter}
                  onChange={e => setEpmFilter(e.target.value)}
                >
                  <option value="">Alle EPM</option>
                  {epmOptions.map(epm => (
                    <option key={epm} value={epm}>{epm}</option>
                  ))}
                </select>
                {activeFilterCount > 0 && (
                  <button
                    className="filter-menu-reset"
                    onClick={() => { setPatientFilter(''); setEpmFilter('') }}
                  >
                    Filter zurücksetzen
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="layout-toggle" role="group" aria-label="Ansicht">
            <button
              className={`layout-toggle-btn ${layout === 'grid' ? 'active' : ''}`}
              onClick={() => changeLayout('grid')}
              title="Kachelansicht"
            >
              <LayoutGrid size={15} />
            </button>
            <button
              className={`layout-toggle-btn ${layout === 'list' ? 'active' : ''}`}
              onClick={() => changeLayout('list')}
              title="Listenansicht"
            >
              <List size={15} />
            </button>
          </div>
          <div className="pe-menu-wrap" ref={importMenuRef}>
            <button
              className="btn"
              onClick={() => setShowImportMenu(o => !o)}
              title="Import-Optionen"
            >
              <MoreHorizontal size={15} /> Import
            </button>
            {showImportMenu && (
              <div className="pe-menu">
                <button onClick={() => { setShowImportMenu(false); setShowWordImport(true) }}>
                  <FileText size={14} /> Aus Word importieren
                </button>
                <button onClick={() => { setShowImportMenu(false); setShowBulkWordImport(true) }}>
                  <FolderOpen size={14} /> Ordner importieren
                </button>
              </div>
            )}
          </div>
          <button
            className="btn"
            onClick={() => setShowPendingProtocols(true)}
            title="Sitzungen, für die noch kein Protokoll geschrieben wurde"
          >
            <AlertCircle size={15} /> Ausstehende Protokolle
            {pendingSessions.length > 0 && (
              <span className="pending-protocols-count">{pendingSessions.length}</span>
            )}
          </button>
          <button
            className="btn-new-protocol"
            onClick={() => setShowSessionSelector(true)}
          >
            <Plus size={15} /> Neues Protokoll
          </button>
        </div>

        {/* Word import modal */}
        {showWordImport && (
          <WordImportModal
            patients={patients}
            sessions={sessions}
            sessionTypes={sessionTypes}
            existingProtocolSessionIds={existingProtocolSessionIds}
            onClose={() => setShowWordImport(false)}
            onImported={loadAllProtocols}
          />
        )}

        {/* Bulk (folder) word import modal */}
        {showBulkWordImport && (
          <BulkWordImportModal
            patients={patients}
            sessions={sessions}
            sessionTypes={sessionTypes}
            existingProtocolSessionIds={existingProtocolSessionIds}
            onClose={() => setShowBulkWordImport(false)}
            onImported={loadAllProtocols}
          />
        )}

        {/* Session selector modal */}
        {showSessionSelector && (
          <div className="modal-backdrop" onClick={() => { setShowSessionSelector(false); setSessionFilterText(''); }}>
            <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '650px', padding: '0', overflow: 'hidden' }}>
              <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ flex: 1, paddingRight: '16px' }}>
                  <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Neues Protokoll</h2>
                  <p style={{ margin: '4px 0 12px', fontSize: '13px', color: 'var(--muted)' }}>Wähle eine Patient:in — die Sitzung wird automatisch angelegt (Datum heute, später änderbar). Oder ordne unten einer bestehenden Sitzung zu.</p>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '14px' }}>
                    <select
                      className="ws-select"
                      style={{ minWidth: '180px' }}
                      value={newPatientId}
                      onChange={(e) => setNewPatientId(e.target.value ? Number(e.target.value) : '')}
                    >
                      <option value="">Patient:in wählen…</option>
                      {patients.map(p => (
                        <option key={p.id} value={p.id}>{p.pseudonym}</option>
                      ))}
                    </select>
                    <input
                      type="date"
                      className="ws-select"
                      style={{ maxWidth: '170px' }}
                      value={newDate}
                      onChange={(e) => setNewDate(e.target.value)}
                      title="Datum der Sitzung (optional, Standard heute)"
                    />
                    <button
                      className="btn primary"
                      disabled={!newPatientId || creating}
                      onClick={handleCreateForPatient}
                    >
                      {creating ? 'Erstelle…' : 'Protokoll erstellen'}
                    </button>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '6px' }}>oder bestehende Sitzung wählen:</div>
                  <input
                    type="text"
                    className="protocol-search-input"
                    style={{ width: '100%', padding: '10px 14px', fontSize: '14px' }}
                    placeholder="Suchen nach Datum, Typ, Patient oder EPM..."
                    value={sessionFilterText}
                    onChange={(e) => setSessionFilterText(e.target.value)}
                  />
                </div>
                <button
                  onClick={() => { setShowSessionSelector(false); setSessionFilterText(''); }}
                  className="btn icon"
                ><X size={16} /></button>
              </div>
              <div className="ws-modal-body" style={{ maxHeight: '60vh', padding: 0 }}>
                <table className="session-select-table">
                  <thead>
                    <tr>
                      <th>Datum</th>
                      <th>Typ</th>
                      <th>Patient(en)</th>
                      <th>EPM</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.filter(session => {
                      if (!sessionFilterText.trim()) return true;
                      const search = sessionFilterText.toLowerCase();
                      const type = sessionTypes.find(t => t.id === session.session_type_id);
                      const typeName = type?.name || 'Sitzung';
                      const sessionPatients = (session.patient_ids || []).map((pid: number) => {
                        const p = patients.find(pat => pat.id === pid);
                        return p ? p.pseudonym : '';
                      }).filter(Boolean).join(', ');

                      return (
                        (session.date || '').toLowerCase().includes(search) ||
                        typeName.toLowerCase().includes(search) ||
                        sessionPatients.toLowerCase().includes(search) ||
                        (session.epm || '').toLowerCase().includes(search)
                      );
                    }).map(session => {
                      const type = sessionTypes.find(t => t.id === session.session_type_id)
                      const sessionPatients = (session.patient_ids || []).map((pid: number) => {
                        const p = patients.find(pat => pat.id === pid)
                        return p ? p.pseudonym : ''
                      }).filter(Boolean)
                      return (
                        <tr
                          key={session.id}
                          className="session-select-item"
                          onClick={() => openSession(session.id)}
                        >
                          <td style={{ width: '120px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <Calendar size={15} style={{ color: 'var(--muted-2)' }} />
                              {session.date}
                            </div>
                          </td>
                          <td>
                            <span className="session-type-badge">{type?.name || 'Sitzung'}</span>
                          </td>
                          <td>
                            {sessionPatients.length > 0 ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <User size={14} style={{ color: 'var(--muted-2)' }} />
                                {sessionPatients.join(', ')}
                              </div>
                            ) : (
                              <span style={{ color: 'var(--border-strong)' }}>Kein Patient</span>
                            )}
                          </td>
                          <td>
                            {session.epm ? (
                              <span className="session-epm-badge">{session.epm}</span>
                            ) : (
                              <span style={{ color: 'var(--border-strong)' }}>-</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* Pending protocols modal */}
        {showPendingProtocols && (
          <div className="modal-backdrop" onClick={() => { setShowPendingProtocols(false); setPendingFilterText(''); }}>
            <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '650px', padding: '0', overflow: 'hidden' }}>
              <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ flex: 1, paddingRight: '16px' }}>
                  <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Ausstehende Protokolle</h2>
                  <p style={{ margin: '4px 0 12px', fontSize: '13px', color: 'var(--muted)' }}>
                    Sitzungen, die bereits stattgefunden haben, aber noch kein Protokoll besitzen.
                  </p>
                  <input
                    type="text"
                    className="protocol-search-input"
                    style={{ width: '100%', padding: '10px 14px', fontSize: '14px' }}
                    placeholder="Suchen nach Datum, Typ, Patient oder EPM..."
                    value={pendingFilterText}
                    onChange={(e) => setPendingFilterText(e.target.value)}
                    autoFocus
                  />
                </div>
                <button
                  onClick={() => { setShowPendingProtocols(false); setPendingFilterText(''); }}
                  className="btn icon"
                ><X size={16} /></button>
              </div>
              <div className="ws-modal-body" style={{ maxHeight: '60vh', padding: 0 }}>
                {filteredPendingSessions.length === 0 ? (
                  <div className="empty-state" style={{ padding: '32px' }}>
                    <p>{pendingSessions.length === 0 ? 'Keine ausstehenden Protokolle. Alles erledigt.' : 'Keine Treffer.'}</p>
                  </div>
                ) : (
                  <table className="session-select-table">
                    <thead>
                      <tr>
                        <th>Datum</th>
                        <th>Typ</th>
                        <th>Patient(en)</th>
                        <th>EPM</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredPendingSessions.map(session => {
                        const type = sessionTypes.find(t => t.id === session.session_type_id)
                        const sessionPatients = (session.patient_ids || []).map((pid: number) => {
                          const p = patients.find(pat => pat.id === pid)
                          return p ? p.pseudonym : ''
                        }).filter(Boolean)
                        return (
                          <tr
                            key={session.id}
                            className="session-select-item"
                            onClick={() => { setShowPendingProtocols(false); setPendingFilterText(''); openSession(session.id) }}
                          >
                            <td style={{ width: '120px' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <Calendar size={15} style={{ color: 'var(--muted-2)' }} />
                                {session.date}
                              </div>
                            </td>
                            <td>
                              <span className="session-type-badge">{type?.name || 'Sitzung'}</span>
                            </td>
                            <td>
                              {sessionPatients.length > 0 ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                  <User size={14} style={{ color: 'var(--muted-2)' }} />
                                  {sessionPatients.join(', ')}
                                </div>
                              ) : (
                                <span style={{ color: 'var(--border-strong)' }}>Kein Patient</span>
                              )}
                            </td>
                            <td>
                              {session.epm ? (
                                <span className="session-epm-badge">{session.epm}</span>
                              ) : (
                                <span style={{ color: 'var(--border-strong)' }}>-</span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Protocol list */}
        {listLoading ? (
          <p>Lade Protokolle...</p>
        ) : filteredProtocols.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon"><ClipboardList size={44} /></div>
            <p>{(filterText || epmFilter || patientFilter) ? 'Keine Protokolle gefunden.' : 'Noch keine Protokolle vorhanden.'}</p>
            {!(filterText || epmFilter || patientFilter) && (
              <button className="btn-new-protocol" onClick={() => setShowSessionSelector(true)}>
                <Plus size={15} /> Erstes Protokoll erstellen
              </button>
            )}
          </div>
        ) : (
          <div className={layout === 'grid' ? 'protocol-grid' : 'protocol-list'}>
            {filteredProtocols.map(p => (
              <div
                key={p.id}
                className="protocol-card"
                onClick={() => openSession(p.session_id)}
                title={stripHtml(p.protocol_text || '').substring(0, 300)}
              >
                <div className="protocol-card-top">
                  <span className="protocol-card-patients">
                    {p.patient_names?.length > 0 ? p.patient_names.join(', ') : 'Kein Patient'}
                  </span>
                  <span className="protocol-card-date">{p.session_date}</span>
                </div>
                <div className="protocol-card-title">
                  {p.protocol_title || 'Ohne Titel'}
                </div>
                <div className="protocol-card-tags">
                  <span className="protocol-card-type">{p.session_type}</span>
                  {p.epm && <span className="protocol-card-type protocol-card-type-epm">{p.epm}</span>}
                  {p.raptor_indexed && (
                    <span className="protocol-card-type protocol-card-type-ki" title="In KI-Suche indexiert (RAPTOR)">
                      <Zap size={11} style={{ verticalAlign: -1 }} /> KI
                    </span>
                  )}
                </div>
                <div className="protocol-card-footer">
                  <span>v{p.version} · {p.updated_at ? new Date(p.updated_at).toLocaleDateString('de-DE') : ''}</span>
                  <div className="protocol-card-actions">
                    <Link
                      className="list-link"
                      to={`/session/${p.session_id}`}
                      onClick={e => e.stopPropagation()}
                      title="Sitzung öffnen: Übersicht, Vorbereitung, Durchführung, Protokoll"
                    >
                      Workspace <ArrowRight size={12} style={{ verticalAlign: -1 }} />
                    </Link>
                    <button
                      className="protocol-card-delete"
                      onClick={e => handleDeleteProtocol(e, p)}
                      title="Protokoll löschen"
                      aria-label="Protokoll löschen"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        </div>
      </div>
    )
  }

  // ============ EDITOR VIEW ============
  return (
    <div className="page">
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px', flexWrap: 'wrap' }}>
        <button onClick={handleBackToList} className="btn-back">
          <ArrowLeft size={14} style={{ verticalAlign: -2 }} /> Zurück
        </button>
        <h1 style={{ margin: 0 }}>Protokoll bearbeiten</h1>
        {selectedSessionId && (
          <Link className="btn" style={{ marginLeft: 'auto' }} to={`/session/${selectedSessionId}`}>
            <LayoutList size={14} /> Zum Sitzungs-Workspace
          </Link>
        )}
      </div>

      {selectedSessionId && (
        <ProtocolEditorPanel
          sessionId={selectedSessionId}
          onDirtyChange={setHasChanges}
          onSessionReassigned={(newId) => {
            setHasChanges(false)
            setSelectedSessionId(newId)
            loadAllProtocols()
          }}
        />
      )}
    </div>
  )
}
