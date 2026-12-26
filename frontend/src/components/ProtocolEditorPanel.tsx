import { Fragment, useEffect, useState, useRef, useCallback } from 'react'
import {
  Check, Download, FileDown, FileText, History, LayoutTemplate, Loader2,
  Mic, MoreHorizontal, Paperclip, Save, Sparkles, Trash2,
  X, MessageSquare, Lightbulb, Image as ImageIcon, Music, Calendar, Pencil,
  Shuffle, User as UserIcon,
} from 'lucide-react'
import { protocolService, sessionService, patientService, aiService } from '../services/api'
import { generateProtocol } from '../services/aiService'
import { useChatAssistant } from '../contexts/ChatAssistantContext'
import { buildDiffHtml } from '../utils/htmlDiff'
import '../pages/ProtocolEditor.css'
import '../pages/SessionWorkspace.css'

export const PROTOCOL_TEMPLATE = `
<h2>Was geschah seit der letzten Sitzung? (z.B. Hausaufgaben, Symptomatik)</h2>
<p><br></p>
<h2>Stundenprotokoll/Hauptthema der Sitzung</h2>
<p><br></p>
<p><br></p>
<p><br></p>
<p><br></p>
<h2>Interventionen:</h2>
<p><br></p>
<h2>Suizidalität</h2>
<p><br></p>
<h2>Neue Hausaufgaben</h2>
<p><br></p>
<h2>Planung der folgenden Stunde</h2>
<p><br></p>
<h2>Organisatorisches</h2>
<p><br></p>
`

interface Props {
  sessionId: number
  /** Session header card with date/type/patients — hidden where the host page already shows it. */
  showSessionDetails?: boolean
  /** Register the protocol editor with the global chat assistant (sidebar + edit mode). */
  bridgeChat?: boolean
  /** Notified whenever the unsaved-changes flag flips, so the host can guard navigation. */
  onDirtyChange?: (dirty: boolean) => void
  /** Rendered into the editor header row, left of the save status. */
  headerExtra?: React.ReactNode
  /** Called after the protocol is moved to another session, with the new session id. */
  onSessionReassigned?: (newSessionId: number) => void
}

/**
 * Full protocol editing surface: rich-text editor, AI tab completion, AI diff
 * review, transcription, attachments and history. Used by the Dokumentation
 * page and by the Protokoll tab of the session workspace.
 */
export default function ProtocolEditorPanel({
  sessionId,
  showSessionDetails = true,
  bridgeChat = true,
  onDirtyChange,
  headerExtra,
  onSessionReassigned,
}: Props) {
  const [session, setSession] = useState<any>(null)
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [patients, setPatients] = useState<any[]>([])
  const [sessions, setSessions] = useState<any[]>([])

  // Reassign ("change session attribution") modal state
  const [showReassign, setShowReassign] = useState(false)
  const [reassignFilter, setReassignFilter] = useState('')
  const [reassigning, setReassigning] = useState(false)

  const [protocol, setProtocol] = useState<any>(null)
  const [saving, setSaving] = useState(false)
  const [protocolTitle, setProtocolTitle] = useState('')
  const [attachments, setAttachments] = useState<any[]>([])
  const [uploadingFile, setUploadingFile] = useState(false)
  const [analyzingId, setAnalyzingId] = useState<number | null>(null)
  const [saveStatus, setSaveStatus] = useState<'saved' | 'unsaved' | 'saving'>('saved')

  // Shell state: which panel is showing and whether the overflow menu is open
  const [tab, setTab] = useState<'text' | 'audio' | 'files'>('text')
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  // AI Tab Mode state
  const [aiTabMode, setAiTabMode] = useState(false)
  const [memoryMode, setMemoryMode] = useState(false)
  const [aiSuggestion, setAiSuggestion] = useState('')
  const [aiLoading, setAiLoading] = useState(false)
  const aiDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Transcription state
  const [transcribing, setTranscribing] = useState(false)
  const [transcriptResult, setTranscriptResult] = useState('')
  const [aiDrafting, setAiDrafting] = useState(false)
  const audioInputRef = useRef<HTMLInputElement>(null)

  // Pending AI edit suggestion (shown as diff in the editor)
  const [pendingAiEdit, setPendingAiEdit] = useState<{ oldHtml: string; newHtml: string } | null>(null)

  // History modal state
  const [showHistoryModal, setShowHistoryModal] = useState(false)
  const [patientProtocols, setPatientProtocols] = useState<any[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [selectedHistoryProtocol, setSelectedHistoryProtocol] = useState<any>(null)

  const editorRef = useRef<HTMLDivElement>(null)

  const markChanged = () => {
    setSaveStatus('unsaved')
    onDirtyChange?.(true)
  }

  const markSaved = () => {
    setSaveStatus('saved')
    onDirtyChange?.(false)
  }

  // ===== Loading =====
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [sessionRes, typesRes, patientsRes] = await Promise.all([
          sessionService.getSession(sessionId),
          sessionService.getSessionTypes(),
          patientService.getPatients(),
        ])
        if (!alive) return
        setSession(sessionRes.data)
        setSessionTypes(typesRes.data)
        setPatients(patientsRes.data)
      } catch (error) {
        console.error('Failed to load session:', error)
      }
    })()
    return () => { alive = false }
  }, [sessionId])

  const loadProtocol = useCallback(async () => {
    try {
      const response = await protocolService.getProtocol(sessionId)
      if (response.data) {
        setProtocol(response.data)
        setProtocolTitle(response.data.protocol_title || '')
        setAttachments(response.data.attachments || [])
        if (editorRef.current) {
          editorRef.current.innerHTML = response.data.protocol_text || response.data.content || ''
        }
      } else {
        setProtocol(null)
        setProtocolTitle('')
        setAttachments([])
        if (editorRef.current) editorRef.current.innerHTML = ''
      }
      // A fresh or empty protocol always opens with the template already in place,
      // so the user writes into the structure instead of a blank editor (no manual
      // "Vorlage laden" step). Kept as the clean baseline — not marked as unsaved.
      if (editorRef.current) {
        const c = editorRef.current.innerHTML.trim()
        if (!c || c === '<br>' || c === '<p><br></p>') {
          editorRef.current.innerHTML = PROTOCOL_TEMPLATE
        }
      }
      markSaved()
      setPendingAiEdit(null)
    } catch (error) {
      console.error('Failed to load protocol:', error)
    }
  }, [sessionId])

  useEffect(() => { loadProtocol() }, [loadProtocol])

  // Suggest a default title for a brand-new protocol: next session number after
  // the patient's last protocol, plus this session's EPM code — mirrors the
  // "Sitzung Nr.: N; EPM" scheme produced by Word import (parseSessionNo/EPM_RE
  // in docx_protocol_parser.py). Never overwrites a title the user already typed.
  useEffect(() => {
    if (!session || protocol) return
    const patientIds = session.patient_ids || []
    if (patientIds.length === 0) return
    let alive = true
    ;(async () => {
      try {
        const res = await protocolService.getProtocolsForPatient(patientIds[0])
        if (!alive) return
        const last = (res.data || []).find((p: any) => p.protocol_title)
        const suggested = buildDefaultProtocolTitle(last?.protocol_title, session.epm)
        if (suggested) setProtocolTitle(prev => prev || suggested)
      } catch { /* best-effort suggestion, leave title empty */ }
    })()
    return () => { alive = false }
  }, [session, protocol, sessionId])

  useEffect(() => {
    if (!menuOpen) return
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [menuOpen])

  // ===== Reassign (change session attribution) =====
  const openReassign = async () => {
    if (saveStatus !== 'saved' && !confirm('Es gibt ungespeicherte Änderungen, die beim Umhängen verloren gehen. Trotzdem fortfahren?')) return
    setShowReassign(true)
    setReassignFilter('')
    if (sessions.length === 0) {
      try {
        const res = await sessionService.getSessions()
        setSessions(res.data || [])
      } catch (error) {
        console.error('Failed to load sessions:', error)
      }
    }
  }

  const handleReassign = async (targetSessionId: number) => {
    if (targetSessionId === sessionId) return
    setReassigning(true)
    try {
      await protocolService.reassignProtocol(sessionId, targetSessionId)
      setShowReassign(false)
      onDirtyChange?.(false)
      onSessionReassigned?.(targetSessionId)
    } catch (error: any) {
      alert(error?.response?.data?.detail || 'Umhängen fehlgeschlagen.')
    } finally {
      setReassigning(false)
    }
  }

  // ===== Saving =====
  const handleSave = async () => {
    if (pendingAiEdit) return
    setSaving(true)
    setSaveStatus('saving')
    try {
      removeGhostText()
      const protocolText = editorRef.current?.innerHTML || ''
      await protocolService.createOrUpdateProtocol(sessionId, {
        protocol_text: protocolText,
        protocol_title: protocolTitle,
      })
      markSaved()
      loadProtocol()
    } catch (error) {
      alert('Fehler beim Speichern')
      setSaveStatus('unsaved')
    } finally {
      setSaving(false)
    }
  }

  // ===== Deleting =====
  const handleDeleteProtocol = async () => {
    if (!protocol) return
    if (!confirm('Protokoll wirklich löschen? Das kann nicht rückgängig gemacht werden.')) return
    try {
      await protocolService.deleteProtocol(sessionId)
      loadProtocol()
    } catch (error) {
      alert('Fehler beim Löschen des Protokolls')
    }
  }

  // ===== Attachments =====
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return
    const file = e.target.files[0]
    if (!file) return
    setUploadingFile(true)
    try {
      await protocolService.uploadAttachment(sessionId, file)
      loadProtocol()
    } catch (error) {
      alert('Fehler beim Hochladen')
    } finally {
      setUploadingFile(false)
      e.target.value = ''
    }
  }

  const handleDeleteAttachment = async (attachmentId: number) => {
    if (!confirm('Anhang wirklich löschen?')) return
    try {
      await protocolService.deleteAttachment(attachmentId)
      loadProtocol()
    } catch (error) {
      alert('Fehler beim Löschen')
    }
  }

  const handleDownloadAttachment = async (attachment: any) => {
    try {
      const response = await protocolService.downloadAttachment(attachment.id)
      const url = URL.createObjectURL(response.data)
      const a = document.createElement('a')
      a.href = url
      a.download = attachment.filename
      a.click()
      URL.revokeObjectURL(url)
    } catch (error) {
      alert('Fehler beim Herunterladen')
    }
  }

  // Inline preview for images, audio and PDFs
  const [previewAttachment, setPreviewAttachment] = useState<{ id: number; url: string; mime: string; filename: string } | null>(null)

  const handlePreviewAttachment = async (attachment: any) => {
    if (previewAttachment && previewAttachment.id === attachment.id) {
      URL.revokeObjectURL(previewAttachment.url)
      setPreviewAttachment(null)
      return
    }
    try {
      const response = await protocolService.downloadAttachment(attachment.id)
      const blob = new Blob([response.data], { type: attachment.mime_type || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      if (previewAttachment) URL.revokeObjectURL(previewAttachment.url)
      setPreviewAttachment({ id: attachment.id, url, mime: attachment.mime_type || '', filename: attachment.filename })
    } catch (error) {
      alert('Fehler beim Laden der Vorschau')
    }
  }

  const isPreviewable = (mime: string | null | undefined) =>
    !!mime && (mime.startsWith('image/') || mime.startsWith('audio/') || mime === 'application/pdf')

  // ===== Image analysis (vision AI) =====
  const handleAnalyzeAttachment = async (attachment: any) => {
    setAnalyzingId(attachment.id)
    try {
      const { data } = await aiService.analyzeAttachment(attachment.id)
      setAttachments(prev => prev.map(a =>
        a.id === attachment.id ? { ...a, ai_description: data.description } : a
      ))
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Bildanalyse fehlgeschlagen. Läuft der lokale MLX-Server bzw. der KI-Dienst?')
    } finally {
      setAnalyzingId(null)
    }
  }

  // ===== Transcription =====
  const handleTranscribe = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setTranscribing(true)
    setTranscriptResult('')
    try {
      const response = await aiService.transcribeAudio(file)
      setTranscriptResult(response.data.transcript || '')
    } catch (err) {
      alert('Transkription fehlgeschlagen. Läuft whisper.cpp korrekt?')
    } finally {
      setTranscribing(false)
      e.target.value = ''
    }
  }

  const insertTranscriptIntoEditor = () => {
    if (!editorRef.current || !transcriptResult) return
    editorRef.current.focus()
    document.execCommand('insertText', false, transcriptResult)
    markChanged()
    setTranscriptResult('')
  }

  // ===== Export =====
  const handleExportWord = () => {
    if (!editorRef.current) return
    const pseudonym = sessionPatients[0] || ''
    const sessionNo = parseSessionNo(protocolTitle)
    // Drop the "Sitzung Nr.: N" from the visible title — it lives in the header
    // row, and a second marker line would make a re-import split twice.
    const customTitle = /sitzung\s*nr/i.test(protocolTitle) ? '' : protocolTitle.trim()
    const docTitle = customTitle || (sessionNo ? `Sitzung Nr.: ${sessionNo}` : 'Behandlungsprotokoll')

    const html = wordDoc(docTitle, protocolSection({
      pseudonym,
      date: session?.date,
      sessionNo,
      epm: session?.epm,
      sessionType: sessionType?.name,
      title: customTitle,
      bodyHtml: editorRef.current.innerHTML,
    }))
    downloadDoc(html, docTitle)
  }

  const handleExportAllWord = async () => {
    if (!session) return
    const patientIds = session.patient_ids || []
    if (patientIds.length === 0) {
      alert('Kein Patient mit dieser Sitzung verknüpft.')
      return
    }

    try {
      const response = await protocolService.getProtocolsForPatient(patientIds[0])
      const protocols = response.data || []

      if (protocols.length === 0) {
        alert('Keine Protokolle für diesen Patienten gefunden.')
        return
      }

      const patient = patients.find(p => p.id === patientIds[0])
      const patientName = patient ? patient.pseudonym : `Patient ${patientIds[0]}`
      const exportTitle = `Alle Protokolle - ${patientName}`

      const sections = protocols.map((p: any, i: number) => {
        const sessionNo = parseSessionNo(p.protocol_title)
        const customTitle = /sitzung\s*nr/i.test(p.protocol_title || '') ? '' : (p.protocol_title || '').trim()
        return protocolSection({
          pseudonym: patientName,
          date: p.session_date,
          sessionNo,
          epm: p.epm,
          sessionType: p.session_type,
          title: customTitle,
          bodyHtml: p.protocol_text || '',
          pageBreak: i < protocols.length - 1,
        })
      }).join('')

      const html = wordDoc(exportTitle, sections)
      downloadDoc(html, exportTitle)
    } catch (error) {
      console.error('Failed to export protocols:', error)
      alert('Fehler beim Exportieren der Protokolle.')
    }
  }

  // ===== History =====
  const handleShowHistory = async () => {
    if (!session) return
    const patientIds = session.patient_ids || []
    if (patientIds.length === 0) {
      alert('Kein Patient mit dieser Sitzung verknüpft.')
      return
    }
    setShowHistoryModal(true)
    setHistoryLoading(true)
    setSelectedHistoryProtocol(null)
    try {
      const response = await protocolService.getProtocolsForPatient(patientIds[0])
      setPatientProtocols(response.data || [])
    } catch (error) {
      console.error('Failed to load patient protocols:', error)
      setPatientProtocols([])
    } finally {
      setHistoryLoading(false)
    }
  }

  // Build a structured protocol draft from the session's transcript and drop it
  // into the editor — the transcript→protocol AI that used to live only on the
  // separate recording page, now right where the protocol is written.
  const handleAiDraft = async () => {
    const transcript = (transcriptResult || protocol?.audio_transcription || '').trim()
    if (!transcript) {
      alert('Kein Transkript vorhanden. Lade zuerst eine Aufnahme hoch und transkribiere sie.')
      return
    }
    if (!editorRef.current || pendingAiEdit) return
    const cur = editorRef.current.innerHTML.trim()
    const isEmptyOrTemplate =
      !cur || cur === '<br>' || cur === '<p><br></p>' || cur === PROTOCOL_TEMPLATE.trim()
    if (!isEmptyOrTemplate && !confirm('Aktuellen Protokolltext durch den KI-Entwurf ersetzen?')) return
    setAiDrafting(true)
    try {
      const patientLabel = (session?.patient_ids || [])
        .map((pid: number) => patients.find((p: any) => p.id === pid)?.pseudonym)
        .filter(Boolean)
        .join(', ')
      const labelHint = [patientLabel, protocolTitle].filter(Boolean).join(' – ')
      const draft = await generateProtocol(transcript, labelHint)
      const html = draft
        .split(/\n{2,}/)
        .filter(p => p.trim())
        .map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`)
        .join('')
      editorRef.current.innerHTML = html || `<p>${draft}</p>`
      markChanged()
      setTab('text')
    } catch {
      alert('KI-Entwurf fehlgeschlagen. Läuft das Modell (MLX)?')
    } finally {
      setAiDrafting(false)
    }
  }

  const handleLoadTemplate = () => {
    if (!editorRef.current || pendingAiEdit) return
    const currentContent = editorRef.current.innerHTML.trim()
    const isBasicallyEmpty = !currentContent || currentContent === '<br>' || currentContent === '<p><br></p>'

    if (!isBasicallyEmpty) {
      if (!confirm('Das aktuelle Protokoll ist nicht leer. Möchtest du die Vorlage trotzdem anhängen?')) return
      editorRef.current.innerHTML += PROTOCOL_TEMPLATE
    } else {
      editorRef.current.innerHTML = PROTOCOL_TEMPLATE
    }
    markChanged()
  }

  // ===== AI ghost text =====
  const removeGhostText = useCallback(() => {
    if (!editorRef.current) return
    editorRef.current.querySelectorAll('.ai-ghost-text').forEach(el => el.remove())
  }, [])

  const insertGhostText = useCallback((text: string) => {
    if (!editorRef.current) return
    removeGhostText()
    const ghostSpan = document.createElement('span')
    ghostSpan.className = 'ai-ghost-text'
    ghostSpan.contentEditable = 'false'
    ghostSpan.textContent = text
    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      range.collapse(false)
      range.insertNode(ghostSpan)
      range.setStartBefore(ghostSpan)
      range.setEndBefore(ghostSpan)
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      editorRef.current.appendChild(ghostSpan)
    }
  }, [removeGhostText])

  const execFormat = (command: string, value?: string) => {
    document.execCommand(command, false, value)
    editorRef.current?.focus()
    markChanged()
  }

  const requestAiSuggestion = useCallback(async () => {
    if (!aiTabMode || !editorRef.current) return
    removeGhostText()
    const text = editorRef.current.innerText || ''
    if (text.trim().length < 10) {
      setAiSuggestion('')
      return
    }
    setAiLoading(true)
    try {
      let context: string | undefined

      // Memory Mode: recent protocols of the same patient as extra context
      if (memoryMode) {
        const patientId = session?.patient_ids?.[0]
        if (patientId) {
          try {
            const histRes = await protocolService.getProtocolsForPatient(patientId)
            const recent = (histRes.data || [])
              .filter((p: any) => p.session_id !== sessionId)
              .slice(0, 3)
              .map((p: any) => `Datum: ${p.session_date}\nTyp: ${p.session_type}\nInhalt: ${stripHtml(p.protocol_text || '').substring(0, 500)}...`)
              .join('\n\n')
            if (recent) context = recent
          } catch (err) {
            console.error('Failed to load history for AI context', err)
          }
        }
      }

      // Trim to last 400 chars — 3b model degrades on long context
      const trimmedText = text.length > 400 ? text.slice(-400) : text
      const response = await aiService.inlineSuggest(trimmedText, context || undefined)
      if (response.data?.suggestion) {
        setAiSuggestion(response.data.suggestion)
        insertGhostText(response.data.suggestion)
      } else {
        setAiSuggestion('')
      }
    } catch (error) {
      console.error('AI suggestion error:', error)
      setAiSuggestion('')
    } finally {
      setAiLoading(false)
    }
  }, [aiTabMode, memoryMode, session, sessionId, removeGhostText, insertGhostText])

  const handleEditorInput = () => {
    removeGhostText()
    setAiSuggestion('')
    markChanged()
    if (aiTabMode) {
      if (aiDebounceRef.current) clearTimeout(aiDebounceRef.current)
      aiDebounceRef.current = setTimeout(() => requestAiSuggestion(), 800)
    }
  }

  const acceptGhostText = () => {
    if (!editorRef.current) return
    const ghost = editorRef.current.querySelector('.ai-ghost-text')
    if (!ghost) return
    const textNode = document.createTextNode(ghost.textContent || '')
    ghost.replaceWith(textNode)
    const selection = window.getSelection()
    if (selection) {
      const range = document.createRange()
      range.setStartAfter(textNode)
      range.setEndAfter(textNode)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    setAiSuggestion('')
    markChanged()
  }

  const handleEditorKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Tab' && aiSuggestion && aiTabMode) {
      e.preventDefault()
      acceptGhostText()
      return
    }
    if (e.key === 'Escape' && aiSuggestion) {
      e.preventDefault()
      removeGhostText()
      setAiSuggestion('')
      return
    }
    if (e.ctrlKey && e.key === 'b') { e.preventDefault(); execFormat('bold') }
    if (e.ctrlKey && e.key === 'i') { e.preventDefault(); execFormat('italic') }
    if (e.ctrlKey && e.key === 'u') { e.preventDefault(); execFormat('underline') }
    if (e.ctrlKey && e.key === 's') { e.preventDefault(); handleSave() }
  }

  // ===== AI Chat edit suggestions (diff view) =====
  const getProtocolHtml = useCallback(() => {
    removeGhostText()
    return editorRef.current?.innerHTML || ''
  }, [removeGhostText])

  const handleAiEditProposal = useCallback((newHtml: string, _summary: string) => {
    if (!editorRef.current) return
    removeGhostText()
    setAiSuggestion('')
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
    markChanged()
  }

  const declineAiEdit = () => {
    if (!editorRef.current || !pendingAiEdit) return
    editorRef.current.innerHTML = pendingAiEdit.oldHtml
    setPendingAiEdit(null)
  }

  // Per-hunk accept/reject: resolve a single change in place. When the last
  // hunk is resolved the document is final and editing resumes.
  const resolveHunk = (hunkEl: Element, accept: boolean) => {
    const unwrap = (el: Element) => {
      const parent = el.parentNode
      if (!parent) return
      while (el.firstChild) parent.insertBefore(el.firstChild, el)
      parent.removeChild(el)
    }
    hunkEl.querySelector('.ai-hunk-controls')?.remove()
    if (accept) {
      hunkEl.querySelectorAll('del.ai-diff-del, .ai-diff-removed').forEach(e => e.remove())
      hunkEl.querySelectorAll('ins.ai-diff-ins, .ai-diff-added').forEach(unwrap)
    } else {
      hunkEl.querySelectorAll('ins.ai-diff-ins, .ai-diff-added').forEach(e => e.remove())
      hunkEl.querySelectorAll('del.ai-diff-del, .ai-diff-removed').forEach(unwrap)
    }
    unwrap(hunkEl)
    if (editorRef.current && !editorRef.current.querySelector('.ai-hunk')) {
      setPendingAiEdit(null)
      markChanged()
    }
  }

  const handleEditorClick = (e: React.MouseEvent) => {
    if (!pendingAiEdit) return
    const btn = (e.target as HTMLElement).closest('[data-act]')
    if (!btn) return
    e.preventDefault()
    e.stopPropagation()
    const hunkEl = btn.closest('.ai-hunk')
    if (hunkEl) resolveHunk(hunkEl, btn.getAttribute('data-act') === 'accept')
  }

  // ===== Chat assistant bridge =====
  const { setChatContext, setIsOpen, setWindowMode, setChatMode, setSelectedProtocolText, setPendingProtocolSelection } = useChatAssistant()

  // Right-click context menu state (keeps the live selection range so an
  // inline rewrite can replace exactly that passage later)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; text: string; range: Range } | null>(null)
  const [inlineRewriteLoading, setInlineRewriteLoading] = useState(false)

  const handleEditorContextMenu = useCallback((e: React.MouseEvent) => {
    const sel = window.getSelection()
    const text = sel?.toString()?.trim()
    if (text && text.length > 0 && sel && sel.rangeCount > 0) {
      e.preventDefault()
      setContextMenu({ x: e.clientX, y: e.clientY, text, range: sel.getRangeAt(0).cloneRange() })
    }
  }, [])

  // Inline rewrite: ask the AI to reformulate the selected passage and show
  // the result directly in the editor as an accept/reject diff — no chat.
  const handleContextMenuRewrite = useCallback(async () => {
    if (!contextMenu || !editorRef.current) return
    const { range } = contextMenu
    setContextMenu(null)
    setInlineRewriteLoading(true)
    try {
      const patientId = session?.patient_ids?.[0]

      const selDiv = document.createElement('div')
      selDiv.appendChild(range.cloneContents())
      const selectedHtml = selDiv.innerHTML.trim()
      const fullText = (editorRef.current.innerText || '').trim()

      const instruction =
        'Formuliere AUSSCHLIESSLICH den unten als HTML übergebenen, markierten Abschnitt eines Therapie-Sitzungsprotokolls sprachlich klarer und professioneller um. ' +
        'Behalte Inhalt, Bedeutung, Fakten und alle vorhandenen HTML-Formatierungen (z. B. <strong>, <em>, Listen) exakt bei. ' +
        'Gib nur den umformulierten Abschnitt als gültiges HTML zurück – ohne Einleitung, ohne Anführungszeichen, ohne den restlichen Protokolltext.\n\n' +
        `Gesamter Protokolltext (nur als Kontext, NICHT zurückgeben):\n"""\n${fullText.slice(0, 3000)}\n"""`

      const resp = await aiService.suggestProtocolEdit(
        instruction, selectedHtml || `<p>${contextMenu.text}</p>`, [], patientId
      )
      const newHtml = (resp.data?.updated_html || '').replace(/```[a-zA-Z0-9_-]*\n?/g, '').trim()
      if (!newHtml || !stripHtml(newHtml).trim()) {
        alert('Es konnte keine Umformulierung erstellt werden.')
        return
      }

      // Build the inserted nodes, unwrapping a single block wrapper so an inline
      // selection stays inline (and doesn't gain a stray <p>).
      const tmp = document.createElement('div')
      tmp.innerHTML = newHtml
      let nodes = Array.from(tmp.childNodes)
      if (nodes.length === 1 && nodes[0].nodeType === Node.ELEMENT_NODE && /^(P|DIV)$/.test((nodes[0] as Element).tagName)) {
        nodes = Array.from((nodes[0] as Element).childNodes)
      }

      // Replace the selected range, read the resulting full HTML, then restore
      // the original so handleAiEditProposal can diff old vs. new.
      const oldFull = editorRef.current.innerHTML
      range.deleteContents()
      const frag = document.createDocumentFragment()
      nodes.forEach(n => frag.appendChild(n))
      range.insertNode(frag)
      const newFull = editorRef.current.innerHTML
      editorRef.current.innerHTML = oldFull
      handleAiEditProposal(newFull, 'Abschnitt umgeschrieben')
    } catch (err) {
      console.error('Inline rewrite failed', err)
      alert('Fehler bei der Umformulierung.')
    } finally {
      setInlineRewriteLoading(false)
    }
  }, [contextMenu, session, handleAiEditProposal])

  const handleContextMenuAddToChat = useCallback(() => {
    if (!contextMenu) return
    setSelectedProtocolText(contextMenu.text)
    setContextMenu(null)
  }, [contextMenu, setSelectedProtocolText])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  // Stage the current editor selection. It is NOT linked into the chat yet —
  // that only happens when the user focuses the chat input while a selection
  // is still active (see PatientChatWidget). Clears when nothing is selected.
  const handleEditorMouseUp = useCallback(() => {
    const sel = window.getSelection()
    const text = sel?.toString()?.trim()
    setPendingProtocolSelection(text && text.length > 0 ? text : null)
  }, [setPendingProtocolSelection])

  useEffect(() => {
    if (!bridgeChat) return
    const patientId = session?.patient_ids?.[0]
    const patient = patientId ? patients.find(p => p.id === patientId) : undefined
    setChatContext({
      patientId,
      patientName: patient ? (patient.pseudonym || `Patient ${patientId}`) : undefined,
      sessionId,
      protocolEditor: {
        getProtocolHtml,
        onEditProposal: handleAiEditProposal,
        hasPendingEdit: !!pendingAiEdit,
        getAttachments: () => attachments
          .filter(a => a.mime_type?.startsWith('image/'))
          .map(a => ({ id: a.id, filename: a.filename, mime_type: a.mime_type, hasDescription: !!a.ai_description })),
      },
    })
    setIsOpen(true)
    setWindowMode('sidebar')
    setChatMode('edit')

    return () => { setChatContext({}) }
  }, [bridgeChat, sessionId, session, patients, pendingAiEdit, attachments, getProtocolHtml, handleAiEditProposal,
    setChatContext, setIsOpen, setWindowMode, setChatMode])

  const sessionType = sessionTypes.find(t => t.id === session?.session_type_id)
  const sessionPatients = (session?.patient_ids || [])
    .map((pid: number) => patients.find(p => p.id === pid)?.pseudonym)
    .filter(Boolean)

  const attachmentCount = attachments.length

  return (
    <>
      {showSessionDetails && session && (
        <div className="session-details-card">
          <div className="detail-item">
            <span className="detail-label">Datum:</span> {session.date}
          </div>
          <div className="detail-item">
            <span className="detail-label">Typ:</span> {sessionType?.name || 'Unbekannt'}
          </div>
          {sessionPatients.length > 0 && (
            <div className="detail-item">
              <span className="detail-label">Patient:innen:</span> {sessionPatients.join(', ')}
            </div>
          )}
          <div className="detail-item">
            <span className="detail-label">Dauer:</span> {session.duration_hours} h
          </div>
        </div>
      )}

      <div className="pe">
        {/* Action bar: title, save state, primary save, everything else in a menu */}
        <div className="pe-bar">
          <input
            type="text"
            className="pe-title"
            placeholder="Protokoll-Titel…"
            value={protocolTitle}
            onChange={(e) => { setProtocolTitle(e.target.value); markChanged() }}
          />
          {headerExtra}
          <span className={`pe-status ${saveStatus}`}>
            {saveStatus === 'saved' && <><Check size={13} /> Gespeichert</>}
            {saveStatus === 'unsaved' && <><span className="dot" /> Nicht gespeichert</>}
            {saveStatus === 'saving' && <><Loader2 size={13} className="spin" /> Speichert…</>}
          </span>
          <button
            className="btn primary"
            onClick={handleSave}
            disabled={saving || !!pendingAiEdit || saveStatus === 'saved'}
            title="Speichern (Strg+S)"
          >
            <Save size={14} /> Speichern
          </button>
          <div className="pe-menu-wrap" ref={menuRef}>
            <button className="btn icon" onClick={() => setMenuOpen(o => !o)} title="Weitere Aktionen">
              <MoreHorizontal size={16} />
            </button>
            {menuOpen && (
              <div className="pe-menu">
                <button onClick={() => { setMenuOpen(false); setTab('text'); handleLoadTemplate() }}>
                  <LayoutTemplate size={14} /> Vorlage einfügen
                </button>
                <button onClick={() => { setMenuOpen(false); handleShowHistory() }}>
                  <History size={14} /> Frühere Protokolle
                </button>
                {onSessionReassigned && (
                  <button onClick={() => { setMenuOpen(false); openReassign() }}>
                    <Shuffle size={14} /> Sitzung ändern
                  </button>
                )}
                <div className="sep" />
                <button onClick={() => { setMenuOpen(false); handleExportWord() }}>
                  <FileDown size={14} /> Als Word exportieren
                </button>
                <button onClick={() => { setMenuOpen(false); handleExportAllWord() }}>
                  <FileDown size={14} /> Alle Protokolle exportieren
                </button>
                {protocol && (
                  <>
                    <div className="sep" />
                    <button className="danger" onClick={() => { setMenuOpen(false); handleDeleteProtocol() }}>
                      <Trash2 size={14} /> Protokoll löschen
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="pe-tabs">
          <button className={`pe-tab ${tab === 'text' ? 'active' : ''}`} onClick={() => setTab('text')}>
            <FileText size={14} /> Protokoll
          </button>
          <button className={`pe-tab ${tab === 'audio' ? 'active' : ''}`} onClick={() => setTab('audio')}>
            <Mic size={14} /> Transkription
          </button>
          <button className={`pe-tab ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
            <Paperclip size={14} /> Anhänge
            {attachmentCount > 0 && <span className="count">{attachmentCount}</span>}
          </button>
        </div>

        {/* ===== Protokoll =====
            Kept mounted and hidden rather than unmounted: the editor holds its
            content in the contentEditable node itself, so remounting it would
            discard unsaved text. */}
        <div style={{ display: tab === 'text' ? undefined : 'none' }}>
            {protocol && (
              <div className="pe-meta">
                <span>Version {protocol.version}</span>
                {protocol.updated_at && <span>Bearbeitet: {new Date(protocol.updated_at).toLocaleString('de-DE')}</span>}
              </div>
            )}

            <div className="editor-toolbar">
              <div className="toolbar-group">
                <button className="toolbar-btn" onClick={() => execFormat('bold')} title="Fett (Strg+B)"><b>B</b></button>
                <button className="toolbar-btn" onClick={() => execFormat('italic')} title="Kursiv (Strg+I)"><i>I</i></button>
                <button className="toolbar-btn" onClick={() => execFormat('underline')} title="Unterstrichen (Strg+U)"><u>U</u></button>
              </div>
              <div className="toolbar-separator" />
              <div className="toolbar-group">
                <button className="toolbar-btn" onClick={() => execFormat('formatBlock', 'h2')} title="Überschrift">H2</button>
                <button className="toolbar-btn" onClick={() => execFormat('formatBlock', 'h3')} title="Unterüberschrift">H3</button>
                <button className="toolbar-btn" onClick={() => execFormat('formatBlock', 'p')} title="Absatz">¶</button>
              </div>
              <div className="toolbar-separator" />
              <div className="toolbar-group">
                <button className="toolbar-btn" onClick={() => execFormat('insertUnorderedList')} title="Aufzählung">•</button>
                <button className="toolbar-btn" onClick={() => execFormat('insertOrderedList')} title="Nummerierung">1.</button>
                <button className="toolbar-btn" onClick={() => execFormat('removeFormat')} title="Formatierung entfernen"><X size={14} /></button>
              </div>

              <div className="pe-ai">
                <label className={aiTabMode ? 'on' : ''} title="Tab vervollständigt den Satz mit der KI">
                  <input
                    type="checkbox"
                    checked={aiTabMode}
                    onChange={(e) => { setAiTabMode(e.target.checked); if (!e.target.checked) setAiSuggestion('') }}
                  />
                  <Sparkles size={13} /> Tab-Vorschläge
                </label>
                <label
                  className={memoryMode ? 'on' : ''}
                  title="Sendet die letzten Protokolle dieser Patient:in als Kontext an die KI"
                >
                  <input type="checkbox" checked={memoryMode} onChange={(e) => setMemoryMode(e.target.checked)} />
                  Verlauf als Kontext
                </label>
                {aiLoading && <Loader2 size={13} className="spin" />}
              </div>
            </div>

            {pendingAiEdit && (
              <div className="ai-edit-bar">
                <span className="ai-edit-bar-label">
                  <Sparkles size={14} style={{ verticalAlign: -2 }} /> KI-Änderungsvorschlag – einzelne Änderungen mit <Check size={12} style={{ verticalAlign: -2 }} />/<X size={12} style={{ verticalAlign: -2 }} /> direkt im Text annehmen oder verwerfen
                </span>
                <div className="ai-edit-bar-actions">
                  <button className="ai-edit-accept" onClick={acceptAiEdit}><Check size={14} /> Alle übernehmen</button>
                  <button className="ai-edit-decline" onClick={declineAiEdit}><X size={14} /> Alle ablehnen</button>
                </div>
              </div>
            )}

            {inlineRewriteLoading && (
              <div className="ai-inline-rewrite-overlay">
                <span className="ai-inline-rewrite-spinner" />
                <span>KI schreibt den Abschnitt um…</span>
              </div>
            )}

            <div
              ref={editorRef}
              className={`pe-editor ${pendingAiEdit ? 'ai-diff-pending' : ''}`}
              contentEditable={!pendingAiEdit}
              data-placeholder="Hier schreiben – oder über das Menü rechts oben eine Vorlage einfügen."
              onInput={handleEditorInput}
              onKeyDown={handleEditorKeyDown}
              onContextMenu={handleEditorContextMenu}
              onMouseUp={handleEditorMouseUp}
              onClick={handleEditorClick}
              suppressContentEditableWarning
            />

            {contextMenu && (
              <div
                className="protocol-context-menu"
                style={{ position: 'fixed', top: contextMenu.y, left: contextMenu.x, zIndex: 9999 }}
                onClick={e => e.stopPropagation()}
              >
                <button onClick={handleContextMenuRewrite}>
                  <Sparkles size={15} /> Umschreiben (KI)
                </button>
                <button onClick={handleContextMenuAddToChat}>
                  <MessageSquare size={15} /> An Chat senden
                </button>
              </div>
            )}

            {aiSuggestion && (
              <div className="ai-hint">
                <Lightbulb size={13} style={{ verticalAlign: -2 }} /> <kbd>Tab</kbd> zum Übernehmen · <kbd>Esc</kbd> zum Verwerfen
              </div>
            )}
        </div>

        {/* ===== Transkription ===== */}
        {tab === 'audio' && (
          <div className="pe-panel">
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,.m4a,.wav,.mp3,.ogg,.webm"
              style={{ display: 'none' }}
              onChange={handleTranscribe}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => audioInputRef.current?.click()} disabled={transcribing}>
                {transcribing ? <Loader2 size={14} className="spin" /> : <Mic size={14} />}
                {transcribing ? 'Transkribiere…' : 'Audio hochladen & transkribieren'}
              </button>
              <button
                className="btn primary"
                onClick={handleAiDraft}
                disabled={aiDrafting || (!transcriptResult && !protocol?.audio_transcription)}
                title="Aus dem Transkript einen strukturierten Protokoll-Entwurf erzeugen"
              >
                {aiDrafting ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                {aiDrafting ? 'KI schreibt…' : 'KI-Entwurf erstellen'}
              </button>
              {transcribing && <span style={{ fontSize: '13px', color: 'var(--muted)' }}>whisper large-v3-turbo läuft…</span>}
            </div>

            {transcriptResult ? (
              <div style={{ marginTop: '14px' }}>
                <textarea readOnly value={transcriptResult} rows={10} className="ws-textarea" style={{ lineHeight: 1.6 }} />
                <div style={{ marginTop: '8px', display: 'flex', gap: '8px' }}>
                  <button className="btn primary" onClick={insertTranscriptIntoEditor}>
                    In Protokoll einfügen
                  </button>
                  <button className="btn" onClick={() => setTranscriptResult('')}>Verwerfen</button>
                </div>
              </div>
            ) : !transcribing && (
              <p className="pe-empty" style={{ paddingBottom: 0 }}>
                Lade eine Aufnahme hoch — der Text landet danach auf Knopfdruck im Protokoll.
              </p>
            )}

            {protocol?.audio_transcription && (
              <div style={{ marginTop: '20px' }}>
                <h3 style={{ fontSize: '14px', margin: '0 0 8px' }}>Transkription dieser Sitzung</h3>
                <p style={{ whiteSpace: 'pre-wrap', background: 'var(--surface-2)', border: '1px solid var(--border)', padding: '14px', borderRadius: 'var(--radius-sm)', lineHeight: 1.6, fontSize: '13px' }}>
                  {protocol.audio_transcription}
                </p>
              </div>
            )}
          </div>
        )}

        {/* ===== Anhänge ===== */}
        {tab === 'files' && (
          <div className="pe-panel">
            <div className="pe-drop">
              <div>Bilder, PDFs und Audiodateien zu dieser Sitzung</div>
              <input type="file" accept="image/*,application/pdf,audio/*" onChange={handleFileUpload} disabled={uploadingFile} />
              {uploadingFile && <div style={{ marginTop: 6 }}>Lädt hoch…</div>}
            </div>

            {attachments.length === 0 ? (
              <p className="pe-empty" style={{ padding: '24px 0 8px' }}>Noch keine Anhänge.</p>
            ) : (
              <div className="ws-table-scroll">
                <table className="list-table">
                  <thead>
                    <tr><th></th><th>Dateiname</th><th className="num">Größe</th><th>Hochgeladen</th><th className="sticky-end">Aktionen</th></tr>
                  </thead>
                  <tbody>
                    {attachments.map(attachment => (
                      <Fragment key={attachment.id}>
                      <tr>
                        <td>
                          {attachment.mime_type?.startsWith('image/') ? <ImageIcon size={16} />
                            : attachment.mime_type?.startsWith('audio/') ? <Music size={16} />
                              : <FileText size={16} />}
                        </td>
                        <td>
                          {attachment.filename}
                          {attachment.ai_description && (
                            <span title="KI-Beschreibung vorhanden" style={{ marginLeft: 6 }}><Sparkles size={12} style={{ verticalAlign: -1 }} /></span>
                          )}
                        </td>
                        <td className="num">{(attachment.file_size / 1024).toFixed(0)} KB</td>
                        <td>{attachment.created_at ? new Date(attachment.created_at).toLocaleDateString('de-DE') : '—'}</td>
                        <td className="sticky-end">
                          <span className="row-actions">
                            {attachment.mime_type?.startsWith('image/') && (
                              <button
                                className="btn sm"
                                onClick={() => handleAnalyzeAttachment(attachment)}
                                disabled={analyzingId === attachment.id}
                                title="Bild von KI analysieren lassen (Text + Inhalt)"
                              >
                                {analyzingId === attachment.id
                                  ? <><Loader2 size={13} className="spin" /> Analysiere…</>
                                  : (attachment.ai_description ? 'Neu analysieren' : 'Analysieren')}
                              </button>
                            )}
                            {isPreviewable(attachment.mime_type) && (
                              <button className="btn sm" onClick={() => handlePreviewAttachment(attachment)}>
                                {previewAttachment?.id === attachment.id ? 'Schließen' : 'Vorschau'}
                              </button>
                            )}
                            <button className="btn icon" onClick={() => handleDownloadAttachment(attachment)} title="Herunterladen">
                              <Download size={14} />
                            </button>
                            <button className="btn icon danger" onClick={() => handleDeleteAttachment(attachment.id)} title="Löschen">
                              <Trash2 size={14} />
                            </button>
                          </span>
                        </td>
                      </tr>
                      {attachment.ai_description && (
                        <tr>
                          <td></td>
                          <td colSpan={4} style={{ paddingBottom: 12 }}>
                            <div style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'pre-wrap', background: 'var(--surface-2)', padding: '8px 10px', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border)' }}>
                              <div style={{ fontWeight: 600, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 5 }}><Sparkles size={13} /> KI-Beschreibung</div>
                              {attachment.ai_description}
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {previewAttachment && (
              <div style={{ marginTop: '16px', padding: '12px', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '13px', color: 'var(--muted)', marginBottom: '8px', fontWeight: 600 }}>
                  {previewAttachment.filename}
                </div>
                {previewAttachment.mime.startsWith('image/') && (
                  <img src={previewAttachment.url} alt={previewAttachment.filename} style={{ maxWidth: '100%', maxHeight: '420px', borderRadius: 'var(--radius-xs)' }} />
                )}
                {previewAttachment.mime.startsWith('audio/') && (
                  <audio controls src={previewAttachment.url} style={{ width: '100%' }} />
                )}
                {previewAttachment.mime === 'application/pdf' && (
                  <iframe src={previewAttachment.url} title={previewAttachment.filename} style={{ width: '100%', height: '500px', border: 'none', borderRadius: 'var(--radius-xs)' }} />
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Reassign (change session attribution) modal */}
      {showReassign && (
        <div className="modal-backdrop" onClick={() => setShowReassign(false)}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '650px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <div style={{ flex: 1, paddingRight: '16px' }}>
                <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Sitzung ändern</h2>
                <p style={{ margin: '4px 0 12px', fontSize: '13px', color: 'var(--muted)' }}>Wähle die Sitzung, der dieses Protokoll zugeordnet werden soll.</p>
                <input
                  type="text"
                  className="protocol-search-input"
                  style={{ width: '100%', padding: '10px 14px', fontSize: '14px' }}
                  placeholder="Suchen nach Datum, Typ, Patient oder EPM..."
                  value={reassignFilter}
                  onChange={(e) => setReassignFilter(e.target.value)}
                  autoFocus
                />
              </div>
              <button onClick={() => setShowReassign(false)} className="btn icon"><X size={16} /></button>
            </div>
            <div className="ws-modal-body" style={{ maxHeight: '60vh', padding: 0 }}>
              {reassigning && (
                <div style={{ padding: '10px 16px', fontSize: '13px', color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Loader2 size={14} className="spin" /> Hänge Protokoll um…
                </div>
              )}
              <table className="session-select-table">
                <thead>
                  <tr><th>Datum</th><th>Typ</th><th>Patient(en)</th><th>EPM</th></tr>
                </thead>
                <tbody>
                  {sessions.filter(s => {
                    if (s.id === sessionId) return false
                    if (!reassignFilter.trim()) return true
                    const search = reassignFilter.toLowerCase()
                    const type = sessionTypes.find(t => t.id === s.session_type_id)
                    const typeName = type?.name || 'Sitzung'
                    const sp = (s.patient_ids || []).map((pid: number) => patients.find(pat => pat.id === pid)?.pseudonym || '').filter(Boolean).join(', ')
                    return (
                      (s.date || '').toLowerCase().includes(search) ||
                      typeName.toLowerCase().includes(search) ||
                      sp.toLowerCase().includes(search) ||
                      (s.epm || '').toLowerCase().includes(search)
                    )
                  }).map(s => {
                    const type = sessionTypes.find(t => t.id === s.session_type_id)
                    const sp = (s.patient_ids || []).map((pid: number) => patients.find(pat => pat.id === pid)?.pseudonym).filter(Boolean)
                    return (
                      <tr
                        key={s.id}
                        className="session-select-item"
                        onClick={() => { if (!reassigning) handleReassign(s.id) }}
                      >
                        <td style={{ width: '120px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <Calendar size={15} style={{ color: 'var(--muted-2)' }} />
                            {s.date}
                          </div>
                        </td>
                        <td><span className="session-type-badge">{type?.name || 'Sitzung'}</span></td>
                        <td>
                          {sp.length > 0 ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <UserIcon size={14} style={{ color: 'var(--muted-2)' }} />
                              {sp.join(', ')}
                            </div>
                          ) : (
                            <span style={{ color: 'var(--border-strong)' }}>Kein Patient</span>
                          )}
                        </td>
                        <td>
                          {s.epm ? <span className="session-epm-badge">{s.epm}</span> : <span style={{ color: 'var(--border-strong)' }}>-</span>}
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

      {/* History Modal */}
      {showHistoryModal && (
        <div className="modal-backdrop" onClick={() => setShowHistoryModal(false)}>
          <div className="history-modal" onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}><History size={20} /> Protokoll-Historie</h2>
              <button
                onClick={() => setShowHistoryModal(false)}
                className="btn icon"
                title="Schließen"
              ><X size={20} /></button>
            </div>
            {historyLoading ? (
              <p>Lade Protokolle...</p>
            ) : patientProtocols.length === 0 ? (
              <p style={{ color: 'var(--muted)', fontStyle: 'italic' }}>Keine Protokolle für diesen Patienten vorhanden.</p>
            ) : (
              <div className="history-layout">
                <div className="history-list">
                  {patientProtocols.map(p => (
                    <div
                      key={p.id}
                      className={`history-item ${selectedHistoryProtocol?.id === p.id ? 'active' : ''}`}
                      onClick={() => setSelectedHistoryProtocol(p)}
                    >
                      <div className="history-item-date">{p.session_date}</div>
                      <div className="history-item-type">{p.session_type}</div>
                      {p.protocol_title && <div className="history-item-title">{p.protocol_title}</div>}
                    </div>
                  ))}
                </div>
                <div className="history-preview">
                  {selectedHistoryProtocol ? (
                    <>
                      <h3 style={{ marginTop: 0, color: 'var(--text)' }}>
                        {selectedHistoryProtocol.protocol_title || 'Ohne Titel'}
                      </h3>
                      <div className="history-meta">
                        <Calendar size={13} style={{ verticalAlign: -2 }} /> {selectedHistoryProtocol.session_date} · {selectedHistoryProtocol.session_type}
                        {selectedHistoryProtocol.updated_at && (
                          <> · <Pencil size={12} style={{ verticalAlign: -2 }} /> {new Date(selectedHistoryProtocol.updated_at).toLocaleString('de-DE')}</>
                        )}
                      </div>
                      <div
                        className="history-content"
                        dangerouslySetInnerHTML={{ __html: selectedHistoryProtocol.protocol_text || '<em>Kein Text</em>' }}
                      />
                    </>
                  ) : (
                    <p style={{ color: 'var(--muted-2)', fontStyle: 'italic', textAlign: 'center', marginTop: '40px' }}>
                      Wähle ein Protokoll aus der Liste aus.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}

// ISO (YYYY-MM-DD) → German DD.MM.YYYY. Leaves already-German / unknown as-is.
function formatDeDate(d?: string | null): string {
  if (!d) return ''
  const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d)
}

// Pull the session number out of a "Sitzung Nr.: N" style title.
function parseSessionNo(title?: string | null): string {
  const m = (title || '').match(/sitzung\s*nr\.?\s*:?\s*(\d+)/i)
  return m ? m[1] : ''
}

// Default title for a new protocol: bump the session number found in the
// patient's last protocol title by one, and append the current EPM code.
function buildDefaultProtocolTitle(lastTitle?: string | null, epm?: string | null): string {
  const epmSuffix = epm ? `; ${epm}` : ''
  const lastNo = parseSessionNo(lastTitle)
  if (lastNo) return `Sitzung Nr.: ${parseInt(lastNo, 10) + 1}${epmSuffix}`
  return epm ? `Sitzung Nr.: 1${epmSuffix}` : ''
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

interface Section {
  pseudonym?: string
  date?: string | null
  sessionNo?: string
  epm?: string | null
  sessionType?: string | null
  title?: string
  bodyHtml: string
  pageBreak?: boolean
}

// One protocol block: a header card mirroring the Word-import mask (Behandlungs-
// protokoll + Patient*in / Datum / Sitzung Nr.), then the body. The header row is
// laid out as a table so a re-import recognises the fields and round-trips.
function protocolSection(s: Section): string {
  const date = formatDeDate(s.date)
  const cells: string[] = []
  if (s.pseudonym) cells.push(`<td class="mc"><span class="ml">Patient*in:</span> ${esc(s.pseudonym)}</td>`)
  if (date) cells.push(`<td class="mc"><span class="ml">Datum:</span> ${esc(date)}</td>`)
  if (s.sessionNo) cells.push(`<td class="mc"><span class="ml">Sitzung Nr.:</span> ${esc(s.sessionNo)}</td>`)
  const sub = [s.sessionType, s.epm].filter(Boolean).map(x => esc(String(x))).join(' · ')

  return `
    <div class="protocol"${s.pageBreak ? ' style="page-break-after: always;"' : ''}>
      <div class="doc-kicker">Behandlungsprotokoll</div>
      <table class="meta-table"><tr>${cells.join('')}</tr></table>
      ${sub ? `<div class="sub">${sub}</div>` : ''}
      ${s.title ? `<h1>${esc(s.title)}</h1>` : ''}
      <div class="body">${s.bodyHtml}</div>
    </div>`
}

// Wrap protocol section(s) in a styled Word (HTML) document.
function wordDoc(title: string, inner: string): string {
  return `
    <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
    <head><meta charset="utf-8"><title>${esc(title)}</title>
    <style>
      body { font-family: Calibri, Arial, sans-serif; font-size: 12pt; line-height: 1.6; color: #2c3e50; margin: 2cm; }
      .doc-kicker { font-size: 10pt; letter-spacing: 1px; text-transform: uppercase; color: #3498db; font-weight: bold; margin-bottom: 4pt; }
      .meta-table { width: 100%; border-collapse: collapse; margin: 0 0 4pt; border-left: 4px solid #3498db; background-color: #f8f9fa; }
      .meta-table td.mc { padding: 6pt 12pt; font-size: 11pt; }
      .meta-table .ml { color: #7f8c8d; font-size: 9pt; text-transform: uppercase; letter-spacing: 0.5px; }
      .sub { color: #7f8c8d; font-size: 10pt; margin: 0 0 12pt; padding-left: 12pt; }
      h1 { font-size: 18pt; color: #2c3e50; border-bottom: 2px solid #3498db; padding-bottom: 6px; margin-top: 6pt; }
      h2 { font-size: 14pt; color: #34495e; margin-top: 12pt; }
      h3 { font-size: 12pt; color: #555; }
      .body p { margin: 6pt 0; }
      .body ul { margin: 6pt 0; padding-left: 24pt; }
      .protocol + .protocol { margin-top: 24pt; }
    </style></head>
    <body>${inner}</body></html>
  `
}

function downloadDoc(html: string, title: string) {
  const blob = new Blob(['\ufeff', html], { type: 'application/msword' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${title.replace(/[^a-zA-Z0-9äöüÄÖÜß\- ]/g, '_')}.doc`
  a.click()
  URL.revokeObjectURL(url)
}

// Helper to strip HTML for preview text
export function stripHtml(html: string): string {
  const tmp = document.createElement('div')
  tmp.innerHTML = html
  return tmp.textContent || tmp.innerText || ''
}
