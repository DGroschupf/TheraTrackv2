// EPM (EBM-Kürzel) progression for therapy sessions.
//
// Probatorik: P1 → P2 → … → P5. After P5 the next session is usually T1
// (Therapie), P6 is possible but the exception — so we suggest T1 and the
// user can manually overwrite to P6. P6 → T1.
// Therapie: T1 → T2 → T3 → …

export function nextEpm(last: string | null | undefined): string {
  if (!last) return 'P1'
  const m = String(last).trim().toUpperCase().match(/^([PT])(\d{1,2})$/)
  if (!m) return ''
  const letter = m[1]
  const num = parseInt(m[2], 10)
  if (letter === 'P') {
    if (num >= 5) return 'T1'
    return `P${num + 1}`
  }
  return `T${num + 1}`
}

/** Progression rank for ordering EPM codes: P1 < … < P6 < T1 < T2 < … */
function epmRank(epm: string | null | undefined): number | null {
  const m = String(epm || '').trim().toUpperCase().match(/^([PT])(\d{1,2})$/)
  if (!m) return null
  const num = parseInt(m[2], 10)
  return m[1] === 'P' ? num : 1000 + num
}

/**
 * Map each of a patient's EPM sessions to its cumulative "Sitzung Nr." — the
 * number a protocol header carries ("Sitzung Nr.: X"). Sessions are ordered by
 * EPM progression (P1 … P5/P6 → T1 → T2 …) and numbered 1..N, so P1 → Nr. 1, …,
 * and the first Therapie session follows the last Probatorik one (T1 → Nr. 6
 * after P1–P5, or → Nr. 7 when the exceptional P6 exists). Returns a Map of
 * session-Nr → session id, so a parsed protocol's session_no maps straight to
 * the session it belongs to.
 */
export function buildSessionNoIndex(pool: any[]): Map<number, number> {
  const ranked = pool
    .map(s => ({ id: s.id as number, rank: epmRank(s.epm) }))
    .filter((s): s is { id: number; rank: number } => s.rank != null)
    .sort((a, b) => a.rank - b.rank)
  const map = new Map<number, number>()
  ranked.forEach((s, i) => map.set(i + 1, s.id))
  return map
}

/** Latest EPM-bearing session of the patient → suggested next EPM. */
export function suggestEpmForPatient(sessions: any[], patientId: number): { suggestion: string; lastEpm: string | null } {
  const withEpm = sessions
    .filter(s =>
      (s.patient_ids || []).includes(patientId)
      && s.epm && /^[PT]\d{1,2}$/i.test(String(s.epm).trim())
    )
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  const lastEpm = withEpm.length > 0 ? String(withEpm[0].epm).toUpperCase() : null
  return { suggestion: nextEpm(lastEpm), lastEpm }
}

/** Billing code derived from an EPM code (same rules as the manual input). */
export function billingCodeForEpm(epm: string): string {
  const upper = epm.toUpperCase()
  if (upper.startsWith('P')) {
    return ['P1', 'P2'].includes(upper) ? '35151' : '35150'
  }
  if (upper.startsWith('T')) {
    const num = parseInt(upper.substring(1), 10)
    if (num >= 1 && num <= 12) return '35421'
    if (num >= 13 && num <= 24) return '35422'
    return '35425'
  }
  return ''
}
