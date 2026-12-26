import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { educationService } from '../services/api'
import { getWorkspaceTabPrefs, setWorkspaceTabPrefs } from '../utils/workspacePrefs'
import {
  Clock, Coins, Briefcase, ClipboardList, Banknote, TrendingUp, Loader2, Save,
  RefreshCw, BarChart3, Landmark, Bell, Building2, Plus, Pencil, Trash2, X,
  CheckCircle2, AlertCircle, LayoutList,
} from 'lucide-react'
import './Page.css'

type SettingsTab = 'hours' | 'costs' | 'jobs' | 'reports' | 'workspace'

// Defined outside the page component: an inline definition would create a new
// component type on every render, remounting the input and dropping focus
// after each keystroke.
const SettingsField = ({ label, value, onChange, step = '0.1', suffix, hint }: {
  label: string; value: any; onChange: (v: number) => void; step?: string; suffix?: string; hint?: string
}) => (
  <div style={{
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '14px 0', borderBottom: '1px solid #f1f5f9'
  }}>
    <div style={{ flex: 1 }}>
      <span style={{ fontSize: '14px', color: 'var(--text-3)', fontWeight: '500' }}>{label}</span>
      {hint && <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '2px' }}>{hint}</div>}
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
      <input
        type="number"
        step={step}
        value={value ?? 0}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        style={{
          width: '100px', padding: '8px 12px', borderRadius: '8px',
          border: '1px solid #e2e8f0', fontSize: '14px', textAlign: 'right',
          background: 'var(--surface-2)', transition: 'border-color 0.2s',
          outline: 'none'
        }}
        onFocus={(e) => { e.target.style.borderColor = 'var(--accent)'; e.target.style.background = '#fff'; }}
        onBlur={(e) => { e.target.style.borderColor = 'var(--border)'; e.target.style.background = 'var(--surface-2)'; }}
      />
      {suffix && <span style={{ fontSize: '13px', color: 'var(--muted-2)', minWidth: '20px' }}>{suffix}</span>}
    </div>
  </div>
)

export default function EducationSettings() {
  const [settings, setSettings] = useState<any>(null)
  const [jobs, setJobs] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [showJobForm, setShowJobForm] = useState(false)
  const [editingJob, setEditingJob] = useState<any>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab') as SettingsTab | null
  const [activeTab, setActiveTab] = useState<SettingsTab>(tabParam ?? 'hours')
  const [saveToast, setSaveToast] = useState<'success' | 'error' | null>(null)
  const [dirty, setDirty] = useState(false)
  const [tabPrefs, setTabPrefs] = useState(getWorkspaceTabPrefs())

  const toggleTabPref = (key: 'prep' | 'live') => {
    const next = { ...tabPrefs, [key]: !tabPrefs[key] }
    setTabPrefs(next)
    setWorkspaceTabPrefs(next)
  }
  const [jobForm, setJobForm] = useState({
    job_name: '',
    description: '',
    hours_per_week: 0,
    hourly_rate: 0,
    monthly_income: 0,
    contributes_to_session_type_id: null as number | null
  })

  useEffect(() => {
    loadData()
  }, [])

  // Follow URL ?tab= changes (e.g. nav link clicked while page is open)
  useEffect(() => {
    if (tabParam) setActiveTab(tabParam)
  }, [tabParam])

  // Auto-dismiss toast
  useEffect(() => {
    if (saveToast) {
      const t = setTimeout(() => setSaveToast(null), 3000)
      return () => clearTimeout(t)
    }
  }, [saveToast])

  const loadData = async () => {
    try {
      const [settingsRes, jobsRes] = await Promise.all([
        educationService.getSettings(),
        educationService.getJobs()
      ])
      setSettings(settingsRes.data)
      setJobs(jobsRes.data)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const updateSetting = (key: string, value: any) => {
    setSettings({ ...settings, [key]: value })
    setDirty(true)
  }

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      const {
        supervision_interval_hours,
        pt1_hours_required,
        pt2_hours_required,
        supervision_hours_required,
        selbsterfahrung_hours_required,
        theory_hours_required,
        pt1_cost_per_hour,
        pt2_cost_per_hour,
        supervision_cost_per_hour,
        base_education_fee,
        ...settingsWithoutLegacy
      } = settings

      const intervalValue = settings.interval_supervision_per_private_therapy

      const settingsToSend = {
        ...settingsWithoutLegacy,
        interval_supervision_per_private_therapy: intervalValue !== undefined && intervalValue !== null ? intervalValue : null
      }

      await educationService.updateSettings(settingsToSend)
      await loadData()
      setDirty(false)
      setSaveToast('success')
    } catch (error: any) {
      console.error('Error saving settings:', error)
      setSaveToast('error')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveJob = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      if (editingJob) {
        alert('Job aktualisiert (Update API noch nicht implementiert)')
      } else {
        await educationService.createJob(jobForm)
        setShowJobForm(false)
        setJobForm({
          job_name: '',
          description: '',
          hours_per_week: 0,
          hourly_rate: 0,
          monthly_income: 0,
          contributes_to_session_type_id: null
        })
      }
      loadData()
      setSaveToast('success')
    } catch (error) {
      setSaveToast('error')
    }
  }

  const handleDeleteJob = async (id: number) => {
    if (!confirm('Job wirklich löschen?')) return
    try {
      await educationService.deleteJob(id)
      loadData()
    } catch (error) {
      alert('Fehler beim Löschen')
    }
  }

  if (loading) return <div className="loading">Lade Einstellungen...</div>
  if (!settings) return <div className="error">Keine Einstellungen verfügbar</div>

  const tabs: { key: SettingsTab; label: string; icon: React.ReactNode; description: string }[] = [
    { key: 'hours', label: 'Stunden & Kosten', icon: <Clock size={16} />, description: 'Erforderliche Stunden und Stundensätze' },
    { key: 'costs', label: 'Supervision & Fixkosten', icon: <Coins size={16} />, description: 'Supervisionsintervall und feste Ausbildungskosten' },
    { key: 'jobs', label: 'Ausbildungsjobs', icon: <Briefcase size={16} />, description: 'Nebenjobs während der Ausbildung' },
    { key: 'reports', label: 'Berichte & Erinnerungen', icon: <Bell size={16} />, description: 'Wann das Dashboard an fällige Anträge & Berichte erinnert' },
    { key: 'workspace', label: 'Sitzungs-Arbeitsraum', icon: <LayoutList size={16} />, description: 'Welche Schritte der Sitzungs-Arbeitsraum zeigt' },
  ]

  return (
    <div className="page">
      <div className="page-header">
        <h1>Ausbildungseinstellungen</h1>
      </div>

      {/* Tab Navigation */}
      <div className="ws-segment full" style={{ marginBottom: '20px' }}>
        {tabs.map(tab => (
          <button
            key={tab.key}
            className={activeTab === tab.key ? 'active' : ''}
            onClick={() => { setActiveTab(tab.key); setSearchParams({ tab: tab.key }) }}
          >
            {tab.icon}
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tab Description */}
      <p style={{ color: 'var(--muted)', fontSize: '14px', margin: '0 0 20px 4px' }}>
        {tabs.find(t => t.key === activeTab)?.description}
      </p>

      {/* ─── TAB 1: Stunden & Kosten ─── */}
      {activeTab === 'hours' && (
        <form onSubmit={handleSaveSettings}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>

            {/* Left Column: Required Hours */}
            <div className="content-card" style={{ padding: '28px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
                <div className="ws-icon-tile"><ClipboardList size={18} /></div>
                <div>
                  <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Erforderliche Stunden</h2>
                  <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Pflichtstunden deiner Ausbildung</span>
                </div>
              </div>
              <SettingsField label="Einzel-/Gruppentherapie" value={settings.needed_hours_private_therapy} onChange={v => updateSetting('needed_hours_private_therapy', v)} suffix="h" />
              <SettingsField label="Seminare" value={settings.needed_hours_seminars ?? settings.theory_hours_required} onChange={v => updateSetting('needed_hours_seminars', v)} suffix="h" />
              <SettingsField label="Einzel-Supervision" value={settings.needed_hours_single_supervision} onChange={v => updateSetting('needed_hours_single_supervision', v)} suffix="h" />
              <SettingsField label="Gruppen-Supervision" value={settings.needed_hours_group_supervision} onChange={v => updateSetting('needed_hours_group_supervision', v)} suffix="h" />
              <SettingsField label="Selbsterfahrung" value={settings.needed_hours_self_experience ?? settings.selbsterfahrung_hours_required} onChange={v => updateSetting('needed_hours_self_experience', v)} suffix="h" />
              <SettingsField label="PT1" value={settings.needed_hours_pt1 ?? settings.pt1_hours_required} onChange={v => updateSetting('needed_hours_pt1', v)} suffix="h" />
              <SettingsField label="PT2" value={settings.needed_hours_pt2 ?? settings.pt2_hours_required} onChange={v => updateSetting('needed_hours_pt2', v)} suffix="h" />
            </div>

            {/* Right Column: Costs & Revenue */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
              <div className="content-card" style={{ padding: '28px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
                  <div className="ws-icon-tile"><Banknote size={18} /></div>
                  <div>
                    <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Kosten pro Stunde</h2>
                    <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Was du pro Stunde zahlst</span>
                  </div>
                </div>
                <SettingsField label="Einzel-Supervision" step="0.01" value={settings.costs_single_supervision_per_hour ?? settings.supervision_cost_per_hour} onChange={v => updateSetting('costs_single_supervision_per_hour', v)} suffix="€/h" />
                <SettingsField label="Gruppen-Supervision" step="0.01" value={settings.costs_group_supervision_per_hour} onChange={v => updateSetting('costs_group_supervision_per_hour', v)} suffix="€/h" />
                <SettingsField label="Selbsterfahrung" step="0.01" value={settings.costs_self_experience_per_hour} onChange={v => updateSetting('costs_self_experience_per_hour', v)} suffix="€/h" />
                <SettingsField label="Seminare" step="0.01" value={settings.costs_seminars_per_hour} onChange={v => updateSetting('costs_seminars_per_hour', v)} suffix="€/h" />
              </div>

              <div className="content-card" style={{ padding: '28px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
                  <div className="ws-icon-tile"><TrendingUp size={18} /></div>
                  <div>
                    <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Einnahmen</h2>
                    <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Was du pro Stunde verdienst</span>
                  </div>
                </div>
                <SettingsField label="Therapie-Einnahmen" step="0.01" value={settings.revenue_per_hour_private_therapy} onChange={v => updateSetting('revenue_per_hour_private_therapy', v)} suffix="€/h" />
              </div>
            </div>
          </div>

          {/* Save Button */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '24px' }}>
            <button className="btn primary"
              type="submit"
              disabled={saving}
            >
              {saving ? (
                <><Loader2 size={15} className="spin" /> Speichere...</>
              ) : (
                <><Save size={15} /> Änderungen speichern</>
              )}
            </button>
          </div>
        </form>
      )}

      {/* ─── TAB 2: Supervision & Fixkosten ─── */}
      {activeTab === 'costs' && (
        <form onSubmit={handleSaveSettings}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>
            <div className="content-card" style={{ padding: '28px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
                <div className="ws-icon-tile"><RefreshCw size={18} /></div>
                <div>
                  <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Supervisionsintervall</h2>
                  <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Wie oft du Supervision brauchst</span>
                </div>
              </div>
              <div style={{ padding: '14px 0' }}>
                <span style={{ fontSize: '14px', color: 'var(--text-3)', fontWeight: '500' }}>Therapiestunden pro Supervisionsstunde</span>
                <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '2px', marginBottom: '12px' }}>
                  z.B. 4 = nach 4 Stunden Therapie ist 1 Stunde Supervision nötig
                </div>
                <input
                  type="number"
                  step="0.1"
                  min="0.1"
                  value={settings.interval_supervision_per_private_therapy ?? settings.supervision_interval_hours ?? ''}
                  onChange={(e) => {
                    const inputValue = e.target.value
                    if (inputValue === '' || inputValue === null || inputValue === undefined) {
                      setSettings({
                        ...settings,
                        interval_supervision_per_private_therapy: null,
                        supervision_interval_hours: undefined
                      })
                    } else {
                      const numValue = parseFloat(inputValue)
                      if (!isNaN(numValue) && numValue > 0) {
                        setSettings({
                          ...settings,
                          interval_supervision_per_private_therapy: numValue,
                          supervision_interval_hours: undefined
                        })
                      }
                    }
                    setDirty(true)
                  }}
                  style={{
                    width: '100%', padding: '12px 16px', borderRadius: '8px',
                    border: '1px solid #e2e8f0', fontSize: '16px',
                    background: 'var(--surface-2)', outline: 'none',
                    transition: 'border-color 0.2s'
                  }}
                  onFocus={(e) => { e.target.style.borderColor = 'var(--accent)'; e.target.style.background = '#fff'; }}
                  onBlur={(e) => { e.target.style.borderColor = 'var(--border)'; e.target.style.background = 'var(--surface-2)'; }}
                />
              </div>

              {/* Visual explanation */}
              {settings.interval_supervision_per_private_therapy > 0 && (
                <div className="ws-note" style={{ marginTop: '16px' }}>
                  <span className="title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><BarChart3 size={14} /> Das bedeutet:</span>
                  <div>
                    Alle <strong>{settings.interval_supervision_per_private_therapy}</strong> Stunden Therapie brauchst du 1 Stunde Supervision.
                  </div>
                </div>
              )}
            </div>

            <div className="content-card" style={{ padding: '28px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
                <div className="ws-icon-tile"><Landmark size={18} /></div>
                <div>
                  <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Fixkosten</h2>
                  <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Einmalige Ausbildungsgebühren</span>
                </div>
              </div>
              <SettingsField label="Gesamte Fixkosten" step="0.01" value={settings.base_costs_education ?? settings.base_education_fee} onChange={v => updateSetting('base_costs_education', v)} suffix="€" />
              <SettingsField label="Bereits gezahlt" step="0.01" value={settings.paid_base_costs_education} onChange={v => updateSetting('paid_base_costs_education', v)} suffix="€" />

              {/* Progress indicator */}
              {(settings.base_costs_education ?? settings.base_education_fee) > 0 && (
                <div style={{ marginTop: '20px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                    <span style={{ fontSize: '13px', color: 'var(--muted)' }}>Bezahlt</span>
                    <span style={{ fontSize: '13px', fontWeight: '600', color: 'var(--text-3)' }}>
                      {Math.round(((settings.paid_base_costs_education ?? 0) / (settings.base_costs_education ?? settings.base_education_fee ?? 1)) * 100)}%
                    </span>
                  </div>
                  <div style={{ height: '8px', borderRadius: '4px', background: 'var(--surface-3)', overflow: 'hidden' }}>
                    <div style={{
                      height: '100%', borderRadius: '4px',
                      background: 'linear-gradient(90deg, #10b981, #34d399)',
                      width: `${Math.min(100, ((settings.paid_base_costs_education ?? 0) / (settings.base_costs_education ?? settings.base_education_fee ?? 1)) * 100)}%`,
                      transition: 'width 0.5s ease'
                    }} />
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '6px' }}>
                    <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>€{(settings.paid_base_costs_education ?? 0).toFixed(0)}</span>
                    <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>€{(settings.base_costs_education ?? settings.base_education_fee ?? 0).toFixed(0)}</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Save Button */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '24px' }}>
            <button className="btn primary"
              type="submit"
              disabled={saving}
            >
              {saving ? (
                <><Loader2 size={15} className="spin" /> Speichere...</>
              ) : (
                <><Save size={15} /> Änderungen speichern</>
              )}
            </button>
          </div>
        </form>
      )}

      {/* ─── TAB: Berichte & Erinnerungen ─── */}
      {activeTab === 'reports' && (
        <form onSubmit={handleSaveSettings}>
          <div className="content-card" style={{ padding: '28px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
              <div className="ws-icon-tile"><Bell size={18} /></div>
              <div>
                <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Berichte & Erinnerungen</h2>
                <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Wann das Dashboard an fällige Anträge & Berichte erinnert</span>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 32px' }}>
              <SettingsField label="KZT-Gesamtkontingent" value={settings.kzt_total_hours ?? 24} onChange={v => updateSetting('kzt_total_hours', v)} suffix="h" step="1" hint="KZT1 + KZT2 zusammen (Standard 24 h)" />
              <SettingsField label="Umwandlungsantrag ab Reststunden ≤" value={settings.antrag_umwandlung_threshold_hours ?? 3} onChange={v => updateSetting('antrag_umwandlung_threshold_hours', v)} suffix="h" step="1" hint="Erinnerung, KZT→LZT umzuwandeln" />
              <SettingsField label="Folgeantrag ab Reststunden ≤" value={settings.antrag_folge_threshold_hours ?? 5} onChange={v => updateSetting('antrag_folge_threshold_hours', v)} suffix="h" step="1" hint="Erinnerung, mehr LZT-Stunden zu beantragen" />
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '14px 0', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.remind_uebungsbericht ?? true}
                onChange={e => updateSetting('remind_uebungsbericht', e.target.checked)}
              />
              <span style={{ fontSize: '14px', color: 'var(--text-3)', fontWeight: 500 }}>
                An Gutachterübungsbericht nach der Probatorik erinnern
              </span>
            </label>
          </div>

          {/* Save Button */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '24px' }}>
            <button className="btn primary"
              type="submit"
              disabled={saving}
            >
              {saving ? (
                <><Loader2 size={15} className="spin" /> Speichere...</>
              ) : (
                <><Save size={15} /> Änderungen speichern</>
              )}
            </button>
          </div>
        </form>
      )}

      {/* ─── TAB: Sitzungs-Arbeitsraum ─── */}
      {activeTab === 'workspace' && (
        <div className="content-card" style={{ padding: '28px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '20px' }}>
            <div className="ws-icon-tile"><LayoutList size={18} /></div>
            <div>
              <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Sitzungs-Arbeitsraum</h2>
              <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>
                Lege fest, welche Schritte der Sitzungs-Arbeitsraum zeigt. Übersicht und Protokoll sind immer dabei; Vorbereitung und Sitzung kannst du ausblenden, wenn du nur dokumentieren möchtest.
              </span>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 480 }}>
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
      )}

      {/* ─── TAB 3: Ausbildungsjobs ─── */}
      {activeTab === 'jobs' && (
        <>
          {/* Summary Cards */}
          {jobs.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '16px', marginBottom: '24px' }}>
              <div className="content-card" style={{ padding: '20px', textAlign: 'center' }}>
                <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--text)' }}>{jobs.length}</div>
                <div style={{ fontSize: '13px', color: 'var(--muted)', marginTop: '4px' }}>Aktive Jobs</div>
              </div>
              <div className="content-card" style={{ padding: '20px', textAlign: 'center' }}>
                <div style={{ fontSize: '28px', fontWeight: '700', color: 'var(--text)' }}>
                  {jobs.reduce((sum, j) => sum + (j.hours_per_week || 0), 0).toFixed(1)}h
                </div>
                <div style={{ fontSize: '13px', color: 'var(--muted)', marginTop: '4px' }}>Stunden / Woche</div>
              </div>
              <div className="content-card" style={{ padding: '20px', textAlign: 'center' }}>
                <div style={{ fontSize: '28px', fontWeight: '700', color: '#059669' }}>
                  €{jobs.reduce((sum, j) => sum + (j.monthly_income || 0), 0).toFixed(0)}
                </div>
                <div style={{ fontSize: '13px', color: 'var(--muted)', marginTop: '4px' }}>Einkommen / Monat</div>
              </div>
            </div>
          )}

          <div className="content-card" style={{ padding: '28px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div className="ws-icon-tile"><Briefcase size={18} /></div>
                <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Deine Ausbildungsjobs</h2>
              </div>
              <button className="btn-success" onClick={() => {
                setShowJobForm(true)
                setEditingJob(null)
                setJobForm({
                  job_name: '', description: '', hours_per_week: 0,
                  hourly_rate: 0, monthly_income: 0, contributes_to_session_type_id: null
                })
              }}>
                <Plus size={15} /> Job hinzufügen
              </button>
            </div>

            {jobs.length === 0 ? (
              <div style={{
                textAlign: 'center', padding: '48px 24px', color: 'var(--muted-2)',
                background: 'var(--surface-2)', borderRadius: '12px', border: '2px dashed #e2e8f0'
              }}>
                <div style={{ marginBottom: '12px' }}><Briefcase size={40} strokeWidth={1.5} /></div>
                <div style={{ fontSize: '16px', fontWeight: '500', color: 'var(--muted)' }}>Noch keine Jobs angelegt</div>
                <div style={{ fontSize: '13px', marginTop: '4px' }}>Klicke oben auf "Job hinzufügen" um loszulegen.</div>
              </div>
            ) : (
              <div style={{ display: 'grid', gap: '12px' }}>
                {jobs.map((job) => (
                  <div key={job.id} style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '16px 20px', borderRadius: '12px', background: 'var(--surface-2)',
                    border: '1px solid #e2e8f0', transition: 'all 0.2s'
                  }}
                    onMouseOver={(e) => { e.currentTarget.style.borderColor = 'var(--border-strong)'; e.currentTarget.style.boxShadow = '0 2px 8px rgba(0,0,0,0.04)'; }}
                    onMouseOut={(e) => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.boxShadow = 'none'; }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flex: 1 }}>
                      <div style={{
                        width: '40px', height: '40px', borderRadius: '10px',
                        background: '#e0f2fe', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        fontSize: '18px', flexShrink: 0
                      }}><Building2 size={18} /></div>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontWeight: '600', color: 'var(--text)', fontSize: '14px' }}>{job.job_name || job.name}</div>
                        {job.description && <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '2px' }}>{job.description}</div>}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '24px' }}>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text-3)' }}>{job.hours_per_week}h/Woche</div>
                        {job.hourly_rate > 0 && <div style={{ fontSize: '12px', color: 'var(--muted-2)' }}>€{job.hourly_rate.toFixed(2)}/h</div>}
                      </div>
                      {job.monthly_income > 0 && (
                        <div style={{
                          padding: '6px 12px', borderRadius: '8px', background: 'var(--success-soft)',
                          color: 'var(--success-text)', fontSize: '13px', fontWeight: '600'
                        }}>
                          €{job.monthly_income.toFixed(0)}/Mo
                        </div>
                      )}
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button className="action-icon-btn secondary" onClick={() => {
                          setEditingJob(job)
                          setJobForm({
                            job_name: job.job_name || job.name || '',
                            description: job.description || '',
                            hours_per_week: job.hours_per_week,
                            hourly_rate: job.hourly_rate || 0,
                            monthly_income: job.monthly_income || 0,
                            contributes_to_session_type_id: job.contributes_to_session_type_id || job.session_type_id || null
                          })
                          setShowJobForm(true)
                        }} title="Bearbeiten"><Pencil size={14} /></button>
                        <button className="action-icon-btn danger" onClick={() => handleDeleteJob(job.id)} title="Löschen"><Trash2 size={14} /></button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* ─── Job Modal ─── */}
      {showJobForm && (
        <div className="modal-backdrop" onClick={() => { setShowJobForm(false); setEditingJob(null); }}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '600px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>{editingJob ? 'Job bearbeiten' : 'Neuen Job hinzufügen'}</h2>
              <button
                onClick={() => { setShowJobForm(false); setEditingJob(null); }}
                className="btn round"
                title="Schließen"
              ><X size={16} /></button>
            </div>
            <div style={{ padding: '24px', background: 'var(--surface-2)' }}>
              <form id="job-form" onSubmit={handleSaveJob}>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Job Name</label>
                    <input type="text" value={jobForm.job_name} onChange={(e) => setJobForm({ ...jobForm, job_name: e.target.value })} required />
                  </div>
                  <div className="form-group">
                    <label>Beschreibung</label>
                    <input type="text" value={jobForm.description} onChange={(e) => setJobForm({ ...jobForm, description: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Stunden pro Woche</label>
                    <input type="number" step="0.1" value={jobForm.hours_per_week} onChange={(e) => setJobForm({ ...jobForm, hours_per_week: parseFloat(e.target.value) })} required />
                  </div>
                  <div className="form-group">
                    <label>Stundenlohn (€)</label>
                    <input type="number" step="0.01" value={jobForm.hourly_rate} onChange={(e) => setJobForm({ ...jobForm, hourly_rate: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Monatliches Einkommen (€)</label>
                    <input type="number" step="0.01" value={jobForm.monthly_income} onChange={(e) => setJobForm({ ...jobForm, monthly_income: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Trägt bei zu</label>
                    <select value={jobForm.contributes_to_session_type_id || ''} onChange={(e) => setJobForm({ ...jobForm, contributes_to_session_type_id: e.target.value ? parseInt(e.target.value) : null })}>
                      <option value="">Keine</option>
                      <option value="1">PT1</option>
                      <option value="2">PT2</option>
                    </select>
                  </div>
                </div>
              </form>
            </div>
            <div className="ws-modal-foot">
              <button type="button" onClick={() => { setShowJobForm(false); setEditingJob(null); }} className="btn">
                Abbrechen
              </button>
              <button style={{ margin: 0 }} type="submit" form="job-form" className="btn primary">
                {editingJob ? 'Aktualisieren' : 'Speichern'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Save Toast ─── */}
      {saveToast && (
        <div className={`ws-toast ${saveToast === 'success' ? 'success' : 'error'}`}>
          {saveToast === 'success'
            ? <><CheckCircle2 size={15} style={{ verticalAlign: -3 }} /> Erfolgreich gespeichert!</>
            : <><AlertCircle size={15} style={{ verticalAlign: -3 }} /> Fehler beim Speichern</>}
        </div>
      )}

      <style>{`
        @keyframes fadeInUp {
          from { opacity: 0; transform: translateX(-50%) translateY(20px); }
          to { opacity: 1; transform: translateX(-50%) translateY(0); }
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  )
}
