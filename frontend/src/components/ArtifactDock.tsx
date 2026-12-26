import { useRef, useState } from 'react'
import { FileText, Mic, Video, Paperclip } from 'lucide-react'
import './ArtifactDock.css'

export type ArtifactKind = 'protocol' | 'audio' | 'video' | 'attachment'

export interface Artifact {
  key: string
  kind: ArtifactKind
  /** id of the underlying record (protocol / recording / attachment) */
  refId: number
  /** session the artifact belongs to */
  sessionId: number
  /** short badge on the icon — the EPM code, e.g. "S11" */
  caption?: string | null
  /** tooltip line: session type · date */
  title: string
  hasHighlight?: boolean
}

const ICONS = {
  protocol: FileText,
  audio: Mic,
  video: Video,
  attachment: Paperclip,
}

// Magnification, macOS style: a gaussian falloff around the cursor (0..1).
const SIGMA = 46
const AMPLITUDE = 1.1   // extra scale at the cursor (1 → 2.1x)

interface Props {
  items: Artifact[]
  activeKey?: string | null
  onOpen: (item: Artifact) => void
  orientation?: 'horizontal' | 'vertical'
}

export default function ArtifactDock({ items, activeKey, onOpen, orientation = 'horizontal' }: Props) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pointer, setPointer] = useState<number | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const vertical = orientation === 'vertical'

  // offsetTop/offsetLeft are layout values — unlike getBoundingClientRect they
  // ignore the transform we just applied, so the magnification cannot feed back
  // into itself and make the icons jitter.
  const scaleFor = (el: HTMLElement | null): number => {
    const dock = ref.current
    if (pointer == null || !el || !dock) return 0
    const r = dock.getBoundingClientRect()
    const center = vertical
      ? r.top - dock.scrollTop + el.offsetTop + el.offsetHeight / 2
      : r.left - dock.scrollLeft + el.offsetLeft + el.offsetWidth / 2
    const d = pointer - center
    return Math.exp(-(d * d) / (2 * SIGMA * SIGMA))
  }

  if (items.length === 0) return null

  return (
    <div className={`dock ${vertical ? 'vertical' : ''}`} ref={ref}
      onMouseMove={e => setPointer(vertical ? e.clientY : e.clientX)}
      onMouseLeave={() => { setPointer(null); setHovered(null) }}>
      {items.map(it => (
        <DockItem key={it.key} item={it} Icon={ICONS[it.kind]} scaleFor={scaleFor}
          vertical={vertical}
          active={activeKey === it.key}
          showTip={hovered === it.key}
          onEnter={() => setHovered(it.key)}
          onOpen={() => onOpen(it)} />
      ))}
    </div>
  )
}

interface ItemProps {
  item: Artifact
  Icon: typeof FileText
  scaleFor: (el: HTMLElement | null) => number
  vertical: boolean
  active: boolean
  showTip: boolean
  onEnter: () => void
  onOpen: () => void
}

function DockItem({ item, Icon, scaleFor, vertical, active, showTip, onEnter, onOpen }: ItemProps) {
  const elRef = useRef<HTMLButtonElement | null>(null)
  const t = scaleFor(elRef.current)          // 0..1 nearness to cursor
  const scale = 1 + AMPLITUDE * t

  return (
    <button ref={elRef} type="button"
      className={`dock-item ${item.kind} ${active ? 'active' : ''}`}
      title={item.title} aria-label={item.title} aria-current={active}
      style={{
        transform: `scale(${scale})`,
        zIndex: Math.round(t * 100),          // magnified icon rides above the pane
        ['--s' as string]: scale,             // for counter-scaling the tooltip
      }}
      onMouseEnter={onEnter} onClick={onOpen}>
      <Icon size={20} />
      {item.caption && <span className="dock-caption">{item.caption}</span>}
      {item.hasHighlight && <span className="dock-dot" />}
      {showTip && <span className="dock-tip">{item.title}</span>}
    </button>
  )
}
