import { useEffect, useRef, useState } from 'react'
import { recordingService } from '../services/api'

interface Props {
  recordingId: number
  kind: 'audio' | 'video'
  className?: string
  mediaRef?: (el: HTMLMediaElement | null) => void
}

/**
 * Plays a recording that is encrypted at rest and only served through the
 * authenticated /api/recordings/:id/media endpoint. Fetches the bytes as a blob
 * (with the auth header) and hands the player a short-lived object URL, which is
 * revoked on unmount. The token never appears in the media URL.
 */
export default function AuthedMedia({ recordingId, kind, className, mediaRef }: Props) {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const objectUrlRef = useRef<string | null>(null)

  useEffect(() => {
    let alive = true
    setError(false)
    recordingService.getMedia(recordingId)
      .then(res => {
        if (!alive) return
        const obj = URL.createObjectURL(res.data as Blob)
        objectUrlRef.current = obj
        setUrl(obj)
      })
      .catch(() => { if (alive) setError(true) })
    return () => {
      alive = false
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current)
        objectUrlRef.current = null
      }
    }
  }, [recordingId])

  if (error) return <div style={{ fontSize: 12, color: 'var(--danger)' }}>Medien konnten nicht geladen werden.</div>
  if (!url) return <div style={{ fontSize: 12, color: 'var(--muted-2)' }}>Lade Medien…</div>

  return kind === 'video'
    ? <video controls className={className} ref={el => mediaRef?.(el)} src={url} />
    : <audio controls className={className} ref={el => mediaRef?.(el)} src={url} />
}
