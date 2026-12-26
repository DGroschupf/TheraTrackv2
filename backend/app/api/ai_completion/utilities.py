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
class ProtocolRequest(BaseModel):
    transcript: str


class ProtocolResponse(BaseModel):
    protocol: str


class TtsRequest(BaseModel):
    text: str
    voice: str | None = None


@router.post("/tts")
async def text_to_speech(
    request: TtsRequest,
    current_user: User = Depends(get_current_user),
):
    """Synthesize speech locally via Kokoro TTS. Returns WAV audio (24 kHz)."""
    from app.services.tts_service import synthesize

    if not request.text.strip():
        raise HTTPException(status_code=400, detail="Kein Text angegeben.")
    try:
        audio = await synthesize(request.text, request.voice)
    except (RuntimeError, ValueError) as e:
        raise HTTPException(status_code=503, detail=str(e))
    except Exception as e:
        print(f"TTS error: {e}")
        raise HTTPException(status_code=500, detail="Sprachsynthese fehlgeschlagen.")
    return Response(content=audio, media_type="audio/wav")


@router.post("/transcribe")
async def transcribe_audio(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
):
    """Transcribe an uploaded audio file to German text via whisper.cpp."""
    from app.services.ai_service import transcribe as _transcribe

    suffix = os.path.splitext(file.filename or "audio")[1] or ".m4a"
    tmp_path = None
    wav_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            shutil.copyfileobj(file.file, tmp)
            tmp_path = tmp.name
        wav_path = tmp_path + ".wav" if suffix != ".wav" else None

        transcript = await _transcribe(tmp_path)
        return {"transcript": transcript}
    except Exception as e:
        print(f"transcribe error: {e}")
        raise HTTPException(status_code=503, detail=f"Transkription fehlgeschlagen: {e}")
    finally:
        for path in filter(None, [tmp_path, wav_path]):
            try:
                if path and os.path.exists(path):
                    os.unlink(path)
            except OSError:
                pass


ANALYZE_IMAGE_PROMPT = (
    "Du bist ein Assistent für Psychotherapeuten. Beschreibe strukturiert und "
    "sachlich, was auf diesem Bild zu sehen ist (z. B. Whiteboard, handschriftliche "
    "Notizen, Zeichnung, Genogramm, Formular). Transkribiere ALLEN sichtbaren Text "
    "wörtlich. Bei Skizzen/Diagrammen beschreibe Struktur und Beziehungen. "
    "Erfinde nichts, interpretiere nicht über das Sichtbare hinaus. "
    "Antworte auf Deutsch, ohne Einleitung."
)


async def _dispatch_vision(provider: str, http_request: Request, user_content) -> str:
    """One-shot vision completion across providers. Returns the model text."""
    messages = [{"role": "user", "content": user_content}]

    if provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            raise RuntimeError("Anthropic (Claude) ist nicht konfiguriert.")
        reply = await anthropic_service.assistant_step(messages, model=get_anthropic_model(http_request))
        if reply.get("error"):
            raise RuntimeError(str(reply["error"]))
        return reply.get("content", "")

    if provider == "google":
        config = get_google_config()
        if not config:
            raise RuntimeError("Google API nicht konfiguriert.")
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"}
        payload = {"model": get_google_model(http_request), "messages": messages, "max_completion_tokens": 1500}
    elif provider == "azure":
        config = get_azure_config()
        if not config:
            raise RuntimeError("Azure OpenAI nicht konfiguriert.")
        deployment = get_azure_model(http_request) or os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
        url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
        headers = {"Content-Type": "application/json", "api-key": config["api_key"]}
        payload = {"messages": messages, "max_completion_tokens": 1500}
    else:
        # Local vision always routes through the multimodal model (MODEL_VISION,
        # the multimodal tag) — a text-only default has no image support.
        from app.services.ai_service import _client, _ensure_model, _think_body, MODEL_VISION
        # First image request on a fresh install pulls the vision model.
        await _ensure_model(MODEL_VISION)
        resp = await _client.chat.completions.create(
            model=MODEL_VISION, messages=messages, max_tokens=1500,
            extra_body=_think_body(MODEL_VISION, False),  # disable native thinking → non-empty content
        )
        return resp.choices[0].message.content or ""

    async with httpx.AsyncClient(timeout=120.0) as client:
        response = await client.post(url, headers=headers, json=payload)
        if response.status_code != 200:
            raise RuntimeError(f"{provider} {response.status_code}: {response.text[:200]}")
        data = response.json()
        llm_usage.record_openai_response(
            provider, payload.get("model") or config.get("deployment"), data,
        )
        return (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()


async def _dispatch_text(
    provider: str, http_request: Request, system_prompt: str, user_message: str,
    *, max_tokens: int = 2048,
) -> str:
    """One-shot system+user text completion across providers. Raises RuntimeError
    on any provider/config error — callers that need best-effort enrichment
    (e.g. epm_attribution_service) should catch it and fall back. Mirrors
    _dispatch_vision's provider branching, minus image content."""
    messages = [{"role": "system", "content": system_prompt}, {"role": "user", "content": user_message}]

    if provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            raise RuntimeError("Anthropic (Claude) ist nicht konfiguriert.")
        reply = await anthropic_service.assistant_step(messages, model=get_anthropic_model(http_request))
        if reply.get("error"):
            raise RuntimeError(str(reply["error"]))
        return reply.get("content", "")

    if provider == "google":
        config = get_google_config()
        if not config:
            raise RuntimeError("Google API nicht konfiguriert.")
        url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"}
        payload = {"model": get_google_model(http_request), "messages": messages, "max_completion_tokens": max_tokens}
    elif provider == "azure":
        config = get_azure_config()
        if not config:
            raise RuntimeError("Azure OpenAI nicht konfiguriert.")
        deployment = get_azure_model(http_request) or os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
        url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
        headers = {"Content-Type": "application/json", "api-key": config["api_key"]}
        payload = {"messages": messages, "max_completion_tokens": max_tokens}
    else:
        from app.services.ai_service import MODEL_PROTOCOL, _ollama_text
        return await _ollama_text(messages, model=MODEL_PROTOCOL, num_predict=max_tokens, temperature=0.1)

    async with httpx.AsyncClient(timeout=120.0) as client:
        response = await client.post(url, headers=headers, json=payload)
        if response.status_code != 200:
            raise RuntimeError(f"{provider} {response.status_code}: {response.text[:200]}")
        data = response.json()
        llm_usage.record_openai_response(provider, payload.get("model") or config.get("deployment"), data)
        return (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()


class AnalyzeAttachmentRequest(BaseModel):
    attachment_id: int


@router.post("/analyze-attachment")
async def analyze_attachment(
    request: AnalyzeAttachmentRequest,
    http_request: Request,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Run vision AI over an image attachment, persist + return the description."""
    import base64 as _b64
    from datetime import datetime as _dt

    from app.db.model.model import ProtocolAttachment

    attachment = db.query(ProtocolAttachment).join(SessionProtocol).join(SessionLog).filter(
        ProtocolAttachment.id == request.attachment_id,
        SessionLog.user_id == current_user.id,
    ).first()
    if not attachment:
        raise HTTPException(status_code=404, detail="Anhang nicht gefunden.")
    if not (attachment.mime_type or "").startswith("image/"):
        raise HTTPException(status_code=400, detail="Nur Bildanhänge können analysiert werden.")
    if not os.path.exists(attachment.file_path):
        raise HTTPException(status_code=404, detail="Datei fehlt auf Datenträger.")

    # azure/google/anthropic do vision natively; local routes through
    # MODEL_VISION, which is None when the local chat model is text-only (see
    # local_backend.py) — gate explicitly instead of sending an image to a
    # model that cannot read it.
    provider = get_provider(http_request)
    if provider not in ("azure", "google", "anthropic"):
        from app.services.ai_service import MODEL_VISION
        if MODEL_VISION is None:
            raise HTTPException(
                status_code=400,
                detail="Lokale Bildanalyse ist mit dem aktuellen Modell nicht verfügbar. "
                "Bitte einen Cloud-Anbieter (Azure, Google oder Anthropic) für Bildanalyse verwenden.",
            )

    with open(attachment.file_path, "rb") as f:
        raw = f.read()
    mime = attachment.mime_type or "image/png"
    data_url = f"data:{mime};base64,{_b64.b64encode(raw).decode()}"
    content = _user_message_content(ANALYZE_IMAGE_PROMPT, [data_url], True)

    try:
        description = await _dispatch_vision(provider, http_request, content)
    except Exception as e:
        print(f"Analyze attachment error: {e}")
        raise HTTPException(status_code=503, detail=f"Bildanalyse fehlgeschlagen: {e}")

    description = (description or "").strip()
    if not description:
        raise HTTPException(status_code=502, detail="Leere Antwort vom Vision-Modell.")

    attachment.ai_description = description
    attachment.ai_description_at = _dt.utcnow()

    # Invalidate the parent protocol's cached digest so the patient summary
    # regenerates with the new image description folded in.
    protocol = db.query(SessionProtocol).filter(SessionProtocol.id == attachment.protocol_id).first()
    session_id = protocol.session_id if protocol else None
    if protocol is not None:
        protocol.digest_version = None
    db.commit()

    # Rebuild the AI patient summary for every patient linked to this session.
    if session_id is not None:
        from app.services.patient_summary_service import rebuild_patient_summary
        patient_ids = [
            row[0] for row in db.query(SessionPatient.patient_id).filter(
                SessionPatient.session_id == session_id
            ).all()
        ]
        for pid in patient_ids:
            background_tasks.add_task(rebuild_patient_summary, pid)

    return {"id": attachment.id, "description": description}


class CalendarEvent(BaseModel):
    summary: str = ""
    description: str = ""
    date: str  # YYYY-MM-DD
    time: str | None = None  # HH:MM
    duration_hours: float = 1.0


class ClassifyCalendarEventsRequest(BaseModel):
    events: list[CalendarEvent]


CLASSIFY_EVENTS_SYSTEM_PROMPT = """\
Du bist ein Klassifizierungsassistent für eine Psychotherapie-Praxisplanungssoftware.
Du erhältst eine Liste von Kalendereinträgen (aus einem ICS-Export) und musst jeden Eintrag klassifizieren.

## Verfügbare Sitzungstypen (code → Name)
{session_types}

## Verfügbare Patienten (Pseudonym → ID)
{patients}

## Nächster EPM-Code pro Patient
{epm_hints}

## Abrechnungscodes
- P1, P2 → 35151
- P3, P4, P5 → 35150
- T1–T12 → 35421
- T13–T24 → 35422
- T25+ → 35425

## Klassifizierungsregeln

WICHTIG: Prüfe IMMER zuerst, ob bekannte Patienten-Pseudonyme im Termin stehen, und weise sie JEDENFALLS dem Feld "patient_pseudonyms" zu – unabhängig vom Sitzungstyp!

SITZUNGSTYP bestimmen:
1. Wenn der Termin "Supervision" oder "SV" enthält:
   - "Einzel" oder "einzeln" → EINZEL_SUPERVISION
   - "Gruppe" oder "Gruppen" → GRUPPEN_SUPERVISION
   - Sonst → EINZEL_SUPERVISION
   - Supervision-Sitzungen bekommen KEINEN EPM-Code und KEINEN Abrechnungscode.
2. Wenn der Termin "Selbsterfahrung" oder "SE " enthält → SELBSTERFAHRUNG (kein EPM, kein Abrechnungscode)
3. Wenn der Termin "Seminar" oder "Theorie" enthält → SEMINAR_THEORIE (kein EPM, kein Abrechnungscode)
4. Wenn der Termin "PT1" enthält → PT1; "PT2" → PT2 (kein EPM, kein Abrechnungscode)
5. Wenn der Termin "Gruppe" und ein Pseudonym enthält → GRUPPEN_THERAPIE
6. Sonst: Wenn ein Patienten-Pseudonym gefunden wurde → EINZEL_THERAPIE.
   WICHTIG für Therapie: Verwende den oben angegebenen "nächsten EPM" als Startwert.
7. Wenn gar nichts passt → EINZEL_THERAPIE mit confidence "low".

## Ausgabeformat
Antworte AUSSCHLIESSLICH mit einem JSON-Array. Kein Markdown, keine Erklärungen, keine Codeblöcke.
Jedes Element hat diese Felder:
- "index": int (0-basiert, Position im Input-Array)
- "session_type_code": string (einer der obigen Codes)
- "patient_pseudonyms": string[] (Liste zugeordneter Pseudonyme, leer wenn keiner)
- "epm": string oder null
- "billing_code": string oder null
- "notes": string (Zusammenfassung aus dem Termin, kann leer sein)
- "confidence": "high" | "medium" | "low"
"""


@router.post("/classify-calendar-events")
async def classify_calendar_events(
    request: ClassifyCalendarEventsRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Classify ICS calendar events using local AI (patient matching, session type, EPM)."""
    if not request.events:
        return {"classified": []}

    # Gather context from DB
    patients = db.query(Patient).filter(Patient.user_id == current_user.id).all()
    session_types = db.query(SessionType).all()

    patient_map = {p.pseudonym: p.id for p in patients}
    type_lines = "\n".join(f"- {st.code} → {st.name}" for st in session_types)
    patient_lines = "\n".join(f"- {p.pseudonym} → ID {p.id}" for p in patients) or "(keine Patienten vorhanden)"

    # Pre-compute next EPM per patient
    epm_hints: dict[str, str] = {}
    for p in patients:
        nxt = _compute_patient_next_epm(db, current_user.id, p.id)
        if nxt:
            epm_hints[p.pseudonym] = nxt
    epm_hint_lines = "\n".join(f"- {ps}: nächster EPM = {code}" for ps, code in epm_hints.items()) or "(keine EPM-Daten)"

    system_prompt = CLASSIFY_EVENTS_SYSTEM_PROMPT.format(
        session_types=type_lines,
        patients=patient_lines,
        epm_hints=epm_hint_lines,
    )

    from app.services.ai_service import _ollama_text

    # Classify in small chunks: one giant prompt for hundreds of events blows past
    # num_ctx (input truncated) and num_predict (JSON output cut off → parse fails).
    # Each chunk stays well within the 8192-token window and generates valid JSON.
    CHUNK_SIZE = 25

    def _parse_chunk(raw: str) -> list:
        """Strip optional code fences and parse the JSON array from one chunk."""
        cleaned = raw.strip()
        if cleaned.startswith("```"):
            first_nl = cleaned.index("\n")
            cleaned = cleaned[first_nl + 1:]
        if cleaned.endswith("```"):
            cleaned = cleaned[:-3]
        return json.loads(cleaned.strip())

    # Build a lookup: global_event_index → classification item.
    # Chunks that error out simply leave their events unclassified; the enrichment
    # loop below falls back to an empty item for those (still returns the event).
    classified_by_index: dict[int, dict] = {}
    had_error = False

    for start in range(0, len(request.events), CHUNK_SIZE):
        chunk = request.events[start:start + CHUNK_SIZE]
        # Re-index locally (0-based) so the model always echoes small indices.
        chunk_for_prompt = [
            {
                "index": li,
                "summary": ev.summary,
                "description": ev.description,
                "date": ev.date,
                "time": ev.time,
                "duration_hours": ev.duration_hours,
            }
            for li, ev in enumerate(chunk)
        ]
        user_msg = (
            f"Klassifiziere diese {len(chunk_for_prompt)} Kalendereinträge:\n\n"
            f"{json.dumps(chunk_for_prompt, ensure_ascii=False, indent=2)}"
        )
        try:
            raw = await _ollama_text(
                [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_msg},
                ],
                num_ctx=8192,
                num_predict=4096,
                temperature=0.1,
            )
            for item in _parse_chunk(raw):
                li = item.get("index", -1)
                if 0 <= li < len(chunk):
                    classified_by_index[start + li] = item
        except Exception as e:
            print(f"classify-calendar-events chunk {start}-{start + len(chunk)} error: {e}")
            had_error = True
            continue

    try:
        # Session type codes that count as therapy (EPM applies)
        THERAPY_TYPE_CODES = {
            "EINZEL_THERAPIE", "GRUPPEN_THERAPIE",
        }

        # Track running EPM per patient so consecutive sessions get T35, T36, …
        # Start from the DB-computed next EPM; increment after each therapy session.
        running_epm: dict[str, str | None] = dict(epm_hints)  # pseudonym → next EPM
        print(f"[classify] Initial EPM hints: {epm_hints}")

        # Process events in the ORDER they were submitted (which is the ICS
        # chronological order the frontend already sorted).  This guarantees
        # EPM progression is assigned chronologically.
        enriched = []
        for i, ev in enumerate(request.events):
            item = classified_by_index.get(i, {})
            # Fall back: if model didn't return an item for this index, use empty
            if not item:
                item = {}

            pseudonyms = item.get("patient_pseudonyms", [])
            # Validate pseudonyms against known patients
            pseudonyms = [ps for ps in pseudonyms if ps in patient_map]
            patient_ids = [patient_map[ps] for ps in pseudonyms]
            session_type_code = item.get("session_type_code", "EINZEL_THERAPIE")

            # Determine EPM: only for therapy sessions with at least one patient
            epm = None
            billing_code = None
            if session_type_code in THERAPY_TYPE_CODES and len(pseudonyms) >= 1:
                # Use the first patient for EPM progression
                ps = pseudonyms[0]
                epm = running_epm.get(ps)
                if epm:
                    print(f"[classify] Event {i} ({ev.summary}): patient={ps}, assigning EPM={epm}")
                    # Advance the running counter for the next session of this patient
                    running_epm[ps] = _next_epm(epm)
                    # Derive billing code deterministically from EPM
                    billing_code = _billing_code_for_epm(epm)

            enriched.append({
                "index": i,
                "summary": ev.summary,
                "date": ev.date,
                "time": ev.time,
                "duration_hours": ev.duration_hours,
                "session_type_code": session_type_code,
                "patient_ids": patient_ids,
                "patient_pseudonyms": pseudonyms,
                "epm": epm,
                "billing_code": billing_code,
                "notes": item.get("notes", ""),
                "confidence": item.get("confidence", "medium"),
            })

        print(f"[classify] Final EPM state: {running_epm}")
        result = {"classified": enriched}
        # Some chunks failed but others succeeded: keep the good results and warn.
        if had_error:
            classified_count = sum(1 for i in range(len(request.events)) if i in classified_by_index)
            if classified_count == 0:
                result["warning"] = "KI-Analyse fehlgeschlagen. Bitte manuell prüfen."
            else:
                result["warning"] = (
                    f"KI-Analyse teilweise fehlgeschlagen ({classified_count}/{len(request.events)} "
                    "klassifiziert). Bitte prüfen."
                )
        return result

    except Exception as e:
        print(f"classify-calendar-events error: {e}")
        # Fallback: return events with no classification (let frontend handle gracefully)
        fallback = []
        for i, ev in enumerate(request.events):
            fallback.append({
                "index": i,
                "summary": ev.summary,
                "date": ev.date,
                "time": ev.time,
                "duration_hours": ev.duration_hours,
                "session_type_code": "EINZEL_THERAPIE",
                "patient_ids": [],
                "patient_pseudonyms": [],
                "epm": None,
                "billing_code": None,
                "notes": ev.summary,
                "confidence": "low",
            })
        return {"classified": fallback, "warning": "KI-Analyse fehlgeschlagen. Bitte manuell prüfen."}


