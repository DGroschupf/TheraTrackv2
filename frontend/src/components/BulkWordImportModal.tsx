import { useEffect, useMemo, useRef, useState } from 'react'
import { patientService, protocolService } from '../services/api'
import { stripHtml } from './ProtocolEditorPanel'
import { buildSessionNoIndex } from '../utils/epm'
import { X, FolderOpen, Folder, Check, FileText, User, Calendar, AlertTriangle, Circle } from 'lucide-react'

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

interface FileResult {
  filename: string
  protocols: ParsedProtocol[]
  count: number
  error: string | null
}

// One reviewable protocol row: a parsed protocol plus the file it came from and
// the user's sign-off state (chosen session + header-parsed-correctly + include).
interface Row extends ParsedProtocol {
  key: string
  filename: string
  sessionId: number | null
  headerOk: boolean
  include: boolean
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

export default function BulkWordImportModal({
  patients, sessions, sessionTypes, existingProtocolSessionIds, onClose, onImported,
}: Props) {
  const [patientId, setPatientId] = useState<number | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [skipped, setSkipped] = useState<FileResult[]>([])
  const [folderName, setFolderName] = useState<string>('')
  const [parsing, setParsing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  // A plain <input type="file"> can't pick a folder — webkitdirectory/directory
  // must be set as attributes (React/TS have no typed prop for them).
  useEffect(() => {
    const el = fileRef.current
    if (!el) return
    el.setAttribute('webkitdirectory', '')
    el.setAttribute('directory', '')
  }, [])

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

  // A header is considered "cleanly parsed" when we lifted at least a session
  // number (or, for an antrag-phase header, a computed EPM code) plus a date
  // (or a patient name) out of it — the fields we sign off on.
  const headerLooksParsed = (p: ParsedProtocol): boolean =>
    (p.session_no != null || !!p.epm_computed) && (!!p.session_date || !!p.patient_name)

  const handleFiles = async (fileList: FileList) => {
    if (!patientId) { setError('Bitte zuerst einen Patienten auswählen.'); return }
    const all = Array.from(fileList)
    const docx = all.filter(f => f.name.toLowerCase().endsWith('.docx') && !f.name.startsWith('~$'))
    if (docx.length === 0) { setError('Im gewählten Ordner wurden keine .docx-Dateien gefunden.'); return }

    // Folder name from the first file's relative path (Chrome/webkit) or a fallback.
    const rel = (docx[0] as any).webkitRelativePath as string | undefined
    setFolderName(rel ? rel.split('/')[0] : `${docx.length} Datei(en)`)

    setError(null)
    setParsing(true)
    setRows([])
    setSkipped([])
    try {
      const res = await protocolService.previewWordImportBulk(docx)
      const files: FileResult[] = res.data.files || []
      const ok = files.filter(f => f.error == null && f.protocols.length > 0)
      const bad = files.filter(f => f.error != null || f.protocols.length === 0)

      const built: Row[] = []
      for (const f of ok) {
        f.protocols.forEach((p, i) => {
          const sessionId = autoMatch(p, patientSessions)
          // A session that already has a protocol is likely a re-run of an
          // earlier import — don't overwrite it by default, require an
          // explicit opt-in via the "Importieren" checkbox.
          const alreadyImported = sessionId != null && existingProtocolSessionIds.has(sessionId)
          built.push({
            ...p,
            key: `${f.filename}::${i}`,
            filename: f.filename,
            sessionId,
            headerOk: headerLooksParsed(p),
            include: !alreadyImported,
          })
        })
      }
      setRows(built)
      setSkipped(bad)
      if (built.length === 0) setError('Keine Protokolle in den gefundenen Dateien erkannt.')
    } catch (e: any) {
      setError(e?.response?.data?.detail || 'Ordner konnte nicht verarbeitet werden.')
    } finally {
      setParsing(false)
    }
  }

  const patch = (key: string, upd: Partial<Row>) =>
    setRows(rs => rs.map(r => (r.key === key ? { ...r, ...upd } : r)))

  const includedRows = rows.filter(r => r.include)
  // A row is ready to import only once the user has signed off both facets:
  // a session is attributed and the header is confirmed correctly parsed.
  const readyRows = includedRows.filter(r => r.sessionId && r.headerOk)
  const blockedCount = includedRows.length - readyRows.length

  const confirmAll = () =>
    setRows(rs => rs.map(r => (r.include ? { ...r, headerOk: true } : r)))

  const handleImport = async () => {
    if (readyRows.length === 0) return
    setImporting(true)
    setError(null)
    setProgress({ done: 0, total: readyRows.length })
    let ok = 0
    try {
      for (const r of readyRows) {
        // All rows share one patient (chosen in step 1) — skip the per-save
        // summary rebuild here and trigger exactly one after the whole batch,
        // instead of queuing a redundant rebuild (+ background DB connection)
        // per protocol.
        await protocolService.createOrUpdateProtocol(r.sessionId!, {
          protocol_title: r.title,
          protocol_text: r.body_html,
        }, { skipSummaryRebuild: true })
        ok++
        setProgress({ done: ok, total: readyRows.length })
      }
      if (ok > 0 && patientId) {
        patientService.rebuildSummary(patientId).catch(() => {})
      }
      onImported()
      onClose()
    } catch (e: any) {
      setError(`${ok}/${readyRows.length} importiert. Fehler: ${e?.response?.data?.detail || 'Import fehlgeschlagen.'}`)
    } finally {
      setImporting(false)
      setProgress(null)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="history-modal" onClick={e => e.stopPropagation()} style={{ maxWidth: '860px', padding: 0, overflow: 'hidden' }}>
        <div className="ws-modal-head" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div style={{ flex: 1, paddingRight: '16px' }}>
            <h2 style={{ margin: 0, fontSize: '20px', color: 'var(--text)' }}>Protokolle aus Ordner importieren (Sammelimport)</h2>
            <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--muted)' }}>
              Patient wählen, Ordner mit mehreren Word-Dateien (.docx) auswählen — jede erkannte Datei wird
              wie ein Einzelimport behandelt. Vor dem Import bestätigen Sie je Protokoll die Sitzungszuordnung
              und dass die Kopfzeile korrekt erkannt wurde.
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
              setRows([]); setSkipped([]); setFolderName(''); setError(null)
            }}
          >
            <option value="">— Patient auswählen —</option>
            {patients.map(p => (
              <option key={p.id} value={p.id}>{p.pseudonym || `Patient ${p.id}`}</option>
            ))}
          </select>

          {/* Step 2: choose folder */}
          <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '6px', color: 'var(--text)' }}>
            2. Patienten-Ordner
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px', flexWrap: 'wrap' }}>
            <input
              ref={fileRef}
              type="file"
              multiple
              accept=".docx"
              style={{ display: 'none' }}
              onChange={e => { if (e.target.files?.length) handleFiles(e.target.files); e.target.value = '' }}
            />
            <button
              className="btn"
              disabled={!patientId || parsing}
              onClick={() => fileRef.current?.click()}
            >
              <FolderOpen size={15} /> {parsing ? 'Wird gelesen…' : 'Ordner wählen'}
            </button>
            {folderName && <span style={{ fontSize: '13px', color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 5 }}><Folder size={13} /> {folderName}</span>}
          </div>

          {error && (
            <div style={{ background: 'var(--danger-soft, #fde8e8)', color: 'var(--danger, #b71c1c)', padding: '10px 12px', borderRadius: '8px', fontSize: '13px', marginBottom: '14px' }}>
              {error}
            </div>
          )}

          {/* Skipped / errored files */}
          {skipped.length > 0 && (
            <div style={{ background: '#fff3cd', color: '#8a6d00', padding: '10px 12px', borderRadius: '8px', fontSize: '12px', marginBottom: '14px' }}>
              <strong>{skipped.length} Datei(en) ohne erkennbare Protokolle</strong> (übersprungen):
              <ul style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
                {skipped.map(f => (
                  <li key={f.filename}>{f.filename}{f.error ? ` — ${f.error}` : ''}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Step 3: review + sign-off */}
          {rows.length > 0 && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', marginBottom: '8px', flexWrap: 'wrap' }}>
                <label style={{ fontSize: '13px', fontWeight: 600, color: 'var(--text)' }}>
                  3. Prüfen &amp; Freigeben ({rows.length} Protokolle in {new Set(rows.map(r => r.filename)).size} Datei(en))
                </label>
                <button className="btn" style={{ fontSize: '12px', padding: '4px 10px' }} onClick={confirmAll}>
                  <Check size={14} /> Alle Kopfzeilen bestätigen
                </button>
              </div>
              {blockedCount > 0 && (
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '10px' }}>
                  {readyRows.length} von {includedRows.length} freigegeben — {blockedCount} benötigen noch eine Sitzungszuordnung und/oder Kopf-Bestätigung.
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {rows.map(r => {
                  const overwrite = r.sessionId != null && existingProtocolSessionIds.has(r.sessionId)
                  const headerAutoParsed = headerLooksParsed(r)
                  const dimmed = !r.include
                  return (
                    <div
                      key={r.key}
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: '8px',
                        padding: '12px',
                        opacity: dimmed ? 0.5 : 1,
                        background: dimmed ? 'var(--bg-2, transparent)' : 'transparent',
                      }}
                    >
                      {/* Header: include toggle + source file */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 600, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={r.include}
                            onChange={e => patch(r.key, { include: e.target.checked })}
                          />
                          Importieren
                        </label>
                        <span style={{ fontSize: '11px', color: 'var(--muted-2)', background: 'var(--violet-soft, #ede7f6)', borderRadius: '4px', padding: '2px 6px' }}>
                          <FileText size={11} style={{ verticalAlign: -1 }} /> {r.filename}
                        </span>
                      </div>

                      <input
                        className="protocol-search-input"
                        style={{ width: '100%', fontWeight: 600, marginBottom: '6px' }}
                        value={r.title}
                        disabled={!r.include}
                        onChange={e => patch(r.key, { title: e.target.value })}
                      />

                      {/* Parsed header fields */}
                      <div style={{ fontSize: '11px', color: 'var(--muted-2)', marginBottom: '6px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                        {r.session_no != null && <span>Nr. {r.session_no}</span>}
                        {r.epm_computed && <span>EPM {r.epm_computed}{r.antrag_type_detected ? ` (${r.antrag_type_detected}${r.phase_session_no ? ` S${r.phase_session_no}` : ''})` : ''}</span>}
                        {r.patient_name && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><User size={11} /> {r.patient_name}</span>}
                        {r.session_date && <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><Calendar size={11} /> {r.session_date}</span>}
                        {!headerAutoParsed && (
                          <span style={{ color: '#8a6d00', background: '#fff3cd', borderRadius: '4px', padding: '1px 6px' }}>
                            <AlertTriangle size={11} style={{ verticalAlign: -1 }} /> Kopfzeile unvollständig erkannt — bitte prüfen
                          </span>
                        )}
                      </div>

                      <div style={{ fontSize: '12px', color: 'var(--muted)', marginBottom: '8px', maxHeight: '48px', overflow: 'hidden' }}>
                        {stripHtml(r.body_html).substring(0, 200)}{stripHtml(r.body_html).length > 200 ? '…' : ''}
                      </div>

                      {/* Session attribution */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
                        <span style={{ fontSize: '12px', color: 'var(--muted-2)' }}>Sitzung:</span>
                        <select
                          className="protocol-search-input"
                          style={{ flex: 1, minWidth: '260px', padding: '6px 10px', fontSize: '13px' }}
                          value={r.sessionId ?? ''}
                          disabled={!r.include}
                          onChange={e => patch(r.key, { sessionId: e.target.value ? Number(e.target.value) : null })}
                        >
                          <option value="">— Sitzung zuordnen —</option>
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

                      {/* Sign-off row: attribution status + header confirmation */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '12px', color: r.sessionId ? 'var(--success, #2e7d32)' : 'var(--muted-2)' }}>
                          {r.sessionId
                            ? <><Check size={12} style={{ verticalAlign: -2 }} /> Sitzung zugeordnet</>
                            : <><Circle size={12} style={{ verticalAlign: -2 }} /> Sitzung offen</>}
                        </span>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer', color: r.headerOk ? 'var(--success, #2e7d32)' : 'var(--muted-2)' }}>
                          <input
                            type="checkbox"
                            checked={r.headerOk}
                            disabled={!r.include}
                            onChange={e => patch(r.key, { headerOk: e.target.checked })}
                          />
                          Kopfzeile korrekt erkannt
                        </label>
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>

        {rows.length > 0 && (
          <div className="ws-modal-head" style={{ justifyContent: 'space-between', gap: '10px', borderTop: '1px solid var(--border)', borderBottom: 'none', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
              {progress ? `Importiere ${progress.done}/${progress.total}…` : `${readyRows.length} freigegeben`}
            </span>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button className="btn" onClick={onClose} disabled={importing}>Abbrechen</button>
              <button className="btn-new-protocol" onClick={handleImport} disabled={importing || readyRows.length === 0}>
                {importing ? 'Importiere…' : `${readyRows.length} Protokoll(e) importieren`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
