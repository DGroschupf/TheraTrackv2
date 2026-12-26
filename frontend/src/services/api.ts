import axios from 'axios'

// Determine API URL based on environment
// Set VITE_API_URL to point at a deployed backend.
// In development, use localhost:8000
function getApiBaseUrl(): string {
  // 1. Check for explicit environment variable (set during build or runtime)
  if (import.meta.env?.VITE_API_URL) {
    return import.meta.env.VITE_API_URL as string
  }

  // 2. Default to localhost for development
  return 'http://localhost:8000'
}

export const API_BASE_URL = getApiBaseUrl()

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
})

// The encrypted database is locked until a user logs in. If the backend was
// restarted (or the user logged out elsewhere), any DB-backed request returns
// HTTP 423 Locked — force the app back to the login/unlock screen.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 423) {
      window.dispatchEvent(new CustomEvent('auth:locked'))
    }
    return Promise.reject(error)
  }
)

let authToken: string | null = null

export type AiProvider = 'local' | 'azure' | 'google' | 'anthropic'
export type AiLocalModel = 'qwen'

export function getAiProvider(): AiProvider {
  const stored = localStorage.getItem('aiProvider')
  if (stored === 'google') return 'google'
  if (stored === 'anthropic') return 'anthropic'
  return stored === 'azure' ? 'azure' : 'local'
}

export function setAiProvider(provider: AiProvider): void {
  localStorage.setItem('aiProvider', provider)
}

const ALL_AI_PROVIDERS: AiProvider[] = ['local', 'azure', 'google', 'anthropic']

// Which providers are enabled at all (checkbox selection in Settings). Multiple
// providers can be enabled at once; the chat UI then lets the user pick a model
// from any of them. Falls back to the single active provider for old data.
export function getEnabledAiProviders(): AiProvider[] {
  const stored = localStorage.getItem('aiProvidersEnabled')
  if (stored) {
    try {
      const parsed = JSON.parse(stored)
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((p): p is AiProvider => ALL_AI_PROVIDERS.includes(p))
        if (valid.length > 0) return valid
      }
    } catch { /* fall through to default below */ }
  }
  return [getAiProvider()]
}

export function setEnabledAiProviders(providers: AiProvider[]): void {
  localStorage.setItem('aiProvidersEnabled', JSON.stringify(providers))
}

export function getInlineAiProvider(): AiProvider {
  const stored = localStorage.getItem('inlineAiProvider')
  if (stored === 'google') return 'google'
  return stored === 'azure' ? 'azure' : 'local'
}

export function setInlineAiProvider(provider: AiProvider): void {
  localStorage.setItem('inlineAiProvider', provider)
}

// One local chat model remains (Qwen3-14B, text-only). The getter still
// exists so stored values from older installs resolve to it instead of leaking
// a removed key into the X-AI-Model header.
export function getAiLocalModel(): AiLocalModel {
  return 'qwen'
}

export function setAiLocalModel(model: AiLocalModel): void {
  localStorage.setItem('aiLocalModel', model)
}

export function getAiReasoning(): boolean {
  return localStorage.getItem('aiReasoning') === 'on'
}

export function setAiReasoning(enabled: boolean): void {
  localStorage.setItem('aiReasoning', enabled ? 'on' : 'off')
}

export type AiAzureModel = string
export type AiGoogleModel = string

export function getAiAzureModel(): AiAzureModel {
  const stored = localStorage.getItem('aiAzureModel')
  return stored || ''
}

export function setAiAzureModel(model: AiAzureModel): void {
  localStorage.setItem('aiAzureModel', model)
}

export function getAiGoogleModel(): AiGoogleModel {
  const stored = localStorage.getItem('aiGoogleModel')
  return stored || 'gemini-flash-latest'
}

export function setAiGoogleModel(model: AiGoogleModel): void {
  localStorage.setItem('aiGoogleModel', model)
}

export type AiAnthropicModel = string

// Claude models for the chat provider. Default to the most capable current model.
export function getAiAnthropicModel(): AiAnthropicModel {
  return localStorage.getItem('aiAnthropicModel') || 'claude-opus-4-8'
}

export function setAiAnthropicModel(model: AiAnthropicModel): void {
  localStorage.setItem('aiAnthropicModel', model)
}

function aiHeaders(): Record<string, string> {
  return {
    'X-AI-Provider': getAiProvider(),
    'X-AI-Model': getAiLocalModel(),
    'X-AI-Reasoning': getAiReasoning() ? 'on' : 'off',
    'X-AI-Azure-Model': getAiAzureModel(),
    'X-AI-Google-Model': getAiGoogleModel(),
    'X-AI-Anthropic-Model': getAiAnthropicModel(),
  }
}

// Interceptor to add token + AI provider to every request
api.interceptors.request.use(
  (config) => {
    // Always check localStorage first (in case token was set elsewhere)
    const storedToken = localStorage.getItem('token')
    const tokenToUse = authToken || storedToken

    // Add Authorization header if token exists
    if (tokenToUse) {
      config.headers.Authorization = `Bearer ${tokenToUse}`
      // Update in-memory token if we got it from localStorage
      if (!authToken && storedToken) {
        authToken = storedToken
      }
    }

    // Add AI provider/model/reasoning headers for /api/ai/* requests
    if (config.url?.startsWith('/api/ai/')) {
      Object.entries(aiHeaders()).forEach(([key, value]) => {
        if (config.headers && config.headers[key] === undefined) {
          config.headers[key] = value
        }
      })

      // Override provider for inline-suggest specifically
      if (config.url?.includes('/api/ai/inline-suggest') && config.headers) {
        config.headers['X-AI-Provider'] = getInlineAiProvider()
      }
    }

    return config
  },
  (error) => {
    return Promise.reject(error)
  }
)

// Interceptor to handle 401 errors (unauthorized)
api.interceptors.response.use(
  (response) => response,
  (error) => {
    console.log("API Interceptor Error:", error.response?.status, error.response?.data);
    return Promise.reject(error)
  }
)

export const authService = {
  setToken: (token: string | null) => {
    authToken = token
    if (token) {
      api.defaults.headers.common['Authorization'] = `Bearer ${token}`
      localStorage.setItem('token', token)
    } else {
      delete api.defaults.headers.common['Authorization']
      localStorage.removeItem('token')
    }
  },

  login: async (username: string, password: string) => {
    // URL-encoded form data for OAuth2
    const formData = new URLSearchParams()
    formData.append('username', username)
    formData.append('password', password)

    const response = await api.post('/api/auth/login', formData, {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    })
    return response.data as { access_token: string; token_type: string; user: { id: number; username: string; email: string } }
  },
  register: (data: any) => api.post('/api/auth/register', data),
  // Lock the vault on the server (drops the in-memory key). Best-effort.
  logout: () => api.post('/api/auth/logout'),
  // Regain access with the one-time recovery code and set a new password.
  recover: (username: string, recovery_code: string, new_password: string) =>
    api.post('/api/auth/recover', { username, recovery_code, new_password }),
  // Add another user to the shared encrypted DB (must be logged in).
  addUser: (data: { username: string; email: string; password: string }) =>
    api.post('/api/auth/users', data),
  getMe: () => api.get('/api/auth/me'),
  getSettings: () => api.get('/api/auth/me/settings'),
  updateSettings: (data: any) => api.put('/api/auth/me/settings', data),
}

export const backupService = {
  listAutoBackups: () => api.get('/api/backup/auto-backups'),
  restoreAutoBackup: (filename: string) => api.post(`/api/backup/restore/${filename}`),
  // Portable encrypted bundle (SQLCipher DB + vault.json) — the only backup
  // form that can be restored on another device, because the DB key exists
  // solely password-wrapped inside vault.json.
  downloadEncryptedBundle: () => api.get('/api/backup/download-encrypted', { responseType: 'blob' }),
  restoreEncryptedBundle: (file: File, username: string, password: string) => {
    const form = new FormData()
    form.append('file', file)
    form.append('username', username)
    form.append('password', password)
    return api.post('/api/backup/restore-encrypted', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
}

export const educationService = {
  getProgress: () => api.get('/api/education/progress'),
  getMonthlyBreakdown: (months = 12) =>
    api.get('/api/education/monthly-breakdown', { params: { months } }),
  getSettings: () => api.get('/api/education/settings'),
  updateSettings: (data: any) => api.put('/api/education/settings', data),
  getJobs: () => api.get('/api/education/jobs'),
  createJob: (data: any) => api.post('/api/education/jobs', data),
  deleteJob: (id: number) => api.delete(`/api/education/jobs/${id}`),
  adjustProgress: (data: any) => api.put('/api/education/progress/adjust', data),
  importProgressTotals: (data: { self_experience?: number; seminars?: number }) =>
    api.put('/api/education/progress/import-totals', data),
  resetProgress: () => api.post('/api/education/progress/reset'),
}

export const sessionService = {
  getSessions: (params?: any) => api.get('/api/sessions/', { params }),
  getSession: (id: number) => api.get(`/api/sessions/${id}`),
  createSession: (data: any) => api.post('/api/sessions/', data),
  createRecurringSession: (data: any) => api.post('/api/sessions/recurring', data),
  updateSession: (id: number, data: any) => api.put(`/api/sessions/${id}`, data),
  deleteSession: (id: number, deleteSeries: boolean = false) => api.delete(`/api/sessions/${id}`, { params: { delete_series: deleteSeries } }),
  getSessionTypes: () => api.get('/api/sessions/types/list'),
  getSessionStatuses: () => api.get('/api/sessions/statuses/list'),
  getBillingCodes: () => api.get('/api/sessions/billing-codes/list'),
  generateRecurringSessions: () => api.post('/api/sessions/generate-recurring'),
  getQuarterBilling: (year: number, quarter: number) => api.get('/api/sessions/quarter-billing', { params: { year, quarter } }),
  transitionPastPlannedSessions: () => api.post('/api/sessions/transition-past-planned'),
  previewImport: (text: string) => api.post('/api/sessions/preview-import', { text }),
  executeImport: (importType: string, rows: any[]) => api.post('/api/sessions/import', { import_type: importType, rows }),
}

export const patientService = {
  getPatients: () => api.get('/api/patients/'),
  getPatient: (id: number) => api.get(`/api/patients/${id}`),
  createPatient: (data: any) => api.post('/api/patients/', data),
  updatePatient: (id: number, data: any) => api.put(`/api/patients/${id}`, data),
  getReminders: (threshold?: number) => api.get('/api/patients/reminders/limits', { params: threshold ? { threshold } : {} }),
  deletePatient: (id: number) => api.delete(`/api/patients/${id}`),
  decryptPatientName: (id: number, masterPassword: string) =>
    api.post(`/api/patients/${id}/decrypt`, { master_password: masterPassword }),
  getPatientSessions: (id: number) => api.get(`/api/patients/${id}/sessions`),
  getSummary: (id: number) => api.get(`/api/patients/${id}/summary`),
  rebuildSummary: (id: number, scratch?: boolean) =>
    api.post(`/api/patients/${id}/summary/rebuild`, null, { params: scratch ? { scratch: true } : {} }),
  setTherapyStatus: (id: number, status: 'ACTIVE' | 'FINISHED', finishedDate?: string) =>
    api.put(`/api/patients/${id}/therapy-status`, { status, finished_date: finishedDate ?? null }),
}

export const financeService = {
  getTaxSettings: () => api.get('/api/finances/tax-settings'),
  updateTaxSettings: (data: any) => api.put('/api/finances/tax-settings', data),
  calculateTaxes: (grossIncome: number) =>
    api.get('/api/finances/calculate-taxes', { params: { gross_income: grossIncome } }),
  getIncomeSummary: () => api.get('/api/finances/income-summary'),
  getMonthlyBreakdown: (months = 12) =>
    api.get('/api/finances/monthly-breakdown', { params: { months } }),
  getExpenses: () => api.get('/api/finances/expenses'),
  updateExpenses: (data: any) => api.put('/api/finances/expenses', data),
  getSidejobs: () => api.get('/api/finances/sidejobs'),
  createSidejob: (data: any) => api.post('/api/finances/sidejobs', data),
  deleteSidejob: (id: number) => api.delete(`/api/finances/sidejobs/${id}`),
  getCredits: () => api.get('/api/finances/credits'),
  createCredit: (data: any) => api.post('/api/finances/credits', data),
  deleteCredit: (id: number) => api.delete(`/api/finances/credits/${id}`),
  getStates: () => api.get('/api/finances/reference-data/states'),
  getInsuranceFunds: () => api.get('/api/finances/reference-data/insurance-funds'),
}

export const protocolService = {
  getAllProtocols: () =>
    api.get('/api/protocols/all'),
  getProtocol: (sessionId: number) => api.get(`/api/protocols/session/${sessionId}`),
  createOrUpdateProtocol: (sessionId: number, data: any, opts?: { skipSummaryRebuild?: boolean }) =>
    api.post(`/api/protocols/session/${sessionId}`, data, {
      params: opts?.skipSummaryRebuild ? { skip_summary_rebuild: true } : undefined,
    }),
  deleteProtocol: (sessionId: number) =>
    api.delete(`/api/protocols/session/${sessionId}`),
  reassignProtocol: (sessionId: number, targetSessionId: number) =>
    api.post(`/api/protocols/session/${sessionId}/reassign`, { target_session_id: targetSessionId }),
  uploadAttachment: (sessionId: number, file: File) => {
    const formData = new FormData()
    formData.append('file', file)
    return api.post(`/api/protocols/session/${sessionId}/attachments`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
  deleteAttachment: (attachmentId: number) =>
    api.delete(`/api/protocols/attachments/${attachmentId}`),
  downloadAttachment: (attachmentId: number) =>
    api.get(`/api/protocols/attachments/${attachmentId}/download`, { responseType: 'blob' }),
  getProtocolsForPatient: (patientId: number) =>
    api.get(`/api/protocols/patient/${patientId}`),
  previewWordImport: (file: File) => {
    const formData = new FormData()
    formData.append('file', file)
    // Not under /api/ai/, so the request interceptor won't attach these —
    // the endpoint needs them itself for AI-based EPM-phase attribution.
    return api.post('/api/protocols/import/preview', formData, {
      headers: { 'Content-Type': 'multipart/form-data', ...aiHeaders() },
    })
  },
  previewWordImportBulk: (files: File[]) => {
    const formData = new FormData()
    files.forEach(f => formData.append('files', f))
    return api.post('/api/protocols/import/preview-bulk', formData, {
      headers: { 'Content-Type': 'multipart/form-data', ...aiHeaders() },
    })
  },
}

export const antraegeService = {
  getTypes: () => api.get('/api/antraege/types'),
  list: (patientId?: number) => api.get('/api/antraege/', { params: patientId ? { patient_id: patientId } : {} }),
  get: (id: number) => api.get(`/api/antraege/${id}`),
  create: (data: any) => api.post('/api/antraege/', data),
  update: (id: number, data: any) => api.put(`/api/antraege/${id}`, data),
  delete: (id: number) => api.delete(`/api/antraege/${id}`),
}

export const berichteService = {
  getTypes: () => api.get('/api/berichte/types'),
  list: (patientId?: number) => api.get('/api/berichte/', { params: patientId ? { patient_id: patientId } : {} }),
  get: (id: number) => api.get(`/api/berichte/${id}`),
  create: (data: any) => api.post('/api/berichte/', data),
  update: (id: number, data: any) => api.put(`/api/berichte/${id}`, data),
  delete: (id: number) => api.delete(`/api/berichte/${id}`),
  getReminders: () => api.get('/api/berichte/reminders/all'),
}

export interface LocalQueueJob {
  priority: 'high' | 'low'
  label: string
  running_seconds?: number
  waiting_seconds?: number
}

export interface LoadedModel {
  model: string
  size_vram?: number | null
  expires_at?: string | null
}

/** Which local models are in memory. Only the chat-selected one stays resident;
 *  the vision and inline models are loaded on demand and released again. */
export interface ModelDownload {
  status?: string
  completed?: number
  total?: number
  percent?: number
}

export interface ModelResidency {
  resident: string | null
  /** Tags being loaded right now — a cold 14B start takes tens of seconds. */
  loading: string[]
  /**
   * Tags still being downloaded. Only the chat model ships with the app; the
   * vision and inline models are pulled the first time they are needed, which
   * is minutes rather than seconds.
   */
  downloading: Record<string, ModelDownload>
  loaded: LoadedModel[]
  keep_alive: { resident: string; transient: string }
}

export interface LocalQueueSnapshot {
  capacity: number
  active: LocalQueueJob[]
  waiting: LocalQueueJob[]
  models: ModelResidency
}

/** Human label for a local model tag (MLX id or Ollama tag), for status messages. */
export function modelDisplayName(tag: string): string {
  if (tag.includes('Qwen3-14B')) return 'Qwen 3 (14B)'
  if (tag.includes('Qwen3.5-2B') || tag.startsWith('qwen3.5:2b')) return 'Qwen 3.5 (2B)'
  if (tag.startsWith('qwen3:14b')) return 'Qwen 3 (14B)'
  return tag
}

/**
 * Cloud provider configuration as the backend reports it.
 *
 * The API key itself is never part of this — only `api_key_masked`, which
 * shows the last four characters so a stored key can be recognised without
 * being readable. `source` says which configuration is actually in effect:
 * 'db' (entered here), 'env' (set on the server) or 'none'.
 */
export interface AiProviderInfo {
  provider: 'azure' | 'google' | 'anthropic'
  fields: string[]
  configured: boolean
  source: 'db' | 'env' | 'none'
  api_key_masked: string | null
  endpoint: string | null
  api_version: string | null
  deployment: string | null
  extra_deployments: string | null
  model: string | null
}

export interface AiProviderUpdate {
  api_key?: string
  endpoint?: string
  api_version?: string
  deployment?: string
  extra_deployments?: string
  model?: string
}

export const aiProviderService = {
  list: () => api.get<{ providers: AiProviderInfo[] }>('/api/ai/providers'),
  save: (provider: string, settings: AiProviderUpdate) =>
    api.put<AiProviderInfo>(`/api/ai/providers/${provider}`, settings),
  clear: (provider: string) => api.delete<AiProviderInfo>(`/api/ai/providers/${provider}`),
  test: (provider: string) =>
    api.post<{ ok: boolean; detail: string }>(`/api/ai/providers/${provider}/test`, {}, { timeout: 30000 }),
}

export const aiService = {
  getAzureDeployments: () => api.get<{ deployments: string[] }>('/api/ai/azure-deployments'),
  getLocalQueue: () => api.get<LocalQueueSnapshot>('/api/ai/local-queue'),
  getCompletion: (text: string, cursorPosition?: number, context?: string) =>
    api.post('/api/ai/complete', { text, cursor_position: cursorPosition, context }),
  chat: (message: string, history: any[], patientId?: number) =>
    api.post('/api/ai/chat', { message, history, patient_id: patientId }),
  getDashboardMotivation: (sentence: string) =>
    api.post('/api/ai/chat', 
      { message: `Formuliere aus dem folgenden aktuellen Stand der Psychotherapie-Ausbildung einen einzigen, sehr kurzen, motivierenden Begrüßungssatz für ein Dashboard. Antworte NUR mit dem Satz ohne Einleitung.\n\nAktueller Stand: ${sentence}`, history: [] },
      { headers: { 'X-AI-Provider': 'local' } }
    ),
  inlineSuggest: (context: string, memoryContext?: string) =>
    api.post('/api/ai/inline-suggest', { context, ...(memoryContext ? { memory_context: memoryContext } : {}) }),
  transcribeAudio: (file: File) => {
    const formData = new FormData()
    formData.append('file', file)
    return api.post('/api/ai/transcribe', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    })
  },
  suggestProtocolEdit: (instruction: string, protocolHtml: string, history: any[] = [], patientId?: number, wikiDocIds?: number[], attachmentIds?: number[]) =>
    api.post('/api/ai/protocol-edit', {
      instruction, protocol_html: protocolHtml, history,
      patient_id: patientId ?? null,
      wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
      attachment_ids: attachmentIds && attachmentIds.length > 0 ? attachmentIds : null,
    }),
  // Report editing: type-specific prompt + read tools on the backend.
  suggestBerichtEdit: (
    instruction: string, documentHtml: string, docType: string, history: any[] = [],
    patientId?: number, patientIds?: number[], wikiDocIds?: number[], attachmentIds?: number[],
  ) =>
    api.post('/api/ai/bericht-edit', {
      instruction, document_html: documentHtml, doc_type: docType, history,
      patient_id: patientId ?? null,
      patient_ids: patientIds && patientIds.length > 0 ? patientIds : null,
      wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
      attachment_ids: attachmentIds && attachmentIds.length > 0 ? attachmentIds : null,
    }),
  // Vision AI analysis of an image attachment; persists + returns the description.
  analyzeAttachment: (attachmentId: number) =>
    api.post('/api/ai/analyze-attachment', { attachment_id: attachmentId }, { timeout: 180000 }),
  // Local Kokoro TTS: returns a WAV blob
  tts: (text: string, voice?: string) =>
    api.post('/api/ai/tts', { text, ...(voice ? { voice } : {}) }, { responseType: 'blob', timeout: 60000 }),
  classifyCalendarEvents: (events: any[]) =>
    // Backend classifies in chunks of ~25; a few hundred events => many sequential
    // Ollama calls, so allow up to 10 min before the client aborts.
    api.post('/api/ai/classify-calendar-events', { events }, { timeout: 600000 }),
  assistant: (message: string, history: any[], patientId?: number, images: string[] = [], mode?: string, wikiDocIds?: number[]) =>
    api.post('/api/ai/assistant', {
      message, history, patient_id: patientId, images, mode,
      wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
    }),
  // Streaming assistant via SSE-over-fetch. Calls the handlers as events arrive.
  assistantStream: async (
    message: string,
    history: any[],
    patientId: number | undefined,
    images: string[],
    handlers: {
      onToken: (text: string) => void
      onReasoning?: (text: string) => void
      onTool?: (label: string) => void
      onClear?: () => void
      onDone: (action: any | null) => void
      onError: (message: string) => void
    },
    signal?: AbortSignal,
    mode?: string,
    wikiDocIds?: number[]
  ) => {
    const token = localStorage.getItem('token')
    const response = await fetch(`${API_BASE_URL}/api/ai/assistant/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...aiHeaders(),
      },
      body: JSON.stringify({
        message, history, patient_id: patientId, images, mode,
        wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
      }),
      signal,
    })
    if (!response.ok || !response.body) {
      throw new Error(`Stream request failed (${response.status})`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false

    const handleEvent = (payload: any) => {
      switch (payload.type) {
        case 'token': handlers.onToken(payload.content || ''); break
        case 'reasoning': handlers.onReasoning?.(payload.content || ''); break
        case 'tool': handlers.onTool?.(payload.label || 'Arbeite…'); break
        case 'clear': handlers.onClear?.(); break
        case 'done': finished = true; handlers.onDone(payload.action || null); break
        case 'error': finished = true; handlers.onError(payload.message || 'Unbekannter Fehler'); break
        case 'ping': break  // keepalive — no action needed
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop() || ''
      for (const part of parts) {
        const line = part.trim()
        if (!line.startsWith('data:')) continue
        try {
          handleEvent(JSON.parse(line.slice(5).trim()))
        } catch {
          // ignore malformed chunks
        }
      }
    }
    if (!finished) {
      handlers.onError('Die Verbindung wurde unterbrochen.')
    }
  },
  // Streaming variant of suggestProtocolEdit via SSE-over-fetch.
  suggestProtocolEditStream: async (
    instruction: string,
    protocolHtml: string,
    history: any[],
    patientId: number | undefined,
    wikiDocIds: number[] | undefined,
    attachmentIds: number[] | undefined,
    handlers: {
      onToken: (text: string) => void
      onReasoning?: (text: string) => void
      onTool?: (label: string) => void
      onClear?: () => void
      onDone: (result: { updated_html: string; summary: string; message: string }) => void
      onError: (message: string) => void
    },
    signal?: AbortSignal,
  ) => {
    const token = localStorage.getItem('token')
    const response = await fetch(`${API_BASE_URL}/api/ai/protocol-edit/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...aiHeaders(),
      },
      body: JSON.stringify({
        instruction, protocol_html: protocolHtml, history,
        patient_id: patientId ?? null,
        wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
        attachment_ids: attachmentIds && attachmentIds.length > 0 ? attachmentIds : null,
      }),
      signal,
    })
    if (!response.ok || !response.body) {
      throw new Error(`Stream request failed (${response.status})`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false

    const handleEvent = (payload: any) => {
      switch (payload.type) {
        case 'token': handlers.onToken(payload.content || ''); break
        case 'reasoning': handlers.onReasoning?.(payload.content || ''); break
        case 'tool': handlers.onTool?.(payload.label || 'Arbeite…'); break
        case 'clear': handlers.onClear?.(); break
        case 'done':
          finished = true
          handlers.onDone({
            updated_html: payload.updated_html || '',
            summary: payload.summary || '',
            message: payload.message || '',
          })
          break
        case 'error': finished = true; handlers.onError(payload.message || 'Unbekannter Fehler'); break
        case 'ping': break
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop() || ''
      for (const part of parts) {
        const line = part.trim()
        if (!line.startsWith('data:')) continue
        try {
          handleEvent(JSON.parse(line.slice(5).trim()))
        } catch {
          // ignore malformed chunks
        }
      }
    }
    if (!finished) {
      handlers.onError('Die Verbindung wurde unterbrochen.')
    }
  },
  // Streaming variant of suggestBerichtEdit via SSE-over-fetch.
  suggestBerichtEditStream: async (
    instruction: string,
    documentHtml: string,
    docType: string,
    history: any[],
    patientId: number | undefined,
    berichtPatientIds: number[] | undefined,
    wikiDocIds: number[] | undefined,
    attachmentIds: number[] | undefined,
    handlers: {
      onToken: (text: string) => void
      onReasoning?: (text: string) => void
      onTool?: (label: string) => void
      onClear?: () => void
      onDone: (result: { updated_html: string; summary: string; message: string }) => void
      onError: (message: string) => void
    },
    signal?: AbortSignal,
  ) => {
    const token = localStorage.getItem('token')
    const response = await fetch(`${API_BASE_URL}/api/ai/bericht-edit/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...aiHeaders(),
      },
      body: JSON.stringify({
        instruction, document_html: documentHtml, doc_type: docType, history,
        patient_id: patientId ?? null,
        bericht_patient_ids: berichtPatientIds && berichtPatientIds.length > 0 ? berichtPatientIds : null,
        wiki_doc_ids: wikiDocIds && wikiDocIds.length > 0 ? wikiDocIds : null,
        attachment_ids: attachmentIds && attachmentIds.length > 0 ? attachmentIds : null,
      }),
      signal,
    })
    if (!response.ok || !response.body) {
      throw new Error(`Stream request failed (${response.status})`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false

    const handleEvent = (payload: any) => {
      switch (payload.type) {
        case 'token': handlers.onToken(payload.content || ''); break
        case 'reasoning': handlers.onReasoning?.(payload.content || ''); break
        case 'tool': handlers.onTool?.(payload.label || 'Arbeite…'); break
        case 'clear': handlers.onClear?.(); break
        case 'done':
          finished = true
          handlers.onDone({
            updated_html: payload.updated_html || '',
            summary: payload.summary || '',
            message: payload.message || '',
          })
          break
        case 'error': finished = true; handlers.onError(payload.message || 'Unbekannter Fehler'); break
        case 'ping': break
      }
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop() || ''
      for (const part of parts) {
        const line = part.trim()
        if (!line.startsWith('data:')) continue
        try {
          handleEvent(JSON.parse(line.slice(5).trim()))
        } catch {
          // ignore malformed chunks
        }
      }
    }
    if (!finished) {
      handlers.onError('Die Verbindung wurde unterbrochen.')
    }
  },
}

export interface ConversationSummary {
  id: number
  title: string
  patient_id: number | null
  session_id: number | null
  created_at: string
  updated_at: string
}

export interface ConversationDetail extends ConversationSummary {
  messages_json: string
}

export const recordingService = {
  list: () => api.get('/api/recordings/'),
  get: (id: number) => api.get(`/api/recordings/${id}`),
  upload: (file: File, sessionId?: number, mediaType?: 'audio' | 'video') => {
    const form = new FormData()
    form.append('file', file)
    const params: any = {}
    if (sessionId) params.session_id = sessionId
    if (mediaType) params.media_type = mediaType
    return api.post('/api/recordings/', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params,
      timeout: 0,
    })
  },
  // Authenticated, decrypted media bytes (audio/video). The on-disk file is
  // encrypted and the static mount only serves ciphertext, so playback must go
  // through here with the auth token.
  getMedia: (id: number) => api.get(`/api/recordings/${id}/media`, { responseType: 'blob' }),
  retranscribe: (id: number) => api.post(`/api/recordings/${id}/transcribe`),
  generateProtocol: (id: number, transcript: string) =>
    api.post(`/api/recordings/${id}/protocol`, { transcript }, { timeout: 0 }),
  update: (id: number, data: { session_id?: number; transcript?: string }) =>
    api.put(`/api/recordings/${id}`, undefined, { params: data }),
  delete: (id: number) => api.delete(`/api/recordings/${id}`),
}

export const diagnoseService = {
  list: (patientId?: number) =>
    api.get('/api/diagnosen/', { params: patientId ? { patient_id: patientId } : {} }),
  get: (id: number) => api.get(`/api/diagnosen/${id}`),
  create: (data: any) => api.post('/api/diagnosen/', data),
  update: (id: number, data: any) => api.put(`/api/diagnosen/${id}`, data),
  delete: (id: number) => api.delete(`/api/diagnosen/${id}`),
}

export const wikiService = {
  list: () => api.get('/api/wiki/'),
  get: (id: number) => api.get(`/api/wiki/${id}`),
  upload: (file: File, title: string, description?: string) => {
    const form = new FormData()
    form.append('file', file)
    form.append('title', title)
    if (description) form.append('description', description)
    return api.post('/api/wiki/', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 0,
    })
  },
  ask: (question: string, docId?: number) =>
    api.post('/api/wiki/ask', { question, doc_id: docId }, { timeout: 120000 }),
  reingest: (id: number) => api.post(`/api/wiki/${id}/reingest`),
  update: (id: number, title?: string, description?: string) =>
    api.put(`/api/wiki/${id}`, undefined, { params: { title, description } }),
  delete: (id: number) => api.delete(`/api/wiki/${id}`),
}

export const supervisorService = {
  list: () => api.get('/api/supervisors/'),
  create: (data: { name: string; cost_per_hour?: number; notes?: string; is_active?: boolean }) =>
    api.post('/api/supervisors/', data),
  update: (id: number, data: { name?: string; cost_per_hour?: number; notes?: string; is_active?: boolean }) =>
    api.put(`/api/supervisors/${id}`, data),
  delete: (id: number) => api.delete(`/api/supervisors/${id}`),
}

export interface PrepRecording {
  id: number
  filename: string
  original_filename: string | null
  media_type: 'audio' | 'video'
  duration_seconds: number | null
  transcript: string | null
  transcript_status: string
  media_url: string
  audio_url: string
}
export interface PrepSessionSource {
  id: number
  date: string | null
  type: string | null
  epm: string | null
  status: string | null
  notes: string | null
  protocol: { id: number; title: string | null; text: string | null; transcription: string | null } | null
  recordings: PrepRecording[]
  attachments: { id: number; filename: string; mime_type: string | null }[]
}
export interface PrepPatient {
  patient_id: number
  pseudonym: string
  cutoff_date: string | null
  summary: string | null
  diagnoses: { icd10_code: string | null; title: string }[]
  sessions: PrepSessionSource[]
}
export interface PrepData {
  target_session_id: number
  target_date: string | null
  is_supervision: boolean
  patients: PrepPatient[]
}
export interface Highlight {
  id: number
  target_session_id: number
  patient_id: number | null
  source_type: string
  source_recording_id: number | null
  source_protocol_id: number | null
  source_session_id: number | null
  start_seconds: number | null
  end_seconds: number | null
  text_quote: string | null
  char_start: number | null
  char_end: number | null
  label: string | null
  note: string | null
  order_index: number
  // origin, for display out of context (prep script, live view)
  patient_pseudonym?: string | null
  source_session_date?: string | null
  source_session_type?: string | null
}
export interface SupervisionTodo {
  id: number
  target_session_id: number
  patient_id: number | null
  text: string
  done: boolean
  order_index: number
}

export const supervisionService = {
  listSessions: () => api.get('/api/supervision/list'),
  getPrep: (sessionId: number) => api.get<PrepData>(`/api/supervision/prep/${sessionId}`),
  // highlights
  listHighlights: (sessionId: number) => api.get<Highlight[]>(`/api/supervision/${sessionId}/highlights`),
  createHighlight: (sessionId: number, data: Partial<Highlight> & { source_type: string }) =>
    api.post<Highlight>(`/api/supervision/${sessionId}/highlights`, data),
  updateHighlight: (highlightId: number, data: { label?: string; note?: string; order_index?: number }) =>
    api.put<Highlight>(`/api/supervision/highlights/${highlightId}`, data),
  deleteHighlight: (highlightId: number) => api.delete(`/api/supervision/highlights/${highlightId}`),
  // todos
  listTodos: (sessionId: number) => api.get<SupervisionTodo[]>(`/api/supervision/${sessionId}/todos`),
  createTodo: (sessionId: number, data: { text: string; patient_id?: number }) =>
    api.post<SupervisionTodo>(`/api/supervision/${sessionId}/todos`, data),
  updateTodo: (todoId: number, data: { text?: string; done?: boolean; order_index?: number }) =>
    api.put<SupervisionTodo>(`/api/supervision/todos/${todoId}`, data),
  deleteTodo: (todoId: number) => api.delete(`/api/supervision/todos/${todoId}`),
  // AI
  suggestHighlights: (sessionId: number) =>
    api.post<{ suggestions: { label: string; note: string }[] }>(`/api/supervision/${sessionId}/suggest-highlights`, {}, { timeout: 120000 }),
  generateSummary: (sessionId: number, notes: string) =>
    api.post<{ summary: string }>(`/api/supervision/${sessionId}/summary`, { notes }, { timeout: 120000 }),
}

// ── External-LLM usage tracking & limits ─────────────────────────────────────
export type LlmProvider = 'anthropic' | 'azure' | 'google'
export type LlmLimitType = 'none' | 'tokens' | 'money'
export type LlmLimitPeriod = 'total' | 'daily' | 'weekly' | 'monthly'

export interface LlmLimit {
  limit_type: LlmLimitType
  limit_value: number | null
  period: LlmLimitPeriod
}

export interface LlmUsageStats {
  input_tokens: number
  output_tokens: number
  tokens: number
  cost_usd: number
}

export interface LlmProviderSummary {
  label: string
  limit: LlmLimit
  usage: LlmUsageStats
  usage_period: LlmLimitPeriod
  total: LlmUsageStats
}

export interface LlmUsageSummary {
  providers: Record<LlmProvider, LlmProviderSummary>
}

export const llmUsageService = {
  getSummary: () => api.get<LlmUsageSummary>('/api/llm-usage/summary'),
  updateLimits: (limits: (LlmLimit & { provider: LlmProvider })[]) =>
    api.put<LlmUsageSummary>('/api/llm-usage/limits', { limits }),
  reset: (provider?: LlmProvider) =>
    api.post('/api/llm-usage/reset', {}, { params: provider ? { provider } : {} }),
}

export const chatConversationService = {
  list: () => api.get<ConversationSummary[]>('/api/chat/conversations'),
  create: (data: { title: string; patient_id?: number; session_id?: number; messages_json: string }) =>
    api.post<ConversationDetail>('/api/chat/conversations', data),
  get: (id: number) => api.get<ConversationDetail>(`/api/chat/conversations/${id}`),
  update: (id: number, data: { title?: string; messages_json?: string }) =>
    api.put<ConversationDetail>(`/api/chat/conversations/${id}`, data),
  delete: (id: number) => api.delete(`/api/chat/conversations/${id}`),
}

export interface AppNotification {
  id: number
  type: string
  message: string
  meta: Record<string, any>
  ts: number
}

export const notificationService = {
  // Poll for background-task events newer than `since`; returns them plus the
  // next cursor to poll with.
  poll: (since: number) =>
    api.get<{ events: AppNotification[]; cursor: number }>('/api/notifications', { params: { since } }),
}

export default api
