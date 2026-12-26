/**
 * Credential editor for one cloud AI provider.
 *
 * The desktop build has no server environment to configure, so the keys are
 * typed here and stored (encrypted) in the database. A key is write-only from
 * the UI's point of view: it can be replaced or removed, never read back, so
 * the field starts empty and an empty field means "keep what is stored".
 */

import { useEffect, useState } from 'react'
import { aiProviderService, type AiProviderInfo, type AiProviderUpdate } from '../services/api'

const LABELS: Record<string, { title: string; help: string }> = {
  azure: {
    title: 'Azure OpenAI',
    help: 'Endpunkt und Schlüssel stehen im Azure-Portal unter „Keys and Endpoint".',
  },
  google: {
    title: 'Google AI',
    help: 'API-Key aus Google AI Studio (aistudio.google.com/apikey).',
  },
  anthropic: {
    title: 'Claude (Anthropic)',
    help: 'API-Key aus der Anthropic Console (console.anthropic.com).',
  },
}

const FIELD_LABELS: Record<string, { label: string; placeholder: string; hint?: string }> = {
  endpoint: { label: 'Endpunkt', placeholder: 'https://meine-ressource.openai.azure.com' },
  api_version: { label: 'API-Version', placeholder: '2024-02-01' },
  deployment: { label: 'Standard-Deployment', placeholder: 'gpt-5.4-nano' },
  extra_deployments: {
    label: 'Weitere Deployments',
    placeholder: 'gpt-5-mini, gpt-chat-latest',
    hint: 'Komma-getrennt. Erscheinen im Chat als auswählbare Modelle.',
  },
  model: { label: 'Standard-Modell', placeholder: 'claude-opus-4-8' },
}

const inputStyle: React.CSSProperties = {
  padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: 8,
  width: '100%', maxWidth: 380, fontSize: 14,
}

interface Props {
  provider: 'azure' | 'google' | 'anthropic'
  info: AiProviderInfo | undefined
  onChanged: (info: AiProviderInfo) => void
}

export default function ProviderCredentials({ provider, info, onChanged }: Props) {
  const [draft, setDraft] = useState<AiProviderUpdate>({})
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState<'save' | 'test' | 'clear' | null>(null)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  // Reset the editor whenever the server's view of this provider changes.
  useEffect(() => {
    setDraft({})
    setApiKey('')
  }, [info?.provider, info?.source, info?.api_key_masked])

  if (!info) return null

  const value = (field: keyof AiProviderUpdate): string =>
    draft[field] ?? (info[field as keyof AiProviderInfo] as string | null) ?? ''

  const set = (field: keyof AiProviderUpdate, v: string) =>
    setDraft(prev => ({ ...prev, [field]: v }))

  const run = async (kind: 'save' | 'test' | 'clear') => {
    setBusy(kind)
    setResult(null)
    try {
      if (kind === 'save') {
        // An untouched key field is omitted, so saving an endpoint change does
        // not require re-typing the secret.
        const payload: AiProviderUpdate = { ...draft }
        if (apiKey) payload.api_key = apiKey
        const res = await aiProviderService.save(provider, payload)
        onChanged(res.data)
        setResult({ ok: true, text: 'Gespeichert.' })
      } else if (kind === 'clear') {
        const res = await aiProviderService.clear(provider)
        onChanged(res.data)
        setResult({ ok: true, text: 'Zugangsdaten entfernt.' })
      } else {
        const res = await aiProviderService.test(provider)
        setResult({ ok: res.data.ok, text: res.data.detail })
      }
    } catch (e: any) {
      setResult({ ok: false, text: e?.response?.data?.detail || 'Aktion fehlgeschlagen.' })
    } finally {
      setBusy(null)
    }
  }

  const status = info.source === 'db'
    ? `Schlüssel hinterlegt (${info.api_key_masked})`
    : info.source === 'env'
      ? 'Über Server-Umgebung konfiguriert'
      : 'Nicht konfiguriert'

  return (
    <div style={{
      marginLeft: 26, marginTop: 6, padding: '12px 14px', background: '#f8f9ff',
      border: '1px solid #e0e3f5', borderRadius: 8,
      display: 'flex', flexDirection: 'column', gap: 10,
    }}>
      <div>
        <strong style={{ fontSize: 14 }}>Zugangsdaten</strong>
        <div className="info-text" style={{ marginTop: 2 }}>
          {LABELS[provider].help} {status}.
        </div>
      </div>

      <div>
        <label className="info-text" style={{ display: 'block', marginBottom: 4 }}>API-Key</label>
        <input
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={e => setApiKey(e.target.value)}
          placeholder={info.source === 'db' ? 'Unverändert lassen oder neuen Key eintragen' : 'API-Key einfügen'}
          style={inputStyle}
        />
      </div>

      {info.fields.filter(f => f !== 'api_key').map(field => {
        const meta = FIELD_LABELS[field]
        if (!meta) return null
        return (
          <div key={field}>
            <label className="info-text" style={{ display: 'block', marginBottom: 4 }}>{meta.label}</label>
            <input
              type="text"
              value={value(field as keyof AiProviderUpdate)}
              onChange={e => set(field as keyof AiProviderUpdate, e.target.value)}
              placeholder={meta.placeholder}
              style={inputStyle}
            />
            {meta.hint && <div className="info-text" style={{ marginTop: 2 }}>{meta.hint}</div>}
          </div>
        )
      })}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={() => run('save')} disabled={busy !== null}>
          {busy === 'save' ? 'Speichert…' : 'Speichern'}
        </button>
        <button className="btn" onClick={() => run('test')} disabled={busy !== null || !info.configured}>
          {busy === 'test' ? 'Prüft…' : 'Verbindung testen'}
        </button>
        {info.source === 'db' && (
          <button className="btn" onClick={() => run('clear')} disabled={busy !== null}>
            Entfernen
          </button>
        )}
      </div>

      {result && (
        <div className="info-text" style={{ color: result.ok ? '#15803d' : '#b91c1c' }}>
          {result.text}
        </div>
      )}
    </div>
  )
}
