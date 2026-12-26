// Builds a VS-Code-style diff view between two protocol HTML versions.
// The output is purely presentational: accepting or declining a suggestion
// swaps in the stored new/old HTML verbatim, so this never has to be a
// perfectly invertible transformation.

type Op<T> = { type: 'equal' | 'del' | 'ins'; items: T[] }

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Longest-common-subsequence diff over two token sequences
function diffSeq<T>(a: T[], b: T[], key: (t: T) => string): Op<T>[] {
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = key(a[i]) === key(b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: Op<T>[] = []
  const push = (type: Op<T>['type'], item: T) => {
    const last = ops[ops.length - 1]
    if (last && last.type === type) last.items.push(item)
    else ops.push({ type, items: [item] })
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (key(a[i]) === key(b[j])) { push('equal', a[i]); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push('del', a[i]); i++ }
    else { push('ins', b[j]); j++ }
  }
  while (i < n) push('del', a[i++])
  while (j < m) push('ins', b[j++])
  return ops
}

// Split HTML into its top-level chunks (block elements or stray text)
function topLevelChunks(html: string): string[] {
  const container = document.createElement('div')
  container.innerHTML = html
  const chunks: string[] = []
  container.childNodes.forEach(node => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      chunks.push((node as Element).outerHTML)
    } else if (node.nodeType === Node.TEXT_NODE && (node.textContent || '').trim()) {
      chunks.push(escapeHtml(node.textContent || ''))
    }
  })
  return chunks
}

// Tokenize HTML into tags, words and whitespace runs
function tokenizeHtml(html: string): string[] {
  return html.match(/<[^>]*>|[^<\s]+|\s+/g) || []
}

const isTag = (token: string) => token.startsWith('<')

const HUNK_CONTROLS =
  `<span class="ai-hunk-controls" contenteditable="false">` +
  `<button type="button" class="ai-hunk-btn ai-hunk-accept" data-act="accept" title="Diese Änderung übernehmen">✓</button>` +
  `<button type="button" class="ai-hunk-btn ai-hunk-reject" data-act="reject" title="Diese Änderung ablehnen">✕</button>` +
  `</span>`

// Split text into sentences, keeping trailing punctuation and whitespace so
// the pieces re-join into the original string.
function splitSentences(text: string): string[] {
  return text.match(/[^.!?…]*[.!?…]+[)"'»“”]*\s*|[^.!?…]+$/g) || (text ? [text] : [])
}

// Word-level coloring (no hunk wrapping) used inside a changed sentence.
function colorWords(a: string[], b: string[]): string {
  let out = ''
  for (const op of diffSeq(a, b, t => t)) {
    const joined = op.items.join('')
    if (op.type === 'equal') out += joined
    else if (op.type === 'del') out += joined.trim() ? `<del class="ai-diff-del">${joined}</del>` : ''
    else out += joined.trim() ? `<ins class="ai-diff-ins">${joined}</ins>` : joined
  }
  return out
}

const tokenizeWords = (text: string): string[] => text.match(/[^\s]+|\s+/g) || []

// Diff one text segment (between inline tags) at SENTENCE granularity: each
// changed sentence becomes a single inline hunk that can be accepted/rejected
// on its own, with word-level coloring inside for readability.
function diffWords(a: string[], b: string[], nextId: () => number): string {
  const aSent = splitSentences(a.join(''))
  const bSent = splitSentences(b.join(''))
  const ops = diffSeq(aSent, bSent, s => s.trim())
  let out = ''
  let i = 0
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      out += ops[i].items.join('')
      i++
      continue
    }
    // Gather a run of changed sentences into one group.
    const delText: string[] = []
    const insText: string[] = []
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'del') delText.push(...ops[i].items)
      else insText.push(...ops[i].items)
      i++
    }
    const inner = colorWords(tokenizeWords(delText.join('')), tokenizeWords(insText.join('')))
    if (/ai-diff-(del|ins)/.test(inner)) {
      out += `<span class="ai-hunk ai-hunk-inline" data-hunk-id="${nextId()}">${HUNK_CONTROLS}${inner}</span>`
    } else {
      out += inner
    }
  }
  return out
}

// Word-level diff of two blocks. Only possible when both have the exact
// same tag structure — then the tags act as fixed anchors and only the
// text segments between them are diffed. Returns null otherwise.
function inlineDiff(oldHtml: string, newHtml: string, nextId: () => number): string | null {
  const a = tokenizeHtml(oldHtml)
  const b = tokenizeHtml(newHtml)
  const aTags = a.filter(isTag)
  const bTags = b.filter(isTag)
  if (aTags.length !== bTags.length || aTags.some((t, i) => t !== bTags[i])) return null

  let out = ''
  let ai = 0
  let bi = 0
  while (true) {
    const segA: string[] = []
    while (ai < a.length && !isTag(a[ai])) segA.push(a[ai++])
    const segB: string[] = []
    while (bi < b.length && !isTag(b[bi])) segB.push(b[bi++])
    out += diffWords(segA, segB, nextId)
    if (ai < a.length && bi < b.length) {
      out += a[ai]
      ai++
      bi++
    } else {
      break
    }
  }
  return out
}

function wrapBlock(html: string, kind: 'removed' | 'added'): string {
  return `<div class="ai-diff-${kind}">${html}</div>`
}

// Wrap a whole-block change (a new or removed paragraph) in a block hunk so it
// can be accepted/rejected on its own. Per-sentence changes inside a modified
// paragraph are wrapped as inline hunks by diffWords instead.
function hunk(inner: string, id: number): string {
  return `<div class="ai-hunk" data-hunk-id="${id}">${HUNK_CONTROLS}${inner}</div>`
}

export function buildDiffHtml(oldHtml: string, newHtml: string): string {
  const ops = diffSeq(topLevelChunks(oldHtml), topLevelChunks(newHtml), s => s.trim())
  let hunkId = 0
  const nextId = () => hunkId++
  let out = ''
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k]
    if (op.type === 'equal') {
      out += op.items.join('')
      continue
    }
    // A deletion directly followed by an insertion is a modification:
    // pair the blocks up and try a word-level diff inside each pair.
    if (op.type === 'del' && ops[k + 1]?.type === 'ins') {
      const dels = op.items
      const inss = ops[k + 1].items
      const pairCount = Math.min(dels.length, inss.length)
      for (let p = 0; p < pairCount; p++) {
        const inline = inlineDiff(dels[p], inss[p], nextId)
        // Inline diff already carries per-sentence hunks; fall back to a
        // block-level hunk only when the tag structure changed.
        out += inline !== null
          ? inline
          : hunk(wrapBlock(dels[p], 'removed') + wrapBlock(inss[p], 'added'), nextId())
      }
      for (let p = pairCount; p < dels.length; p++) out += hunk(wrapBlock(dels[p], 'removed'), nextId())
      for (let p = pairCount; p < inss.length; p++) out += hunk(wrapBlock(inss[p], 'added'), nextId())
      k++
      continue
    }
    if (op.type === 'del') out += op.items.map(h => hunk(wrapBlock(h, 'removed'), nextId())).join('')
    else out += op.items.map(h => hunk(wrapBlock(h, 'added'), nextId())).join('')
  }
  return out
}
