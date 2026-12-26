import React, { useState, useRef, useEffect, useCallback } from 'react'
import {
    aiService, sessionService, patientService, protocolService, chatConversationService, wikiService,
    supervisionService, antraegeService, diagnoseService,
    getAiProvider, setAiProvider, getEnabledAiProviders, getAiLocalModel, setAiLocalModel, getAiReasoning, setAiReasoning,
    getAiAzureModel, setAiAzureModel, getAiGoogleModel, setAiGoogleModel,
    getAiAnthropicModel, setAiAnthropicModel,
    type AiProvider, type AiLocalModel, type AiAzureModel, type AiGoogleModel, type ConversationSummary,
} from '../services/api'
import { useChatAssistant } from '../contexts/ChatAssistantContext'
import { useModelResidency, modelLoadingMessage } from '../utils/modelLoading'
import { renderMarkdown, markdownToPlainText } from '../utils/markdown'
import {
    Bot, Lightbulb, Mic, Volume2, VolumeX, History, MessageSquarePlus,
    Maximize2, Minimize2, PanelRight, X, MessageSquare, PenLine, Paperclip,
    SendHorizontal, Plus, Square, FileText, Cpu, ChevronUp,
    Calendar, Pencil, Trash2, UserPlus, User, Star, CheckSquare, Stethoscope,
    ClipboardList, GraduationCap, Repeat, Settings, Check, Sparkles, Wrench,
    Brain, Image as ImageIcon, Music, Loader2, AlertTriangle,
} from 'lucide-react'
import './PatientChatWidget.css'

interface SessionAction {
    type: string
    payload: any
    summary: string
}

interface ActionMeta {
    title: React.ReactNode
    confirmLabel: React.ReactNode
    confirmedLabel: React.ReactNode
    successMessage: string
    errorMessage: string
}

// Small helpers so every action label renders a lucide icon in the shared style.
const ok = (label: string) => <><Check size={13} style={{ verticalAlign: -2 }} /> {label}</>
const titled = (icon: React.ReactNode, label: string) => <>{icon} {label}</>

const ACTION_META: Record<string, ActionMeta> = {
    create_session: {
        title: titled(<Calendar size={14} style={{ verticalAlign: -2 }} />, 'Neue Sitzung'),
        confirmLabel: ok('Erstellen'),
        confirmedLabel: ok('Sitzung erstellt'),
        successMessage: 'Die Sitzung wurde erstellt.',
        errorMessage: 'Fehler beim Erstellen der Sitzung.'
    },
    update_session: {
        title: titled(<Pencil size={14} style={{ verticalAlign: -2 }} />, 'Sitzung ändern'),
        confirmLabel: ok('Übernehmen'),
        confirmedLabel: ok('Sitzung aktualisiert'),
        successMessage: 'Die Sitzung wurde aktualisiert.',
        errorMessage: 'Fehler beim Aktualisieren der Sitzung.'
    },
    delete_session: {
        title: titled(<Trash2 size={14} style={{ verticalAlign: -2 }} />, 'Sitzung löschen'),
        confirmLabel: ok('Löschen'),
        confirmedLabel: ok('Sitzung gelöscht'),
        successMessage: 'Die Sitzung wurde gelöscht.',
        errorMessage: 'Fehler beim Löschen der Sitzung.'
    },
    create_patient: {
        title: titled(<UserPlus size={14} style={{ verticalAlign: -2 }} />, 'Neuer Patient'),
        confirmLabel: ok('Anlegen'),
        confirmedLabel: ok('Patient angelegt'),
        successMessage: 'Der Patient wurde angelegt. Den Klarnamen kannst du auf der Patientenseite hinterlegen.',
        errorMessage: 'Fehler beim Anlegen des Patienten.'
    },
    update_patient: {
        title: titled(<User size={14} style={{ verticalAlign: -2 }} />, 'Patient ändern'),
        confirmLabel: ok('Übernehmen'),
        confirmedLabel: ok('Patient aktualisiert'),
        successMessage: 'Die Patientendaten wurden aktualisiert.',
        errorMessage: 'Fehler beim Aktualisieren des Patienten.'
    },
    create_protocol: {
        title: titled(<PenLine size={14} style={{ verticalAlign: -2 }} />, 'Protokollentwurf'),
        confirmLabel: ok('Speichern'),
        confirmedLabel: ok('Protokoll gespeichert'),
        successMessage: 'Der Protokollentwurf wurde gespeichert. Du findest ihn unter Sitzungsprotokolle.',
        errorMessage: 'Fehler beim Speichern des Protokolls.'
    },
    add_highlight: {
        title: titled(<Star size={14} style={{ verticalAlign: -2 }} />, 'Highlight für Supervision'),
        confirmLabel: ok('Hinzufügen'),
        confirmedLabel: ok('Highlight hinzugefügt'),
        successMessage: 'Das Highlight wurde zur Supervisionsvorbereitung hinzugefügt.',
        errorMessage: 'Fehler beim Hinzufügen des Highlights.'
    },
    add_supervision_todo: {
        title: titled(<CheckSquare size={14} style={{ verticalAlign: -2 }} />, 'Agenda-Punkt für Supervision'),
        confirmLabel: ok('Hinzufügen'),
        confirmedLabel: ok('Agenda-Punkt hinzugefügt'),
        successMessage: 'Der Agenda-Punkt wurde zur Supervision hinzugefügt.',
        errorMessage: 'Fehler beim Hinzufügen des Agenda-Punkts.'
    },
    draft_bericht: {
        title: titled(<FileText size={14} style={{ verticalAlign: -2 }} />, 'Berichtsentwurf'),
        confirmLabel: ok('In Antrag speichern'),
        confirmedLabel: ok('Bericht gespeichert'),
        successMessage: 'Der Berichtsentwurf wurde im Antrag gespeichert. Du findest ihn im Anträge-Tab.',
        errorMessage: 'Fehler beim Speichern des Berichts.'
    },
    create_diagnose: {
        title: titled(<Stethoscope size={14} style={{ verticalAlign: -2 }} />, 'Neue Diagnose'),
        confirmLabel: ok('Dokumentieren'),
        confirmedLabel: ok('Diagnose dokumentiert'),
        successMessage: 'Die Diagnose wurde dokumentiert.',
        errorMessage: 'Fehler beim Dokumentieren der Diagnose.'
    },
    create_antrag: {
        title: titled(<ClipboardList size={14} style={{ verticalAlign: -2 }} />, 'Neuer Antrag'),
        confirmLabel: ok('Anlegen'),
        confirmedLabel: ok('Antrag angelegt'),
        successMessage: 'Der Antrag wurde angelegt. Du findest ihn im Anträge-Tab.',
        errorMessage: 'Fehler beim Anlegen des Antrags.'
    },
    assign_supervisor: {
        title: titled(<GraduationCap size={14} style={{ verticalAlign: -2 }} />, 'Supervisor:in zuordnen'),
        confirmLabel: ok('Zuordnen'),
        confirmedLabel: ok('Supervisor:in zugeordnet'),
        successMessage: 'Die/der Supervisor:in wurde der Sitzung zugeordnet.',
        errorMessage: 'Fehler beim Zuordnen der/des Supervisor:in.'
    },
    create_recurring: {
        title: titled(<Repeat size={14} style={{ verticalAlign: -2 }} />, 'Wiederkehrende Serie'),
        confirmLabel: ok('Serie anlegen'),
        confirmedLabel: ok('Serie angelegt'),
        successMessage: 'Die wiederkehrende Sitzungsserie wurde angelegt.',
        errorMessage: 'Fehler beim Anlegen der Serie.'
    }
}

const DEFAULT_ACTION_META: ActionMeta = {
    title: titled(<Settings size={14} style={{ verticalAlign: -2 }} />, 'Aktion'),
    confirmLabel: ok('Bestätigen'),
    confirmedLabel: ok('Ausgeführt'),
    successMessage: 'Die Aktion wurde ausgeführt.',
    errorMessage: 'Fehler beim Ausführen der Aktion.'
}

const getActionMeta = (type: string): ActionMeta => ACTION_META[type] || DEFAULT_ACTION_META

interface Message {
    role: 'user' | 'assistant' | 'system'
    content: string
    images?: string[]
    reasoning?: string
    toolStatus?: string
    streaming?: boolean
    action?: SessionAction
    actionStatus?: 'pending' | 'confirmed' | 'declined'
}

// Downscale an image and encode it as a JPEG data URL so multimodal
// requests stay small enough for the local model.
const MAX_IMAGE_DIMENSION = 1280

function imageFileToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error('Datei konnte nicht gelesen werden'))
        reader.onload = () => {
            const img = new Image()
            img.onerror = () => reject(new Error('Bild konnte nicht geladen werden'))
            img.onload = () => {
                const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(img.width, img.height))
                if (scale === 1 && file.type === 'image/jpeg') {
                    resolve(reader.result as string)
                    return
                }
                const canvas = document.createElement('canvas')
                canvas.width = Math.round(img.width * scale)
                canvas.height = Math.round(img.height * scale)
                const ctx = canvas.getContext('2d')
                if (!ctx) {
                    resolve(reader.result as string)
                    return
                }
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
                resolve(canvas.toDataURL('image/jpeg', 0.85))
            }
            img.src = reader.result as string
        }
        reader.readAsDataURL(file)
    })
}

const GREETING: Message = {
    role: 'assistant',
    content: 'Hallo! Ich bin dein TheraTrack-Assistent. Ich kann:\n• Sitzungen suchen, anlegen, ändern und löschen\n• Patienten anzeigen, anlegen und Stammdaten ändern\n• Protokolle zusammenfassen, durchsuchen und Entwürfe erstellen\n• Statistiken berechnen (z. B. „Wie viele Sitzungen hatte ich im Mai?")\n• im ICD-10-GM nachschlagen (z. B. „Welche Kriterien hat F32.1?")\n• angehängte Bilder verstehen (z. B. handschriftliche Notizen abfotografieren 📷)\n\nDu kannst mir auch per 🎤 Mikrofon diktieren, Dateien 📎 an Sitzungen anhängen und mit 🔊 Antworten vorlesen lassen. Jede Änderung bestätigst du vorher hier im Chat.'
}

// Sanitize a model summary for display in the chat bubble: never show raw
// HTML or code fences, and keep it short so it can't blow up the layout.
function sanitizeSummary(text: string): string {
    let cleaned = (text || '')
        .replace(/```[a-zA-Z0-9_-]*/g, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
    if (cleaned.length > 400) cleaned = cleaned.slice(0, 400) + '…'
    return cleaned
}

function stripCodeFences(html: string): string {
    return (html || '').replace(/```[a-zA-Z0-9_-]*\n?/g, '').trim()
}

/** Derive a short title from the first user message. */
function deriveTitle(messages: Message[]): string {
    const first = messages.find(m => m.role === 'user')
    if (!first) return 'Neuer Chat'
    const text = first.content.trim()
    return text.length > 50 ? text.slice(0, 50) + '…' : text
}

/** Format an ISO date string as a human-readable relative/absolute label. */
function formatDate(iso: string): string {
    const d = new Date(iso)
    const now = new Date()
    const diffMs = now.getTime() - d.getTime()
    const diffMin = Math.floor(diffMs / 60000)
    if (diffMin < 1) return 'gerade eben'
    if (diffMin < 60) return `vor ${diffMin} Min.`
    const diffH = Math.floor(diffMin / 60)
    if (diffH < 24) return `vor ${diffH} Std.`
    const diffD = Math.floor(diffH / 24)
    if (diffD === 1) return 'gestern'
    if (diffD < 7) return `vor ${diffD} Tagen`
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' })
}

export default function PatientChatWidget() {
    const { chatContext, isOpen, setIsOpen, windowMode, setWindowMode, chatMode, setChatMode, selectedProtocolText, setSelectedProtocolText, pendingProtocolSelection, setPendingProtocolSelection, prefillInput, setPrefillInput } = useChatAssistant()
    const { patientId, patientName, sessionId: contextSessionId, protocolEditor, docType, berichtPatientIds } = chatContext

    const [messages, setMessages] = useState<Message[]>([GREETING])
    // Latest messages for async callbacks (recorder handlers outlive renders)
    const messagesRef = useRef<Message[]>(messages)
    useEffect(() => { messagesRef.current = messages }, [messages])
    const [inputValue, setInputValue] = useState('')
    const [isLoading, setIsLoading] = useState(false)

    // Conversation persistence state
    const [conversationId, setConversationId] = useState<number | null>(null)
    const [showHistory, setShowHistory] = useState(false)
    const [conversationList, setConversationList] = useState<ConversationSummary[]>([])
    const [historyLoading, setHistoryLoading] = useState(false)
    const [showClearConfirm, setShowClearConfirm] = useState(false)

    // Debounce timer for auto-save
    const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const conversationIdRef = useRef(conversationId)
    useEffect(() => { conversationIdRef.current = conversationId }, [conversationId])

    // Local model selection + reasoning (mirrors Settings)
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

    // Voice input/output
    const [isRecording, setIsRecording] = useState(false)
    const [isTranscribing, setIsTranscribing] = useState(false)
    const [voiceOutput, setVoiceOutput] = useState(false)
    const mediaRecorderRef = useRef<MediaRecorder | null>(null)
    const audioChunksRef = useRef<Blob[]>([])
    const voiceOutputRef = useRef(false)
    const currentAudioRef = useRef<HTMLAudioElement | null>(null)
    const lastSpeechRef = useRef<Promise<void>>(Promise.resolve())

    // Dedicated voice chat mode (Mikrofon → Whisper → Ollama → Kokoro)
    type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking'
    const [voiceChatOpen, setVoiceChatOpen] = useState(false)
    const [voiceState, setVoiceState] = useState<VoiceState>('idle')
    const [voiceLastUser, setVoiceLastUser] = useState('')
    const [voiceLastReply, setVoiceLastReply] = useState('')
    const voiceChatOpenRef = useRef(false)
    const voiceRecorderRef = useRef<MediaRecorder | null>(null)
    const voiceChunksRef = useRef<Blob[]>([])

    // @-mention context: wiki docs as sources + optional patient override
    interface MentionDoc { id: number; title: string }
    interface MentionPatient { id: number; pseudonym: string }
    interface MentionAttachment { id: number; filename: string; hasDescription: boolean }
    const [ctxWikiDocs, setCtxWikiDocs] = useState<MentionDoc[]>([])
    const [ctxAttachments, setCtxAttachments] = useState<MentionAttachment[]>([])
    const [ctxPatient, setCtxPatient] = useState<MentionPatient | null>(null)
    const [chatMention, setChatMention] = useState<{ query: string; start: number; end: number } | null>(null)
    const [chatMentionIdx, setChatMentionIdx] = useState(0)
    const [availableWikiDocs, setAvailableWikiDocs] = useState<MentionDoc[]>([])
    const [availablePatients, setAvailablePatients] = useState<MentionPatient[]>([])
    const ctxWikiDocsRef = useRef(ctxWikiDocs)
    const ctxAttachmentsRef = useRef(ctxAttachments)
    const ctxPatientRef = useRef(ctxPatient)
    const ctxDocTypeRef = useRef(docType)
    const ctxBerichtPatientIdsRef = useRef(berichtPatientIds)
    useEffect(() => { ctxWikiDocsRef.current = ctxWikiDocs }, [ctxWikiDocs])
    useEffect(() => { ctxAttachmentsRef.current = ctxAttachments }, [ctxAttachments])
    useEffect(() => { ctxPatientRef.current = ctxPatient }, [ctxPatient])
    useEffect(() => { ctxDocTypeRef.current = docType }, [docType])
    useEffect(() => { ctxBerichtPatientIdsRef.current = berichtPatientIds }, [berichtPatientIds])

    // File attachments
    const [pendingFiles, setPendingFiles] = useState<File[]>([])
    const [uploadSessionId, setUploadSessionId] = useState<number | ''>('')
    const [sessionOptions, setSessionOptions] = useState<any[]>([])
    const [uploading, setUploading] = useState(false)
    const fileInputRef = useRef<HTMLInputElement>(null)

    const messagesEndRef = useRef<HTMLDivElement>(null)
    const inputRef = useRef<HTMLTextAreaElement>(null)
    const abortControllerRef = useRef<AbortController | null>(null)

    const stopGeneration = useCallback(() => {
        if (abortControllerRef.current) {
            abortControllerRef.current.abort()
            abortControllerRef.current = null
        }
    }, [])

    const autoGrow = (el: HTMLTextAreaElement | null) => {
        if (!el) return
        el.style.height = 'auto'
        el.style.height = `${Math.min(el.scrollHeight, 140)}px`
    }

    const canEditProtocol = !!protocolEditor
    const editBlocked = chatMode === 'edit' && !!protocolEditor?.hasPendingEdit
    const provider = activeProvider
    const isLocalProvider = provider === 'local'

    // Poll residency only while a local request is actually in flight — that is
    // the only window in which a cold model load can be what we are waiting on.
    const residency = useModelResidency(isLocalProvider && isLoading)
    const modelLoading = modelLoadingMessage(residency)

    const stopSpeech = useCallback(() => {
        if (currentAudioRef.current) {
            currentAudioRef.current.pause()
            currentAudioRef.current = null
        }
        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel()
        }
    }, [])

    useEffect(() => {
        voiceOutputRef.current = voiceOutput
        if (!voiceOutput) stopSpeech()
    }, [voiceOutput, stopSpeech])

    useEffect(() => {
        voiceChatOpenRef.current = voiceChatOpen
    }, [voiceChatOpen])

    // Auto-scroll to bottom of messages
    useEffect(() => {
        if (messagesEndRef.current) {
            messagesEndRef.current.scrollIntoView({ behavior: 'smooth' })
        }
    }, [messages, isOpen])

    // Focus input when opened
    useEffect(() => {
        if (isOpen && inputRef.current) {
            setTimeout(() => inputRef.current?.focus(), 100)
        }
    }, [isOpen])

    // Consume prefillInput from context (e.g. right-click "In Chat umschreiben")
    useEffect(() => {
        if (prefillInput && isOpen) {
            setInputValue(prefillInput)
            setPrefillInput(null)
            setTimeout(() => {
                inputRef.current?.focus()
                autoGrow(inputRef.current)
            }, 100)
        }
    }, [prefillInput, isOpen, setPrefillInput])


    // Default attachment target: the session currently open in the editor
    useEffect(() => {
        if (contextSessionId) setUploadSessionId(contextSessionId)
    }, [contextSessionId])

    // ESC leaves fullscreen/sidebar
    useEffect(() => {
        if (windowMode === 'floating') return
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setWindowMode('floating') }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [windowMode])

    // Push main layout when sidebar is open
    useEffect(() => {
        if (windowMode === 'sidebar' && isOpen) {
            document.body.classList.add('chat-sidebar-open')
        } else {
            document.body.classList.remove('chat-sidebar-open')
        }
        return () => document.body.classList.remove('chat-sidebar-open')
    }, [windowMode, isOpen])

    const handleModeToggle = () => {
        if (windowMode === 'floating') setWindowMode('fullscreen')
        else if (windowMode === 'fullscreen') setWindowMode('sidebar')
        else setWindowMode('floating')
    }

    const getModeIcon = () => {
        if (windowMode === 'floating') return <Maximize2 size={18} />
        if (windowMode === 'fullscreen') return <PanelRight size={18} />
        return <Minimize2 size={18} />
    }

    const getModeTitle = () => {
        if (windowMode === 'floating') return 'Vollbild'
        if (windowMode === 'fullscreen') return 'Sidebar-Modus'
        return 'Wiederherstellen (Esc)'
    }

    // Load @-mention candidates once the widget opens
    const mentionListsLoaded = useRef(false)
    useEffect(() => {
        if (!isOpen || mentionListsLoaded.current) return
        mentionListsLoaded.current = true
        wikiService.list()
            .then(res => setAvailableWikiDocs(
                (res.data || [])
                    .filter((d: any) => d.rag_status === 'done')
                    .map((d: any) => ({ id: d.id, title: d.title }))
            ))
            .catch(() => { /* silent */ })
        patientService.getPatients()
            .then(res => setAvailablePatients(
                (res.data || []).map((p: any) => ({ id: p.id, pseudonym: p.pseudonym }))
            ))
            .catch(() => { /* silent */ })
    }, [isOpen])

    const detectChatMention = (value: string, cursor: number) => {
        const upToCursor = value.slice(0, cursor)
        const at = upToCursor.lastIndexOf('@')
        if (at === -1) { setChatMention(null); return }
        if (at > 0 && !/\s/.test(upToCursor[at - 1])) { setChatMention(null); return }
        const query = upToCursor.slice(at + 1)
        if (/[\n]/.test(query)) { setChatMention(null); return }
        setChatMention({ query, start: at, end: cursor })
        setChatMentionIdx(0)
    }

    type ChatMentionItem =
        | { kind: 'doc'; doc: MentionDoc }
        | { kind: 'patient'; patient: MentionPatient }
        | { kind: 'attachment'; attachment: MentionAttachment }

    // Image attachments of the current session (edit mode only) become @-mentionable.
    const availableAttachments: MentionAttachment[] = protocolEditor?.getAttachments
        ? protocolEditor.getAttachments().map(a => ({ id: a.id, filename: a.filename, hasDescription: a.hasDescription }))
        : []

    const chatMentionCandidates: ChatMentionItem[] = chatMention
        ? [
            ...availablePatients
                .filter(p => ctxPatient?.id !== p.id)
                .filter(p => p.pseudonym.toLowerCase().includes(chatMention.query.toLowerCase()))
                .slice(0, 4)
                .map(p => ({ kind: 'patient' as const, patient: p })),
            ...availableAttachments
                .filter(a => !ctxAttachments.some(c => c.id === a.id))
                .filter(a => a.filename.toLowerCase().includes(chatMention.query.toLowerCase()))
                .slice(0, 5)
                .map(a => ({ kind: 'attachment' as const, attachment: a })),
            ...availableWikiDocs
                .filter(d => !ctxWikiDocs.some(c => c.id === d.id))
                .filter(d => d.title.toLowerCase().includes(chatMention.query.toLowerCase()))
                .slice(0, 5)
                .map(d => ({ kind: 'doc' as const, doc: d })),
        ]
        : []

    const pickChatMention = (item: ChatMentionItem) => {
        if (!chatMention) return
        if (item.kind === 'doc') setCtxWikiDocs(prev => [...prev, item.doc])
        else if (item.kind === 'attachment') setCtxAttachments(prev => [...prev, item.attachment])
        else setCtxPatient(item.patient)
        setInputValue(prev => prev.slice(0, chatMention.start) + prev.slice(chatMention.end))
        setChatMention(null)
        setTimeout(() => { inputRef.current?.focus(); autoGrow(inputRef.current) }, 0)
    }

    const handleModelChange = (model: AiLocalModel) => {
        setAiLocalModel(model)
        setLocalModelState(model)
    }

    const handleReasoningToggle = () => {
        const next = !reasoningOn
        setAiReasoning(next)
        setReasoningOn(next)
    }

    // ===== Chat Persistence & History =====
    // Reset chat if patient changes
    useEffect(() => {
        if (patientId) {
            setMessages([GREETING])
            setConversationId(null)
        } else {
            setMessages([])
            setConversationId(null)
        }
    }, [patientId])

    // Load latest conversation when widget opens for the first time
    const initialLoadDone = useRef(false)
    useEffect(() => {
        if (isOpen) {
            // Sync AI settings from local storage in case they were changed in the Settings page
            setLocalModelState(getAiLocalModel())
            setReasoningOn(getAiReasoning())
            const enabled = getEnabledAiProviders()
            setEnabledProvidersState(enabled)
            if (!enabled.includes(getAiProvider())) {
                setAiProvider(enabled[0])
            }
            setActiveProviderState(getAiProvider())
            
            if (patientId && !initialLoadDone.current) {
                initialLoadDone.current = true
                loadConversationList().then(list => {
                    if (list && list.length > 0) {
                        const latest = list.find(c => c.patient_id === patientId)
                        if (latest) loadConversation(latest.id)
                    }
                })
            }
        }
    }, [isOpen, patientId])

    useEffect(() => {
        initialLoadDone.current = false
    }, [patientId])

    const saveConversation = useCallback(async (msgs: Message[], convId: number | null) => {
        const hasUserMessage = msgs.some(m => m.role === 'user')
        if (!hasUserMessage) return

        const title = deriveTitle(msgs)
        // Ensure action payloads aren't breaking JSON
        const safeMsgs = msgs.map(({ action, ...m }) => m)
        const messagesJson = JSON.stringify(safeMsgs)

        try {
            if (convId) {
                await chatConversationService.update(convId, { title, messages_json: messagesJson })
            } else {
                const resp = await chatConversationService.create({
                    title,
                    patient_id: patientId || undefined,
                    messages_json: messagesJson,
                })
                setConversationId(resp.data.id)
                conversationIdRef.current = resp.data.id
            }
        } catch (err) {
            console.error('Failed to save conversation', err)
        }
    }, [patientId])

    const debouncedSave = useCallback((msgs: Message[]) => {
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => {
            saveConversation(msgs, conversationIdRef.current)
        }, 1000)
    }, [saveConversation])

    // Auto-save when messages change
    useEffect(() => {
        if (messages.length > 1) {
            debouncedSave(messages)
        }
    }, [messages, debouncedSave])

    const loadConversationList = async (): Promise<ConversationSummary[] | null> => {
        setHistoryLoading(true)
        try {
            const resp = await chatConversationService.list()
            const list = resp.data || []
            setConversationList(list)
            return list
        } catch (err) {
            return null
        } finally {
            setHistoryLoading(false)
        }
    }

    const loadConversation = async (id: number) => {
        try {
            const resp = await chatConversationService.get(id)
            const msgs = JSON.parse(resp.data.messages_json || '[]') as Message[]
            setMessages(msgs.length > 0 ? msgs : [GREETING])
            setConversationId(id)
            setShowHistory(false)
        } catch (err) {
            console.error('Failed to load conversation', err)
        }
    }

    const deleteConversation = async (id: number) => {
        try {
            await chatConversationService.delete(id)
            setConversationList(prev => prev.filter(c => c.id !== id))
            if (conversationId === id) {
                setMessages([GREETING])
                setConversationId(null)
            }
        } catch (err) {
            console.error('Failed to delete', err)
        }
    }

    const handleNewChat = () => {
        setMessages([GREETING])
        setConversationId(null)
        setShowHistory(false)
    }

    const handleClearChat = () => {
        setMessages([GREETING])
        setConversationId(null)
        setShowClearConfirm(false)
    }

    const handleOpenHistory = () => {
        setShowHistory(prev => !prev)
        if (!showHistory) {
            loadConversationList()
        }
    }

    // ===== Text-to-speech: local Kokoro via backend, browser TTS as fallback =====
    const speak = useCallback(async (text: string): Promise<void> => {
        const plain = markdownToPlainText(text)
        if (!plain) return
        stopSpeech()
        try {
            const response = await aiService.tts(plain)
            const url = URL.createObjectURL(response.data)
            await new Promise<void>((resolve) => {
                let settled = false
                const finish = () => {
                    if (settled) return
                    settled = true
                    URL.revokeObjectURL(url)
                    if (currentAudioRef.current === audio) currentAudioRef.current = null
                    resolve()
                }
                const audio = new Audio(url)
                currentAudioRef.current = audio
                audio.onended = finish
                audio.onerror = finish
                // pause() via stopSpeech also ends the wait (e.g. user interrupts)
                audio.onpause = () => { if (audio.ended || audio.currentTime > 0) finish() }
                audio.play().catch(finish)
            })
        } catch (err) {
            // Kokoro not available → browser speech synthesis as fallback
            console.warn('Kokoro TTS nicht erreichbar, nutze Browser-TTS', err)
            if (!('speechSynthesis' in window)) return
            await new Promise<void>((resolve) => {
                const utterance = new SpeechSynthesisUtterance(plain)
                utterance.lang = 'de-DE'
                const german = window.speechSynthesis.getVoices().find(v => v.lang.startsWith('de'))
                if (german) utterance.voice = german
                utterance.rate = 1.05
                utterance.onend = () => resolve()
                utterance.onerror = () => resolve()
                window.speechSynthesis.speak(utterance)
            })
        }
    }, [stopSpeech])

    // ===== Sending messages (streaming) =====
    // Returns the final assistant text (or null). Speech playback is started
    // when voice output is on or opts.forceSpeak is set; the playback promise
    // is stored in lastSpeechRef so callers (voice chat) can await it.
    const sendMessage = useCallback(async (
        userMsg: string,
        images: string[] = [],
        opts?: { forceSpeak?: boolean },
    ): Promise<string | null> => {
        if ((!userMsg.trim() && images.length === 0) || editBlocked) return null
        if (!userMsg.trim()) {
            userMsg = 'Bitte sieh dir die angehängten Bilder an und beschreibe, was darauf relevant ist.'
        }
        const shouldSpeak = () => opts?.forceSpeak || voiceOutputRef.current

        const newHistory: Message[] = [
            ...messagesRef.current,
            { role: 'user', content: userMsg, ...(images.length ? { images } : {}) }
        ]
        setMessages(newHistory)
        setIsLoading(true)

        // Prior turns only — the current userMsg is passed to the API separately
        // and the backend appends it itself. Including it here would duplicate the
        // last user turn and confuse the model (empty / one-word replies).
        const priorHistory = messagesRef.current
            .filter(m => m.role !== 'system')
            .map(m => ({ role: m.role, content: m.content }))

        // App actions (create/move/delete sessions etc.) need the assistant with
        // tools — in edit mode they would silently route to protocol editing.
        const looksLikeAppAction = (text: string) =>
            /\b(sitzung|termin|session)\w*/i.test(text) &&
            /\b(anleg\w*|erstell\w*|lege?\b|lösch\w*|verschieb\w*|absag\w*|plan\w*|storniere?\w*)/i.test(text)

        const patchLast = (patch: (m: Message) => Message) => {
            setMessages(prev => {
                const next = [...prev]
                const idx = next.length - 1
                if (idx >= 0 && next[idx].role === 'assistant') next[idx] = patch(next[idx])
                return next
            })
        }

        try {
            if (chatMode === 'edit' && protocolEditor && !looksLikeAppAction(userMsg)) {
                const protocolHtml = protocolEditor.getProtocolHtml()
                const activeDocType = ctxDocTypeRef.current

                const applyEditResult = (updatedHtmlRaw: string, summaryRaw: string, messageRaw: string, errorRaw: string) => {
                    const updatedHtml = stripCodeFences(updatedHtmlRaw || '')
                    const summary = sanitizeSummary(summaryRaw || '')
                    // Conversational reply (clarifying question / refusal / "no data") — keep
                    // newlines, no truncation. This must land in the chat, never the editor.
                    const message = (messageRaw || '').replace(/```[a-zA-Z0-9_-]*\n?/g, '').trim()

                    if (updatedHtml) {
                        protocolEditor.onEditProposal(updatedHtml, summary)
                        const reply = `${summary ? summary + '\n\n' : ''}Der Vorschlag ist im Editor markiert – dort mit ✓ übernehmen oder mit ✕ ablehnen.`
                        return { reply, isSystem: false }
                    }
                    if (message) {
                        return { reply: message, isSystem: false }
                    }
                    return {
                        reply: (sanitizeSummary(errorRaw || '') || 'Es konnte kein Änderungsvorschlag erstellt werden.')
                            + ' Hinweis: Im Agent-Modus ändere ich nur den Dokumenttext — für Sitzungen, Termine oder Patientendaten wechsle oben auf „Fragen".',
                        isSystem: true,
                    }
                }

                // Protocol and Bericht editing — streamed, so the therapist sees the model's
                // running commentary instead of staring at a blank bubble for the
                // full (often 10s+) local-model generation.
                setMessages(prev => [...prev, { role: 'assistant', content: '', streaming: true }])
                let buffer = ''
                let separatorIdx = -1
                let settledReply: { reply: string; isSystem: boolean } | null = null

                const showPreview = () => {
                    if (separatorIdx === -1) separatorIdx = buffer.indexOf('---HTML---')
                    const visible = (separatorIdx === -1 ? buffer : buffer.slice(0, separatorIdx))
                        .replace(/```[a-zA-Z0-9_-]*\n?/g, '').trim()
                    patchLast(m => ({ ...m, content: visible }))
                }

                try {
                    if (abortControllerRef.current) abortControllerRef.current.abort()
                    abortControllerRef.current = new AbortController()

                    const streamHandlers = {
                        onToken: (text: string) => { buffer += text; showPreview() },
                        onTool: (label: string) => { patchLast(m => ({ ...m, toolStatus: label })) },
                        onClear: () => { buffer = ''; separatorIdx = -1; patchLast(m => ({ ...m, content: '', toolStatus: undefined })) },
                        onDone: (result: { updated_html: string; summary: string; message: string }) => {
                            settledReply = applyEditResult(result.updated_html, result.summary, result.message, '')
                            patchLast(m => ({
                                ...m,
                                role: settledReply!.isSystem ? 'system' : 'assistant',
                                content: settledReply!.reply,
                                streaming: false,
                                toolStatus: undefined,
                            }))
                        },
                        onError: (msg: string) => {
                            patchLast(m => ({
                                ...m,
                                role: 'system',
                                content: sanitizeSummary(msg) || 'Es konnte kein Änderungsvorschlag erstellt werden.',
                                streaming: false,
                                toolStatus: undefined,
                            }))
                        },
                    }

                    if (activeDocType) {
                        await aiService.suggestBerichtEditStream(
                            userMsg, protocolHtml, activeDocType, priorHistory,
                            ctxPatientRef.current?.id ?? patientId,
                            ctxBerichtPatientIdsRef.current,
                            ctxWikiDocsRef.current.map(d => d.id),
                            ctxAttachmentsRef.current.map(a => a.id),
                            streamHandlers,
                            abortControllerRef.current.signal,
                        )
                    } else {
                        await aiService.suggestProtocolEditStream(
                            userMsg, protocolHtml, priorHistory,
                            ctxPatientRef.current?.id ?? patientId,
                            ctxWikiDocsRef.current.map(d => d.id),
                            ctxAttachmentsRef.current.map(a => a.id),
                            streamHandlers,
                            abortControllerRef.current.signal,
                        )
                    }
                } catch (streamErr: any) {
                    if (streamErr.name === 'AbortError') {
                        patchLast(m => ({ ...m, streaming: false }))
                        setIsLoading(false)
                        return null
                    }
                    console.warn('Edit stream failed, falling back', streamErr)
                    let response;
                    if (activeDocType) {
                        response = await aiService.suggestBerichtEdit(
                            userMsg, protocolHtml, activeDocType, priorHistory,
                            ctxPatientRef.current?.id ?? patientId,
                            ctxBerichtPatientIdsRef.current,
                            ctxWikiDocsRef.current.map(d => d.id),
                            ctxAttachmentsRef.current.map(a => a.id),
                        )
                    } else {
                        response = await aiService.suggestProtocolEdit(
                            userMsg, protocolHtml, priorHistory,
                            ctxPatientRef.current?.id ?? patientId,
                            ctxWikiDocsRef.current.map(d => d.id),
                            ctxAttachmentsRef.current.map(a => a.id),
                        )
                    }
                    settledReply = applyEditResult(
                        response.data?.updated_html, response.data?.summary, response.data?.message, response.data?.error,
                    )
                    patchLast(m => ({
                        ...m,
                        role: settledReply!.isSystem ? 'system' : 'assistant',
                        content: settledReply!.reply,
                        streaming: false,
                        toolStatus: undefined,
                    }))
                }

                if (!settledReply) return null
                if (!settledReply.isSystem && shouldSpeak()) lastSpeechRef.current = speak(settledReply.reply)
                return settledReply.isSystem ? null : settledReply.reply
            }

            // Streaming assistant: append a live placeholder message
            setMessages(prev => [...prev, { role: 'assistant', content: '', streaming: true }])

            let finalText = ''
            try {
                // If there's an ongoing stream, abort it
                if (abortControllerRef.current) {
                    abortControllerRef.current.abort()
                }
                abortControllerRef.current = new AbortController()

                const effectivePatientId = ctxPatientRef.current?.id ?? patientId
                const wikiDocIds = ctxWikiDocsRef.current.map(d => d.id)
                await aiService.assistantStream(userMsg, priorHistory, effectivePatientId, images, {
                    onToken: (text) => {
                        finalText += text
                        patchLast(m => ({ ...m, content: m.content + text, toolStatus: undefined }))
                    },
                    onReasoning: (text) => {
                        patchLast(m => ({ ...m, reasoning: (m.reasoning || '') + text }))
                    },
                    onTool: (label) => {
                        patchLast(m => ({ ...m, toolStatus: label }))
                    },
                    onClear: () => {
                        finalText = ''
                        patchLast(m => ({ ...m, content: '', reasoning: undefined }))
                    },
                    onDone: (action) => {
                        patchLast(m => ({
                            ...m,
                            streaming: false,
                            toolStatus: undefined,
                            ...(action ? { action: action as SessionAction, actionStatus: 'pending' as const } : {})
                        }))
                    },
                    onError: (message) => {
                        patchLast(m => ({ ...m, streaming: false, toolStatus: undefined }))
                        setMessages(prev => [...prev, { role: 'system', content: message }])
                    },
                }, abortControllerRef.current.signal, undefined, wikiDocIds)
            } catch (streamError: any) {
                if (streamError.name === 'AbortError') {
                    patchLast(m => ({ ...m, streaming: false }))
                    finalText += ' [Unterbrochen]'
                    setIsLoading(false)
                    return null
                }
                // Fallback to the non-streaming endpoint (e.g. proxy without SSE support)
                console.warn('Streaming failed, falling back', streamError)
                const response = await aiService.assistant(userMsg, priorHistory, ctxPatientRef.current?.id ?? patientId, images, undefined, ctxWikiDocsRef.current.map(d => d.id))
                const data = response.data || {}
                if (data.response) {
                    finalText = data.response
                    patchLast(m => ({
                        ...m,
                        content: data.response,
                        reasoning: data.reasoning || undefined,
                        streaming: false,
                        toolStatus: undefined,
                        ...(data.action ? { action: data.action as SessionAction, actionStatus: 'pending' as const } : {})
                    }))
                } else {
                    patchLast(m => ({ ...m, streaming: false }))
                    setMessages(prev => [...prev, { role: 'system', content: 'Fehler: Keine Antwort erhalten.' }])
                }
            }

            if (shouldSpeak() && finalText) {
                lastSpeechRef.current = speak(finalText)
            }
            return finalText || null
        } catch (error) {
            console.error('Chat error', error)
            setMessages(prev => [
                ...prev,
                { role: 'system', content: 'Es gab einen Fehler bei der Kommunikation mit dem Server.' }
            ])
            return null
        } finally {
            setIsLoading(false)
        }
    }, [chatMode, protocolEditor, patientId, editBlocked, speak])

    // Latest sendMessage for recorder callbacks that outlive the defining render
    const sendMessageRef = useRef(sendMessage)
    useEffect(() => { sendMessageRef.current = sendMessage }, [sendMessage])

    const handleSendMessage = async (e?: React.FormEvent) => {
        e?.preventDefault()
        if (isLoading || editBlocked) return

        let images: string[] = []
        if (pendingFiles.length > 0) {
            if (chatMode === 'chat') {
                // Images go to the multimodal model with this message;
                // PDFs/audio are stored as session attachments.
                const imageFiles = pendingFiles.filter(f => f.type.startsWith('image/'))
                const otherFiles = pendingFiles.filter(f => !f.type.startsWith('image/'))
                if (otherFiles.length > 0) {
                    await uploadPendingFiles(otherFiles)
                }
                try {
                    images = await Promise.all(imageFiles.slice(0, 4).map(imageFileToDataUrl))
                } catch (err) {
                    console.error('Image encoding error', err)
                    setMessages(prev => [...prev, { role: 'system', content: 'Ein Bild konnte nicht verarbeitet werden.' }])
                }
                setPendingFiles([])
            } else {
                await uploadPendingFiles(pendingFiles)
                setPendingFiles([])
            }
        }

        const userMsg = inputValue.trim()
        if (!userMsg && images.length === 0) return
        setInputValue('')
        if (inputRef.current) inputRef.current.style.height = 'auto'

        // Prepend referenced protocol text if set. In edit mode phrase it as an
        // explicit replace instruction so the model actually changes the HTML
        // instead of only returning a prose suggestion.
        let finalMsg = userMsg
        if (selectedProtocolText) {
            if (chatMode === 'edit') {
                finalMsg = `Ersetze im Protokoll den folgenden markierten Abschnitt durch eine überarbeitete Fassung und gib das vollständige geänderte HTML zurück.\n\nMarkierter Abschnitt:\n"""\n${selectedProtocolText}\n"""\n\nAnweisung: ${userMsg || 'Formuliere den Abschnitt sprachlich klarer und professioneller um; Inhalt und Fakten beibehalten.'}`
            } else {
                finalMsg = `[Markierter Text aus dem Protokoll]:\n"""\n${selectedProtocolText}\n"""\n\n${userMsg}`
            }
            setSelectedProtocolText(null)
        }

        await sendMessage(finalMsg, images)
    }

    // ===== Voice input (microphone → whisper.cpp) =====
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
                    if (transcript) {
                        if (voiceOutputRef.current) {
                            // Conversation mode: send the transcript directly
                            await sendMessageRef.current(transcript)
                        } else {
                            setInputValue(prev => (prev ? prev + ' ' : '') + transcript)
                            setTimeout(() => autoGrow(inputRef.current), 0)
                        }
                    } else {
                        setMessages(prev => [...prev, { role: 'system', content: 'Es wurde keine Sprache erkannt.' }])
                    }
                } catch (err) {
                    console.error('Transcription error', err)
                    setMessages(prev => [...prev, { role: 'system', content: 'Transkription fehlgeschlagen. Läuft whisper.cpp?' }])
                } finally {
                    setIsTranscribing(false)
                }
            }
            recorder.start()
            mediaRecorderRef.current = recorder
            setIsRecording(true)
        } catch (err) {
            console.error('Microphone error', err)
            setMessages(prev => [...prev, { role: 'system', content: 'Mikrofon nicht verfügbar. Bitte Berechtigung prüfen.' }])
        }
    }

    const stopRecording = () => {
        mediaRecorderRef.current?.stop()
        mediaRecorderRef.current = null
        setIsRecording(false)
    }

    const toggleRecording = () => {
        if (isRecording) stopRecording()
        else startRecording()
    }

    // ===== Dedicated voice chat (Mikrofon → Whisper → Ollama → Kokoro) =====
    const startVoiceListening = useCallback(async () => {
        if (!voiceChatOpenRef.current) return
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
            const mimeType = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
            const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
            voiceChunksRef.current = []
            recorder.ondataavailable = (e) => { if (e.data.size > 0) voiceChunksRef.current.push(e.data) }
            recorder.onstop = async () => {
                stream.getTracks().forEach(t => t.stop())
                voiceRecorderRef.current = null
                if (!voiceChatOpenRef.current) return
                const blob = new Blob(voiceChunksRef.current, { type: recorder.mimeType || 'audio/webm' })
                await handleVoiceTurn(blob)
            }
            recorder.start()
            voiceRecorderRef.current = recorder
            setVoiceState('listening')
        } catch (err) {
            console.error('Microphone error', err)
            setVoiceState('idle')
            setVoiceLastReply('Mikrofon nicht verfügbar. Bitte Berechtigung prüfen.')
        }
    }, [])

    const handleVoiceTurn = async (blob: Blob) => {
        if (blob.size < 1000) {
            setVoiceState('idle')
            return
        }
        setVoiceState('transcribing')
        let transcript = ''
        try {
            const ext = blob.type.includes('ogg') ? 'ogg' : 'webm'
            const file = new File([blob], `aufnahme.${ext}`, { type: blob.type })
            const response = await aiService.transcribeAudio(file)
            transcript = (response.data?.transcript || '').trim()
        } catch (err) {
            console.error('Transcription error', err)
            setVoiceState('idle')
            setVoiceLastReply('Transkription fehlgeschlagen. Läuft whisper.cpp?')
            return
        }
        if (!transcript || !voiceChatOpenRef.current) {
            setVoiceState('idle')
            return
        }

        setVoiceLastUser(transcript)
        setVoiceLastReply('')
        setVoiceState('thinking')
        const reply = await sendMessageRef.current(transcript, [], { forceSpeak: true })
        if (!voiceChatOpenRef.current) return
        if (reply) {
            setVoiceLastReply(reply)
            setVoiceState('speaking')
            await lastSpeechRef.current
        }
        if (!voiceChatOpenRef.current) return
        // Continuous conversation: listen again automatically
        setVoiceState('idle')
        startVoiceListening()
    }

    const handleVoiceCircleTap = () => {
        if (voiceState === 'listening') {
            voiceRecorderRef.current?.stop()
        } else if (voiceState === 'speaking') {
            stopSpeech() // interrupt the answer; the loop continues to listening
        } else if (voiceState === 'idle') {
            startVoiceListening()
        }
    }

    const openVoiceChat = () => {
        setVoiceChatOpen(true)
        voiceChatOpenRef.current = true
        setVoiceLastUser('')
        setVoiceLastReply('')
        setVoiceState('idle')
        startVoiceListening()
    }

    const closeVoiceChat = () => {
        voiceChatOpenRef.current = false
        setVoiceChatOpen(false)
        if (voiceRecorderRef.current) {
            try { voiceRecorderRef.current.stop() } catch { /* already stopped */ }
            voiceRecorderRef.current = null
        }
        stopSpeech()
        setVoiceState('idle')
    }

    const VOICE_STATE_INFO: Record<VoiceState, { label: string; hint: string }> = {
        idle: { label: 'Bereit', hint: 'Tippe auf den Kreis und sprich' },
        listening: { label: '🔴 Ich höre zu…', hint: 'Tippe zum Beenden der Aufnahme' },
        transcribing: { label: 'Transkribiere…', hint: 'whisper.cpp verarbeitet die Aufnahme' },
        thinking: { label: 'Denke nach…', hint: 'Die Antwort wird erstellt' },
        speaking: { label: '🔊 Spreche…', hint: 'Tippe, um die Antwort zu unterbrechen' },
    }

    // ===== File attachments =====
    const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(e.target.files || [])
        e.target.value = ''
        if (files.length === 0) return
        setPendingFiles(prev => [...prev, ...files])
        // Load session options if we have no session context to attach to
        if (!contextSessionId && sessionOptions.length === 0) {
            try {
                const response = await sessionService.getSessions()
                setSessionOptions(response.data || [])
            } catch (err) {
                console.error('Failed to load sessions', err)
            }
        }
    }

    const removePendingFile = (idx: number) => {
        setPendingFiles(prev => prev.filter((_, i) => i !== idx))
    }

    // Upload files as session attachments. Without an argument, all pending
    // files are uploaded (the explicit "Anhängen" button).
    const uploadPendingFiles = async (files?: File[]) => {
        const toUpload = files ?? pendingFiles
        if (toUpload.length === 0) return
        const sid = typeof uploadSessionId === 'number' ? uploadSessionId : contextSessionId
        if (!sid) {
            setMessages(prev => [...prev, { role: 'system', content: 'Bitte zuerst eine Sitzung für die Anhänge auswählen.' }])
            return
        }
        setUploading(true)
        try {
            for (const file of toUpload) {
                await protocolService.uploadAttachment(sid, file)
            }
            const names = toUpload.map(f => f.name).join(', ')
            setMessages(prev => [...prev, {
                role: 'system',
                content: `📎 ${toUpload.length} Datei(en) zur Sitzung #${sid} hochgeladen: ${names}. Sie sind jetzt im Protokoll-Editor sichtbar.`
            }])
            if (!files) setPendingFiles([])
        } catch (err) {
            console.error('Upload error', err)
            setMessages(prev => [...prev, { role: 'system', content: 'Fehler beim Hochladen der Anhänge.' }])
        } finally {
            setUploading(false)
        }
    }

    // ===== Action confirmation =====
    const handleConfirmAction = async (idx: number) => {
        const msg = messages[idx]
        if (!msg?.action || msg.actionStatus !== 'pending' || isLoading) return
        const action = msg.action
        const meta = getActionMeta(action.type)
        setIsLoading(true)
        try {
            switch (action.type) {
                case 'create_session':
                    await sessionService.createSession(action.payload)
                    break
                case 'update_session':
                    await sessionService.updateSession(action.payload.session_id, action.payload.data)
                    break
                case 'delete_session':
                    await sessionService.deleteSession(action.payload.session_id)
                    break
                case 'create_patient':
                    await patientService.createPatient(action.payload)
                    break
                case 'update_patient':
                    await patientService.updatePatient(action.payload.patient_id, action.payload.data)
                    break
                case 'create_protocol':
                    await protocolService.createOrUpdateProtocol(action.payload.session_id, action.payload.data)
                    break
                case 'add_highlight':
                    await supervisionService.createHighlight(action.payload.session_id, action.payload.data)
                    break
                case 'add_supervision_todo':
                    await supervisionService.createTodo(action.payload.session_id, action.payload.data)
                    break
                case 'draft_bericht':
                    await antraegeService.update(action.payload.antrag_id, action.payload.data)
                    break
                case 'create_diagnose':
                    await diagnoseService.create(action.payload)
                    break
                case 'create_antrag':
                    await antraegeService.create(action.payload)
                    break
                case 'assign_supervisor':
                    await sessionService.updateSession(action.payload.session_id, action.payload.data)
                    break
                case 'create_recurring':
                    await sessionService.createRecurringSession(action.payload)
                    break
                default:
                    throw new Error(`Unbekannte Aktion: ${action.type}`)
            }
            setMessages(prev => [
                ...prev.map((m, i) => i === idx ? { ...m, actionStatus: 'confirmed' as const } : m),
                { role: 'system' as const, content: meta.successMessage }
            ])
        } catch (error) {
            console.error('Action error', error)
            setMessages(prev => [
                ...prev,
                { role: 'system', content: meta.errorMessage }
            ])
        } finally {
            setIsLoading(false)
        }
    }

    const handleDeclineAction = (idx: number) => {
        const msg = messages[idx]
        if (!msg?.action || msg.actionStatus !== 'pending') return
        setMessages(prev => prev.map((m, i) => i === idx ? { ...m, actionStatus: 'declined' as const } : m))
    }

    const needsSessionSelect = pendingFiles.length > 0 && !contextSessionId

    return (
        <div className={`chat-widget ${windowMode}`}>
            {isOpen && (
                <div className={`chat-window ${windowMode}`}>
                    <div className="chat-header">
                        <span style={{ display: 'flex', alignItems: 'center' }}><Bot size={24} /></span>
                        <div className="chat-header-titles">
                            <span className="chat-title">TheraTrack-Assistent</span>
                            <span className="chat-subtitle">{patientName || 'Sitzungen & Protokolle'}</span>
                        </div>
                        <div className="chat-header-actions">
                            <button
                                type="button"
                                className={`chat-header-btn ${voiceChatOpen ? 'active' : ''}`}
                                onClick={() => voiceChatOpen ? closeVoiceChat() : openVoiceChat()}
                                title={voiceChatOpen ? 'Voice-Chat beenden' : 'Voice-Chat: freihändiges Gespräch (Whisper + Kokoro, lokal)'}
                            >
                                <Mic size={18} />
                            </button>
                            <button
                                type="button"
                                className={`chat-header-btn ${voiceOutput ? 'active' : ''}`}
                                onClick={() => setVoiceOutput(v => !v)}
                                title={voiceOutput ? 'Sprachausgabe aus (Gesprächsmodus beenden)' : 'Sprachausgabe an: Antworten werden vorgelesen (Kokoro), Diktate direkt gesendet'}
                            >
                                {voiceOutput ? <Volume2 size={18} /> : <VolumeX size={18} />}
                            </button>
                            <button
                                type="button"
                                className={`chat-header-btn ${showHistory ? 'active' : ''}`}
                                onClick={handleOpenHistory}
                                title="Chat-Verlauf anzeigen"
                            >
                                <History size={18} />
                            </button>
                            <button
                                type="button"
                                className="chat-header-btn"
                                onClick={() => setShowClearConfirm(true)}
                                title="Neuer Chat"
                            >
                                <MessageSquarePlus size={18} />
                            </button>
                            <button
                                type="button"
                                className="chat-header-btn"
                                onClick={handleModeToggle}
                                title={getModeTitle()}
                            >
                                {getModeIcon()}
                            </button>
                            <button
                                type="button"
                                className="chat-header-btn"
                                onClick={() => { setIsOpen(false); setWindowMode('floating') }}
                                title="Chat schließen"
                            >
                                <X size={18} />
                            </button>
                        </div>
                    </div>

                    {canEditProtocol && !voiceChatOpen && (
                        <div className="chat-mode-tabs">
                            <button
                                type="button"
                                className={`chat-mode-tab ${chatMode === 'chat' ? 'active' : ''}`}
                                onClick={() => setChatMode('chat')}
                            >
                                <MessageSquare size={14} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} /> Fragen
                            </button>
                            <button
                                type="button"
                                className={`chat-mode-tab ${chatMode === 'edit' ? 'active' : ''}`}
                                onClick={() => setChatMode('edit')}
                            >
                                <PenLine size={14} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} /> Agent
                            </button>
                        </div>
                    )}

                    {voiceChatOpen && (
                        <div className="voice-chat-panel">
                            <button
                                type="button"
                                className={`voice-circle ${voiceState}`}
                                onClick={handleVoiceCircleTap}
                                title={VOICE_STATE_INFO[voiceState].hint}
                            >
                                {voiceState === 'listening' ? <Mic size={48} />
                                    : voiceState === 'transcribing' ? <FileText size={48} />
                                        : voiceState === 'thinking' ? <Bot size={48} />
                                            : voiceState === 'speaking' ? <Volume2 size={48} /> : <Mic size={48} />}
                            </button>
                            <div className="voice-status-label">{VOICE_STATE_INFO[voiceState].label}</div>
                            <div className="voice-status-hint">{VOICE_STATE_INFO[voiceState].hint}</div>

                            <div className="voice-transcripts">
                                {voiceLastUser && (
                                    <div className="voice-transcript user">
                                        <span className="voice-transcript-who">Du</span>
                                        {voiceLastUser}
                                    </div>
                                )}
                                {voiceLastReply && (
                                    <div className="voice-transcript assistant">
                                        <span className="voice-transcript-who">Assistent</span>
                                        {voiceLastReply.length > 400 ? voiceLastReply.slice(0, 400) + '…' : voiceLastReply}
                                    </div>
                                )}
                            </div>

                            <button type="button" className="voice-exit-btn" onClick={closeVoiceChat}>
                                <X size={14} /> Voice-Chat beenden
                            </button>
                            <div className="voice-pipeline-note">
                                100 % lokal: Whisper (STT) → {isLocalProvider ? 'Qwen 3' : 'LLM'} → Kokoro (TTS)
                            </div>
                        </div>
                    )}

                    {/* Clear confirmation dialog */}
                    {showClearConfirm && (
                        <div className="chat-clear-confirm">
                            <div className="chat-clear-confirm-content">
                                <p>Neuen Chat starten?</p>
                                <span>Der aktuelle Verlauf wird zurückgesetzt.</span>
                                <div className="chat-clear-confirm-actions">
                                    <button className="chat-clear-confirm-yes" onClick={handleClearChat}>
                                        <Sparkles size={14} /> Neuer Chat
                                    </button>
                                    <button className="chat-clear-confirm-no" onClick={() => setShowClearConfirm(false)}>
                                        Abbrechen
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}

                    {!voiceChatOpen && (
                    <div className="chat-body-wrapper">
                        {/* History sidebar */}
                        {showHistory && (
                            <div className="chat-history-sidebar">
                                <div className="chat-history-header">
                                    <span className="chat-history-title">Verlauf</span>
                                    <button className="chat-history-new-btn" onClick={handleNewChat} title="Neuer Chat">
                                        <Plus size={12} style={{ marginRight: 4, verticalAlign: 'text-bottom' }} /> Neu
                                    </button>
                                </div>
                                <div className="chat-history-list">
                                    {historyLoading && <div className="chat-history-loading">Laden…</div>}
                                    {!historyLoading && conversationList.length === 0 && (
                                        <div className="chat-history-empty">Keine gespeicherten Chats</div>
                                    )}
                                    {conversationList.map(conv => (
                                        <div
                                            key={conv.id}
                                            className={`chat-history-item ${conversationId === conv.id ? 'active' : ''}`}
                                            onClick={() => loadConversation(conv.id)}
                                        >
                                            <div className="chat-history-item-title">{conv.title}</div>
                                            <div className="chat-history-item-date">{formatDate(conv.updated_at)}</div>
                                            <button
                                                className="chat-history-item-delete"
                                                onClick={(e) => { e.stopPropagation(); deleteConversation(conv.id); }}
                                                title="Konversation löschen"
                                            ><X size={13} /></button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        <div className="chat-main-column">
                        <div className="chat-messages">
                        {messages.map((msg, idx) => (
                            <div key={idx} className={`message ${msg.role}`}>
                                {msg.reasoning && (
                                    <details className="chat-reasoning">
                                        <summary><Brain size={13} style={{ verticalAlign: -2 }} /> Überlegungen</summary>
                                        <div className="chat-reasoning-text">{msg.reasoning}</div>
                                    </details>
                                )}
                                {msg.images && msg.images.length > 0 && (
                                    <div className="chat-msg-images">
                                        {msg.images.map((src, i) => (
                                            <img key={i} src={src} alt={`Anhang ${i + 1}`} className="chat-msg-image" />
                                        ))}
                                    </div>
                                )}
                                {msg.role === 'assistant' ? (
                                    <div
                                        className="message-markdown"
                                        dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.content) }}
                                    />
                                ) : (
                                    msg.content
                                )}
                                {msg.streaming && msg.toolStatus && (
                                    <div className="chat-tool-status"><Wrench size={13} style={{ verticalAlign: -2 }} /> {msg.toolStatus}</div>
                                )}
                                {msg.streaming && !msg.toolStatus && !msg.content && !msg.reasoning && (
                                    <>
                                        <div className="typing-indicator">
                                            <span className="typing-dot" />
                                            <span className="typing-dot" />
                                            <span className="typing-dot" />
                                        </div>
                                        {modelLoading && (
                                            <div className="chat-model-loading">{modelLoading}</div>
                                        )}
                                    </>
                                )}
                                {msg.action && (
                                    <div className="chat-action-card">
                                        <div className="chat-action-title">{getActionMeta(msg.action.type).title}</div>
                                        <div className="chat-action-summary">{msg.action.summary}</div>
                                        {msg.actionStatus === 'pending' ? (
                                            <div className="chat-action-buttons">
                                                <button
                                                    className="chat-action-confirm"
                                                    onClick={() => handleConfirmAction(idx)}
                                                    disabled={isLoading}
                                                >
                                                    {getActionMeta(msg.action.type).confirmLabel}
                                                </button>
                                                <button
                                                    className="chat-action-cancel"
                                                    onClick={() => handleDeclineAction(idx)}
                                                    disabled={isLoading}
                                                >
                                                    <X size={13} /> Abbrechen
                                                </button>
                                            </div>
                                        ) : (
                                            <div className={`chat-action-status ${msg.actionStatus}`}>
                                                {msg.actionStatus === 'confirmed' ? getActionMeta(msg.action.type).confirmedLabel : <><X size={13} style={{ verticalAlign: -2 }} /> Abgebrochen</>}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        ))}
                        {/* Standalone indicator only while nothing is streaming — a live
                            placeholder message renders its own dots, and showing both
                            put two "thinking" bubbles on screen at once. */}
                        {isLoading && !messages.some(m => m.streaming) && (
                            <div className="message assistant">
                                <div className="typing-indicator">
                                    <span className="typing-dot" />
                                    <span className="typing-dot" />
                                    <span className="typing-dot" />
                                </div>
                                {modelLoading && (
                                    <div className="chat-model-loading">{modelLoading}</div>
                                )}
                            </div>
                        )}
                        <div ref={messagesEndRef} />
                    </div>

                    {editBlocked && (
                        <div className="chat-edit-hint">
                            Bitte zuerst den offenen Vorschlag im Editor übernehmen oder ablehnen.
                        </div>
                    )}

                    {isTranscribing && (
                        <div className="chat-transcribing-hint">
                            <Mic size={14} style={{ verticalAlign: -2 }} /> Transkribiere Aufnahme…
                        </div>
                    )}

                    {pendingFiles.length > 0 && (
                        <div className="chat-attachments-bar">
                            <div className="chat-attachment-chips">
                                {pendingFiles.map((file, idx) => (
                                    <span key={idx} className="chat-attachment-chip" title={file.name}>
                                        {file.type.startsWith('image/') ? <ImageIcon size={14} /> : file.type.startsWith('audio/') ? <Music size={14} /> : <FileText size={14} />}
                                        <span className="chat-attachment-name">{file.name}</span>
                                        <button type="button" onClick={() => removePendingFile(idx)} title="Entfernen"><X size={13} /></button>
                                    </span>
                                ))}
                            </div>
                            <div className="chat-attachment-target">
                                {needsSessionSelect ? (
                                    <select
                                        value={uploadSessionId}
                                        onChange={(e) => setUploadSessionId(e.target.value ? Number(e.target.value) : '')}
                                    >
                                        <option value="">Sitzung wählen…</option>
                                        {sessionOptions.map((s: any) => (
                                            <option key={s.id} value={s.id}>
                                                #{s.id} · {s.date}
                                            </option>
                                        ))}
                                    </select>
                                ) : (
                                    <span className="chat-attachment-info">→ Sitzung #{contextSessionId || uploadSessionId}</span>
                                )}
                                <button
                                    type="button"
                                    className="chat-attachment-upload"
                                    onClick={() => uploadPendingFiles()}
                                    disabled={uploading || (needsSessionSelect && !uploadSessionId)}
                                >
                                    {uploading ? <><Loader2 size={14} className="spin" /> Lädt…</> : <><Paperclip size={14} /> An Sitzung anhängen</>}
                                </button>
                            </div>
                            {chatMode === 'chat' && pendingFiles.some(f => f.type.startsWith('image/')) && (
                                <div className="chat-attachment-hint">
                                    <ImageIcon size={13} style={{ verticalAlign: -2 }} /> Bilder werden beim Senden direkt an die KI übergeben (multimodal) –
                                    „An Sitzung anhängen" speichert sie stattdessen zur Sitzung.
                                </div>
                            )}
                        </div>
                    )}

                    <form className="chat-input-area" onSubmit={handleSendMessage} style={{ position: 'relative' }}>
                        {/* @-mention dropdown */}
                        {chatMention && chatMentionCandidates.length > 0 && (
                            <div style={{ position: 'absolute', bottom: '100%', left: 8, marginBottom: '6px', background: 'white', border: '1px solid #e2e8f0', borderRadius: '10px', boxShadow: '0 8px 24px rgba(0,0,0,0.14)', zIndex: 80, minWidth: '260px', maxWidth: '380px', padding: '4px', maxHeight: '240px', overflowY: 'auto' }}>
                                <div style={{ fontSize: '10px', color: '#94a3b8', padding: '4px 10px 2px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                                    Patient, Bildanhang oder Wiki-Quelle verknüpfen
                                </div>
                                {chatMentionCandidates.map((item, i) => (
                                    <div
                                        key={item.kind === 'doc' ? `d${item.doc.id}` : item.kind === 'attachment' ? `a${item.attachment.id}` : `p${item.patient.id}`}
                                        onMouseDown={e => { e.preventDefault(); pickChatMention(item) }}
                                        onMouseEnter={() => setChatMentionIdx(i)}
                                        style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 10px', cursor: 'pointer', borderRadius: '6px', background: i === chatMentionIdx ? '#eff6ff' : 'transparent' }}
                                    >
                                        {item.kind === 'patient' ? (
                                            <>
                                                <User size={15} style={{ flexShrink: 0 }} />
                                                <div>
                                                    <div style={{ fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>{item.patient.pseudonym}</div>
                                                    <div style={{ fontSize: '11px', color: '#16a34a' }}>Patientenkontext setzen</div>
                                                </div>
                                            </>
                                        ) : item.kind === 'attachment' ? (
                                            <>
                                                <ImageIcon size={15} style={{ flexShrink: 0 }} />
                                                <div style={{ minWidth: 0 }}>
                                                    <div style={{ fontSize: '13px', color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.attachment.filename}</div>
                                                    <div style={{ fontSize: '11px', color: item.attachment.hasDescription ? '#d97706' : '#94a3b8' }}>
                                                        {item.attachment.hasDescription ? 'Bildbeschreibung anhängen' : 'Erst „Analysieren" — noch keine Beschreibung'}
                                                    </div>
                                                </div>
                                            </>
                                        ) : (
                                            <>
                                                <FileText size={15} style={{ flexShrink: 0 }} />
                                                <div style={{ minWidth: 0 }}>
                                                    <div style={{ fontSize: '13px', color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.doc.title}</div>
                                                    <div style={{ fontSize: '11px', color: '#3b82f6' }}>Wiki-Quelle anhängen</div>
                                                </div>
                                            </>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                        {/* @-mention context chips */}
                        {(ctxWikiDocs.length > 0 || ctxAttachments.length > 0 || ctxPatient) && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', padding: '6px 8px 0' }}>
                                {ctxPatient && (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#f0fdf4', color: '#15803d', border: '1px solid #bbf7d0', borderRadius: '6px', padding: '2px 8px', fontSize: '12px', fontWeight: 600 }}>
                                        <User size={13} /> @{ctxPatient.pseudonym}
                                        <button type="button" onClick={() => setCtxPatient(null)} title="Patientenkontext entfernen"
                                            className="btn link" style={{ color: '#15803d', fontSize: '13px' }}>×</button>
                                    </span>
                                )}
                                {ctxAttachments.map(a => (
                                    <span key={`att-${a.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a', borderRadius: '6px', padding: '2px 8px', fontSize: '12px' }}
                                        title={a.hasDescription ? '' : 'Kein Analyse-Text — bitte erst „Analysieren" im Dateien-Tab'}>
                                        <ImageIcon size={13} /> @{a.filename.length > 20 ? a.filename.slice(0, 18) + '…' : a.filename}{a.hasDescription ? null : <AlertTriangle size={12} style={{ verticalAlign: -2 }} />}
                                        <button type="button" onClick={() => setCtxAttachments(prev => prev.filter(x => x.id !== a.id))} title="Anhang entfernen"
                                            className="btn link" style={{ color: '#b45309', fontSize: '13px' }}>×</button>
                                    </span>
                                ))}
                                {ctxWikiDocs.map(d => (
                                    <span key={d.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', borderRadius: '6px', padding: '2px 8px', fontSize: '12px' }}>
                                        <FileText size={13} /> @{d.title.length > 24 ? d.title.slice(0, 22) + '…' : d.title}
                                        <button type="button" onClick={() => setCtxWikiDocs(prev => prev.filter(x => x.id !== d.id))} title="Quelle entfernen"
                                            className="btn link" style={{ color: '#1d4ed8', fontSize: '13px' }}>×</button>
                                    </span>
                                ))}
                            </div>
                        )}
                        {/* Referenced protocol text chip */}
                        {selectedProtocolText && (
                            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '8px 10px', margin: '0 8px' }}>
                                <span className="chat-protocol-ref-chip">
                                    <PenLine size={15} style={{ flexShrink: 0 }} />
                                    <span className="chat-protocol-ref-text">
                                        "{selectedProtocolText.length > 80 ? selectedProtocolText.slice(0, 78) + '…' : selectedProtocolText}"
                                    </span>
                                    <button type="button" onClick={() => setSelectedProtocolText(null)} title="Referenz entfernen"
                                        className="btn link" style={{ color: '#7c3aed', fontSize: '14px', flexShrink: 0 }}>×</button>
                                </span>
                            </div>
                        )}
                        <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            accept="image/*,application/pdf,audio/*"
                            style={{ display: 'none' }}
                            onChange={handleFilesSelected}
                        />
                        <textarea
                            ref={inputRef}
                            rows={1}
                            className="chat-input"
                            placeholder={
                                isRecording ? '🔴 Aufnahme läuft…'
                                    : chatMode === 'edit' ? 'Änderung beschreiben...'
                                        : 'Frage stellen, diktieren oder Datei anhängen...'
                            }
                            value={inputValue}
                            onChange={(e) => {
                                setInputValue(e.target.value)
                                autoGrow(e.target)
                                detectChatMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
                            }}
                            onFocus={() => {
                                // Link the staged editor selection only now, when the
                                // user actually moves into the chat with it still active.
                                if (pendingProtocolSelection) {
                                    setSelectedProtocolText(pendingProtocolSelection)
                                    setPendingProtocolSelection(null)
                                }
                            }}
                            onBlur={() => setTimeout(() => setChatMention(null), 150)}
                            onKeyDown={(e) => {
                                if (chatMention && chatMentionCandidates.length > 0) {
                                    if (e.key === 'ArrowDown') { e.preventDefault(); setChatMentionIdx(i => (i + 1) % chatMentionCandidates.length); return }
                                    if (e.key === 'ArrowUp') { e.preventDefault(); setChatMentionIdx(i => (i - 1 + chatMentionCandidates.length) % chatMentionCandidates.length); return }
                                    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickChatMention(chatMentionCandidates[chatMentionIdx]); return }
                                    if (e.key === 'Escape') { e.preventDefault(); setChatMention(null); return }
                                }
                                if (e.key === 'Enter' && !e.shiftKey) {
                                    e.preventDefault()
                                    handleSendMessage()
                                }
                            }}
                            disabled={isLoading || editBlocked}
                        />
                        <div className="chat-input-toolbar">
                            <div className="chat-toolbar-left">
                                <button
                                    type="button"
                                    className="chat-icon-btn"
                                    onClick={() => fileInputRef.current?.click()}
                                    disabled={isLoading || editBlocked}
                                    title="Datei anhängen"
                                >
                                    <Plus size={18} />
                                </button>
                                <div style={{ position: 'relative', display: 'flex' }}>
                                    <button
                                        type="button"
                                        className={`chat-model-selector-btn ${showModelMenu ? 'active' : ''}`}
                                        onClick={() => setShowModelMenu(!showModelMenu)}
                                        title="KI-Modell wechseln"
                                    >
                                        {enabledProviders.length > 1 ? `${PROVIDER_LABELS[provider]}: ${providerModelLabel(provider)}` : providerModelLabel(provider)} <ChevronUp size={16} style={{ marginLeft: '4px' }} />
                                    </button>
                                    {showModelMenu && (
                                        <div className="chat-model-menu">
                                            {enabledProviders.map(p => (
                                                <div key={p}>
                                                    {enabledProviders.length > 1 && (
                                                        <div className="chat-model-group-label">{PROVIDER_LABELS[p]}</div>
                                                    )}
                                                    {p === 'local' ? (
                                                        <>
                                                            <div
                                                                className={`chat-model-option ${provider === 'local' && localModel === 'qwen' ? 'active' : ''}`}
                                                                onClick={() => selectProviderModel('local', 'qwen')}
                                                            >
                                                                Qwen 3 (14B)
                                                            </div>
                                                        </>
                                                    ) : p === 'google' ? (
                                                        (['gemini-flash-latest', 'gemini-3.5-flash', 'gemini-2.5-flash', 'gemini-2.0-flash'] as AiGoogleModel[]).map(m => (
                                                            <div
                                                                key={m}
                                                                className={`chat-model-option ${provider === 'google' && googleModel === m ? 'active' : ''}`}
                                                                onClick={() => selectProviderModel('google', m)}
                                                            >
                                                                {m}
                                                            </div>
                                                        ))
                                                    ) : p === 'anthropic' ? (
                                                        <div
                                                            className={`chat-model-option ${provider === 'anthropic' ? 'active' : ''}`}
                                                            onClick={() => selectProviderModel('anthropic', anthropicModel)}
                                                        >
                                                            {anthropicModel}
                                                        </div>
                                                    ) : (
                                                        (azureDeployments.length > 0 ? azureDeployments : ['gpt-5-mini', '5.4-nano'] as AiAzureModel[]).map(m => (
                                                            <div
                                                                key={m}
                                                                className={`chat-model-option ${provider === 'azure' && azureModel === m ? 'active' : ''}`}
                                                                onClick={() => selectProviderModel('azure', m)}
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
                                {provider === 'local' && (
                                    <button
                                        type="button"
                                        className={`chat-icon-btn ${reasoningOn ? 'active-reasoning' : ''}`}
                                        onClick={handleReasoningToggle}
                                        title={reasoningOn ? 'Reasoning ausschalten' : 'Reasoning einschalten'}
                                    >
                                        <Lightbulb size={18} />
                                    </button>
                                )}
                            </div>
                            <div className="chat-toolbar-right">
                                <button
                                    type="button"
                                    className={`chat-icon-btn ${isRecording ? 'recording' : ''}`}
                                    onClick={toggleRecording}
                                    disabled={isLoading || editBlocked || isTranscribing}
                                    title={isRecording ? 'Aufnahme stoppen' : 'Per Mikrofon diktieren'}
                                >
                                    <Mic size={18} />
                                </button>
                                {isLoading ? (
                                    <button
                                        type="button"
                                        className="chat-stop-btn"
                                        onClick={stopGeneration}
                                        title="Generierung stoppen"
                                    >
                                        <Square size={14} fill="currentColor" />
                                    </button>
                                ) : (
                                    <button
                                        type="submit"
                                        className="chat-send-btn"
                                        disabled={editBlocked || (!inputValue.trim() && pendingFiles.length === 0)}
                                        title="Senden"
                                    >
                                        <SendHorizontal size={18} />
                                    </button>
                                )}
                            </div>
                        </div>
                    </form>
                    </div>
                    </div>
                    )}
                </div>
            )}

            <button
                className={`chat-fab ${isOpen ? 'open' : ''}`}
                onClick={() => { setIsOpen(!isOpen); if (isOpen) setWindowMode('floating') }}
                title={isOpen ? "Chat schließen" : "Chat öffnen"}
            >
                {isOpen ? <X size={24} /> : <MessageSquare size={24} />}
            </button>
        </div>
    )
}
