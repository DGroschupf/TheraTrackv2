import { useEffect, useState } from 'react'
import {
  supervisionService,
  type PrepData, type PrepPatient, type PrepSessionSource, type Highlight, type SupervisionTodo,
} from '../services/api'
import ArtifactDock, { type Artifact } from './ArtifactDock'
import ArtifactPane, { type ArtifactContent } from './ArtifactPane'
import {
  FileText, Video, Sparkles, Trash2,
  ArrowUp, ArrowDown, Highlighter, Plus, ListTodo,
} from 'lucide-react'

function sessionLabel(s: PrepSessionSource): string {
  return [s.type, s.date].filter(Boolean).join(' · ')
}

/** Everything of one patient that can be opened, in dock order (newest first). */
function artifactsOf(pt: PrepPatient, highlighted: Set<string>): Artifact[] {
  const items: Artifact[] = []
  pt.sessions.forEach(s => {
    const label = sessionLabel(s)
    if (s.protocol?.text) {
      items.push({
        key: `p-${s.protocol.id}`, kind: 'protocol', refId: s.protocol.id, sessionId: s.id,
        caption: s.epm, title: [label, s.protocol.title].filter(Boolean).join(' — '),
        hasHighlight: highlighted.has(`protocol-${s.protocol.id}`),
      })
    }
    s.recordings.forEach(r => items.push({
      key: `r-${r.id}`, kind: r.media_type === 'video' ? 'video' : 'audio', refId: r.id, sessionId: s.id,
      caption: s.epm,
      title: [label, r.original_filename || (r.media_type === 'video' ? 'Video' : 'Aufnahme')].join(' — '),
      hasHighlight: highlighted.has(`recording-${r.id}`),
    }))
    s.attachments.forEach(a => items.push({
      key: `a-${a.id}`, kind: 'attachment', refId: a.id, sessionId: s.id,
      caption: s.epm, title: [label, a.filename].join(' — '),
    }))
  })
  return items
}

function contentOf(item: Artifact, s: PrepSessionSource): ArtifactContent {
  if (item.kind === 'protocol') return { text: s.protocol?.text }
  if (item.kind === 'attachment') return { filename: s.attachments.find(a => a.id === item.refId)?.filename }
  return { transcript: s.recordings.find(r => r.id === item.refId)?.transcript }
}

function fmtTime(sec: number): string {
  if (!isFinite(sec)) return '0:00'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

interface Props {
  sessionId: number
  onHighlightsChange?: (count: number) => void
}

export default function PreparationBoard({ sessionId, onHighlightsChange }: Props) {
  const [prep, setPrep] = useState<PrepData | null>(null)
  const [highlights, setHighlights] = useState<Highlight[]>([])
  const [todos, setTodos] = useState<SupervisionTodo[]>([])
  const [loading, setLoading] = useState(true)
  const [aiLoading, setAiLoading] = useState(false)
  const [newTodo, setNewTodo] = useState('')
  /** open artifact per patient — the dock keeps its selection while you work */
  const [openKey, setOpenKey] = useState<Record<number, string>>({})

  const reloadHighlights = async () => {
    const { data } = await supervisionService.listHighlights(sessionId)
    setHighlights(data)
    onHighlightsChange?.(data.length)
  }

  useEffect(() => {
    let alive = true
    ;(async () => {
      setLoading(true)
      try {
        const [p, h, t] = await Promise.all([
          supervisionService.getPrep(sessionId),
          supervisionService.listHighlights(sessionId),
          supervisionService.listTodos(sessionId),
        ])
        if (!alive) return
        setPrep(p.data)
        setHighlights(h.data)
        setTodos(t.data)
        onHighlightsChange?.(h.data.length)
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [sessionId])

  const addHighlight = async (data: Partial<Highlight> & { source_type: string }) => {
    await supervisionService.createHighlight(sessionId, data)
    await reloadHighlights()
  }

  const markProtocolSelection = (patientId: number, srcSessionId: number, protocolId: number) => {
    const sel = window.getSelection()?.toString().trim()
    if (!sel) { alert('Bitte zuerst Text im Protokoll markieren.'); return }
    addHighlight({
      source_type: 'protocol', patient_id: patientId, source_session_id: srcSessionId,
      source_protocol_id: protocolId, text_quote: sel,
      label: sel.length > 60 ? sel.slice(0, 60) + '…' : sel,
    })
  }

  const markMedia = (patientId: number, srcSessionId: number, recordingId: number,
                     kind: 'audio' | 'video', t: number) => {
    const noun = kind === 'video' ? 'Video' : 'Audio'
    const label = window.prompt(`${noun}-Stelle bei ${fmtTime(t)} markieren — Titel:`, `${noun} @ ${fmtTime(t)}`)
    if (label === null) return
    addHighlight({
      source_type: 'recording', patient_id: patientId, source_session_id: srcSessionId,
      source_recording_id: recordingId, start_seconds: t, label: label || `${noun} @ ${fmtTime(t)}`,
    })
  }

  const runAiSuggest = async () => {
    setAiLoading(true)
    try {
      const { data } = await supervisionService.suggestHighlights(sessionId)
      for (const s of data.suggestions) {
        await supervisionService.createHighlight(sessionId, {
          source_type: 'note', label: s.label, note: s.note,
        })
      }
      await reloadHighlights()
    } catch {
      alert('KI-Vorschläge derzeit nicht verfügbar.')
    } finally {
      setAiLoading(false)
    }
  }

  const move = async (h: Highlight, dir: -1 | 1) => {
    const idx = highlights.findIndex(x => x.id === h.id)
    const swap = highlights[idx + dir]
    if (!swap) return
    await Promise.all([
      supervisionService.updateHighlight(h.id, { order_index: swap.order_index }),
      supervisionService.updateHighlight(swap.id, { order_index: h.order_index }),
    ])
    await reloadHighlights()
  }

  const deleteHl = async (id: number) => {
    await supervisionService.deleteHighlight(id)
    await reloadHighlights()
  }
  const editNote = async (h: Highlight, note: string) => {
    setHighlights(hs => hs.map(x => x.id === h.id ? { ...x, note } : x))
  }
  const saveNote = async (h: Highlight) => {
    await supervisionService.updateHighlight(h.id, { note: h.note || '' })
  }

  // todos
  const addTodo = async () => {
    if (!newTodo.trim()) return
    const { data } = await supervisionService.createTodo(sessionId, { text: newTodo.trim() })
    setTodos(t => [...t, data]); setNewTodo('')
  }
  const toggleTodo = async (t: SupervisionTodo) => {
    const { data } = await supervisionService.updateTodo(t.id, { done: !t.done })
    setTodos(ts => ts.map(x => x.id === t.id ? data : x))
  }
  const delTodo = async (id: number) => {
    await supervisionService.deleteTodo(id)
    setTodos(ts => ts.filter(x => x.id !== id))
  }

  if (loading) return <div className="ws-loading">Lade Vorbereitungsdaten…</div>
  if (!prep) return <div className="ws-loading">Keine Daten.</div>

  // which artifacts already carry a highlight — the dot under the dock icon
  const highlightedRefs = new Set<string>()
  highlights.forEach(h => {
    if (h.source_protocol_id) highlightedRefs.add(`protocol-${h.source_protocol_id}`)
    if (h.source_recording_id) highlightedRefs.add(`recording-${h.source_recording_id}`)
  })

  return (
    <div className="prep-board">
      {/* LEFT: source data */}
      <div className="prep-source">
        {prep.patients.length === 0 && (
          <div className="ws-card"><p className="prep-empty">Dieser Sitzung sind keine Patient:innen zugeordnet. Ordne Patient:innen in der Sitzungsverwaltung zu.</p></div>
        )}
        {prep.patients.map(pt => {
          const items = artifactsOf(pt, highlightedRefs)
          const activeKey = openKey[pt.patient_id] ?? items[0]?.key
          const active = items.find(i => i.key === activeKey)
          const activeSession = active ? pt.sessions.find(s => s.id === active.sessionId) : undefined
          return (
          <div className="prep-patient" key={pt.patient_id}>
            <div className="prep-patient-head">
              <h3>{pt.pseudonym}</h3>
              <div className="delta">
                {prep.is_supervision
                  ? (pt.cutoff_date ? `Sitzungen seit letzter Supervision (${pt.cutoff_date})` : 'Alle bisherigen Sitzungen (keine frühere Supervision)')
                  : 'Gesamte Behandlungshistorie'}
                {' · '}{pt.sessions.length} Sitzung(en)
              </div>
              {pt.diagnoses.length > 0 && (
                <div className="prep-diag">Diagnosen: {pt.diagnoses.map(d => [d.icd10_code, d.title].filter(Boolean).join(' ')).join(', ')}</div>
              )}
            </div>
            {items.length === 0 ? (
              <div className="prep-empty">Keine Protokolle oder Aufnahmen im Zeitraum.</div>
            ) : (
              <div className="prep-stage">
                <ArtifactDock items={items} orientation="vertical" activeKey={activeKey}
                  onOpen={it => setOpenKey(m => ({ ...m, [pt.patient_id]: it.key }))} />
                {active && activeSession && (
                  <ArtifactPane
                    item={active}
                    content={contentOf(active, activeSession)}
                    sessionLabel={sessionLabel(activeSession)}
                    onMarkSelection={active.kind === 'protocol'
                      ? () => markProtocolSelection(pt.patient_id, activeSession.id, active.refId)
                      : undefined}
                    onMarkTime={active.kind === 'audio' || active.kind === 'video'
                      ? t => markMedia(pt.patient_id, activeSession.id, active.refId,
                          active.kind === 'video' ? 'video' : 'audio', t)
                      : undefined}
                  />
                )}
              </div>
            )}
          </div>
          )
        })}
      </div>

      {/* RIGHT: highlight script + todos */}
      <div className="prep-script">
        <div className="panel" style={{ marginBottom: 16 }}>
          <h3><Highlighter size={16} /> Highlight-Skript</h3>
          <p className="hint">Markiertes Material für die Sitzung. In der Sitzung siehst du nur diese Punkte.</p>
          <button className="btn primary" style={{ width: '100%', justifyContent: 'center', marginBottom: 12 }}
            onClick={runAiSuggest} disabled={aiLoading}>
            <Sparkles size={14} /> {aiLoading ? 'KI analysiert…' : 'KI: Highlights vorschlagen'}
          </button>
          {highlights.length === 0 && <p className="prep-empty" style={{ padding: 0 }}>Noch keine Highlights markiert.</p>}
          {highlights.map((h, i) => (
            <div className="hl" key={h.id}>
              <div className="hl-origin">
                {h.patient_pseudonym && <span className="hl-pat">{h.patient_pseudonym}</span>}
                {(h.source_session_type || h.source_session_date) && (
                  <span className="hl-sess">
                    {[h.source_session_type, h.source_session_date].filter(Boolean).join(' · ')}
                  </span>
                )}
              </div>
              <div className="hl-label">{h.label || h.text_quote || 'Highlight'}</div>
              {h.text_quote && h.text_quote !== h.label && <div className="hl-quote">„{h.text_quote}“</div>}
              <div className="hl-src">
                {h.source_type === 'recording' && <><Video size={11} /> Aufnahme {h.start_seconds != null ? `@ ${fmtTime(h.start_seconds)}` : ''}</>}
                {h.source_type === 'protocol' && <><FileText size={11} /> Protokoll</>}
                {h.source_type === 'note' && <><Sparkles size={11} /> Notiz/KI</>}
              </div>
              <input className="ws-input hl-note-input" placeholder="Notiz…" value={h.note || ''}
                onChange={e => editNote(h, e.target.value)} onBlur={() => saveNote(h)} />
              <div className="hl-actions">
                <button className="btn sm" disabled={i === 0} onClick={() => move(h, -1)}><ArrowUp size={12} /></button>
                <button className="btn sm" disabled={i === highlights.length - 1} onClick={() => move(h, 1)}><ArrowDown size={12} /></button>
                <button className="btn sm danger" style={{ marginLeft: 'auto' }} onClick={() => deleteHl(h.id)}><Trash2 size={12} /></button>
              </div>
            </div>
          ))}
        </div>

        <div className="panel">
          <h3><ListTodo size={16} /> To-do / Agenda</h3>
          {todos.map(t => (
            <div className={`todo-row ${t.done ? 'done' : ''}`} key={t.id}>
              <input type="checkbox" checked={t.done} onChange={() => toggleTodo(t)} id={`todo-${t.id}`} />
              <label htmlFor={`todo-${t.id}`}>{t.text}</label>
              <button className="btn sm danger" onClick={() => delTodo(t.id)}><Trash2 size={12} /></button>
            </div>
          ))}
          <div className="todo-add">
            <input className="ws-input" placeholder="Neuer Punkt…" value={newTodo}
              onChange={e => setNewTodo(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') addTodo() }} />
            <button className="btn" onClick={addTodo}><Plus size={14} /></button>
          </div>
        </div>
      </div>
    </div>
  )
}
