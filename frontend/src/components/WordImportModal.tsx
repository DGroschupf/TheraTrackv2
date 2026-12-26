import { useMemo, useRef, useState } from 'react'
import { patientService, protocolService } from '../services/api'
import { stripHtml } from './ProtocolEditorPanel'
import { buildSessionNoIndex } from '../utils/epm'
import { X, FileText, Calendar, AlertTriangle } from 'lucide-react'

interface ParsedProtocol {
  title: string
  body_html: string
  session_no: number | null
  epm_hint: string | null
  patient_name?: string | null
  session_date?: string | null
  // AI/deterministic EPM attribution — see epm_attribution_service on the backend.
  epm_computed?: string | null
  antrag_type_detected?: string | null
  phase_session_no?: number | null
}

interface Row extends ParsedProtocol {
  sessionId: number | null
}

interface Props {
  patients: any[]
  sessions: any[]
  sessionTypes: any[]
  existingProtocolSessionIds: Set<number>
  onClose: () => void
  onImported: () => void
}

const norm = (s: string) => (s || '').replace(/\s+/g, '').toUpperCase()

// Normalise a German header date (01.10.25 / 1.3.2024) to ISO YYYY-MM-DD.
const toISO = (d: string | null | undefined): string | null => {
  const m = (d || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/)
  if (!m) return null
  const [, dd, mm, rawYy] = m
  const yy = rawYy.length === 2 ? `20${rawYy}` : rawYy
  return `${yy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`
}

export default function WordImportModal({
  patients, sessions, sessionTypes, existingProtocolSessionIds, onClose, onImported,
}: Props) {
  const [patientId, setPatientId] = useState<number | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [parsing, setParsing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fileName, setFileName] = useState<string>('')
  const fileRef = useRef<HTMLInputElement>(null)

  // Sessions belonging to the chosen patient, newest first.
  const patientSessions = useMemo(() => {
    if (!patientId) return []
    return sessions
      .filter(s => (s.patient_ids || []).includes(patientId))
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
  }, [patientId, sessions])

  // Cumulative "Sitzung Nr." → session id for the chosen patient, so a parsed
  // protocol's session_no maps straight to its session (see buildSessionNoIndex).
  const sessionNoIndex = useMemo(() => buildSessionNoIndex(patientSessions), [patientSessions])

  const sessionLabel = (s: any) => {
    const type = sessionTypes.find(t => t.id === s.session_type_id)
    return `${s.date} · ${type?.name || 'Sitzung'}${s.epm ? ` · ${s.epm}` : ''}`
  }

  // Best-guess a session for a parsed protocol: first by its computed EPM code
  // (a phase marker like "KZT 1" must never be misread as a cumulative
  // ordinal), then by header session number ("Sitzung Nr.: X" → the session at
  // that cumulative position), then by EPM hint, then by date.
  const autoMatch = (p: ParsedProtocol, pool: any[]): number | null => {
    if (p.epm_computed) {
      const code = norm(p.epm_computed)
      const hit = pool.find(s => norm(s.epm || '') === code)
      if (hit) return hit.id
    }
    if (p.session_no != null) {
      const byNo = sessionNoIndex.get(p.session_no)
      if (byNo != null) return byNo
    }
    const hint = norm(p.epm_hint || '')
    if (hint) {
      const hit = pool.find(s => {
        const epm = norm(s.epm || '')
        return epm && (epm === hint || hint.includes(epm) || epm.includes(hint))
      })
      if (hit) return hit.id
    }
    const iso = toISO(p.session_date)
    if (iso) {
      const hit = pool.find(s => (s.date || '').slice(0, 10) === iso)
      if (hit) return hit.id
    }
    return null
  }

  const handleFile = async (file: File) => {
    if (!patientId) { setError('Bitte zuerst einen Patienten auswählen.'); return }
    setError(null)
    setParsing(true)
    setFileName(file.name)
    try {
      const res = await protocolService.previewWordImport(file)
      const parsed: ParsedProtocol[] = res.data.protocols || []
      setRows(parsed.map(p => {
        const matched = autoMatch(p, patientSessions)
        // A session that already has a protocol is likely a re-run of an
        // earlier import — don't auto-preselect it for overwrite; leave it
        // unassigned so re-importing the same file is a no-op unless the
        // user explicitly picks that session again.
        const alreadyImported = matched != null && existingProtocolSessionIds.has(matched)
        return { ...p, sessionId: alreadyImported ? null : matched }
      }))
      if (parsed.length === 0) setError('Keine Protokolle in der Datei gefunden.')
    } catch (e: any) {
      setError(e?.response?.data?.detail || 'Datei konnte nicht verarbeitet werden.')
      setRows([])
    } finally {
      setParsing(false)
    }
  }

  const assignedCount = rows.filter(r => r.sessionId).length

  const handleImport = async () => {
    const toImport = rows.filter(r => r.sessionId)
    if (toImport.length === 0) return
    setImporting(true)
    setError(null)
    let ok = 0
    try {
      for (const r of toImport) {
        // All rows share one patient (chosen in step 1) — skip the per-save
        // summary rebuild here and trigger exactly one after the whole batch.
        await protocolService.createOrUpdateProtocol(r.sessionId!, {
          protocol_title: r.title,
          protocol_text: r.body_html,
        }, { skipSummaryRebuild: true })
        ok++
      }
      if (ok > 0 && patientId) {
        patientService.rebuildSummary(patientId).catch(() => {})
      }
      onImported()
      onClose()
    } catch (e: any) {
      setError(`${ok}/${toImport.length} importiert. Fehler: ${e?.response?.data?.detail || 'Import fehlgeschlagen.'}`)
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '820px', padding: 0, overflow: 'hidden' }}>
        <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ flex: 1, paddingRight: '16px' }}>
            <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Protokolle aus Word importieren</h2>
            <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--muted)' }}>
              Patient wählen, Word-Datei (.docx) hochladen, dann jedem erkannten Protokoll eine Sitzung zuordnen.
            </p>
          </div>
          <button onClick={onClose} className="btn icon"><X size={16} /></button>
        </div>

        <div className="ws-modal-body" style={{ maxHeight: '70vh', padding: '16px 20px', overflowY: 'auto' }}>
          {/* Step 1: patient */}
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
            1. Patient
          </label>
          <select
            className="protocol-search-input"
            style={{ width: '100%', marginBottom: '16px' }}
            value={patientId ?? ''}
            onChange={e => {
              const id = e.target.value ? Number(e.target.value) : null
              setPatientId(id)
              setRows([]); setFileName(''); setError(null)
            }}
          >
            <option value="">— Patient auswählen —</option>
            {patients.map(p => (
              <option key={p.id} value={p.id}>{p.pseudonym || `Patient ${p.id}`}</option>
            ))}
          </select>

          {/* Step 2: upload */}
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
            2. Word-Datei
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
            <input
              ref={fileRef}
              type="file"
              accept=".docx"
              style={{ display: 'none' }}
              onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }}
            />
            <button
              className="btn"
              disabled={!patientId || parsing}
              onClick={() => fileRef.current?.click()}
            >
              <FileText size={15} /> {parsing ? 'Wird gelesen…' : 'Word-Datei wählen'}
            </button>
            {fileName && <span style={{ fontSize: '13px', color: 'var(--muted)' }}>{fileName}</span>}
          </div>

          {error && (
            <div style={{ background: 'var(--danger-soft, #fde8e8)', color: 'var(--danger, #b71c1c)', padding: '10px 12px', borderRadius: '8px', fontSize: '13px', marginBottom: '14px' }}>
              {error}
            </div>
          )}

          {/* Step 3: assign sessions */}
          {rows.length > 0 && (
            <>
              <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
                3. Zuordnung ({rows.length} Protokolle erkannt, {assignedCount} zugeordnet)
              </label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {rows.map((r, i) => {
                  const overwrite = r.sessionId != null && existingProtocolSessionIds.has(r.sessionId)
                  return (
                    <div key={i} style={{ border: '1px solid var(--border)', borderRadius: '8px', padding: '12px' }}>
                      <input
                        className="protocol-search-input"
                        style={{ width: '100%', fontWeight: 600, marginBottom: '6px' }}
                        value={r.title}
                        onChange={e => setRows(rs => rs.map((x, j) => j === i ? { ...x, title: e.target.value } : x))}
                      />
                      {(r.session_date || r.patient_name || r.epm_computed) && (
                        <div style={{ fontSize: '11px', color: 'var(--muted-2)', marginBottom: '6px' }}>
                          {r.patient_name}{r.patient_name && r.session_date ? ' · ' : ''}
                          {r.session_date && <><Calendar size={11} style={{ verticalAlign: -1 }} /> {r.session_date}</>}
                          {r.epm_computed && <span style={{ marginLeft: 6 }}>· EPM {r.epm_computed}</span>}
                        </div>
                      )}
                      <div style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '8px', maxHeight: '48px', overflow: 'hidden' }}>
                        {stripHtml(r.body_html).substring(0, 200)}{stripHtml(r.body_html).length > 200 ? '…' : ''}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Sitzung:</span>
                        <select
                          className="protocol-search-input"
                          style={{ flex: 1, minWidth: '260px', padding: '6px 10px', fontSize: '13px' }}
                          value={r.sessionId ?? ''}
                          onChange={e => setRows(rs => rs.map((x, j) => j === i ? { ...x, sessionId: e.target.value ? Number(e.target.value) : null } : x))}
                        >
                          <option value="">— nicht importieren —</option>
                          {patientSessions.map(s => (
                            <option key={s.id} value={s.id}>{sessionLabel(s)}</option>
                          ))}
                        </select>
                        {overwrite && (
                          <span title="Diese Sitzung hat bereits ein Protokoll — es wird überschrieben." style={{ fontSize: '11px', color: '#8a6d00', background: '#fff3cd', borderRadius: '4px', padding: '2px 6px' }}>
                            <AlertTriangle size={11} style={{ verticalAlign: -1 }} /> überschreibt
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>

        {rows.length > 0 && (
          <div className="ws-modal-head" style={{ justifyContent: 'flex-end', gap: '10px', borderTop: '1px solid var(--border)', borderBottom: 'none' }}>
            <button className="btn" onClick={onClose} disabled={importing}>Abbrechen</button>
            <button className="btn-new-protocol" onClick={handleImport} disabled={importing || assignedCount === 0}>
              {importing ? 'Importiere…' : `${assignedCount} Protokoll(e) importieren`}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
