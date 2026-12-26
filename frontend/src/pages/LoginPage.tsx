import { useState, FormEvent } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { authService } from '../services/api'

export default function LoginPage() {
  const { login } = useAuth()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  // Recovery flow: unlock with the recovery code and set a new password.
  const [recoverMode, setRecoverMode] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState('')
  const [newPassword, setNewPassword] = useState('')

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    setIsLoading(true)
    try {
      await login(username, password)
    } catch (err: any) {
      setError(err.response?.data?.detail || 'Anmeldung fehlgeschlagen')
    } finally {
      setIsLoading(false)
    }
  }

  const handleRecover = async (e: FormEvent) => {
    e.preventDefault()
    setError('')
    if (newPassword.length < 8) {
      setError('Neues Passwort muss mindestens 8 Zeichen haben')
      return
    }
    setIsLoading(true)
    try {
      await authService.recover(username, recoveryCode.trim(), newPassword)
      // recover already set a new password; log in with it to establish the session
      await login(username, newPassword)
    } catch (err: any) {
      setError(err.response?.data?.detail || 'Wiederherstellung fehlgeschlagen')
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
      gap: '20px',
      background: 'var(--bg)',
    }}>
      <div style={{
        background: 'white',
        padding: '40px',
        borderRadius: '8px',
        boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
        width: '360px',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <img src="./1-f8094381.ico" alt="Logo" style={{ width: '48px', height: '48px' }} />
          <h1 style={{ margin: 0, fontSize: '24px' }}>TheraTrack</h1>
        </div>
        {!recoverMode ? (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              placeholder="Benutzername"
              required
              autoFocus
              style={{ padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc' }}
            />
            <input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder="Passwort"
              required
              style={{ padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc' }}
            />
            {error && <p style={{ color: 'red', margin: 0, fontSize: '14px' }}>{error}</p>}
            <button type="submit" disabled={isLoading} className="btn-primary">
              {isLoading ? 'Anmelden...' : 'Anmelden'}
            </button>
            <button
              type="button"
              onClick={() => { setRecoverMode(true); setError('') }}
              className="btn link muted"
            >
              Passwort vergessen? Wiederherstellungscode verwenden
            </button>
          </form>
        ) : (
          <form onSubmit={handleRecover} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.target.value)}
              placeholder="Benutzername"
              required
              autoFocus
              style={{ padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc' }}
            />
            <input
              type="text"
              value={recoveryCode}
              onChange={e => setRecoveryCode(e.target.value)}
              placeholder="Wiederherstellungscode"
              required
              style={{ padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc', fontFamily: 'monospace' }}
            />
            <input
              type="password"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              placeholder="Neues Passwort (min. 8 Zeichen)"
              required
              style={{ padding: '10px', fontSize: '15px', borderRadius: '4px', border: '1px solid #ccc' }}
            />
            {error && <p style={{ color: 'red', margin: 0, fontSize: '14px' }}>{error}</p>}
            <button type="submit" disabled={isLoading} className="btn-primary">
              {isLoading ? 'Wiederherstellen...' : 'Wiederherstellen & anmelden'}
            </button>
            <button
              type="button"
              onClick={() => { setRecoverMode(false); setError('') }}
              className="btn link muted"
            >
              Zurück zur Anmeldung
            </button>
          </form>
        )}
      </div>
    </div>
  )
}
