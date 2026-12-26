/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

interface LocalModelInfo {
  tag: string
  label: string
  role: 'protocol' | 'inline'
  bytes: number
  license: string
  reasoning: 'toggle' | 'separate-model' | 'always-on' | 'none'
  rank: number
  recommendedFor: string
  note: string
  present: boolean
  active: boolean
}

interface LocalModelListResult {
  supported: boolean
  downloading: string | null
  models: LocalModelInfo[]
}

interface LocalModelProgress {
  tag: string
  completed: number
  total: number
  status?: string
}

interface Window {
  electronApp?: {
    platform: string
    models: {
      list: () => Promise<LocalModelListResult>
      download: (tag: string) => Promise<void>
      delete: (tag: string) => Promise<void>
      setActive: (tag: string, role: 'protocol' | 'inline') => Promise<void>
      onProgress: (cb: (p: LocalModelProgress) => void) => void
    }
  }
}

