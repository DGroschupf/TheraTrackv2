# Building the self-contained desktop app

The desktop build ships everything it needs. A user installs one file and gets a
working TheraTrack — no Python, no Homebrew, no Ollama.app, no ffmpeg, no
whisper.cpp, no `pip install`. The only thing that happens over the network is a
one-time model download on first launch.

| | inside the installer | first launch downloads | later, on first use |
|---|---|---|---|
| Runtime | CPython 3.12 + every backend dependency (incl. SQLCipher, Torch, ChromaDB, espeak-ng) | — | — |
| Local LLM (macOS arm64) | CPython + `mlx-lm` | `mlx-community/Qwen3-14B-4bit` — chat & protocols, text-only (7.7 GB) | `mlx-community/Qwen3.5-2B-4bit` inline (1.4 GB) |
| Local LLM (Windows x64) | Ollama server + CLI | `qwen3:14b` — chat & protocols (9.3 GB) | `qwen3.5:2b` inline (2.7 GB) |
| Speech-to-text | whisper.cpp CLI, ffmpeg | `ggml-large-v3-turbo.bin` (1.6 GB) | — |
| Embeddings / TTS | German-MedBERT, Kokoro-82M weights | — | — |

Weights are downloaded rather than bundled because bundling them would make a
~24 GB installer that has to be re-downloaded in full for every app update.

Of those, only the chat model and the transcription model are fetched before the
app opens — about 9 GB on MLX, 11 GB on Ollama. Local vision (image analysis) is
not available under MLX — the multimodal model that provided it (Qwen3.8-27B-4bit)
OOM'd on 24 GB unified-memory Macs; cloud providers (Azure/Google/Anthropic) still
do image analysis. The inline-completion model is
fetched the first time a feature actually calls for it
(`model_registry.ensure_available()`), because plenty of installs never use
either. Everything is resumable and idempotent, and once a model is on disk the
app never needs the network for it again.

## Targets

| target | build host | status |
|---|---|---|
| `darwin-arm64` — DMG | macOS | built and launch-tested |
| `win32-x64` — NSIS installer | **Windows** | runtime fully staged; the installer itself cannot be produced on macOS (see below) |
| `win32-x64` — portable ZIP | macOS or Windows | cross-buildable |

**The Windows `.exe` installer must be built on Windows.** Everything else
cross-builds fine from macOS — `npm run build:win` produces a complete
`dist-electron/win-unpacked/` tree — but NSIS' `makensis` then fails packing it:

```
File: failed creating mmap of "…/theratrack-desktop-1.0.0-x64.nsis.7z"
⨯ makensis process failed ERR_ELECTRON_BUILDER_CANNOT_EXECUTE
```

The macOS build of makensis cannot memory-map a payload this large (~1 GB
compressed). Run the same command on Windows and it succeeds. As a stopgap from
macOS, `npm run build:win:zip` packs the identical tree as a portable ZIP that a
user unpacks and runs directly.

## Build

```bash
# 1. Stage the third-party runtime (once per target; ~3 GB, cached in .vendor-cache/)
node scripts/vendor.mjs                      # host platform
node scripts/vendor.mjs --target win32-x64   # Windows

# 2. Build
cd electron
npm run build:mac       # → dist-electron/TheraTrack-<version>-arm64.dmg  (~1.4 GB)
npm run build:win       # → dist-electron/TheraTrack Setup <version>.exe   (on Windows)
npm run build:win:zip   # → dist-electron/TheraTrack-<version>-win.zip     (anywhere, ~3.4 GB)
```

Staging requires `uv` (already the backend's package manager) and, on macOS,
`cmake` — whisper.cpp has no prebuilt macOS CLI, so it is compiled from source
into a single static binary with Metal support.

`npm run build:mac` / `build:win` run the frontend build first (`npm run prebuild`),
so `frontend/dist` is always current.

Useful flags for `scripts/vendor.mjs`:

```bash
node scripts/vendor.mjs --only python,deps   # redo just those steps
node scripts/vendor.mjs --force              # ignore the download cache
```

> **After changing backend dependencies, re-stage them explicitly.**
> `stageDeps()` short-circuits on a `.theratrack-deps-ok` marker inside the staged
> site-packages, so a plain `node scripts/vendor.mjs` reports "already installed"
> and silently ships the *old* dependency tree. `scripts/build-dmg.sh` does not run
> vendor staging at all — it only builds the frontend and packages what is already
> in `electron/vendor/`. Force the one step that matters:
>
> ```bash
> node scripts/vendor.mjs --only deps --force
> ```
>
> This is what installs `mlx-lm` into the bundled CPython on `darwin-arm64`.
> Skip it and the packaged app starts, but every local AI call fails — the MLX
> server it tries to spawn is not there.

Everything it pins — CPython, Ollama, whisper.cpp, ffmpeg — is version-locked in
the `PIN` table at the top of the script and recorded in `vendor/<target>/VENDOR.json`
inside the built app, so a shipped build says exactly what it contains.

## What ends up where

Inside the app bundle (read-only):

```
Resources/backend/app/     the FastAPI backend (source only — no DB, no uploads)
Resources/frontend/dist/   the built UI
Resources/vendor/python/   CPython + site-packages, bytecode precompiled
                           (on darwin-arm64 this is also where mlx-lm lives —
                           MLX ships as a Python package, not as a separate binary)
Resources/vendor/whisper/  whisper-cli (static, Metal on macOS)
Resources/vendor/ffmpeg/   static ffmpeg
Resources/vendor/hf/       HuggingFace cache (HF_HOME), used strictly offline
```

No `Resources/vendor/ollama/` on darwin-arm64 — MLX serves that target and the
bundled Ollama binary would never run. win32-x64 gets one at that path (the
local-LLM fallback off Apple Silicon); `ollama/OLLAMA_MODELS` below is
Windows-only too.

Everything writable lives in the per-user data directory
(`~/Library/Application Support/TheraTrack` / `%APPDATA%\TheraTrack`):

```
data/         theratrack.db (SQLCipher), vault.json, uploads/, data/chroma/
models/       ggml-large-v3-turbo.bin
ollama/       OLLAMA_MODELS — the pulled LLM weights
logs/         theratrack.log (process output only; never patient data)
secret.key    JWT signing key, generated on first run
```

The split matters: the bundle is code-signed on macOS, so writing into it would
break the signature, and an app-directory install on Windows is not writable for
a normal user either. `backend/app/paths.py` resolves all of this from
`THERATRACK_DATA_DIR`, which `electron/runtime.js` sets. Unset — i.e. a dev
checkout — it falls back to the old relative paths, so `uv run uvicorn` behaves
exactly as before.

## Code signing (macOS)

Apple Silicon will not execute unsigned Mach-O binaries, and this bundle contains
many (CPython, Ollama, whisper.cpp, ffmpeg, every compiled Python extension). The
build therefore always signs:

- **With a "Developer ID Application" certificate in the keychain** (or `CSC_LINK`/
  `CSC_NAME` set), electron-builder does the real signing, using
  `electron/build/entitlements.mac.plist`. This is what a build for other people's
  machines needs; add notarization credentials (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`,
  `APPLE_TEAM_ID`) to get a Gatekeeper-clean DMG.
- **Without one**, `electron/build/after-pack.js` applies an ad-hoc signature. The
  app then runs on the machine that built it, and only there.

The entitlements allow unsigned executable memory and disable library validation —
CPython loads unsigned C extensions and llama.cpp JIT-compiles GPU kernels, both of
which the hardened runtime otherwise blocks. They also declare microphone and
camera access, with German usage strings, for session recording.

## First-run setup

`electron/setup.js` decides what is missing — under MLX an existence check for the
weights in the Hugging Face cache, under Ollama `/api/tags`, plus an existence check
for the whisper model either way — and `electron/setup.html` shows the German progress
window. Ollama pulls stream per-layer progress; the MLX download reports the cache
directory growing against the published repo size (huggingface_hub only prints
progress to a TTY); the whisper download resumes from a partial file via a `Range`
request. "Später" starts the app without the models —
it works, but local AI and transcription stay unavailable until setup is completed on a
later launch.

In a dev checkout this is skipped entirely (the developer's own MLX/Ollama and
whisper.cpp are used). Force it with `THERATRACK_FORCE_SETUP=1`.

### Models that arrive later

On the Ollama fallback nothing is pulled implicitly — a request for a model it does
not have just returns `model '...' not found` — so the backend does it.
`model_registry.ensure_available()` sits in front of every local generation, before
the GPU gate (a download must not occupy the slot other generations queue behind).
It pulls once per tag no matter how many callers arrive at the same time, and reports
progress through the existing `/api/ai/local-queue` snapshot, which the UI renders as
"Qwen 3.8 (27B) wird heruntergeladen… 42 %".

Inline completion is the exception: it fires on every keystroke and must never block
on a multi-GB download, so it starts the pull and then declines
(`ModelDownloading` → empty suggestion) until the model is there.

A foreground request that triggers a pull — the first image sent to the chat, say —
waits for it. That can outlast the frontend's HTTP timeout; the download continues
regardless and the retry is instant.

## Known gaps

- **Windows is staged but never executed.** The dependency tree is resolved with
  `uv --python-platform x86_64-pc-windows-msvc`, which evaluates environment markers
  for the target (pip's `--platform` does not — it silently drops `colorama`,
  `win32-setctime` and `greenlet`, leaving a broken tree). The result looks right —
  `win_amd64` `.pyd` extensions, `sqlcipher3`, `espeak-ng.dll`, no stray `.so` files —
  but nothing has actually run it. Smoke-test on Windows before shipping.
- **German TTS does not work**, independent of packaging: `tts_service.py` asks for
  Kokoro `lang_code='d'`, which mainline `kokoro` does not implement (it has no German).
  The weights are bundled, so adding a German-capable Kokoro fork to the dependencies is
  all that is missing.
- **Cloud AI keys are per install, not bundled.** The app ships no `.env`; Azure /
  Google / Anthropic credentials are entered under Einstellungen → KI-Anbieter and
  stored in the encrypted database (see backend/SECURITY.md → Cloud AI provider
  keys). A fresh install therefore starts with local AI only until keys are
  entered. Environment variables still take over when present, so server
  deployments are unchanged.
- **The ICD-10 retrieval collection is not shipped.** `backend/data/chroma` on a dev
  machine also holds patient protocol chunks, so it must never go into an installer.
  A fresh install has no `icd10` collection until documents are ingested; retrieval
  degrades to empty context until then.
