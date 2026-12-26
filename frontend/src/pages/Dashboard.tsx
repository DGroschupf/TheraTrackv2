import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  educationService, sessionService, patientService,
  protocolService, supervisionService, berichteService,
} from '../services/api'
import {
  CheckCircle2, FileText, ClipboardList, FileSignature, AlertTriangle,
  CalendarClock, ChevronRight, ChevronDown, Sparkles, Check, X, ArrowRight,
} from 'lucide-react'
import './Page.css'
import './Dashboard.css'

const COMPLETED_STATUS_CODE = 'COMPLETED'
// Show an "Antrag nötig" reminder once a patient has fewer than this many
// approved sessions left in their contingent.
const ANTRAG_THRESHOLD = 5

type SessionTypeSummary = { id: number; code: string; name: string }
type SessionStatusSummary = { id: number; code: string; name: string }
type SupervisionListItem = {
  id: number
  date: string | null
  type: string | null
  supervisor: string | null
  patient_pseudonyms: string[]
  patient_count: number
  highlight_count: number
}
type SupervisionWarning = {
  totalMissingHours: number
  patients: {
    id: number
    name: string
    missingHours: number
    therapyHours: number
    supervisionHours: number
  }[]
}
// Local (not UTC) YYYY-MM-DD — avoids the off-by-one from toISOString near midnight.
function localToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function daysUntil(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number)
  const target = new Date(y, m - 1, d)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((target.getTime() - today.getTime()) / 86400000)
}

function formatRelativeDate(dateStr: string): string {
  const diff = daysUntil(dateStr)
  if (diff === 0) return 'Heute'
  if (diff === 1) return 'Morgen'
  if (diff === -1) return 'Gestern'
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(y, m - 1, d)
  if (diff > 1 && diff <= 6) return dt.toLocaleDateString('de-DE', { weekday: 'long' })
  return dt.toLocaleDateString('de-DE', { day: '2-digit', month: 'short', year: 'numeric' })
}

// Fold/unfold handle for a task block. Lives outside the page component so it
// keeps its identity (and the keyboard focus) across re-renders.
function SectionToggle({ icon: Icon, title, count, open, onToggle }: {
  id: string
  icon: any
  title: string
  count?: number
  open: boolean
  onToggle: () => void
}) {
  return (
    <button type="button" className="dash-block-toggle" onClick={onToggle} aria-expanded={open}>
      {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      <h2><Icon size={18} /> {title}{typeof count === 'number' ? ` (${count})` : ''}</h2>
    </button>
  )
}

// Only the four calls the first paint waits on.
const DASHBOARD_LOAD_STEPS = 4
let cachedDashboardData: any = null

export default function Dashboard() {
  const navigate = useNavigate()
  const [progress, setProgress] = useState<any>(cachedDashboardData?.progress || null)
  const [sessions, setSessions] = useState<any[]>(cachedDashboardData?.sessions || [])
  const [pendingConfirmations, setPendingConfirmations] = useState<any[]>(cachedDashboardData?.pendingConfirmations || [])
  const [sessionTypes, setSessionTypes] = useState<SessionTypeSummary[]>(cachedDashboardData?.sessionTypes || [])
  const [sessionStatuses, setSessionStatuses] = useState<SessionStatusSummary[]>(cachedDashboardData?.sessionStatuses || [])
  const [loading, setLoading] = useState(!cachedDashboardData)
  const [loadedSteps, setLoadedSteps] = useState(0)
  const [supervisionWarnings, setSupervisionWarnings] = useState<SupervisionWarning[]>([])
  const [patients, setPatients] = useState<any[]>(cachedDashboardData?.patients || [])
  const [protocolSessionIds, setProtocolSessionIds] = useState<Set<number>>(cachedDashboardData?.protocolSessionIds || new Set())
  const [supervisionSessions, setSupervisionSessions] = useState<SupervisionListItem[]>(cachedDashboardData?.supervisionSessions || [])
  const [berichtReminders, setBerichtReminders] = useState<any[]>(cachedDashboardData?.berichtReminders || [])
  const [showCancelModal, setShowCancelModal] = useState(false)
  // Which task blocks are unfolded. The action tiles above are the summary;
  // a block only takes up space once the user asks for it.
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({})
  const [cancelSessionId, setCancelSessionId] = useState<number | null>(null)
  // Progress arrives in the second wave; until it has, we must not mistake
  // "not fetched yet" for "no education settings configured".
  const [progressLoaded, setProgressLoaded] = useState(!!cachedDashboardData)

  useEffect(() => {
    loadData()
  }, [])

  const loadData = async () => {
    try {
      if (!cachedDashboardData) {
        setLoading(true)
      }
      setLoadedSteps(0)

      // Marks a fetch as done for the progress bar below — independent of
      // whether it resolves or falls back via .catch().
      const track = <T,>(p: Promise<T>): Promise<T> =>
        p.finally(() => setLoadedSteps(n => n + 1))

      // Transition past PLANNED sessions runs alongside everything else — only
      // the session list actually needs to wait on it (it's the only fetch
      // whose result the transition changes). Previously this was a blocking
      // `await` before the Promise.all, adding a full extra roundtrip in
      // front of all 8 calls below.
      const transitionDone = sessionService.transitionPastPlannedSessions().catch(err => {
        console.error('Error transitioning past planned sessions:', err)
      })

      // First wave: everything the appointment list and the task counts need.
      // The page paints as soon as these land instead of waiting on all eight
      // calls, so the loading bar is gone in roughly half the time.
      const [sessionsRes, sessionTypesRes, sessionStatusesRes, patientsRes] = await Promise.all([
        track(transitionDone.then(() => sessionService.getSessions())),
        track(sessionService.getSessionTypes()),
        track(sessionService.getSessionStatuses()),
        track(patientService.getPatients()),
      ])
      setSessions(sessionsRes.data || [])
      setSessionTypes(sessionTypesRes.data || [])
      setSessionStatuses(sessionStatusesRes.data || [])
      setPatients(patientsRes.data || [])

      // Filter for TO_BE_CONFIRMED sessions in the past
      const toBeConfirmedStatus = (sessionStatusesRes.data || []).find((s: SessionStatusSummary) => s.code === 'TO_BE_CONFIRMED')
      let pending: any[] = []
      if (toBeConfirmedStatus) {
        const today = localToday()
        pending = (sessionsRes.data || []).filter((s: any) =>
          s.session_status_id === toBeConfirmedStatus.id && s.date < today
        )
        setPendingConfirmations(pending)
      }
      setLoading(false)

      // Second wave: fills in the remaining task blocks and the progress pill
      // while the user is already reading the page.
      const [progressRes, protocolsRes, supervisionRes, remindersRes] = await Promise.all([
        educationService.getProgress().catch(() => ({ data: null })),
        protocolService.getAllProtocols().catch(() => ({ data: [] })),
        supervisionService.listSessions().catch(() => ({ data: [] })),
        berichteService.getReminders().catch(() => ({ data: { reminders: [] } })),
      ])
      setProgress(progressRes.data)
      setProgressLoaded(true)
      setProtocolSessionIds(new Set((protocolsRes.data || []).map((p: any) => p.session_id)))
      setSupervisionSessions((supervisionRes.data || []) as SupervisionListItem[])
      setBerichtReminders((remindersRes.data?.reminders || []) as any[])

      cachedDashboardData = {
        progress: progressRes.data,
        sessions: sessionsRes.data || [],
        sessionTypes: sessionTypesRes.data || [],
        sessionStatuses: sessionStatusesRes.data || [],
        patients: patientsRes.data || [],
        protocolSessionIds: new Set((protocolsRes.data || []).map((p: any) => p.session_id)),
        supervisionSessions: supervisionRes.data || [],
        berichtReminders: remindersRes.data?.reminders || [],
        pendingConfirmations: pending
      }

      if (progressRes.data) {
        checkSupervisionWarnings(
          progressRes.data,
          sessionsRes.data || [],
          sessionTypesRes.data || [],
          sessionStatusesRes.data || [],
          patientsRes.data || []
        )
      } else {
        setSupervisionWarnings([])
      }
    } catch (error: any) {
      console.error('Failed to load data:', error)
      // If education progress doesn't exist yet, that's okay - show empty state
      if (error.response?.status === 404 || error.response?.data?.error) {
        setProgress(null)
        setSessions([])
      }
    } finally {
      setLoading(false)
    }
  }

  const checkSupervisionWarnings = (
    data: any,
    sessionsData: any[],
    sessionTypesData: SessionTypeSummary[],
    sessionStatusesData: SessionStatusSummary[],
    patientsData: any[]
  ) => {
    if (!data?.settings) {
      setSupervisionWarnings([])
      return
    }

    const settings = data.settings
    const defaultInterval = settings.interval_supervision_per_private_therapy || 0
    const sessionTypeMap = new Map<string, number>()
    sessionTypesData.forEach((type) => {
      if (type?.code) {
        sessionTypeMap.set(type.code, type.id)
      }
    })

    // Only individual therapy creates a per-patient supervision requirement —
    // group therapy hours are not counted against the interval.
    const therapyTypeIds = new Set(
      ['EINZEL_THERAPIE']
        .map((code) => sessionTypeMap.get(code))
        .filter((id): id is number => Boolean(id))
    )
    const supervisionTypeIds = new Set(
      ['EINZEL_SUPERVISION', 'GRUPPEN_SUPERVISION']
        .map((code) => sessionTypeMap.get(code))
        .filter((id): id is number => Boolean(id))
    )

    if (therapyTypeIds.size === 0 || supervisionTypeIds.size === 0) {
      setSupervisionWarnings([])
      return
    }

    const completedStatusId = sessionStatusesData.find((status) => status.code === COMPLETED_STATUS_CODE)?.id
    const patientLookup = new Map<number, { name: string }>()
    patientsData.forEach((patient) => {
      if (patient?.id) {
        patientLookup.set(patient.id, {
          name: patient.pseudonym || `Patient ${patient.id}`
        })
      }
    })

    const patientTherapyHours = new Map<number, number>()
    const patientSupervisionHours = new Map<number, number>()

    sessionsData.forEach((session) => {
      if (!session?.patient_ids?.length || typeof session.duration_hours !== 'number') {
        return
      }

      if (completedStatusId && session.session_status_id !== completedStatusId) {
        return
      }

      if (therapyTypeIds.has(session.session_type_id)) {
        session.patient_ids.forEach((patientId: number) => {
          patientTherapyHours.set(
            patientId,
            (patientTherapyHours.get(patientId) || 0) + session.duration_hours
          )
        })
      }

      if (supervisionTypeIds.has(session.session_type_id)) {
        session.patient_ids.forEach((patientId: number) => {
          patientSupervisionHours.set(
            patientId,
            (patientSupervisionHours.get(patientId) || 0) + session.duration_hours
          )
        })
      }
    })

    // Use global interval for all patients - calculation is per-patient based on their therapy hours
    // and supervision hours (only counting sessions where the patient is assigned)
    const patientWarnings = Array.from(patientTherapyHours.entries()).reduce(
      (acc, [patientId, therapyHours]) => {
        const supervisionHours = patientSupervisionHours.get(patientId) || 0

        if (!defaultInterval || defaultInterval <= 0 || therapyHours <= 0) {
          return acc
        }

        // Interval means "hours of therapy per hour of supervision":
        // expected_supervision = therapy_hours / interval
        const expectedSupervisionHours = therapyHours / defaultInterval
        const missingHours = expectedSupervisionHours - supervisionHours

        if (missingHours > 1.0) {
          acc.push({
            id: patientId,
            name: patientLookup.get(patientId)?.name || `Patient ${patientId}`,
            missingHours,
            therapyHours,
            supervisionHours
          })
        }

        return acc
      },
      [] as SupervisionWarning['patients']
    )

    if (patientWarnings.length === 0) {
      setSupervisionWarnings([])
      return
    }

    patientWarnings.sort((a, b) => b.missingHours - a.missingHours)
    const totalMissingHours = patientWarnings.reduce((sum, patient) => sum + patient.missingHours, 0)

    setSupervisionWarnings([{
      totalMissingHours,
      patients: patientWarnings
    }])
  }

  const handleQuickConfirm = async (sessionId: number) => {
    try {
      const completedStatus = sessionStatuses.find(s => s.code === 'COMPLETED')
      if (!completedStatus) {
        alert('Status "Abgeschlossen" nicht gefunden')
        return
      }
      await sessionService.updateSession(sessionId, { session_status_id: completedStatus.id })
      loadData()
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
      loadData()
    } catch (error) {
      console.error('Error cancelling session:', error)
      alert('Fehler beim Ändern des Status')
    } finally {
      setShowCancelModal(false)
      setCancelSessionId(null)
    }
  }

  const getPatientNames = (patientIds: number[]) => {
    if (!patientIds || patientIds.length === 0) return '-'
    return patientIds.map(id => {
      const p = patients.find(pat => pat.id === id)
      return p ? p.pseudonym : ''
    }).filter(Boolean).join(', ') || '-'
  }

  const getSessionTypeName = (typeId: number) => {
    const type = sessionTypes.find(t => t.id === typeId)
    return type?.name || '-'
  }

  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  if (loading) {
    const pct = Math.round((loadedSteps / DASHBOARD_LOAD_STEPS) * 100)
    return (
      <div className="loading dashboard-loading">
        <div className="dashboard-loading-bar-track">
          <div className="dashboard-loading-bar-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="dashboard-loading-label">Lade Daten… {pct}%</div>
      </div>
    )
  }

  if (progressLoaded && !progress) {
    return (
      <div className="dashboard">
        <h1>Heute</h1>
        <div className="content-card">
          <p>Willkommen bei TheraTrack!</p>
          <p>
            Lege zuerst deine Ausbildungsvorgaben fest — <Link className="dash-link" to="/ausbildung/settings">Ausbildung → Vorgaben</Link>.
          </p>
        </div>
      </div>
    )
  }

  // Safely extract progress data
  const prog = progress?.progress || {}
  const settings = progress?.settings || {}

  const categories = [
    {
      name: 'Einzel/Gruppen-Therapie',
      completed: prog.completed_hours_private_therapy || 0,
      required: settings.needed_hours_private_therapy || settings.pt1_hours_required || 0,
      key: 'private_therapy'
    },
    {
      name: 'PT1',
      completed: prog.completed_hours_pt1 || prog.pt1_hours_completed || 0,
      required: settings.needed_hours_pt1 || settings.pt1_hours_required || 0,
      key: 'pt1'
    },
    {
      name: 'PT2',
      completed: prog.completed_hours_pt2 || prog.pt2_hours_completed || 0,
      required: settings.needed_hours_pt2 || settings.pt2_hours_required || 0,
      key: 'pt2'
    },
    {
      name: 'Einzel-Supervision',
      completed: prog.completed_hours_single_supervision || 0,
      required: settings.needed_hours_single_supervision || 0,
      key: 'single_supervision'
    },
    {
      name: 'Gruppen-Supervision',
      completed: prog.completed_hours_group_supervision || 0,
      required: settings.needed_hours_group_supervision || 0,
      key: 'group_supervision'
    },
    {
      name: 'Selbsterfahrung',
      completed: prog.completed_hours_self_experience || prog.selbsterfahrung_hours_completed || 0,
      required: settings.needed_hours_self_experience || settings.selbsterfahrung_hours_required || 0,
      key: 'self_experience'
    },
    {
      name: 'Seminar-Theorie',
      completed: prog.completed_hours_seminars || prog.theory_hours_completed || 0,
      required: settings.needed_hours_seminars || settings.theory_hours_required || 0,
      key: 'seminars'
    },
  ]

  const totalCompleted = categories.reduce((sum, item) => sum + item.completed, 0)
  const totalRequired = categories.reduce((sum, item) => sum + item.required, 0)
  const totalProgress = totalRequired > 0 ? (totalCompleted / totalRequired) * 100 : 0

  // ---- "Was steht an" derived data ---------------------------------------
  const today = localToday()
  const typeCode = (id: number) => sessionTypes.find(t => t.id === id)?.code || ''
  const statusCode = (id: number) => sessionStatuses.find(s => s.id === id)?.code || ''
  const isTherapyType = (id: number) => {
    const c = typeCode(id)
    return c === 'EINZEL_THERAPIE' || c === 'GRUPPEN_THERAPIE'
  }

  // Upcoming appointments: today or later, not yet completed/cancelled.
  const upcomingSessions = sessions
    .filter(s => s.date >= today && ['PLANNED', 'TO_BE_CONFIRMED'].includes(statusCode(s.session_status_id)))
    .sort((a, b) => a.date.localeCompare(b.date))

  // Therapy sessions in the past/today without a written protocol yet.
  const protocolsNeeded = sessions
    .filter(s =>
      isTherapyType(s.session_type_id) &&
      s.date <= today &&
      ['COMPLETED', 'TO_BE_CONFIRMED'].includes(statusCode(s.session_status_id)) &&
      !protocolSessionIds.has(s.id)
    )
    .sort((a, b) => b.date.localeCompare(a.date))

  // Upcoming supervision that has no highlights prepared yet.
  const supervisionToPrep = supervisionSessions
    .filter(s => s.date && s.date >= today && s.highlight_count === 0)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''))

  // Patients whose approved contingent is (nearly) used up — a new Antrag is due.
  // Mirrors the patient card maths: allowed = manual override (if set) else granted
  // Antrag hours; remaining below the threshold (incl. over-quota / negative) flags it.
  const antragReminders = patients
    .map(p => {
      const allowed = p.therapy_hours_planned > 0 ? p.therapy_hours_planned : (p.total_granted_sessions || 0)
      return {
        patient_id: p.id,
        pseudonym: p.pseudonym,
        total_allowed: allowed,
        completed_sessions: p.completed_sessions || 0,
        remaining_sessions: allowed - (p.completed_sessions || 0),
      }
    })
    .filter(r => r.total_allowed > 0 && r.remaining_sessions < ANTRAG_THRESHOLD)
    .sort((a, b) => a.remaining_sessions - b.remaining_sessions)

  const actionTiles = [
    {
      key: 'confirm', count: pendingConfirmations.length, icon: CheckCircle2,
      label: 'Termine bestätigen', accent: '#d97706', bg: '#fffbeb',
      onClick: () => openSection('sec-confirm'),
    },
    {
      key: 'protocols', count: protocolsNeeded.length, icon: FileText,
      label: 'Protokolle offen', accent: '#2563eb', bg: '#eff6ff',
      onClick: () => openSection('sec-protocols'),
    },
    {
      key: 'prep', count: supervisionToPrep.length, icon: ClipboardList,
      label: 'Supervision vorbereiten', accent: '#7c3aed', bg: '#f5f3ff',
      onClick: () => openSection('sec-prep'),
    },
    {
      key: 'antrag', count: antragReminders.length, icon: FileSignature,
      label: 'Antrag nötig', accent: '#dc2626', bg: '#fef2f2',
      onClick: () => openSection('sec-antrag'),
    },
    {
      key: 'supervision-overdue',
      count: supervisionWarnings.reduce((n, w) => n + w.patients.length, 0),
      icon: AlertTriangle, label: 'Supervision überfällig', accent: '#b45309', bg: '#fffbeb',
      onClick: () => openSection('sec-supervision-overdue'),
    },
    {
      key: 'berichte', count: berichtReminders.length, icon: FileSignature,
      label: 'Berichte fällig', accent: '#7c3aed', bg: '#f5f3ff',
      onClick: () => openSection('sec-berichte'),
    },
  ].filter(t => t.count > 0)

  // The most urgent block (first tile) and the calendar open by themselves;
  // everything else waits for a click.
  const firstTileSection = actionTiles.length > 0 ? `sec-${actionTiles[0].key}` : null
  const isSectionOpen = (id: string) =>
    openSections[id] ?? (id === 'sec-upcoming' || id === firstTileSection)
  const toggleSection = (id: string) =>
    setOpenSections(prev => ({ ...prev, [id]: !isSectionOpen(id) }))
  const openSection = (id: string) => {
    setOpenSections(prev => ({ ...prev, [id]: true }))
    scrollToSection(id)
  }

  const BERICHT_KIND_LABELS: Record<string, string> = {
    UEBUNGSBERICHT: 'Gutachterübungsbericht',
    UMWANDLUNG: 'Umwandlungsantrag',
    FOLGE: 'Folgeantrag',
    ABSCHLUSS: 'Abschlussbericht',
    FALLBERICHT: 'Fallbericht',
  }

  const getFormattedDate = () => {
    return new Date().toLocaleDateString('de-DE', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    })
  }

  return (
    <div className="page dashboard">
      <div className="page-header">
        <div>
          <h1>Heute</h1>
          <p className="dash-date">{getFormattedDate()}</p>
        </div>
        <div className="header-actions">
          {/* The charts moved to Ausbildung → Fortschritt; the pill is the
              dashboard's whole progress story and links there. It appears once
              the second load wave has the numbers. */}
          {progressLoaded && (
          <Link className="dash-progress-pill" to="/ausbildung">
            {totalProgress.toFixed(1)}% der Ausbildung geschafft
            <ArrowRight size={13} style={{ verticalAlign: -2, marginLeft: 6 }} />
          </Link>
          )}
        </div>
      </div>

      {/* Cancel reason modal */}
      {showCancelModal && (
        <div className="ws-modal-backdrop" onClick={() => { setShowCancelModal(false); setCancelSessionId(null) }}>
          <div className="ws-modal" style={{ maxWidth: '420px' }} onClick={e => e.stopPropagation()}>
            <div className="ws-modal-head"><h2>Termin stornieren</h2></div>
            <div className="ws-modal-body">
              <p style={{ margin: 0 }}>Wie möchtest du den Termin markieren?</p>
            </div>
            <div className="ws-modal-foot">
              <button className="btn" onClick={() => { setShowCancelModal(false); setCancelSessionId(null) }}>
                Abbrechen
              </button>
              <button className="btn danger" onClick={() => handleCancelChoice('CANCELLED')}>Abgesagt</button>
              <button className="btn primary" onClick={() => handleCancelChoice('POSTPONED')}>Verschoben</button>
            </div>
          </div>
        </div>
      )}

      {/* ================= AKTIONSZENTRUM ================= */}
      {/*
        The tiles are the whole to-do summary. Each task block below stays
        folded until its tile is clicked, so the page is a short list of counts
        instead of six stacked tables.
      */}
      <h2 className="dash-section-title">Was steht an?</h2>
      {actionTiles.length > 0 ? (
        <div className="action-tiles">
          {actionTiles.map(tile => {
            const Icon = tile.icon
            return (
              <button key={tile.key} className="action-tile" onClick={tile.onClick}>
                <span className="action-tile-icon" style={{ color: tile.accent, background: tile.bg }}><Icon size={20} /></span>
                <span className="action-tile-body">
                  <span className="action-tile-count" style={{ color: tile.accent }}>{tile.count}</span>
                  <span className="action-tile-label">{tile.label}</span>
                </span>
                <ChevronRight className="action-tile-chevron" size={16} />
              </button>
            )
          })}
        </div>
      ) : (
        <div className="all-clear-card">
          <CheckCircle2 size={22} />
          <span>Alles erledigt — keine offenen Aufgaben. Weiter so! 🎉</span>
        </div>
      )}

      {/* ================= KOMMENDE TERMINE ================= */}
      <section className="content-card dash-block" id="sec-upcoming">
        <div className="dash-block-head">
          <SectionToggle id="sec-upcoming" icon={CalendarClock} title="Kommende Termine" count={upcomingSessions.length}  open={isSectionOpen('sec-upcoming')} onToggle={() => toggleSection('sec-upcoming')} />
          <Link className="dash-link" to="/sessions/planner">Terminplaner <ArrowRight size={13} style={{ verticalAlign: -2 }} /></Link>
        </div>
        {isSectionOpen('sec-upcoming') && (
          upcomingSessions.length === 0 ? (
            <p className="dash-empty">Keine anstehenden Termine. <Link className="dash-link" to="/sessions/planner">Termin planen</Link></p>
          ) : (
            <ul className="upcoming-list">
              {upcomingSessions.slice(0, 6).map(s => {
                const needsProtocol = isTherapyType(s.session_type_id) && !protocolSessionIds.has(s.id)
                return (
                  <li key={s.id} className="upcoming-row" onClick={() => navigate(`/session/${s.id}`)}>
                    <div className="upcoming-date">
                      <span className="upcoming-date-rel">{formatRelativeDate(s.date)}</span>
                      <span className="upcoming-date-abs">{s.date}</span>
                    </div>
                    <div className="upcoming-main">
                      <span className="upcoming-type">{getSessionTypeName(s.session_type_id)}</span>
                      <span className="upcoming-patients">{getPatientNames(s.patient_ids)}</span>
                    </div>
                    <div className="upcoming-meta">
                      <span className="upcoming-hours">{s.duration_hours}h</span>
                      {statusCode(s.session_status_id) === 'TO_BE_CONFIRMED' && (
                        <span className="dash-badge warn">Zu bestätigen</span>
                      )}
                      {needsProtocol && <span className="dash-badge blue">Protokoll offen</span>}
                    </div>
                    <ChevronRight size={16} className="upcoming-chevron" />
                  </li>
                )
              })}
              {upcomingSessions.length > 6 && (
                <li className="upcoming-more">
                  <Link className="dash-link" to="/sessions">+ {upcomingSessions.length - 6} weitere Termine</Link>
                </li>
              )}
            </ul>
          )
        )}
      </section>

      {/* ================= TERMINE ZU BESTÄTIGEN ================= */}
      {pendingConfirmations.length > 0 && (
        <section className="content-card dash-block tone-warn" id="sec-confirm">
          <div className="dash-block-head">
            <SectionToggle id="sec-confirm" icon={CheckCircle2} title="Termine zu bestätigen" count={pendingConfirmations.length}  open={isSectionOpen('sec-confirm')} onToggle={() => toggleSection('sec-confirm')} />
          </div>
          {isSectionOpen('sec-confirm') && (
            <table className="data-table" style={{ marginBottom: 0 }}>
              <thead>
                <tr>
                  <th>Datum</th>
                  <th>Typ</th>
                  <th>Dauer</th>
                  <th>Patienten</th>
                  <th>Aktionen</th>
                </tr>
              </thead>
              <tbody>
                {pendingConfirmations.map(session => (
                  <tr key={session.id}>
                    <td>{session.date}</td>
                    <td>{getSessionTypeName(session.session_type_id)}</td>
                    <td>{session.duration_hours}h</td>
                    <td>{getPatientNames(session.patient_ids)}</td>
                    <td>
                      <button
                        className="action-icon-btn success"
                        onClick={() => handleQuickConfirm(session.id)}
                        title="Bestätigen (Abgeschlossen)"
                      >
                        <Check size={15} />
                      </button>
                      <button
                        className="action-icon-btn danger"
                        onClick={() => handleQuickCancel(session.id)}
                        title="Stornieren (Abgesagt/Verschoben)"
                      >
                        <X size={15} />
                      </button>
                      <Link className="action-icon-btn" to={`/session/${session.id}`} title="Öffnen"><ArrowRight size={15} /></Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {/* ================= PROTOKOLLE OFFEN ================= */}
      {protocolsNeeded.length > 0 && (
        <section className="content-card dash-block" id="sec-protocols">
          <div className="dash-block-head">
            <SectionToggle id="sec-protocols" icon={FileText} title="Protokolle ausstehend" count={protocolsNeeded.length}  open={isSectionOpen('sec-protocols')} onToggle={() => toggleSection('sec-protocols')} />
            <Link className="dash-link" to="/dokumentation">Alle Protokolle <ArrowRight size={13} style={{ verticalAlign: -2 }} /></Link>
          </div>
          {isSectionOpen('sec-protocols') && (
            <ul className="todo-list">
              {protocolsNeeded.slice(0, 6).map(s => (
                <li key={s.id} className="todo-row" onClick={() => navigate(`/session/${s.id}?tab=protocol`)}>
                  <div className="todo-main">
                    <span className="todo-title">
                      {getSessionTypeName(s.session_type_id)} · {getPatientNames(s.patient_ids)}
                      {s.epm && <span className="dash-badge blue" style={{ marginLeft: '8px' }}>{s.epm}</span>}
                    </span>
                    <span className="todo-sub">{formatRelativeDate(s.date)} · {s.date}</span>
                  </div>
                  <span className="dash-btn blue">Protokoll schreiben <ChevronRight size={14} /></span>
                </li>
              ))}
              {protocolsNeeded.length > 6 && (
                <li className="upcoming-more">
                  <Link className="dash-link" to="/dokumentation">+ {protocolsNeeded.length - 6} weitere</Link>
                </li>
              )}
            </ul>
          )}
        </section>
      )}

      {/* ================= SUPERVISION VORBEREITEN ================= */}
      {supervisionToPrep.length > 0 && (
        <section className="content-card dash-block" id="sec-prep">
          <div className="dash-block-head">
            <SectionToggle id="sec-prep" icon={ClipboardList} title="Supervision vorbereiten" count={supervisionToPrep.length}  open={isSectionOpen('sec-prep')} onToggle={() => toggleSection('sec-prep')} />
            <Link className="dash-link" to="/supervision">Supervisionen <ArrowRight size={13} style={{ verticalAlign: -2 }} /></Link>
          </div>
          {isSectionOpen('sec-prep') && (
            <ul className="todo-list">
              {supervisionToPrep.map(s => (
                <li key={s.id} className="todo-row" onClick={() => navigate(`/session/${s.id}?tab=prep`)}>
                  <div className="todo-main">
                    <span className="todo-title">
                      {s.type || 'Supervision'}
                      {s.patient_pseudonyms.length > 0 ? ` · ${s.patient_pseudonyms.join(', ')}` : ''}
                    </span>
                    <span className="todo-sub">
                      {s.date ? `${formatRelativeDate(s.date)} · ${s.date}` : 'Kein Datum'}
                      {s.supervisor ? ` · ${s.supervisor}` : ''}
                    </span>
                  </div>
                  <span className="dash-btn purple"><Sparkles size={14} /> Vorbereiten</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* ================= ANTRAG NÖTIG ================= */}
      {antragReminders.length > 0 && (
        <section className="content-card dash-block tone-danger" id="sec-antrag">
          <div className="dash-block-head">
            <SectionToggle id="sec-antrag" icon={FileSignature} title="Antrag nötig" count={antragReminders.length}  open={isSectionOpen('sec-antrag')} onToggle={() => toggleSection('sec-antrag')} />
          </div>
          {isSectionOpen('sec-antrag') && (
            <>
              <p className="dash-sub-text">
                Folgende Patienten haben weniger als {ANTRAG_THRESHOLD} bewilligte Sitzungen übrig — ein neuer Antrag sollte gestellt werden.
              </p>
              <div className="warning-patient-cards">
                {antragReminders.map((r) => (
                  <div
                    key={`antrag-${r.patient_id}`}
                    className="patient-warning-card antrag-card"
                    onClick={() => navigate(`/patients?patient=${r.patient_id}`)}
                  >
                    <div className="patient-warning-header">
                      <span className="patient-name">{r.pseudonym}</span>
                      <span className="missing-badge" style={{ background: '#dc2626', color: 'white' }}>
                        {r.remaining_sessions > 0
                          ? `${r.remaining_sessions} übrig`
                          : r.remaining_sessions === 0
                            ? 'aufgebraucht'
                            : `${Math.abs(r.remaining_sessions)} über Limit`}
                      </span>
                    </div>
                    <div className="patient-stats">
                      <div className="stat-row"><span className="stat-label">Bewilligt:</span><span className="stat-val">{r.total_allowed}</span></div>
                      <div className="stat-row"><span className="stat-label">Abgeschlossen:</span><span className="stat-val">{r.completed_sessions}</span></div>
                    </div>
                    <div className="antrag-card-cta">Antrag anlegen <ChevronRight size={13} /></div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      )}

      {/* ================= BERICHTE & ANTRÄGE FÄLLIG ================= */}
      {berichtReminders.length > 0 && (
        <section className="content-card dash-block tone-purple" id="sec-berichte">
          <div className="dash-block-head">
            <SectionToggle id="sec-berichte" icon={FileSignature} title="Berichte & Anträge fällig" count={berichtReminders.length}  open={isSectionOpen('sec-berichte')} onToggle={() => toggleSection('sec-berichte')} />
            <Link className="dash-link" to="/dokumentation">Zur Dokumentation <ArrowRight size={13} style={{ verticalAlign: -2 }} /></Link>
          </div>
          {isSectionOpen('sec-berichte') && (
            <ul className="todo-list">
              {berichtReminders.map((r, i) => (
                <li
                  key={`${r.kind}-${r.patient_id}-${i}`}
                  className="todo-row"
                  onClick={() => navigate('/dokumentation', { state: { tab: 'antraege', patientId: r.patient_id } })}
                >
                  <div className="todo-main">
                    <span className="todo-title">
                      {BERICHT_KIND_LABELS[r.kind] || r.kind} · {r.pseudonym}
                    </span>
                    <span className="todo-sub">{r.reason}{r.detail ? ` — ${r.detail}` : ''}</span>
                  </div>
                  <span className="dash-btn purple">Schreiben <ChevronRight size={14} /></span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* ================= SUPERVISION ÜBERFÄLLIG ================= */}
      {supervisionWarnings.map((warning, idx) => (
        <section key={idx} className="content-card dash-block tone-warn" id="sec-supervision-overdue">
          <div className="dash-block-head">
            <SectionToggle
              id="sec-supervision-overdue"
              icon={AlertTriangle}
              title="Supervision überfällig"
              count={warning.patients.length}
             open={isSectionOpen('sec-supervision-overdue')} onToggle={() => toggleSection('sec-supervision-overdue')} />
          </div>
          {isSectionOpen('sec-supervision-overdue') && (
            <>
              <p className="dash-sub-text">
                Diesen Patienten fehlt Supervision im Verhältnis zu den geleisteten Therapiestunden — insgesamt {warning.totalMissingHours.toFixed(1)} h.
              </p>
              <div className="warning-patient-cards">
                {warning.patients.map((patient) => (
                  <div
                    key={`${idx}-${patient.id}`}
                    className="patient-warning-card antrag-card"
                    style={{ boxShadow: 'none' }}
                    onClick={() => navigate(`/patients?patient=${patient.id}`)}
                  >
                    <div className="patient-warning-header">
                      <span className="patient-name">{patient.name}</span>
                      <span className="missing-badge" style={{ background: '#d97706', color: 'white' }}>
                        {patient.missingHours.toFixed(1)}h fehlen
                      </span>
                    </div>
                    <div className="patient-stats">
                      <div className="stat-row"><span className="stat-label">Therapie:</span><span className="stat-val">{patient.therapyHours.toFixed(1)}h</span></div>
                      <div className="stat-row"><span className="stat-label">Supervision:</span><span className="stat-val">{patient.supervisionHours.toFixed(1)}h</span></div>
                    </div>
                    <div className="antrag-card-cta">Supervision planen <ChevronRight size={13} /></div>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      ))}
    </div>
  )
}
