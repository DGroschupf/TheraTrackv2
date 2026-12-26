/**
 * Where everything lives at runtime.
 *
 * The packaged app is fully self-contained: CPython (with every backend
 * dependency, including espeak-ng via the espeakng-loader wheel), Ollama,
 * whisper.cpp and ffmpeg are staged into Resources/vendor by scripts/vendor.mjs.
 * Nothing here ever falls back to a system install in a packaged build — if a
 * vendored binary is missing, that is a build bug and should surface as one.
 *
 * In a dev checkout the same functions prefer electron/vendor/<host> when it has
 * been staged and otherwise fall back to the developer's own tools (Homebrew
 * ollama, ~/dev/whisper.cpp, backend/.venv), so `npm run dev` keeps working
 * without a multi-GB staging step.
 */

const { app } = require('electron')
const fs = require('fs')
const os = require('os')
const path = require('path')

const isWin = process.platform === 'win32'
const exe = (name) => (isWin ? `${name}.exe` : name)

/**
 * Which local inference runtime this machine uses.
 *
 * MLX is Apple-Silicon-only, so it is the default there and Ollama serves
 * everywhere else (notably the win32-x64 build). THERATRACK_LOCAL_BACKEND
 * overrides it, and is passed through to the backend so both sides agree.
 */
const MLX_PORT = 8080
function localBackend() {
  const forced = (process.env.THERATRACK_LOCAL_BACKEND || '').trim().toLowerCase()
  if (forced === 'mlx' || forced === 'ollama') return forced
  return process.platform === 'darwin' && process.arch === 'arm64' ? 'mlx' : 'ollama'
}
const usesMlx = () => localBackend() === 'mlx' 

/** Root that holds the staged third-party runtime. */
function vendorDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'vendor')
    : path.join(__dirname, 'vendor', `${process.platform}-${process.arch}`)
}

/** Root of the app's own code (backend/, frontend/dist/). */
function appDir() {
  return app.isPackaged ? process.resourcesPath : path.join(__dirname, '..')
}

const backendDir = () => path.join(appDir(), 'backend')
const frontendDist = () => path.join(appDir(), 'frontend', 'dist')

function firstExisting(...candidates) {
  return candidates.find((c) => c && fs.existsSync(c)) || null
}

// ── per-user, writable state ────────────────────────────────────────────────
// The bundle itself is read-only (and code-signed on macOS), so every byte the
// app writes — database, vault, uploads, Chroma, downloaded models — goes here.

const userRoot = () => app.getPath('userData')
const dataDir = () => ensure(path.join(userRoot(), 'data'))
const modelsDir = () => ensure(path.join(userRoot(), 'models'))
const logsDir = () => ensure(path.join(userRoot(), 'logs'))

/**
 * Where the bundled Ollama keeps model weights.
 *
 * A machine that already runs Ollama has its models in ~/.ollama/models, often
 * tens of GB of them. Pointing the bundled server at its own private directory
 * would ignore all of that and re-download the same weights, so an existing
 * store wins whenever there is one. The app then finds qwen3 and friends
 * immediately, whether or not the user's own Ollama daemon happens to be
 * running.
 *
 * The trade-off is shared ownership: models pulled by TheraTrack land in that
 * store and survive uninstalling it. That is the right way round — they are the
 * user's weights, usable by their `ollama` CLI, and re-downloading 9 GB to
 * avoid leaving 9 GB behind is a bad deal.
 *
 * With no existing store, the app keeps its own under userData.
 */
function ollamaModelsDir() {
  const existing = path.join(os.homedir(), '.ollama', 'models')
  // `manifests` is what makes it a real store rather than an empty stub.
  if (fs.existsSync(path.join(existing, 'manifests'))) return existing
  return ensure(path.join(userRoot(), 'ollama'))
}

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── chosen local model, per role ────────────────────────────────────────────
// Which tag the user picked in Settings for the "protocol" (chat/protocol
// generation) and "inline" (completion) roles, overriding local_backend.py's
// built-in defaults. Read once at backend startup — switching models takes an
// app restart, same as any other env-var-driven backend setting.

function localModelPrefsPath() {
  return path.join(userRoot(), 'local_model_prefs.json')
}

function readLocalModelPrefs() {
  try {
    return JSON.parse(fs.readFileSync(localModelPrefsPath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeLocalModelPrefs(prefs) {
  fs.writeFileSync(localModelPrefsPath(), JSON.stringify(prefs, null, 2))
}

// ── vendored binaries ───────────────────────────────────────────────────────

function pythonBin() {
  const vendored = isWin
    ? path.join(vendorDir(), 'python', 'python.exe')
    : path.join(vendorDir(), 'python', 'bin', 'python3')
  return firstExisting(
    vendored,
    // dev fallbacks: the uv-managed venv from `uv sync`
    path.join(backendDir(), '.venv', 'bin', 'python'),
    path.join(backendDir(), '.venv', 'Scripts', 'python.exe'),
  ) || (isWin ? 'python' : 'python3')
}

function ollamaBin() {
  return firstExisting(
    path.join(vendorDir(), 'ollama', exe('ollama')),
    // dev fallbacks: a system Ollama install
    '/usr/local/bin/ollama',
    '/opt/homebrew/bin/ollama',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe'),
  ) || 'ollama'
}

function whisperBin() {
  return firstExisting(
    path.join(vendorDir(), 'whisper', exe('whisper-cli')),
    path.join(process.env.HOME || '', 'dev', 'whisper.cpp', 'build', 'bin', 'whisper-cli'),
  )
}

function ffmpegBin() {
  return firstExisting(
    path.join(vendorDir(), 'ffmpeg', exe('ffmpeg')),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
  ) || 'ffmpeg'
}

/** The transcription model — downloaded by first-run setup, not bundled. */
const whisperModelFile = 'ggml-large-v3-turbo.bin'
const whisperModelPath = () => path.join(modelsDir(), whisperModelFile)

/** Read-only HuggingFace cache staged into the bundle (German-MedBERT, Kokoro). */
function hfHome() {
  return firstExisting(
    path.join(vendorDir(), 'hf'),
    path.join(__dirname, 'vendor', 'shared', 'hf'),
  )
}

/**
 * Writable Hugging Face cache for the MLX weights.
 *
 * Deliberately *not* hfHome(): that one is staged into the read-only bundle and
 * pinned offline for the pre-shipped models (German-MedBERT, Kokoro). The MLX
 * weights are several GB, are downloaded on first use, and therefore need a
 * writable directory and network access. Reuses the user's own ~/.cache/hugging
 * face when it exists, so a model they already pulled is not fetched twice.
 */
function mlxCacheDir() {
  const existing = path.join(os.homedir(), '.cache', 'huggingface')
  if (fs.existsSync(existing)) return existing
  return ensure(path.join(userRoot(), 'huggingface'))
}

// ── process environments ────────────────────────────────────────────────────

/**
 * Environment for the MLX server. Unlike the backend's own environment this one
 * must stay online and writable — the weights are pulled from the Hub on first
 * run.
 */
function mlxEnv() {
  const env = {
    ...process.env,
    HF_HOME: mlxCacheDir(),
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',
  }
  delete env.HF_HUB_OFFLINE
  delete env.TRANSFORMERS_OFFLINE
  return env
}

/**
 * Environment for the bundled Ollama server. Models live in the user data
 * directory rather than ~/.ollama so uninstalling the app can reclaim them and
 * a system Ollama install (if any) keeps its own store untouched.
 */
function ollamaEnv() {
  return {
    ...process.env,
    OLLAMA_HOST: '127.0.0.1:11434',
    OLLAMA_MODELS: ollamaModelsDir(),
  }
}

/** Environment for the uvicorn backend. */
function backendEnv(secretKey, mlxControlUrl) {
  const env = {
    ...process.env,
    SECRET_KEY: secretKey,

    // Everything writable lands under the user data dir (see backend/app/paths.py).
    THERATRACK_DATA_DIR: dataDir(),

    // The bundle is read-only — never try to drop .pyc files into it.
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUNBUFFERED: '1',

    WHISPER_CLI: whisperBin() || '',
    WHISPER_MODEL: whisperModelPath(),
    FFMPEG_BIN: ffmpegBin(),

    ANONYMIZED_TELEMETRY: 'False',
    CHROMA_TELEMETRY_IMPL: 'chromadb.telemetry.product.posthog.NoopTelemetryClient',
  }

  env.THERATRACK_LOCAL_BACKEND = localBackend()
  if (usesMlx()) {
    env.MLX_BASE_URL = `http://127.0.0.1:${MLX_PORT}/v1/`
    // Lets the backend ask Electron (the mlx_lm.server process owner) to stop
    // it after an idle period and restart it on the next request — see
    // app/services/mlx_residency.py. Unset (and the feature no-ops) in a dev
    // checkout that never spawned the control server.
    if (mlxControlUrl) env.MLX_CONTROL_URL = mlxControlUrl
  }

  // User-picked model per role (Settings → KI & Automatisierung), else
  // local_backend.py's own default. Same env vars a developer would set by hand.
  const modelPrefs = readLocalModelPrefs()
  if (modelPrefs.protocol) env[usesMlx() ? 'MLX_MODEL' : 'OLLAMA_MODEL'] = modelPrefs.protocol
  if (modelPrefs.inline) env[usesMlx() ? 'MLX_MODEL_INLINE' : 'OLLAMA_MODEL_INLINE'] = modelPrefs.inline

  const hf = hfHome()
  if (hf) {
    // Models are pre-staged, so the hub must stay offline (matches app/main.py).
    env.HF_HOME = hf
    env.HF_HUB_OFFLINE = '1'
    env.TRANSFORMERS_OFFLINE = '1'
  }

  return env
}

module.exports = {
  appDir,
  backendDir,
  backendEnv,
  dataDir,
  ffmpegBin,
  frontendDist,
  hfHome,
  localBackend,
  localModelPrefsPath,
  logsDir,
  mlxCacheDir,
  mlxEnv,
  MLX_PORT,
  modelsDir,
  ollamaBin,
  ollamaEnv,
  ollamaModelsDir,
  pythonBin,
  readLocalModelPrefs,
  usesMlx,
  vendorDir,
  writeLocalModelPrefs,
  whisperBin,
  whisperModelFile,
  whisperModelPath,
}
