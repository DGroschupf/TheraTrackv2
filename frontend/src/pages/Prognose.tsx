import { useEffect, useState } from 'react'
import { educationService, sessionService } from '../services/api'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import { Zap, Bot, Pencil, BarChart3, Lightbulb, TrendingDown, Calendar, Check } from 'lucide-react'
import './Page.css'

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#f43f5e', '#6366f1', '#14b8a6', '#8b5cf6']

// Outside the page component so the input keeps its identity across renders
// (inline definition remounts the field per keystroke and drops focus).
const PaceField = ({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) => (
  <div className="pace-field">
    <span className="pace-field-label">{label}</span>
    <div className="pace-field-input">
      <input
        type="number"
        step="0.1"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
      />
      <span className="pace-field-unit">h/Wo</span>
    </div>
  </div>
)

export default function Prognose() {
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [weeklyPace, setWeeklyPace] = useState({
    therapy: 0,
    single_supervision: 0,
    group_supervision: 0,
    seminars: 0,
    self_experience: 0,
    pt1: 0,
    pt2: 0
  })
  const [ignoreCategories] = useState<Record<string, boolean>>({})
  const [sessionTypes, setSessionTypes] = useState<any[]>([])
  const [paceSource, setPaceSource] = useState<'auto' | 'manual'>('auto')
  const [lookbackWeeks, setLookbackWeeks] = useState(12)
  const [rawSessions, setRawSessions] = useState<any[]>([])
  const [completedStatusId, setCompletedStatusId] = useState<number | undefined>()

  useEffect(() => {
    loadData()
  }, [])

  // Recalculate when lookback weeks changes (if we have data)
  useEffect(() => {
    if (rawSessions.length > 0 && sessionTypes.length > 0 && paceSource === 'auto') {
      calculateWeeklyPace(rawSessions, sessionTypes, completedStatusId)
    }
  }, [lookbackWeeks])

  const loadData = async () => {
    try {
      const [progressRes, sessionsRes, typesRes, statusesRes] = await Promise.all([
        educationService.getProgress(),
        sessionService.getSessions(),
        sessionService.getSessionTypes(),
        sessionService.getSessionStatuses()
      ])
      setData(progressRes.data)
      setSessionTypes(typesRes.data)
      setRawSessions(sessionsRes.data)

      // Find the COMPLETED status id
      const completedStatus = statusesRes.data.find((s: any) => s.code === 'COMPLETED')
      const csId = completedStatus?.id
      setCompletedStatusId(csId)

      calculateWeeklyPace(sessionsRes.data, typesRes.data, csId)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  // Map session type codes to our category keys
  const TYPE_CODE_TO_CATEGORY: Record<string, string> = {
    'EINZEL_THERAPIE': 'therapy',
    'GRUPPEN_THERAPIE': 'therapy',
    'EINZEL_SUPERVISION': 'single_supervision',
    'GRUPPEN_SUPERVISION': 'group_supervision',
    'SELBSTERFAHRUNG': 'self_experience',
    'SEMINAR_THEORIE': 'seminars',
    'PT1': 'pt1',
    'PT2': 'pt2',
  }

  const calculateWeeklyPace = (sessionsData: any[], types: any[], completedStatusId?: number) => {
    const now = new Date()
    const lookbackMs = lookbackWeeks * 7 * 24 * 60 * 60 * 1000
    const lookbackStart = new Date(now.getTime() - lookbackMs)

    // Build a type-id → category-key map
    const typeIdToCategory: Record<number, string> = {}
    types.forEach((t: any) => {
      const cat = TYPE_CODE_TO_CATEGORY[t.code]
      if (cat) typeIdToCategory[t.id] = cat
    })

    // Filter to completed sessions in the lookback window
    const relevantSessions = sessionsData.filter(s => {
      const sessionDate = new Date(s.date)
      const isInWindow = sessionDate >= lookbackStart && sessionDate <= now
      const isCompleted = completedStatusId ? s.session_status_id === completedStatusId : true
      return isInWindow && isCompleted
    })

    // Group hours by category and by week number (for EWMA)
    const weekBuckets: Record<string, Record<number, number>> = {}
    const categories = ['therapy', 'single_supervision', 'group_supervision', 'seminars', 'self_experience', 'pt1', 'pt2']
    categories.forEach(c => { weekBuckets[c] = {} })

    relevantSessions.forEach(s => {
      const cat = typeIdToCategory[s.session_type_id]
      if (!cat) return
      const sessionDate = new Date(s.date)
      const weeksSinceStart = Math.floor((sessionDate.getTime() - lookbackStart.getTime()) / (7 * 24 * 60 * 60 * 1000))
      if (!weekBuckets[cat][weeksSinceStart]) weekBuckets[cat][weeksSinceStart] = 0
      weekBuckets[cat][weeksSinceStart] += (s.duration_hours || 0)
    })

    // Compute Exponential Weighted Moving Average (EWMA)
    // More recent weeks have higher weight → more responsive to trend changes
    const computeEWMA = (buckets: Record<number, number>, totalWeeks: number): number => {
      const alpha = 0.3 // Smoothing factor: higher = more weight on recent
      let numerator = 0
      let denominator = 0
      for (let w = 0; w < totalWeeks; w++) {
        const hoursInWeek = buckets[w] || 0
        const weight = Math.pow(1 - alpha, totalWeeks - 1 - w) // Recent weeks get weight closer to 1
        numerator += hoursInWeek * weight
        denominator += weight
      }
      return denominator > 0 ? numerator / denominator : 0
    }

    const newPace: any = {}
    categories.forEach(cat => {
      newPace[cat] = parseFloat(computeEWMA(weekBuckets[cat], lookbackWeeks).toFixed(2))
    })

    setWeeklyPace(newPace)
  }

  const getCategories = () => {
    if (!data) return []
    const { progress: prog, settings } = data
    return [
      { name: 'Therapie', completed: prog.completed_hours_private_therapy || 0, required: settings.needed_hours_private_therapy || 0, weekly: weeklyPace.therapy, key: 'therapy' },
      { name: 'PT1', completed: prog.completed_hours_pt1 || 0, required: settings.needed_hours_pt1 || 0, weekly: weeklyPace.pt1, key: 'pt1' },
      { name: 'PT2', completed: prog.completed_hours_pt2 || 0, required: settings.needed_hours_pt2 || 0, weekly: weeklyPace.pt2, key: 'pt2' },
      { name: 'Einzel-SV', completed: prog.completed_hours_single_supervision || 0, required: settings.needed_hours_single_supervision || 0, weekly: weeklyPace.single_supervision, key: 'single_supervision' },
      { name: 'Gruppen-SV', completed: prog.completed_hours_group_supervision || 0, required: settings.needed_hours_group_supervision || 0, weekly: weeklyPace.group_supervision, key: 'group_supervision' },
      { name: 'Selbsterfahrung', completed: prog.completed_hours_self_experience || 0, required: settings.needed_hours_self_experience || 0, weekly: weeklyPace.self_experience, key: 'self_experience' },
      { name: 'Seminare', completed: prog.completed_hours_seminars || 0, required: settings.needed_hours_seminars || 0, weekly: weeklyPace.seminars, key: 'seminars' },
    ]
  }

  const calculateProjections = () => {
    const categories = getCategories()
    return categories
      .filter(cat => !ignoreCategories[cat.key] && cat.weekly > 0)
      .map(cat => {
        const remaining = Math.max(0, cat.required - cat.completed)
        const weeksNeeded = remaining / cat.weekly
        const completionDate = new Date()
        completionDate.setDate(completionDate.getDate() + weeksNeeded * 7)
        return { ...cat, remaining, weeksNeeded, completionDate }
      })
      .sort((a, b) => a.weeksNeeded - b.weeksNeeded)
  }

  // Build time-series data: X = date (monthly), Y = remaining hours per category
  const buildTimelineData = () => {
    const categories = getCategories().filter(cat => !ignoreCategories[cat.key] && cat.weekly > 0)
    if (categories.length === 0) return []

    const maxWeeks = Math.max(...categories.map(c => {
      const remaining = Math.max(0, c.required - c.completed)
      return c.weekly > 0 ? remaining / c.weekly : 0
    }))

    const totalMonths = Math.min(Math.ceil(maxWeeks / 4.33) + 2, 60) // Cap at 5 years
    const points: any[] = []
    const now = new Date()

    for (let m = 0; m <= totalMonths; m++) {
      const date = new Date(now)
      date.setMonth(date.getMonth() + m)
      const label = date.toLocaleDateString('de-DE', { month: 'short', year: '2-digit' })
      const weeksElapsed = m * 4.33

      const point: any = { date: label }
      categories.forEach(cat => {
        const remaining = Math.max(0, cat.required - cat.completed)
        const projected = Math.max(0, remaining - cat.weekly * weeksElapsed)
        point[cat.name] = parseFloat(projected.toFixed(1))
      })
      points.push(point)
    }

    return points
  }

  const projections = calculateProjections()
  const latestCompletion = projections && projections.length > 0
    ? projections[projections.length - 1].completionDate
    : null
  const timelineData = buildTimelineData()
  const activeCategories = getCategories().filter(cat => !ignoreCategories[cat.key] && cat.weekly > 0)

  if (loading) return <div className="loading">Lade Daten...</div>
  if (!data) return <div className="error">Keine Daten verfügbar</div>

  return (
    <div className="page">
      <div className="page-header">
        <h1>Prognose</h1>
      </div>

      {/* ─── Summary Cards ─── */}
      {latestCompletion && (
        <div className="metric-grid">
          <div className="content-card metric-card">
            <div className="metric-label">Voraussichtliches Abschlussdatum</div>
            <div className="metric-value">
              {latestCompletion.toLocaleDateString('de-DE', { day: '2-digit', month: 'short', year: 'numeric' })}
            </div>
          </div>
          <div className="content-card metric-card">
            <div className="metric-label">Verbleibende Monate</div>
            <div className="metric-value accent">
              {Math.ceil((latestCompletion.getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24 * 30))}
            </div>
          </div>
          <div className="content-card metric-card">
            <div className="metric-label">Verbleibende Stunden (gesamt)</div>
            <div className="metric-value warn">
              {projections ? projections.reduce((sum, p) => sum + p.remaining, 0).toFixed(0) : 0}h
            </div>
          </div>
        </div>
      )}

      {/* ─── Pace Configuration ─── */}
      <div className="content-card" style={{ marginBottom: '24px', padding: '28px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div className="ws-icon-tile"><Zap size={18} /></div>
            <div>
              <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Wöchentliche Geschwindigkeit</h2>
              <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>
                {paceSource === 'auto'
                  ? `Berechnet aus deinen letzten ${lookbackWeeks} Wochen (EWMA-gewichtet)`
                  : 'Manuell festgelegt'}
              </span>
            </div>
          </div>

          {/* Auto / Manual toggle */}
          <div className="ws-segment">
            <button
              className={paceSource === 'auto' ? 'active' : ''}
              onClick={() => setPaceSource('auto')}
            ><Bot size={15} /> Automatisch</button>
            <button
              className={paceSource === 'manual' ? 'active' : ''}
              onClick={() => setPaceSource('manual')}
            ><Pencil size={15} /> Manuell</button>
          </div>
        </div>

        {/* Lookback window selector (auto mode only) */}
        {paceSource === 'auto' && (
          <div className="ws-note" style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
            <span className="title" style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}><BarChart3 size={14} /> Analysezeitraum:</span>
            <div className="ws-segment">
              {[4, 8, 12, 24].map(w => (
                <button
                  key={w}
                  className={lookbackWeeks === w ? 'active' : ''}
                  onClick={() => setLookbackWeeks(w)}
                >{w} Wochen</button>
              ))}
            </div>
            <span style={{ fontSize: '12px', marginLeft: 'auto' }}>
              Neuere Sitzungen zählen stärker (EWMA α=0.3)
            </span>
          </div>
        )}

        {/* Pace values grid */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 32px' }}>
          <PaceField label="Therapie" value={weeklyPace.therapy} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, therapy: v }); }} />
          <PaceField label="PT1" value={weeklyPace.pt1} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, pt1: v }); }} />
          <PaceField label="PT2" value={weeklyPace.pt2} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, pt2: v }); }} />
          <PaceField label="Einzel-Supervision" value={weeklyPace.single_supervision} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, single_supervision: v }); }} />
          <PaceField label="Gruppen-Supervision" value={weeklyPace.group_supervision} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, group_supervision: v }); }} />
          <PaceField label="Seminare" value={weeklyPace.seminars} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, seminars: v }); }} />
          <PaceField label="Selbsterfahrung" value={weeklyPace.self_experience} onChange={v => { if (paceSource === 'manual') setWeeklyPace({ ...weeklyPace, self_experience: v }); }} />
        </div>

        {paceSource === 'auto' && (
          <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '12px', fontStyle: 'italic' }}>
            <Lightbulb size={13} style={{ verticalAlign: -2 }} /> Die Werte werden automatisch aus deinen abgeschlossenen Sitzungen berechnet. Wechsle zu "Manuell" um sie anzupassen.
          </div>
        )}
      </div>

      {/* ─── Main Chart: Remaining Hours Over Time ─── */}
      {timelineData.length > 0 && (
        <div className="content-card" style={{ padding: '28px', marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '24px' }}>
            <div className="ws-icon-tile"><TrendingDown size={18} /></div>
            <div>
              <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Verbleibende Stunden über Zeit</h2>
              <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Prognose wann jede Kategorie abgeschlossen ist</span>
            </div>
          </div>
          <ResponsiveContainer width="100%" height={420}>
            <LineChart data={timelineData} margin={{ top: 5, right: 30, left: 10, bottom: 5 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 12, fill: 'var(--muted-2)' }}
                tickLine={false}
                axisLine={{ stroke: '#e2e8f0' }}
              />
              <YAxis
                tick={{ fontSize: 12, fill: 'var(--muted-2)' }}
                tickLine={false}
                axisLine={{ stroke: '#e2e8f0' }}
                label={{ value: 'Verbleibende Stunden', angle: -90, position: 'insideLeft', style: { fontSize: 12, fill: 'var(--muted-2)' } }}
              />
              <Tooltip
                contentStyle={{
                  borderRadius: '10px', border: '1px solid #e2e8f0',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.08)', fontSize: '13px'
                }}
                formatter={(value: any, name: string) => [`${value}h`, name]}
              />
              <Legend
                wrapperStyle={{ fontSize: '13px', paddingTop: '16px' }}
                iconType="circle"
              />
              {activeCategories.map((cat, i) => (
                <Line
                  key={cat.key}
                  type="monotone"
                  dataKey={cat.name}
                  stroke={COLORS[i % COLORS.length]}
                  strokeWidth={2.5}
                  dot={false}
                  activeDot={{ r: 5, strokeWidth: 2 }}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ─── Category Detail Cards ─── */}
      {projections && projections.length > 0 && (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
            <div className="ws-icon-tile"><BarChart3 size={18} /></div>
            <h2 style={{ margin: 0, fontSize: '16px', color: 'var(--text)' }}>Detaillierte Aufschlüsselung</h2>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '16px' }}>
            {projections.map((proj, index) => {
              const progress = proj.required > 0 ? Math.min(100, (proj.completed / proj.required) * 100) : 0
              const color = COLORS[activeCategories.findIndex(c => c.key === proj.key) % COLORS.length] || COLORS[index % COLORS.length]
              const isComplete = proj.remaining === 0

              return (
                <div key={proj.key} className="content-card" style={{
                  padding: '24px', position: 'relative', overflow: 'hidden',
                  borderLeft: `4px solid ${color}`
                }}>
                  {isComplete && (
                    <div style={{
                      position: 'absolute', top: '12px', right: '12px',
                      background: 'var(--success-soft)', color: 'var(--success-text)', fontSize: '11px',
                      fontWeight: '700', padding: '4px 10px', borderRadius: '20px',
                      textTransform: 'uppercase', letterSpacing: '0.5px'
                    }}><Check size={12} style={{ verticalAlign: -2 }} /> Fertig</div>
                  )}

                  <div style={{ fontSize: '15px', fontWeight: '600', color: 'var(--text)', marginBottom: '16px' }}>
                    {proj.name}
                  </div>

                  {/* Progress bar */}
                  <div style={{ marginBottom: '16px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>{proj.completed.toFixed(1)}h / {proj.required.toFixed(1)}h</span>
                      <span style={{ fontSize: '12px', fontWeight: '600', color: 'var(--text-3)' }}>{progress.toFixed(0)}%</span>
                    </div>
                    <div style={{ height: '6px', borderRadius: '3px', background: 'var(--surface-3)', overflow: 'hidden' }}>
                      <div style={{
                        height: '100%', borderRadius: '3px',
                        background: `linear-gradient(90deg, ${color}, ${color}dd)`,
                        width: `${progress}%`, transition: 'width 0.5s ease'
                      }} />
                    </div>
                  </div>

                  {/* Stats */}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                    <div style={{ background: 'var(--surface-2)', borderRadius: '8px', padding: '10px 12px' }}>
                      <div style={{ fontSize: '11px', color: 'var(--muted-2)', marginBottom: '2px' }}>Verbleibend</div>
                      <div style={{ fontSize: '16px', fontWeight: '700', color: 'var(--text-3)' }}>{proj.remaining.toFixed(1)}h</div>
                    </div>
                    <div style={{ background: 'var(--surface-2)', borderRadius: '8px', padding: '10px 12px' }}>
                      <div style={{ fontSize: '11px', color: 'var(--muted-2)', marginBottom: '2px' }}>Wochen</div>
                      <div style={{ fontSize: '16px', fontWeight: '700', color: 'var(--text-3)' }}>{proj.weeksNeeded.toFixed(1)}</div>
                    </div>
                  </div>

                  {!isComplete && (
                    <div style={{
                      marginTop: '12px', padding: '8px 12px', borderRadius: '8px',
                      background: '#f0f9ff', fontSize: '12px', color: '#0369a1',
                      display: 'flex', alignItems: 'center', gap: '6px'
                    }}>
                      <Calendar size={13} /> Fertig am <strong>{proj.completionDate.toLocaleDateString('de-DE', { day: '2-digit', month: 'short', year: 'numeric' })}</strong>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
