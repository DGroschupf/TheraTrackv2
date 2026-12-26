import asyncio
import logging
import os
import warnings

# Load .env from backend/ directory before anything else
try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), "..", ".env"))
except ImportError:
    pass  # python-dotenv not installed; use system env vars

# Must be set before any HuggingFace / transformers imports so the hub
# version-check network call never happens (model is already cached locally).
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

# Suppress the LOAD REPORT table that transformers prints when loading a
# checkpoint into a different architecture (German-MedBERT MLM head → BertModel).
logging.getLogger("transformers.modeling_utils").setLevel(logging.ERROR)
logging.getLogger("transformers").setLevel(logging.ERROR)

# Suppress the unauthenticated-HF-hub Python warning.
warnings.filterwarnings("ignore", message=".*unauthenticated.*", category=UserWarning)
warnings.filterwarnings("ignore", category=FutureWarning, module="transformers")

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from app import paths
from app.api import (
    ai_completion,
    ai_providers,
    antraege,
    auth,
    berichte,
    chat,
    diagnosen,
    education,
    finances,
    llm_usage,
    notifications,
    patients,
    protocol_raptor,
    protocols,
    recordings,
    sessions,
    supervision,
    supervisors,
    wiki,
    backup,
)
from app.db.connection import DB_URL, DatabaseLocked
from app.db.database import create_all, seed_enums

app = FastAPI(title="TheraTrack API", version="1.0.0")

# CORS middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://localhost:5173",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:5173",
        "http://localhost:8080",  # Production server
        "http://127.0.0.1:8080",  # Production server
    ],  # React dev servers and production
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],  # This includes Authorization header
    expose_headers=["*"],
)

# Mount uploads directory (per-user data dir in the packaged app — see app/paths.py)
for _sub in ("protocols", "recordings", "wiki"):
    paths.upload_subdir(_sub)
app.mount("/uploads", StaticFiles(directory=str(paths.uploads_dir())), name="uploads")

# Include routers
app.include_router(auth.router, prefix="/api/auth", tags=["auth"])
app.include_router(education.router, prefix="/api/education", tags=["education"])
app.include_router(sessions.router, prefix="/api/sessions", tags=["sessions"])
app.include_router(patients.router, prefix="/api/patients", tags=["patients"])
app.include_router(finances.router, prefix="/api/finances", tags=["finances"])
app.include_router(protocols.router, prefix="/api/protocols", tags=["protocols"])
app.include_router(ai_completion.router, prefix="/api/ai", tags=["ai"])
# Mounted under the same prefix but a deeper path, so it must be registered
# after ai_completion to avoid its /{...} routes shadowing these.
app.include_router(ai_providers.router, prefix="/api/ai/providers", tags=["ai-providers"])
app.include_router(chat.router, prefix="/api/chat", tags=["chat"])
app.include_router(diagnosen.router, prefix="/api/diagnosen", tags=["diagnosen"])
app.include_router(recordings.router, prefix="/api/recordings", tags=["recordings"])
app.include_router(wiki.router, prefix="/api/wiki", tags=["wiki"])
app.include_router(protocol_raptor.router, prefix="/api/protocols/raptor", tags=["protocol-raptor"])
app.include_router(antraege.router, prefix="/api/antraege", tags=["antraege"])
app.include_router(berichte.router, prefix="/api/berichte", tags=["berichte"])
app.include_router(supervisors.router, prefix="/api/supervisors", tags=["supervisors"])
app.include_router(supervision.router, prefix="/api/supervision", tags=["supervision"])
app.include_router(llm_usage.router, prefix="/api/llm-usage", tags=["llm-usage"])
app.include_router(notifications.router, prefix="/api/notifications", tags=["notifications"])
app.include_router(backup.router, prefix="/api/backup", tags=["backup"])

@app.exception_handler(DatabaseLocked)
async def _database_locked_handler(request: Request, exc: DatabaseLocked):
    """Encrypted DB accessed before unlock → 423 Locked, so the frontend can
    redirect to the login/unlock screen instead of showing a 500."""
    return JSONResponse(status_code=423, content={"detail": str(exc)})


@app.on_event("startup")
async def startup_event():
    """Initialize database on startup.

    The encrypted SQLite database (desktop) cannot be opened until a user unlocks
    the vault with their password, so its schema is created on first
    setup/login instead (see app/api/auth.py). Postgres (Azure) is not vault-
    locked and is initialized eagerly here.
    """
    if not DB_URL.startswith("sqlite"):
        create_all()
        seed_enums()
        from app.api.wiki import resume_stuck_wiki_uploads
        from app.services.patient_summary_service import resume_stuck_summaries
        await resume_stuck_summaries()
        await resume_stuck_wiki_uploads()
        print("Database initialized")
    else:
        print("SQLite (encrypted): database init deferred until vault unlock")

    from app.services import local_backend
    if local_backend.IS_MLX:
        from app.services import mlx_residency
        asyncio.create_task(mlx_residency.idle_monitor_loop())


@app.get("/")
async def root():
    return {"message": "TheraTrack API"}


@app.get("/api/health")
async def health():
    return {"status": "ok"}
