import asyncio
import json
import os
import re
import shutil
import tempfile
from datetime import date as DateObj

import httpx
from dotenv import load_dotenv
from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

load_dotenv()

from sqlalchemy.orm import Session

from app.api.assistant_tools import (
    ASSISTANT_TOOL_EXECUTORS,
    ASSISTANT_TOOLS,
    LOCAL_ASSISTANT_TOOLS,
    local_step_tools,
)
from app.api.dependencies import get_current_user, get_db
from app.services import llm_usage
from app.services.llm_usage import usage_guard
from app.db.model.model import (
    Patient,
    SessionLog,
    SessionPatient,
    SessionProtocol,
    SessionStatus,
    SessionType,
    User,
)
from app.utils.epm import (
    billing_code_for_epm as _billing_code_for_epm,
)
from app.utils.epm import (
    compute_patient_next_epm as _compute_patient_next_epm,
)
from app.utils.epm import (
    next_epm as _next_epm,
)

router = APIRouter()

from typing import AsyncGenerator, AsyncIterable
def get_provider(request: Request) -> str:
    """Return 'local', 'azure', 'google' or 'anthropic' from X-AI-Provider header. Defaults to 'local'."""
    value = (request.headers.get("X-AI-Provider") or "local").lower()
    if value == "azure":
        return "azure"
    elif value == "google":
        return "google"
    elif value == "anthropic":
        return "anthropic"
    return "local"


def get_anthropic_model(request: Request) -> str | None:
    """Claude model override from the X-AI-Anthropic-Model header (else the service default)."""
    value = (request.headers.get("X-AI-Anthropic-Model") or "").strip()
    return value or None


def _skip_temperature(deployment_name: str | None) -> bool:
    """Return True if the deployment is a reasoning model that doesn't support temperature."""
    if not deployment_name:
        return False
    dl = deployment_name.lower()
    return any(x in dl for x in ("o1", "o3", "chat-latest"))


def get_local_model(request: Request) -> str | None:
    """Return the selected local model key from the X-AI-Model header.

    Only one local chat model remains, so this is effectively 'qwen' or nothing;
    the header is still read for older frontends that send it.
    """
    value = (request.headers.get("X-AI-Model") or "").lower()
    return value if value == "qwen" else None


def get_reasoning(request: Request) -> bool:
    """Return True if reasoning mode is requested via the X-AI-Reasoning header."""
    return (request.headers.get("X-AI-Reasoning") or "").lower() in ("1", "true", "on")


def get_available_azure_deployments() -> list[str]:
    """Every deployment the user may pick, from Settings and the environment."""
    deployments = set()

    config = get_azure_config()
    if config:
        deployments.add(config["deployment"])
        deployments.update(config.get("extra_deployments") or [])

    # Server deployments configure these directly; keep honouring them.
    default_dep = os.environ.get("AZURE_OPENAI_DEPLOYMENT_NAME")
    if default_dep:
        deployments.add(default_dep)
    for key, value in os.environ.items():
        if key.startswith("AZURE_OPENAI_DEPLOYMENT_CHAT") and value:
            deployments.add(value)

    return sorted(deployments)


def get_azure_model(request: Request) -> str | None:
    """Azure deployment override from the X-AI-Azure-Model header."""
    value = (request.headers.get("X-AI-Azure-Model") or "").strip()
    deployments = get_available_azure_deployments()
    return value if value in deployments else None


def get_google_model(request: Request) -> str:
    """Google model override from the X-AI-Google-Model header."""
    value = (request.headers.get("X-AI-Google-Model") or "").strip()
    return value if value else "gemini-1.5-pro"


@router.get("/azure-deployments")
async def azure_deployments_endpoint(current_user: User = Depends(get_current_user)):
    return {"deployments": get_available_azure_deployments()}


@router.get("/local-queue")
async def local_queue_endpoint(current_user: User = Depends(get_current_user)):
    """Snapshot of the local (Ollama) GPU priority gate: what's running and
    what's queued behind it. See ai_service._LOCAL_GEN_SEM.

    Carries the model-residency view too (`models`): which tag is the resident
    chat model, which are being loaded right now, and what Ollama actually
    holds. The UI needs the loading set to explain a cold start instead of
    showing an unexplained pause. See services/model_registry.py.
    """
    from app.services import model_registry
    from app.services.ai_service import _LOCAL_GEN_SEM
    return {**_LOCAL_GEN_SEM.snapshot(), "models": await model_registry.snapshot()}


def get_azure_config():
    """Azure OpenAI configuration — Settings first, environment as fallback."""
    from app.services import provider_config

    return provider_config.azure()


def get_google_config():
    """Google AI configuration — Settings first, environment as fallback."""
    from app.services import provider_config

    return provider_config.google()


