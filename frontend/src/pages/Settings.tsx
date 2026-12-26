import { useState, useEffect, useRef } from 'react'
import { getWorkspaceTabPrefs, setWorkspaceTabPrefs } from '../utils/workspacePrefs'
import { getModulePrefs, setModulePrefs, type ModulePrefs } from '../utils/modulePrefs'
import { MODULE_LABELS } from '../navigation'
import { useAuth } from '../contexts/AuthContext'
import api, {
  authService,
  getAiProvider, setAiProvider, type AiProvider,
  getEnabledAiProviders, setEnabledAiProviders,
  getAiLocalModel, setAiLocalModel, type AiLocalModel,
  getInlineAiProvider, setInlineAiProvider,
  getAiAnthropicModel, setAiAnthropicModel,
  llmUsageService, backupService, aiService, aiProviderService, type AiProviderInfo,
  type LlmUsageSummary, type LlmLimit, type LlmProvider,
  type LlmLimitType, type LlmLimitPeriod, type LocalQueueSnapshot, modelDisplayName,
} from '../services/api'
import ProviderCredentials from '../components/ProviderCredentials'
import { UserPlus, Save, RotateCcw, Trash2, AlertTriangle, LogOut, Clock, Download, Check } from 'lucide-react'
import './Page.css'

const isElectron = typeof window !== 'undefined' && !!window.electronApp

const LLM_PROVIDER_ORDER: LlmProvider[] = ['anthropic', 'azure', 'google']

const PERIOD_LABELS: Record<LlmLimitPeriod, string> = {
  total: 'Gesamt (kumuliert)',
  daily: 'pro Tag',
  weekly: 'pro Woche',
  monthly: 'pro Monat',
}

const fmtTokens = (n: number) => (n || 0).toLocaleString('de-DE')
const fmtCost = (n: number) => `$${(n || 0).toFixed(2)}`

export default function Settings() {
  const { user, logout } = useAuth()
  const [exporting, setExporting] = useState(false)
  const [downloadingEncrypted, setDownloadingEncrypted] = useState(false)
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [fullUser, setFullUser] = useState<any>(null)
  const [configSettings, setConfigSettings] = useState<any>(null)
  const [aiProvider, setAiProviderState] = useState<AiProvider>(getAiProvider())
  const [enabledProviders, setEnabledProvidersState] = useState<AiProvider[]>(getEnabledAiProviders())
  const [inlineAiProvider, setInlineAiProviderState] = useState<AiProvider>(getInlineAiProvider())
  const [localModel, setLocalModelState] = useState<AiLocalModel>(getAiLocalModel())
  const [anthropicModel, setAnthropicModelState] = useState<string>(getAiAnthropicModel())
  const [saving, setSaving] = useState(false)
  const [tabPrefs, setTabPrefs] = useState(getWorkspaceTabPrefs())

  const toggleTabPref = (key: 'prep' | 'live') => {
    const next = { ...tabPrefs, [key]: !tabPrefs[key] }
    setTabPrefs(next)
    setWorkspaceTabPrefs(next)
  }
  const [deletingSessions, setDeletingSessions] = useState(false)
  const [deletingAll, setDeletingAll] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newEmail, setNewEmail] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [addingUser, setAddingUser] = useState(false)
  const [addUserError, setAddUserError] = useState('')
  const [addUserSuccess, setAddUserSuccess] = useState('')
  const [usageSummary, setUsageSummary] = useState<LlmUsageSummary | null>(null)
  const [limitDrafts, setLimitDrafts] = useState<Record<LlmProvider, LlmLimit>>({
    anthropic: { limit_type: 'none', limit_value: null, period: 'monthly' },
    azure: { limit_type: 'none', limit_value: null, period: 'monthly' },
    google: { limit_type: 'none', limit_value: null, period: 'monthly' },
  })
  const [savingLimits, setSavingLimits] = useState(false)
  const [resettingUsage, setResettingUsage] = useState(false)

  const [activeTab, setActiveTab] = useState<'account' | 'ai' | 'queue' | 'therapy' | 'data'>('account')
  const [queueSnapshot, setQueueSnapshot] = useState<LocalQueueSnapshot | null>(null)
  // Cloud provider credentials, as the backend reports them (never the key itself).
  const [providerInfos, setProviderInfos] = useState<AiProviderInfo[]>([])

  useEffect(() => {
    aiProviderService.list()
      .then(res => setProviderInfos(res.data.providers))
      .catch(() => setProviderInfos([]))  // locked vault or offline backend: hide the editor
  }, [])

  const providerInfo = (name: string) => providerInfos.find(p => p.provider === name)

  const applyProviderInfo = (info: AiProviderInfo) =>
    setProviderInfos(prev => prev.map(p => (p.provider === info.provider ? info : p)))

  // The AI tab holds two very different things: "which provider do I use" and
  // per-task model routing / token budgets. Only the first is everyday work,
  // so the rest stays folded away until asked for.
  const [aiAdvanced, setAiAdvanced] = useState(false)
  const [modules, setModules] = useState(getModulePrefs)

  // Local MLX model catalog (Settings → KI & Automatisierung → erweitert).
  // Electron-only: the backend picks the model from an env var set at process
  // start, so download/delete/activate all go through IPC into the main process.
  const [localModels, setLocalModels] = useState<LocalModelInfo[]>([])
  const [localModelsSupported, setLocalModelsSupported] = useState(false)
  const [downloadingTag, setDownloadingTag] = useState<string | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<{ completed: number; total: number } | null>(null)
  const [modelBusyTag, setModelBusyTag] = useState<string | null>(null)
  const [modelError, setModelError] = useState('')

  const loadLocalModels = () => {
    window.electronApp?.models.list().then(res => {
      setLocalModelsSupported(res.supported)
      setLocalModels(res.models)
      setDownloadingTag(res.downloading)
    }).catch(() => {})
  }

  useEffect(() => {
    if (!isElectron) return
    loadLocalModels()
    window.electronApp?.models.onProgress((p) => {
      setDownloadingTag(p.tag)
      setDownloadProgress({ completed: p.completed, total: p.total })
    })
  }, [])

  const handleDownloadModel = async (tag: string) => {
    setModelError('')
    setDownloadingTag(tag)
    setDownloadProgress({ completed: 0, total: 0 })
    try {
      await window.electronApp?.models.download(tag)
    } catch (err: any) {
      setModelError(err?.message || 'Download fehlgeschlagen')
    } finally {
      setDownloadingTag(null)
      setDownloadProgress(null)
      loadLocalModels()
    }
  }

  const handleDeleteModel = async (tag: string) => {
    if (!window.confirm(`Modell „${tag}" wirklich von der Festplatte löschen?`)) return
    setModelError('')
    setModelBusyTag(tag)
    try {
      await window.electronApp?.models.delete(tag)
      loadLocalModels()
    } catch (err: any) {
      setModelError(err?.message || 'Löschen fehlgeschlagen')
    } finally {
      setModelBusyTag(null)
    }
  }

  const handleActivateModel = async (tag: string, role: 'protocol' | 'inline') => {
    setModelError('')
    setModelBusyTag(tag)
    try {
      await window.electronApp?.models.setActive(tag, role)
      loadLocalModels()
      alert('Aktiviert. Bitte TheraTrack neu starten, damit das neue Modell verwendet wird.')
    } catch (err: any) {
      setModelError(err?.message || 'Aktivieren fehlgeschlagen')
    } finally {
      setModelBusyTag(null)
    }
  }

  const toggleModule = (key: keyof ModulePrefs) => {
    const next = { ...modules, [key]: !modules[key] }
    setModules(next)
    setModulePrefs(next)
  }

  const [autoBackups, setAutoBackups] = useState<any[]>([])
  const [restoringBackup, setRestoringBackup] = useState<string | null>(null)

  // Restore of a portable encrypted bundle (DB + vault.json) from another device.
  const bundleInputRef = useRef<HTMLInputElement>(null)
  const [bundleFile, setBundleFile] = useState<File | null>(null)
  const [bundlePassword, setBundlePassword] = useState('')
  const [restoringBundle, setRestoringBundle] = useState(false)

  const applyUsageSummary = (summary: LlmUsageSummary) => {
    setUsageSummary(summary)
    setLimitDrafts({
      anthropic: { ...summary.providers.anthropic.limit },
      azure: { ...summary.providers.azure.limit },
      google: { ...summary.providers.google.limit },
    })
  }

  const updateDraft = (provider: LlmProvider, patch: Partial<LlmLimit>) => {
    setLimitDrafts(prev => ({ ...prev, [provider]: { ...prev[provider], ...patch } }))
  }

  const handleSaveLimits = async () => {
    setSavingLimits(true)
    try {
      const limits = LLM_PROVIDER_ORDER.map(provider => ({ provider, ...limitDrafts[provider] }))
      const res = await llmUsageService.updateLimits(limits)
      applyUsageSummary(res.data)
      alert('Token- und Kostenlimits gespeichert')
    } catch {
      alert('Fehler beim Speichern der Limits')
    } finally {
      setSavingLimits(false)
    }
  }

  const handleResetUsage = async () => {
    if (!window.confirm('Den aufgezeichneten Token-/Kostenverbrauch für alle externen Anbieter zurücksetzen? Die Limits selbst bleiben erhalten.')) return
    setResettingUsage(true)
    try {
      await llmUsageService.reset()
      const res = await llmUsageService.getSummary()
      applyUsageSummary(res.data)
    } catch {
      alert('Fehler beim Zurücksetzen des Verbrauchs')
    } finally {
      setResettingUsage(false)
    }
  }

  const handleProviderChange = (provider: AiProvider) => {
    setAiProvider(provider)
    setAiProviderState(provider)
  }

  const toggleProviderEnabled = (provider: AiProvider) => {
    const isEnabled = enabledProviders.includes(provider)
    if (isEnabled && enabledProviders.length === 1) return // at least one provider must stay enabled
    const next = isEnabled ? enabledProviders.filter(p => p !== provider) : [...enabledProviders, provider]
    setEnabledProvidersState(next)
    setEnabledAiProviders(next)
    if (isEnabled && aiProvider === provider) {
      handleProviderChange(next[0])
    }
  }

  const handleInlineProviderChange = (provider: AiProvider) => {
    setInlineAiProvider(provider)
    setInlineAiProviderState(provider)
  }

  const handleLocalModelChange = (model: AiLocalModel) => {
    setAiLocalModel(model)
    setLocalModelState(model)
  }

  useEffect(() => {
    api.get('/api/auth/me')
      .then(res => setFullUser(res.data))
      .catch(err => console.error(err))
    
    api.get('/api/auth/me/settings')
      .then(res => setConfigSettings(res.data))
      .catch(err => console.error(err))

    llmUsageService.getSummary()
      .then(res => applyUsageSummary(res.data))
      .catch(err => console.error(err))

    backupService.listAutoBackups()
      .then(res => setAutoBackups(res.data))
      .catch(err => console.error('Failed to load auto backups', err))
  }, [])

  useEffect(() => {
    if (activeTab !== 'queue') return
    const load = () => aiService.getLocalQueue().then(res => setQueueSnapshot(res.data)).catch(err => console.error(err))
    load()
    const interval = setInterval(load, 3000)
    return () => clearInterval(interval)
  }, [activeTab])

  const handleSaveConfig = async () => {
    setSaving(true)
    try {
      await api.put('/api/auth/me/settings', configSettings)
      alert('Einstellungen gespeichert')
    } catch (error) {
      alert('Fehler beim Speichern der Einstellungen')
    } finally {
      setSaving(false)
    }
  }

  const handleExport = async () => {
    setExporting(true)
    try {
      const res = await api.get('/api/backup/export-json')
      const json = JSON.stringify(res.data, null, 2)
      const blob = new Blob([json], { type: 'application/json' })
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `theratrack_userdata_${new Date().toISOString().split('T')[0]}.json`
      a.click()
      window.URL.revokeObjectURL(url)
    } catch {
      alert('Fehler beim Export')
    } finally {
      setExporting(false)
    }
  }

  const handleDownloadEncrypted = async () => {
    setDownloadingEncrypted(true)
    try {
      const res = await backupService.downloadEncryptedBundle()
      const url = window.URL.createObjectURL(res.data)
      const a = document.createElement('a')
      a.href = url
      a.download = `theratrack_encrypted_${new Date().toISOString().split('T')[0]}.zip`
      a.click()
      window.URL.revokeObjectURL(url)
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Fehler beim Herunterladen des verschlüsselten Backups')
    } finally {
      setDownloadingEncrypted(false)
    }
  }

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    if (!window.confirm('WARNUNG: Ein Import überschreibt ALLE bestehenden Daten dieses Benutzers. Möchten Sie wirklich fortfahren?')) {
      e.target.value = ''
      return
    }

    setImporting(true)
    const formData = new FormData()
    formData.append('file', file)

    try {
      await api.post('/api/backup/import-json', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      })
      alert('Daten erfolgreich importiert. Die Seite wird neu geladen.')
      window.location.reload()
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Fehler beim Importieren der Daten')
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault()
    setAddUserError('')
    setAddUserSuccess('')
    setAddingUser(true)
    try {
      await authService.addUser({ username: newUsername, email: newEmail, password: newPassword })
      setAddUserSuccess(`Benutzer "${newUsername}" wurde angelegt.`)
      setNewUsername('')
      setNewEmail('')
      setNewPassword('')
    } catch (err: any) {
      setAddUserError(err?.response?.data?.detail || 'Fehler beim Anlegen des Benutzers')
    } finally {
      setAddingUser(false)
    }
  }

  const handleDeleteAllSessions = async () => {
    if (!window.confirm('Möchten Sie wirklich ALLE Sitzungen unwiderruflich löschen?')) return
    setDeletingSessions(true)
    try {
      await api.delete('/api/sessions/delete-all')
      alert('Alle Sitzungen erfolgreich gelöscht')
      window.location.reload()
    } catch (err) {
      alert('Fehler beim Löschen der Sitzungen')
    } finally {
      setDeletingSessions(false)
    }
  }

  const handleRestoreAutoBackup = async (filename: string) => {
    if (!window.confirm(`WARNUNG: Möchten Sie das Backup "${filename}" wirklich wiederherstellen?\n\nIhre aktuelle Datenbank wird dabei KOMPLETT ÜBERSCHRIEBEN. Sie werden anschließend abgemeldet und müssen sich neu einloggen.`)) return
    if (!window.confirm('Sind Sie sich GANZ SICHER? Diese Aktion kann nicht rückgängig gemacht werden.')) return
    
    setRestoringBackup(filename)
    try {
      await backupService.restoreAutoBackup(filename)
      alert('Backup erfolgreich wiederhergestellt. Sie werden nun abgemeldet.')
      logout()
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Fehler beim Wiederherstellen des Backups')
      setRestoringBackup(null)
    }
  }

  const handleRestoreBundle = async () => {
    if (!bundleFile || !user) return
    if (!bundlePassword) {
      alert('Bitte das Passwort eingeben, mit dem das Backup entsperrt wird.')
      return
    }
    if (!window.confirm(`WARNUNG: "${bundleFile.name}" ersetzt die komplette Datenbank UND die Schlüsseldatei (vault.json) dieses Geräts.\n\nSie werden anschließend abgemeldet und müssen sich mit dem Passwort aus dem Backup neu einloggen.`)) return
    if (!window.confirm('Sind Sie sich GANZ SICHER? Diese Aktion kann nicht rückgängig gemacht werden.')) return

    setRestoringBundle(true)
    try {
      await backupService.restoreEncryptedBundle(bundleFile, user.username, bundlePassword)
      alert('Backup erfolgreich wiederhergestellt. Sie werden nun abgemeldet.')
      setBundleFile(null)
      setBundlePassword('')
      logout()
    } catch (err: any) {
      alert(err?.response?.data?.detail || 'Fehler beim Wiederherstellen des Backups')
    } finally {
      setRestoringBundle(false)
    }
  }

  const handleDeleteAll = async () => {
    if (!window.confirm('Möchten Sie wirklich ALLE Patienten und Sitzungen unwiderruflich löschen?')) return
    if (!window.confirm('Sind Sie sich GANZ SICHER? Diese Aktion kann nicht rückgängig gemacht werden.')) return
    setDeletingAll(true)
    try {
      await api.delete('/api/patients/delete-all')
      alert('Alle Daten erfolgreich gelöscht')
      window.location.reload()
    } catch (err) {
      alert('Fehler beim Löschen der Daten')
    } finally {
      setDeletingAll(false)
    }
  }

  return (
    <div className="page">
      <h1>Einstellungen</h1>

      <div className="settings-tabs">
        <button className={`settings-tab ${activeTab === 'account' ? 'active' : ''}`} onClick={() => setActiveTab('account')}>
          Konto & Sicherheit
        </button>
        <button className={`settings-tab ${activeTab === 'ai' ? 'active' : ''}`} onClick={() => setActiveTab('ai')}>
          KI & Automatisierung
        </button>
        <button className={`settings-tab ${activeTab === 'queue' ? 'active' : ''}`} onClick={() => setActiveTab('queue')}>
          KI-Warteschlange
        </button>
        <button className={`settings-tab ${activeTab === 'therapy' ? 'active' : ''}`} onClick={() => setActiveTab('therapy')}>
          Praxis & Therapie
        </button>
        <button className={`settings-tab ${activeTab === 'data' ? 'active' : ''}`} onClick={() => setActiveTab('data')}>
          Daten & Backups
        </button>
      </div>

      {activeTab === 'account' && (
        <>
          <div className="content-card">
            <h2>Konto-Informationen</h2>
        <div className="account-info">
          <div className="info-item">
            <span className="info-label">Benutzername:</span>
            <span className="info-value">{user?.username}</span>
          </div>
          <div className="info-item">
            <span className="info-label">E-Mail:</span>
            <span className="info-value">{fullUser?.email}</span>
          </div>
        </div>
      </div>

      {isElectron && (
        <div className="content-card">
          <h2>Benutzer hinzufügen</h2>
          <p className="info-text">
            Legt einen weiteren Benutzer für diese verschlüsselte Datenbank an. Erfordert kein erneutes Einloggen des neuen Benutzers zur Erstellung.
          </p>
          <form onSubmit={handleAddUser} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12, maxWidth: 320 }}>
            <input
              type="text"
              placeholder="Benutzername"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              required
              className="ws-select"
            />
            <input
              type="email"
              placeholder="E-Mail"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              required
              className="ws-select"
            />
            <input
              type="password"
              placeholder="Passwort"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              required
              minLength={8}
              className="ws-select"
            />
            {addUserError && <span className="info-text" style={{ color: '#d32f2f' }}>{addUserError}</span>}
            {addUserSuccess && <span className="info-text" style={{ color: '#2e7d32' }}>{addUserSuccess}</span>}
            <button type="submit" disabled={addingUser} className="btn primary" style={{ alignSelf: 'flex-start' }}>
              {addingUser ? 'Lege an...' : <><UserPlus size={15} /> Benutzer anlegen</>}
            </button>
          </form>
        </div>
      )}
      
      <div className="content-card">
        <h2>Module</h2>
        <p className="info-text">
          Blende aus, was du nicht brauchst. Heute, Sitzungen, Patienten und Ausbildung sind immer sichtbar —
          die übrigen Bereiche verschwinden nur aus der Navigation, deine Daten bleiben erhalten.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12, maxWidth: 480 }}>
          {(Object.keys(MODULE_LABELS) as (keyof ModulePrefs)[]).map(key => (
            <label key={key} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
              <input
                type="checkbox"
                checked={modules[key]}
                onChange={() => toggleModule(key)}
                style={{ marginTop: 3 }}
              />
              <span>
                <strong>{MODULE_LABELS[key].label}</strong>
                <br />
                <span className="info-text">{MODULE_LABELS[key].hint}</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="content-card">
        <h2>Sitzungs-Arbeitsraum</h2>
        <p className="info-text">
          Lege fest, welche Schritte der Sitzungs-Arbeitsraum zeigt. Übersicht und Protokoll sind immer dabei; Vorbereitung und Sitzung kannst du ausblenden, wenn du nur dokumentieren möchtest.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12, maxWidth: 480 }}>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <input type="checkbox" checked={tabPrefs.prep} onChange={() => toggleTabPref('prep')} style={{ marginTop: 3 }} />
            <span>
              <strong>Vorbereitung</strong>
              <br />
              <span className="info-text">Frühere Protokolle & Aufnahmen der Patient:in im Kontext.</span>
            </span>
          </label>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <input type="checkbox" checked={tabPrefs.live} onChange={() => toggleTabPref('live')} style={{ marginTop: 3 }} />
            <span>
              <strong>Sitzung</strong>
              <br />
              <span className="info-text">Durchführung mit Aufnahme & Transkription direkt in der Sitzung.</span>
            </span>
          </label>
          {!tabPrefs.prep && !tabPrefs.live && (
            <p className="info-text" style={{ margin: 0 }}>
              Der Arbeitsraum zeigt jetzt nur noch Übersicht und Protokoll.
            </p>
          )}
        </div>
      </div>

      <div className="content-card">
        <h2>Abmelden</h2>
        <button onClick={logout} className="btn primary">
          <LogOut size={15} /> Ausloggen
        </button>
      </div>
      </>
      )}

      {activeTab === 'ai' && (
        <>
          <label className="advanced-switch">
            <input type="checkbox" checked={aiAdvanced} onChange={() => setAiAdvanced(v => !v)} />
            <span>Erweiterte Einstellungen (Modellwahl pro Aufgabe, Inline-Vorschläge, Token-Limits)</span>
          </label>

          <div className="content-card">
            <h2>KI-Anbieter</h2>
        <p className="info-text">
          Wähle, welche KI-Anbieter aktiviert sind. Mehrfachauswahl möglich – im Chat kann dann zwischen den Modellen
          aller aktivierten Anbieter gewechselt werden (z. B. Azure und lokal gleichzeitig).
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={enabledProviders.includes('local')}
              onChange={() => toggleProviderEnabled('local')}
            />
            <span>
              <strong>Lokales Modell (MLX)</strong>
              <br />
              <span className="info-text">Läuft offline auf diesem Gerät. Keine Daten verlassen den Rechner.</span>
            </span>
          </label>

          {enabledProviders.includes('local') && aiAdvanced && (
            <div style={{ marginLeft: 26, padding: '10px 12px', background: '#f8f9ff', border: '1px solid #e0e3f5', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <strong style={{ fontSize: 14 }}>Lokales Modell</strong>
                <p className="info-text" style={{ marginTop: 6, marginBottom: 0 }}>
                  <strong>Qwen 3 (14B, 4-bit)</strong> – textbasiert, läuft über MLX
                  (mlx-community/Qwen3-14B-4bit). Es bedient Chat, Protokoll-Generierung
                  und KI-Edits. Lokale Bildanalyse ist nicht verfügbar – dafür bitte
                  Azure, Google oder Anthropic verwenden. Inline-Vorschläge nutzen das
                  schnelle Qwen 3.5 (2B).
                </p>
              </div>

              {localModelsSupported && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {(['protocol', 'inline'] as const).map(role => (
                    <div key={role}>
                      <strong style={{ fontSize: 13 }}>
                        {role === 'protocol' ? 'Chat & Protokoll-Generierung' : 'Inline-Vorschläge'}
                      </strong>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                        {localModels.filter(m => m.role === role).sort((a, b) => a.rank - b.rank).map(m => {
                          const isDownloading = downloadingTag === m.tag
                          const busy = modelBusyTag === m.tag
                          const reasoningLabel = {
                            toggle: 'Reasoning-Umschalter wirkt',
                            'separate-model': 'Reasoning nur über eigenes Checkpoint',
                            'always-on': 'Reasoning immer aktiv',
                            none: 'Kein Reasoning',
                          }[m.reasoning]
                          return (
                            <div key={m.tag} style={{ padding: '8px 10px', background: '#fff', border: '1px solid #e0e3f5', borderRadius: 6 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 6 }}>
                                <span>
                                  <strong style={{ fontSize: 13 }}>{m.label}</strong>
                                  {m.rank === 1 && (
                                    <span style={{ marginLeft: 6, fontSize: 11, background: '#1a5fb4', color: 'white', padding: '1px 6px', borderRadius: 4 }}>
                                      Empfohlen
                                    </span>
                                  )}
                                  {m.active && (
                                    <span style={{ marginLeft: 6, fontSize: 11, background: '#2e7d32', color: 'white', padding: '1px 6px', borderRadius: 4 }}>
                                      Aktiv
                                    </span>
                                  )}
                                </span>
                                <span className="info-text" style={{ fontSize: 12 }}>
                                  {(m.bytes / 1e9).toFixed(1)} GB · {m.license} · {reasoningLabel}
                                </span>
                              </div>
                              <p className="info-text" style={{ fontSize: 12, fontWeight: 600, margin: '4px 0 0' }}>{m.recommendedFor}</p>
                              <p className="info-text" style={{ fontSize: 12, margin: '2px 0 8px' }}>{m.note}</p>

                              {isDownloading ? (
                                <div className="info-text" style={{ fontSize: 12 }}>
                                  Lädt… {downloadProgress && downloadProgress.total > 0
                                    ? `${(downloadProgress.completed / 1e9).toFixed(1)} / ${(downloadProgress.total / 1e9).toFixed(1)} GB`
                                    : ''}
                                </div>
                              ) : (
                                <div style={{ display: 'flex', gap: 8 }}>
                                  {!m.present && (
                                    <button
                                      onClick={() => handleDownloadModel(m.tag)}
                                      disabled={downloadingTag !== null}
                                      className="btn"
                                      style={{ fontSize: 12, padding: '4px 8px' }}
                                    >
                                      <Download size={12} /> Herunterladen
                                    </button>
                                  )}
                                  {m.present && !m.active && (
                                    <button
                                      onClick={() => handleActivateModel(m.tag, m.role)}
                                      disabled={busy}
                                      className="btn primary"
                                      style={{ fontSize: 12, padding: '4px 8px' }}
                                    >
                                      <Check size={12} /> Aktivieren
                                    </button>
                                  )}
                                  {m.present && !m.active && (
                                    <button
                                      onClick={() => handleDeleteModel(m.tag)}
                                      disabled={busy}
                                      className="btn danger"
                                      style={{ fontSize: 12, padding: '4px 8px' }}
                                    >
                                      <Trash2 size={12} /> Löschen
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  {modelError && <span className="info-text" style={{ color: '#d32f2f' }}>{modelError}</span>}
                  <span className="info-text" style={{ fontSize: 12 }}>
                    Aktivieren übernimmt das Modell erst nach einem Neustart von TheraTrack.
                  </span>
                </div>
              )}
            </div>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={enabledProviders.includes('azure')}
              onChange={() => toggleProviderEnabled('azure')}
            />
            <span>
              <strong>Azure OpenAI</strong>
              <br />
              <span className="info-text">Cloud-Modell. Zugangsdaten unten eintragen.</span>
            </span>
          </label>
          {enabledProviders.includes('azure') && (
            <ProviderCredentials provider="azure" info={providerInfo('azure')} onChanged={applyProviderInfo} />
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={enabledProviders.includes('google')}
              onChange={() => toggleProviderEnabled('google')}
            />
            <span>
              <strong>Google AI</strong>
              <br />
              <span className="info-text">Cloud-Modell (Gemini). Zugangsdaten unten eintragen.</span>
            </span>
          </label>
          {enabledProviders.includes('google') && (
            <ProviderCredentials provider="google" info={providerInfo('google')} onChanged={applyProviderInfo} />
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              checked={enabledProviders.includes('anthropic')}
              onChange={() => toggleProviderEnabled('anthropic')}
            />
            <span>
              <strong>Claude (Anthropic)</strong>
              <br />
              <span className="info-text">Cloud-Modell (Claude). Zugangsdaten unten eintragen.</span>
            </span>
          </label>
          {enabledProviders.includes('anthropic') && (
            <ProviderCredentials provider="anthropic" info={providerInfo('anthropic')} onChanged={applyProviderInfo} />
          )}
          {enabledProviders.includes('anthropic') && aiAdvanced && (
            <div style={{ marginLeft: 28, marginTop: 4 }}>
              <label className="info-text" style={{ display: 'block', marginBottom: 4 }}>Claude-Modell</label>
              <input
                type="text"
                value={anthropicModel}
                onChange={(e) => { setAnthropicModelState(e.target.value); setAiAnthropicModel(e.target.value) }}
                placeholder="claude-opus-4-8"
                style={{ padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: 8, width: 260, fontSize: 14 }}
              />
              <div className="info-text" style={{ marginTop: 4 }}>
                z. B. <code>claude-opus-4-8</code> (Standard), <code>claude-sonnet-5</code>, <code>claude-haiku-4-5</code>.
              </div>
            </div>
          )}
        </div>
      </div>

      {aiAdvanced && (
      <div className="content-card">
        <h2>KI für Inline-Vorschläge</h2>
        <p className="info-text">
          Wähle, welches Modell speziell für die Autovervollständigung (Inline-Vorschläge) im Protokoll-Editor verwendet wird. Oft ist hier ein schnelles Modell wie Gemini Flash oder das lokale MLX-Modell am besten.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="radio"
              name="inlineAiProvider"
              value="local"
              checked={inlineAiProvider === 'local'}
              onChange={() => handleInlineProviderChange('local')}
            />
            <span><strong>Lokales Modell (MLX)</strong></span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="radio"
              name="inlineAiProvider"
              value="azure"
              checked={inlineAiProvider === 'azure'}
              onChange={() => handleInlineProviderChange('azure')}
            />
            <span><strong>Azure OpenAI</strong></span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="radio"
              name="inlineAiProvider"
              value="google"
              checked={inlineAiProvider === 'google'}
              onChange={() => handleInlineProviderChange('google')}
            />
            <span><strong>Google AI (Gemini)</strong></span>
          </label>
        </div>
      </div>

      )}

      {aiAdvanced && (
      <div className="content-card">
        <h2>KI-Tokenverbrauch & Limits (externe Modelle)</h2>
        <p className="info-text">
          Verfolgt den Token- und geschätzten Kostenverbrauch, wenn externe Cloud-Modelle genutzt werden.
          Lokale Modelle (MLX) verursachen keine Kosten und werden nicht gezählt. Pro Anbieter kann ein
          Limit nach Token oder nach Geld (abhängig vom verwendeten Modell) gesetzt werden – ist es erreicht,
          werden weitere Anfragen an diesen Anbieter blockiert.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 12 }}>
          {LLM_PROVIDER_ORDER.map(provider => {
            const info = usageSummary?.providers?.[provider]
            const draft = limitDrafts[provider]
            const label = info?.label || provider
            return (
              <div key={provider} style={{ border: '1px solid #e0e3f5', borderRadius: 8, padding: '12px 14px', background: '#f8f9ff' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
                  <strong style={{ fontSize: 15 }}>{label}</strong>
                  {info && (
                    <span className="info-text">
                      Verbrauch ({PERIOD_LABELS[info.usage_period]}):{' '}
                      <strong>{fmtTokens(info.usage.tokens)} Token</strong> ·{' '}
                      <strong>{fmtCost(info.usage.cost_usd)}</strong>
                      {' '}· gesamt: {fmtTokens(info.total.tokens)} Token / {fmtCost(info.total.cost_usd)}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 }}>
                  <label className="info-text" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                    Limit-Art
                    <select
                      className="ws-select"
                      value={draft.limit_type}
                      onChange={(e) => updateDraft(provider, { limit_type: e.target.value as LlmLimitType })}
                    >
                      <option value="none">Kein Limit</option>
                      <option value="tokens">Token-Limit</option>
                      <option value="money">Kostenlimit (USD)</option>
                    </select>
                  </label>

                  {draft.limit_type !== 'none' && (
                    <>
                      <label className="info-text" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        {draft.limit_type === 'tokens' ? 'Max. Token' : 'Max. Kosten ($)'}
                        <input
                          type="number"
                          min={0}
                          step={draft.limit_type === 'tokens' ? 1000 : 1}
                          value={draft.limit_value ?? ''}
                          onChange={(e) => updateDraft(provider, { limit_value: e.target.value === '' ? null : Number(e.target.value) })}
                          className="ws-select"
                          style={{ width: 160 }}
                          placeholder={draft.limit_type === 'tokens' ? 'z. B. 1000000' : 'z. B. 20'}
                        />
                      </label>
                      <label className="info-text" style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        Zeitraum
                        <select
                          className="ws-select"
                          value={draft.period}
                          onChange={(e) => updateDraft(provider, { period: e.target.value as LlmLimitPeriod })}
                        >
                          <option value="monthly">Pro Monat (30 Tage)</option>
                          <option value="weekly">Pro Woche</option>
                          <option value="daily">Pro Tag</option>
                          <option value="total">Gesamt (kumuliert)</option>
                        </select>
                      </label>
                    </>
                  )}
                </div>
              </div>
            )
          })}

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <button onClick={handleSaveLimits} disabled={savingLimits} className="btn primary" style={{ alignSelf: 'flex-start' }}>
              {savingLimits ? 'Speichere...' : <><Save size={15} /> Limits speichern</>}
            </button>
            <button onClick={handleResetUsage} disabled={resettingUsage} className="btn" style={{ alignSelf: 'flex-start' }}>
              {resettingUsage ? 'Setze zurück...' : <><RotateCcw size={15} /> Verbrauch zurücksetzen</>}
            </button>
          </div>
          <p className="info-text" style={{ marginBottom: 0 }}>
            Hinweis: Die Kosten sind Schätzungen auf Basis der öffentlichen Modellpreise (in USD pro 1&nbsp;Mio. Token)
            und dienen nur zur Orientierung, nicht zur Abrechnung.
          </p>
        </div>
      </div>
      )}
      </>
      )}

      {activeTab === 'queue' && (
        <div className="content-card">
          <h2>KI-Warteschlange (lokales Modell)</h2>
          <p className="info-text">
            Das lokale Modell verarbeitet immer nur eine Anfrage gleichzeitig, um die GPU nicht zu
            überlasten. Interaktive Aufgaben (Chat, Inline-Vorschläge, Protokoll-Bearbeitung) haben Vorrang vor
            Hintergrundaufgaben (Protokoll-Generierung, Zusammenfassungen) und unterbrechen eine laufende
            Hintergrundaufgabe nötigenfalls — diese wird danach automatisch neu gestartet.
          </p>
          <p className="info-text">
            Chat, Protokolle und KI-Edits teilen sich dasselbe Modell (Qwen 3, 14B), das
            damit nur einmal im Speicher liegt. Für Inline-Vorschläge kommt zusätzlich das
            kleine Qwen 3.5 (2B) dazu. Lokale Bildanalyse ist nicht verfügbar.
          </p>
          {queueSnapshot?.models && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, margin: '12px 0' }}>
              {queueSnapshot.models.loading.map(tag => (
                <div key={`loading-${tag}`} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', background: '#fff8e6', border: '1px solid #f5dfa8', borderRadius: 8 }}>
                  <Clock size={13} />
                  <strong>{modelDisplayName(tag)}</strong>
                  <span className="info-text">wird geladen…</span>
                </div>
              ))}
              {queueSnapshot.models.loaded.length === 0 && queueSnapshot.models.loading.length === 0 ? (
                <p className="info-text">Kein Modell im Speicher.</p>
              ) : (
                queueSnapshot.models.loaded.map(m => {
                  const isResident = m.model === queueSnapshot.models.resident
                  return (
                    <div key={`loaded-${m.model}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: '#f4f6fb', border: '1px solid #dfe4f0', borderRadius: 8 }}>
                      <span>
                        <strong>{modelDisplayName(m.model)}</strong>
                        <span className="info-text" style={{ marginLeft: 8 }}>
                          {isResident ? 'im Speicher · Chat-Modell' : 'im Speicher · wird wieder freigegeben'}
                        </span>
                      </span>
                      {m.size_vram ? (
                        <span className="info-text">{(m.size_vram / 1024 ** 3).toFixed(1)} GB</span>
                      ) : null}
                    </div>
                  )
                })
              )}
            </div>
          )}
          {!queueSnapshot ? (
            <p className="info-text">Lade...</p>
          ) : queueSnapshot.active.length === 0 && queueSnapshot.waiting.length === 0 ? (
            <p className="info-text" style={{ marginTop: 12 }}>Keine KI-Aufgaben aktiv.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
              {queueSnapshot.active.map((job, i) => (
                <div key={`active-${i}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: '#eefaf0', border: '1px solid #b7e4c7', borderRadius: 8 }}>
                  <span>
                    <strong>{job.label}</strong>
                    <span className="info-text" style={{ marginLeft: 8 }}>läuft{job.priority === 'high' ? ' · interaktiv' : ''}</span>
                  </span>
                  <span className="info-text" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Clock size={13} /> {(job.running_seconds ?? 0).toFixed(0)}s
                  </span>
                </div>
              ))}
              {queueSnapshot.waiting.map((job, i) => (
                <div key={`waiting-${i}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: '#f8f9ff', border: '1px solid #e0e3f5', borderRadius: 8 }}>
                  <span>
                    <strong>{job.label}</strong>
                    <span className="info-text" style={{ marginLeft: 8 }}>wartet{job.priority === 'high' ? ' · interaktiv' : ''}</span>
                  </span>
                  <span className="info-text" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Clock size={13} /> {(job.waiting_seconds ?? 0).toFixed(0)}s
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === 'therapy' && (
        <div className="content-card">
          <h2>Globale Therapie-Einstellungen</h2>
        <p className="info-text">
          Diese Einstellungen gelten global für alle Patienten.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontWeight: 'bold' }}>Therapieverfahren</label>
            <select 
              value={configSettings?.therapy_modality || 'VT'} 
              onChange={(e) => setConfigSettings({...configSettings, therapy_modality: e.target.value})}
              className="ws-select" style={{ width: '250px' }}
            >
              <option value="VT">Verhaltenstherapie (VT)</option>
              <option value="TP">Tiefenpsychologisch (TP)</option>
              <option value="AP">Analytische Psychotherapie (AP)</option>
            </select>
            <span className="info-text">Bestimmt die Standard-Sitzungsanzahl bei neuen Anträgen (z.B. LZT).</span>
          </div>
          
          <button style={{ alignSelf: 'flex-start' }} onClick={handleSaveConfig} disabled={saving} className="btn primary">
            {saving ? 'Speichere...' : <><Save size={15} /> Einstellungen speichern</>}
          </button>
        </div>
      </div>
      )}

      {activeTab === 'data' && (
        <>
          <div className="content-card">
            <h2>Automatisierte Backups</h2>
        <p className="info-text">
          Hier werden die letzten 3 automatisierten Backups aufgelistet. Sie können jederzeit ein Backup wiederherstellen, falls Sie versehentlich Daten gelöscht haben. Die Backups werden lokal gespeichert.
        </p>
        
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
          {autoBackups.length === 0 ? (
            <p className="info-text">Keine Backups vorhanden.</p>
          ) : (
            autoBackups.map(b => {
              const dateObj = new Date(b.timestamp)
              const dateStr = dateObj.toLocaleDateString('de-DE', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
              const isReverted = b.filename.includes('reverted')
              
              return (
                <div key={b.filename} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', background: isReverted ? '#fff4e5' : '#f8f9ff', border: '1px solid', borderColor: isReverted ? '#ffb74d' : '#e0e3f5', borderRadius: 8 }}>
                  <div>
                    <strong style={{ fontSize: 15 }}>
                      {dateStr} Uhr 
                      {isReverted && <span style={{ marginLeft: 8, fontSize: 12, background: '#ff9800', color: 'white', padding: '2px 6px', borderRadius: 4 }}>Wiederherstellungspunkt</span>}
                    </strong>
                    <div className="info-text" style={{ fontSize: 13, marginTop: 2 }}>{b.filename} ({(b.size_bytes / 1024 / 1024).toFixed(2)} MB)</div>
                  </div>
                  <button 
                    onClick={() => handleRestoreAutoBackup(b.filename)} 
                    disabled={restoringBackup !== null} 
                    className="btn danger"
                  >
                    {restoringBackup === b.filename ? 'Stelle wieder her...' : <><RotateCcw size={15} /> Wiederherstellen</>}
                  </button>
                </div>
              )
            })
          )}
        </div>
      </div>

      <div className="content-card">
        <h2>Datenverwaltung</h2>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <button onClick={handleExport} disabled={exporting} className="btn primary">
                {exporting ? 'Exportiere...' : <><Save size={15} /> Export JSON (Klartext)</>}
              </button>
              
              <button onClick={() => fileInputRef.current?.click()} disabled={importing} className="btn primary">
                {importing ? 'Importiere...' : <><Save size={15} /> Import JSON (Klartext)</>}
              </button>
              <input
                type="file"
                ref={fileInputRef}
                style={{ display: 'none' }}
                accept=".json"
                onChange={handleFileChange}
              />

              {isElectron && (
                <button onClick={handleDownloadEncrypted} disabled={downloadingEncrypted} className="btn primary">
                  {downloadingEncrypted ? 'Lade herunter...' : <><Save size={15} /> Encrypted DB Backup</>}
                </button>
              )}
            </div>
            <p className="info-text" style={{ marginTop: 8 }}>
              Hier können Sie Ihre gesamten Benutzerdaten als JSON-Datei exportieren oder importieren. 
              {isElectron && " Das 'Encrypted DB Backup' lädt die verschlüsselte Datenbank zusammen mit der Schlüsseldatei (vault.json) als ZIP herunter — nur dieses Bundle lässt sich auf einem anderen Gerät wiederherstellen. Es bleibt vollständig verschlüsselt; entsperrt wird es dort mit Ihrem Benutzernamen und Passwort."}
            </p>

            {isElectron && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 8 }}>
                <span className="title" style={{ fontSize: '14px' }}>Encrypted DB Backup wiederherstellen (z.&nbsp;B. von einem anderen Gerät)</span>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button onClick={() => bundleInputRef.current?.click()} disabled={restoringBundle} className="btn secondary">
                    {bundleFile ? bundleFile.name : 'Backup-ZIP auswählen…'}
                  </button>
                  <input
                    type="file"
                    ref={bundleInputRef}
                    style={{ display: 'none' }}
                    accept=".zip,application/zip"
                    onChange={e => { setBundleFile(e.target.files?.[0] ?? null); e.target.value = '' }}
                  />
                  <input
                    type="password"
                    value={bundlePassword}
                    onChange={e => setBundlePassword(e.target.value)}
                    placeholder="Passwort des Backups"
                    autoComplete="off"
                    style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid #cbd5e1', minWidth: 200 }}
                  />
                  <button onClick={handleRestoreBundle} disabled={!bundleFile || restoringBundle} className="btn danger">
                    {restoringBundle ? 'Stelle wieder her…' : <><RotateCcw size={15} /> Wiederherstellen</>}
                  </button>
                </div>
                <p className="info-text" style={{ margin: 0 }}>
                  Das Bundle wird vor dem Einspielen geprüft (Passwort entsperrt den Schlüssel, Schlüssel öffnet die Datenbank). Die aktuelle Datenbank und Schlüsseldatei werden vorher als Kopie im Backup-Ordner gesichert.
                </p>
              </div>
            )}
          
          <div className="ws-note danger">
            <span className="title" style={{ fontSize: '14px', marginBottom: 10 }}>Gefahrenzone</span>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <button
                onClick={handleDeleteAllSessions}
                disabled={deletingSessions || deletingAll}
                className="btn danger"
              >
                {deletingSessions ? 'Lösche...' : <><Trash2 size={15} /> Alle Sitzungen löschen</>}
              </button>
              
              <button
                onClick={handleDeleteAll}
                disabled={deletingSessions || deletingAll}
                className="btn danger"
              >
                {deletingAll ? 'Lösche...' : <><AlertTriangle size={15} /> Alles löschen (Patienten & Sitzungen)</>}
              </button>
            </div>
            <p className="info-text" style={{ marginTop: 8, color: '#d32f2f' }}>
              Achtung: Diese Aktionen können nicht rückgängig gemacht werden.
            </p>
          </div>
        </div>
      </div>
      </>
      )}
    </div>
  )
}
