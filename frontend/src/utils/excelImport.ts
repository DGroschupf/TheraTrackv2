import { read, utils } from 'xlsx'

// Converts a GOAL-style Excel workbook (.xlsx/.xlsm) into the tab-separated
// text blocks the session import backend already understands.
//
// The workbook has two relevant sheets:
//   "Therapiestunden"  → header: Name | ZQ | Datum | Anz. Therapie-stunden | EBM
//   "Supervisionen"    → header: Supervision | Datum | Einheiten | Name | Name | …
//
// Each sheet is emitted as its own block because the backend imports one
// format (THERAPY / SUPERVISION) at a time.

export interface ImportBlock {
  sheet: string
  format: 'THERAPY' | 'SUPERVISION'
  text: string
}

type Cell = string | number | Date | null | undefined

const pad = (n: number) => String(n).padStart(2, '0')

// Backend accepts %d.%m.%Y — emit dd.mm.yyyy regardless of the cell type.
function formatCell(value: Cell): string {
  if (value == null) return ''
  if (value instanceof Date) {
    return `${pad(value.getDate())}.${pad(value.getMonth() + 1)}.${value.getFullYear()}`
  }
  return String(value).trim()
}

// csv.DictReader on the backend collapses duplicate header keys, so repeated
// "Name" columns must be made unique (Name, Name.1, Name.2 …) — the parser
// still matches them because each still contains "name".
function dedupHeaders(header: Cell[]): string[] {
  const seen: Record<string, number> = {}
  return header.map(h => {
    const base = formatCell(h)
    if (!base) return ''
    const count = seen[base] || 0
    seen[base] = count + 1
    return count === 0 ? base : `${base}.${count}`
  })
}

function isHeaderRow(row: Cell[], required: string[]): boolean {
  const cells = row.map(c => formatCell(c).toLowerCase())
  return required.every(r => cells.some(c => c.includes(r)))
}

function sheetToBlock(
  rows: Cell[][],
  sheet: string,
  format: 'THERAPY' | 'SUPERVISION',
  required: string[],
): ImportBlock | null {
  const headerIdx = rows.findIndex(r => isHeaderRow(r, required))
  if (headerIdx === -1) return null

  const header = dedupHeaders(rows[headerIdx])
  const lines = [header.join('\t')]

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const row = rows[i] || []
    const cells = header.map((_, j) => formatCell(row[j]))
    if (cells.every(c => !c)) continue // skip blank rows
    lines.push(cells.join('\t'))
  }

  if (lines.length < 2) return null
  return { sheet, format, text: lines.join('\n') }
}

// Education totals read from the "Zeitmanagement" sheet (IST column). These are
// tracked as aggregate progress, not as individual sessions.
export interface ImportEducation {
  self_experience?: number
  seminars?: number
}

// IST is the 3rd column (index 2) of: Praktische Ausbildung | SOLL | IST | Rest | …
function readIst(rows: Cell[][], labelMatch: (label: string) => boolean): number | undefined {
  for (const row of rows) {
    const label = formatCell(row[0]).toLowerCase()
    if (label && labelMatch(label)) {
      const ist = parseFloat(formatCell(row[2]).replace(',', '.'))
      if (!isNaN(ist)) return ist
    }
  }
  return undefined
}

export function workbookToEducation(data: ArrayBuffer): ImportEducation {
  const wb = read(data, { type: 'array', cellDates: true })
  const sheetName = wb.SheetNames.find(n => n.toLowerCase().includes('zeitmanagement'))
  if (!sheetName) return {}
  const rows = utils.sheet_to_json<Cell[]>(wb.Sheets[sheetName], { header: 1, defval: '', raw: true })
  return {
    self_experience: readIst(rows, l => l.includes('selbsterfahrung')),
    seminars: readIst(rows, l => l.includes('theorie') || l.includes('theoriestunden')),
  }
}

export function workbookToImportBlocks(data: ArrayBuffer): ImportBlock[] {
  const wb = read(data, { type: 'array', cellDates: true })
  const blocks: ImportBlock[] = []

  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name]
    const rows = utils.sheet_to_json<Cell[]>(ws, { header: 1, defval: '', raw: true })
    const lower = name.toLowerCase()

    if (lower.includes('therapie') || lower.includes('therapiestunden')) {
      const block = sheetToBlock(rows, name, 'THERAPY', ['name', 'datum'])
      if (block) blocks.push(block)
    } else if (lower.includes('supervision')) {
      const block = sheetToBlock(rows, name, 'SUPERVISION', ['supervision', 'datum'])
      if (block) blocks.push(block)
    }
  }

  return blocks
}
