import { useEffect, useState } from 'react'
import { educationService } from '../services/api'
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts'
import { Plus, Download, Target, X } from 'lucide-react'
import './Page.css'

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#f43f5e', '#6366f1', '#14b8a6', '#8b5cf6']

export default function EducationProgress() {
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)
  const [showAdjustmentForm, setShowAdjustmentForm] = useState(false)
  const [adjustmentData, setAdjustmentData] = useState({ category: '', hours: 0, notes: '' })

  useEffect(() => {
    loadData()
  }, [])

  const loadData = async () => {
    try {
      const response = await educationService.getProgress()
      setData(response.data)
    } catch (error) {
      console.error('Failed to load data:', error)
    } finally {
      setLoading(false)
    }
  }

  const handleExport = () => {
    if (!data) return

    const csv = [
      ['Kategorie', 'Abgeschlossen', 'Erforderlich', 'Verbleibend'],
      ...Object.entries(data.remaining || {}).map(([key, value]: [string, any]) => {
        const category = categories.find(c => c.key === key)
        if (!category) return null
        return [
          category.name,
          category.completed.toFixed(1),
          category.required.toFixed(1),
          value.toFixed(1)
        ]
      }).filter((row): row is string[] => row !== null)
    ].map(row => row.join(',')).join('\n')

    const blob = new Blob([csv], { type: 'text/csv' })
    const url = window.URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'ausbildungsfortschritt.csv'
    a.click()
  }

  if (loading) return <div className="loading">Lade Daten...</div>
  if (!data) return <div className="error">Keine Daten verfügbar</div>

  const { progress: prog, settings } = data

  const categories = [
    {
      name: 'Einzel/Gruppen-Therapie',
      completed: prog.completed_hours_private_therapy || 0,
      required: settings.needed_hours_private_therapy || 0,
      key: 'private_therapy'
    },
    {
      name: 'PT1',
      completed: prog.completed_hours_pt1 || prog.pt1_hours_completed || 0,
      required: settings.needed_hours_pt1 || settings.pt1_hours_required || 0,
      key: 'pt1'
    },
    {
      name: 'PT2',
      completed: prog.completed_hours_pt2 || prog.pt2_hours_completed || 0,
      required: settings.needed_hours_pt2 || settings.pt2_hours_required || 0,
      key: 'pt2'
    },
    {
      name: 'Einzel-Supervision',
      completed: prog.completed_hours_single_supervision || 0,
      required: settings.needed_hours_single_supervision || 0,
      key: 'single_supervision'
    },
    {
      name: 'Gruppen-Supervision',
      completed: prog.completed_hours_group_supervision || 0,
      required: settings.needed_hours_group_supervision || 0,
      key: 'group_supervision'
    },
    {
      name: 'Selbsterfahrung',
      completed: prog.completed_hours_self_experience || prog.selbsterfahrung_hours_completed || 0,
      required: settings.needed_hours_self_experience || settings.selbsterfahrung_hours_required || 0,
      key: 'self_experience'
    },
    {
      name: 'Seminar-Theorie',
      completed: prog.completed_hours_seminars || prog.theory_hours_completed || 0,
      required: settings.needed_hours_seminars || settings.theory_hours_required || 0,
      key: 'seminars'
    },
  ]

  const selectedCategoryData = selectedCategory
    ? categories.find(c => c.key === selectedCategory)
    : null

  const totalCompleted = categories.reduce((sum, item) => sum + item.completed, 0)
  const totalRequired = categories.reduce((sum, item) => sum + item.required, 0)

  const displayCompleted = selectedCategoryData ? selectedCategoryData.completed : totalCompleted
  const displayRequired = selectedCategoryData ? selectedCategoryData.required : totalRequired

  return (
    <div className="page">
      <div className="page-header">
        <h1>Ausbildungsfortschritt</h1>
        <div className="header-actions">
          <button className="btn-success" onClick={() => setShowAdjustmentForm(!showAdjustmentForm)}>
            <Plus size={15} /> Manuelle Anpassung
          </button>
          <button className="btn-secondary" onClick={handleExport}>
            <Download size={15} /> Exportieren
          </button>
        </div>
      </div>

      <div className="filter-card" style={{ marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '16px', padding: '16px 20px' }}>
        <h2 style={{ fontSize: '15px', margin: 0, color: 'var(--text-3)', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Target size={16} /> Ansicht:
        </h2>
        <select
          value={selectedCategory || ''}
          onChange={(e) => setSelectedCategory(e.target.value || null)}
          style={{ padding: '8px 12px', fontSize: '14px', borderRadius: '8px', border: '1px solid #cbd5e1', outline: 'none', background: '#fff', minWidth: '220px', cursor: 'pointer' }}
        >
          <option value="">Alle Kategorien (Gesamt)</option>
          {categories.map(cat => (
            <option key={cat.key} value={cat.key}>{cat.name}</option>
          ))}
        </select>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <h3>{selectedCategory ? 'Erledigt' : 'Gesamt erledigt'}</h3>
          <div className="stat-value">{displayCompleted.toFixed(1)}h</div>
        </div>
        <div className="stat-card">
          <h3>{selectedCategory ? 'Benötigt' : 'Gesamt benötigt'}</h3>
          <div className="stat-value">{displayRequired.toFixed(1)}h</div>
        </div>
        <div className="stat-card">
          <h3>Fortschritt</h3>
          <div className="stat-value" style={{ color: displayRequired > 0 && displayCompleted >= displayRequired ? '#059669' : 'var(--accent)' }}>
            {displayRequired > 0 ? ((displayCompleted / displayRequired) * 100).toFixed(1) : 0}%
          </div>
        </div>
      </div>

      {showAdjustmentForm && (
        <div className="modal-backdrop" onClick={() => setShowAdjustmentForm(false)}>
          <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '600px', padding: '0', overflow: 'hidden' }}>
            <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Manuelle Anpassung hinzufügen</h2>
              <button
                onClick={() => setShowAdjustmentForm(false)}
                  className="btn icon"
              ><X size={16} /></button>
            </div>
            <div style={{ padding: '24px', background: 'var(--surface-2)' }}>
              <form id="adjustment-form" onSubmit={async (e) => {
                e.preventDefault()
                try {
                  await educationService.adjustProgress({
                    category: adjustmentData.category,
                    hours: adjustmentData.hours,
                    notes: adjustmentData.notes
                  })
                  alert('Anpassung hinzugefügt')
                  setShowAdjustmentForm(false)
                  setAdjustmentData({ category: '', hours: 0, notes: '' })
                  loadData()
                } catch (error) {
                  alert('Fehler beim Hinzufügen der Anpassung')
                }
              }}>
                <div className="form-grid">
                  <div className="form-group">
                    <label>Kategorie</label>
                    <select
                      value={adjustmentData.category}
                      onChange={(e) => setAdjustmentData({ ...adjustmentData, category: e.target.value })}
                      required
                    >
                      <option value="">Auswählen...</option>
                      {categories.map(cat => (
                        <option key={cat.key} value={cat.key}>{cat.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group">
                    <label>Stunden (negativ = reduzieren)</label>
                    <input
                      type="number"
                      step="0.1"
                      value={adjustmentData.hours}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value)
                        setAdjustmentData({ ...adjustmentData, hours: isNaN(v) ? 0 : v })
                      }}
                      placeholder="z.B. 5 oder -2.5"
                      required
                    />
                  </div>
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label>Notizen</label>
                  <textarea
                    value={adjustmentData.notes}
                    onChange={(e) => setAdjustmentData({ ...adjustmentData, notes: e.target.value })}
                    rows={3}
                  />
                </div>
              </form>
            </div>
            <div className="ws-modal-foot">
              <button className="btn" type="button" onClick={() => setShowAdjustmentForm(false)}>
                Abbrechen
              </button>
              <button className="btn primary" style={{ margin: 0 }} type="submit" form="adjustment-form">
                Hinzufügen
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="content-card">
        <h2 style={{ fontSize: '18px', marginBottom: '20px' }}>Details nach Kategorie</h2>
        <div className="donut-grid">
          {categories.map((cat, index) => {
            const progress = cat.required > 0 ? (cat.completed / cat.required) * 100 : 0
            const remaining = Math.max(0, cat.required - cat.completed)
            const donutData = [
              { name: 'Abgeschlossen', value: cat.completed },
              { name: 'Verbleibend', value: remaining }
            ]
            return (
              <div key={index} className="donut-card" style={{ background: 'white', border: '1px solid #e2e8f0', boxShadow: '0 2px 4px rgba(0,0,0,0.02)' }}>
                <h3 style={{ fontSize: '15px', color: 'var(--text-3)' }}>{cat.name}</h3>
                <ResponsiveContainer width="100%" height={160}>
                  <PieChart>
                    <Pie
                      data={donutData}
                      cx="50%"
                      cy="50%"
                      innerRadius={45}
                      outerRadius={70}
                      dataKey="value"
                      stroke="none"
                    >
                      {donutData.map((_, idx) => (
                        <Cell key={`cell-${idx}`} fill={idx === 0 ? COLORS[index % COLORS.length] : '#f1f5f9'} />
                      ))}
                    </Pie>
                    <Tooltip cursor={false} contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="donut-info" style={{ marginTop: '0' }}>
                  <div style={{ color: 'var(--muted)', fontSize: '13px' }}>{cat.completed.toFixed(1)}h von {cat.required.toFixed(1)}h</div>
                  <div className="donut-progress" style={{ color: COLORS[index % COLORS.length], fontSize: '18px' }}>{progress.toFixed(1)}%</div>
                </div>
              </div>
            )
          })}
        </div>
      </div>



      <div className="content-card">
        <h2 style={{ fontSize: '18px', marginBottom: '20px' }}>Übersicht (Balkendiagramm)</h2>
        <ResponsiveContainer width="100%" height={350}>
          <BarChart data={categories}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
            <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
            <YAxis axisLine={false} tickLine={false} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
            <Tooltip cursor={{ fill: 'var(--surface-2)' }} contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }} />
            <Legend wrapperStyle={{ paddingTop: '20px' }} />
            <Bar dataKey="completed" fill="#0ea5e9" name="Abgeschlossen" radius={[4, 4, 0, 0]} />
            <Bar dataKey="required" fill="#cbd5e1" name="Erforderlich" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}
