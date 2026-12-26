import { useEffect, useState } from 'react'
import { financeService } from '../services/api'
import { BarChart3, Briefcase, Settings, Banknote, Landmark, Plus, Pencil, Trash2, TrendingDown, ChevronRight, X, CalendarDays, CalendarRange, PiggyBank } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import './Page.css'

type Period = 'monthly' | 'yearly'

const MONTH_NAMES = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']
const monthLabel = (year: number, month: number) => `${MONTH_NAMES[month - 1]} ${String(year).slice(2)}`

export default function Finances() {
  const [incomeSummary, setIncomeSummary] = useState<any>(null)
  const [expenses, setExpenses] = useState<any>(null)
  const [_taxSettings, setTaxSettings] = useState<any>(null)
  const [taxCalculation, setTaxCalculation] = useState<any>(null)
  const [sidejobs, setSidejobs] = useState<any[]>([])
  const [states, setStates] = useState<any[]>([])
  const [insuranceFunds, setInsuranceFunds] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [showSidejobForm, setShowSidejobForm] = useState(false)
  const [editingSidejob, setEditingSidejob] = useState<any>(null)
  const [activeTab, setActiveTab] = useState<'overview' | 'sidejobs' | 'settings'>('overview')
  const [period, setPeriod] = useState<Period>('monthly')
  const [openSection, setOpenSection] = useState<string | null>('income')
  const [monthlyData, setMonthlyData] = useState<any[]>([])
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null)

  const [expenseForm, setExpenseForm] = useState({
    rent_costs: 0,
    utilities_costs: 0,
    internet_costs: 0,
    phone_costs: 0,
    health_insurance_costs: 0,
    other_costs: 0,
    rough_estimate: 0
  })

  const [sidejobForm, setSidejobForm] = useState({
    job_name: '',
    description: '',
    hours_per_week: 0,
    hourly_rate: 0,
    monthly_income: 0
  })

  const [taxForm, setTaxForm] = useState({
    country_state_id: null as number | null,
    tax_class_id: null as number | null,
    health_insurance_fund_id: null as number | null,
    number_of_children: 0,
    is_in_church: false,
    is_married_jointly_assessed: false,
    is_rv_mandatory_self_employed: false,
    is_av_voluntary_self_employed: false
  })

  useEffect(() => {
    loadData()
  }, [])

  const loadData = async () => {
    try {
      const [
        incomeRes,
        expensesRes,
        taxRes,
        sidejobsRes,
        statesRes,
        fundsRes,
        monthlyRes
      ] = await Promise.all([
        financeService.getIncomeSummary(),
        financeService.getExpenses(),
        financeService.getTaxSettings(),
        financeService.getSidejobs(),
        financeService.getStates(),
        financeService.getInsuranceFunds(),
        financeService.getMonthlyBreakdown(12)
      ])
      setIncomeSummary(incomeRes.data)
      setExpenses(expensesRes.data)
      setTaxSettings(taxRes.data)
      setSidejobs(sidejobsRes.data)
      setStates(statesRes.data)
      setInsuranceFunds(fundsRes.data)
      setMonthlyData(monthlyRes.data?.months || [])

      if (taxRes.data) {
        setTaxForm({
          country_state_id: taxRes.data.country_state_id,
          tax_class_id: taxRes.data.tax_class_id,
          health_insurance_fund_id: taxRes.data.health_insurance_fund_id,
          number_of_children: taxRes.data.number_of_children || 0,
          is_in_church: taxRes.data.is_in_church || false,
          is_married_jointly_assessed: taxRes.data.is_married_jointly_assessed || false,
          is_rv_mandatory_self_employed: taxRes.data.is_rv_mandatory_self_employed || false,
          is_av_voluntary_self_employed: taxRes.data.is_av_voluntary_self_employed || false
        })
      }

      if (expensesRes.data) {
        setExpenseForm({
          rent_costs: expensesRes.data.rent_costs || 0,
          utilities_costs: expensesRes.data.utilities_costs || 0,
          internet_costs: expensesRes.data.internet_costs || 0,
          phone_costs: expensesRes.data.phone_costs || 0,
          health_insurance_costs: expensesRes.data.health_insurance_costs || 0,
          other_costs: expensesRes.data.other_costs || 0,
          rough_estimate: expensesRes.data.rough_estimate || 0
        })
      }

      // Calculate taxes
      if (incomeRes.data) {
        calculateTaxes(incomeRes.data.total_annual)
      }
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const calculateTaxes = async (grossIncome: number) => {
    try {
      const response = await financeService.calculateTaxes(grossIncome)
      setTaxCalculation(response.data)
    } catch (error) {
      console.error('Failed to calculate taxes:', error)
    }
  }

  const handleSaveExpenses = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await financeService.updateExpenses(expenseForm)
      alert('Ausgaben gespeichert')
      loadData()
    } catch (error) {
      alert('Fehler beim Speichern')
    }
  }

  const handleSaveSidejob = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      if (editingSidejob) {
        // TODO: Implement update
        alert('Nebenjob aktualisiert (Update API noch nicht implementiert)')
      } else {
        await financeService.createSidejob(sidejobForm)
        alert('Nebenjob hinzugefügt')
        setShowSidejobForm(false)
      }
      loadData()
    } catch (error) {
      alert('Fehler beim Speichern')
    }
  }

  const handleDeleteSidejob = async (id: number) => {
    if (!confirm('Nebenjob wirklich löschen?')) return
    try {
      await financeService.deleteSidejob(id)
      loadData()
    } catch (error) {
      alert('Fehler beim Löschen')
    }
  }

  const handleSaveTaxSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await financeService.updateTaxSettings(taxForm)
      alert('Steuereinstellungen gespeichert')
      if (incomeSummary) {
        calculateTaxes(incomeSummary.total_annual)
      }
      loadData()
    } catch (error) {
      alert('Fehler beim Speichern')
    }
  }

  if (loading) return <div className="loading">Lade Daten...</div>

  // Everything below is normalized to a MONTHLY basis first, then scaled by
  // the period multiplier at render time so monthly/yearly stays consistent.
  const totalExpensesMonthly = expenses ? (
    (expenses.rent_costs || 0) +
    (expenses.utilities_costs || 0) +
    (expenses.internet_costs || 0) +
    (expenses.phone_costs || 0) +
    (expenses.health_insurance_costs || 0) +
    (expenses.other_costs || 0) +
    (expenses.rough_estimate || 0)
  ) : 0

  // taxCalculation is computed from total_annual, so its figures are annual — normalize to monthly.
  const incomeTaxMonthly = (taxCalculation?.income_tax || 0) / 12
  const healthInsMonthly = (taxCalculation?.social_insurance?.health || 0) / 12
  const pensionMonthly = (taxCalculation?.social_insurance?.pension || 0) / 12
  const churchSoliMonthly = ((taxCalculation?.solidarity_surcharge || 0) + (taxCalculation?.church_tax || 0)) / 12
  const totalTaxesMonthly = (taxCalculation?.total_taxes || 0) / 12

  const selectedMonthData = selectedMonth ? monthlyData.find(m => m.label === selectedMonth) : null

  // Picking a single month pins the view to that one month — a "per year"
  // projection of a single month's actuals would be misleading.
  const effectivePeriod: Period = selectedMonth ? 'monthly' : period
  const grossIncomeMonthly = selectedMonthData
    ? (selectedMonthData.therapy_income || 0) + (selectedMonthData.sidejob_income || 0)
    : (incomeSummary?.therapy_income_monthly || 0) + (incomeSummary?.sidejob_income_monthly || 0)
  const sessionCostsMonthly = selectedMonthData ? (selectedMonthData.session_costs || 0) : (incomeSummary?.session_costs_monthly || 0)
  const netIncomeMonthly = grossIncomeMonthly - sessionCostsMonthly - totalExpensesMonthly - totalTaxesMonthly

  const M = effectivePeriod === 'yearly' ? 12 : 1
  const v = (monthly: number) => monthly * M
  const fmt = (monthly: number) => `€${v(monthly).toFixed(2)}`
  const periodHint = selectedMonthData
    ? `${MONTH_NAMES[selectedMonthData.month - 1]} ${selectedMonthData.year}`
    : (effectivePeriod === 'yearly' ? 'Pro Jahr' : 'Pro Monat (Durchschnitt)')

  const revenueRows: Array<{ code: string, name: string, value: number }> = selectedMonthData
    ? Object.entries(selectedMonthData.by_type_revenue || {}).map(([code, r]: [string, any]) => ({
        code, name: r.name, value: r.value || 0
      }))
    : incomeSummary?.session_type_revenue
      ? Object.entries(incomeSummary.session_type_revenue).map(([code, r]: [string, any]) => ({
          code, name: r.name, value: r.monthly_avg || 0
        }))
      : []
  const costRows: Array<{ code: string, name: string, value: number }> = selectedMonthData
    ? Object.entries(selectedMonthData.by_type_costs || {}).map(([code, r]: [string, any]) => ({
        code, name: r.name, value: r.value || 0
      }))
    : incomeSummary?.session_type_costs
      ? Object.entries(incomeSummary.session_type_costs).map(([code, r]: [string, any]) => ({
          code, name: r.name, value: r.monthly_avg || 0
        })).filter(r => r.value > 0)
      : []

  const chartData = monthlyData.map(m => ({
    label: monthLabel(m.year, m.month),
    key: m.label,
    Einnahmen: (m.therapy_income || 0) + (m.sidejob_income || 0),
    Kosten: m.session_costs || 0
  }))

  // Quarterly payout report — groups the rolling 12-month actuals into calendar
  // quarters. Session costs are known per month; fixed expenses and taxes are
  // not tracked historically, so they're estimated by applying the CURRENT
  // monthly expense total and the current effective tax rate to each quarter's
  // actual gross income. This is an estimate, not a reconstruction of the past.
  const euroFmt = (n: number) => `€${n.toFixed(2)}`
  const grossAnnual = incomeSummary?.total_annual || 0
  const effectiveTaxRate = grossAnnual > 0 ? (taxCalculation?.total_taxes || 0) / grossAnnual : 0
  const reserveRateOfIncome = grossIncomeMonthly > 0 ? (totalTaxesMonthly + totalExpensesMonthly) / grossIncomeMonthly : 0

  const quarterOf = (month: number) => Math.floor((month - 1) / 3) + 1
  const quarterMap = new Map<string, { key: string, year: number, quarter: number, months: number, grossIncome: number, sessionCosts: number }>()
  monthlyData.forEach(m => {
    const q = quarterOf(m.month)
    const key = `${m.year}-Q${q}`
    const entry = quarterMap.get(key) || { key, year: m.year, quarter: q, months: 0, grossIncome: 0, sessionCosts: 0 }
    entry.months += 1
    entry.grossIncome += (m.therapy_income || 0) + (m.sidejob_income || 0)
    entry.sessionCosts += (m.session_costs || 0)
    quarterMap.set(key, entry)
  })
  const quarterRows = Array.from(quarterMap.values())
    .sort((a, b) => a.year - b.year || a.quarter - b.quarter)
    .map(q => {
      const fixedExpenses = totalExpensesMonthly * q.months
      const taxes = q.grossIncome * effectiveTaxRate
      const setAside = fixedExpenses + taxes
      const payout = q.grossIncome - q.sessionCosts - setAside
      return { ...q, fixedExpenses, taxes, setAside, payout }
    })

  const TabButton = ({ tab, label, icon }: { tab: 'overview' | 'sidejobs' | 'settings', label: string, icon: React.ReactNode }) => (
    <button
      className={`ws-tab ${activeTab === tab ? 'active' : ''}`}
      onClick={() => setActiveTab(tab)}
    >
      {icon} {label}
    </button>
  )

  const Section = ({ id, title, icon, total, totalTone, children }: {
    id: string, title: string, icon: React.ReactNode, total: string, totalTone?: 'pos' | 'neg', children: React.ReactNode
  }) => {
    const open = openSection === id
    return (
      <div className={`fin-section ${open ? 'open' : ''}`}>
        <button className="fin-section-header" onClick={() => setOpenSection(open ? null : id)}>
          <span className="fin-section-title">{icon} {title}</span>
          <span className="fin-section-right">
            <span className={`fin-section-total ${totalTone || ''}`}>{total}</span>
            <span className="fin-section-chevron"><ChevronRight size={16} /></span>
          </span>
        </button>
        {open && <div className="fin-section-body">{children}</div>}
      </div>
    )
  }

  const Row = ({ label, value, tone }: { label: string, value: number, tone?: 'pos' | 'neg' }) => (
    <div className="fin-row">
      <span className="fin-row-label">{label}</span>
      <span className={`fin-row-value ${tone || ''}`}>{tone === 'neg' ? '- ' : ''}{fmt(Math.abs(value))}</span>
    </div>
  )

  return (
    <div className="page">
      <div className="ws-head">
        <h1>Finanzen & Nebenjobs</h1>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
        <div className="ws-tabs" style={{ marginBottom: activeTab === 'overview' ? undefined : '20px' }}>
          <TabButton tab="overview" label="Übersicht" icon={<BarChart3 size={15} />} />
          <TabButton tab="sidejobs" label="Nebenjobs" icon={<Briefcase size={15} />} />
          <TabButton tab="settings" label="Ausgaben & Steuern" icon={<Settings size={15} />} />
        </div>

        {activeTab === 'overview' && (
          selectedMonth ? (
            <button className="fin-month-chip" style={{ marginBottom: '20px' }} onClick={() => setSelectedMonth(null)}>
              <CalendarDays size={13} /> {periodHint} <X size={13} />
            </button>
          ) : (
            <div className="period-toggle" style={{ marginBottom: '20px' }}>
              <button className={period === 'monthly' ? 'active' : ''} onClick={() => setPeriod('monthly')}>Monatlich</button>
              <button className={period === 'yearly' ? 'active' : ''} onClick={() => setPeriod('yearly')}>Jährlich</button>
            </div>
          )
        )}
      </div>

      {activeTab === 'overview' && (
        <div style={{ animation: 'fadeIn 0.3s ease-out' }}>
          {/* Monthly chart + headline numbers in one card, not two */}
          <div className="content-card fin-chart-card">
            {chartData.length > 0 && (
              <>
                <div className="fin-chart-head">
                  <h2><CalendarDays size={16} /> Letzte 12 Monate</h2>
                  <span className="fin-chart-hint">Monat anklicken für Details</span>
                </div>
                <div className="fin-chart-wrap">
                  <ResponsiveContainer width="100%" height={170}>
                    <BarChart
                      data={chartData}
                      barGap={4}
                      onClick={(e: any) => {
                        const key = e?.activePayload?.[0]?.payload?.key
                        if (key) setSelectedMonth(prev => prev === key ? null : key)
                      }}
                    >
                      <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--border)" />
                      <XAxis dataKey="label" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                      <YAxis tick={{ fontSize: 11 }} width={48} axisLine={false} tickLine={false} />
                      <Tooltip formatter={(val: number) => [`€${val.toFixed(2)}`, undefined]} />
                      <Bar dataKey="Einnahmen" radius={[3, 3, 0, 0]}>
                        {chartData.map(entry => (
                          <Cell key={entry.key} fill={entry.key === selectedMonth ? 'var(--success)' : 'var(--success-soft)'} />
                        ))}
                      </Bar>
                      <Bar dataKey="Kosten" radius={[3, 3, 0, 0]}>
                        {chartData.map(entry => (
                          <Cell key={entry.key} fill={entry.key === selectedMonth ? 'var(--danger)' : 'var(--danger-soft)'} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </>
            )}

            <div className="fin-kpi-row">
              <div className="kpi">
                <div className="label">Gesamt Einkommen</div>
                <div className="value good">{fmt(grossIncomeMonthly)}</div>
                <div className="hint">{periodHint}</div>
              </div>
              <div className="kpi">
                <div className="label">Kosten, Ausgaben & Steuern</div>
                <div className="value bad">{fmt(sessionCostsMonthly + totalExpensesMonthly + totalTaxesMonthly)}</div>
                <div className="hint">Sitzungskosten, feste Ausgaben & Steuern</div>
              </div>
              <div className="kpi">
                <div className="label">Netto</div>
                <div className="value accent">{fmt(netIncomeMonthly)}</div>
                <div className="hint">Verfügbares Einkommen</div>
              </div>
            </div>
          </div>

          {/* Separable, collapsible categories — one open at a time to avoid overload */}
          <div className="fin-accordion">
            <Section id="income" title="Einnahmen" icon={<Banknote size={16} />} total={fmt(grossIncomeMonthly)} totalTone="pos">
              {revenueRows.length === 0 && <div className="fin-empty">Keine Einnahmen erfasst.</div>}
              {revenueRows.map(r => <Row key={r.code} label={r.name} value={r.value} />)}
              <Row label="Nebenjobs" value={selectedMonthData ? (selectedMonthData.sidejob_income || 0) : (incomeSummary?.sidejob_income_monthly || 0)} />
            </Section>

            <Section id="costs" title="Sitzungskosten" icon={<TrendingDown size={16} />} total={fmt(sessionCostsMonthly)} totalTone="neg">
              {costRows.length === 0 && <div className="fin-empty">Keine Sitzungskosten (z. B. Supervision, Selbsterfahrung) erfasst.</div>}
              {costRows.map(r => <Row key={r.code} label={r.name} value={r.value} tone="neg" />)}
            </Section>

            <Section id="expenses" title="Feste Ausgaben" icon={<Settings size={16} />} total={fmt(totalExpensesMonthly)} totalTone="neg">
              <Row label="Miete" value={expenses?.rent_costs || 0} tone="neg" />
              <Row label="Nebenkosten" value={expenses?.utilities_costs || 0} tone="neg" />
              <Row label="Internet" value={expenses?.internet_costs || 0} tone="neg" />
              <Row label="Telefon" value={expenses?.phone_costs || 0} tone="neg" />
              <Row label="Krankenversicherung" value={expenses?.health_insurance_costs || 0} tone="neg" />
              <Row label="Lebenshaltung" value={expenses?.rough_estimate || 0} tone="neg" />
              <Row label="Sonstige Kosten" value={expenses?.other_costs || 0} tone="neg" />
            </Section>

            {taxCalculation && (
              <Section id="taxes" title="Steuern" icon={<Landmark size={16} />} total={fmt(totalTaxesMonthly)} totalTone="neg">
                <Row label="Einkommensteuer" value={incomeTaxMonthly} tone="neg" />
                <Row label="Krankenversicherung" value={healthInsMonthly} tone="neg" />
                <Row label="Rentenversicherung" value={pensionMonthly} tone="neg" />
                <Row label="Kirchensteuer & Soli" value={churchSoliMonthly} tone="neg" />
              </Section>
            )}
          </div>

          {/* Quarterly payout report + set-aside guide — one card, two related reports */}
          <div className="content-card fin-quarter-card">
            {quarterRows.length > 0 && (
              <>
                <div className="fin-chart-head">
                  <h2><CalendarRange size={16} /> Quartalsauszahlung</h2>
                  <span className="fin-chart-hint">Fixkosten & Steuern zu aktuellen Sätzen geschätzt</span>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table className="data-table" style={{ width: '100%' }}>
                    <thead>
                      <tr>
                        <th>Quartal</th>
                        <th>Einnahmen</th>
                        <th>Sitzungskosten</th>
                        <th>Rücklage (Fixkosten & Steuern)</th>
                        <th>Auszahlung</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quarterRows.map(q => (
                        <tr key={q.key}>
                          <td>Q{q.quarter} {q.year}{q.months < 3 ? ` (${q.months} Mon.)` : ''}</td>
                          <td style={{ color: 'var(--success-text)' }}>{euroFmt(q.grossIncome)}</td>
                          <td>- {euroFmt(q.sessionCosts)}</td>
                          <td>- {euroFmt(q.setAside)}</td>
                          <td style={{ fontWeight: 600 }}>{euroFmt(q.payout)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <div className={quarterRows.length > 0 ? 'fin-subsection' : undefined}>
              <div className="fin-chart-head">
                <h2><PiggyBank size={16} /> Rücklagen-Guide</h2>
                <span className="fin-chart-hint">Basierend auf aktuellen Steuer- & Ausgabendaten</span>
              </div>
              <div className="fin-kpi-row" style={{ borderTop: 'none', marginTop: 0, paddingTop: 0 }}>
                <div className="kpi">
                  <div className="label">Effektiver Steuersatz</div>
                  <div className="value bad">{(effectiveTaxRate * 100).toFixed(1)}%</div>
                  <div className="hint">vom Bruttoeinkommen (Jahr)</div>
                </div>
                <div className="kpi">
                  <div className="label">Gesamt-Rücklagenquote</div>
                  <div className="value bad">{(reserveRateOfIncome * 100).toFixed(1)}%</div>
                  <div className="hint">Steuern + feste Ausgaben, vom aktuellen Monatseinkommen</div>
                </div>
                <div className="kpi">
                  <div className="label">Empfohlene Rücklage / Monat</div>
                  <div className="value accent">{euroFmt(grossIncomeMonthly * reserveRateOfIncome)}</div>
                  <div className="hint">zurücklegen, nicht ausgeben</div>
                </div>
                <div className="kpi">
                  <div className="label">Empfohlene Rücklage / Quartal</div>
                  <div className="value accent">{euroFmt(grossIncomeMonthly * reserveRateOfIncome * 3)}</div>
                  <div className="hint">Puffer für Steuervorauszahlungen</div>
                </div>
              </div>
              <div className="fin-empty" style={{ marginTop: '12px' }}>
                Faustregel: von jeder eingehenden Zahlung direkt {(reserveRateOfIncome * 100).toFixed(0)}% auf ein separates Rücklagenkonto überweisen, statt am Quartalsende alles auf einmal aufbringen zu müssen.
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'sidejobs' && (
        <div style={{ animation: 'fadeIn 0.3s ease-out' }}>
          <div className="content-card">
            <div className="page-header" style={{ marginBottom: '20px' }}>
              <h2 style={{ margin: 0 }}>Nebenjobs Verwalten</h2>
              <button
                className="btn-primary"
                onClick={() => {
                  setShowSidejobForm(true)
                  setEditingSidejob(null)
                  setSidejobForm({
                    job_name: '', description: '', hours_per_week: 0, hourly_rate: 0, monthly_income: 0
                  })
                }}
              >
                <Plus size={15} /> Neuer Nebenjob
              </button>
            </div>

            {showSidejobForm && (
              <form onSubmit={handleSaveSidejob} className="sidejob-form">
                <h3 style={{ marginTop: 0, marginBottom: '20px', color: 'var(--text-2)' }}>
                  {editingSidejob ? 'Nebenjob bearbeiten' : 'Neuen Nebenjob anlegen'}
                </h3>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Job Name *</label>
                    <input type="text" value={sidejobForm.job_name} onChange={(e) => setSidejobForm({ ...sidejobForm, job_name: e.target.value })} required />
                  </div>
                  <div className="form-group">
                    <label>Beschreibung</label>
                    <input type="text" value={sidejobForm.description} onChange={(e) => setSidejobForm({ ...sidejobForm, description: e.target.value })} />
                  </div>
                  <div className="form-group">
                    <label>Stunden pro Woche</label>
                    <input type="number" step="0.1" value={sidejobForm.hours_per_week} onChange={(e) => setSidejobForm({ ...sidejobForm, hours_per_week: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Stundenlohn (€)</label>
                    <input type="number" step="0.01" value={sidejobForm.hourly_rate} onChange={(e) => setSidejobForm({ ...sidejobForm, hourly_rate: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Pauschales Monatsgehalt (€)</label>
                    <input type="number" step="0.01" value={sidejobForm.monthly_income} onChange={(e) => setSidejobForm({ ...sidejobForm, monthly_income: parseFloat(e.target.value) })} />
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '12px', marginTop: '24px' }}>
                  <button type="submit" className="btn-primary">
                    {editingSidejob ? 'Aktualisieren' : 'Speichern'}
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => { setShowSidejobForm(false); setEditingSidejob(null) }}>
                    Abbrechen
                  </button>
                </div>
              </form>
            )}

            {sidejobs.length === 0 ? (
              <div className="fin-empty">Keine Nebenjobs vorhanden. Füge einen hinzu, um deine Einnahmen zu tracken.</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Stunden/Woche</th>
                      <th>Stundenlohn</th>
                      <th>Monatliches Einkommen</th>
                      <th style={{ textAlign: 'right' }}>Aktionen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sidejobs.map((job) => (
                      <tr key={job.id}>
                        <td style={{ fontWeight: 500 }}>{job.job_name || job.name}</td>
                        <td>{job.hours_per_week}h</td>
                        <td>{job.hourly_rate ? `€${job.hourly_rate.toFixed(2)}` : '-'}</td>
                        <td style={{ fontWeight: 500 }}>{job.monthly_income ? `€${job.monthly_income.toFixed(2)}` : '-'}</td>
                        <td style={{ textAlign: 'right' }}>
                          <button className="btn icon" style={{ marginRight: '8px' }} onClick={() => {
                            setEditingSidejob(job)
                            setSidejobForm({
                              job_name: job.job_name || job.name || '', description: job.description || '',
                              hours_per_week: job.hours_per_week, hourly_rate: job.hourly_rate || 0, monthly_income: job.monthly_income || 0
                            })
                            setShowSidejobForm(true)
                          }}><Pencil size={14} /></button>
                          <button className="btn icon" onClick={() => handleDeleteSidejob(job.id)}><Trash2 size={14} /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'settings' && (
        <div style={{ animation: 'fadeIn 0.3s ease-out' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px' }}>
            <div className="content-card">
              <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <TrendingDown size={16} /> Feste Ausgaben (Monatlich)
              </h2>
              <form onSubmit={handleSaveExpenses}>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Miete (€)</label>
                    <input type="number" step="0.01" value={expenseForm.rent_costs} onChange={(e) => setExpenseForm({ ...expenseForm, rent_costs: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Nebenkosten (€)</label>
                    <input type="number" step="0.01" value={expenseForm.utilities_costs} onChange={(e) => setExpenseForm({ ...expenseForm, utilities_costs: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Internet (€)</label>
                    <input type="number" step="0.01" value={expenseForm.internet_costs} onChange={(e) => setExpenseForm({ ...expenseForm, internet_costs: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Telefon (€)</label>
                    <input type="number" step="0.01" value={expenseForm.phone_costs} onChange={(e) => setExpenseForm({ ...expenseForm, phone_costs: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Krankenversicherung (€)</label>
                    <input type="number" step="0.01" value={expenseForm.health_insurance_costs} onChange={(e) => setExpenseForm({ ...expenseForm, health_insurance_costs: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group">
                    <label>Lebenshaltung (€)</label>
                    <input type="number" step="0.01" value={expenseForm.rough_estimate} onChange={(e) => setExpenseForm({ ...expenseForm, rough_estimate: parseFloat(e.target.value) })} />
                  </div>
                  <div className="form-group" style={{ gridColumn: '1 / -1' }}>
                    <label>Sonstige Kosten (€)</label>
                    <input type="number" step="0.01" value={expenseForm.other_costs} onChange={(e) => setExpenseForm({ ...expenseForm, other_costs: parseFloat(e.target.value) })} />
                  </div>
                </div>
                <button style={{ width: '100%', justifyContent: 'center' }} type="submit" className="btn primary">Ausgaben Speichern</button>
              </form>
            </div>

            <div className="content-card">
              <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Landmark size={16} /> Steuerliche Situation
              </h2>
              <form onSubmit={handleSaveTaxSettings}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <div className="form-group">
                    <label>Bundesland</label>
                    <select value={taxForm.country_state_id || ''} onChange={(e) => setTaxForm({ ...taxForm, country_state_id: e.target.value ? parseInt(e.target.value) : null })}>
                      <option value="">Auswählen...</option>
                      {states.map(state => <option key={state.id} value={state.id}>{state.name}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Steuerklasse</label>
                    <select value={taxForm.tax_class_id || ''} onChange={(e) => setTaxForm({ ...taxForm, tax_class_id: e.target.value ? parseInt(e.target.value) : null })}>
                      <option value="">Auswählen...</option>
                      <option value="1">1 - Ledig, verwitwet, geschieden</option>
                      <option value="2">2 - Alleinerziehend</option>
                      <option value="3">3 - Verheiratet (höheres Einkommen)</option>
                      <option value="4">4 - Verheiratet (gleiches Einkommen)</option>
                      <option value="5">5 - Verheiratet (niedrigeres Einkommen)</option>
                      <option value="6">6 - Zweitjob</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Krankenkasse</label>
                    <select value={taxForm.health_insurance_fund_id || ''} onChange={(e) => setTaxForm({ ...taxForm, health_insurance_fund_id: e.target.value ? parseInt(e.target.value) : null })}>
                      <option value="">Auswählen...</option>
                      {insuranceFunds.map(fund => <option key={fund.id} value={fund.id}>{fund.name}</option>)}
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Anzahl Kinder</label>
                    <input type="number" value={taxForm.number_of_children} onChange={(e) => setTaxForm({ ...taxForm, number_of_children: parseInt(e.target.value) })} />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border)' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', margin: 0, fontSize: '13px', color: 'var(--text-3)' }}>
                      <input type="checkbox" checked={taxForm.is_in_church} onChange={(e) => setTaxForm({ ...taxForm, is_in_church: e.target.checked })} style={{ width: 'auto', margin: 0 }} />
                      Kirchenmitglied
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', margin: 0, fontSize: '13px', color: 'var(--text-3)' }}>
                      <input type="checkbox" checked={taxForm.is_married_jointly_assessed} onChange={(e) => setTaxForm({ ...taxForm, is_married_jointly_assessed: e.target.checked })} style={{ width: 'auto', margin: 0 }} />
                      Verheiratet & zusammenveranlagt
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', margin: 0, fontSize: '13px', color: 'var(--text-3)' }}>
                      <input type="checkbox" checked={taxForm.is_rv_mandatory_self_employed} onChange={(e) => setTaxForm({ ...taxForm, is_rv_mandatory_self_employed: e.target.checked })} style={{ width: 'auto', margin: 0 }} />
                      RV-pflichtig als Selbstständige/r
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', margin: 0, fontSize: '13px', color: 'var(--text-3)' }}>
                      <input type="checkbox" checked={taxForm.is_av_voluntary_self_employed} onChange={(e) => setTaxForm({ ...taxForm, is_av_voluntary_self_employed: e.target.checked })} style={{ width: 'auto', margin: 0 }} />
                      Freiwillig in Arbeitslosenversicherung
                    </label>
                  </div>
                </div>
                <button style={{ marginTop: '20px', width: '100%', justifyContent: 'center' }} type="submit" className="btn primary">Steuerdaten Speichern</button>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
