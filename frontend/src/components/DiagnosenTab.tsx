import { useState, useEffect, useRef, useCallback } from 'react'
import { ArrowLeft, Pencil, Plus, Sparkles, Square, Trash2, Check, X, Save, Loader2 } from 'lucide-react'
import { patientService, diagnoseService, aiService } from '../services/api'
import { useChatAssistant } from '../contexts/ChatAssistantContext'
import { buildDiffHtml } from '../utils/htmlDiff'

interface Diagnose {
  id: number
  patient_id: number
  icd10_code: string | null
  title: string
  description: string | null
  severity: string | null
  date_diagnosed: string | null
  is_active: boolean
}

const EMPTY_FORM = {
  icd10_code: '',
  title: '',
  description: '',
  severity: '',
  date_diagnosed: '',
  is_active: true,
}

const SEVERITY_OPTIONS = ['', 'leicht', 'mittelgradig', 'schwer', 'remittiert', 'unklar']

const SEV_COLORS: Record<string, { bg: string; color: string }> = {
  leicht:       { bg: 'var(--success-soft)', color: 'var(--success-text)' },
  mittelgradig: { bg: 'var(--warn-soft)', color: 'var(--warn-text)' },
  schwer:       { bg: 'var(--danger-soft)', color: 'var(--danger-text)' },
  remittiert:   { bg: '#e0e7ff', color: 'var(--accent-hover)' },
  unklar:       { bg: 'var(--surface-3)', color: 'var(--muted)' },
}

function SevBadge({ sev }: { sev: string | null }) {
  if (!sev) return null
  const c = SEV_COLORS[sev] || SEV_COLORS.unklar
  return (
    <span style={{ fontSize: '11px', padding: '2px 7px', borderRadius: '4px', background: c.bg, color: c.color, whiteSpace: 'nowrap' }}>
      {sev}
    </span>
  )
}

function stripHtml(html: string): string {
  const tmp = document.createElement('div')
  tmp.innerHTML = html
  return tmp.textContent || tmp.innerText || ''
}

export default function DiagnosenTab() {
  const [patients, setPatients] = useState<any[]>([])
  const [selectedPatient, setSelectedPatient] = useState<any | null>(null)
  const [diagnosen, setDiagnosen] = useState<Diagnose[]>([])
  const [loadingDiagnosen, setLoadingDiagnosen] = useState(false)

  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState({ ...EMPTY_FORM })
  const [saving, setSaving] = useState(false)
  const [hasChanges, setHasChanges] = useState(false)

  // AI assist
  const [aiText, setAiText] = useState('')
  const [aiLoading, setAiLoading] = useState(false)
  const [aiStatus, setAiStatus] = useState('')
  const [memoryMode, setMemoryMode] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const aiBoxRef = useRef<HTMLDivElement>(null)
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

  useEffect(() => {
    if (showForm && selectedPatient) {
      setChatContext({
        patientId: selectedPatient.id,
        patientName: selectedPatient.pseudonym,
        sessionId: undefined,
        protocolEditor: {
          getProtocolHtml,
          onEditProposal: handleAiEditProposal,
          hasPendingEdit: !!pendingAiEdit,
        },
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
  }, [showForm, selectedPatient, pendingAiEdit, getProtocolHtml, handleAiEditProposal, setChatContext, setIsOpen, setWindowMode, setChatMode])

  useEffect(() => {
    patientService.getPatients().then(r => setPatients(r.data)).catch(() => {})
  }, [])

  useEffect(() => {
    if (showForm && editorRef.current) {
      editorRef.current.innerHTML = form.description || ''
    }
  }, [showForm, editingId])

  useEffect(() => {
    if (aiBoxRef.current) aiBoxRef.current.scrollTop = aiBoxRef.current.scrollHeight
  }, [aiText])

  const loadDiagnosen = async (patientId: number) => {
    setLoadingDiagnosen(true)
    try {
      const res = await diagnoseService.list(patientId)
      setDiagnosen(res.data)
    } catch {
      setDiagnosen([])
    } finally {
      setLoadingDiagnosen(false)
    }
  }

  const handleSelectPatient = (patient: any) => {
    setSelectedPatient(patient)
    setShowForm(false)
    setEditingId(null)
    setForm({ ...EMPTY_FORM })
    setHasChanges(false)
    setAiText('')
    setAiError('')
    loadDiagnosen(patient.id)
  }

  const openCreate = () => {
    setEditingId(null)
    setForm({ ...EMPTY_FORM, date_diagnosed: new Date().toISOString().slice(0, 10) })
    setHasChanges(false)
    setShowForm(true)
  }

  const openEdit = (d: Diagnose) => {
    setEditingId(d.id)
    setForm({
      icd10_code: d.icd10_code || '',
      title: d.title,
      description: d.description || '',
      severity: d.severity || '',
      date_diagnosed: d.date_diagnosed || '',
      is_active: d.is_active,
    })
    setHasChanges(false)
    setShowForm(true)
  }

  const handleSave = async () => {
    if (!form.title.trim() || !selectedPatient) return
    setSaving(true)
    try {
      const currentDesc = editorRef.current?.innerHTML || form.description || null
      const payload = {
        patient_id: selectedPatient.id,
        icd10_code: form.icd10_code || null,
        title: form.title.trim(),
        description: currentDesc,
        severity: form.severity || null,
        date_diagnosed: form.date_diagnosed || null,
        is_active: form.is_active,
      }
      if (editingId !== null) {
        await diagnoseService.update(editingId, payload)
      } else {
        await diagnoseService.create(payload)
      }
      setShowForm(false)
      setForm({ ...EMPTY_FORM })
      setEditingId(null)
      setHasChanges(false)
      await loadDiagnosen(selectedPatient.id)
    } catch {
      alert('Fehler beim Speichern.')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Diagnose wirklich löschen?')) return
    try {
      await diagnoseService.delete(id)
      setDiagnosen(prev => prev.filter(d => d.id !== id))
      if (editingId === id) { setShowForm(false); setEditingId(null); setHasChanges(false) }
    } catch {
      alert('Fehler beim Löschen.')
    }
  }

  const execCommand = (command: string, value: string | undefined = undefined) => {
    document.execCommand(command, false, value)
    const editor = document.getElementById('diagnose-editor-content')
    if (editor) {
      editor.focus()
    }
    setHasChanges(true)
  }

  const [aiError, setAiError] = useState('')

  const handleAiAnalyse = useCallback(async () => {
    if (!selectedPatient || aiLoading) return
    setAiText('')
    setAiError('')
    setAiStatus('')
    setAiLoading(true)

    // Summary-first: the patient's AI clinical summary + active diagnoses are
    // injected server-side via patient_id. The assistant pulls the detailed
    // protocols on demand through its tools (get_patient_protocols /
    // search_protocols) — no need to dump every protocol into the prompt.
    const existingDiagnosenHint = diagnosen.length > 0
      ? `\n\nBereits dokumentierte Diagnosen (prüfe, ob noch zutreffend; ergänze fehlende):\n${diagnosen.map(d => `- ${d.icd10_code ? d.icd10_code + ' ' : ''}${d.title}`).join('\n')}`
      : ''

    const message =
      `Analysiere den Fall von ${selectedPatient.pseudonym} und schlage passende ICD-10-Diagnosen vor. ` +
      `Stütze dich auf die klinische Zusammenfassung im Kontext. Wenn du für eine sichere ` +
      `Diagnosestellung mehr Detail brauchst (konkrete Symptome, Verlauf, Exploration), ` +
      `rufe die Sitzungsprotokolle über die verfügbaren Tools ab und belege deine Vorschläge damit.` +
      existingDiagnosenHint

    const ctrl = new AbortController()
    abortRef.current = ctrl

    try {
      await aiService.assistantStream(
        message,
        [],
        selectedPatient.id,
        [],
        {
          onToken: (t) => { setAiStatus(''); setAiText(prev => prev + t) },
          onTool: (label) => setAiStatus(label),
          onDone: () => { setAiLoading(false); setAiStatus(''); abortRef.current = null },
          onError: (msg) => { setAiError(msg); setAiLoading(false); setAiStatus(''); abortRef.current = null },
        },
        ctrl.signal,
        'diagnose_assist',
      )
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        setAiError(`Verbindungsfehler: ${e?.message || 'Unbekannt'}`)
      }
      setAiLoading(false)
      setAiStatus('')
      abortRef.current = null
    }
  }, [selectedPatient, aiLoading, diagnosen])

  const handleAbortAi = () => {
    abortRef.current?.abort()
    abortRef.current = null
    setAiLoading(false)
    setAiStatus('')
  }

  return (
    <>
    {showForm && (
      <div className="page" style={{ position: 'absolute', inset: 0, background: 'var(--bg)', zIndex: 10, padding: '24px', overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
          <button className="btn" onClick={() => {
            if (hasChanges && !confirm('Ungespeicherte Änderungen verwerfen?')) return
            setShowForm(false); setEditingId(null); setForm({ ...EMPTY_FORM }); setHasChanges(false)
          }}>
            <ArrowLeft size={14} /> Zurück
          </button>
          <h1 style={{ margin: 0 }}>{editingId !== null ? 'Diagnose bearbeiten' : 'Neue Diagnose'}</h1>
        </div>

        <div className="ws-card" style={{ marginBottom: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: '10px 12px', alignItems: 'center' }}>
            <div className="ws-field">
              <label>ICD-10-Code</label>
              <input className="ws-input" value={form.icd10_code} onChange={e => { setForm(f => ({ ...f, icd10_code: e.target.value })); setHasChanges(true) }}
                placeholder="z.B. F32.1" />
            </div>
            <div className="ws-field">
              <label>Bezeichnung *</label>
              <input className="ws-input" value={form.title} onChange={e => { setForm(f => ({ ...f, title: e.target.value })); setHasChanges(true) }}
                placeholder="Diagnose-Titel" />
            </div>
            <div className="ws-field">
              <label>Schweregrad</label>
              <select className="ws-select" value={form.severity} onChange={e => { setForm(f => ({ ...f, severity: e.target.value })); setHasChanges(true) }}>
                {SEVERITY_OPTIONS.map(s => <option key={s} value={s}>{s || '– keiner –'}</option>)}
              </select>
            </div>
            <div className="ws-field">
              <label>Datum</label>
              <input className="ws-input" type="date" value={form.date_diagnosed} onChange={e => { setForm(f => ({ ...f, date_diagnosed: e.target.value })); setHasChanges(true) }} />
            </div>
            <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px' }}>
              <input type="checkbox" id="is_active" checked={form.is_active} onChange={e => { setForm(f => ({ ...f, is_active: e.target.checked })); setHasChanges(true) }} />
              <label htmlFor="is_active" style={{ fontSize: '13px', color: 'var(--text-3)', cursor: 'pointer' }}>Aktive Diagnose</label>
            </div>
          </div>
        </div>

        <div className="editor-card" style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: '400px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
            <h2 style={{ margin: 0, fontSize: '15px' }}>Beschreibung / Begründung</h2>
            <div className={`save-status ${saving ? 'saving' : hasChanges ? 'unsaved' : 'saved'}`}>
              {saving && <><Loader2 size={13} className="spin" /> Speichert...</>}
              {!saving && !hasChanges && <><Check size={13} /> Gespeichert</>}
              {!saving && hasChanges && <><span className="dot" /> Nicht gespeichert</>}
            </div>
          </div>

          <div className="rich-editor-container" style={{ border: 'none', borderRadius: 0, flex: 1, display: 'flex', flexDirection: 'column' }}>
            <div className="editor-toolbar" style={{ borderBottom: '1px solid var(--border)', padding: '8px 16px', display: 'flex', gap: '8px', background: 'var(--surface-2)' }}>
              <div className="toolbar-group" style={{ display: 'flex', gap: '4px' }}>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('bold') }} title="Fett"><b>B</b></button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('italic') }} title="Kursiv"><i>I</i></button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('underline') }} title="Unterstrichen"><u>U</u></button>
              </div>
              <div className="toolbar-separator" style={{ width: '1px', background: 'var(--border-strong)' }}></div>
              <div className="toolbar-group" style={{ display: 'flex', gap: '4px' }}>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('insertUnorderedList') }} title="Aufzählung">•</button>
                <button className="toolbar-btn" onMouseDown={(e) => { e.preventDefault(); execCommand('insertOrderedList') }} title="Nummerierung">1.</button>
              </div>
              <div className="toolbar-separator" style={{ width: '1px', background: 'var(--border-strong)' }}></div>
              <div className="toolbar-group" style={{ display: 'flex', gap: '4px' }}>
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
              id="diagnose-editor-content"
              ref={editorRef}
              className={`editor-content-area ${pendingAiEdit ? 'ai-diff-pending' : ''}`}
              style={{ flex: 1, padding: '16px', outline: 'none', overflowY: 'auto', minHeight: '250px' }}
              contentEditable={!pendingAiEdit}
              suppressContentEditableWarning
              onInput={() => setHasChanges(true)}
              data-placeholder="Klinische Begründung, Symptome, Verlauf..."
            />
          </div>
          
          <div className="editor-actions" style={{ padding: '16px', borderTop: '1px solid var(--border)', background: 'var(--surface-2)' }}>
            <button 
              className="btn-save" 
              onClick={handleSave}
              disabled={!form.title.trim() || saving || !!pendingAiEdit}
            >
              <Save size={15} /> {saving ? 'Speichert...' : editingId !== null ? 'Diagnose speichern' : 'Diagnose erstellen'}
            </button>
          </div>
        </div>
      </div>
    )}

    <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr 340px', gap: '20px', height: '100%', alignItems: 'start', visibility: showForm ? 'hidden' : 'visible' }}>

      {/* Column 1: Patient selector — sticky so it stays visible while the list scrolls; scrolls internally only if it's taller than the viewport */}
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
              onClick={() => handleSelectPatient(p)}
            >
              {p.pseudonym}
            </button>
          ))}
        </div>
      </div>

      {/* Column 2: Diagnosen list + form */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
        {!selectedPatient ? (
          <div className="ws-empty" style={{ marginTop: '40px', textAlign: 'center' }}>
            <ArrowLeft size={14} style={{ verticalAlign: -2 }} /> Patient:in auswählen
          </div>
        ) : (
          <>
            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '15px' }}>
                Diagnosen · {selectedPatient.pseudonym}
                <span style={{ marginLeft: '8px', fontSize: '12px', color: 'var(--muted-2)', fontWeight: 'normal' }}>
                  ({diagnosen.length})
                </span>
              </h3>
              <button className="btn primary" onClick={openCreate}>
                <Plus size={14} /> Neue Diagnose
              </button>
            </div>

            {/* Diagnosen list */}
            {loadingDiagnosen ? (
              <p style={{ color: 'var(--muted-2)', fontSize: '13px' }}>Lade…</p>
            ) : diagnosen.length === 0 && !showForm ? (
              <p style={{ color: 'var(--muted-2)', fontSize: '13px', fontStyle: 'italic' }}>
                Noch keine Diagnosen für diesen Patienten.
              </p>
            ) : null}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', overflowY: 'auto', maxHeight: showForm ? '200px' : '50vh' }}>
              {diagnosen.map(d => (
                <div key={d.id} className="ws-card" style={{
                  padding: '12px 14px',
                  borderColor: editingId === d.id ? 'var(--accent)' : undefined,
                  background: editingId === d.id ? 'var(--accent-soft)' : undefined,
                  opacity: d.is_active ? 1 : 0.6,
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '4px' }}>
                        {d.icd10_code && (
                          <span className="ws-code">{d.icd10_code}</span>
                        )}
                        <span style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text)' }}>{d.title}</span>
                        <SevBadge sev={d.severity} />
                        {!d.is_active && <span style={{ fontSize: '11px', color: 'var(--muted-2)', fontStyle: 'italic' }}>inaktiv</span>}
                      </div>
                      {d.description && (
                        <p style={{ margin: 0, fontSize: '12px', color: 'var(--muted)', lineHeight: 1.5 }}>{stripHtml(d.description)}</p>
                      )}
                      {d.date_diagnosed && (
                        <p style={{ margin: '4px 0 0', fontSize: '11px', color: 'var(--muted-2)' }}>Diagnostiziert: {d.date_diagnosed}</p>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                      <button className="btn icon" onClick={() => openEdit(d)} title="Bearbeiten">
                        <Pencil size={14} />
                      </button>
                      <button className="btn icon danger" onClick={() => handleDelete(d.id)} title="Löschen">
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>

          </>
        )}
      </div>

      {/* Column 3: AI assist */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 className="ws-section-title" style={{ margin: 0 }}>KI-Analyse</h3>
          {selectedPatient && (
            <div style={{ display: 'flex', gap: '6px' }}>
              {aiLoading ? (
                <button className="btn danger" onClick={handleAbortAi}>
                  <Square size={13} fill="currentColor" /> Stopp
                </button>
              ) : (
                <button className="btn ai" onClick={handleAiAnalyse}>
                  <Sparkles size={14} /> Protokolle analysieren
                </button>
              )}
            </div>
          )}
        </div>

        {!selectedPatient ? (
          <p className="ws-empty">Patient:in wählen, dann Protokolle analysieren lassen.</p>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: '12px', color: 'var(--muted-2)', lineHeight: 1.5 }}>
              Die KI nutzt die klinische Zusammenfassung von <strong>{selectedPatient.pseudonym}</strong> und ruft bei Bedarf einzelne Protokolle ab, um passende ICD-10 Diagnosen vorzuschlagen.
            </p>
            {aiError && (
              <div className="ws-note danger">{aiError}</div>
            )}
            <div
              ref={aiBoxRef}
              className={`ws-output ${aiLoading ? 'busy' : ''}`}
              style={{ flex: 1, minHeight: '300px', maxHeight: 'calc(100vh - 340px)' }}
            >
              {aiText || (
                <span className="placeholder">
                  {aiLoading ? (aiStatus || 'Analysiere Fall…') : 'Noch keine Analyse. Klicke auf „Protokolle analysieren".'}
                </span>
              )}
            </div>

            {aiText && !aiLoading && (
              <button 
                onClick={() => {
                  const newDesc = (form.description || '') + (form.description ? '<br><br>' : '') + aiText.replace(/\n/g, '<br>')
                  setForm(f => ({ ...f, description: newDesc }))
                  if (editorRef.current) {
                    editorRef.current.innerHTML = newDesc
                  }
                  if (!showForm) {
                    setEditingId(null)
                    setShowForm(true)
                  }
                }}
                className="btn primary"
                style={{ marginTop: '8px', width: '100%', justifyContent: 'center' }}
              >
                In Diagnose übernehmen
              </button>
            )}
          </>
        )}
      </div>
    </div>
    </>
  )
}

