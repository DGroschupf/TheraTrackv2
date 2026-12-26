import { useEffect, useMemo, useState } from 'react'
import { useParams, useNavigate, useSearchParams, Link } from 'react-router-dom'
import {
  sessionService, patientService, supervisorService,
} from '../services/api'
import { useChatAssistant } from '../contexts/ChatAssistantContext'
import PreparationBoard from '../components/PreparationBoard'
import LiveSession from '../components/LiveSession'
import ProtocolEditorPanel from '../components/ProtocolEditorPanel'
import { getWorkspaceTabPrefs, setWorkspaceTabPrefs } from '../utils/workspacePrefs'
import {
  ClipboardList, LayoutList, PlayCircle, FileText, ArrowLeft, Sparkles, ArrowRight,
  SlidersHorizontal,
} from 'lucide-react'
import './SessionWorkspace.css'

type Tab = 'overview' | 'prep' | 'live' | 'protocol'

interface SessionData {
  id: number; session_type_id: number; session_status_id: number
  date: string; duration_hours: number; patient_ids: number[]
  supervisor_id: number | null; session_notes: string | null; billing_code: string | null
}

export default function SessionWorkspace() {
  const { id } = useParams()
  const sessionId = Number(id)
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { setChatContext, setIsOpen } = useChatAssistant()

  // Which optional tabs (Vorbereitung, Sitzung) this user keeps — a personal
  // setting, editable right here as well as in Einstellungen.
  const [tabPrefs, setTabPrefs] = useState(getWorkspaceTabPrefs)
  const [showTabPrefs, setShowTabPrefs] = useState(false)
  const toggleTabPref = (key: 'prep' | 'live') => {
    const next = { ...tabPrefs, [key]: !tabPrefs[key] }
    setTabPrefs(next)
    setWorkspaceTabPrefs(next)
  }
  const tabEnabled = (t: Tab) =>
    t === 'prep' ? tabPrefs.prep : t === 'live' ? tabPrefs.live : true

  const initialTab = (['overview', 'prep', 'live', 'protocol'] as const)
    .find(t => t === searchParams.get('tab')) as Tab | undefined
  // Never land on a tab the user has switched off (e.g. a stale deep link).
  const [tab, setTab] = useState<Tab>(
    initialTab && tabEnabled(initialTab) ? initialTab : 'overview'
  )
  const [session, setSession] = useState<SessionData | null>(null)
  const [types, setTypes] = useState<{ id: number; name: string; code: string }[]>([])
  const [statuses, setStatuses] = useState<{ id: number; name: string; code: string }[]>([])
  const [patients, setPatients] = useState<{ id: number; pseudonym: string }[]>([])
  const [supervisors, setSupervisors] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [highlightCount, setHighlightCount] = useState(0)

  const reloadSession = async () => {
    const { data } = await sessionService.getSession(sessionId)
    setSession(data)
    return data
  }

  useEffect(() => {
    let alive = true
    ;(async () => {
      setLoading(true)
      const [s, t, st, p, sup] = await Promise.all([
        sessionService.getSession(sessionId),
        sessionService.getSessionTypes(),
        sessionService.getSessionStatuses(),
        patientService.getPatients(),
        supervisorService.list(),
      ])
      if (!alive) return
      setSession(s.data); setTypes(t.data); setStatuses(st.data)
      setPatients(p.data); setSupervisors(sup.data)
      setLoading(false)
    })()
    return () => { alive = false }
  }, [sessionId])

  const type = useMemo(() => types.find(t => t.id === session?.session_type_id), [types, session])
  const isSupervision = !!type && type.code.includes('SUPERVISION')
  const status = useMemo(() => statuses.find(s => s.id === session?.session_status_id), [statuses, session])
  const sessionPatients = useMemo(
    () => (session?.patient_ids || []).map(pid => patients.find(p => p.id === pid)).filter(Boolean) as { id: number; pseudonym: string }[],
    [session, patients]
  )

  // Announce session/patient to the global AI chat so it can extract info.
  // On the Protokoll tab the editor panel owns the context (it also registers
  // the editor bridge), so we stay out of its way.
  useEffect(() => {
    if (!session || tab === 'protocol') return
    const firstPatient = sessionPatients[0]
    setChatContext({
      sessionId,
      patientId: firstPatient?.id,
      patientName: firstPatient?.pseudonym,
    })
  }, [session, sessionPatients, sessionId, tab, setChatContext])

  const setSupervisor = async (supId: number | null) => {
    await sessionService.updateSession(sessionId, { supervisor_id: supId })
    await reloadSession()
  }

  const selectedSupervisor = supervisors.find(s => s.id === session?.supervisor_id)
  const supervisionCost = selectedSupervisor && session
    ? (selectedSupervisor.cost_per_hour || 0) * (session.duration_hours || 0)
    : null

  if (loading || !session) return <div className="ws-wrap"><div className="ws-loading">Lade Sitzung…</div></div>

  const tabs: { key: Tab; label: string; icon: any; badge?: number }[] = ([
    { key: 'overview', label: 'Übersicht', icon: LayoutList },
    { key: 'prep', label: 'Vorbereitung', icon: ClipboardList, badge: highlightCount || undefined },
    { key: 'live', label: 'Sitzung', icon: PlayCircle },
    { key: 'protocol', label: 'Protokoll', icon: FileText },
  ] as { key: Tab; label: string; icon: any; badge?: number }[]).filter(t => tabEnabled(t.key))

  return (
    <div className="ws-wrap">
      <Link className="ws-back" to={isSupervision ? '/supervision' : '/sessions'}><ArrowLeft size={14} /> Zurück</Link>
      <div className="ws-head">
        <h1>{type?.name || 'Sitzung'}</h1>
        <span className={`ws-badge ${isSupervision ? 'sup' : ''}`}>{isSupervision ? 'Supervision' : 'Therapie'}</span>
      </div>
      <p className="ws-sub">
        {session.date}{status ? ` · ${status.name}` : ''}{session.duration_hours ? ` · ${session.duration_hours} h` : ''}
        {sessionPatients.length > 0 ? ` · ${sessionPatients.map(p => p.pseudonym).join(', ')}` : ''}
      </p>

      <div className="ws-tabs">
        {tabs.map(t => (
          <button key={t.key} className={`ws-tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
            <t.icon size={15} /> {t.label}
            {t.badge ? <span className="count">{t.badge}</span> : null}
          </button>
        ))}
        <button
          className="ws-tab ws-tab-config"
          onClick={() => setShowTabPrefs(v => !v)}
          title="Schritte ein- oder ausblenden"
          aria-expanded={showTabPrefs}
        >
          <SlidersHorizontal size={14} />
        </button>
      </div>

      {showTabPrefs && (
        <div className="ws-tabprefs">
          <span className="ws-tabprefs-title">Schritte anzeigen</span>
          <label>
            <input type="checkbox" checked={tabPrefs.prep} onChange={() => toggleTabPref('prep')} />
            Vorbereitung
          </label>
          <label>
            <input type="checkbox" checked={tabPrefs.live} onChange={() => toggleTabPref('live')} />
            Sitzung
          </label>
          <span className="ws-tabprefs-hint">Übersicht und Protokoll sind immer dabei.</span>
        </div>
      )}

      {tab === 'overview' && (
        <div className="ws-meta-grid">
          <div className="ws-card">
            <h3>Patient:innen</h3>
            {sessionPatients.length === 0
              ? <p className="prep-empty" style={{ padding: 0 }}>Keine zugeordnet</p>
              : <div className="big">{sessionPatients.map(p => p.pseudonym).join(', ')}</div>}
            <Link className="list-link" style={{ fontSize: 13 }} to="/sessions">In Verwaltung bearbeiten <ArrowRight size={12} style={{ verticalAlign: -1 }} /></Link>
          </div>
          {isSupervision && (
            <div className="ws-card">
              <h3>Supervisor:in</h3>
              <select className="ws-select" value={session.supervisor_id ?? ''}
                onChange={e => setSupervisor(e.target.value ? Number(e.target.value) : null)}>
                <option value="">— keine:r —</option>
                {supervisors.map(s => (
                  <option key={s.id} value={s.id}>{s.name} ({(s.cost_per_hour || 0).toFixed(0)} €/h)</option>
                ))}
              </select>
              {supervisionCost != null && (
                <p style={{ marginTop: 8, marginBottom: 0 }}>Kosten dieser Sitzung: <span className="ws-cost">{supervisionCost.toFixed(2)} €</span></p>
              )}
              <Link className="list-link" style={{ fontSize: 13 }} to="/supervision/supervisors">Supervisor:innen verwalten <ArrowRight size={12} style={{ verticalAlign: -1 }} /></Link>
            </div>
          )}
          <div className="ws-card">
            <h3>KI-Assistent</h3>
            <p className="ws-sub" style={{ margin: '0 0 8px' }}>Chat kennt diese Sitzung & Patient:in — Infos extrahieren, Fragen stellen.</p>
            <button className="btn" onClick={() => setIsOpen(true)}><Sparkles size={14} /> Chat öffnen</button>
          </div>
          <div className="ws-card">
            <h3>Nächster Schritt</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {tabEnabled('prep') && (
                <button className="btn primary" onClick={() => setTab('prep')}><ClipboardList size={14} /> Vorbereiten</button>
              )}
              {tabEnabled('live') && (
                <button className="btn" onClick={() => setTab('live')}><PlayCircle size={14} /> Sitzung durchführen</button>
              )}
              <button className="btn" onClick={() => setTab('protocol')}><FileText size={14} /> Protokoll schreiben</button>
            </div>
          </div>
        </div>
      )}

      {tab === 'prep' && <PreparationBoard sessionId={sessionId} onHighlightsChange={setHighlightCount} />}

      {tab === 'live' && <LiveSession sessionId={sessionId} onFinished={() => setTab('protocol')} />}

      {tab === 'protocol' && (
        <ProtocolEditorPanel
          sessionId={sessionId}
          showSessionDetails={false}
          headerExtra={
            <Link className="list-link" style={{ fontSize: 13 }} to="/dokumentation">
              Alle Protokolle <ArrowRight size={12} style={{ verticalAlign: -1 }} />
            </Link>
          }
        />
      )}
    </div>
  )
}
