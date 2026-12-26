// Device-local preference for which optional modules the sidebar shows.
//
// "Heute", "Sitzungen", "Patienten" and "Ausbildung" are the core of the app
// and always visible. Supervision, Finanzen and Werkzeuge (Wiki + Aufnahme)
// are opt-out: an existing installation keeps everything it had, a fresh setup
// starts lean (see seedLeanModuleDefaults) and the user turns modules on in
// Einstellungen → Module as they need them.
//
// Hiding a module only hides its nav entry — the routes stay reachable, so
// deep links and existing data are never lost.
export interface ModulePrefs {
  supervision: boolean
  finanzen: boolean
  werkzeuge: boolean
}

const KEY = 'tt.modules'
const ALL_ON: ModulePrefs = { supervision: true, finanzen: true, werkzeuge: true }
const LEAN: ModulePrefs = { supervision: false, finanzen: false, werkzeuge: false }

export function getModulePrefs(): ModulePrefs {
  try {
    const raw = localStorage.getItem(KEY)
    // No stored preference = an installation that predates module toggles.
    // Keep every module visible so nothing disappears under the user.
    if (!raw) return { ...ALL_ON }
    const parsed = JSON.parse(raw)
    return {
      supervision: parsed.supervision !== false,
      finanzen: parsed.finanzen !== false,
      werkzeuge: parsed.werkzeuge !== false,
    }
  } catch {
    return { ...ALL_ON }
  }
}

export function setModulePrefs(prefs: ModulePrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
    window.dispatchEvent(new Event('tt:modules-changed'))
  } catch {
    /* storage unavailable — preference simply isn't persisted */
  }
}

// Called once when the very first account is created: a brand-new user gets a
// four-entry sidebar instead of all eight. Never overwrites an existing choice.
export function seedLeanModuleDefaults(): void {
  try {
    if (localStorage.getItem(KEY)) return
    localStorage.setItem(KEY, JSON.stringify(LEAN))
  } catch {
    /* storage unavailable */
  }
}
