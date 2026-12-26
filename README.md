# TheraTrack

A comprehensive companion app for psychotherapists to monitor education requirements, manage sessions and patients, and plan personal finances.

## Tech Stack

- **Frontend**: React 18 with TypeScript, Vite, React Router, Recharts, react-big-calendar
- **Backend**: FastAPI (Python)
- **Database**: SQLite (desktop) / PostgreSQL (cloud, configurable via `DB_URL`)
- **Authentication**: Local JWT login (desktop branch) / Microsoft Entra ID via MSAL (cloud branch)
- **AI**: Local MLX on Apple Silicon (`mlx-community/Qwen3-14B-4bit` chat/protocols, text-only,
  `mlx-community/Qwen3.5-2B-4bit` inline suggestions), Ollama elsewhere, + cloud
  Azure OpenAI / Anthropic / Google, switchable per user — see [docs/AI_TOOLS.md](docs/AI_TOOLS.md)
- **Deployment**: Electron desktop app (desktop branch) / Azure App Service (main branch)

## Project Structure

```
TheraTrack/
├── backend/           # FastAPI backend
│   ├── app/
│   │   ├── api/       # API routes (auth, education, sessions, patients, finances, protocols, ai)
│   │   ├── db/        # Database models and connection
│   │   ├── services/  # Business logic (import, AI providers, RAG/RAPTOR, TTS)
│   │   └── utils/     # Utilities (tax calculator, encryption, etc.)
│   │   └── main.py    # FastAPI app entry point
│   ├── scripts/       # Migration and data scripts
│   └── requirements.txt
├── electron/          # Electron desktop wrapper
│   ├── main.js        # Main process — spawns uvicorn, creates BrowserWindow
│   ├── preload.js
│   └── package.json
├── frontend/          # React frontend
│   ├── src/
│   │   ├── components/
│   │   ├── context/   # AuthContext (local JWT auth)
│   │   ├── pages/
│   │   ├── services/  # API clients (api.ts, aiService.ts)
│   │   └── App.tsx
│   └── package.json
└── README.md
```

## Setup

### Backend

1. Create virtual environment:
```bash
cd backend
python3.13 -m venv venv
source venv/bin/activate  # On Windows: venv\Scripts\activate
```

2. Install dependencies:
```bash
pip install -r requirements.txt
```

3. Set environment variables (optional — defaults work for desktop):
```bash
export DB_URL=sqlite:///./theratrack.db   # default
export SECRET_KEY=your-secret-key-here
```

4. Start server (DB and seed data created automatically on first run):
```bash
uvicorn app.main:app --reload
```

### Frontend

1. Install dependencies:
```bash
cd frontend
npm install
```

2. Start development server:
```bash
npm run dev
```

### Electron (desktop app)

```bash
# Terminal 1 — backend
cd backend && uvicorn app.main:app --reload

# Terminal 2 — frontend dev server
cd frontend && npm run dev

# Terminal 3 — Electron
cd electron && npm install && NODE_ENV=development npm run dev
```

### AI (local)

Two local runtimes are supported. The backend picks one at import time and
`THERATRACK_LOCAL_BACKEND=mlx|ollama` overrides the choice.

**MLX — the default on Apple Silicon.** A text-only model covers chat and
protocol generation. No local vision — a multimodal model large enough to be
worth it (e.g. Qwen3.8-27B-4bit) OOMs on 24 GB unified-memory Macs; cloud
providers (Azure/Google/Anthropic) still do image analysis.

```bash
uv sync --extra mlx

mlx_lm.server --model mlx-community/Qwen3-14B-4bit --port 8080
```

Port 8080, not 8000 — the FastAPI backend itself listens on 8000. The server is
expected at `http://localhost:8080/v1`; override with `MLX_BASE_URL`. Weights
(~7.7 GB for the 14B) are pulled from the Hugging Face Hub on first load and
cached under `HF_HOME`. No API key required.

The small inline model (`mlx-community/Qwen3.5-2B-4bit`, ~1.4 GB) is loaded on
demand the first time inline suggestions fire.

**Ollama — the fallback on everything else** (notably Windows, where MLX does
not exist):

```bash
ollama serve
ollama pull qwen3:14b          # Protocol generation, chat & text work
ollama pull qwen3.5:2b         # Fast inline autocomplete
```

Ollama is expected at `http://localhost:11434`; override with `OLLAMA_BASE_URL`.
No API key required.

Cloud providers (Azure OpenAI, Anthropic, Google) are optional and configured
in-app under **Einstellungen → KI** or via env vars — see
[backend/ENV_SETUP.md](backend/ENV_SETUP.md) and [docs/AI_TOOLS.md](docs/AI_TOOLS.md).

## Local AI & RAG Setup

TheraTrack can augment AI protocol generation with locally retrieved context (e.g. the ICD-10-GM catalog). All retrieval runs locally: documents are embedded with German-MedBERT and stored in an embedded ChromaDB instance — no separate server process and no external API calls for embedding or retrieval.

### Ingest the ICD-10-GM catalog

```bash
python backend/scripts/ingest_document.py --file path/to/icd10gm.pdf --collection icd10
```

### Ingest any additional context document

```bash
python backend/scripts/ingest_document.py --file path/to/other.pdf --collection custom_name
```

The collection name is how different document types are organised. Re-running the script for an existing collection clears it and re-ingests, so documents can be updated at any time.

### Notes

- The ChromaDB database persists at `backend/data/chroma` and survives server restarts.
- The German-MedBERT embedding model (`smanjil/German-MedBERT`) is downloaded automatically on first run (~400 MB) and cached locally afterwards.

## Features

- **Authentication**: Local username/password login with JWT (desktop); first-run creates account
- **Education Tracking**: Monitor progress toward certification requirements (PT-RL)
- **Session Management**: Track and import therapy sessions with patients
- **Patient Management**: Encrypted patient records with AI chat widget
- **Financial Planning**: German tax calculations, loan planning, scenario analysis
- **Calendar/Planner**: Interactive session scheduling (react-big-calendar)
- **Protocols**: Session notes with file attachments
- **AI — Protocol Generation**: `POST /api/ai/generate-protocol` — structured Verlaufsprotokoll from transcript
- **AI — Inline Suggestions**: `POST /api/ai/inline-suggest` — short text continuations
- **AI — Patient Chat & Assistant**: session/patient-aware chat with ~39 function-calling tools
  (read tools + `propose_*` write tools reviewed before they touch the DB) — see [docs/AI_TOOLS.md](docs/AI_TOOLS.md)

All AI endpoints work against any of the four providers (local MLX/Ollama, Azure
OpenAI, Anthropic, Google), selected per request — see
[docs/AI_TOOLS.md](docs/AI_TOOLS.md) for the endpoint list, tool registry, and
provider-routing details.
