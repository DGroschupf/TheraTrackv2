import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supervisorService } from '../services/api'
import { Plus, Trash2, Save, ArrowLeft, UserCog } from 'lucide-react'
import './SessionWorkspace.css'

interface Supervisor {
  id: number; name: string; cost_per_hour: number
  notes: string | null; is_active: boolean; session_count: number
}

export default function SupervisorManager() {
  const [rows, setRows] = useState<Supervisor[]>([])
  const [loading, setLoading] = useState(true)
  const [name, setName] = useState('')
  const [cost, setCost] = useState('')
  const [notes, setNotes] = useState('')

  const reload = async () => {
    const { data } = await supervisorService.list()
    setRows(data); setLoading(false)
  }
  useEffect(() => { reload() }, [])

  const add = async () => {
    if (!name.trim()) return
    await supervisorService.create({ name: name.trim(), cost_per_hour: parseFloat(cost) || 0, notes: notes.trim() || undefined })
    setName(''); setCost(''); setNotes('')
    reload()
  }

  const patch = async (s: Supervisor, data: Partial<Supervisor>) => {
    setRows(rs => rs.map(x => x.id === s.id ? { ...x, ...data } : x))
  }
  const saveRow = async (s: Supervisor) => {
    await supervisorService.update(s.id, { name: s.name, cost_per_hour: s.cost_per_hour, notes: s.notes || undefined, is_active: s.is_active })
    reload()
  }
  const del = async (s: Supervisor) => {
    if (!confirm(`„${s.name}“ löschen? Zugeordnete Sitzungen behalten ihre Kosten-Overrides.`)) return
    await supervisorService.delete(s.id)
    reload()
  }

  return (
    <div className="ws-wrap">
      <Link className="ws-back" to="/supervision"><ArrowLeft size={14} /> Zurück zur Supervision</Link>
      <div className="ws-head">
        <h1><UserCog size={20} style={{ verticalAlign: -3 }} /> Supervisor:innen</h1>
      </div>
      <p className="ws-sub">Kosten pro Stunde werden bei Supervisionssitzungen automatisch übernommen.</p>

      <div className="ws-card" style={{ marginBottom: 20 }}>
        <h3>Neue:n Supervisor:in hinzufügen</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 2fr auto', gap: 10, alignItems: 'center' }}>
          <input className="ws-input" placeholder="Name" value={name} onChange={e => setName(e.target.value)} />
          <input className="ws-input" placeholder="€ / Stunde" type="number" value={cost} onChange={e => setCost(e.target.value)} />
          <input className="ws-input" placeholder="Notizen (optional)" value={notes} onChange={e => setNotes(e.target.value)} />
          <button className="btn primary" onClick={add}><Plus size={14} /> Hinzufügen</button>
        </div>
      </div>

      {loading ? <div className="ws-loading">Lade…</div> : (
        <table className="list-table">
          <thead>
            <tr><th>Name</th><th>€ / Stunde</th><th>Notizen</th><th>Sitzungen</th><th></th></tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={5}><span className="prep-empty">Noch keine Supervisor:innen.</span></td></tr>}
            {rows.map(s => (
              <tr key={s.id}>
                <td><input className="ws-input" value={s.name} onChange={e => patch(s, { name: e.target.value })} /></td>
                <td><input className="ws-input" type="number" style={{ width: 100 }} value={s.cost_per_hour}
                  onChange={e => patch(s, { cost_per_hour: parseFloat(e.target.value) || 0 })} /></td>
                <td><input className="ws-input" value={s.notes || ''} onChange={e => patch(s, { notes: e.target.value })} /></td>
                <td>{s.session_count}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <button className="btn sm" onClick={() => saveRow(s)}><Save size={12} /></button>{' '}
                  <button className="btn sm danger" onClick={() => del(s)}><Trash2 size={12} /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
