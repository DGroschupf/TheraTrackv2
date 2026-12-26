// Personal, device-local preference for which tabs the Sitzungs-Workspace shows.
// Übersicht and Protokoll are always available; Vorbereitung and Sitzung are the
// two the user can switch off (Einstellungen → Sitzungs-Arbeitsraum) to get a
// lean "nur Protokoll" workspace.
export interface WorkspaceTabPrefs {
  prep: boolean
  live: boolean
}

const KEY = 'tt.workspaceTabs'
const DEFAULTS: WorkspaceTabPrefs = { prep: true, live: true }

export function getWorkspaceTabPrefs(): WorkspaceTabPrefs {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...DEFAULTS }
    const parsed = JSON.parse(raw)
    // Default to on for anything not explicitly disabled.
    return { prep: parsed.prep !== false, live: parsed.live !== false }
  } catch {
    return { ...DEFAULTS }
  }
}

export function setWorkspaceTabPrefs(prefs: WorkspaceTabPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    /* storage unavailable — preference simply isn't persisted */
  }
}
