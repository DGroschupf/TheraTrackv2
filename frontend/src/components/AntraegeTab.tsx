import { ArrowLeft, Loader2, Check, Circle, Sparkles, X, Save, User, FileText, Users, GraduationCap, CheckCircle2, Trash2 } from 'lucide-react'
import { useState, useEffect, useRef, useCallback } from 'react'
import { antraegeService, authService, berichteService, supervisorService } from '../services/api'
import { useChatAssistant } from '../contexts/ChatAssistantContext'
import { buildDiffHtml } from '../utils/htmlDiff'
import './AntraegeTab.css'

interface Patient {
  id: number
  pseudonym: string
  therapy_status?: string
}

interface AntragType {
  code: string
  label: string
  default_sessions: number
}

interface Antrag {
  id: number
  patient_id: number
  antrag_type: string
  session_count: number
  granted_date: string | null
  status: string
  notes: string | null
  antrag_text: string | null
  is_active: boolean
}

interface BerichtType {
  code: string
  label: string
  description: string
  needs_supervisor: boolean
  multi_patient: boolean
}

interface Bericht {
  id: number
  patient_id: number | null
  bericht_type: string
  title: string | null
  bericht_text: string | null
  status: string
  supervisor_id: number | null
  source_antrag_id: number | null
  patient_ids: number[] | null
}

interface Supervisor {
  id: number
  name: string
}

export default function AntraegeTab({ patients, initialPatientId }: { patients: Patient[], initialPatientId?: number | null }) {
  const [antraege, setAntraege] = useState<Antrag[]>([])
  const [types, setTypes] = useState<AntragType[]>([])
  const [berichte, setBerichte] = useState<Bericht[]>([])
  const [berichtTypes, setBerichtTypes] = useState<BerichtType[]>([])
  const [supervisors, setSupervisors] = useState<Supervisor[]>([])
  const [loading, setLoading] = useState(true)
  const [configSettings, setConfigSettings] = useState<any>(null)

  // Which document kind the tab is showing.
  const [docKind, setDocKind] = useState<'antraege' | 'berichte'>('antraege')

  // Editor state
  const [selectedPatient, setSelectedPatient] = useState<Patient | null>(null)
  const [selectedAntrag, setSelectedAntrag] = useState<Antrag | null>(null)
  const [selectedBericht, setSelectedBericht] = useState<Bericht | null>(null)
  const [editorHtml, setEditorHtml] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [hasChanges, setHasChanges] = useState(false)
  const [saveToast, setSaveToast] = useState<'success' | 'error' | null>(null)

  const editorRef = useRef<HTMLDivElement>(null)

  const { setIsOpen, setWindowMode, setChatMode, setChatContext } = useChatAssistant()

  const [pendingAiEdit, setPendingAiEdit] = useState<{oldHtml: string, newHtml: string} | null>(null)

  const removeGhostText = useCallback(() => {
    if (!editorRef.current) return
    const ghost = editorRef.current.querySelector('.ai-ghost-text')
    if (ghost) ghost.remove()
  }, [])

  const getProtocolHtml = useCallback(() => {
    removeGhostText()
    return editorRef.current?.innerHTML || ''
  }, [removeGhostText])

  const handleAiEditProposal = useCallback((newHtml: string, _summary: string) => {
    if (!editorRef.current) return
    removeGhostText()
    const oldHtml = editorRef.current.innerHTML
    editorRef.current.innerHTML = buildDiffHtml(oldHtml, newHtml)
    setPendingAiEdit({ oldHtml, newHtml })
    editorRef.current
      .querySelector('.ai-diff-added, .ai-diff-removed, ins.ai-diff-ins, del.ai-diff-del')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [removeGhostText])

  const acceptAiEdit = () => {
    if (!editorRef.current || !pendingAiEdit) return
    editorRef.current.innerHTML = pendingAiEdit.newHtml
    setPendingAiEdit(null)
    setHasChanges(true)
  }

  const declineAiEdit = () => {
    if (!editorRef.current || !pendingAiEdit) return
    editorRef.current.innerHTML = pendingAiEdit.oldHtml
    setPendingAiEdit(null)
  }

  // Form state (Antrag)
  const [showForm, setShowForm] = useState(false)
  const [formData, setFormData] = useState({
    patient_id: '',
    antrag_type: '',
    session_count: 0,
    status: 'DRAFT'
  })

  // Form state (Bericht)
  const [showBerichtForm, setShowBerichtForm] = useState(false)
  const [berichtForm, setBerichtForm] = useState<{ bericht_type: string; supervisor_id: string; patient_ids: number[] }>({
    bericht_type: '',
    supervisor_id: '',
    patient_ids: [],
  })

  // Wire the AI chat to whichever document is currently open. Anträge use the
  // protocol-edit flow; Berichte carry a docType so the chat routes to the
  // type-specific bericht-edit flow with read tools.
  useEffect(() => {
    const active = selectedBericht || selectedAntrag
    if (active) {
      const patientId = selectedBericht ? selectedBericht.patient_id ?? undefined : selectedAntrag!.patient_id
      const patient = patientId ? patients.find(p => p.id === patientId) : undefined
      setChatContext({
        patientId: patientId,
        patientName: patient?.pseudonym || (patientId ? `Patient ${patientId}` : undefined),
        sessionId: undefined,
        protocolEditor: {
          getProtocolHtml,
          onEditProposal: handleAiEditProposal,
          hasPendingEdit: !!pendingAiEdit,
        },
        ...(selectedBericht ? {
          docType: selectedBericht.bericht_type,
          berichtPatientIds: selectedBericht.patient_ids || undefined,
        } : {}),
      })
      setIsOpen(true)
      setWindowMode('sidebar')
      setChatMode('edit')
    } else {
      setChatContext({})
      setIsOpen(false)
      setWindowMode('floating')
      setChatMode('chat')
    }
  }, [selectedAntrag, selectedBericht, patients, pendingAiEdit, getProtocolHtml, handleAiEditProposal, setChatContext, setIsOpen, setWindowMode, setChatMode])

  useEffect(() => {
    if (selectedAntrag && editorRef.current) {
      if (editorRef.current.innerHTML !== (selectedAntrag.antrag_text || '')) {
        editorRef.current.innerHTML = selectedAntrag.antrag_text || ''
      }
    }
  }, [selectedAntrag])

  useEffect(() => {
    if (selectedBericht && editorRef.current) {
      if (editorRef.current.innerHTML !== (selectedBericht.bericht_text || '')) {
        editorRef.current.innerHTML = selectedBericht.bericht_text || ''
      }
    }
  }, [selectedBericht])

  useEffect(() => {
    loadData()
  }, [])

  useEffect(() => {
    if (!initialPatientId) return
    const patient = patients.find(p => p.id === initialPatientId)
    if (patient) setSelectedPatient(patient)
  }, [initialPatientId, patients])

  useEffect(() => {
    if (saveToast) {
      const t = setTimeout(() => setSaveToast(null), 3000)
      return () => clearTimeout(t)
    }
  }, [saveToast])

  const loadData = async () => {
    try {
      const [antraegeRes, typesRes, configRes, berichteRes, berichtTypesRes, supervisorsRes] = await Promise.all([
        antraegeService.list(),
        antraegeService.getTypes(),
        authService.getSettings(),
        berichteService.list().catch(() => ({ data: [] })),
        berichteService.getTypes().catch(() => ({ data: [] })),
        supervisorService.list().catch(() => ({ data: [] })),
      ])
      setAntraege(antraegeRes.data)
      setTypes(typesRes.data)
      setConfigSettings(configRes.data)
      setBerichte(berichteRes.data || [])
      setBerichtTypes(berichtTypesRes.data || [])
      setSupervisors(supervisorsRes.data || [])
    } catch (error) {
      console.error('Failed to load antraege data:', error)
    } finally {
      setLoading(false)
    }
  }

  const loadBerichte = async () => {
    try {
      const res = await berichteService.list()
      setBerichte(res.data || [])
    } catch (error) {
      console.error('Failed to load berichte:', error)
    }
  }

  const handleTypeChange = (typeCode: string) => {
    const type = types.find(t => t.code === typeCode)
    let defaultCount = type?.default_sessions || 0

    // Adjust LZT based on modality
    if (typeCode === 'LZT' || typeCode === 'UMWANDLUNG') {
      const modality = configSettings?.therapy_modality || 'VT'
      if (modality === 'AP') defaultCount = 160
      else defaultCount = 60
    }

    setFormData({ ...formData, antrag_type: typeCode, session_count: defaultCount })
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedPatient) return
    try {
      await antraegeService.create({
        patient_id: selectedPatient.id,
        antrag_type: formData.antrag_type,
        session_count: formData.session_count,
        status: formData.status
      })
      setShowForm(false)
      loadData()
      setSaveToast('success')
    } catch (error) {
      console.error('Create error', error)
      setSaveToast('error')
    }
  }

  const handleCreateBericht = async (e: React.FormEvent) => {
    e.preventDefault()
    const type = berichtTypes.find(t => t.code === berichtForm.bericht_type)
    if (!type) return
    try {
      const payload: any = {
        bericht_type: berichtForm.bericht_type,
        status: 'DRAFT',
      }
      if (type.multi_patient) {
        payload.patient_ids = berichtForm.patient_ids
        payload.patient_id = null
      } else {
        if (!selectedPatient) return
        payload.patient_id = selectedPatient.id
      }
      if (type.needs_supervisor && berichtForm.supervisor_id) {
        payload.supervisor_id = Number(berichtForm.supervisor_id)
      }
      await berichteService.create(payload)
      setShowBerichtForm(false)
      setBerichtForm({ bericht_type: '', supervisor_id: '', patient_ids: [] })
      loadBerichte()
      setSaveToast('success')
    } catch (error) {
      console.error('Create bericht error', error)
      setSaveToast('error')
    }
  }

  const handleSaveText = async () => {
    if (!selectedAntrag) return
    setIsSaving(true)
    try {
      const currentText = editorRef.current?.innerHTML || editorHtml || ''
      await antraegeService.update(selectedAntrag.id, {
        antrag_text: currentText
      })
      const updated = await antraegeService.get(selectedAntrag.id)
      setSelectedAntrag(updated.data)

      // Update list
      setAntraege(antraege.map(a => a.id === updated.data.id ? updated.data : a))
      setSaveToast('success')
      setHasChanges(false)
    } catch (error) {
      console.error('Save text error', error)
      setSaveToast('error')
    } finally {
      setIsSaving(false)
    }
  }

  const handleSaveBerichtText = async () => {
    if (!selectedBericht) return
    setIsSaving(true)
    try {
      const currentText = editorRef.current?.innerHTML || editorHtml || ''
      await berichteService.update(selectedBericht.id, { bericht_text: currentText })
      const updated = await berichteService.get(selectedBericht.id)
      setSelectedBericht(updated.data)
      setBerichte(berichte.map(b => b.id === updated.data.id ? updated.data : b))
      setSaveToast('success')
      setHasChanges(false)
    } catch (error) {
      console.error('Save bericht error', error)
      setSaveToast('error')
    } finally {
      setIsSaving(false)
    }
  }

  const handleUpdateStatus = async (status: string) => {
    if (!selectedAntrag) return
    setIsSaving(true)
    try {
      let granted_date = selectedAntrag.granted_date
      if (status === 'GRANTED' && !granted_date) {
        granted_date = new Date().toISOString().split('T')[0]
      }

      // Preserve current editor text so it isn't lost on re-fetch
      const currentText = editorRef.current?.innerHTML || ''
      await antraegeService.update(selectedAntrag.id, { status, granted_date, antrag_text: currentText })
      const updated = await antraegeService.get(selectedAntrag.id)
      setSelectedAntrag(updated.data)
      setAntraege(antraege.map(a => a.id === updated.data.id ? updated.data : a))
    } catch (error) {
      console.error('Update status error', error)
    } finally {
      setIsSaving(false)
    }
  }

  const handleDeleteAntrag = async (e: React.MouseEvent, antrag: Antrag) => {
    e.stopPropagation()
    const type = types.find(t => t.code === antrag.antrag_type)
    if (!confirm(`Antrag "${type?.label || antrag.antrag_type}" wirklich löschen?`)) return
    try {
      await antraegeService.delete(antrag.id)
      setAntraege(prev => prev.filter(a => a.id !== antrag.id))
    } catch (error) {
      console.error('Delete antrag error', error)
      alert('Löschen fehlgeschlagen.')
    }
  }

  const handleDeleteBericht = async (e: React.MouseEvent, bericht: Bericht) => {
    e.stopPropagation()
    if (!confirm(`Bericht "${berichtTypeLabel(bericht.bericht_type)}" wirklich löschen?`)) return
    try {
      await berichteService.delete(bericht.id)
      setBerichte(prev => prev.filter(b => b.id !== bericht.id))
    } catch (error) {
      console.error('Delete bericht error', error)
      alert('Löschen fehlgeschlagen.')
    }
  }

  const handleUpdateBerichtStatus = async (status: string) => {
    if (!selectedBericht) return
    setIsSaving(true)
    try {
      // Always persist the current editor text alongside the status change so
      // unsaved text edits are not silently discarded when the bericht is
      // re-fetched from the backend.
      const currentText = editorRef.current?.innerHTML || ''
      await berichteService.update(selectedBericht.id, { status, bericht_text: currentText })
      const updated = await berichteService.get(selectedBericht.id)
      setSelectedBericht(updated.data)
      setBerichte(berichte.map(b => b.id === updated.data.id ? updated.data : b))
    } catch (error) {
      console.error('Update bericht status error', error)
    } finally {
      setIsSaving(false)
    }
  }

  const execCommand = (command: string, value: string | undefined = undefined) => {
    document.execCommand(command, false, value)
    editorRef.current?.focus()
    setHasChanges(true)
  }

  const berichtTypeLabel = (code: string) => berichtTypes.find(t => t.code === code)?.label || code
  const statusLabel = (status: string) =>
    status === 'DRAFT' ? 'Entwurf' :
    status === 'SUBMITTED' ? 'Eingereicht' :
    status === 'GRANTED' ? 'Bewilligt' :
    status === 'IN_REVIEW' ? 'In Prüfung' :
    status === 'DONE' ? 'Fertig' :
    status === 'REJECTED' ? 'Abgelehnt' : status

  if (loading) return <div>Lade Anträge & Berichte...</div>

  // ---- Rich editor (shared markup for Antrag and Bericht) ------------------
  const renderEditor = (opts: {
    heading: string
    metaRows: React.ReactNode
    onSave: () => void
    onBack: () => void
    placeholder: string
  }) => {
    const handleBack = () => {
      if (hasChanges && !confirm('Ungespeicherte Änderungen verwerfen?')) return
      setHasChanges(false)
      opts.onBack()
    }

    return (
      <div className="page" style={{ position: 'absolute', inset: 0, background: 'var(--bg)', zIndex: 10, padding: '24px', overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
          <button className="btn" onClick={handleBack}>
            <ArrowLeft size={14} /> Zurück
          </button>
          <h1 style={{ margin: 0 }}>{opts.heading}</h1>
        </div>

        <div className="session-details-card">
          {opts.metaRows}
        </div>

        <div className="editor-card" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: '500px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
            <h2 style={{ margin: 0 }}>Editor</h2>
            <div className={`save-status ${isSaving ? 'saving' : saveToast ? saveToast : hasChanges ? 'unsaved' : 'saved'}`}>
              {isSaving && <><Loader2 size={13} className="spin" /> Speichert...</>}
              {!isSaving && saveToast === 'success' && !hasChanges && <><Check size={13} /> Gespeichert</>}
              {!isSaving && saveToast === 'error' && <><Circle size={13} fill="currentColor" /> Fehler beim Speichern</>}
              {!isSaving && !saveToast && !hasChanges && <><Check size={13} /> Gespeichert</>}
              {!isSaving && hasChanges && saveToast !== 'error' && <><span className="dot" /> Nicht gespeichert</>}
            </div>
          </div>

          <div className="rich-editor-container" style={{ border: 'none', borderRadius: 0 }}>
            <div className="editor-toolbar">
              <div className="toolbar-group">
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('bold') }} title="Fett"><b>B</b></button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('italic') }} title="Kursiv"><i>I</i></button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('underline') }} title="Unterstrichen"><u>U</u></button>
              </div>
              <div className="toolbar-separator"></div>
              <div className="toolbar-group">
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('insertUnorderedList') }} title="Aufzählung">•</button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('insertOrderedList') }} title="Nummerierung">1.</button>
              </div>
              <div className="toolbar-separator"></div>
              <div className="toolbar-group">
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('formatBlock', 'H2') }} title="Überschrift 2">H2</button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('formatBlock', 'H3') }} title="Überschrift 3">H3</button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('formatBlock', 'P') }} title="Normal">¶</button>
              </div>
            </div>

            {pendingAiEdit && (
              <div className="ai-edit-bar" style={{ background: 'var(--accent-soft)', padding: '10px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #c7d2fe' }}>
                <span style={{ fontSize: '13px', color: 'var(--accent)', fontWeight: 600 }}>
                  <Sparkles size={14} style={{ verticalAlign: -2 }} /> KI-Änderungsvorschlag – Markierungen im Editor prüfen
                </span>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button className="btn primary" onClick={acceptAiEdit}><Check size={14} /> Übernehmen</button>
                  <button className="btn" onClick={declineAiEdit}><X size={14} /> Ablehnen</button>
                </div>
              </div>
            )}

            <div
              id="antrag-editor-content"
              ref={editorRef}
              className={`editor-content-area ${pendingAiEdit ? 'ai-diff-pending' : ''}`}
              contentEditable={!pendingAiEdit}
              suppressContentEditableWarning
              onInput={() => setHasChanges(true)}
              data-placeholder={opts.placeholder}
            />
        </div>

        <div className="editor-actions" style={{ marginTop: '16px' }}>
          <button
            className="btn-save"
            onClick={opts.onSave}
            disabled={isSaving || !!pendingAiEdit}
          >
            <Save size={15} /> {isSaving ? 'Speichert...' : 'Speichern'}
          </button>
        </div>
      </div>
    </div>
  )
  }

  // If an Antrag editor is open
  if (selectedAntrag) {
    const patient = patients.find(p => p.id === selectedAntrag.patient_id)
    const type = types.find(t => t.code === selectedAntrag.antrag_type)
    return renderEditor({
      heading: 'Bericht bearbeiten',
      onBack: () => setSelectedAntrag(null),
      onSave: handleSaveText,
      placeholder: 'Schreibe hier den Bericht an den Gutachter...',
      metaRows: (
        <>
          <div className="detail-item">
            <span className="detail-label"><User size={13} style={{ verticalAlign: -2 }} /> Patient:</span> {patient?.pseudonym || 'Unbekannt'}
          </div>
          <div className="detail-item">
            <span className="detail-label"><FileText size={13} style={{ verticalAlign: -2 }} /> Typ:</span> {type?.label || selectedAntrag.antrag_type}
          </div>
          <div className="detail-item" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="detail-label">Status:</span>
            <select
              value={selectedAntrag.status}
              onChange={e => handleUpdateStatus(e.target.value)}
              className={`status-select status-${selectedAntrag.status.toLowerCase()}`}
              disabled={isSaving}
            >
              <option value="DRAFT">Entwurf</option>
              <option value="SUBMITTED">Eingereicht</option>
              <option value="GRANTED">Bewilligt</option>
              <option value="REJECTED">Abgelehnt</option>
            </select>
          </div>
        </>
      ),
    })
  }

  // If a Bericht editor is open
  if (selectedBericht) {
    const type = berichtTypes.find(t => t.code === selectedBericht.bericht_type)
    const supervisor = supervisors.find(s => s.id === selectedBericht.supervisor_id)
    const coveredNames = (selectedBericht.patient_ids || [])
      .map(id => patients.find(p => p.id === id)?.pseudonym).filter(Boolean).join(', ')
    const patient = selectedBericht.patient_id ? patients.find(p => p.id === selectedBericht.patient_id) : undefined
    return renderEditor({
      heading: `${type?.label || 'Bericht'} bearbeiten`,
      onBack: () => setSelectedBericht(null),
      onSave: handleSaveBerichtText,
      placeholder: 'Schreibe hier den Bericht... (KI-Assistent: „Erstelle einen Entwurf“)',
      metaRows: (
        <>
          <div className="detail-item">
            <span className="detail-label"><FileText size={13} style={{ verticalAlign: -2 }} /> Typ:</span> {type?.label || selectedBericht.bericht_type}
          </div>
          {type?.multi_patient ? (
            <div className="detail-item">
              <span className="detail-label"><Users size={13} style={{ verticalAlign: -2 }} /> Patient:innen:</span> {coveredNames || '—'}
            </div>
          ) : (
            <div className="detail-item">
              <span className="detail-label"><User size={13} style={{ verticalAlign: -2 }} /> Patient:</span> {patient?.pseudonym || 'Unbekannt'}
            </div>
          )}
          {type?.needs_supervisor && (
            <div className="detail-item">
              <span className="detail-label"><GraduationCap size={13} style={{ verticalAlign: -2 }} /> Supervisor:in:</span> {supervisor?.name || '— (keine zugeordnet)'}
            </div>
          )}
          <div className="detail-item" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="detail-label">Status:</span>
            <select
              value={selectedBericht.status}
              onChange={e => handleUpdateBerichtStatus(e.target.value)}
              className={`status-select status-${selectedBericht.status.toLowerCase()}`}
              disabled={isSaving}
            >
              <option value="DRAFT">Entwurf</option>
              <option value="IN_REVIEW">In Prüfung</option>
              <option value="SUBMITTED">Eingereicht</option>
              <option value="DONE">Fertig</option>
            </select>
          </div>
        </>
      ),
    })
  }

  const filteredAntraege = selectedPatient
    ? antraege.filter(a => a.patient_id === selectedPatient.id)
    : []

  // A Bericht belongs to the selected patient if it is their single-patient report
  // or a Großer Fallbericht that covers them.
  const filteredBerichte = selectedPatient
    ? berichte.filter(b => b.patient_id === selectedPatient.id || (b.patient_ids || []).includes(selectedPatient.id))
    : berichte.filter(b => b.bericht_type === 'GROSSER_FALL')

  // List view
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: '20px', height: '100%', alignItems: 'start' }}>
      {/* Patient Selector Sidebar */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', position: 'sticky', top: '16px' }}>
        <h3 className="ws-section-title">Patient:in</h3>
        {patients.length === 0 && (
          <p className="ws-empty">Keine Patienten gefunden.</p>
        )}
        <div className="ws-list" style={{ maxHeight: 'calc(100vh - 32px)' }}>
          {patients.map(p => (
            <button
              key={p.id}
              className={selectedPatient?.id === p.id ? 'active' : ''}
              onClick={() => setSelectedPatient(p)}
            >
              {p.pseudonym}
              {p.therapy_status === 'FINISHED' && <span title="Therapie abgeschlossen" style={{ marginLeft: 6 }}><CheckCircle2 size={13} style={{ verticalAlign: -2, color: 'var(--success)' }} /></span>}
            </button>
          ))}
        </div>
      </div>

      <div className="antraege-list-view" style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
        {/* Segmented control: Anträge | Berichte */}
        <div className="ws-tabs" style={{ marginBottom: 0 }}>
          <button className={`ws-tab ${docKind === 'antraege' ? 'active' : ''}`} onClick={() => setDocKind('antraege')}>Anträge</button>
          <button className={`ws-tab ${docKind === 'berichte' ? 'active' : ''}`} onClick={() => setDocKind('berichte')}>Berichte</button>
        </div>

        {docKind === 'antraege' && (
          !selectedPatient ? (
            <div className="ws-empty" style={{ marginTop: '40px', textAlign: 'center' }}>
              <ArrowLeft size={14} style={{ verticalAlign: -2 }} /> Patient:in auswählen
            </div>
          ) : (
            <>
              <div className="list-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3 style={{ margin: 0, fontSize: '15px' }}>Anträge · {selectedPatient.pseudonym}</h3>
                <button className="btn primary" onClick={() => setShowForm(true)}>
                  + Neuer Antrag
                </button>
              </div>

              <div className="antraege-grid">
                {filteredAntraege.length === 0 ? (
                  <div className="empty-state" style={{ gridColumn: '1 / -1', padding: '40px', textAlign: 'center', background: 'var(--surface-2)', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', color: 'var(--muted-2)' }}>
                    Keine Anträge für diesen Patienten vorhanden.
                  </div>
                ) : (
                  filteredAntraege.map(antrag => {
                    const type = types.find(t => t.code === antrag.antrag_type)
                    return (
                      <div key={antrag.id} className="antrag-card" onClick={() => {
                        setSelectedAntrag(antrag)
                        setEditorHtml(antrag.antrag_text || '')
                      }}>
                        <div className="card-header">
                          <span className="patient-name">{type?.label || antrag.antrag_type}</span>
                          <div className="card-header-actions">
                            <span className={`status-badge status-${antrag.status.toLowerCase()}`}>
                              {statusLabel(antrag.status)}
                            </span>
                            <button
                              className="antrag-card-delete"
                              onClick={e => handleDeleteAntrag(e, antrag)}
                              title="Antrag löschen"
                              aria-label="Antrag löschen"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                        <div className="card-body">
                          <div className="antrag-meta" style={{ marginTop: '4px' }}>
                            {antrag.session_count} Sitzungen
                            {antrag.granted_date && ` • Bewilligt am: ${antrag.granted_date}`}
                          </div>
                          {antrag.antrag_text && (
                            <div className="text-preview">
                              {antrag.antrag_text.replace(/<[^>]*>?/gm, '').substring(0, 100)}...
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </>
          )
        )}

        {docKind === 'berichte' && (
          <>
            <div className="list-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '15px' }}>
                Berichte{selectedPatient ? ` · ${selectedPatient.pseudonym}` : ' · Großer Fallbericht'}
              </h3>
              <button className="btn primary" onClick={() => {
                setBerichtForm({ bericht_type: '', supervisor_id: '', patient_ids: [] })
                setShowBerichtForm(true)
              }}>
                + Neuer Bericht
              </button>
            </div>

            <div className="antraege-grid">
              {filteredBerichte.length === 0 ? (
                <div className="empty-state" style={{ gridColumn: '1 / -1', padding: '40px', textAlign: 'center', background: 'var(--surface-2)', borderRadius: 'var(--radius)', border: '1px dashed var(--border-strong)', color: 'var(--muted-2)' }}>
                  {selectedPatient ? 'Keine Berichte für diesen Patienten vorhanden.' : 'Keine Großen Fallberichte vorhanden. Wähle links eine:n Patient:in für patientenbezogene Berichte.'}
                </div>
              ) : (
                filteredBerichte.map(bericht => (
                  <div key={bericht.id} className="antrag-card" onClick={() => {
                    setSelectedBericht(bericht)
                    setEditorHtml(bericht.bericht_text || '')
                  }}>
                    <div className="card-header">
                      <span className="patient-name">{berichtTypeLabel(bericht.bericht_type)}</span>
                      <div className="card-header-actions">
                        <span className={`status-badge status-${bericht.status.toLowerCase()}`}>
                          {statusLabel(bericht.status)}
                        </span>
                        <button
                          className="antrag-card-delete"
                          onClick={e => handleDeleteBericht(e, bericht)}
                          title="Bericht löschen"
                          aria-label="Bericht löschen"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    <div className="card-body">
                      {bericht.bericht_type === 'GROSSER_FALL' && (
                        <div className="antrag-meta" style={{ marginTop: '4px' }}>
                          {(bericht.patient_ids || []).length} Patient:innen
                        </div>
                      )}
                      {bericht.bericht_text ? (
                        <div className="text-preview">
                          {bericht.bericht_text.replace(/<[^>]*>?/gm, '').substring(0, 100)}...
                        </div>
                      ) : (
                        <div className="text-preview" style={{ fontStyle: 'italic', color: 'var(--muted-2)' }}>
                          Noch kein Text — im Editor mit dem KI-Assistenten einen Entwurf erstellen.
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {!selectedPatient && docKind === 'antraege' ? null : null}
      </div>

      {/* New Antrag Modal */}
      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '500px', padding: 0 }}>
            <div className="ws-modal-head"><h2>Neuer Antrag</h2></div>

            <form onSubmit={handleCreate} className="ws-modal-body">
              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label>Patient</label>
                <input disabled value={selectedPatient?.pseudonym || ''} className="ws-input" />
              </div>

              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label>Antragsart</label>
                <select
                  required
                  value={formData.antrag_type}
                  onChange={e => handleTypeChange(e.target.value)}
                  className="ws-select"
                >
                  <option value="">Art auswählen...</option>
                  {types.map(t => (
                    <option key={t.code} value={t.code}>{t.label}</option>
                  ))}
                </select>
              </div>

              <div className="form-group" style={{ marginBottom: '16px' }}>
                <label>Anzahl Sitzungen</label>
                <input
                  type="number"
                  required
                  value={formData.session_count}
                  onChange={e => setFormData({...formData, session_count: parseInt(e.target.value)})}
                  className="ws-input"
                />
              </div>

              <div className="form-group" style={{ marginBottom: '24px' }}>
                <label>Status</label>
                <select
                  value={formData.status}
                  onChange={e => setFormData({...formData, status: e.target.value})}
                  className="ws-select"
                >
                  <option value="DRAFT">Entwurf</option>
                  <option value="SUBMITTED">Eingereicht</option>
                  <option value="GRANTED">Bewilligt</option>
                  <option value="REJECTED">Abgelehnt</option>
                </select>
              </div>

              <div className="ws-modal-foot" style={{ margin: '0 -22px -20px', marginTop: '4px' }}>
                <button type="button" className="btn" onClick={() => setShowForm(false)}>Abbrechen</button>
                <button type="submit" className="btn primary">Erstellen</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* New Bericht Modal */}
      {showBerichtForm && (() => {
        const chosen = berichtTypes.find(t => t.code === berichtForm.bericht_type)
        return (
          <div className="modal-backdrop" onClick={() => setShowBerichtForm(false)}>
            <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '520px', padding: 0 }}>
              <div className="ws-modal-head"><h2>Neuer Bericht</h2></div>

              <form onSubmit={handleCreateBericht} className="ws-modal-body">
                <div className="form-group" style={{ marginBottom: '16px' }}>
                  <label>Berichtsart</label>
                  <select
                    required
                    value={berichtForm.bericht_type}
                    onChange={e => setBerichtForm({ ...berichtForm, bericht_type: e.target.value })}
                    className="ws-select"
                  >
                    <option value="">Art auswählen...</option>
                    {berichtTypes.map(t => (
                      <option key={t.code} value={t.code}>{t.label}</option>
                    ))}
                  </select>
                  {chosen && (
                    <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '6px' }}>{chosen.description}</div>
                  )}
                </div>

                {chosen && !chosen.multi_patient && (
                  <div className="form-group" style={{ marginBottom: '16px' }}>
                    <label>Patient</label>
                    <input disabled value={selectedPatient?.pseudonym || '— links Patient:in wählen'} className="ws-input" />
                  </div>
                )}

                {chosen?.multi_patient && (
                  <div className="form-group" style={{ marginBottom: '16px' }}>
                    <label>Patient:innen (bis zu 6)</label>
                    <div style={{ maxHeight: '180px', overflowY: 'auto', border: '1px solid var(--border-strong)', borderRadius: '8px', padding: '8px' }}>
                      {patients.map(p => {
                        const checked = berichtForm.patient_ids.includes(p.id)
                        return (
                          <label key={p.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 2px', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setBerichtForm(prev => {
                                  if (checked) return { ...prev, patient_ids: prev.patient_ids.filter(id => id !== p.id) }
                                  if (prev.patient_ids.length >= 6) return prev
                                  return { ...prev, patient_ids: [...prev.patient_ids, p.id] }
                                })
                              }}
                            />
                            {p.pseudonym}
                            {p.therapy_status === 'FINISHED' && <span title="Therapie abgeschlossen"><CheckCircle2 size={13} style={{ verticalAlign: -2, color: 'var(--success)' }} /></span>}
                          </label>
                        )
                      })}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '6px' }}>
                      {berichtForm.patient_ids.length}/6 ausgewählt
                    </div>
                  </div>
                )}

                {chosen?.needs_supervisor && (
                  <div className="form-group" style={{ marginBottom: '16px' }}>
                    <label>Supervisor:in</label>
                    <select
                      value={berichtForm.supervisor_id}
                      onChange={e => setBerichtForm({ ...berichtForm, supervisor_id: e.target.value })}
                      className="ws-select"
                    >
                      <option value="">— optional —</option>
                      {supervisors.map(s => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="ws-modal-foot" style={{ margin: '0 -22px -20px', marginTop: '4px' }}>
                  <button type="button" className="btn" onClick={() => setShowBerichtForm(false)}>Abbrechen</button>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={!chosen || (chosen.multi_patient ? berichtForm.patient_ids.length === 0 : !selectedPatient)}
                  >
                    Erstellen
                  </button>
                </div>
              </form>
            </div>
          </div>
        )
      })()}
    </div>
  )
}
