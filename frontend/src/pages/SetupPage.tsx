import { useState, useRef, FormEvent } from 'react'
import { useAuth } from '../contexts/AuthContext'

const inputStyle = { padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc' }

export default function SetupPage() {
  const { register, restoreFromBundle } = useAuth()
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  // Alternative first-run path: bring an encrypted backup bundle (DB +
  // vault.json) over from another device instead of starting empty.
  const [restoreMode, setRestoreMode] = useState(false)
  const [bundleFile, setBundleFile] = useState<File | null>(null)
  const bundleInputRef = useRef<HTMLInputElement>(null)

  const handleRestore = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    if (!bundleFile) {
      setError('Bitte die Backup-ZIP-Datei auswählen')
      return
    }
    setIsLoading(true)
    try {
      await restoreFromBundle(bundleFile, username, password)
    } catch (err: any) {
      setError(err.response?.data?.detail || 'Wiederherstellung fehlgeschlagen')
    } finally {
      setIsLoading(false)
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    if (password !== confirm) {
      setError('Passwörter stimmen nicht überein')
      return
    }
    if (password.length < 8) {
      setError('Passwort muss mindestens 8 Zeichen haben')
      return
    }
    setIsLoading(true)
    try {
      await register(username, email, password)
    } catch (err: any) {
      setError(err.response?.data?.detail || 'Registrierung fehlgeschlagen')
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      height: '100vh',
      background: 'var(--bg)',
    }}>
      <div style={{
        background: 'white',
        padding: '40px',
        borderRadius: '8px',
        boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
        width: '380px',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '8px' }}>
          <img src="./1-f8094381.ico" alt="Logo" style={{ width: '48px', height: '48px' }} />
          <h1 style={{ margin: 0, fontSize: '24px' }}>TheraTrack</h1>
        </div>
        {restoreMode ? (
          <>
            <p style={{ color: '#666', marginBottom: '24px' }}>Backup von einem anderen Gerät wiederherstellen</p>
            <form onSubmit={handleRestore} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <button
                type="button"
                onClick={() => bundleInputRef.current?.click()}
                className="btn-secondary"
                style={{ textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {bundleFile ? bundleFile.name : 'Backup-ZIP auswählen… (Encrypted DB Backup)'}
              </button>
              <input
                type="file"
                ref={bundleInputRef}
                style={{ display: 'none' }}
                accept=".zip,application/zip"
                onChange={e => { setBundleFile(e.target.files?.[0] ?? null); e.target.value = '' }}
              />
              <input
                type="text"
                value={username}
                onChange={e => setUsername(e.target.value)}
                placeholder="Benutzername (aus dem Backup)"
                required
                autoFocus
                style={inputStyle}
              />
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Passwort (aus dem Backup)"
                required
                style={inputStyle}
              />
              <p style={{ color: '#666', margin: 0, fontSize: '13px' }}>
                Das Bundle enthält die verschlüsselte Datenbank und die Schlüsseldatei. Es wird nur eingespielt,
                wenn Benutzername und Passwort den Schlüssel entsperren.
              </p>
              {error && <p style={{ color: 'red', margin: 0, fontSize: '14px' }}>{error}</p>}
              <button type="submit" disabled={isLoading} className="btn-primary">
                {isLoading ? 'Stelle wieder her...' : 'Wiederherstellen & anmelden'}
              </button>
              <button
                type="button"
                className="btn-link"
                onClick={() => { setRestoreMode(false); setError('') }}
                style={{ background: 'none', border: 'none', color: '#666', cursor: 'pointer', fontSize: '13px' }}
              >
                Zurück zur Konto-Erstellung
              </button>
            </form>
          </>
        ) : (
          <>
            <p style={{ color: '#666', marginBottom: '24px' }}>Erstmalige Einrichtung — Konto anlegen</p>
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <input
                type="text"
                value={username}
                onChange={e => setUsername(e.target.value)}
                placeholder="Benutzername"
                required
                autoFocus
                style={inputStyle}
              />
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="E-Mail"
                required
                style={inputStyle}
              />
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Passwort (min. 8 Zeichen)"
                required
                style={inputStyle}
              />
              <input
                type="password"
                value={confirm}
                onChange={e => setConfirm(e.target.value)}
                placeholder="Passwort bestätigen"
                required
                style={inputStyle}
              />
              {error && <p style={{ color: 'red', margin: 0, fontSize: '14px' }}>{error}</p>}
              <button
                type="submit"
                disabled={isLoading}
                className="btn-primary"
              >
                {isLoading ? 'Einrichten...' : 'Konto erstellen & starten'}
              </button>
              <button
                type="button"
                onClick={() => { setRestoreMode(true); setError('') }}
                style={{ background: 'none', border: 'none', color: '#666', cursor: 'pointer', fontSize: '13px' }}
              >
                Sie haben bereits ein verschlüsseltes Backup von einem anderen Gerät? Wiederherstellen
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  )
}
