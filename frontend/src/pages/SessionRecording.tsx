import { useState, useRef, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { recordingService, sessionService } from '../services/api'
import { Mic, Pause, Play, Square, RotateCw, Trash2, ArrowRight, Loader2, PenLine, FileText, CheckCircle2, AlertCircle, Zap } from 'lucide-react'
import './Page.css'

type RecordState = 'idle' | 'recording' | 'paused'

interface Recording {
  id: number
  session_id: number | null
  filename: string
  original_filename: string | null
  duration_seconds: number | null
  transcript: string | null
  transcript_status: string
  created_at: string
}

interface Props {
  /** Rendered as a tab inside Dokumentation: drop the page chrome. */
  embedded?: boolean
  /** Open the protocol editor for a session without leaving the page. */
  onOpenProtocol?: (sessionId: number) => void
}

export default function SessionRecordingPage({ embedded, onOpenProtocol }: Props = {}) {
  const navigate = useNavigate()
  const [recordState, setRecordState] = useState<RecordState>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [sessions, setSessions] = useState<any[]>([])
  const [selectedSession, setSelectedSession] = useState<number | ''>('')
  const [recordings, setRecordings] = useState<Recording[]>([])
  const [uploading, setUploading] = useState(false)
  const [activeRecording, setActiveRecording] = useState<Recording | null>(null)
  const [transcript, setTranscript] = useState('')
  const [protocol, setProtocol] = useState('')
  const [generatingProtocol, setGeneratingProtocol] = useState(false)
  const [condenseInfo, setCondenseInfo] = useState('')

  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const startTimeRef = useRef<number>(0)
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    loadSessions()
    loadRecordings()
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (pollingRef.current) clearInterval(pollingRef.current)
    }
  }, [])

  const loadSessions = async () => {
    try {
      const res = await sessionService.getSessions()
      setSessions(res.data.slice(0, 50))
    } catch { /* silent */ }
  }

  const loadRecordings = async () => {
    try {
      const res = await recordingService.list()
      setRecordings(res.data)
    } catch { /* silent */ }
  }

  const startPolling = (id: number) => {
    if (pollingRef.current) clearInterval(pollingRef.current)
    pollingRef.current = setInterval(async () => {
      try {
        const res = await recordingService.get(id)
        const rec: Recording = res.data
        setActiveRecording(rec)
        if (rec.transcript) setTranscript(rec.transcript)
        setRecordings(prev => prev.map(r => r.id === id ? rec : r))
        if (rec.transcript_status === 'done' || rec.transcript_status === 'error') {
          clearInterval(pollingRef.current!)
        }
      } catch { /* silent */ }
    }, 3000)
  }

  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mr = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' })
      chunksRef.current = []
      mr.ondataavailable = e => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      mr.start(1000)
      mediaRecorderRef.current = mr
      startTimeRef.current = Date.now()
      setRecordState('recording')
      timerRef.current = setInterval(() => {
        setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000))
      }, 1000)
    } catch {
      alert('Mikrofonzugriff verweigert oder nicht verfügbar.')
    }
  }

  const pauseRecording = () => {
    mediaRecorderRef.current?.pause()
    setRecordState('paused')
    if (timerRef.current) clearInterval(timerRef.current)
  }

  const resumeRecording = () => {
    mediaRecorderRef.current?.resume()
    setRecordState('recording')
    const frozen = elapsed
    startTimeRef.current = Date.now() - frozen * 1000
    timerRef.current = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startTimeRef.current) / 1000))
    }, 1000)
  }

  const stopAndUpload = useCallback(async () => {
    const mr = mediaRecorderRef.current
    if (!mr) return
    if (timerRef.current) clearInterval(timerRef.current)

    await new Promise<void>(resolve => {
      mr.onstop = () => resolve()
      mr.stop()
      mr.stream.getTracks().forEach(t => t.stop())
    })

    setRecordState('idle')
    setUploading(true)

    const blob = new Blob(chunksRef.current, { type: 'audio/webm' })
    const file = new File([blob], `aufnahme_${Date.now()}.webm`, { type: 'audio/webm' })
    try {
      const res = await recordingService.upload(file, selectedSession || undefined)
      const rec: Recording = res.data
      setActiveRecording(rec)
      setTranscript('')
      setProtocol('')
      setRecordings(prev => [rec, ...prev])
      startPolling(rec.id)
    } catch {
      alert('Fehler beim Hochladen der Aufnahme.')
    } finally {
      setUploading(false)
    }
  }, [selectedSession, elapsed])

  // ~3500 words is the backend's single-pass threshold; above it the transcript
  // is condensed via map-reduce, which takes noticeably longer.
  const isLongTranscript = transcript.trim().split(/\s+/).length > 3500

  const handleGenerateProtocol = async () => {
    if (!activeRecording || !transcript.trim()) return
    setGeneratingProtocol(true)
    setCondenseInfo('')
    try {
      const res = await recordingService.generateProtocol(activeRecording.id, transcript)
      setProtocol(res.data.protocol || '')
      if (res.data.condensed && res.data.segments) {
        setCondenseInfo(`Lange Sitzung: Transkript wurde in ${res.data.segments} Abschnitten verdichtet, dann zum Protokoll zusammengeführt.`)
      }
    } catch {
      alert('Fehler bei der Protokollgenerierung.')
    } finally {
      setGeneratingProtocol(false)
    }
  }

  const handleRetranscribe = async (id: number) => {
    try {
      await recordingService.retranscribe(id)
      startPolling(id)
    } catch {
      alert('Fehler beim Starten der Re-Transkription.')
    }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Aufnahme wirklich löschen?')) return
    try {
      await recordingService.delete(id)
      setRecordings(prev => prev.filter(r => r.id !== id))
      if (activeRecording?.id === id) setActiveRecording(null)
    } catch {
      alert('Fehler beim Löschen.')
    }
  }

  const fmtTime = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`

  return (
    <div
      className="page-container"
      style={{
        display: 'flex',
        flexDirection: 'column',
        // Embedded there is a page header and a tab bar above us.
        height: embedded ? 'calc(100vh - 200px)' : 'calc(100vh - 60px)',
        maxWidth: '1200px',
        margin: '0 auto',
      }}
    >
      {!embedded && (
        <div className="page-header" style={{ flexShrink: 0 }}>
          <div>
            <h1>Sitzungsaufzeichnung</h1>
            <p style={{ color: 'var(--muted)', fontSize: '14px', margin: 0 }}>
              Aufnahme starten → automatische Transkription → Protokollentwurf generieren
            </p>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px', flex: 1, minHeight: 0 }}>
        {/* Left: recorder + transcript */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minHeight: 0 }}>

          {/* Recorder card */}
          <div className="content-card" style={{ padding: '24px', textAlign: 'center', margin: 0, flexShrink: 0 }}>
            <div style={{ marginBottom: '16px', textAlign: 'left' }}>
              <label style={{ fontSize: '13px', color: 'var(--muted)', display: 'block', marginBottom: '6px' }}>Sitzung zuordnen (optional)</label>
              <select
                value={selectedSession}
                onChange={e => setSelectedSession(e.target.value ? parseInt(e.target.value) : '')}
                style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '13px' }}
              >
                <option value="">– Keine Sitzung –</option>
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>{s.date} (ID {s.id})</option>
                ))}
              </select>
            </div>

            {/* Timer */}
            <div style={{ fontSize: '48px', fontWeight: '700', fontFamily: 'monospace', color: recordState === 'recording' ? 'var(--danger)' : 'var(--muted)', marginBottom: '20px' }}>
              {fmtTime(elapsed)}
              {recordState === 'recording' && (
                <span style={{ marginLeft: '8px', display: 'inline-block', width: '12px', height: '12px', background: 'var(--danger)', borderRadius: '50%', animation: 'pulse 1s infinite', verticalAlign: 'middle' }} />
              )}
            </div>

            {/* Controls */}
            <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', alignItems: 'center' }}>
              {recordState === 'idle' && (
                <button className="rec-btn rec lg" onClick={startRecording} disabled={uploading} title="Aufnahme starten">
                  <Mic size={32} />
                </button>
              )}
              {recordState === 'recording' && (<>
                <button className="rec-btn pause" onClick={pauseRecording} title="Pause"><Pause size={24} fill="currentColor" /></button>
                <button className="rec-btn stop" onClick={stopAndUpload} title="Stopp & Hochladen"><Square size={24} fill="currentColor" /></button>
              </>)}
              {recordState === 'paused' && (<>
                <button className="rec-btn play" onClick={resumeRecording} title="Fortsetzen"><Play size={24} fill="currentColor" /></button>
                <button className="rec-btn stop" onClick={stopAndUpload} title="Stopp & Hochladen"><Square size={24} fill="currentColor" /></button>
              </>)}
            </div>

            {uploading && <p style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginTop: '16px', color: 'var(--muted)', fontSize: '13px' }}><Loader2 size={14} className="spin" /> Lade Aufnahme hoch & starte Transkription…</p>}
            {activeRecording && activeRecording.transcript_status === 'transcribing' && (
              <p style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginTop: '16px', color: 'var(--accent)', fontSize: '13px' }}><Loader2 size={14} className="spin" /> Transkription läuft…</p>
            )}
          </div>

          {/* Transcript */}
          <div className="content-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column', margin: 0, flex: 1, minHeight: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '15px', display: 'flex', alignItems: 'center', gap: '6px' }}><FileText size={16} /> Transkript</h3>
              {activeRecording && (
                <button className="btn sm" onClick={() => handleRetranscribe(activeRecording.id)}>
                  <RotateCw size={12} /> Re-Transkribieren
                </button>
              )}
            </div>
            <textarea
              value={transcript}
              onChange={e => setTranscript(e.target.value)}
              placeholder="Das Transkript erscheint hier nach der Aufnahme…"
              className="ws-textarea"
              style={{ flex: 1, minHeight: 0, resize: 'none', fontSize: '13px' }}
            />
            <button
              onClick={handleGenerateProtocol}
              disabled={!transcript.trim() || generatingProtocol}
              className="btn primary"
              style={{ marginTop: '12px', width: '100%', justifyContent: 'center', flexShrink: 0 }}
            >
              {generatingProtocol ? <Loader2 size={16} className="spin" /> : <PenLine size={16} />}
              {generatingProtocol
                ? (isLongTranscript ? 'Verdichte lange Sitzung & generiere…' : 'Generiere Protokoll…')
                : 'Protokoll generieren'}
            </button>
            {isLongTranscript && !generatingProtocol && (
              <p style={{ margin: '8px 0 0', fontSize: '11px', color: 'var(--muted-2)', flexShrink: 0, lineHeight: 1.4 }}>
                Langes Transkript erkannt – wird abschnittsweise klinisch verdichtet, damit der gesamte Sitzungsverlauf ins Protokoll einfließt (dauert etwas länger).
              </p>
            )}
          </div>
        </div>

        {/* Right: protocol draft + recordings list */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minHeight: 0 }}>

          {/* Protocol draft */}
          <div className="content-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column', margin: 0, flex: 1, minHeight: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexShrink: 0 }}>
              <h3 style={{ margin: 0, fontSize: '15px', display: 'flex', alignItems: 'center', gap: '6px' }}><PenLine size={16} /> Protokollentwurf</h3>
              {protocol && activeRecording?.session_id && (
                <button
                  onClick={() => {
                    const sid = activeRecording.session_id as number
                    if (onOpenProtocol) onOpenProtocol(sid)
                    else navigate('/dokumentation', { state: { sessionId: sid } })
                  }}
                  className="btn success sm"
                >In Protokoll übernehmen <ArrowRight size={14} /></button>
              )}
            </div>
            {condenseInfo && (
              <div style={{ flexShrink: 0, marginBottom: '10px', padding: '8px 10px', background: 'var(--accent-soft)', border: '1px solid #bfdbfe', borderRadius: '8px', fontSize: '11px', color: 'var(--accent)', lineHeight: 1.4 }}>
                <Zap size={12} style={{ verticalAlign: -2 }} /> {condenseInfo}
              </div>
            )}
            <textarea
              value={protocol}
              onChange={e => setProtocol(e.target.value)}
              placeholder="Der Protokollentwurf erscheint hier nach der Generierung…"
              className="ws-textarea"
              style={{ flex: 1, minHeight: 0, resize: 'none', fontSize: '13px' }}
            />
          </div>

          {/* Recordings list */}
          <div className="content-card" style={{ padding: '20px', margin: 0, flexShrink: 0, height: '340px', display: 'flex', flexDirection: 'column' }}>
            <h3 style={{ margin: '0 0 12px', fontSize: '15px', flexShrink: 0 }}>Vergangene Aufnahmen ({recordings.length})</h3>
            {recordings.length === 0 ? (
              <p style={{ color: 'var(--muted-2)', fontSize: '13px', fontStyle: 'italic' }}>Noch keine Aufnahmen.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', overflowY: 'auto', flex: 1 }}>
                {recordings.map(rec => (
                  <div
                    key={rec.id}
                    onClick={() => { setActiveRecording(rec); setTranscript(rec.transcript || ''); setProtocol('') }}
                    style={{ padding: '10px 12px', borderRadius: '8px', border: `1px solid ${activeRecording?.id === rec.id ? 'var(--accent)' : 'var(--border)'}`, cursor: 'pointer', background: activeRecording?.id === rec.id ? 'var(--accent-soft)' : 'white' }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <span style={{ fontSize: '13px', fontWeight: '500', color: 'var(--text)' }}>
                          {new Date(rec.created_at).toLocaleDateString('de-DE')} {new Date(rec.created_at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                        {rec.session_id && <span style={{ marginLeft: '8px', fontSize: '11px', color: 'var(--muted)' }}>Sitzung #{rec.session_id}</span>}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{
                          display: 'inline-flex', alignItems: 'center', gap: '4px',
                          fontSize: '11px', padding: '2px 6px', borderRadius: '4px',
                          background: rec.transcript_status === 'done' ? 'var(--success-soft)' : rec.transcript_status === 'error' ? 'var(--danger-soft)' : 'var(--warn-soft)',
                          color: rec.transcript_status === 'done' ? 'var(--success-text)' : rec.transcript_status === 'error' ? 'var(--danger-text)' : 'var(--warn-text)',
                        }}>
                          {rec.transcript_status === 'done' ? <CheckCircle2 size={12} /> : rec.transcript_status === 'error' ? <AlertCircle size={12} /> : <Loader2 size={12} className={rec.transcript_status === 'transcribing' ? 'spin' : ''} />}
                          {rec.transcript_status}
                        </span>
                        <button
                          onClick={e => { e.stopPropagation(); handleDelete(rec.id) }}
                          className="btn icon danger"
                          title="Löschen"
                        ><Trash2 size={15} /></button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <style>{`
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0; } }
      `}</style>
    </div>
  )
}
