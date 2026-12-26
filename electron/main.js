const { app, BrowserWindow, dialog, ipcMain } = require('electron')

app.setName('TheraTrack')

const { spawn } = require('child_process')
const fs = require('fs')
const http = require('http')
const path = require('path')

const runtime = require('./runtime')
const setup = require('./setup')
const modelCatalog = require('./model-catalog')

const isDev = process.env.NODE_ENV === 'development'
const BACKEND_PORT = 8000
const FRONTEND_DEV_PORT = 3000
const OLLAMA_PORT = 11434

// mlx_lm.server's prompt cache (the KV state it keeps around per conversation
// to avoid re-processing the prefix on every turn) has no size limit by
// default — a single long-running chat can grow it unbounded and take down
// the whole machine (ml-explore/mlx-lm#883: 58k-token conversation, 10-20 GB
// of wired memory, kernel panic). --prompt-cache-bytes (mlx-lm >=0.31.0)
// caps it with LRU eviction instead. 4 GiB is comfortably below the headroom
// left by even the largest catalog model (Ministral-3-14B, 8.42 GB) on the
// 24 GB Macs this app targets.
const MLX_PROMPT_CACHE_BYTES = 4 * 1024 ** 3

let backendProcess = null
let ollamaProcess = null
let mlxProcess = null
let mlxControlServer = null
let mlxControlUrl = null
let mainWindow = null
let setupWindow = null
let logStream = null

// True from app start until the main window exists, so the setup window closing
// (which briefly leaves zero windows open) is not mistaken for "user quit".
let starting = true

// ── logging ──────────────────────────────────────────────────────────────────
// A packaged app has no terminal, so mirror child-process output into a log file
// under the user data dir. Never log request bodies — this file must stay free
// of patient data.

function log(tag, line) {
  const text = `[${new Date().toISOString()}] [${tag}] ${line}`
  console.log(text)
  try {
    if (!logStream) {
      logStream = fs.createWriteStream(path.join(runtime.logsDir(), 'theratrack.log'), { flags: 'a' })
    }
    logStream.write(`${text}\n`)
  } catch { /* logging must never take the app down */ }
}

function pipeLogs(proc, tag) {
  proc.stdout?.on('data', (d) => log(tag, d.toString().trim()))
  proc.stderr?.on('data', (d) => log(tag, d.toString().trim()))
}

// ── MLX (Apple Silicon) ──────────────────────────────────────────────────────

function isMlxRunning() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${runtime.MLX_PORT}/v1/models`, (res) =>
      resolve(res.statusCode < 500),
    )
    req.on('error', () => resolve(false))
    req.setTimeout(1000, () => { req.destroy(); resolve(false) })
  })
}

async function startMlx() {
  // A server the developer started by hand is reused; a second one on the same
  // port would only fail to bind.
  if (await isMlxRunning()) {
    log('mlx', `reusing the instance already listening on ${runtime.MLX_PORT}`)
    return
  }

  // mlx_lm.server, not mlx_vlm.server: the local chat/protocol model is
  // text-only (see local_backend.py for why) — mlx_vlm.server expects a
  // vision_config in the model's config.json and fails to load a plain
  // text checkpoint. Both serve the same OpenAI-compatible API.
  const args = [
    '-m', 'mlx_lm.server',
    '--port', String(runtime.MLX_PORT),
    '--prompt-cache-bytes', String(MLX_PROMPT_CACHE_BYTES),
  ]
  try {
    mlxProcess = spawn(runtime.pythonBin(), args, { env: runtime.mlxEnv() })
    pipeLogs(mlxProcess, 'mlx')
    mlxProcess.on('error', (err) => log('mlx', `failed to start: ${err.message}`))
    mlxProcess.on('exit', (code) => {
      if (code !== 0 && code !== null) log('mlx', `exited with code ${code}`)
      mlxProcess = null
    })
  } catch (err) {
    log('mlx', `failed to spawn: ${err.message}`)
  }
}

function waitForMlx(retries = 40) {
  return new Promise((resolve) => {
    const attempt = async () => {
      if (await isMlxRunning()) return resolve(true)
      if (retries-- <= 0) return resolve(false) // non-fatal: local AI degrades gracefully
      setTimeout(attempt, 500)
    }
    attempt()
  })
}

/** SIGTERM mlxProcess, escalating to SIGKILL if it doesn't exit within ~8s. */
function stopMlx() {
  return new Promise((resolve) => {
    if (!mlxProcess) return resolve()
    const proc = mlxProcess
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      resolve()
    }
    proc.once('exit', done)
    proc.kill('SIGTERM')
    setTimeout(() => {
      if (settled) return
      try { proc.kill('SIGKILL') } catch { /* already gone */ }
      done()
    }, 8000)
  })
}

/**
 * Loopback-only control surface for the backend to manage the mlx_lm.server
 * lifecycle it cannot own directly (it runs as a separate OS process spawned
 * by Electron). See app/services/mlx_residency.py: the backend owns the idle
 * policy, Electron just executes start/stop.
 */
function startMlxControlServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      if (req.url === '/mlx/ensure') {
        startMlx().then(waitForMlx).then((ok) => {
          res.writeHead(ok ? 200 : 503).end()
        })
        return
      }
      if (req.url === '/mlx/stop') {
        stopMlx().then(() => res.writeHead(200).end())
        return
      }
      res.writeHead(404).end()
    })
    server.listen(0, '127.0.0.1', () => {
      mlxControlServer = server
      mlxControlUrl = `http://127.0.0.1:${server.address().port}`
      log('mlx', `control server listening on ${mlxControlUrl}`)
      resolve()
    })
  })
}

/** Start whichever local inference runtime this machine uses. */
async function startLocalAi() {
  if (runtime.usesMlx()) {
    await startMlx()
    return waitForMlx()
  }
  await startOllama()
  return waitForOllama()
}

// ── Ollama ───────────────────────────────────────────────────────────────────

function isOllamaRunning() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${OLLAMA_PORT}`, (res) => resolve(res.statusCode === 200))
    req.on('error', () => resolve(false))
    req.setTimeout(1000, () => { req.destroy(); resolve(false) })
  })
}

async function startOllama() {
  // An already-running instance (dev machine, Ollama.app in the menu bar) is
  // reused as-is; starting a second server on the same port would just fail.
  if (await isOllamaRunning()) {
    log('ollama', 'reusing the instance already listening on 11434')
    return
  }

  const bin = runtime.ollamaBin()
  try {
    ollamaProcess = spawn(bin, ['serve'], { env: runtime.ollamaEnv() })
    pipeLogs(ollamaProcess, 'ollama')
    ollamaProcess.on('error', (err) => log('ollama', `failed to start: ${err.message}`))
    ollamaProcess.on('exit', (code) => {
      if (code !== 0 && code !== null) log('ollama', `exited with code ${code}`)
      ollamaProcess = null
    })
  } catch (err) {
    log('ollama', `failed to spawn: ${err.message}`)
  }
}

function waitForOllama(retries = 40) {
  return new Promise((resolve) => {
    const attempt = async () => {
      if (await isOllamaRunning()) return resolve(true)
      if (retries-- <= 0) return resolve(false) // non-fatal: local AI degrades gracefully
      setTimeout(attempt, 500)
    }
    attempt()
  })
}

// ── first-run model download ─────────────────────────────────────────────────

/**
 * Show the setup window if model weights are missing, and resolve once the user
 * has either finished the download or chosen to continue without it. Resolves
 * immediately when everything is already present.
 */
async function ensureModels() {
  // In a dev checkout the models live in the developer's own Ollama/whisper
  // install; only a packaged app owns its model store.
  if (isDev && process.env.THERATRACK_FORCE_SETUP !== '1') return

  let missing
  try {
    missing = await setup.missingAssets()
  } catch (err) {
    log('setup', `could not determine missing assets: ${err.message}`)
    return
  }
  if (missing.length === 0) return

  log('setup', `missing model assets: ${missing.map((m) => m.tag || 'whisper').join(', ')}`)

  return new Promise((resolve) => {
    setupWindow = new BrowserWindow({
      width: 660,
      height: 560,
      resizable: false,
      title: 'TheraTrack — Ersteinrichtung',
      webPreferences: {
        preload: path.join(__dirname, 'setup-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    })

    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      ipcMain.removeHandler('setup:list')
      ipcMain.removeHandler('setup:start')
      ipcMain.removeHandler('setup:skip')
      const win = setupWindow
      setupWindow = null
      if (win && !win.isDestroyed()) win.destroy()
      resolve()
    }

    ipcMain.handle('setup:list', () => ({
      required: missing.map(({ kind, tag, label, bytes }) => ({ kind, tag, label, bytes })),
      onDemand: setup.ON_DEMAND_MODELS.map(({ tag, label, bytes }) => ({ tag, label, bytes })),
    }))

    ipcMain.handle('setup:skip', finish)

    ipcMain.handle('setup:start', async () => {
      try {
        await setup.downloadAssets(missing, (p) => {
          if (setupWindow && !setupWindow.isDestroyed()) setupWindow.webContents.send('setup:progress', p)
        })
        if (setupWindow && !setupWindow.isDestroyed()) setupWindow.webContents.send('setup:done', true)
        log('setup', 'all model assets downloaded')
        finish()
      } catch (err) {
        log('setup', `download failed: ${err.message}`)
        // Re-check: a partial run may have completed some of the assets.
        try { missing = await setup.missingAssets() } catch { /* keep the old list */ }
        if (setupWindow && !setupWindow.isDestroyed()) {
          setupWindow.webContents.send('setup:error', `Download fehlgeschlagen: ${err.message}`)
        }
      }
    })

    setupWindow.on('closed', finish)
    setupWindow.loadFile(path.join(__dirname, 'setup.html'))
  })
}

// ── backend ──────────────────────────────────────────────────────────────────

function getOrCreateSecretKey() {
  const keyPath = path.join(app.getPath('userData'), 'secret.key')
  if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath, 'utf8').trim()
  const key = require('crypto').randomBytes(32).toString('hex')
  fs.writeFileSync(keyPath, key, { mode: 0o600 })
  return key
}

function startBackend() {
  const python = runtime.pythonBin()
  const backendDir = runtime.backendDir()
  log('backend', `python=${python} cwd=${backendDir} data=${runtime.dataDir()}`)

  backendProcess = spawn(python, [
    '-m', 'uvicorn', 'app.main:app',
    '--host', '127.0.0.1',
    '--port', String(BACKEND_PORT),
  ], {
    cwd: backendDir,
    env: runtime.backendEnv(getOrCreateSecretKey(), mlxControlUrl),
  })

  pipeLogs(backendProcess, 'backend')
  backendProcess.on('error', (err) => log('backend', `failed to start: ${err.message}`))
  backendProcess.on('exit', (code) => {
    if (code !== 0 && code !== null) log('backend', `exited with code ${code}`)
  })
}

function waitForBackend(retries = 120) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(`http://127.0.0.1:${BACKEND_PORT}/api/health`, (res) => {
        if (res.statusCode === 200) return resolve()
        retry()
      })
      req.on('error', retry)
      req.setTimeout(1000, () => { req.destroy(); retry() })
    }
    const retry = () => {
      if (retries-- <= 0) return reject(new Error('Backend did not start in time'))
      setTimeout(attempt, 500)
    }
    attempt()
  })
}

// ── local model manager (Settings → KI & Automatisierung) ──────────────────
// Lets the user download/delete/pick from the curated MLX catalog. Only one
// download at a time — same single-flight reasoning as the first-run setup.
// Picking a different active model just writes the preference; it takes
// effect on the next app restart (the backend reads MLX_MODEL/MLX_MODEL_INLINE
// once at startup, see runtime.backendEnv()).

let modelDownloadTag = null

function registerModelIpc() {
  ipcMain.handle('models:list', () => {
    if (!runtime.usesMlx()) return { supported: false, models: [] }
    const prefs = runtime.readLocalModelPrefs()
    const activeProtocol = prefs.protocol || modelCatalog.DEFAULT_TAG.protocol
    const activeInline = prefs.inline || modelCatalog.DEFAULT_TAG.inline
    return {
      supported: true,
      downloading: modelDownloadTag,
      models: modelCatalog.ALL_MODELS.map((m) => ({
        ...m,
        present: setup.mlxModelPresent(m.tag),
        active: m.tag === (m.role === 'protocol' ? activeProtocol : activeInline),
      })),
    }
  })

  ipcMain.handle('models:download', async (_event, tag) => {
    const entry = modelCatalog.ALL_MODELS.find((m) => m.tag === tag)
    if (!entry) throw new Error('Unbekanntes Modell')
    if (modelDownloadTag) throw new Error('Es läuft bereits ein Modell-Download.')
    modelDownloadTag = tag
    try {
      await setup.pullMlxModel(tag, entry.bytes, (p) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('models:progress', { tag, ...p })
      })
      log('models', `downloaded ${tag}`)
    } finally {
      modelDownloadTag = null
    }
  })

  ipcMain.handle('models:delete', async (_event, tag) => {
    const entry = modelCatalog.ALL_MODELS.find((m) => m.tag === tag)
    if (!entry) throw new Error('Unbekanntes Modell')
    const prefs = runtime.readLocalModelPrefs()
    const active = prefs[entry.role] || modelCatalog.DEFAULT_TAG[entry.role]
    if (active === tag) {
      throw new Error('Dieses Modell ist aktiv. Bitte zuerst ein anderes Modell für diese Rolle aktivieren.')
    }
    await setup.deleteMlxModel(tag)
    log('models', `deleted ${tag}`)
  })

  ipcMain.handle('models:set-active', (_event, { tag, role }) => {
    const entry = modelCatalog.ALL_MODELS.find((m) => m.tag === tag && m.role === role)
    if (!entry) throw new Error('Unbekanntes Modell')
    if (!setup.mlxModelPresent(tag)) throw new Error('Modell ist noch nicht heruntergeladen.')
    const prefs = runtime.readLocalModelPrefs()
    prefs[role] = tag
    runtime.writeLocalModelPrefs(prefs)
    log('models', `set active ${role} = ${tag} (restart required)`)
  })
}

// ── main window ──────────────────────────────────────────────────────────────

async function createWindow() {
  const iconDir = isDev ? path.join(runtime.appDir(), 'frontend', 'public') : runtime.frontendDist()
  const iconPath = path.join(iconDir, process.platform === 'win32' ? '1-f8094381.ico' : 'icon.png')

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'TheraTrack',
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true,
    },
  })

  if (isDev) {
    await mainWindow.loadURL(`http://localhost:${FRONTEND_DEV_PORT}`)
    mainWindow.webContents.openDevTools()
  } else {
    await mainWindow.loadFile(path.join(runtime.frontendDist(), 'index.html'))
  }
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    const dockIcon = path.join(
      isDev ? path.join(runtime.appDir(), 'frontend', 'public') : runtime.frontendDist(),
      'icon.png',
    )
    if (fs.existsSync(dockIcon)) app.dock.setIcon(dockIcon)
  }

  registerModelIpc()

  if (runtime.usesMlx()) await startMlxControlServer()

  // best-effort; local AI features degrade gracefully if unavailable
  await startLocalAi()

  await ensureModels()

  // In dev mode, expect uvicorn to already be running; don't spawn a second one.
  if (!isDev) startBackend()

  try {
    await waitForBackend()
  } catch (err) {
    dialog.showErrorBox(
      'Startfehler',
      isDev
        ? 'Backend nicht erreichbar. Läuft uvicorn auf Port 8000?\n\ncd backend && uv run uvicorn app.main:app --reload'
        : 'Der Backend-Server konnte nicht gestartet werden.\n\n'
          + `Details stehen im Log:\n${path.join(runtime.logsDir(), 'theratrack.log')}`,
    )
    starting = false
    app.quit()
    return
  }

  await createWindow()
  starting = false

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) await createWindow()
  })
})

function stopChildren() {
  if (backendProcess) {
    backendProcess.kill()
    backendProcess = null
  }
  if (ollamaProcess) {
    ollamaProcess.kill()
    ollamaProcess = null
  }
  if (mlxProcess) {
    mlxProcess.kill()
    mlxProcess = null
  }
  if (mlxControlServer) {
    mlxControlServer.close()
    mlxControlServer = null
  }
}

app.on('window-all-closed', () => {
  if (starting) return // still booting: the setup window closed, the main one is next
  stopChildren()
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  stopChildren()
})
