# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

TheraTrack — companion app for psychotherapists: education-requirement tracking (PT-RL),
patient/session management, session protocols with local + cloud AI, supervision, and
German tax/finance planning. UI language is German; code and comments are English.

Two deployment targets share one codebase:

| | Desktop (Electron) | Cloud (Azure) |
|---|---|---|
| DB | SQLite + SQLCipher (`sqlite:///./theratrack.db`) | PostgreSQL (`DB_URL`) + platform TDE |
| Auth | local username/password → JWT | Microsoft Entra ID (MSAL) |
| AI | local MLX (Apple Silicon) / Ollama (Windows) | Azure OpenAI / Anthropic / Google |

## Layout

- [backend/app/api/](backend/app/api/) — FastAPI routers, one per domain (`sessions`, `patients`,
  `protocols`, `education`, `finances`, `supervision`, `wiki`, `ai_completion`, …). Registered in
  [backend/app/main.py](backend/app/main.py).
- [backend/app/db/model/model.py](backend/app/db/model/model.py) — all SQLAlchemy models (single file).
- [backend/app/db/connection.py](backend/app/db/connection.py) — engine factory; SQLCipher for SQLite,
  raises `DatabaseLocked` → HTTP 423 when the vault is locked.
- [backend/app/paths.py](backend/app/paths.py) — where the DB, vault, uploads and Chroma store live.
  Relative to `backend/` in dev; under `THERATRACK_DATA_DIR` (the per-user data dir) in the
  packaged app, whose bundle is read-only. Never hard-code a writable path elsewhere.
- [backend/app/services/](backend/app/services/) — AI providers, RAG/RAPTOR, import, TTS, backup.
- [backend/app/services/local_backend.py](backend/app/services/local_backend.py) — which local runtime
  (MLX or Ollama) and which model serves each role. MLX is the default on darwin-arm64;
  `THERATRACK_LOCAL_BACKEND=mlx|ollama` overrides. keep_alive/num_ctx/pulls are Ollama-only and are
  gated behind its `MANAGES_RESIDENCY` / `CAN_PULL` flags — never send them unconditionally.
- [backend/app/utils/](backend/app/utils/) — vault, encryption, EPM billing, tax calculator, auth.
- [frontend/src/pages/](frontend/src/pages/) — one page per route; [frontend/src/services/api.ts](frontend/src/services/api.ts)
  is the axios client (base URL from `VITE_API_URL`, default `http://localhost:8000`).
- [electron/main.js](electron/main.js) — spawns the local LLM server (MLX on :8080, else Ollama on
  :11434) + uvicorn (port 8000), loads the frontend.
  [electron/runtime.js](electron/runtime.js) resolves the bundled binaries and builds the child
  environments; [electron/setup.js](electron/setup.js) is the first-run model download.
- [scripts/vendor.mjs](scripts/vendor.mjs) — stages CPython, whisper.cpp and ffmpeg into
  `electron/vendor/<target>/` for the self-contained build, plus Ollama on `win32-x64` only
  (darwin-arm64 runs MLX, so the bundled binary would never execute). On `darwin-arm64` it also
  installs `mlx-lm`/`mlx-vlm` into the staged CPython. After a dependency change re-stage with
  `--only deps --force` — the step otherwise skips itself on a marker file and ships stale deps.

## Commands

Backend is managed with **uv**; `backend/pyproject.toml` is the single source of dependencies.
Never hand-edit `requirements.txt` — it is generated for Azure/Oryx.

```bash
cd backend
uv sync                                   # install deps + dev group
uv sync --extra mlx                       # + MLX local inference (Apple Silicon only)
uv run uvicorn app.main:app --reload      # dev server on :8000
uv run pytest                             # tests (testpaths = tests)
uv add <pkg>                              # add dependency (edits pyproject.toml)
uv export --no-hashes --no-emit-project --format requirements-txt -o requirements.txt

cd frontend
npm run dev                               # vite dev server on :3000/:5173
npm run build                             # tsc && vite build — use to typecheck

cd electron && NODE_ENV=development npm run dev   # expects uvicorn already running

node scripts/vendor.mjs                   # stage the bundled runtime (Python, Ollama,
                                          # whisper.cpp, ffmpeg) into electron/vendor/
node scripts/vendor.mjs --only deps --force  # re-stage backend deps after a dependency change
./scripts/build-dmg.sh --plain            # DMG without baked-in keys (see RELEASING.md)
cd electron && npm run build:mac          # self-contained DMG  → dist-electron/
```

The desktop build ships every runtime it needs and downloads the model weights on
first launch — see [BUILD_DESKTOP.md](BUILD_DESKTOP.md).

Local inference on Apple Silicon: `uv sync --extra mlx`, then
`mlx_lm.server --model mlx-community/Qwen3-14B-4bit --port 8080` (port 8080 — the backend
owns 8000). Text-only — no local vision (a large enough multimodal model OOMs on 24 GB
unified-memory Macs; cloud providers do image analysis instead). Off Apple Silicon the
app falls back to Ollama; see [backend/ENV_SETUP.md](backend/ENV_SETUP.md).

SQLCipher extra (desktop only): `uv sync --extra encryption`; on macOS `brew install sqlcipher`
first and set `C_INCLUDE_PATH`/`LIBRARY_PATH` — see [backend/SECURITY.md](backend/SECURITY.md).

CI ([.github/workflows/backend-tests.yml](.github/workflows/backend-tests.yml)) runs pytest on a
lightweight dep subset; the heavy ML stack (chromadb, sentence-transformers, kokoro) is imported
lazily and never at CI import time — keep it that way.

## Conventions

- **Encryption is mandatory, never optional.** Desktop DB is unlocked by the login password via
  [backend/app/utils/vault.py](backend/app/utils/vault.py); the master key lives only in memory.
  Never add a plaintext-SQLite fallback, never persist the key, never log key material or patient data.
- **Patient data is sensitive.** No PII in logs, error messages, or third-party payloads beyond the
  chosen AI provider. Media and Chroma payloads are encrypted (`media_crypto.py`, `chroma_crypto.py`).
- New API surface: add a router in `app/api/`, register it in `main.py`, guard with
  `Depends(get_current_user)` from [backend/app/api/dependencies.py](backend/app/api/dependencies.py).
- ML/AI imports stay lazy (inside functions) so the app and tests start without the heavy stack.
- Add pytest coverage in [backend/tests/](backend/tests/) for crypto, tool executors, and API routers.
- Frontend has no test runner; `npm run build` is the typecheck gate.


## Reference docs

[README.md](README.md) · [SETUP.md](SETUP.md) · [backend/README.md](backend/README.md) ·
[backend/SECURITY.md](backend/SECURITY.md) · [backend/ENV_SETUP.md](backend/ENV_SETUP.md) ·
[BUILD_DESKTOP.md](BUILD_DESKTOP.md) · [RELEASING.md](RELEASING.md) ·
[docs/SUPERVISION_PLAN.md](docs/SUPERVISION_PLAN.md) · [docs/AI_TOOLS.md](docs/AI_TOOLS.md)
