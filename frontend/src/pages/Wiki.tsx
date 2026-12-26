import { useState, useEffect, useRef } from 'react'
import {
  API_BASE_URL, wikiService, aiService, patientService,
  getAiProvider, setAiProvider, getEnabledAiProviders, getAiLocalModel, setAiLocalModel, getAiReasoning, setAiReasoning,
  getAiAzureModel, setAiAzureModel, getAiGoogleModel, setAiGoogleModel,
  getAiAnthropicModel, setAiAnthropicModel,
  type AiProvider, type AiLocalModel, type AiAzureModel, type AiGoogleModel,
} from '../services/api'
import WikiPdfViewer from '../components/WikiPdfViewer'
import { renderMarkdown } from '../utils/markdown'
import { RefreshCw, FileText, Trash2, Mic, Square, SendHorizontal, Lightbulb, ChevronDown, Loader2, Check, Circle, User, Brain } from 'lucide-react'
import './Page.css'

interface WikiDoc {
  id: number
  filename: string
  original_filename: string | null
  title: string
  description: string | null
  file_size: number | null
  page_count: number | null
  chunk_count: number | null
  extract_status: string
  rag_status: string
  raptor_progress: string | null
  created_at: string
}

interface Source {
  doc_id: number
  title: string
  pages: number[]
  filename: string
  level: number
}

interface ChatMsg {
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  sources?: Source[]
  streaming?: boolean
}

interface ViewerState {
  filename: string
  page: number
  title: string
}

// ── status helpers ────────────────────────────────────────────────────────────

const RAG_STATUS_LABELS: Record<string, { label: string; bg: string; color: string }> = {
  done:          { label: 'Bereit',          bg: 'var(--success-soft)', color: 'var(--success-text)' },
  error:         { label: 'Fehler',          bg: 'var(--danger-soft)', color: 'var(--danger-text)' },
  building_tree: { label: 'RAPTOR-Baum…',   bg: 'var(--violet-soft)', color: '#5b21b6' },
  ingesting:     { label: 'Flat-Ingest…',   bg: 'var(--accent-soft)', color: 'var(--accent)' },
  extracting:    { label: 'Extrahiere…',    bg: 'var(--accent-soft)', color: 'var(--accent)' },
  pending:       { label: 'Ausstehend',     bg: 'var(--warn-soft)', color: 'var(--warn-text)' },
}

function StatusBadge({ status }: { status: string }) {
  const c = RAG_STATUS_LABELS[status] || RAG_STATUS_LABELS.pending
  return (
    <span style={{ fontSize: '11px', padding: '2px 7px', borderRadius: '4px', background: c.bg, color: c.color, whiteSpace: 'nowrap' }}>
      {c.label}
    </span>
  )
}

function docBusy(doc: WikiDoc) {
  return ['pending', 'extracting', 'ingesting', 'building_tree'].includes(doc.rag_status)
    || doc.extract_status === 'extracting'
}

function docReady(doc: WikiDoc) {
  return doc.rag_status === 'done'
}

const PIPELINE_STEPS = ['extracting', 'ingesting', 'building_tree', 'done']

function PipelineProgress({ doc }: { doc: WikiDoc }) {
  const steps = [
    { key: 'extracting',    label: 'Text',   ragKey: null },
    { key: 'ingesting',     label: 'Flat',   ragKey: 'ingesting' },
    { key: 'building_tree', label: 'RAPTOR', ragKey: 'building_tree' },
    { key: 'done',          label: 'Fertig', ragKey: 'done' },
  ]
  const extractDone = doc.extract_status === 'done'
  const ragIdx = PIPELINE_STEPS.indexOf(doc.rag_status)

  return (
    <div style={{ marginTop: '5px' }}>
      <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
        {steps.map((s, i) => {
          let filled = false
          if (s.key === 'extracting') filled = extractDone
          else filled = ragIdx >= PIPELINE_STEPS.indexOf(s.ragKey || s.key)
          const active = (s.key === 'extracting' && doc.extract_status === 'extracting')
            || (s.ragKey && doc.rag_status === s.ragKey)
          return (
            <div key={s.key} style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
              {i > 0 && <span style={{ color: 'var(--border-strong)', fontSize: '10px' }}>›</span>}
              <span style={{
                fontSize: '10px',
                color: filled ? '#059669' : active ? '#6366f1' : 'var(--muted-2)',
                fontWeight: active ? '700' : '400',
              }}>
                {active
                  ? <Loader2 size={10} className="spin" style={{ verticalAlign: -1 }} />
                  : filled
                    ? <Check size={10} style={{ verticalAlign: -1 }} />
                    : <Circle size={10} style={{ verticalAlign: -1 }} />} {s.label}
              </span>
            </div>
          )
        })}
      </div>
      {doc.rag_status === 'building_tree' && doc.raptor_progress && (
        <div style={{ fontSize: '10px', color: 'var(--violet)', marginTop: '2px', fontVariantNumeric: 'tabular-nums' }}>
          {doc.raptor_progress}
        </div>
      )}
    </div>
  )
}

// ── source citation chip ──────────────────────────────────────────────────────

function SourceChip({ source, onClick }: { source: Source; onClick: (src: Source, page: number) => void }) {
  const pages = [...source.pages].sort((a, b) => a - b)
  const shortTitle = source.title.length > 20 ? source.title.slice(0, 18) + '…' : source.title

  // Summary nodes (level > 0) span many pages — show one compact range chip
  // instead of one button per page.
  if (pages.length > 3) {
    return (
      <button
        onClick={() => onClick(source, pages[0])}
        title={`${source.title} — Seiten ${pages[0]}–${pages[pages.length - 1]} (öffnet S.${pages[0]})`}
        className={chipClass(source.level)}
      >
        {shortTitle}
        <span style={{ marginLeft: '4px', opacity: 0.75 }}>S.{pages[0]}–{pages[pages.length - 1]}</span>
      </button>
    )
  }

  return (
    <span style={{ display: 'inline-flex', gap: '4px', flexWrap: 'wrap' }}>
      {pages.length === 0 ? (
        <button
          onClick={() => onClick(source, 1)}
          className={chipClass(source.level)}
        >
          {source.title}
        </button>
      ) : (
        pages.map(p => (
          <button
            key={p}
            onClick={() => onClick(source, p)}
            title={`${source.title} — Seite ${p} öffnen`}
            className={chipClass(source.level)}
          >
            {shortTitle}
            <span style={{ marginLeft: '4px', opacity: 0.75 }}>S.{p}</span>
          </button>
        ))
      )}
    </span>
  )
}

// Source chips carry the RAPTOR level: summary nodes (level > 0) read violet,
// raw page chunks blue. Styling lives in Page.css (.wiki-chip).
function chipClass(level: number): string {
  return `wiki-chip${level > 0 ? ' summary' : ''}`
}

// ── main page ─────────────────────────────────────────────────────────────────

export default function WikiPage() {
  const [docs, setDocs] = useState<WikiDoc[]>([])
  const [selectedDoc, setSelectedDoc] = useState<WikiDoc | null>(null)
  const [showUpload, setShowUpload] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploadTitle, setUploadTitle] = useState('')
  const [uploadDesc, setUploadDesc] = useState('')

  const [chat, setChat] = useState<ChatMsg[]>([])
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [viewer, setViewer] = useState<ViewerState | null>(null)

  // Model selector state (mirrors PatientChatWidget)
  const [activeProvider, setActiveProviderState] = useState<AiProvider>(getAiProvider())
  const [enabledProviders, setEnabledProvidersState] = useState<AiProvider[]>(getEnabledAiProviders())
  const [localModel, setLocalModelState] = useState<AiLocalModel>(getAiLocalModel())
  const [azureModel, setAzureModelState] = useState<AiAzureModel>(getAiAzureModel())
  const [googleModel, setGoogleModelState] = useState<AiGoogleModel>(getAiGoogleModel())
  const [anthropicModel, setAnthropicModelState] = useState<string>(getAiAnthropicModel())
  const [azureDeployments, setAzureDeployments] = useState<string[]>([])
  const [reasoningOn, setReasoningOn] = useState<boolean>(getAiReasoning())
  const [showModelMenu, setShowModelMenu] = useState(false)

  const PROVIDER_LABELS: Record<AiProvider, string> = {
    local: 'Lokal (MLX)',
    azure: 'Azure OpenAI',
    google: 'Google AI',
    anthropic: 'Claude',
  }

  const providerModelLabel = (p: AiProvider): string => {
    if (p === 'local') return 'Qwen 3 (14B)'
    if (p === 'google') return googleModel
    if (p === 'anthropic') return anthropicModel
    return azureModel
  }

  const selectProviderModel = (p: AiProvider, model?: string) => {
    setAiProvider(p)
    setActiveProviderState(p)
    if (p === 'local' && model) handleModelChange(model as AiLocalModel)
    else if (p === 'google' && model) { setAiGoogleModel(model); setGoogleModelState(model) }
    else if (p === 'azure' && model) { setAiAzureModel(model); setAzureModelState(model) }
    else if (p === 'anthropic' && model) { setAiAnthropicModel(model); setAnthropicModelState(model) }
    setShowModelMenu(false)
  }

  useEffect(() => {
    const enabled = getEnabledAiProviders()
    setEnabledProvidersState(enabled)
    if (!enabled.includes(getAiProvider())) {
      setAiProvider(enabled[0])
    }
    setActiveProviderState(getAiProvider())
  }, [])

  useEffect(() => {
    aiService.getAzureDeployments().then(res => {
      const deps = res.data.deployments || []
      setAzureDeployments(deps)
      if (deps.length > 0) {
        const current = getAiAzureModel()
        if (!current || !deps.includes(current)) {
          setAiAzureModel(deps[0])
          setAzureModelState(deps[0])
        }
      }
    }).catch(() => { /* silent */ })
  }, [])

  // Voice input state
  const [isRecording, setIsRecording] = useState(false)
  const [isTranscribing, setIsTranscribing] = useState(false)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const audioChunksRef = useRef<Blob[]>([])

  // @-mention context: docs explicitly picked as sources for the next question
  const [contextDocs, setContextDocs] = useState<WikiDoc[]>([])
  const [mention, setMention] = useState<{ query: string; start: number; end: number } | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // @-mention patient → therapy-suggestion mode
  interface PatientLite { id: number; pseudonym: string }
  const [patients, setPatients] = useState<PatientLite[]>([])
  const [contextPatient, setContextPatient] = useState<PatientLite | null>(null)

  const abortControllerRef = useRef<AbortController | null>(null)
  const chatEndRef = useRef<HTMLDivElement>(null)
  const pollersRef = useRef<Map<number, ReturnType<typeof setInterval>>>(new Map())

  useEffect(() => { loadDocs() }, [])
  useEffect(() => {
    patientService.getPatients()
      .then(res => setPatients((res.data || []).map((p: any) => ({ id: p.id, pseudonym: p.pseudonym }))))
      .catch(() => { /* silent */ })
  }, [])
  useEffect(() => { chatEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [chat])
  useEffect(() => () => { pollersRef.current.forEach(t => clearInterval(t)) }, [])

  const loadDocs = async () => {
    try {
      const res = await wikiService.list()
      const loaded: WikiDoc[] = res.data
      setDocs(loaded)
      loaded.filter(docBusy).forEach(d => startPolling(d.id))
    } catch { /* silent */ }
  }

  const startPolling = (id: number) => {
    if (pollersRef.current.has(id)) return
    const timer = setInterval(async () => {
      try {
        const res = await wikiService.get(id)
        const updated: WikiDoc = res.data
        setDocs(prev => prev.map(d => d.id === id ? updated : d))
        setSelectedDoc(prev => prev?.id === id ? updated : prev)
        if (!docBusy(updated)) {
          clearInterval(pollersRef.current.get(id))
          pollersRef.current.delete(id)
        }
      } catch { /* silent */ }
    }, 3000)
    pollersRef.current.set(id, timer)
  }

  const handleUpload = async () => {
    if (!uploadFile || !uploadTitle.trim()) return
    setUploading(true)
    try {
      const res = await wikiService.upload(uploadFile, uploadTitle.trim(), uploadDesc.trim() || undefined)
      const doc: WikiDoc = res.data
      setDocs(prev => [doc, ...prev])
      setShowUpload(false)
      setUploadFile(null); setUploadTitle(''); setUploadDesc('')
      startPolling(doc.id)
    } catch { alert('Fehler beim Hochladen.') }
    finally { setUploading(false) }
  }

  const handleDelete = async (id: number) => {
    if (!confirm('Dokument und alle ChromaDB / RAPTOR-Knoten löschen?')) return
    try {
      await wikiService.delete(id)
      clearInterval(pollersRef.current.get(id)); pollersRef.current.delete(id)
      setDocs(prev => prev.filter(d => d.id !== id))
      if (selectedDoc?.id === id) { setSelectedDoc(null); setChat([]) }
    } catch { alert('Fehler beim Löschen.') }
  }

  const handleReingest = async (id: number) => {
    try {
      const res = await wikiService.reingest(id)
      setDocs(prev => prev.map(d => d.id === id ? res.data : d))
      startPolling(id)
    } catch { alert('Fehler beim Re-Einlesen.') }
  }

  const handleModelChange = (m: AiLocalModel) => { setAiLocalModel(m); setLocalModelState(m) }
  const handleReasoningToggle = () => { const n = !reasoningOn; setAiReasoning(n); setReasoningOn(n) }

  const stopGeneration = () => { abortControllerRef.current?.abort(); abortControllerRef.current = null }

  // ── @-mention helpers ───────────────────────────────────────────────────────
  const detectMention = (value: string, cursor: number) => {
    // Active token: "@..." directly before cursor, "@" at start or after whitespace
    const upToCursor = value.slice(0, cursor)
    const at = upToCursor.lastIndexOf('@')
    if (at === -1) { setMention(null); return }
    if (at > 0 && !/\s/.test(upToCursor[at - 1])) { setMention(null); return }
    const query = upToCursor.slice(at + 1)
    if (/[\n]/.test(query)) { setMention(null); return }
    setMention({ query, start: at, end: cursor })
    setMentionIdx(0)
  }

  type MentionItem =
    | { kind: 'doc'; doc: WikiDoc }
    | { kind: 'patient'; patient: PatientLite }

  const mentionCandidates: MentionItem[] = mention
    ? [
        ...docs.filter(docReady)
          .filter(d => !contextDocs.some(c => c.id === d.id))
          .filter(d => d.title.toLowerCase().includes(mention.query.toLowerCase()))
          .slice(0, 5)
          .map(d => ({ kind: 'doc' as const, doc: d })),
        ...patients
          .filter(p => contextPatient?.id !== p.id)
          .filter(p => p.pseudonym.toLowerCase().includes(mention.query.toLowerCase()))
          .slice(0, 4)
          .map(p => ({ kind: 'patient' as const, patient: p })),
      ]
    : []

  const pickMention = (item: MentionItem) => {
    if (!mention) return
    if (item.kind === 'doc') setContextDocs(prev => [...prev, item.doc])
    else setContextPatient(item.patient)  // one patient at a time — replaces previous
    setQuestion(prev => prev.slice(0, mention.start) + prev.slice(mention.end))
    setMention(null)
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  const removeContextDoc = (id: number) => setContextDocs(prev => prev.filter(d => d.id !== id))

  // Questions need an explicit source: @-tagged docs or the doc selected in the library
  const hasSource = contextDocs.length > 0 || (selectedDoc !== null && docReady(selectedDoc))

  const handleAsk = async () => {
    if (!question.trim() || asking || !hasSource) return
    const q = question.trim()
    setQuestion('')
    setMention(null)
    setAsking(true)
    setChat(prev => [
      ...prev,
      { role: 'user', content: q },
      { role: 'assistant', content: '', streaming: true },
    ])

    const ctrl = new AbortController()
    abortControllerRef.current = ctrl

    const patchLast = (fn: (m: ChatMsg) => ChatMsg) => {
      setChat(prev => { const next = [...prev]; next[next.length - 1] = fn(next[next.length - 1]); return next })
    }

    try {
      const token = localStorage.getItem('token')
      const resp = await fetch(`${API_BASE_URL}/api/wiki/ask/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'X-AI-Provider': activeProvider,
          'X-AI-Model': localModel,
          'X-AI-Reasoning': reasoningOn ? 'on' : 'off',
          'X-AI-Azure-Model': azureModel,
          'X-AI-Google-Model': googleModel,
          'X-AI-Anthropic-Model': anthropicModel,
        },
        body: JSON.stringify({
          question: q,
          doc_id: contextDocs.length > 0 ? null : (selectedDoc?.id ?? null),
          doc_ids: contextDocs.length > 0 ? contextDocs.map(d => d.id) : null,
          patient_id: contextPatient?.id ?? null,
        }),
        signal: ctrl.signal,
      })

      if (!resp.ok) {
        const err = await resp.json().catch(() => ({ detail: `HTTP ${resp.status}` }))
        throw new Error(err.detail || `HTTP ${resp.status}`)
      }

      const reader = resp.body!.getReader()
      const dec = new TextDecoder()
      let buf = ''

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const parts = buf.split('\n\n')
        buf = parts.pop() || ''
        for (const part of parts) {
          const line = part.trim()
          if (!line.startsWith('data:')) continue
          try {
            const ev = JSON.parse(line.slice(5).trim())
            switch (ev.type) {
              case 'sources': patchLast(m => ({ ...m, sources: ev.data })); break
              case 'token': patchLast(m => ({ ...m, content: m.content + (ev.content || '') })); break
              case 'reasoning': patchLast(m => ({ ...m, reasoning: (m.reasoning || '') + (ev.content || '') })); break
              case 'done': patchLast(m => ({ ...m, streaming: false })); break
              case 'error': patchLast(m => ({ ...m, content: m.content || `⚠️ ${ev.message}`, streaming: false })); break
            }
          } catch { /* malformed chunk */ }
        }
      }
      patchLast(m => ({ ...m, streaming: false }))
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        patchLast(m => ({ ...m, content: m.content || `⚠️ ${e?.message || 'Fehler'}`, streaming: false }))
      } else {
        patchLast(m => ({ ...m, streaming: false }))
      }
    } finally {
      setAsking(false)
      abortControllerRef.current = null
    }
  }

  // ── voice input (mic → Whisper → fills question field) ────────────────────
  const startRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      audioChunksRef.current = []
      recorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunksRef.current.push(e.data) }
      recorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop())
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        if (blob.size < 1000) return
        setIsTranscribing(true)
        try {
          const ext = (recorder.mimeType || 'audio/webm').includes('ogg') ? 'ogg' : 'webm'
          const file = new File([blob], `aufnahme.${ext}`, { type: blob.type })
          const response = await aiService.transcribeAudio(file)
          const transcript = (response.data?.transcript || '').trim()
          if (transcript) setQuestion(prev => (prev ? prev + ' ' : '') + transcript)
        } catch { /* whisper not running */ }
        finally { setIsTranscribing(false) }
      }
      recorder.start()
      mediaRecorderRef.current = recorder
      setIsRecording(true)
    } catch { /* mic denied */ }
  }

  const stopRecording = () => { mediaRecorderRef.current?.stop(); mediaRecorderRef.current = null; setIsRecording(false) }
  const toggleRecording = () => { if (isRecording) stopRecording(); else startRecording() }

  const openViewer = (src: Source, page: number) => {
    if (!src.filename) return
    setViewer({ filename: src.filename, page, title: src.title })
  }

  const fmtSize = (b: number | null) => {
    if (!b) return '–'
    return b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1024).toFixed(0)} KB`
  }

  const readyDocs = docs.filter(docReady)

  return (
    <div className="page-container" style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 60px)', maxWidth: '1200px', margin: '0 auto' }}>
      {/* PDF viewer overlay */}
      {viewer && (
        <WikiPdfViewer
          filename={viewer.filename}
          page={viewer.page}
          title={viewer.title}
          onClose={() => setViewer(null)}
        />
      )}

      <div className="page-header" style={{ flexShrink: 0 }}>
        <div>
          <h1>Wiki</h1>
          <p style={{ color: 'var(--muted)', fontSize: '14px', margin: 0 }}>
            PDF hochladen → RAPTOR-Baum → semantische Suche mit Seitenreferenzen
          </p>
        </div>
        <button
          onClick={() => setShowUpload(true)}
          className="btn primary"
        >+ Dokument hochladen</button>
      </div>

      {/* Upload modal */}
      {showUpload && (
        <div className="ws-modal-backdrop" onClick={() => setShowUpload(false)}>
          <div className="ws-modal" style={{ maxWidth: '460px' }} onClick={e => e.stopPropagation()}>
            <div className="ws-modal-head"><h2>PDF hochladen</h2></div>
            <div className="ws-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div className="ws-field">
                <label>PDF-Datei *</label>
                <input type="file" accept=".pdf"
                  onChange={e => { const f = e.target.files?.[0] || null; setUploadFile(f); if (f && !uploadTitle) setUploadTitle(f.name.replace(/\.pdf$/i, '')) }}
                  style={{ fontSize: '13px' }} />
              </div>
              <div className="ws-field">
                <label>Titel *</label>
                <input className="ws-input" type="text" value={uploadTitle} onChange={e => setUploadTitle(e.target.value)}
                  placeholder="z.B. ICD-10 Klassifikation 2024" />
              </div>
              <div className="ws-field">
                <label>Beschreibung (optional)</label>
                <textarea value={uploadDesc} onChange={e => setUploadDesc(e.target.value)} rows={2}
                  className="ws-textarea" style={{ minHeight: 0, resize: 'none', fontSize: '13px' }} />
              </div>
            </div>
            <div className="ws-modal-foot">
              <button className="btn" onClick={() => setShowUpload(false)}>Abbrechen</button>
              <button className="btn primary" onClick={handleUpload} disabled={!uploadFile || !uploadTitle.trim() || uploading}>
                {uploading ? 'Lädt hoch…' : 'Hochladen & Einlesen'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: '24px', flex: 1, minHeight: 0 }}>

        {/* Library sidebar */}
        <div className="content-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', margin: 0 }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '15px' }}>
            Bibliothek ({docs.length})
            {readyDocs.length > 0 && (
              <span style={{ marginLeft: '8px', fontSize: '12px', color: '#059669', fontWeight: 'normal' }}>
                {readyDocs.length} bereit
              </span>
            )}
          </h3>
          {docs.length === 0 ? (
            <p style={{ color: 'var(--muted-2)', fontSize: '13px', fontStyle: 'italic' }}>Noch keine Dokumente.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, overflowY: 'auto' }}>
              {docs.map(doc => (
                <div key={doc.id}
                  onClick={() => { setSelectedDoc(doc); setChat([]) }}
                  style={{
                    padding: '10px 12px', borderRadius: '8px', cursor: 'pointer',
                    border: `1px solid ${selectedDoc?.id === doc.id ? 'var(--accent)' : 'var(--border)'}`,
                    background: selectedDoc?.id === doc.id ? 'var(--accent-soft)' : 'white',
                  }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '6px' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '13px', fontWeight: '500', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <FileText size={13} style={{ verticalAlign: -2 }} /> {doc.title}
                      </div>
                      <div style={{ display: 'flex', gap: '5px', marginTop: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <StatusBadge status={doc.rag_status !== 'pending' ? doc.rag_status : doc.extract_status} />
                        <span style={{ fontSize: '11px', color: 'var(--muted-2)' }}>
                          {fmtSize(doc.file_size)}
                          {doc.page_count ? ` · ${doc.page_count}S.` : ''}
                          {doc.chunk_count ? ` · ${doc.chunk_count} Chunks` : ''}
                        </span>
                      </div>
                      {docBusy(doc) && <PipelineProgress doc={doc} />}
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-end', flexShrink: 0 }}>
                      {doc.rag_status === 'error' && (
                        <button
                          onClick={e => { e.stopPropagation(); handleReingest(doc.id) }}
                          className="action-icon-btn"
                          title="Neu einlesen"
                        ><RefreshCw size={15} /></button>
                      )}
                      <button
                        onClick={e => { e.stopPropagation(); setViewer({ filename: doc.filename, page: 1, title: doc.title }) }}
                        className="action-icon-btn"
                        title="PDF anzeigen"
                      ><FileText size={15} /></button>
                      <button
                        onClick={e => { e.stopPropagation(); handleDelete(doc.id) }}
                        className="action-icon-btn danger"
                        title="Löschen"
                      ><Trash2 size={15} /></button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Chat panel */}
        <div className="content-card" style={{ padding: '20px', display: 'flex', flexDirection: 'column', margin: 0 }}>
          <div style={{ marginBottom: '12px', flexShrink: 0 }}>
            <h3 style={{ margin: '0 0 4px', fontSize: '15px' }}>
              KI befragen
              {selectedDoc && (
                <span style={{ marginLeft: '8px', fontSize: '12px', fontWeight: 'normal', color: 'var(--muted)' }}>
                  · {selectedDoc.title}
                </span>
              )}
            </h3>
            <p style={{ margin: 0, fontSize: '12px', color: contextPatient ? 'var(--success-text)' : 'var(--muted-2)' }}>
              {contextPatient
                ? `🧑 Therapie-Modus: Vorschläge für ${contextPatient.pseudonym} auf Basis von Protokoll-Zusammenfassung, Diagnosen und ${contextDocs.length > 0 ? `${contextDocs.length} gewählten Quellen` : 'gewählter Quelle'}.`
                : contextDocs.length > 0
                  ? `Durchsucht nur ${contextDocs.length} per @ gewählte${contextDocs.length === 1 ? 's' : ''} Dokument${contextDocs.length === 1 ? '' : 'e'}.`
                  : !selectedDoc
                    ? '⚠️ Keine Quelle gewählt — tagge Dokumente mit @ oder wähle eines links in der Bibliothek.'
                    : !docReady(selectedDoc)
                      ? '⏳ Dokument wird noch verarbeitet…'
                      : `Durchsucht „${selectedDoc.title}" · ${selectedDoc.chunk_count ?? '?'} Blatt-Chunks`}
            </p>
          </div>

          {/* Messages */}
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px', marginBottom: '16px' }}>
            {chat.length === 0 && (
              <div style={{ color: 'var(--muted-2)', fontSize: '13px', fontStyle: 'italic', textAlign: 'center', marginTop: '48px' }}>
                {readyDocs.length === 0
                  ? 'Lade ein PDF hoch — nach dem Einlesen kannst du Fragen stellen.'
                  : 'Stelle eine Frage. Antworten enthalten klickbare Seitenreferenzen.'}
              </div>
            )}
            {chat.map((msg, i) => (
              <div key={i}>
                {/* Reasoning / thinking block */}
                {msg.role === 'assistant' && msg.reasoning && (
                  <details style={{ marginBottom: '6px', maxWidth: '88%' }}>
                    <summary style={{ fontSize: '11px', color: 'var(--violet)', cursor: 'pointer', userSelect: 'none' }}>
                      <Brain size={12} style={{ verticalAlign: -2 }} /> Denkprozess
                    </summary>
                    <div style={{ fontSize: '12px', color: '#6b7280', fontStyle: 'italic', whiteSpace: 'pre-wrap', marginTop: '6px', padding: '8px 12px', background: '#f5f3ff', borderRadius: '8px', lineHeight: 1.5 }}>
                      {msg.reasoning}
                    </div>
                  </details>
                )}

                <div style={{
                  alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                  maxWidth: '88%',
                  marginLeft: msg.role === 'user' ? 'auto' : undefined,
                  padding: '10px 14px',
                  borderRadius: msg.role === 'user' ? '12px 12px 4px 12px' : '12px 12px 12px 4px',
                  background: msg.role === 'user' ? 'var(--accent)' : 'var(--surface-3)',
                  color: msg.role === 'user' ? 'white' : 'var(--text)',
                  fontSize: '13px',
                  lineHeight: 1.6,
                  whiteSpace: msg.role === 'user' ? 'pre-wrap' : undefined,
                }}>
                  {msg.role === 'assistant' && msg.content ? (
                    <span
                      className="wiki-md"
                      dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }}
                    />
                  ) : (
                    msg.content
                  )}
                  {msg.streaming && !msg.content && (
                    <span style={{ color: 'var(--muted-2)' }}>▌</span>
                  )}
                  {msg.streaming && msg.content && (
                    <span style={{ opacity: 0.5, animation: 'blink 1s infinite' }}>▌</span>
                  )}
                </div>

                {/* Source citations */}
                {msg.role === 'assistant' && msg.sources && msg.sources.length > 0 && (
                  <div style={{ marginTop: '8px', display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                    <span style={{ fontSize: '11px', color: 'var(--muted-2)' }}>Quellen:</span>
                    {msg.sources.map((src, si) => (
                      <SourceChip key={si} source={src} onClick={openViewer} />
                    ))}
                    <span style={{ fontSize: '10px', color: 'var(--border-strong)', marginLeft: '2px' }}>
                      (klicken zum Öffnen)
                    </span>
                  </div>
                )}
              </div>
            ))}
            <div ref={chatEndRef} />
          </div>

          {/* Toolbar: model selector + input + voice */}
          <div style={{ flexShrink: 0 }}>
            {/* Model selector bar */}
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
              <div style={{ position: 'relative' }}>
                <button
                  className="btn sm"
                  onClick={() => setShowModelMenu(v => !v)}
                >
                  {enabledProviders.length > 1 ? `${PROVIDER_LABELS[activeProvider]}: ${providerModelLabel(activeProvider)}` : providerModelLabel(activeProvider)} <ChevronDown size={12} />
                </button>
                {showModelMenu && (
                  <div style={{ position: 'absolute', bottom: '110%', left: 0, background: 'white', border: '1px solid #e2e8f0', borderRadius: '8px', boxShadow: '0 4px 16px rgba(0,0,0,0.12)', zIndex: 50, minWidth: '140px', maxHeight: '320px', overflowY: 'auto', padding: '4px' }}>
                    {enabledProviders.map(p => (
                      <div key={p}>
                        {enabledProviders.length > 1 && (
                          <div style={{ padding: '6px 12px 2px', fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.03em', color: 'var(--text-3)', opacity: 0.7 }}>{PROVIDER_LABELS[p]}</div>
                        )}
                        {p === 'local' ? (
                          (['qwen'] as AiLocalModel[]).map(m => (
                            <div key={m}
                              onClick={() => selectProviderModel('local', m)}
                              style={{ padding: '6px 12px', cursor: 'pointer', borderRadius: '6px', fontSize: '13px', background: activeProvider === 'local' && localModel === m ? 'var(--accent-soft)' : 'transparent', color: activeProvider === 'local' && localModel === m ? 'var(--accent)' : 'var(--text-3)', fontWeight: activeProvider === 'local' && localModel === m ? '600' : 'normal' }}
                            >
                              Qwen 3 (14B)
                            </div>
                          ))
                        ) : p === 'google' ? (
                          (['gemini-flash-latest', 'gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-2.0-flash'] as AiGoogleModel[]).map(m => (
                            <div key={m}
                              onClick={() => selectProviderModel('google', m)}
                              style={{ padding: '6px 12px', cursor: 'pointer', borderRadius: '6px', fontSize: '13px', background: activeProvider === 'google' && googleModel === m ? 'var(--accent-soft)' : 'transparent', color: activeProvider === 'google' && googleModel === m ? 'var(--accent)' : 'var(--text-3)', fontWeight: activeProvider === 'google' && googleModel === m ? '600' : 'normal' }}
                            >
                              {m}
                            </div>
                          ))
                        ) : p === 'anthropic' ? (
                          <div
                            onClick={() => selectProviderModel('anthropic', anthropicModel)}
                            style={{ padding: '6px 12px', cursor: 'pointer', borderRadius: '6px', fontSize: '13px', background: activeProvider === 'anthropic' ? 'var(--accent-soft)' : 'transparent', color: activeProvider === 'anthropic' ? 'var(--accent)' : 'var(--text-3)', fontWeight: activeProvider === 'anthropic' ? '600' : 'normal' }}
                          >
                            {anthropicModel}
                          </div>
                        ) : (
                          (azureDeployments.length > 0 ? azureDeployments : ['gpt-5-mini', '5.4-nano'] as AiAzureModel[]).map(m => (
                            <div key={m}
                              onClick={() => selectProviderModel('azure', m)}
                              style={{ padding: '6px 12px', cursor: 'pointer', borderRadius: '6px', fontSize: '13px', background: activeProvider === 'azure' && azureModel === m ? 'var(--accent-soft)' : 'transparent', color: activeProvider === 'azure' && azureModel === m ? 'var(--accent)' : 'var(--text-3)', fontWeight: activeProvider === 'azure' && azureModel === m ? '600' : 'normal' }}
                            >
                              {m}
                            </div>
                          ))
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {activeProvider === 'local' && (
                <button
                  onClick={handleReasoningToggle}
                  title={reasoningOn ? 'Reasoning ausschalten' : 'Reasoning einschalten'}
                  className={reasoningOn ? 'btn sm ai' : 'btn sm'}
                >
                  <Lightbulb size={12} /> Reasoning
                </button>
              )}
            </div>

            {/* @-mention context chips */}
            {(contextDocs.length > 0 || contextPatient) && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '11px', color: 'var(--muted-2)' }}>Kontext:</span>
                {contextPatient && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#f0fdf4', color: 'var(--success-text)', border: '1px solid #bbf7d0', borderRadius: '6px', padding: '2px 8px', fontSize: '12px', fontWeight: 600 }}>
                    <User size={13} /> @{contextPatient.pseudonym}
                    <button
                      className="btn link"
                      onClick={() => setContextPatient(null)}
                      title="Patient entkoppeln — Therapie-Modus aus"
                      style={{ color: 'var(--success-text)', fontSize: '13px' }}
                    >×</button>
                  </span>
                )}
                {contextDocs.map(d => (
                  <span key={d.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid #bfdbfe', borderRadius: '6px', padding: '2px 8px', fontSize: '12px' }}>
                    @{d.title.length > 28 ? d.title.slice(0, 26) + '…' : d.title}
                    <button
                      className="btn link"
                      onClick={() => removeContextDoc(d.id)}
                      title="Aus Kontext entfernen"
                      style={{ fontSize: '13px' }}
                    >×</button>
                  </span>
                ))}
              </div>
            )}

            {/* Input row */}
            <div style={{ display: 'flex', gap: '8px', position: 'relative' }}>
              {/* @-mention dropdown */}
              {mention && mentionCandidates.length > 0 && (
                <div style={{ position: 'absolute', bottom: '100%', left: 0, marginBottom: '6px', background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px', boxShadow: '0 8px 24px rgba(0,0,0,0.14)', zIndex: 60, minWidth: '280px', maxWidth: '420px', padding: '4px', maxHeight: '260px', overflowY: 'auto' }}>
                  <div style={{ fontSize: '10px', color: 'var(--muted-2)', padding: '4px 10px 2px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Quelle oder Patient hinzufügen
                  </div>
                  {mentionCandidates.map((item, i) => (
                    <div
                      key={item.kind === 'doc' ? `d${item.doc.id}` : `p${item.patient.id}`}
                      onMouseDown={e => { e.preventDefault(); pickMention(item) }}
                      onMouseEnter={() => setMentionIdx(i)}
                      style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 10px', cursor: 'pointer', borderRadius: '6px', background: i === mentionIdx ? 'var(--accent-soft)' : 'transparent' }}
                    >
                      {item.kind === 'doc' ? (
                        <>
                          <FileText size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: '13px', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.doc.title}</div>
                            <div style={{ fontSize: '11px', color: 'var(--muted-2)' }}>{item.doc.page_count ? `${item.doc.page_count} Seiten` : ''}{item.doc.chunk_count ? ` · ${item.doc.chunk_count} Chunks` : ''}</div>
                          </div>
                        </>
                      ) : (
                        <>
                          <User size={16} style={{ flexShrink: 0 }} />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: '13px', color: 'var(--text)', fontWeight: 600 }}>{item.patient.pseudonym}</div>
                            <div style={{ fontSize: '11px', color: 'var(--success)' }}>Patient verknüpfen → Therapie-Modus</div>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <textarea
                ref={inputRef}
                value={question}
                onChange={e => { setQuestion(e.target.value); detectMention(e.target.value, e.target.selectionStart ?? e.target.value.length) }}
                onClick={e => detectMention(question, (e.target as HTMLTextAreaElement).selectionStart ?? 0)}
                onBlur={() => setTimeout(() => setMention(null), 150)}
                onKeyDown={e => {
                  if (mention && mentionCandidates.length > 0) {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIdx(i => (i + 1) % mentionCandidates.length); return }
                    if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIdx(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length); return }
                    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(mentionCandidates[mentionIdx]); return }
                    if (e.key === 'Escape') { e.preventDefault(); setMention(null); return }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleAsk() }
                }}
                placeholder={
                  isTranscribing ? 'Transkribiere…'
                  : readyDocs.length === 0 ? 'Warte auf Einlesen…'
                  : !hasSource ? 'Erst Quelle wählen: @ tippt Dokumente an (oder links auswählen)…'
                  : contextPatient ? `Interventionen / Therapievorschläge für ${contextPatient.pseudonym}…`
                  : 'Frage stellen… @ erwähnt Dokumente oder Patienten (Enter senden)'
                }
                rows={2}
                disabled={asking || isTranscribing || readyDocs.length === 0}
                className="ws-textarea"
                style={{ flex: 1, minHeight: 0, resize: 'none', fontSize: '13px' }}
              />
              {/* Mic button */}
              <button
                onClick={toggleRecording}
                disabled={asking || isTranscribing}
                title={isRecording ? 'Aufnahme stoppen' : 'Per Mikrofon diktieren'}
                className={isRecording ? 'btn danger' : 'btn'}
                style={{ padding: '0 12px' }}
              >
                {isTranscribing ? <Loader2 size={18} className="spin" /> : isRecording ? <Square size={18} fill="currentColor" /> : <Mic size={18} />}
              </button>
              {/* Stop / Send button */}
              {asking ? (
                <button
                  onClick={stopGeneration}
                  title="Generierung stoppen"
                  className="btn"
                  style={{ padding: '0 14px' }}
                ><Square size={18} fill="currentColor" /></button>
              ) : (
                <button
                  onClick={handleAsk}
                  disabled={!question.trim() || !hasSource}
                  title={!hasSource ? 'Erst eine Quelle wählen (@ oder Bibliothek)' : 'Senden'}
                  className="btn primary"
                  style={{ padding: '0 16px' }}
                ><SendHorizontal size={18} /></button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
