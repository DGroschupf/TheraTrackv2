#!/usr/bin/env node
/**
 * Stage every third-party runtime the desktop app needs into electron/vendor/,
 * so the shipped app depends on nothing preinstalled — no system Python, no
 * Homebrew, no Ollama.app, no ffmpeg on PATH.
 *
 * Ollama is staged only for win32-x64, the local-LLM fallback off Apple
 * Silicon. On darwin-arm64 the app runs MLX instead, which needs no binary of
 * its own — mlx-lm/mlx-vlm are installed into the staged CPython as backend
 * dependencies (the `mlx` extra in backend/pyproject.toml). A Mac dev
 * checkout can still point at a Homebrew-installed ollama via
 * THERATRACK_LOCAL_BACKEND=ollama (see electron/runtime.js ollamaBin()) —
 * only the packaged darwin-arm64 app loses the bundled binary.
 *
 *   node scripts/vendor.mjs                     # host platform
 *   node scripts/vendor.mjs --target win32-x64  # cross-stage for Windows
 *   node scripts/vendor.mjs --only python,ollama
 *   node scripts/vendor.mjs --force             # ignore the cache, redo everything
 *
 * espeak-ng (Kokoro's grapheme→phoneme backend) needs no step of its own: the
 * `espeakng-loader` wheel that kokoro/misaki depend on carries the library and
 * its data files, and resolves them relative to site-packages.
 *
 * Layout produced (electron/vendor/):
 *   <target>/python/    CPython 3.12 (python-build-standalone) + backend deps
 *   <target>/ollama/    ollama server + CLI (win32-x64 only)
 *   <target>/whisper/   whisper.cpp CLI (model itself is downloaded on first run)
 *   <target>/ffmpeg/    static ffmpeg (audio → 16 kHz mono WAV for whisper)
 *   shared/hf/          HuggingFace cache: German-MedBERT (RAG), Kokoro-82M (TTS)
 *   <target>/VENDOR.json
 *
 * Large model weights are deliberately NOT staged here — the Ollama models and
 * the whisper transcription model are fetched by the app's first-run setup
 * (electron/setup.js), which keeps the installer at a few GB instead of ~25.
 */

import { spawnSync } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VENDOR = path.join(ROOT, 'electron', 'vendor')
const CACHE = path.join(ROOT, '.vendor-cache')

// ── pinned versions ──────────────────────────────────────────────────────────
// Everything is pinned so two builds of the same commit ship the same runtime.
const PIN = {
  python: { version: '3.12.14', release: '20260814' },
  ollama: '0.32.14',
  whisper: 'v1.9.2',
  ffmpeg: 'b6.1.1',      // eugeneware/ffmpeg-static
}

// Models staged into the bundle (small). The big ones are first-run downloads.
const HF_MODELS = [
  { repo: 'smanjil/German-MedBERT', why: 'RAG embeddings', ignore: ['*.h5', '*.msgpack', '*.onnx'] },
  // Weights only — the ONNX exports and demo audio in this repo are unused and
  // would add several hundred MB to the installer.
  { repo: 'hexgrad/Kokoro-82M', why: 'local TTS', ignore: ['*.onnx', '*.onnx.*', 'demo/*', 'samples/*'] },
]

const TARGETS = {
  'darwin-arm64': {
    python: `cpython-${PIN.python.version}+${PIN.python.release}-aarch64-apple-darwin-install_only.tar.gz`,
    ollama: `https://github.com/ollama/ollama/releases/download/v${PIN.ollama}/ollama-darwin.tgz`,
    ffmpeg: `https://github.com/eugeneware/ffmpeg-static/releases/download/${PIN.ffmpeg}/ffmpeg-darwin-arm64`,
    uvPlatform: null,   // native install
    sitePackages: ['lib', 'python3.12', 'site-packages'],
    pythonBin: ['bin', 'python3'],
  },
  'win32-x64': {
    python: `cpython-${PIN.python.version}+${PIN.python.release}-x86_64-pc-windows-msvc-install_only.tar.gz`,
    ollama: `https://github.com/ollama/ollama/releases/download/v${PIN.ollama}/ollama-windows-amd64.zip`,
    ffmpeg: `https://github.com/eugeneware/ffmpeg-static/releases/download/${PIN.ffmpeg}/ffmpeg-win32-x64`,
    whisperZip: `https://github.com/ggml-org/whisper.cpp/releases/download/${PIN.whisper}/whisper-blas-bin-x64.zip`,
    uvPlatform: 'x86_64-pc-windows-msvc',
    sitePackages: ['Lib', 'site-packages'],
    pythonBin: ['python.exe'],
  },
}

// ── tiny CLI ─────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? fallback : argv[i + 1]
}
const has = (name) => argv.includes(`--${name}`)

const HOST = `${process.platform}-${process.arch}`
const TARGET = flag('target', HOST)
const FORCE = has('force')
const ONLY = (flag('only') || '').split(',').filter(Boolean)

if (!TARGETS[TARGET]) {
  console.error(`Unsupported target "${TARGET}". Known: ${Object.keys(TARGETS).join(', ')}`)
  process.exit(1)
}
const spec = TARGETS[TARGET]
const OUT = path.join(VENDOR, TARGET)
const wanted = (step) => ONLY.length === 0 || ONLY.includes(step)

// ── helpers ──────────────────────────────────────────────────────────────────
const log = (...a) => console.log('  ', ...a)
const step = (name) => console.log(`\n▸ ${name}`)

async function exists(p) {
  try { await fs.access(p); return true } catch { return false }
}

/** Download to the shared cache; skip if already there (unless --force). */
async function fetchCached(url, name) {
  await fs.mkdir(CACHE, { recursive: true })
  const dest = path.join(CACHE, name)
  if (!FORCE && await exists(dest)) {
    log(`cached  ${name}`)
    return dest
  }
  log(`fetch   ${url}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  const total = Number(res.headers.get('content-length') || 0)
  const tmp = `${dest}.part`
  let seen = 0
  let lastPrint = 0
  const body = Readable.fromWeb(res.body)
  body.on('data', (chunk) => {
    seen += chunk.length
    const now = Date.now()
    if (now - lastPrint > 1000) {
      lastPrint = now
      const pct = total ? ` ${((seen / total) * 100).toFixed(0)}%` : ''
      process.stdout.write(`\r           ${(seen / 1e6).toFixed(0)} MB${pct}   `)
    }
  })
  await pipeline(body, createWriteStream(tmp))
  process.stdout.write('\r')
  await fs.rename(tmp, dest)
  log(`saved   ${name} (${((await fs.stat(dest)).size / 1e6).toFixed(0)} MB)`)
  return dest
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} → exit ${r.status}`)
}

async function untar(archive, dest, strip = 0) {
  await fs.mkdir(dest, { recursive: true })
  run('tar', ['-xf', archive, '-C', dest, ...(strip ? [`--strip-components=${strip}`] : [])])
}

async function unzip(archive, dest) {
  await fs.mkdir(dest, { recursive: true })
  run('unzip', ['-q', '-o', archive, '-d', dest])
}

async function rmrf(p) { await fs.rm(p, { recursive: true, force: true }) }

const pythonExe = () => path.join(OUT, 'python', ...spec.pythonBin)
const sitePackages = () => path.join(OUT, 'python', ...spec.sitePackages)

// ── steps ────────────────────────────────────────────────────────────────────

async function stagePython() {
  step('Python runtime')
  const dir = path.join(OUT, 'python')
  if (!FORCE && await exists(pythonExe())) { log('already staged'); return }
  await rmrf(dir)
  const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${PIN.python.release}/${spec.python}`
  const tgz = await fetchCached(url, spec.python)
  // The archive contains a single top-level "python/" directory.
  await untar(tgz, OUT)
  log(`CPython ${PIN.python.version} → ${path.relative(ROOT, dir)}`)
}

async function stageDeps() {
  step('Backend dependencies')
  const marker = path.join(sitePackages(), '.theratrack-deps-ok')
  if (!FORCE && await exists(marker)) { log('already installed'); return }

  const reqs = path.join(ROOT, 'backend', 'requirements.txt')
  if (!await exists(reqs)) {
    throw new Error('backend/requirements.txt missing — run the uv export from CLAUDE.md first')
  }

  // The desktop build additionally needs the SQLCipher driver. sqlcipher3-wheels
  // ships prebuilt wheels with SQLCipher statically linked for both macOS arm64
  // and Windows x64 and exposes the same `sqlcipher3` module the app imports —
  // no Homebrew, no compiler, on either platform.
  const extra = path.join(CACHE, 'requirements-desktop.txt')
  const base = await fs.readFile(reqs, 'utf8')

  // MLX is the local-LLM runtime on Apple Silicon and exists nowhere else, so it
  // is added only for that target. The local chat/protocol model is text-only
  // (see local_backend.py), served by mlx_lm.server — no mlx-vlm needed, which
  // also skips its heavy transitive deps (opencv, pyarrow, datasets). Other
  // targets ship Ollama instead.
  const mlx = TARGET === 'darwin-arm64' ? '\nmlx-lm>=0.21.0' : ''

  await fs.writeFile(extra, `${base}\nsqlcipher3-wheels==0.5.7\nhuggingface-hub${mlx}\n`)

  if (TARGET === HOST) {
    run(pythonExe(), ['-m', 'pip', 'install', '--upgrade', 'pip'])
    run(pythonExe(), ['-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', '-r', extra])
  } else {
    // Cross-staging. pip is the wrong tool here: `--platform` only filters wheel
    // tags, it still evaluates environment markers against the *host*, so
    // Windows-only requirements (colorama, win32-setctime, greenlet) silently
    // disappear and the resulting tree is broken. uv resolves markers for the
    // requested platform, so it produces the same set a build on Windows would.
    requireTool('uv', 'https://docs.astral.sh/uv/getting-started/installation/')
    log(`cross-installing for ${spec.uvPlatform} (host is ${HOST})`)
    run('uv', [
      'pip', 'install',
      '--python-platform', spec.uvPlatform,
      '--python-version', PIN.python.version.split('.').slice(0, 2).join('.'),
      '--target', sitePackages(),
      '-r', extra,
    ])
  }

  // Precompile: the installed bundle is read-only, so nothing can write a .pyc at
  // import time — without this every backend start recompiles the whole dependency
  // tree from source. .pyc files are platform-independent for a given CPython
  // version, so the host interpreter can do this for a cross-staged target too.
  log('precompiling bytecode')
  spawnSync(hostPython(), ['-m', 'compileall', '-q', '-j', '0', sitePackages()], { stdio: 'ignore' })

  await fs.writeFile(marker, new Date().toISOString())
  log('installed')
}

/**
 * A host interpreter usable for cross-resolution (pip only, never shipped).
 * The staged host runtime is preferred because it is guaranteed to have pip —
 * the uv-managed backend/.venv deliberately does not.
 */
function hostPython() {
  const candidates = [
    path.join(VENDOR, HOST, 'python', 'bin', 'python3'),
    path.join(VENDOR, HOST, 'python', 'python.exe'),
  ]
  return candidates.find(existsSync) || (HOST.startsWith('win32') ? 'python' : 'python3')
}

async function stageOllama() {
  step('Ollama')
  const dir = path.join(OUT, 'ollama')
  const bin = path.join(dir, TARGET.startsWith('win32') ? 'ollama.exe' : 'ollama')
  if (!FORCE && await exists(bin)) { log('already staged'); return }
  await rmrf(dir)
  const file = spec.ollama.split('/').pop()
  const archive = await fetchCached(spec.ollama, file)
  if (file.endsWith('.zip')) await unzip(archive, dir)
  else await untar(archive, dir)
  // The darwin tarball nests the binary under bin/; flatten so the path is stable.
  const nested = path.join(dir, 'bin', 'ollama')
  if (await exists(nested)) {
    await fs.rename(nested, path.join(dir, 'ollama'))
    await rmrf(path.join(dir, 'bin'))
  }
  if (!await exists(bin)) throw new Error(`ollama binary not found at ${bin}`)
  if (!TARGET.startsWith('win32')) await fs.chmod(bin, 0o755)
  log(`ollama ${PIN.ollama}`)
}

async function stageWhisper() {
  step('whisper.cpp')
  const dir = path.join(OUT, 'whisper')
  const bin = path.join(dir, TARGET.startsWith('win32') ? 'whisper-cli.exe' : 'whisper-cli')
  if (!FORCE && await exists(bin)) { log('already staged'); return }
  await rmrf(dir)
  await fs.mkdir(dir, { recursive: true })

  if (spec.whisperZip) {
    // Windows: upstream ships a prebuilt CLI (+ OpenBLAS DLLs).
    const archive = await fetchCached(spec.whisperZip, spec.whisperZip.split('/').pop())
    const tmp = path.join(CACHE, 'whisper-win')
    await rmrf(tmp)
    await unzip(archive, tmp)
    // The zip nests everything one level (Release/ or similar) — flatten it.
    const flatten = async (from) => {
      for (const entry of await fs.readdir(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name)
        if (entry.isDirectory()) await flatten(src)
        else await fs.copyFile(src, path.join(dir, entry.name))
      }
    }
    await flatten(tmp)
    if (!await exists(bin)) throw new Error(`whisper-cli.exe not found in ${spec.whisperZip}`)
    log(`whisper.cpp ${PIN.whisper} (prebuilt)`)
    return
  }

  // macOS: no official prebuilt CLI, so build one. Static (BUILD_SHARED_LIBS=OFF)
  // so the result is a single relocatable binary with no dylib rpath fixups, and
  // with the Metal shaders embedded so there is no .metal file to ship alongside.
  if (TARGET !== HOST) throw new Error('whisper.cpp for macOS must be built on macOS')
  requireTool('cmake', 'brew install cmake')
  const srcTgz = await fetchCached(
    `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${PIN.whisper}.tar.gz`,
    `whisper.cpp-${PIN.whisper}.tar.gz`,
  )
  const src = path.join(CACHE, `whisper-src-${PIN.whisper}`)
  await rmrf(src)
  await fs.mkdir(src, { recursive: true })
  await untar(srcTgz, src, 1)
  const build = path.join(src, 'build')
  run('cmake', [
    '-S', src, '-B', build,
    '-DCMAKE_BUILD_TYPE=Release',
    '-DBUILD_SHARED_LIBS=OFF',
    '-DGGML_METAL=ON',
    '-DGGML_METAL_EMBED_LIBRARY=ON',
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_SERVER=OFF',
  ])
  run('cmake', ['--build', build, '--config', 'Release', '--target', 'whisper-cli', '-j', String(os.cpus().length)])
  await fs.copyFile(path.join(build, 'bin', 'whisper-cli'), bin)
  await fs.chmod(bin, 0o755)
  log(`whisper.cpp ${PIN.whisper} (built, static + Metal)`)
}

async function stageFfmpeg() {
  step('ffmpeg')
  const dir = path.join(OUT, 'ffmpeg')
  const bin = path.join(dir, TARGET.startsWith('win32') ? 'ffmpeg.exe' : 'ffmpeg')
  if (!FORCE && await exists(bin)) { log('already staged'); return }
  await fs.mkdir(dir, { recursive: true })
  const archive = await fetchCached(spec.ffmpeg, spec.ffmpeg.split('/').pop())
  await fs.copyFile(archive, bin)
  if (!TARGET.startsWith('win32')) await fs.chmod(bin, 0o755)
  log(`ffmpeg ${PIN.ffmpeg}`)
}

async function stageHfModels() {
  step('HuggingFace models (RAG + TTS weights)')
  const dir = path.join(VENDOR, 'shared', 'hf')
  await fs.mkdir(dir, { recursive: true })
  // Always the host interpreter: for a cross-staged target, pythonExe() is a
  // binary this machine cannot run. The cache is shared across targets anyway.
  const py = hostPython()

  for (const { repo, why, ignore } of HF_MODELS) {
    log(`${repo}  (${why})`)
    const code = `
import os
os.environ.pop("HF_HUB_OFFLINE", None)
os.environ.pop("TRANSFORMERS_OFFLINE", None)
os.environ["HF_HOME"] = ${JSON.stringify(dir)}
from huggingface_hub import snapshot_download
p = snapshot_download(${JSON.stringify(repo)}, ignore_patterns=${JSON.stringify(ignore || [])})
print("   ->", p)
`
    const r = spawnSync(py, ['-c', code], { stdio: 'inherit' })
    if (r.status !== 0) {
      console.warn(`   ⚠︎  could not stage ${repo} — feature falls back to unavailable`)
    }
  }
}

function requireTool(tool, hint) {
  const r = spawnSync(tool, ['--version'], { stdio: 'ignore' })
  if (r.status !== 0) throw new Error(`${tool} is required (${hint})`)
}

async function writeManifest() {
  const manifest = {
    target: TARGET,
    stagedAt: new Date().toISOString(),
    stagedOn: HOST,
    pins: PIN,
    hfModels: HF_MODELS.map((m) => m.repo),
    note: 'Ollama models and the whisper transcription model are downloaded by first-run setup.',
  }
  await fs.writeFile(path.join(OUT, 'VENDOR.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

// ── main ─────────────────────────────────────────────────────────────────────
const STEPS = [
  ['python', stagePython],
  ['deps', stageDeps],
  ['ollama', stageOllama],
  ['whisper', stageWhisper],
  ['ffmpeg', stageFfmpeg],
  ['hf', stageHfModels],
]

console.log(`Staging vendor runtime for ${TARGET} (host ${HOST})`)
await fs.mkdir(OUT, { recursive: true })
for (const [name, fn] of STEPS) {
  if (!wanted(name)) continue
  if (name === 'ollama' && TARGET !== 'win32-x64') {
    log('skip ollama — only win32-x64 needs it, MLX serves darwin-arm64')
    continue
  }
  await fn()
}
await writeManifest()

const du = spawnSync('du', ['-sh', OUT], { encoding: 'utf8' })
console.log(`\n✓ vendor/${TARGET} ready${du.stdout ? ` — ${du.stdout.trim().split('\t')[0]}` : ''}`)
