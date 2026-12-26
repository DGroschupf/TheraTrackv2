/**
 * First-run setup: fetch the model weights the app needs to run offline.
 *
 * The installer ships every binary but no weights — together they are far too
 * large to put in the download. First launch fetches only what every install
 * needs, which differs by backend (see runtime.localBackend()):
 *
 *   MLX (Apple Silicon)   Qwen3-14B-4bit      chat + protocols (text-only —
 *                                             no local vision; cloud providers
 *                                             still do image analysis)
 *   Ollama (everything    qwen3:14b           protocol generation + chat
 *   else)
 *   both                  whisper large-v3-turbo   speech-to-text
 *
 * The small inline-completion model is NOT fetched here — it is pulled the
 * first time inline suggestions actually fire (Ollama: see
 * model_registry.ensure_available(); MLX: the server loads it on demand).
 * Most installs go a long time before touching that feature.
 *
 * Everything is resumable and idempotent: Ollama skips blobs it already has,
 * huggingface_hub resumes partial snapshots, and the whisper download continues
 * from a partial file via a Range request.
 */

const fs = require('fs')
const fsp = require('fs/promises')
const http = require('http')
const path = require('path')

const runtime = require('./runtime')

const OLLAMA_HOST = '127.0.0.1'
const OLLAMA_PORT = 11434

// Keep in sync with backend/app/services/local_backend.py (MODELS).
const OLLAMA_MODELS = [
  { tag: 'qwen3:14b', label: 'Sprachmodell (Protokolle & Chat)', bytes: 9.3e9 },
]

const MLX_MODELS = [
  {
    tag: 'mlx-community/Qwen3-14B-4bit',
    label: 'Sprachmodell (Protokolle & Chat)',
    bytes: 7.7e9,
  },
]

// Loaded on first use, never here. Listed only so the setup window can tell the
// user what is still to come.
const ON_DEMAND_MLX = [
  { tag: 'mlx-community/Qwen3.5-2B-4bit', label: 'Schnellmodell (Inline-Vorschläge)', bytes: 1.4e9 },
]
const ON_DEMAND_OLLAMA = [
  { tag: 'qwen3.5:2b', label: 'Schnellmodell (Inline-Vorschläge)', bytes: 2.7e9 },
]

const ON_DEMAND_MODELS = runtime.usesMlx() ? ON_DEMAND_MLX : ON_DEMAND_OLLAMA

const WHISPER = {
  label: 'Spracherkennung (Whisper large-v3-turbo)',
  bytes: 1.62e9,
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin?download=true',
}

// ── Ollama helpers ──────────────────────────────────────────────────────────

function ollamaRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: OLLAMA_HOST, port: OLLAMA_PORT, path: urlPath, method,
        headers: body ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let out = ''
        res.on('data', (d) => { out += d })
        res.on('end', () => resolve({ status: res.statusCode, body: out }))
      },
    )
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function installedTags() {
  try {
    const { status, body } = await ollamaRequest('GET', '/api/tags')
    if (status !== 200) return []
    return (JSON.parse(body).models || []).map((m) => m.name)
  } catch {
    return []
  }
}

/**
 * Pull one model, reporting progress. Ollama streams NDJSON status lines that
 * carry `completed`/`total` per layer; we surface the layer currently in flight.
 */
function pullModel(tag, onProgress) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: OLLAMA_HOST, port: OLLAMA_PORT, path: '/api/pull', method: 'POST',
        headers: { 'Content-Type': 'application/json' } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new Error(`Ollama /api/pull antwortete mit ${res.statusCode}`))
        }
        let buf = ''
        let failed = null
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          buf += chunk
          let nl
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            let msg
            try { msg = JSON.parse(line) } catch { continue }
            if (msg.error) { failed = msg.error; continue }
            if (typeof msg.completed === 'number' && typeof msg.total === 'number' && msg.total > 0) {
              onProgress({ completed: msg.completed, total: msg.total, status: msg.status })
            } else if (msg.status) {
              onProgress({ status: msg.status })
            }
          }
        })
        res.on('end', () => (failed ? reject(new Error(failed)) : resolve()))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.write(JSON.stringify({ model: tag, stream: true }))
    req.end()
  })
}

// ── plain file download with resume ─────────────────────────────────────────

async function downloadFile(url, dest, onProgress) {
  const partial = `${dest}.part`
  let from = 0
  try { from = (await fsp.stat(partial)).size } catch { /* no partial yet */ }

  const res = await fetch(url, {
    redirect: 'follow',
    headers: from > 0 ? { Range: `bytes=${from}-` } : {},
  })
  if (!res.ok && res.status !== 206) {
    throw new Error(`Download fehlgeschlagen (HTTP ${res.status})`)
  }
  // A server that ignores our Range restarts the file; don't append to garbage.
  const resuming = res.status === 206
  if (!resuming) from = 0

  const total = from + Number(res.headers.get('content-length') || 0)
  const out = fs.createWriteStream(partial, { flags: resuming ? 'a' : 'w' })
  let seen = from

  await new Promise((resolve, reject) => {
    out.on('error', reject)
    const reader = res.body.getReader()
    const pump = () => reader.read().then(({ done, value }) => {
      if (done) return out.end(resolve)
      seen += value.length
      onProgress({ completed: seen, total })
      if (!out.write(Buffer.from(value))) {
        out.once('drain', pump)
      } else {
        pump()
      }
    }).catch(reject)
    pump()
  })

  await fsp.rename(partial, dest)
}

// ── MLX weights ─────────────────────────────────────────────────────────────

/** Local path huggingface_hub uses for a repo id, so we can tell if it is there. */
function hfRepoDir(tag) {
  return path.join(runtime.mlxCacheDir(), 'hub', `models--${tag.replace(/\//g, '--')}`)
}

function mlxModelPresent(tag) {
  const dir = path.join(hfRepoDir(tag), 'snapshots')
  if (!fs.existsSync(dir)) return false
  // A snapshot dir exists as soon as a download starts; require an actual
  // weights file so an interrupted first run is retried rather than skipped.
  return fs.readdirSync(dir).some((snap) =>
    fs.readdirSync(path.join(dir, snap)).some((f) => f.endsWith('.safetensors')),
  )
}

/** Recursive byte count, used to drive the progress bar for a hub download. */
function dirSize(dir) {
  let total = 0
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    try {
      total += e.isDirectory() ? dirSize(full) : fs.lstatSync(full).size
    } catch { /* raced with the downloader; skip */ }
  }
  return total
}

/**
 * Pull an MLX model into the Hugging Face cache via the bundled Python.
 *
 * huggingface_hub reports progress only to a TTY, so instead of parsing its
 * output we watch the cache directory grow. `bytes` is the published repo size,
 * which is what makes that a usable percentage.
 */
function pullMlxModel(tag, bytes, onProgress) {
  const { spawn } = require('child_process')
  return new Promise((resolve, reject) => {
    const code = `import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1])`
    const proc = spawn(runtime.pythonBin(), ['-c', code, tag], { env: runtime.mlxEnv() })

    const dir = hfRepoDir(tag)
    const timer = setInterval(() => {
      onProgress({ completed: dirSize(dir), total: bytes, status: 'Lädt' })
    }, 1000)

    let stderr = ''
    proc.stderr?.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000) })
    proc.on('error', (err) => { clearInterval(timer); reject(err) })
    proc.on('exit', (exitCode) => {
      clearInterval(timer)
      if (exitCode === 0) return resolve()
      reject(new Error(stderr.trim().split('\n').pop() || `huggingface_hub exited with ${exitCode}`))
    })
  })
}

/**
 * Remove one MLX model from the Hugging Face cache.
 *
 * The running mlx_lm.server (if any) may still hold the weights resident in
 * memory — deleting the on-disk cache does not touch that, it only means the
 * *next* cold load of this tag has to re-download.
 */
async function deleteMlxModel(tag) {
  await fsp.rm(hfRepoDir(tag), { recursive: true, force: true })
}

// ── public API ──────────────────────────────────────────────────────────────

/** Which assets are still missing. Empty array → setup can be skipped entirely. */
async function missingAssets() {
  const missing = []
  if (runtime.usesMlx()) {
    for (const m of MLX_MODELS) {
      if (!mlxModelPresent(m.tag)) missing.push({ kind: 'mlx', ...m })
    }
  } else {
    const have = await installedTags()
    for (const m of OLLAMA_MODELS) {
      // Ollama reports "qwen3:14b"; a tagless entry means the same :latest model.
      if (!have.some((t) => t === m.tag || t === `${m.tag}:latest`)) missing.push({ kind: 'ollama', ...m })
    }
  }
  if (!fs.existsSync(runtime.whisperModelPath())) {
    missing.push({ kind: 'whisper', ...WHISPER })
  }
  return missing
}

/**
 * Download everything in `assets`, reporting to `onProgress`:
 *   { index, count, label, completed, total, status }
 */
async function downloadAssets(assets, onProgress) {
  const count = assets.length
  for (let index = 0; index < count; index++) {
    const asset = assets[index]
    const report = (p) => onProgress({ index, count, label: asset.label, ...p })
    report({ completed: 0, total: asset.bytes, status: 'Start' })

    if (asset.kind === 'ollama') {
      await pullModel(asset.tag, (p) => report(p))
    } else if (asset.kind === 'mlx') {
      await pullMlxModel(asset.tag, asset.bytes, (p) => report(p))
    } else {
      const dest = runtime.whisperModelPath()
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      await downloadFile(asset.url, dest, (p) => report(p))
    }
    report({ completed: asset.bytes, total: asset.bytes, status: 'Fertig' })
  }
}

module.exports = {
  deleteMlxModel,
  dirSize,
  downloadAssets,
  hfRepoDir,
  missingAssets,
  mlxModelPresent,
  MLX_MODELS,
  ON_DEMAND_MODELS,
  OLLAMA_MODELS,
  pullMlxModel,
  WHISPER,
}
