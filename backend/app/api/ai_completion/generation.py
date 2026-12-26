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

from .core import *
from .core import _skip_temperature
class CompletionRequest(BaseModel):
    text: str
    cursor_position: int | None = None
    context: str | None = None


class CompletionResponse(BaseModel):
    suggestion: str


class ProtocolGenerationRequest(BaseModel):
    transcript: str
    label_hint: str | None = None


@router.post("/generate-protocol")
async def generate_protocol_endpoint(
    request: ProtocolGenerationRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    _usage=Depends(usage_guard),
):
    """Generate a structured protocol draft, augmented with ICD-10-GM retrieval."""
    # Imported lazily: pulling in ai_service loads German-MedBERT (~400 MB),
    # which should happen on first use, not at server startup.
    from app.services.ai_service import (
        PROTOCOL_SYSTEM_PROMPT,
        build_protocol_user_message,
    )
    from app.services.ai_service import (
        generate_protocol as _local_generate,
    )

    provider = get_provider(http_request)

    if provider == "local":
        try:
            protocol = await _local_generate(request.transcript, label_hint=request.label_hint or "")
            return {"protocol": protocol}
        except RuntimeError as e:
            raise HTTPException(status_code=503, detail=str(e))
        except Exception as e:
            print(f"Protocol generation error: {e}")
            raise HTTPException(status_code=500, detail="Protokollgenerierung fehlgeschlagen.")

    elif provider == "google":
        config = get_google_config()
        if not config:
            raise HTTPException(status_code=503, detail="Google API nicht konfiguriert.")

        user_message = build_protocol_user_message(request.transcript)
        deployment = get_google_model(http_request)
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        try:
            async with httpx.AsyncClient(timeout=120.0) as client:
                response = await client.post(
                    url,
                    headers={"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"},
                    json={
                        "model": deployment,
                        "messages": [
                            {"role": "system", "content": PROTOCOL_SYSTEM_PROMPT},
                            {"role": "user", "content": user_message},
                        ],
                        "max_completion_tokens": 4000,
                        **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
                    },
                )
                if response.status_code != 200:
                    print(f"Google protocol error: {response.status_code} - {response.text}")
                    raise HTTPException(status_code=503, detail="Google API nicht erreichbar.")
                data = response.json()
                llm_usage.record_openai_response("google", deployment, data)
                protocol = (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()
                return {"protocol": protocol}
        except HTTPException:
            raise
        except Exception as e:
            print(f"Google protocol error: {e}")
            raise HTTPException(status_code=500, detail="Protokollgenerierung fehlgeschlagen.")

    config = get_azure_config()
    if not config:
        raise HTTPException(status_code=503, detail="Azure OpenAI nicht konfiguriert.")

    user_message = build_protocol_user_message(request.transcript)
    deployment = os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
    url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            response = await client.post(
                url,
                headers={"Content-Type": "application/json", "api-key": config["api_key"]},
                json={
                    "messages": [
                        {"role": "system", "content": PROTOCOL_SYSTEM_PROMPT},
                        {"role": "user", "content": user_message},
                    ],
                    "max_completion_tokens": 4000,
                    **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
                },
            )
            if response.status_code != 200:
                print(f"Azure protocol error: {response.status_code} - {response.text}")
                raise HTTPException(status_code=503, detail="Azure OpenAI nicht erreichbar.")
            data = response.json()
            llm_usage.record_openai_response("azure", deployment, data)
            protocol = (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()
            return {"protocol": protocol}
    except HTTPException:
        raise
    except Exception as e:
        print(f"Azure protocol error: {e}")
        raise HTTPException(status_code=500, detail="Protokollgenerierung fehlgeschlagen.")


@router.post("/complete")
async def get_completion(
    request: CompletionRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    _usage=Depends(usage_guard),
):
    """Get AI text completion suggestion using Azure OpenAI or local Ollama"""
    provider = get_provider(http_request)

    # Get the text up to the cursor position
    text = request.text
    if request.cursor_position is not None and request.cursor_position < len(text):
        text = text[:request.cursor_position]

    # Don't suggest for very short text
    if len(text.strip()) < 10:
        return CompletionResponse(suggestion="")

    if provider == "local":
        from app.services.ai_service import complete_text
        try:
            suggestion = await complete_text(text, request.context)
            return CompletionResponse(suggestion=suggestion)
        except Exception as e:
            print(f"Local completion error: {e}")
            return CompletionResponse(suggestion="")

    # Build the prompt
    system_prompt = """Du bist ein Assistent für Psychotherapeuten, der beim Schreiben von Sitzungsprotokollen hilft. 
Vervollständige den angefangenen Text natürlich und professionell auf Deutsch. 
Gib NUR die Vervollständigung zurück, NICHT den bereits geschriebenen Text.
Halte die Vervollständigung kurz (1-2 Sätze maximal).
Verwende eine professionelle, therapeutische Sprache."""

    user_message_content = f"Vervollständige diesen Protokolltext:\n\n{text}"

    if request.context:
        system_prompt += f"\n\nHier ist eine Zusammenfassung/Kontext aus früheren Sitzungen dieses Patienten (Memory Mode):\n{request.context}\nNutze diesen Kontext, um passendere Vorschläge zu machen."

    if provider == "google":
        config = get_google_config()
        if not config:
            return CompletionResponse(suggestion="")
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"}
        json_payload = {
            "model": get_google_model(http_request),
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_message_content}
            ],
            "max_completion_tokens": 100,
            **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
            "top_p": 0.9
        }
    else:
        config = get_azure_config()
        if not config:
            return CompletionResponse(suggestion="")
        url = f"{config['endpoint']}/openai/deployments/{config['deployment']}/chat/completions?api-version={config['api_version']}"
        headers = {"Content-Type": "application/json", "api-key": config["api_key"]}
        json_payload = {
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_message_content}
            ],
            "max_completion_tokens": 100,
            **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
            "top_p": 0.9
        }

    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(url, headers=headers, json=json_payload)

            if response.status_code != 200:
                print(f"AI completion error: {response.status_code} - {response.text}")
                return CompletionResponse(suggestion="")

            data = response.json()
            llm_usage.record_openai_response(
                provider, json_payload.get("model") or config.get("deployment"), data,
            )
            suggestion = data.get("choices", [{}])[0].get("message", {}).get("content", "").strip()
            return CompletionResponse(suggestion=suggestion)

    except Exception as e:
        import traceback
        traceback.print_exc()
        print(f"AI completion error: {e}")
        return CompletionResponse(suggestion="")


class InlineSuggestRequest(BaseModel):
    context: str
    memory_context: str | None = None


class InlineSuggestResponse(BaseModel):
    suggestion: str


@router.post("/inline-suggest", response_model=InlineSuggestResponse)
async def inline_suggest(
    request: InlineSuggestRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    _usage=Depends(usage_guard),
):
    """Return a short inline text continuation via local Ollama or Azure OpenAI."""
    provider = get_provider(http_request)

    if provider == "local":
        from app.services.ai_service import inline_suggest as _suggest
        try:
            suggestion = await _suggest(request.context, request.memory_context)
            return InlineSuggestResponse(suggestion=suggestion)
        except Exception as e:
            print(f"inline_suggest error: {e}")
            raise HTTPException(status_code=503, detail="Ollama nicht erreichbar")

    from app.services.ai_service import INLINE_SYSTEM_PROMPT
    system = INLINE_SYSTEM_PROMPT
    if request.memory_context:
        system += (
            f"\n\nKontext aus früheren Sitzungen dieses Patienten (Memory Mode):\n"
            f"{request.memory_context}\n"
            "Nutze diesen Kontext, um thematisch passende Vorschläge zu machen."
        )

    if provider == "google":
        config = get_google_config()
        if not config:
            raise HTTPException(status_code=503, detail="Google API nicht konfiguriert.")
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"}
        json_payload = {
            "model": get_google_model(http_request),
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": f'Eingabe: „{request.context}"\nAusgabe:'},
            ],
            "max_completion_tokens": 80,
            "temperature": 0.3,
            "stop": ["\n", "Eingabe:"],
        }
        error_prefix = "Google"
    else:
        config = get_azure_config()
        if not config:
            raise HTTPException(status_code=503, detail="Azure OpenAI nicht konfiguriert.")
        deployment = os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
        url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
        headers = {"Content-Type": "application/json", "api-key": config["api_key"]}
        json_payload = {
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": f'Eingabe: „{request.context}"\nAusgabe:'},
            ],
            "max_completion_tokens": 80,
            **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
            "stop": ["\n", "Eingabe:"],
        }
        error_prefix = "Azure"

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(url, headers=headers, json=json_payload)
            if response.status_code != 200:
                print(f"{error_prefix} inline-suggest error: {response.status_code} - {response.text}")
                return InlineSuggestResponse(suggestion="")
            data = response.json()
            llm_usage.record_openai_response(
                provider, json_payload.get("model") or config.get("deployment"), data,
            )
            raw = (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()
            quotes = "„“‚‘’”\"'`"
            from app.services.ai_service import strip_context_overlap
            return InlineSuggestResponse(suggestion=strip_context_overlap(request.context, raw.strip(quotes)))
    except Exception as e:
        print(f"{error_prefix} inline-suggest error: {e}")
        return InlineSuggestResponse(suggestion="")


