import { useState } from 'react'
import { Check, Copy } from 'lucide-react'

/**
 * Shown once, right after first-run setup: the recovery code that can unlock the
 * encrypted database if the password is ever lost. It is never retrievable
 * again, so the user must confirm they have saved it before continuing.
 */
export default function RecoveryCodeGate({
  code,
  onAcknowledge,
}: {
  code: string
  onAcknowledge: () => void
}) {
  const [confirmed, setConfirmed] = useState(false)
  const [copied, setCopied] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // clipboard may be unavailable; the code is visible on screen regardless
    }
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        background: 'var(--bg)',
      }}
    >
      <div
        style={{
          background: 'white',
          padding: '40px',
          borderRadius: '8px',
          boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
          width: '460px',
        }}
      >
        <h1 style={{ marginTop: 0, fontSize: '22px' }}>Wiederherstellungscode</h1>
        <p style={{ color: '#444', lineHeight: 1.5 }}>
          Dies ist Ihr <strong>einmaliger Wiederherstellungscode</strong>. Er ist die
          einzige Möglichkeit, Ihre verschlüsselten Daten zu entsperren, falls Sie Ihr
          Passwort vergessen. Bewahren Sie ihn sicher auf (z.&nbsp;B. im Passwort-Manager).
          <strong> Er wird nie wieder angezeigt.</strong>
        </p>

        <div
          style={{
            fontFamily: 'monospace',
            fontSize: '18px',
            background: '#f5f5f5',
            border: '1px solid #ddd',
            borderRadius: '6px',
            padding: '16px',
            wordBreak: 'break-all',
            margin: '18px 0',
          }}
        >
          {code}
        </div>

        <button type="button" className="btn" onClick={copy} style={{ marginBottom: '18px' }}>
          {copied ? <><Check size={14} /> Kopiert</> : <><Copy size={14} /> In Zwischenablage kopieren</>}
        </button>

        <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', marginBottom: '18px' }}>
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>Ich habe den Wiederherstellungscode sicher gespeichert.</span>
        </label>

        <button
          type="button"
          className="btn primary"
          disabled={!confirmed}
          onClick={onAcknowledge}
          style={{ width: '100%', justifyContent: 'center' }}
        >
          Weiter zu TheraTrack
        </button>
      </div>
    </div>
  )
}
