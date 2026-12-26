import { useEffect, useRef, useState } from 'react'
import { FileText, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { API_BASE_URL } from '../services/api'

interface WikiPdfViewerProps {
  filename: string
  page: number
  title?: string
  onClose: () => void
}

/**
 * Inline PDF viewer using an <iframe> + the standard PDF URL fragment #page=N.
 * Works natively in Chrome, Firefox and Safari desktop — the same viewer the
 * browser uses for direct PDF links. No extra npm package required.
 *
 * The src is rebuilt every time `page` changes so the browser jumps to the
 * correct page even when the same document is already loaded.
 */
export default function WikiPdfViewer({ filename, page, title, onClose }: WikiPdfViewerProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [currentPage, setCurrentPage] = useState(page)
  const [src, setSrc] = useState('')

  // Rebuild src whenever filename or currentPage change.
  // Adding a dummy query param forces the iframe to reload; without it some
  // browsers cache the URL and ignore the fragment change.
  useEffect(() => {
    setSrc(`${API_BASE_URL}/uploads/wiki/${filename}?v=${Date.now()}#page=${currentPage}`)
  }, [filename, currentPage])

  // Sync when parent changes target page (e.g. user clicks a different citation)
  useEffect(() => {
    setCurrentPage(page)
  }, [page, filename])

  return (
    <div className="ws-modal-backdrop" style={{ zIndex: 200 }}>
      <div className="ws-modal" style={{ maxWidth: '900px', height: '85vh', maxHeight: '100%' }}>
        {/* Header */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '12px 16px',
          borderBottom: '1px solid #e2e8f0',
          gap: '12px',
          flexShrink: 0,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
            <FileText size={18} />
            <span style={{ fontSize: '14px', fontWeight: '600', color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {title || filename}
            </span>
            <span style={{ fontSize: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
              Seite {currentPage}
            </span>
          </div>

          {/* Page navigation */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            <button
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              className="btn sm icon"
            ><ChevronLeft size={16} /></button>
            <input
              type="number"
              min={1}
              value={currentPage}
              onChange={e => {
                const v = parseInt(e.target.value)
                if (v > 0) setCurrentPage(v)
              }}
              className="ws-input"
              style={{ width: '58px', textAlign: 'center', padding: '4px 6px', fontSize: '13px' }}
            />
            <button
              onClick={() => setCurrentPage(p => p + 1)}
              className="btn sm icon"
            ><ChevronRight size={16} /></button>
            <button className="btn danger" style={{ marginLeft: '4px' }}
              onClick={onClose}
            ><X size={14} /> Schließen</button>
          </div>
        </div>

        {/* PDF iframe */}
        {src && (
          <iframe
            ref={iframeRef}
            src={src}
            style={{ flex: 1, border: 'none', minHeight: 0 }}
            title={title || filename}
          />
        )}
      </div>
    </div>
  )
}
