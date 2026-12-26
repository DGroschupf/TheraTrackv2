import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { patientService, sessionService, protocolService, diagnoseService, antraegeService } from '../services/api'
import { useToast } from '../contexts/ToastContext'
import { ChevronDown, ChevronRight, Edit2, Trash2, Plus, RefreshCw, Lock, Unlock, X, Stethoscope, CheckCircle2, RotateCcw, Check, Zap, Sparkles, FileText, Eye } from 'lucide-react'
import './Page.css'

// Turn the inline citation markers the AI summary embeds — e.g. [P12 – 2026-05-02] —
// into clickable chips. Each chip is labelled by the cited protocol's EPM code
// (from source_refs) and jumps to that protocol in the session workspace.
// Markers that can't be resolved to a session (e.g. summaries built before the
// backend tracked session_id) are left as plain text.
function renderSummaryWithCitations(
  text: string,
  sourceRefs: any[],
  onOpen: (sessionId: number) => void,
): any[] {
  if (!text) return [text]
  const refById = new Map<number, any>((sourceRefs || []).map(r => [r.protocol_id, r]))
  const re = /\[[Pp]\s*(\d+)[^\]]*\]/g
  const nodes: any[] = []
  let last = 0
  let k = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index))
    const pid = parseInt(m[1], 10)
    const ref = refById.get(pid)
    const label = ref?.epm || `P${pid}`
    if (ref?.session_id) {
      nodes.push(
        <button
          key={`cite-${k++}-${pid}`}
          type="button"
          className="cite-chip"
          onClick={() => onOpen(ref.session_id)}
          title={`${ref.title || 'Protokoll'} · ${ref.session_date || ''} — öffnen`}
        >{label}</button>
      )
    } else {
      nodes.push(m[0])
    }
    last = m.index + m[0].length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

export default function PatientManagement() {
  const navigate = useNavigate()
  const { showToast } = useToast()
  const [searchParams, setSearchParams] = useSearchParams()
  const [patients, setPatients] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editingPatient, setEditingPatient] = useState<any>(null)
  const [selectedPatient, setSelectedPatient] = useState<number | null>(null)
  // Mirror of selectedPatient for async callbacks (rebuild poll) that must check
  // the *current* selection without capturing a stale closure.
  const selectedPatientRef = useRef<number | null>(null)
  
  // Decryption state
  const [showNames, setShowNames] = useState(false)
  const [masterPassword, setMasterPassword] = useState('')
  const [decryptedNames, setDecryptedNames] = useState<Record<number, string>>({})
  const [showPasswordPrompt, setShowPasswordPrompt] = useState(false)

  const [patientForm, setPatientForm] = useState({
    pseudonym: '',
    real_name: '',
    therapy_hours_planned: 0,
    comments: ''
  })

  // Session Modal State
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [sessionStatuses, setSessionStatuses] = useState<any[]>([])
  const [showSessionsModal, setShowSessionsModal] = useState(false)
  const [patientSessions, setPatientSessions] = useState<any[]>([])
  const [loadingSessions, setLoadingSessions] = useState(false)
  
  // Protocol State
  const [selectedProtocol, setSelectedProtocol] = useState<any>(null)
  const [loadingProtocol, setLoadingProtocol] = useState(false)

  // Diagnosen State
  const [diagnosen, setDiagnosen] = useState<any[]>([])

  // AI patient summary. `status === 'updating'` is the single source of truth for
  // "a rebuild is in flight" — it drives the button spinner and the refresh poll,
  // and it comes back from the backend, so it survives tab switches / remounts.
  const [aiSummary, setAiSummary] = useState<any>(null)
  const [verlaufExpanded, setVerlaufExpanded] = useState(true)
  const [showDiagnoseForm, setShowDiagnoseForm] = useState(false)
  const [editingDiagnose, setEditingDiagnose] = useState<any>(null)
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  const [antraegeExpanded, setAntraegeExpanded] = useState(false)
  const [diagnosenExpanded, setDiagnosenExpanded] = useState(false)
  const [patientAntraege, setPatientAntraege] = useState<any[]>([])
  const [selectedAntragId, setSelectedAntragId] = useState<number | null>(null)

  const [diagnoseForm, setDiagnoseForm] = useState({
    icd10_code: '', title: '', description: '', severity: '', date_diagnosed: '', is_active: true
  })

  useEffect(() => {
    loadData()
  }, [])

  // Deep-link: /patients?patient=<id> opens that patient's detail (e.g. from the
  // Dashboard "Antrag nötig" action). Runs once patients are loaded.
  useEffect(() => {
    const pid = Number(searchParams.get('patient'))
    if (!pid || patients.length === 0) return
    if (patients.some(p => p.id === pid) && selectedPatient !== pid) {
      handleSelectPatient(pid)
    }
    searchParams.delete('patient')
    setSearchParams(searchParams, { replace: true })
  }, [patients])

  const loadData = async () => {
    try {
      const [patientsRes, typesRes, statusesRes] = await Promise.all([
        patientService.getPatients(),
        sessionService.getSessionTypes(),
        sessionService.getSessionStatuses()
      ])
      setPatients(patientsRes.data)
      setSessionTypes(typesRes.data)
      setSessionStatuses(statusesRes.data)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const loadPatients = async () => {
    try {
      const response = await patientService.getPatients()
      setPatients(response.data)
    } catch (error) {
      console.error('Failed to load patients:', error)
    }
  }

  const handleDecryptAll = async () => {
    if (!masterPassword) {
      alert('Bitte Passwort eingeben')
      return
    }
    try {
      const newNames: Record<number, string> = {}
      for (const p of patients) {
        if (!decryptedNames[p.id]) {
          const response = await patientService.decryptPatientName(p.id, masterPassword)
          newNames[p.id] = response.data.decrypted_name
        }
      }
      setDecryptedNames({ ...decryptedNames, ...newNames })
      setShowNames(true)
      setShowPasswordPrompt(false)
    } catch (error: any) {
      alert(error.response?.data?.detail || 'Entschlüsselung fehlgeschlagen. Falsches Passwort?')
    }
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      const patientData = {
        pseudonym: patientForm.pseudonym,
        encrypted_name: patientForm.real_name,
        therapy_hours_planned: patientForm.therapy_hours_planned,
        comments: patientForm.comments
      }

      if (editingPatient) {
        await patientService.updatePatient(editingPatient.id, patientData)
      } else {
        await patientService.createPatient(patientData)
      }
      
      setShowForm(false)
      setEditingPatient(null)
      loadPatients()
    } catch (error) {
      alert('Fehler beim Speichern')
    }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Patient wirklich löschen? (Dieser Vorgang kann nicht rückgängig gemacht werden)')) return
    try {
      await patientService.deletePatient(id)
      loadPatients()
      if (selectedPatient === id) setSelectedPatient(null)
    } catch (error) {
      alert('Fehler beim Löschen')
    }
  }

  const handleSelectPatient = (id: number | null) => {
    setSelectedPatient(id)
    selectedPatientRef.current = id
    setShowForm(false)
    setShowDiagnoseForm(false)
    setEditingDiagnose(null)
    if (id) {
      handleLoadSessions(id)
      loadDiagnosen(id)
      loadAiSummary(id)
      loadAntraege(id)
    } else {
      setPatientSessions([])
      setSelectedProtocol(null)
      setDiagnosen([])
      setAiSummary(null)
      setPatientAntraege([])
      setSelectedAntragId(null)
    }
  }

  const loadAntraege = async (patientId: number) => {
    try {
      const res = await antraegeService.list(patientId)
      setPatientAntraege(res.data)
    } catch { /* silent */ }
  }

  const loadDiagnosen = async (patientId: number) => {
    try {
      const res = await diagnoseService.list(patientId)
      setDiagnosen(res.data)
    } catch { /* silent */ }
  }

  const loadAiSummary = async (patientId: number) => {
    try {
      const res = await patientService.getSummary(patientId)
      setAiSummary(res.data)
    } catch { setAiSummary(null) }
  }

  const handleRebuildSummary = async (scratch = false) => {
    if (!selectedPatient || aiSummary?.status === 'updating') return
    const pid = selectedPatient
    // Optimistically mark it updating so the button spins immediately and a second
    // click is blocked; the poll effect below then tracks it to completion. The
    // rebuild itself runs detached on the backend — switching tabs changes nothing.
    setAiSummary((prev: any) => ({ ...(prev || {}), status: 'updating' }))
    showToast('Zusammenfassung wird im Hintergrund erstellt…', 'info')
    try {
      await patientService.rebuildSummary(pid, scratch)
    } catch {
      if (selectedPatientRef.current === pid) {
        setAiSummary((prev: any) => ({ ...(prev || {}), status: 'error' }))
      }
      showToast('Aktualisierung konnte nicht gestartet werden.', 'error')
    }
  }

  // While the selected patient's summary is `updating`, poll it to completion.
  // Self-sustaining: each refreshed summary is a new object, so the effect re-runs
  // and reschedules until status leaves 'updating' — and it restarts on remount if
  // a rebuild is still running, so the spinner reflects real backend state.
  useEffect(() => {
    if (!selectedPatient || aiSummary?.status !== 'updating') return
    const pid = selectedPatient
    const timer = setTimeout(async () => {
      try {
        const res = await patientService.getSummary(pid)
        if (selectedPatientRef.current === pid) setAiSummary(res.data)
      } catch { /* transient — next tick retries */ }
    }, 3000)
    return () => clearTimeout(timer)
  }, [selectedPatient, aiSummary])

  const handleToggleTherapyStatus = async () => {
    if (!selectedPatientData) return
    const finishing = selectedPatientData.therapy_status !== 'FINISHED'
    if (finishing && !confirm(`Therapie von „${selectedPatientData.pseudonym}" als abgeschlossen markieren? Das schaltet die Erinnerungen für Abschluss- und Fallbericht frei.`)) return
    try {
      await patientService.setTherapyStatus(selectedPatientData.id, finishing ? 'FINISHED' : 'ACTIVE')
      await loadPatients()
    } catch (error) {
      console.error('Therapy status error', error)
      alert('Status konnte nicht geändert werden.')
    }
  }

  const handleSaveDiagnose = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedPatient) return
    try {
      if (editingDiagnose) {
        await diagnoseService.update(editingDiagnose.id, {
          ...diagnoseForm,
          date_diagnosed: diagnoseForm.date_diagnosed || null,
          icd10_code: diagnoseForm.icd10_code || null,
          description: diagnoseForm.description || null,
          severity: diagnoseForm.severity || null,
        })
      } else {
        await diagnoseService.create({
          patient_id: selectedPatient,
          ...diagnoseForm,
          date_diagnosed: diagnoseForm.date_diagnosed || null,
          icd10_code: diagnoseForm.icd10_code || null,
          description: diagnoseForm.description || null,
          severity: diagnoseForm.severity || null,
        })
      }
      await loadDiagnosen(selectedPatient)
      setShowDiagnoseForm(false)
      setEditingDiagnose(null)
      setDiagnoseForm({ icd10_code: '', title: '', description: '', severity: '', date_diagnosed: '', is_active: true })
    } catch {
      alert('Fehler beim Speichern der Diagnose')
    }
  }

  const handleDeleteDiagnose = async (id: number) => {
    if (!selectedPatient) return
    if (!confirm('Diagnose wirklich löschen?')) return
    try {
      await diagnoseService.delete(id)
      await loadDiagnosen(selectedPatient)
    } catch {
      alert('Fehler beim Löschen der Diagnose')
    }
  }

  const handleLoadSessions = async (patientId: number) => {
    setLoadingSessions(true)
    setSelectedProtocol(null)
    try {
      const response = await patientService.getPatientSessions(patientId)
      setPatientSessions(response.data)
    } catch (error) {
      alert('Fehler beim Laden der Sitzungen')
    } finally {
      setLoadingSessions(false)
    }
  }

  const handleViewProtocol = async (sessionId: number) => {
    setLoadingProtocol(true)
    try {
      const response = await protocolService.getProtocol(sessionId)
      setSelectedProtocol({ ...response.data, session_id: sessionId })
    } catch (error: any) {
      if (error.response?.status === 404) {
        alert('Für diese Sitzung existiert noch kein Protokoll.')
      } else {
        alert('Fehler beim Laden des Protokolls')
      }
    } finally {
      setLoadingProtocol(false)
    }
  }

  if (loading) return <div className="loading">Lade Patienten...</div>

  const selectedPatientData = patients.find(p => p.id === selectedPatient)

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 60px)' }}>
      <div className="page-header" style={{ flexShrink: 0 }}>
        <div>
          <h1>Patientenverwaltung</h1>
          <p style={{ color: 'var(--muted)', fontSize: '14px', marginTop: '4px' }}>
            Verwalte deine Patienten, geplante Stunden und Sitzungen.
          </p>
        </div>
        <div className="header-actions">
          <button
            className="btn"
            onClick={() => showNames ? setShowNames(false) : setShowPasswordPrompt(!showPasswordPrompt)}
          >
            {showNames ? <><Lock size={14} /> Namen verbergen</> : <><Unlock size={14} /> Echte Namen anzeigen</>}
          </button>

          <button className="btn-primary" onClick={() => {
            setEditingPatient(null)
            setPatientForm({ pseudonym: '', real_name: '', therapy_hours_planned: 0, comments: '' })
            setShowForm(true)
          }}>
            <Plus size={14} /> Neuer Patient
          </button>
        </div>
      </div>

      {/* Password Prompt Inline Modal */}
      {showPasswordPrompt && !showNames && (
        <div className="content-card" style={{ 
          marginBottom: '24px', padding: '24px', background: 'linear-gradient(to right, #f8fafc, #f1f5f9)',
          borderLeft: '4px solid var(--accent)', display: 'flex', alignItems: 'flex-end', gap: '16px', flexShrink: 0
        }}>
          <div style={{ flex: 1 }}>
            <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--text-3)', marginBottom: '8px' }}>
              Passwort zur Entschlüsselung (Ihr Login-Passwort)
            </label>
            <input
              type="password"
              value={masterPassword}
              onChange={(e) => setMasterPassword(e.target.value)}
              placeholder="Login-Passwort..."
              onKeyDown={(e) => e.key === 'Enter' && handleDecryptAll()}
              style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none' }}
              autoFocus
            />
          </div>
          <button className="btn primary" onClick={handleDecryptAll}>
            Entschlüsseln
          </button>
          <button className="btn" onClick={() => setShowPasswordPrompt(false)}>
            Abbrechen
          </button>
        </div>
      )}

      <div style={{ display: 'flex', gap: '24px', flex: 1, minHeight: 0 }}>
        {/* Left Side: Patient List — compact sidebar when a patient is selected */}
        <div style={{
          width: selectedPatientData || showForm ? '260px' : '100%',
          flexShrink: 0,
          transition: 'width 0.25s ease',
          display: 'flex', flexDirection: 'column', minHeight: 0,
        }}>
          {patients.length === 0 ? (
            <div className="content-card" style={{ padding: '40px', textAlign: 'center', borderStyle: 'dashed', background: 'var(--surface-2)' }}>
              <div style={{ marginBottom: '16px', color: 'var(--muted-2)' }}><Stethoscope size={48} strokeWidth={1.5} /></div>
              <h3 style={{ color: 'var(--text)', margin: '0 0 8px 0' }}>Keine Patienten</h3>
              <p style={{ color: 'var(--muted)', fontSize: '14px', margin: 0 }}>Füge deinen ersten Patienten hinzu, um zu starten.</p>
            </div>
          ) : selectedPatientData || showForm ? (
            /* ── Compact sidebar list ── */
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', overflowY: 'auto', flex: 1, paddingRight: '4px' }}>
              {patients.map((patient) => {
                const isSelected = selectedPatient === patient.id;
                return (
                  <div
                    key={patient.id}
                    onClick={() => handleSelectPatient(patient.id)}
                    style={{
                      padding: '10px 12px', borderRadius: '8px', cursor: 'pointer',
                      border: isSelected ? '2px solid var(--accent)' : '1px solid #e2e8f0',
                      background: isSelected ? 'var(--accent-soft)' : 'white',
                      transition: 'all 0.15s',
                      boxShadow: isSelected ? '0 2px 8px rgba(59,130,246,0.12)' : 'none',
                    }}
                  >
                    <div style={{ fontWeight: '600', fontSize: '14px', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {patient.pseudonym}
                    </div>
                    {showNames && decryptedNames[patient.id] && (
                      <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '1px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{decryptedNames[patient.id]}</div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' }}>
                      <span style={{ fontSize: '11px', color: 'var(--muted)' }}>{patient.completed_sessions || 0} Sitz.</span>
                      {(patient.therapy_hours_planned > 0 || patient.total_granted_sessions > 0) && (
                        <div style={{ flex: 1, height: '3px', borderRadius: '2px', background: 'var(--surface-3)', overflow: 'hidden' }}>
                          <div style={{ height: '100%', borderRadius: '2px', background: 'var(--accent)', width: `${Math.min(100, ((patient.completed_sessions || 0) / (patient.therapy_hours_planned > 0 ? patient.therapy_hours_planned : patient.total_granted_sessions || 1)) * 100)}%` }} />
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            /* ── Full-width grid cards (no patient selected) ── */
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: '16px' }}>
              {patients.map((patient) => {
                const maxSessions = patient.therapy_hours_planned > 0 ? patient.therapy_hours_planned : patient.total_granted_sessions;
                const progress = maxSessions > 0 
                  ? Math.min(100, ((patient.completed_sessions || 0) / maxSessions) * 100) 
                  : 0;

                return (
                  <div 
                    key={patient.id} 
                    className="content-card"
                    style={{ 
                      padding: '20px', cursor: 'pointer', transition: 'all 0.2s',
                      border: '1px solid #e2e8f0',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.05)',
                    }}
                    onClick={() => handleSelectPatient(patient.id)}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '12px' }}>
                      <div>
                        <div style={{ fontSize: '18px', fontWeight: '700', color: 'var(--text)' }}>
                          {patient.pseudonym}
                        </div>
                        {showNames && decryptedNames[patient.id] && (
                          <div style={{ fontSize: '13px', color: 'var(--muted)', marginTop: '2px' }}>
                            {decryptedNames[patient.id]}
                          </div>
                        )}
                      </div>
                      <div style={{ 
                        background: 'var(--surface-3)', color: 'var(--text-3)', fontSize: '12px', fontWeight: '600',
                        padding: '4px 8px', borderRadius: '20px'
                      }}>
                        {patient.completed_sessions || 0} Sitzungen
                      </div>
                    </div>

                    {/* Progress Bar */}
                    <div style={{ marginTop: '16px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '6px' }}>
                        <span style={{ color: 'var(--muted)' }}>Therapiefortschritt</span>
                        <span style={{ fontWeight: '600', color: 'var(--text-3)' }}>
                          {patient.completed_sessions || 0} / {maxSessions || '?'} h
                        </span>
                      </div>
                      <div style={{ height: '6px', borderRadius: '3px', background: 'var(--surface-3)', overflow: 'hidden' }}>
                        <div style={{
                          height: '100%', borderRadius: '3px',
                          background: progress >= 100 ? '#059669' : 'var(--accent)',
                          width: `${progress}%`, transition: 'width 0.5s ease'
                        }} />
                      </div>
                    </div>

                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Right Side: Patient Details / Edit Panel */}
        {(selectedPatientData || showForm) && (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            {showForm ? (
              <div className="content-card" style={{ padding: '24px', overflowY: 'auto', flex: 1 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                  <h2 style={{ margin: 0, fontSize: '18px' }}>{editingPatient ? 'Patient bearbeiten' : 'Neuer Patient'}</h2>
                  <button className="btn icon" onClick={() => setShowForm(false)} title="Schließen"><X size={18} /></button>
                </div>
                
                <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--text-3)', marginBottom: '6px' }}>Pseudonym *</label>
                    <input type="text" required value={patientForm.pseudonym} onChange={e => setPatientForm({...patientForm, pseudonym: e.target.value})}
                      style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none' }} />
                  </div>
                  
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--text-3)', marginBottom: '6px' }}>Echter Name (wird verschlüsselt) *</label>
                    <input type="text" required value={patientForm.real_name} onChange={e => setPatientForm({...patientForm, real_name: e.target.value})}
                      placeholder={editingPatient ? "Muss neu eingegeben werden" : ""}
                      style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none' }} />
                    {editingPatient && <span style={{ fontSize: '11px', color: 'var(--warn)', marginTop: '4px', display: 'block' }}>Da der Name verschlüsselt ist, muss er beim Bearbeiten neu eingegeben werden.</span>}
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--text-3)', marginBottom: '6px' }}>Geplante Std.</label>
                    <input type="number" step="0.1" value={patientForm.therapy_hours_planned} onChange={e => setPatientForm({...patientForm, therapy_hours_planned: parseFloat(e.target.value)})}
                      style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none' }} />
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: 'var(--text-3)', marginBottom: '6px' }}>Notizen / Kommentar</label>
                    <textarea rows={4} value={patientForm.comments} onChange={e => setPatientForm({...patientForm, comments: e.target.value})}
                      style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none', resize: 'vertical' }} />
                  </div>

                  <div style={{ display: 'flex', gap: '12px', marginTop: '8px' }}>
                    <button style={{ flex: 1, justifyContent: 'center' }} type="submit" className="btn primary">{editingPatient ? 'Speichern' : 'Hinzufügen'}</button>
                    {editingPatient && (
                      <button type="button" className="btn icon danger" onClick={() => handleDelete(editingPatient.id)} title="Patient löschen"><Trash2 size={16} /></button>
                    )}
                  </div>
                </form>
              </div>
            ) : selectedPatientData && (
              <div className="content-card" style={{ padding: '0', overflowY: 'auto', flex: 1 }}>
                <div style={{ background: 'var(--accent)', padding: '20px 24px', color: 'white', flexShrink: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                      <h2 style={{ margin: 0, fontSize: '20px', color: 'white' }}>{selectedPatientData.pseudonym}</h2>
                      {selectedPatientData.therapy_status === 'FINISHED' && (
                        <span style={{ fontSize: '11px', fontWeight: 700, background: 'rgba(255,255,255,0.22)', borderRadius: '12px', padding: '2px 10px' }}>
                          <CheckCircle2 size={12} style={{ verticalAlign: -2 }} /> Therapie abgeschlossen
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <button
                        onClick={() => {
                          setEditingPatient(selectedPatientData)
                          setPatientForm({
                            pseudonym: selectedPatientData.pseudonym,
                            real_name: '',
                            therapy_hours_planned: selectedPatientData.therapy_hours_planned || 0,
                            comments: selectedPatientData.comments || ''
                          })
                          setShowForm(true)
                        }}
                        title="Patient bearbeiten"
                        className="btn round on-accent"
                      ><Edit2 size={14} /></button>
                      <button className="btn round on-accent" onClick={() => handleSelectPatient(null)} title="Schließen"><X size={16} /></button>
                    </div>
                  </div>
                  {showNames && decryptedNames[selectedPatientData.id] && (
                    <div style={{ opacity: 0.9, marginTop: '4px' }}>{decryptedNames[selectedPatientData.id]}</div>
                  )}
                  <button
                    onClick={handleToggleTherapyStatus}
                    className="btn on-accent"
                    style={{ marginTop: '12px' }}
                  >
                    {selectedPatientData.therapy_status === 'FINISHED'
                      ? <><RotateCcw size={13} style={{ verticalAlign: -2 }} /> Therapie wieder öffnen</>
                      : <><Check size={13} style={{ verticalAlign: -2 }} /> Therapie abschließen</>}
                  </button>
                </div>
                
                <div style={{ padding: '24px' }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '24px' }}>
                    <div style={{ background: 'var(--surface-2)', padding: '12px', borderRadius: '8px' }}>
                      <div style={{ fontSize: '11px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: '600' }}>Bewilligte Stunden</div>
                      <div style={{ fontSize: '18px', fontWeight: '700', color: 'var(--text)', marginTop: '4px' }}>{selectedPatientData.therapy_hours_planned > 0 ? selectedPatientData.therapy_hours_planned : selectedPatientData.total_granted_sessions || 0} h</div>
                      {selectedPatientData.therapy_hours_planned > 0 && <div style={{ fontSize: '10px', color: 'var(--muted-2)' }}>(Manueller Override)</div>}
                    </div>
                    <div style={{ background: 'var(--surface-2)', padding: '12px', borderRadius: '8px' }}>
                      <div style={{ fontSize: '11px', color: 'var(--muted)', textTransform: 'uppercase', fontWeight: '600' }}>Abgehalten</div>
                      <div style={{ fontSize: '18px', fontWeight: '700', color: 'var(--accent)', marginTop: '4px' }}>{selectedPatientData.completed_sessions || 0}</div>
                    </div>
                  </div>

                  {selectedPatientData.comments && (
                    <div style={{ marginBottom: '24px', padding: '16px', background: 'var(--warn-soft)', borderRadius: '8px', borderLeft: '4px solid #f59e0b' }}>
                      <strong style={{ display: 'block', fontSize: '12px', color: 'var(--warn-text)', marginBottom: '4px' }}>Notizen</strong>
                      <div style={{ fontSize: '14px', color: 'var(--warn-text)', whiteSpace: 'pre-wrap' }}>{selectedPatientData.comments}</div>
                    </div>
                  )}

                  {/* AI clinical summary */}
                  <div style={{ marginBottom: '24px', padding: '16px', background: '#f5f3ff', borderRadius: '8px', borderLeft: '4px solid #8b5cf6' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                      <strong style={{ fontSize: '12px', color: '#6d28d9', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                        <Zap size={12} /> KI-Zusammenfassung
                        {aiSummary?.status === 'updating' ? ' (wird aktualisiert…)' : ''}
                        {aiSummary?.status === 'error' ? ' (Fehler bei letzter Aktualisierung)' : ''}
                      </strong>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button className="btn"
                          onClick={() => handleRebuildSummary(false)}
                          disabled={aiSummary?.status === 'updating'}
                          title="Zusammenfassung aktualisieren (baut auf bisheriger Zusammenfassung auf)"
                        ><RefreshCw size={11} className={aiSummary?.status === 'updating' ? 'spin' : ''} /> {aiSummary?.status === 'updating' ? 'läuft…' : 'Aktualisieren'}</button>
                        <button className="btn"
                          onClick={() => handleRebuildSummary(true)}
                          disabled={aiSummary?.status === 'updating'}
                          title="Zusammenfassung komplett neu erstellen, ohne bisherigen Text zu berücksichtigen"
                        ><Sparkles size={11} className={aiSummary?.status === 'updating' ? 'spin' : ''} /> Von Grund auf</button>
                      </div>
                    </div>
                    {aiSummary?.summary_text ? (
                      <>
                        {aiSummary.recent_text && (
                          <div style={{ background: '#ede9fe', borderRadius: '6px', padding: '10px 12px', marginBottom: '10px' }}>
                            <div style={{ fontSize: '11px', fontWeight: 700, color: '#6d28d9', marginBottom: '4px' }}>
                              Neu seit den letzten Sitzungen
                            </div>
                            <div style={{ fontSize: '13px', color: '#4c1d95', whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>
                              {renderSummaryWithCitations(aiSummary.recent_text, aiSummary.source_refs || [], sid => navigate(`/session/${sid}?tab=protocol`))}
                            </div>
                          </div>
                        )}
                        {aiSummary.recent_text ? (
                          <button
                            onClick={() => setVerlaufExpanded(!verlaufExpanded)}
                            className="btn link violet"
                            style={{ fontSize: '11px' }}
                          >
                            {verlaufExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                            Bisheriger Verlauf
                          </button>
                        ) : null}
                        {(!aiSummary.recent_text || verlaufExpanded) && (
                          <div style={{ fontSize: '13px', color: '#4c1d95', whiteSpace: 'pre-wrap', lineHeight: 1.6, marginTop: aiSummary.recent_text ? '6px' : 0 }}>
                            {renderSummaryWithCitations(aiSummary.summary_text, aiSummary.source_refs || [], sid => navigate(`/session/${sid}?tab=protocol`))}
                          </div>
                        )}
                        {Array.isArray(aiSummary.source_refs) && aiSummary.source_refs.length > 0 && (
                          <div style={{ marginTop: '8px', display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' }}>
                            <span style={{ fontSize: '10px', color: 'var(--violet)' }}>Quellen:</span>
                            {aiSummary.source_refs.map((r: any) => {
                              const label = r.epm || `P${r.protocol_id}`
                              const clickable = !!r.session_id
                              return (
                                <button key={r.protocol_id} type="button"
                                  className="cite-chip sm"
                                  disabled={!clickable}
                                  title={clickable ? `${r.title || 'Protokoll'} — öffnen` : r.title}
                                  onClick={() => clickable && navigate(`/session/${r.session_id}?tab=protocol`)}>
                                  {label} – {r.session_date}
                                </button>
                              )
                            })}
                          </div>
                        )}
                        {aiSummary.updated_at && (
                          <div style={{ fontSize: '10px', color: '#a78bfa', marginTop: '6px' }}>
                            Stand: {new Date(aiSummary.updated_at).toLocaleString('de-DE')}
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ fontSize: '13px', color: 'var(--violet)', fontStyle: 'italic' }}>
                        Noch keine Zusammenfassung. Wird nach dem nächsten Protokoll automatisch erstellt — oder jetzt per „Aktualisieren".
                      </div>
                    )}
                  </div>

                  {/* Anträge List – collapsible */}
                  <div style={{ marginBottom: '24px', padding: '16px', background: '#f0f9ff', borderRadius: '8px', borderLeft: '4px solid #0284c7' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: antraegeExpanded ? '12px' : '0' }}>
                      <button
                        onClick={() => setAntraegeExpanded(!antraegeExpanded)}
                        className="btn link"
                        style={{ flex: 1 }}
                      >
                        <strong style={{ fontSize: '12px', color: '#0369a1', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          {antraegeExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          <FileText size={13} /> Anträge & Berichte ({patientAntraege.length})
                        </strong>
                      </button>
                      <button
                        className="btn sm"
                        onClick={() => navigate('/dokumentation', { state: { tab: 'antraege', patientId: selectedPatientData.id } })}
                      >Verwalten</button>
                    </div>

                    {antraegeExpanded && (
                      patientAntraege.length === 0 ? (
                        <div style={{ fontSize: '13px', color: '#0ea5e9', fontStyle: 'italic' }}>Keine Anträge vorhanden. Gehe zu Dokumentation &gt; Anträge, um einen zu erstellen.</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          {patientAntraege.map(antrag => (
                            <div key={antrag.id} style={{ background: 'white', borderRadius: '6px', padding: '12px', border: '1px solid #e0f2fe' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                <strong style={{ fontSize: '13px', color: 'var(--text)' }}>{antrag.antrag_type} ({antrag.session_count} Sitzungen)</strong>
                                <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '12px', background: antrag.status === 'GRANTED' ? 'var(--success-soft)' : 'var(--surface-3)', color: antrag.status === 'GRANTED' ? 'var(--success)' : 'var(--text-3)', fontWeight: 600 }}>
                                  {antrag.status}
                                </span>
                              </div>

                              {selectedAntragId === antrag.id ? (
                                <div style={{ marginTop: '8px', borderTop: '1px solid #f1f5f9', paddingTop: '8px' }}>
                                  {antrag.antrag_text ? (
                                    <div dangerouslySetInnerHTML={{ __html: antrag.antrag_text }} style={{ fontSize: '13px', color: 'var(--text-3)', lineHeight: 1.5, maxHeight: '200px', overflowY: 'auto', background: 'var(--surface-2)', padding: '8px', borderRadius: '4px' }} />
                                  ) : (
                                    <div style={{ fontSize: '13px', color: 'var(--muted-2)', fontStyle: 'italic' }}>Kein Text vorhanden.</div>
                                  )}
                                  <button className="btn link" style={{ marginTop: '8px', fontSize: '12px' }} onClick={() => setSelectedAntragId(null)}>Zuklappen</button>
                                </div>
                              ) : (
                                <button className="btn link" style={{ fontSize: '12px' }} onClick={() => setSelectedAntragId(antrag.id)}>
                                  {antrag.antrag_text ? 'Bericht lesen' : 'Kein Bericht vorhanden'}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )
                    )}
                  </div>

                  {/* Sessions List – collapsible */}
                  <div style={{ marginBottom: '24px', padding: '16px', background: 'var(--surface-2)', borderRadius: '8px', borderLeft: '4px solid #64748b' }}>
                    <button
                      onClick={() => setSessionsExpanded(!sessionsExpanded)}
                      className="btn link muted"
                      style={{ width: '100%', justifyContent: 'space-between', marginBottom: sessionsExpanded ? '12px' : '0' }}
                    >
                      <strong style={{ fontSize: '12px', color: '#475569', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        {sessionsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        Sitzungen ({patientSessions.length})
                      </strong>
                      <span style={{ fontSize: '11px', color: 'var(--muted-2)' }}>{sessionsExpanded ? 'Einklappen' : 'Aufklappen'}</span>
                    </button>

                    {sessionsExpanded && (
                      loadingSessions ? (
                        <div style={{ color: 'var(--muted)', fontSize: '14px' }}>Lade Sitzungen...</div>
                      ) : patientSessions.length === 0 ? (
                        <div style={{ color: 'var(--muted)', fontSize: '14px' }}>Noch keine Sitzungen erfasst.</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                          {patientSessions.map(session => {
                            const typeObj = sessionTypes.find(t => t.id === session.session_type_id);
                            const statusObj = sessionStatuses.find(s => s.id === session.session_status_id);
                            const isProtocolExpanded = selectedProtocol?.session_id === session.id;

                            return (
                              <div key={session.id} style={{
                                background: 'white', borderRadius: '8px', border: '1px solid #e2e8f0',
                                overflow: 'hidden'
                              }}>
                                <div style={{ padding: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                  <div>
                                    <div style={{ fontWeight: '600', color: 'var(--text-3)', fontSize: '14px' }}>
                                      {new Date(session.date).toLocaleDateString('de-DE')}
                                    </div>
                                    <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                                      {typeObj ? typeObj.name : session.session_type_id} • {session.duration_hours}h
                                    </div>
                                  </div>
                                  
                                  <div>
                                    {session.has_protocol ? (
                                      <button
                                        className="btn sm"
                                        onClick={() => handleViewProtocol(session.id)}
                                        disabled={loadingProtocol && selectedProtocol?.session_id === session.id}
                                      >
                                        {loadingProtocol && selectedProtocol?.session_id === session.id ? 'Lädt...' : <><Eye size={13} style={{ verticalAlign: -2 }} /> Ansehen</>}
                                      </button>
                                    ) : (
                                      <button className="btn sm"
                                        onClick={() => navigate('/dokumentation', { state: { sessionId: session.id } })}
                                      >
                                        <Plus size={12} /> Erstellen
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )
                    )}
                  </div>

                  {/* Diagnosen Section – collapsible */}
                  <div style={{ padding: '16px', background: '#f0fdf4', borderRadius: '8px', borderLeft: '4px solid #059669' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: diagnosenExpanded ? '12px' : '0' }}>
                      <button
                        onClick={() => setDiagnosenExpanded(!diagnosenExpanded)}
                        className="btn link"
                        style={{ flex: 1 }}
                      >
                        <strong style={{ fontSize: '12px', color: '#047857', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          {diagnosenExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          Diagnosen ({diagnosen.length})
                        </strong>
                      </button>
                      <button
                        className="btn sm"
                        onClick={() => { setDiagnosenExpanded(true); setShowDiagnoseForm(true); setEditingDiagnose(null); setDiagnoseForm({ icd10_code: '', title: '', description: '', severity: '', date_diagnosed: '', is_active: true }) }}
                      ><Plus size={12} /> Neue Diagnose</button>
                    </div>

                    {diagnosenExpanded && (
                    <>
                    {showDiagnoseForm && (
                      <form onSubmit={handleSaveDiagnose} style={{ background: 'var(--surface-2)', padding: '16px', borderRadius: '10px', marginBottom: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        <input required placeholder="Titel *" value={diagnoseForm.title} onChange={e => setDiagnoseForm({ ...diagnoseForm, title: e.target.value })}
                          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }} />
                        <input placeholder="ICD-10 Code (z.B. F32.1)" value={diagnoseForm.icd10_code} onChange={e => setDiagnoseForm({ ...diagnoseForm, icd10_code: e.target.value })}
                          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }} />
                        <select value={diagnoseForm.severity} onChange={e => setDiagnoseForm({ ...diagnoseForm, severity: e.target.value })}
                          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }}>
                          <option value="">Schweregrad (optional)</option>
                          <option value="leicht">Leicht</option>
                          <option value="mittelgradig">Mittelgradig</option>
                          <option value="schwer">Schwer</option>
                        </select>
                        <input type="date" placeholder="Datum" value={diagnoseForm.date_diagnosed} onChange={e => setDiagnoseForm({ ...diagnoseForm, date_diagnosed: e.target.value })}
                          style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px' }} />
                        <textarea placeholder="Beschreibung" value={diagnoseForm.description} onChange={e => setDiagnoseForm({ ...diagnoseForm, description: e.target.value })}
                          rows={2} style={{ padding: '8px 10px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px', resize: 'vertical' }} />
                        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                          <input type="checkbox" checked={diagnoseForm.is_active} onChange={e => setDiagnoseForm({ ...diagnoseForm, is_active: e.target.checked })} />
                          Aktive Diagnose
                        </label>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button className="btn primary" style={{ flex: 1, justifyContent: 'center' }} type="submit">
                            {editingDiagnose ? 'Speichern' : 'Hinzufügen'}
                          </button>
                          <button type="button" className="btn" onClick={() => { setShowDiagnoseForm(false); setEditingDiagnose(null) }}>
                            Abbrechen
                          </button>
                        </div>
                      </form>
                    )}

                    {diagnosen.length === 0 ? (
                      <div style={{ color: 'var(--muted-2)', fontSize: '14px', fontStyle: 'italic' }}>Noch keine Diagnosen erfasst.</div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        {diagnosen.map(d => (
                          <div key={d.id} style={{ background: 'white', border: `1px solid ${d.is_active ? '#bbf7d0' : 'var(--border)'}`, borderRadius: '8px', padding: '12px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                              <div style={{ flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                  <strong style={{ fontSize: '14px', color: 'var(--text)' }}>{d.title}</strong>
                                  {d.icd10_code && <span style={{ fontSize: '11px', background: 'var(--accent-soft)', color: 'var(--accent)', padding: '2px 6px', borderRadius: '4px', fontFamily: 'monospace' }}>{d.icd10_code}</span>}
                                  {d.severity && <span style={{ fontSize: '11px', background: 'var(--warn-soft)', color: 'var(--warn-text)', padding: '2px 6px', borderRadius: '4px' }}>{d.severity}</span>}
                                  {!d.is_active && <span style={{ fontSize: '11px', background: 'var(--surface-3)', color: 'var(--muted)', padding: '2px 6px', borderRadius: '4px' }}>inaktiv</span>}
                                </div>
                                {d.description && <div style={{ marginTop: '4px', fontSize: '13px', color: 'var(--text-3)' }}>{d.description}</div>}
                                {d.date_diagnosed && <div style={{ marginTop: '4px', fontSize: '12px', color: 'var(--muted-2)' }}>Seit: {d.date_diagnosed}</div>}
                              </div>
                              <div style={{ display: 'flex', gap: '6px', marginLeft: '8px', flexShrink: 0 }}>
                                <button onClick={() => { setEditingDiagnose(d); setDiagnoseForm({ icd10_code: d.icd10_code || '', title: d.title, description: d.description || '', severity: d.severity || '', date_diagnosed: d.date_diagnosed || '', is_active: d.is_active }); setShowDiagnoseForm(true) }}
                                  className="action-icon-btn" title="Bearbeiten"><Edit2 size={14} /></button>
                                <button onClick={() => handleDeleteDiagnose(d.id)}
                                  className="action-icon-btn danger" title="Löschen"><Trash2 size={14} /></button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Protocol Modal */}
      {selectedProtocol && (
        <div className="modal-backdrop" onClick={() => setSelectedProtocol(null)}>
          <div className="modal-content" style={{ maxWidth: '800px', width: '90%' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Protokoll Details</h2>
              <button className="btn icon" onClick={() => setSelectedProtocol(null)} title="Schließen"><X size={16} /></button>
            </div>
            
            <div className="modal-body">
              {selectedProtocol.status === 'NOT_STARTED' ? (
                <div style={{ padding: '16px', background: 'var(--warn-soft)', borderRadius: '8px', color: 'var(--warn-text)' }}>
                  Das Protokoll für diese Sitzung wurde noch nicht begonnen.
                </div>
              ) : (
                <div>
                  <div style={{ marginBottom: '24px' }}>
                    <strong style={{ display: 'block', fontSize: '14px', color: 'var(--muted)', marginBottom: '8px' }}>Inhalt</strong>
                    <div 
                      style={{ 
                        padding: '20px', background: 'var(--surface-2)', borderRadius: '12px', 
                        border: '1px solid #e2e8f0', fontSize: '15px', color: 'var(--text-3)',
                        minHeight: '200px', lineHeight: '1.6'
                      }}
                      dangerouslySetInnerHTML={{ __html: selectedProtocol.content || '<em style="color: #94a3b8">Kein Inhalt gespeichert</em>' }}
                    />
                  </div>
                  
                  {selectedProtocol.ai_summary && (
                    <div style={{ marginBottom: '24px' }}>
                      <strong style={{ display: 'block', fontSize: '14px', color: 'var(--muted)', marginBottom: '8px' }}>AI Zusammenfassung</strong>
                      <div style={{ 
                        padding: '20px', background: '#f0fdf4', borderRadius: '12px', 
                        border: '1px solid #bbf7d0', fontSize: '15px', color: 'var(--success-text)',
                        lineHeight: '1.6', whiteSpace: 'pre-wrap'
                      }}>
                        {selectedProtocol.ai_summary}
                      </div>
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '32px', paddingTop: '16px', borderTop: '1px solid #e2e8f0' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                        Status: <strong style={{ color: 'var(--text)' }}>{selectedProtocol.status}</strong>
                      </span>
                      {selectedProtocol.updated_at && (
                        <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>
                          Zuletzt bearbeitet: {new Date(selectedProtocol.updated_at).toLocaleString('de-DE')}
                        </span>
                      )}
                    </div>
                    <button
                      className="btn primary"
                      onClick={() => navigate('/dokumentation', { state: { sessionId: selectedProtocol.session_id } })}
                    >
                      <Edit2 size={14} /> Bearbeiten
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
