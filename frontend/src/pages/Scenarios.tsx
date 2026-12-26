import { useEffect, useState } from 'react'
import { educationService, financeService } from '../services/api'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import { TrendingUp, ChevronRight, AlertTriangle, CalendarDays } from 'lucide-react'
import './Page.css'

const DAYS_PER_MONTH = 30.44
const WEEKS_PER_MONTH = 4.33
const MONTH_NAMES = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']
const monthLabel = (year: number, month: number) => `${MONTH_NAMES[month - 1]} ${String(year).slice(2)}`
const addMonths = (base: Date, months: number) => {
  const d = new Date(base)
  d.setDate(d.getDate() + months * DAYS_PER_MONTH)
  return d
}
const nextYearMonth = (year: number, month: number) => month === 12 ? [year + 1, 1] : [year, month + 1]

const CATEGORIES: Array<{ key: string, name: string }> = [
  { key: 'therapy', name: 'Einzel/Gruppen-Therapie' },
  { key: 'pt1', name: 'PT1' },
  { key: 'pt2', name: 'PT2' },
  { key: 'single_supervision', name: 'Einzel-Supervision' },
  { key: 'group_supervision', name: 'Gruppen-Supervision' },
  { key: 'self_experience', name: 'Selbsterfahrung' },
  { key: 'seminars', name: 'Seminar-Theorie' },
]

type Assumptions = {
  salary_after_education: number
  initial_capital: number
  take_credit: boolean
  credit_amount: number
  credit_rate: number
  credit_runtime: number
}

export default function Scenarios() {
  const [progressData, setProgressData] = useState<any>(null)
  const [hoursMonthly, setHoursMonthly] = useState<any[]>([])
  const [financeMonthly, setFinanceMonthly] = useState<any[]>([])
  const [expenses, setExpenses] = useState<any>(null)
  const [taxCalculation, setTaxCalculation] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [trendMonths, setTrendMonths] = useState(6)
  const [monthsAfterCompletion, setMonthsAfterCompletion] = useState(12)
  const [openPanel, setOpenPanel] = useState<string | null>(null)
  const [assumptions, setAssumptions] = useState<Assumptions>({
    salary_after_education: 0,
    initial_capital: 0,
    take_credit: false,
    credit_amount: 0,
    credit_rate: 0,
    credit_runtime: 0
  })

  useEffect(() => {
    loadData()
  }, [trendMonths])

  const loadData = async () => {
    try {
      const [progressRes, hoursRes, financeRes, expensesRes, incomeRes] = await Promise.all([
        educationService.getProgress(),
        educationService.getMonthlyBreakdown(trendMonths),
        financeService.getMonthlyBreakdown(trendMonths),
        financeService.getExpenses(),
        financeService.getIncomeSummary()
      ])
      setProgressData(progressRes.data)
      setHoursMonthly(hoursRes.data?.months || [])
      setFinanceMonthly(financeRes.data?.months || [])
      setExpenses(expensesRes.data)
      if (incomeRes.data) {
        const taxRes = await financeService.calculateTaxes(incomeRes.data.total_annual)
        setTaxCalculation(taxRes.data)
      }
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  if (loading) return <div className="loading">Lade Daten...</div>
  if (!progressData || progressData.error) return <div className="error">Keine Daten verfügbar</div>

  const { progress: prog, settings } = progressData

  const requiredFor: Record<string, number> = {
    therapy: settings.needed_hours_private_therapy || 0,
    pt1: settings.needed_hours_pt1 || 0,
    pt2: settings.needed_hours_pt2 || 0,
    single_supervision: settings.needed_hours_single_supervision || 0,
    group_supervision: settings.needed_hours_group_supervision || 0,
    self_experience: settings.needed_hours_self_experience || 0,
    seminars: settings.needed_hours_seminars || 0,
  }
  const completedFor: Record<string, number> = {
    therapy: prog.completed_hours_private_therapy || 0,
    pt1: prog.completed_hours_pt1 || 0,
    pt2: prog.completed_hours_pt2 || 0,
    single_supervision: prog.completed_hours_single_supervision || 0,
    group_supervision: prog.completed_hours_group_supervision || 0,
    self_experience: prog.completed_hours_self_experience || 0,
    seminars: prog.completed_hours_seminars || 0,
  }

  // Real pace: average hours/month actually logged over the trailing `trendMonths` window.
  const windowSize = hoursMonthly.length || 1
  const avgMonthlyFor: Record<string, number> = {}
  for (const cat of CATEGORIES) {
    avgMonthlyFor[cat.key] = hoursMonthly.reduce((sum, m) => sum + (m.hours?.[cat.key] || 0), 0) / windowSize
  }

  const today = new Date()
  const projections = CATEGORIES.map(cat => {
    const completed = completedFor[cat.key]
    const required = requiredFor[cat.key]
    const remaining = Math.max(0, required - completed)
    const avgMonthly = avgMonthlyFor[cat.key]
    const monthsNeeded = avgMonthly > 0 ? remaining / avgMonthly : (remaining > 0 ? Infinity : 0)
    const completionDate = isFinite(monthsNeeded) ? addMonths(today, monthsNeeded) : null
    return { ...cat, completed, required, remaining, avgMonthly, avgWeekly: avgMonthly / WEEKS_PER_MONTH, monthsNeeded, completionDate }
  })

  const outstanding = projections.filter(p => p.remaining > 0)
  const finiteOutstanding = outstanding.filter(p => isFinite(p.monthsNeeded))
  const stalled = outstanding.filter(p => !isFinite(p.monthsNeeded))
  const monthsToCompletionRaw = finiteOutstanding.length > 0 ? Math.max(...finiteOutstanding.map(p => p.monthsNeeded)) : 0
  const monthsToCompletion = Math.ceil(monthsToCompletionRaw)
  const overallCompletionDate = outstanding.length === 0 ? today : (finiteOutstanding.length > 0 ? addMonths(today, monthsToCompletionRaw) : null)

  // Financial trend from actual finance data over the same window.
  const fixedExpensesMonthly = expenses ? (
    (expenses.rent_costs || 0) + (expenses.utilities_costs || 0) + (expenses.internet_costs || 0) +
    (expenses.phone_costs || 0) + (expenses.health_insurance_costs || 0) + (expenses.other_costs || 0) + (expenses.rough_estimate || 0)
  ) : 0
  const taxesMonthly = (taxCalculation?.total_taxes || 0) / 12
  const netOf = (m: any) => (m.therapy_income || 0) + (m.sidejob_income || 0) - (m.session_costs || 0) - fixedExpensesMonthly - taxesMonthly
  const avgNetMonthly = financeMonthly.length > 0
    ? financeMonthly.reduce((sum, m) => sum + netOf(m), 0) / financeMonthly.length
    : 0

  const historyRows = financeMonthly.map((m, i) => {
    const net = netOf(m)
    const isLast = i === financeMonthly.length - 1
    return { label: monthLabel(m.year, m.month), historyNet: net, projectionNet: isLast ? net : undefined }
  })

  let [fy, fm] = financeMonthly.length > 0
    ? nextYearMonth(financeMonthly[financeMonthly.length - 1].year, financeMonthly[financeMonthly.length - 1].month)
    : [today.getFullYear(), today.getMonth() + 1]
  const futureCount = monthsToCompletion + monthsAfterCompletion
  const projectionRows = []
  for (let i = 1; i <= futureCount; i++) {
    const isAfterCompletion = i > monthsToCompletion
    const creditPayment = assumptions.take_credit && i <= assumptions.credit_runtime
      ? (assumptions.credit_amount * (assumptions.credit_rate / 100 / 12))
      : 0
    const net = (isAfterCompletion ? (assumptions.salary_after_education / 12 - fixedExpensesMonthly - taxesMonthly) : avgNetMonthly) - creditPayment
    projectionRows.push({ label: monthLabel(fy, fm), projectionNet: net })
    ;[fy, fm] = nextYearMonth(fy, fm)
  }
  const chartRows = [...historyRows, ...projectionRows]

  const Panel = ({ id, title, badge, children }: { id: string, title: string, badge?: string, children: React.ReactNode }) => {
    const open = openPanel === id
    return (
      <div className={`fin-section ${open ? 'open' : ''}`} style={{ marginBottom: '10px' }}>
        <button type="button" className="fin-section-header" onClick={() => setOpenPanel(open ? null : id)}>
          <span className="fin-section-title">{title}</span>
          <span className="fin-section-right">
            {badge && <span className="fin-section-total" style={{ fontSize: '13px', fontWeight: 500, color: 'var(--muted)' }}>{badge}</span>}
            <span className="fin-section-chevron"><ChevronRight size={16} /></span>
          </span>
        </button>
        {open && <div className="fin-section-body">{children}</div>}
      </div>
    )
  }

  return (
    <div className="page">
      <div className="ws-head">
        <h1>Zukunfts-Szenarien</h1>
      </div>
      <p style={{ color: 'var(--muted)', fontSize: '14px', marginTop: '-4px', marginBottom: '20px' }}>
        Prognose basiert auf deinem tatsächlichen Tempo aus den erfassten Sitzungen — kein manuelles Was-wäre-wenn.
      </p>

      <div className="content-card" style={{ marginBottom: '20px', padding: '20px 24px', display: 'flex', gap: '32px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div>
            <label style={{ fontWeight: '600', color: 'var(--text)', fontSize: '13px', display: 'block' }}>Trend-Zeitraum</label>
            <span style={{ fontSize: '12px', color: 'var(--muted)' }}>Tempo aus den letzten X Monaten</span>
          </div>
          <input
            type="number" value={trendMonths} min={1} max={36}
            onChange={(e) => setTrendMonths(Math.max(1, parseInt(e.target.value) || 1))}
            style={{ width: '80px', padding: '10px', borderRadius: '8px', border: '1px solid #cbd5e1' }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div>
            <label style={{ fontWeight: '600', color: 'var(--text)', fontSize: '13px', display: 'block' }}>Prognose-Horizont</label>
            <span style={{ fontSize: '12px', color: 'var(--muted)' }}>Monate über den Abschluss hinaus</span>
          </div>
          <input
            type="number" value={monthsAfterCompletion} min={1} max={60}
            onChange={(e) => setMonthsAfterCompletion(Math.max(1, parseInt(e.target.value) || 1))}
            style={{ width: '80px', padding: '10px', borderRadius: '8px', border: '1px solid #cbd5e1' }}
          />
        </div>
      </div>

      {stalled.length > 0 && (
        <div className="content-card" style={{ marginBottom: '20px', padding: '16px 20px', background: '#fffbeb', borderColor: '#fde68a', display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
          <AlertTriangle size={18} color="#b45309" style={{ flexShrink: 0, marginTop: '2px' }} />
          <div style={{ fontSize: '13px', color: '#92400e' }}>
            Kein Fortschritt in den letzten {trendMonths} Monaten bei: <strong>{stalled.map(s => s.name).join(', ')}</strong>. Diese Kategorien fließen nicht in die Abschluss-Prognose ein.
          </div>
        </div>
      )}

      <div className="content-card" style={{ padding: '28px', marginBottom: '20px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '20px', flexWrap: 'wrap', gap: '8px' }}>
          <h2 style={{ fontSize: '18px', color: 'var(--text)', margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <CalendarDays size={17} /> Fortschritt & Tempo
          </h2>
          {overallCompletionDate ? (
            <span style={{ fontSize: '14px', color: 'var(--text-3)' }}>
              Abschluss in <strong style={{ color: 'var(--accent)' }}>{monthsToCompletion} Monaten</strong> · {overallCompletionDate.toLocaleDateString('de-DE')}
            </span>
          ) : (
            <span style={{ fontSize: '14px', color: 'var(--danger)' }}>Kein Abschlussdatum bei aktuellem Tempo absehbar</span>
          )}
        </div>

        <div className="fin-accordion" style={{ gap: '0' }}>
          {projections.map(p => (
            <div key={p.key} className="fin-row" style={{ alignItems: 'flex-start', padding: '14px 0' }}>
              <div>
                <div className="fin-row-label">{p.name}</div>
                <div style={{ fontSize: '12px', color: 'var(--muted-2)', marginTop: '3px' }}>
                  {p.completed.toFixed(1)} / {p.required.toFixed(1)} h
                  {p.avgMonthly > 0 && <> · Ø {p.avgWeekly.toFixed(1)} h/Woche</>}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                {p.remaining === 0 ? (
                  <div className="fin-row-value pos">Abgeschlossen</div>
                ) : p.completionDate ? (
                  <>
                    <div className="fin-row-value">{p.completionDate.toLocaleDateString('de-DE')}</div>
                    <div style={{ fontSize: '12px', color: 'var(--muted-2)' }}>{Math.ceil(p.monthsNeeded)} Monate</div>
                  </>
                ) : (
                  <div className="fin-row-value neg" style={{ fontSize: '13px' }}>kein Tempo im Zeitraum</div>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      <Panel id="assumptions" title="Annahmen für die Zeit nach dem Abschluss" badge={assumptions.salary_after_education ? `€${assumptions.salary_after_education}/Jahr` : undefined}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
          <div className="form-group"><label>Jahresgehalt danach (€)</label><input type="number" step="0.01" value={assumptions.salary_after_education} onChange={(e) => setAssumptions({ ...assumptions, salary_after_education: parseFloat(e.target.value) || 0 })} /></div>
          <div className="form-group"><label>Anfangskapital (€)</label><input type="number" step="0.01" value={assumptions.initial_capital} onChange={(e) => setAssumptions({ ...assumptions, initial_capital: parseFloat(e.target.value) || 0 })} /></div>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontWeight: '500', color: 'var(--text)' }}>
          <input type="checkbox" checked={assumptions.take_credit} onChange={(e) => setAssumptions({ ...assumptions, take_credit: e.target.checked })} style={{ margin: 0 }} />
          Kredit aufnehmen
        </label>
        {assumptions.take_credit && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px' }}>
            <div className="form-group" style={{ marginBottom: 0 }}><label style={{ fontSize: '12px' }}>Summe (€)</label><input type="number" step="0.01" value={assumptions.credit_amount} onChange={(e) => setAssumptions({ ...assumptions, credit_amount: parseFloat(e.target.value) || 0 })} /></div>
            <div className="form-group" style={{ marginBottom: 0 }}><label style={{ fontSize: '12px' }}>Zins (%)</label><input type="number" step="0.01" value={assumptions.credit_rate} onChange={(e) => setAssumptions({ ...assumptions, credit_rate: parseFloat(e.target.value) || 0 })} /></div>
            <div className="form-group" style={{ marginBottom: 0 }}><label style={{ fontSize: '12px' }}>Monate</label><input type="number" value={assumptions.credit_runtime} onChange={(e) => setAssumptions({ ...assumptions, credit_runtime: parseInt(e.target.value) || 0 })} /></div>
          </div>
        )}
      </Panel>

      <div className="content-card" style={{ padding: '32px', marginTop: '20px' }}>
        <h2 style={{ fontSize: '20px', color: 'var(--text)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <TrendingUp size={18} /> Finanzielle Entwicklung (Netto, monatlich)
        </h2>
        <p style={{ margin: '0 0 20px 0', fontSize: '13px', color: 'var(--muted)' }}>
          Durchgezogen: Ist-Daten der letzten {trendMonths} Monate. Gestrichelt: Prognose bei gleichem Tempo (Ø €{avgNetMonthly.toFixed(0)}/Monat), ab Abschluss mit dem hinterlegten Gehalt danach.
        </p>
        <ResponsiveContainer width="100%" height={360}>
          <LineChart data={chartRows}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
            <XAxis dataKey="label" stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} />
            <YAxis stroke="#94a3b8" fontSize={12} tickLine={false} axisLine={false} tickFormatter={(value) => `€${value}`} />
            <Tooltip contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)' }} formatter={(value: number) => value != null ? `€${value.toFixed(2)}` : '–'} />
            <Legend iconType="circle" wrapperStyle={{ fontSize: '14px', marginTop: '20px' }} />
            <Line type="monotone" dataKey="historyNet" stroke="#3b82f6" strokeWidth={3} name="Ist" dot={false} connectNulls />
            <Line type="monotone" dataKey="projectionNet" stroke="#3b82f6" strokeWidth={2} strokeDasharray="6 5" name="Prognose" dot={false} connectNulls />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
