import { createContext, useContext, useState, ReactNode } from 'react'

// Bridge to the protocol editor: lets the chat read the current protocol
// and hand back an AI edit proposal that is shown as a diff in the editor.
export interface ProtocolEditorAttachment {
    id: number
    filename: string
    mime_type?: string
    hasDescription: boolean
}

export interface ProtocolEditorBridge {
    getProtocolHtml: () => string
    onEditProposal: (newHtml: string, summary: string) => void
    hasPendingEdit: boolean
    // Image attachments of the session — @-mentionable as context in the chat.
    getAttachments?: () => ProtocolEditorAttachment[]
}

// Page-specific context for the global assistant chat. Pages (e.g. the
// protocol editor) can announce the patient they are working with and,
// optionally, a protocol editor bridge for AI edit suggestions.
export interface ChatAssistantState {
    patientId?: number
    patientName?: string
    // Session the user is currently working on (e.g. in the protocol editor);
    // used as default target for chat file attachments.
    sessionId?: number
    protocolEditor?: ProtocolEditorBridge
    // When the editor is a clinical *report* (Bericht/Antrag) rather than a session
    // protocol, docType selects the type-specific AI editing flow (/ai/bericht-edit).
    // berichtPatientIds carries the covered patients for a Großer Fallbericht.
    docType?: string
    berichtPatientIds?: number[]
}

interface ChatAssistantContextValue {
    chatContext: ChatAssistantState
    setChatContext: (state: ChatAssistantState) => void
    isOpen: boolean
    setIsOpen: (isOpen: boolean) => void
    windowMode: 'floating' | 'fullscreen' | 'sidebar'
    setWindowMode: (mode: 'floating' | 'fullscreen' | 'sidebar') => void
    chatMode: 'chat' | 'edit'
    setChatMode: (mode: 'chat' | 'edit') => void
    selectedProtocolText: string | null
    setSelectedProtocolText: (text: string | null) => void
    // Editor selection staged but not yet linked into the chat. It only becomes
    // a chat reference (selectedProtocolText) once the user focuses the chat.
    pendingProtocolSelection: string | null
    setPendingProtocolSelection: (text: string | null) => void
    prefillInput: string | null
    setPrefillInput: (text: string | null) => void
}

const ChatAssistantContext = createContext<ChatAssistantContextValue>({
    chatContext: {},
    setChatContext: () => { },
    isOpen: false,
    setIsOpen: () => { },
    windowMode: 'floating',
    setWindowMode: () => { },
    chatMode: 'chat',
    setChatMode: () => { },
    selectedProtocolText: null,
    setSelectedProtocolText: () => { },
    pendingProtocolSelection: null,
    setPendingProtocolSelection: () => { },
    prefillInput: null,
    setPrefillInput: () => { },
})

export function ChatAssistantProvider({ children }: { children: ReactNode }) {
    const [chatContext, setChatContext] = useState<ChatAssistantState>({})
    const [isOpen, setIsOpen] = useState(false)
    const [windowMode, setWindowMode] = useState<'floating' | 'fullscreen' | 'sidebar'>('floating')
    const [chatMode, setChatMode] = useState<'chat' | 'edit'>('chat')
    const [selectedProtocolText, setSelectedProtocolText] = useState<string | null>(null)
    const [pendingProtocolSelection, setPendingProtocolSelection] = useState<string | null>(null)
    const [prefillInput, setPrefillInput] = useState<string | null>(null)
    return (
        <ChatAssistantContext.Provider value={{ chatContext, setChatContext, isOpen, setIsOpen, windowMode, setWindowMode, chatMode, setChatMode, selectedProtocolText, setSelectedProtocolText, pendingProtocolSelection, setPendingProtocolSelection, prefillInput, setPrefillInput }}>
            {children}
        </ChatAssistantContext.Provider>
    )
}

export function useChatAssistant() {
    return useContext(ChatAssistantContext)
}
