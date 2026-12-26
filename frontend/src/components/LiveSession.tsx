import { useEffect, useRef, useState } from 'react'
import {
  supervisionService, sessionService, protocolService, recordingService,
  type Highlight, type SupervisionTodo,
} from '../services/api'
import { Mic, Video, Square, Sparkles, CheckCircle2, Save, FileText, Highlighter, Loader2 } from 'lucide-react'

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${s.toString().padStart(2, '0')}`
}

interface Props {
  sessionId: number
  onFinished?: () => void
}

export default function LiveSession({ sessionId, onFinished }: Props) {
  const [highlights, setHighlights] = useState<Highlight[]>([])
  const [doneIds, setDoneIds] = useState<Set<number>>(new Set())  // abgearbeitet, nur für die laufende Sitzung
  const [todos, setTodos] = useState<SupervisionTodo[]>([])
  const [notes, setNotes] = useState('')
  const [recording, setRecording] = useState(false)
  const [captureKind, setCaptureKind] = useState<'audio' | 'video'>('audio')
  const [elapsed, setElapsed] = useState(0)
  const [uploading, setUploading] = useState(false)
  const [recStatus, setRecStatus] = useState<string | null>(null)
  const [phase, setPhase] = useState<'live' | 'summary'>('live')
  const [summary, setSummary] = useState('')
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [saving, setSaving] = useState(false)

  const mediaRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<number | null>(null)
  const notesSaveRef = useRef<number | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    ;(async () => {
      const [h, t, s] = await Promise.all([
        supervisionService.listHighlights(sessionId),
        supervisionService.listTodos(sessionId),
        sessionService.getSession(sessionId),
      ])
      setHighlights(h.data); setTodos(t.data)
      setNotes(s.data.session_notes || '')
    })()
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current)
      streamRef.current?.getTracks().forEach(t => t.stop())
    }
  }, [sessionId])

  // debounced autosave of notes
  const onNotesChange = (v: string) => {
    setNotes(v)
    if (notesSaveRef.current) window.clearTimeout(notesSaveRef.current)
    notesSaveRef.current = window.setTimeout(() => {
      sessionService.updateSession(sessionId, { session_notes: v }).catch(() => {})
    }, 800)
  }

  const pickMime = (kind: 'audio' | 'video'): string => {
    const candidates = kind === 'video'
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
      : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
    for (const c of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c
    }
    return kind === 'video' ? 'video/webm' : 'audio/webm'
  }

  const startRec = async (kind: 'audio' | 'video') => {
    try {
      const constraints: MediaStreamConstraints = kind === 'video'
        ? { audio: true, video: { width: { ideal: 1280 }, height: { ideal: 720 } } }
        : { audio: true }
      const stream = await navigator.mediaDevices.getUserMedia(constraints)
      streamRef.current = stream
      setCaptureKind(kind)
      if (kind === 'video' && videoPreviewRef.current) {
        videoPreviewRef.current.srcObject = stream
        videoPreviewRef.current.play().catch(() => {})
      }
      const mimeType = pickMime(kind)
      const ext = mimeType.includes('mp4') ? 'mp4' : 'webm'
      const mr = new MediaRecorder(stream, { mimeType })
      chunksRef.current = []
      mr.ondataavailable = e => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      mr.onstop = async () => {
        stream.getTracks().forEach(t => t.stop())
        streamRef.current = null
        if (videoPreviewRef.current) videoPreviewRef.current.srcObject = null
        const blob = new Blob(chunksRef.current, { type: mimeType })
        const file = new File([blob], `sitzung-${sessionId}-${Date.now()}.${ext}`, { type: mimeType })
        setUploading(true)
        setRecStatus(kind === 'video' ? 'Lade Video hoch…' : 'Lade Aufnahme hoch & transkribiere…')
        try {
          await recordingService.upload(file, sessionId, kind)
          setRecStatus(kind === 'video'
            ? 'Video gespeichert. Verfügbar in der Vorbereitung zum Markieren.'
            : 'Aufnahme gespeichert. Transkription läuft im Hintergrund.')
        } catch {
          setRecStatus('Upload fehlgeschlagen.')
        } finally {
          setUploading(false)
        }
      }
      mr.start()
      mediaRef.current = mr
      setRecording(true); setElapsed(0)
      timerRef.current = window.setInterval(() => setElapsed(e => e + 1), 1000)
    } catch {
      setRecStatus(kind === 'video'
        ? 'Kein Kamerazugriff. Bitte Berechtigung erteilen.'
        : 'Kein Mikrofonzugriff. Bitte Berechtigung erteilen.')
    }
  }

  const stopRec = () => {
    mediaRef.current?.stop()
    setRecording(false)
    if (timerRef.current) window.clearInterval(timerRef.current)
  }

  const toggleDone = (id: number) => {
    setDoneIds(prev => {
      const n = new Set(prev)
      n.has(id) ? n.delete(id) : n.add(id)
      return n
    })
  }

  const toggleTodo = async (t: SupervisionTodo) => {
    const { data } = await supervisionService.updateTodo(t.id, { done: !t.done })
    setTodos(ts => ts.map(x => x.id === t.id ? data : x))
  }

  const finish = async () => {
    if (recording) stopRec()
    setPhase('summary'); setSummaryLoading(true)
    // persist notes immediately
    await sessionService.updateSession(sessionId, { session_notes: notes }).catch(() => {})
    try {
      const { data } = await supervisionService.generateSummary(sessionId, notes)
      setSummary(data.summary)
    } catch {
      setSummary(notes) // fall back to raw notes if AI unavailable
    } finally {
      setSummaryLoading(false)
    }
  }

  const saveSummary = async () => {
    setSaving(true)
    try {
      await protocolService.createOrUpdateProtocol(sessionId, { protocol_text: summary })
      onFinished?.()
    } finally {
      setSaving(false)
    }
  }

  if (phase === 'summary') {
    return (
      <div>
        <h2 style={{ fontSize: 18, display: 'flex', alignItems: 'center', gap: 8 }}>
          <CheckCircle2 size={20} color="#059669" /> Zusammenfassung
        </h2>
        <p className="ws-sub">Aus deinen Notizen und Highlights erstellt. Bearbeite frei und speichere ins Protokoll.</p>
        {summaryLoading ? (
          <div className="ws-loading"><Loader2 className="spin" size={18} /> Erstelle Zusammenfassung…</div>
        ) : (
          <>
            <textarea className="ws-textarea" style={{ minHeight: 320 }} value={summary}
              onChange={e => setSummary(e.target.value)} />
            <div className="live-finish-bar">
              <button className="btn" onClick={() => setPhase('live')}>Zurück</button>
              <button className="btn primary" onClick={saveSummary} disabled={saving}>
                <Save size={14} /> {saving ? 'Speichere…' : 'Ins Protokoll speichern'}
              </button>
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="live-grid">
      {/* MAIN: the highlight script — what the session is actually about */}
      <div className="live-main">
        <div className="ws-card live-hl-card">
          <h3><Highlighter size={16} style={{ verticalAlign: -3 }} /> Highlights
            {highlights.length > 0 && <span className="live-hl-count">{doneIds.size}/{highlights.length}</span>}
          </h3>
          {highlights.length === 0 && <p className="prep-empty" style={{ padding: 0 }}>Keine Highlights aus der Vorbereitung.</p>}
          {highlights.map((h, i) => (
            <div className={`live-hl-item ${doneIds.has(h.id) ? 'done' : ''}`} key={h.id}
              onClick={() => toggleDone(h.id)}>
              <div className="live-hl-top">
                <span className="live-hl-num">{i + 1}</span>
                {h.patient_pseudonym && <span className="hl-pat">{h.patient_pseudonym}</span>}
                {(h.source_session_type || h.source_session_date) && (
                  <span className="hl-sess">{[h.source_session_type, h.source_session_date].filter(Boolean).join(' · ')}</span>
                )}
                {h.source_type === 'recording' && h.start_seconds != null && (
                  <span className="hl-sess"><Mic size={11} style={{ verticalAlign: -1 }} /> @ {fmtTime(h.start_seconds)}</span>
                )}
                {doneIds.has(h.id) && <CheckCircle2 size={16} color="#059669" style={{ marginLeft: 'auto' }} />}
              </div>
              <div className="live-hl-label">{h.label || h.text_quote}</div>
              {h.text_quote && h.text_quote !== h.label && <div className="live-hl-quote">„{h.text_quote}“</div>}
              {h.note && <div className="live-hl-note">{h.note}</div>}
            </div>
          ))}
        </div>

        <div className="live-finish-bar">
          <button className="btn primary" onClick={finish}>
            <CheckCircle2 size={16} /> Sitzung beenden
          </button>
        </div>
      </div>

      {/* SIDE: notes, recording, agenda */}
      <div className="live-side">
        <div className="ws-card" style={{ marginBottom: 16 }}>
          <h3><FileText size={14} style={{ verticalAlign: -2 }} /> Notizen</h3>
          <textarea className="ws-textarea live-notes" placeholder="Live-Notizen während der Sitzung…"
            value={notes} onChange={e => onNotesChange(e.target.value)} />
        </div>

        <div className="ws-card" style={{ marginBottom: 16 }}>
          <h3>Aufnahme</h3>
          <div className="live-rec">
            {!recording ? (
              <>
                <button className="btn primary" onClick={() => startRec('audio')} disabled={uploading}>
                  <Mic size={16} /> Audio
                </button>
                <button className="btn primary" onClick={() => startRec('video')} disabled={uploading}>
                  <Video size={16} /> Video (Webcam)
                </button>
              </>
            ) : (
              <>
                <span className="live-dot" />
                <span className="live-timer">{fmtTime(elapsed)}</span>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>{captureKind === 'video' ? 'Video' : 'Audio'} läuft</span>
                <button className="btn danger" onClick={stopRec}><Square size={14} /> Stopp</button>
              </>
            )}
            {uploading && <Loader2 className="spin" size={16} />}
          </div>
          <video ref={videoPreviewRef} className="live-video-preview" muted playsInline
            style={{ display: recording && captureKind === 'video' ? 'block' : 'none' }} />
          {recStatus && <p className="ws-sub" style={{ marginTop: 8, marginBottom: 0 }}>{recStatus}</p>}
        </div>

        {todos.length > 0 && (
          <div className="ws-card">
            <h3><Sparkles size={14} style={{ verticalAlign: -2 }} /> Agenda</h3>
            {todos.map(t => (
              <div className={`todo-row ${t.done ? 'done' : ''}`} key={t.id}>
                <input type="checkbox" checked={t.done} onChange={() => toggleTodo(t)} id={`ltodo-${t.id}`} />
                <label htmlFor={`ltodo-${t.id}`}>{t.text}</label>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
