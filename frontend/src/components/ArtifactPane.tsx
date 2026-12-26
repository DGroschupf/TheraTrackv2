import { useRef } from 'react'
import { Highlighter, Download } from 'lucide-react'
import AuthedMedia from './AuthedMedia'
import { API_BASE_URL } from '../services/api'
import type { Artifact } from './ArtifactDock'

const HTML_RE = /<\/?[a-z][^>]*>/i

export interface ArtifactContent {
  /** protocol text (may be Word HTML), transcript, or a plain file name */
  text?: string | null
  transcript?: string | null
  filename?: string | null
}

interface Props {
  item: Artifact
  content: ArtifactContent
  /** session type · date, shown above the content */
  sessionLabel: string
  /** mark the current text selection (protocol) */
  onMarkSelection?: () => void
  /** mark the current playhead (recording) */
  onMarkTime?: (currentSeconds: number) => void
}

/** The opened artifact, rendered in place next to the patient's dock. */
export default function ArtifactPane({ item, content, sessionLabel, onMarkSelection, onMarkTime }: Props) {
  const mediaRef = useRef<HTMLMediaElement | null>(null)
  const isMedia = item.kind === 'audio' || item.kind === 'video'
  const text = content.text || ''

  return (
    <div className="artifact-pane">
      <div className="artifact-pane-head">
        <div className="artifact-pane-meta">
          <strong>{item.caption ? `${item.caption} · ` : ''}{sessionLabel}</strong>
          <span>{item.title}</span>
        </div>
        {item.kind === 'protocol' && onMarkSelection && (
          <button className="btn sm" onClick={onMarkSelection}>
            <Highlighter size={12} /> Auswahl markieren
          </button>
        )}
        {isMedia && onMarkTime && (
          <button className="btn sm" onClick={() => onMarkTime(mediaRef.current?.currentTime || 0)}>
            <Highlighter size={12} /> Aktuelle Stelle markieren
          </button>
        )}
      </div>

      <div className="artifact-pane-body">
        {isMedia ? (
          <div className="artifact-media">
            <AuthedMedia recordingId={item.refId} kind={item.kind === 'video' ? 'video' : 'audio'}
              className={item.kind === 'video' ? 'prep-video' : undefined}
              mediaRef={el => { mediaRef.current = el }} />
            {content.transcript
              ? <div className="artifact-transcript">{content.transcript}</div>
              : <p className="artifact-empty">Keine Transkription vorhanden.</p>}
          </div>
        ) : item.kind === 'attachment' ? (
          <div className="artifact-media">
            <p style={{ marginBottom: 12 }}>{content.filename}</p>
            <a className="btn" href={`${API_BASE_URL}/api/protocols/attachments/${item.refId}/download`}
              target="_blank" rel="noreferrer"><Download size={14} /> Öffnen</a>
          </div>
        ) : text ? (
          HTML_RE.test(text)
            ? <div className="artifact-text is-html" dangerouslySetInnerHTML={{ __html: text }} />
            : <div className="artifact-text is-plain">{text}</div>
        ) : (
          <p className="artifact-empty">Kein Inhalt.</p>
        )}
      </div>
    </div>
  )
}
