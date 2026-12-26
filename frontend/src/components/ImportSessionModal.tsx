import { useRef, useState } from 'react'
import { sessionService, educationService } from '../services/api'
import { workbookToImportBlocks, workbookToEducation, type ImportEducation } from '../utils/excelImport'
import { HelpCircle, ChevronUp, ChevronDown, FileSpreadsheet, AlertTriangle, Check } from 'lucide-react'
import './ImportSessionModal.css'

interface ImportSessionModalProps {
    onClose: () => void
    onImportComplete: () => void
}

// A previewed import block (one detected format / sheet).
interface PreviewBlock {
    label: string
    import_type: string
    rows: any[]
    summary: { total_rows: number; new_patients_count: number }
}

export default function ImportSessionModal({ onClose, onImportComplete }: ImportSessionModalProps) {
    const [text, setText] = useState('')
    const [step, setStep] = useState<'INPUT' | 'PREVIEW'>('INPUT')
    const [blocks, setBlocks] = useState<PreviewBlock[]>([])
    // Per-row selection, keyed "<blockIndex>-<rowIndex>". Duplicates default to
    // unchecked (excluded) so they are only imported if the user re-selects them.
    const [selected, setSelected] = useState<Record<string, boolean>>({})
    const [loading, setLoading] = useState(false)
    const [showHelp, setShowHelp] = useState(false)
    const fileInputRef = useRef<HTMLInputElement>(null)

    // Education totals from the Zeitmanagement sheet (Selbsterfahrung/Theorie)
    const [education, setEducation] = useState<ImportEducation | null>(null)
    const [eduSelected, setEduSelected] = useState({ self_experience: true, seminars: true })

    const totalRows = blocks.reduce((s, b) => s + (b.summary?.total_rows || 0), 0)
    const newPatients = blocks.reduce((s, b) => s + (b.summary?.new_patients_count || 0), 0)
    const duplicateCount = blocks.reduce((s, b) => s + b.rows.filter((r: any) => r.is_duplicate).length, 0)
    const selectedCount = Object.values(selected).filter(Boolean).length

    const initSelection = (bls: PreviewBlock[]): Record<string, boolean> => {
        const sel: Record<string, boolean> = {}
        bls.forEach((b, bi) => b.rows.forEach((r: any, ri: number) => {
            sel[`${bi}-${ri}`] = !r.is_duplicate
        }))
        return sel
    }

    const toggleRow = (key: string) => setSelected(prev => ({ ...prev, [key]: !prev[key] }))

    const previewBlock = async (label: string, importText: string): Promise<PreviewBlock> => {
        const response = await sessionService.previewImport(importText)
        return {
            label,
            import_type: response.data.import_type,
            rows: response.data.rows,
            summary: response.data.summary,
        }
    }

    const handlePreview = async () => {
        if (!text.trim()) {
            alert('Bitte fügen Sie Text ein oder laden Sie eine Excel-Datei.')
            return
        }
        setLoading(true)
        try {
            const block = await previewBlock('Eingefügte Daten', text)
            setBlocks([block])
            setSelected(initSelection([block]))
            setStep('PREVIEW')
        } catch (error: any) {
            console.error('Preview error:', error)
            alert(error.response?.data?.detail || 'Fehler beim Parsen der Daten')
        } finally {
            setLoading(false)
        }
    }

    const handleExcelFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (!file) return
        setLoading(true)
        try {
            const buffer = await file.arrayBuffer()
            const importBlocks = workbookToImportBlocks(buffer)
            const edu = workbookToEducation(buffer)
            const hasEdu = edu.self_experience != null || edu.seminars != null
            if (importBlocks.length === 0 && !hasEdu) {
                alert('Keine bekannten Tabellenblätter gefunden. Erwartet werden „Therapiestunden", „Supervisionen" und/oder „Zeitmanagement".')
                return
            }
            const previews: PreviewBlock[] = []
            for (const ib of importBlocks) {
                previews.push(await previewBlock(ib.sheet, ib.text))
            }
            setBlocks(previews)
            setSelected(initSelection(previews))
            setEducation(hasEdu ? edu : null)
            setEduSelected({ self_experience: true, seminars: true })
            setStep('PREVIEW')
        } catch (error: any) {
            console.error('Excel import error:', error)
            alert(error.response?.data?.detail || 'Fehler beim Einlesen der Excel-Datei.')
        } finally {
            setLoading(false)
        }
    }

    const eduPayload = (): { self_experience?: number; seminars?: number } => {
        const p: { self_experience?: number; seminars?: number } = {}
        if (education?.self_experience != null && eduSelected.self_experience) p.self_experience = education.self_experience
        if (education?.seminars != null && eduSelected.seminars) p.seminars = education.seminars
        return p
    }

    const handleImport = async () => {
        const edu = eduPayload()
        const hasEduToImport = edu.self_experience != null || edu.seminars != null
        if (selectedCount === 0 && !hasEduToImport) {
            alert('Keine Zeilen ausgewählt.')
            return
        }
        setLoading(true)
        try {
            let createdSessions = 0
            let createdPatients = 0
            for (const [bi, block] of blocks.entries()) {
                const rows = block.rows.filter((_: any, ri: number) => selected[`${bi}-${ri}`])
                if (rows.length === 0) continue
                const result = await sessionService.executeImport(block.import_type, rows)
                createdSessions += result.data.created_sessions || 0
                createdPatients += result.data.created_patients || 0
            }
            let eduMsg = ''
            if (hasEduToImport) {
                await educationService.importProgressTotals(edu)
                const parts = []
                if (edu.self_experience != null) parts.push(`Selbsterfahrung: ${edu.self_experience}h`)
                if (edu.seminars != null) parts.push(`Theoriestunden: ${edu.seminars}h`)
                eduMsg = `\nAusbildungsstunden gesetzt – ${parts.join(', ')}`
            }
            alert(`Import erfolgreich!\n\nErstellte Sitzungen: ${createdSessions}\nNeue Patienten: ${createdPatients}${eduMsg}`)
            onImportComplete()
            onClose()
        } catch (error: any) {
            console.error('Import error:', error)
            alert(error.response?.data?.detail || 'Fehler beim Importieren')
        } finally {
            setLoading(false)
        }
    }

    const toggleHelp = () => setShowHelp(!showHelp)

    return (
        <div className="modal-backdrop">
            <div className="modal-content import-modal">
                <div className="modal-header">
                    <h2>Daten Importieren</h2>
                    <button className="close-btn" onClick={onClose}>&times;</button>
                </div>

                <div className="modal-body">

                    {step === 'INPUT' && (
                        <>
                            <div className="help-section">
                                <button className="help-toggle-header" onClick={toggleHelp}>
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><HelpCircle size={15} /> Hilfe & Formate</span>
                                    <span>{showHelp ? <ChevronUp size={15} /> : <ChevronDown size={15} />}</span>
                                </button>

                                {showHelp && (
                                    <div className="help-content">
                                        <p style={{ marginTop: '10px' }}>Kopieren Sie Ihre Daten direkt aus Excel und fügen Sie sie in das Textfeld unten ein – oder laden Sie eine GOAL-Excel-Datei (.xlsx/.xlsm) direkt hoch.</p>

                                        <div className="format-grid">
                                            <div className="format-card">
                                                <h4>Format 1: Therapie</h4>
                                                <p>Pro Zeile ein Patient.</p>
                                                <ul style={{ paddingLeft: '20px', fontSize: '0.9em' }}>
                                                    <li>Pflicht: <code>Name</code>, <code>Datum</code></li>
                                                    <li>Optional: <code>EBM</code>, <code>Dauer</code></li>
                                                </ul>
                                                <div className="code-block">
                                                    Name    Datum       EBM
                                                    A01     15.01.2025  T16
                                                    A02     16.01.2025  T23</div>
                                            </div>

                                            <div className="format-card">
                                                <h4>Format 2: Supervision</h4>
                                                <p>Mehrere Patienten pro Zeile möglich.</p>
                                                <div className="info-note">
                                                    <strong>Wichtig:</strong> Wenn mehrere Namensspalten existieren, müssen diese unterscheidbar sein (z.B. "Name", "Name.1", "Name 2"). Excel macht das beim Export oft automatisch.
                                                </div>
                                                <ul style={{ paddingLeft: '20px', fontSize: '0.9em' }}>
                                                    <li>Pflicht: <code>Supervision</code>, <code>Datum</code></li>
                                                    <li>Optional: <code>Einheiten</code>, <code>Name</code>...</li>
                                                </ul>
                                                <div className="code-block">
                                                    Supervision  Datum       Name   Name.1
                                                    Einzel       15.01.2025  A01    A02
                                                    Gruppe       16.01.2025  A03    A04</div>
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '10px' }}>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept=".xlsx,.xlsm,.xls"
                                    style={{ display: 'none' }}
                                    onChange={handleExcelFile}
                                />
                                <button className="btn-secondary" onClick={() => fileInputRef.current?.click()} disabled={loading}>
                                    {loading ? 'Lade...' : <><FileSpreadsheet size={15} /> Excel-Datei (.xlsx/.xlsm) laden</>}
                                </button>
                            </div>

                            <textarea
                                value={text}
                                onChange={(e) => setText(e.target.value)}
                                placeholder="Fügen Sie hier Ihre Excel-Daten ein (Copy & Paste)..."
                                className="import-textarea"
                            />
                        </>
                    )}

                    {step === 'PREVIEW' && (blocks.length > 0 || education) && (
                        <div className="preview-container">
                            <div className="preview-summary" style={{ marginBottom: '15px', padding: '10px', background: '#e3f2fd', borderRadius: '4px' }}>
                                <strong>Erkannte Formate:</strong> {blocks.map(b => `${b.label} (${b.import_type})`).join(', ') || '–'} |
                                <strong> Ausgewählt:</strong> {selectedCount}/{totalRows} |
                                <strong> Neue Patienten:</strong> {newPatients}
                                {duplicateCount > 0 && (
                                    <div style={{ marginTop: '6px', fontSize: '0.85em', color: '#b26a00' }}>
                                        <AlertTriangle size={13} style={{ verticalAlign: -2 }} /> {duplicateCount} mögliche/s Duplikat/e wurden abgewählt und werden nicht importiert. Zum Importieren Haken setzen.
                                    </div>
                                )}
                            </div>

                            {education && (
                                <div style={{ marginBottom: '15px', padding: '10px 12px', background: '#f3e5f5', borderRadius: '4px' }}>
                                    <strong>Ausbildungsstunden (Sheet „Zeitmanagement"):</strong>
                                    <div style={{ display: 'flex', gap: '20px', marginTop: '8px', flexWrap: 'wrap' }}>
                                        {education.self_experience != null && (
                                            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                                <input type="checkbox" checked={eduSelected.self_experience}
                                                    onChange={() => setEduSelected(p => ({ ...p, self_experience: !p.self_experience }))} />
                                                Selbsterfahrung: <strong>{education.self_experience}h</strong>
                                            </label>
                                        )}
                                        {education.seminars != null && (
                                            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                                <input type="checkbox" checked={eduSelected.seminars}
                                                    onChange={() => setEduSelected(p => ({ ...p, seminars: !p.seminars }))} />
                                                Theoriestunden: <strong>{education.seminars}h</strong>
                                            </label>
                                        )}
                                    </div>
                                    <div style={{ marginTop: '6px', fontSize: '0.8em', color: '#6a1b9a' }}>
                                        Setzt den Fortschritt absolut (überschreibt, addiert nicht).
                                    </div>
                                </div>
                            )}

                            {blocks.length > 0 && (
                            <table className="data-table">
                                <thead>
                                    <tr>
                                        <th style={{ width: '36px' }}><Check size={14} style={{ verticalAlign: -2 }} /></th>
                                        <th>Datum</th>
                                        <th>Typ</th>
                                        <th>Patienten</th>
                                        <th>Dauer</th>
                                        <th>Info / Status</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {blocks.map((block, bi) => block.rows.map((row: any, ri: number) => {
                                        const key = `${bi}-${ri}`
                                        const isSelected = !!selected[key]
                                        return (
                                            <tr key={key} style={{
                                                backgroundColor: !isSelected ? 'var(--bg)' : row.status === 'ERROR' ? '#ffebee' : row.status === 'WARNING' ? '#fff8e1' : 'inherit',
                                                opacity: isSelected ? 1 : 0.6
                                            }}>
                                                <td style={{ textAlign: 'center' }}>
                                                    <input
                                                        type="checkbox"
                                                        checked={isSelected}
                                                        onChange={() => toggleRow(key)}
                                                        title={row.is_duplicate ? 'Mögliches Duplikat – zum Importieren anhaken' : 'Importieren'}
                                                    />
                                                </td>
                                                <td>{row.date}</td>
                                                <td>{row.session_type_name}</td>
                                                <td>
                                                    {row.patient_names.join(', ')}
                                                    {row.new_patients && row.new_patients.length > 0 && (
                                                        <span style={{ fontSize: '0.8em', color: 'orange', display: 'block' }}>
                                                            (Neu: {row.new_patients.join(', ')})
                                                        </span>
                                                    )}
                                                </td>
                                                <td>{row.duration_hours}h</td>
                                                <td>
                                                    {row.is_duplicate && (
                                                        <div style={{ fontSize: '0.85em', color: '#b26a00', fontWeight: 600 }}>Mögliches Duplikat</div>
                                                    )}
                                                    {row.epm && <div style={{ fontSize: '0.85em' }}>Code: {row.epm} ({row.billing_code})</div>}
                                                    {row.messages.map((msg: string, i: number) => (
                                                        <div key={i} style={{ fontSize: '0.85em', color: row.status === 'ERROR' ? 'red' : 'orange' }}>
                                                            {msg}
                                                        </div>
                                                    ))}
                                                </td>
                                            </tr>
                                        )
                                    }))}
                                </tbody>
                            </table>
                            )}
                        </div>
                    )}
                </div>

                <div className="modal-footer" style={{ padding: '20px', borderTop: '1px solid #eee', display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                    {step === 'INPUT' ? (
                        <>
                            <button className="btn-secondary" onClick={onClose}>Abbrechen</button>
                            <button className="btn-primary" onClick={handlePreview} disabled={loading}>
                                {loading ? 'Lade...' : 'Vorschau'}
                            </button>
                        </>
                    ) : (
                        <>
                            <button className="btn-secondary" onClick={() => setStep('INPUT')}>Zurück</button>
                            <button className="btn-primary" onClick={handleImport}
                                disabled={loading || (selectedCount === 0 && !(eduSelected.self_experience && education?.self_experience != null) && !(eduSelected.seminars && education?.seminars != null))}>
                                {loading ? 'Importieren...' : `Importieren (${selectedCount})`}
                            </button>
                        </>
                    )}
                </div>
            </div>
        </div>
    )
}
