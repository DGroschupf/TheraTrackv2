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
class ChatRequest(BaseModel):
    message: str
    patient_id: int | None = None
    history: list[dict] = []  # List of {"role": "user"|"assistant", "content": "..."}


class AssistantRequest(BaseModel):
    message: str
    history: list[dict] = []
    patient_id: int | None = None
    # Base64 data URLs of attached images, passed to vision-capable models
    images: list[str] = []
    # Optional mode: "therapy_helper" activates dedicated therapy-ideas guidance
    mode: str | None = None
    # @-mentioned wiki documents: their RAPTOR retrieval result is injected as context
    wiki_doc_ids: list[int] | None = None


MAX_ASSISTANT_IMAGES = 4


_MAX_HISTORY_CHARS = 12_000  # soft cap on total history character budget


def _build_wiki_context_block(db: Session, user: User, wiki_doc_ids: list[int], question: str) -> str:
    """Fachquellen block for @-mentioned wiki documents in the main chat."""
    from app.db.model.model import WikiDocument
    from app.services.raptor_service import wiki_navigate_retrieval

    owned = db.query(WikiDocument).filter(
        WikiDocument.id.in_(wiki_doc_ids),
        WikiDocument.user_id == user.id,
        WikiDocument.rag_status.in_(["done", "building_tree"]),
    ).all()
    if not owned:
        return ""

    nav = wiki_navigate_retrieval(question, doc_ids=[d.id for d in owned], n_results=6)
    parts: list[str] = []
    used = 0
    for ov in nav["overviews"][:1]:
        parts.append(f"Überblick ({ov['title']}):\n{ov['text'][:500]}")
        used += 500
    for leaf in nav["leaves"]:
        pages_str = ", ".join(str(p) for p in sorted(leaf["pages"])) or "?"
        block = f"[{leaf['title']} — S.{pages_str}]\n{leaf['text']}"
        if used + len(block) > 5000:
            break
        parts.append(block)
        used += len(block)
    if not parts:
        return ""
    titles = ", ".join(d.title for d in owned)
    return (
        f"\n\nDer Nutzer hat folgende Wiki-Dokumente als Fachquellen verknüpft: {titles}. "
        "Nutze die folgenden Auszüge daraus und zitiere Seitenangaben:\n\n"
        + "\n\n---\n\n".join(parts)
    )


def _user_message_content(text: str, images: list[str], vision_ok: bool):
    """Build the user message content; images become multimodal parts for vision models."""
    if not images:
        return text
    if not vision_ok:
        return (
            f"{text}\n\n[Hinweis: Der Nutzer hat {len(images)} Bild(er) angehängt, "
            "aber das gewählte Modell unterstützt keine Bildeingabe.]"
        )
    parts = [{"type": "text", "text": text}]
    for image in images[:MAX_ASSISTANT_IMAGES]:
        url = image if image.startswith("data:") else f"data:image/png;base64,{image}"
        parts.append({"type": "image_url", "image_url": {"url": url}})
    return parts


def _trim_history(history: list[dict], max_chars: int = _MAX_HISTORY_CHARS) -> list[dict]:
    """Return most-recent user/assistant messages that fit within the character budget.

    Only keeps user/assistant roles (not internal tool messages from the frontend).
    Preserves the most recent messages first by walking the list in reverse.
    """
    accepted: list[dict] = []
    total = 0
    for msg in reversed(history):
        if msg.get("role") not in ("user", "assistant"):
            continue
        content = msg.get("content") or ""
        if not content:
            continue
        size = len(content) if isinstance(content, str) else sum(
            len(p.get("text") or "") for p in content if isinstance(p, dict)
        )
        if total + size > max_chars and accepted:
            break
        accepted.append({"role": msg["role"], "content": content})
        total += size
    accepted.reverse()
    return accepted


THERAPY_HELPER_PROMPT = """

## Therapie-Ideen Modus
Du bist jetzt im Therapie-Ideen Modus. Deine Aufgabe: kreative, evidenzbasierte Interventions- und Therapieideen vorschlagen.
Nutze kognitive Verhaltenstherapie (KVT), Akzeptanz- und Commitment-Therapie (ACT), Schematherapie, DBT, EMDR-Prinzipien und weitere bewährte Verfahren.
Wenn du Ideen vorschlägst:
- Beschreibe die Intervention kurz und praxisnah (1–3 Sätze).
- Nenne die theoretische Basis.
- Gib Hinweise zur Umsetzung in der Sitzung.
- Schlage passende Hausaufgaben oder Übungen für den Patienten vor.
Der Therapeut beschreibt eine Situation, ein Problem oder ein Therapieziel – du lieferst strukturierte Ideen.
Antworte auf Deutsch, professionell und klinisch fundiert."""


DIAGNOSE_ASSIST_PROMPT = """

## Diagnose-Assistent Modus
Du bist ein erfahrener Psychotherapeut mit Expertise in psychologischer Diagnostik nach ICD-10 und DSM-5.
Du analysierst Sitzungsprotokolle und hilfst beim Formulieren klinisch präziser Diagnosen.
Wenn du Diagnosen vorschlägst:
- Nenne den ICD-10-Code (z.B. F32.1) und den vollständigen deutschen Diagnosenamen
- Begründe knapp auf Basis der dokumentierten Symptome, des Verlaufs und der Interventionen
- Unterscheide Haupt- und Zusatzdiagnosen; weise auf Differentialdiagnosen hin
- Empfehle ggf. weitere diagnostische Abklärungen (z.B. Testverfahren)
- Formatiere jeden Vorschlag als: **[ICD-10-Code] – [Diagnose-Titel]** (Schweregrad: ...) + kurze Begründung
Antworte klinisch fundiert und präzise auf Deutsch."""


GERMAN_WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]


def _build_assistant_system_prompt(db: Session, user: User, patient_id: int | None) -> str:
    today = DateObj.today()
    types = db.query(SessionType).order_by(SessionType.id).all()
    statuses = db.query(SessionStatus).order_by(SessionStatus.id).all()
    patients = db.query(Patient).filter(Patient.user_id == user.id).order_by(Patient.pseudonym).all()

    type_list = "\n".join(f"- {t.id}: {t.name}" for t in types) or "- (keine)"
    status_list = "\n".join(f"- {s.id}: {s.name} [{s.code}]" for s in statuses) or "- (keine)"
    patient_list = "\n".join(f"- {p.id}: {p.pseudonym}" for p in patients) or "- (keine Patienten angelegt)"

    prompt = f"""Du bist der TheraTrack-Assistent für einen Psychotherapeuten.
Heute ist {GERMAN_WEEKDAYS[today.weekday()]}, der {today.strftime('%d.%m.%Y')}.

Du hast über Tools Zugriff auf die echten Daten des Nutzers:
- list_sessions: Sitzungen suchen und filtern (Datum, Patient, Status).
- get_session_details: Details und Protokoll einer einzelnen Sitzung abrufen.
- list_patients: Patientenliste mit Details abrufen (geplante Stunden, Frequenz, Kommentar, Sitzungsanzahl).
- get_patient_summary: Kompakte KI-gepflegte klinische Zusammenfassung eines Patienten, zitiert die zugrunde liegenden Protokolle als [P<id> – Datum] (aktueller Stand, nach jeder Protokoll-/Diagnoseänderung aktualisiert). Rufe dies für Fragen zum Therapieverlauf IMMER ZUERST auf, statt list_sessions/get_patient_protocols.
- get_protocol: Volltext EINES Protokolls anhand seiner protocol_id laden (kein Textlimit). Nutze dies für Details zu einem Protokoll, auf das get_patient_summary per [P<id> – Datum] verweist.
- get_patient_protocols: Nur ein Index der Sitzungsprotokolle eines Patienten (Datum, Titel, protocol_id) — KEIN Volltext. Für den Inhalt danach get_protocol(protocol_id) aufrufen.
- get_patient_diagnoses: Dokumentierte ICD-10-Diagnosen eines Patienten abrufen (aktive und inaktive).
- search_protocols: Volltextsuche über alle Protokolle (z. B. „Wo ging es um Exposition?").
- get_statistics: Sitzungsstatistiken für einen Zeitraum (Anzahl, Stunden, nach Status/Typ).
- list_session_attachments: Dateianhänge (Bilder, PDFs, Audio) einer Sitzung auflisten.
- lookup_icd10: Im ICD-10-GM nachschlagen (Diagnosen, Codes, Kriterien). Nutze dies bei Diagnose-Fragen und zitiere Codes exakt; nenne immer die Quelle ICD-10-GM.
- propose_create_session: Vorschlag für eine neue Sitzung erstellen.
- propose_update_session: Vorschlag, eine bestehende Sitzung zu ändern (verschieben, absagen, Dauer/Teilnehmer ändern). Suche die Sitzung vorher mit list_sessions, falls du die ID nicht kennst.
- propose_delete_session: Vorschlag, eine Sitzung zu löschen.
- propose_create_patient: Vorschlag für einen neuen Patienten erstellen (nur Pseudonym, niemals Klarnamen).
- propose_update_patient: Vorschlag, Patientendaten zu ändern (Pseudonym, geplante Stunden, Frequenz, Kommentar).
- propose_create_protocol: Vorschlag für einen Protokollentwurf zu einer Sitzung (einfaches HTML, nur auf Basis der Angaben des Nutzers).

Alle propose_*-Tools legen NIEMALS direkt etwas an und ändern nichts – der Nutzer bestätigt jeden Vorschlag in der Oberfläche. Fehlen Pflichtangaben (z. B. Datum oder Sitzungstyp), frage nach, statt zu raten. Erstelle pro Antwort höchstens einen Vorschlag.

Hinweise:
- Sitzungen speichern nur Datum und Dauer, keine Uhrzeit. Eine gewünschte Uhrzeit wird in den Notizen vermerkt.
- Beziehe dich bei relativen Datumsangaben („morgen", „nächsten Dienstag") auf das heutige Datum.
- Antworte professionell, kurz und auf Deutsch. Formatiere Daten als TT.MM.JJJJ.
- Wenn du Informationen über die Tools nicht findest, sage das ehrlich.
- Achte streng auf Datenschutz: Verwende nur Pseudonyme.

Sitzungstypen (id: Name):
{type_list}

Sitzungsstatus (id: Name [Code]):
{status_list}

Patienten (id: Pseudonym):
{patient_list}"""

    if patient_id:
        patient = db.query(Patient).filter(Patient.id == patient_id, Patient.user_id == user.id).first()
        if patient:
            # No clinical facts are injected — the model pulls exactly what a question
            # needs via the read tools (keeps the prompt lean and always current).
            prompt += (
                f"\n\nAktueller Kontext: Der Nutzer arbeitet gerade mit Patient „{patient.pseudonym}\" "
                f"(id {patient.id}). Brauchst du klinische Angaben zu diesem Patienten, hole sie ÜBER DIE "
                "WERKZEUGE. Starte IMMER mit get_patient_summary — sie zitiert die zugehörigen Protokolle "
                "als [P<id> – Datum]. Brauchst du danach den Volltext eines zitierten Protokolls, rufe "
                "get_protocol(protocol_id) mit genau dieser id auf (nicht list_sessions oder "
                "get_patient_protocols, das sind nur Indizes ohne Text). get_patient_diagnoses für "
                "Diagnosen. Zitiere keine Fakten, die du nicht vorher abgerufen hast, und rate nicht."
            )

    return prompt


async def _azure_assistant_step(messages: list[dict], config: dict, deployment: str | None = None,
                                tools: list[dict] | None = None, max_tokens: int = 1200) -> dict:
    """Single Azure tool-calling step. Returns a normalized message dict."""
    deployment = deployment or os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
    url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
    async with httpx.AsyncClient(timeout=90.0) as client:
        response = await client.post(
            url,
            headers={"Content-Type": "application/json", "api-key": config["api_key"]},
            json={
                "messages": messages,
                "tools": tools if tools is not None else ASSISTANT_TOOLS,
                "max_completion_tokens": max_tokens,
                **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
            },
        )
        if response.status_code != 200:
            print(f"Azure OpenAI assistant error: {response.status_code} - {response.text}")
            return {"error": "azure_unreachable"}
        data = response.json()
        llm_usage.record_openai_response("azure", deployment, data)
        msg = data.get("choices", [{}])[0].get("message", {})
        return {"content": msg.get("content"), "tool_calls": msg.get("tool_calls")}


async def _azure_assistant_step_stream(messages: list[dict], config: dict, deployment: str | None = None,
                                       tools: list[dict] | None = None, max_tokens: int = 1200) -> AsyncGenerator[str, None]:
    """Streaming variant of single Azure tool-calling step."""
    deployment = deployment or os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
    url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"
    async with httpx.AsyncClient(timeout=90.0) as client:
        async with client.stream(
            "POST", url,
            headers={"Content-Type": "application/json", "api-key": config["api_key"]},
            json={
                "messages": messages,
                "tools": tools if tools is not None else ASSISTANT_TOOLS,
                "max_completion_tokens": max_tokens,
                **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
                "stream": True,
            },
        ) as response:
            if response.status_code != 200:
                text = await response.aread()
                print(f"Azure OpenAI stream error: {response.status_code} - {text}")
                return
            async for line in response.aiter_lines():
                if line.startswith("data: ") and line.strip() != "data: [DONE]":
                    try:
                        data = json.loads(line[6:])
                        choices = data.get("choices", [])
                        if choices:
                            delta = choices[0].get("delta", {})
                            content = delta.get("content")
                            if content:
                                yield content
                    except json.JSONDecodeError:
                        pass


async def _google_assistant_step(messages: list[dict], config: dict, deployment: str | None = None,
                                 tools: list[dict] | None = None, max_tokens: int = 1200) -> dict:
    """Single Google Gemini tool-calling step using the OpenAI compatibility layer."""
    deployment = deployment or "gemini-1.5-pro"
    url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    async with httpx.AsyncClient(timeout=90.0) as client:
        response = await client.post(
            url,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"},
            json={
                "model": deployment,
                "messages": messages,
                "tools": tools if tools is not None else ASSISTANT_TOOLS,
                "max_completion_tokens": max_tokens,
                **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
            },
        )
        if response.status_code != 200:
            print(f"Google AI assistant error: {response.status_code} - {response.text}")
            return {"error": "google_unreachable"}
        data = response.json()
        llm_usage.record_openai_response("google", deployment, data)
        msg = data.get("choices", [{}])[0].get("message", {})
        return {"content": msg.get("content"), "tool_calls": msg.get("tool_calls")}


async def _google_assistant_step_stream(messages: list[dict], config: dict, deployment: str | None = None,
                                        tools: list[dict] | None = None, max_tokens: int = 1200) -> AsyncGenerator[str, None]:
    """Streaming variant of Google Gemini tool-calling step."""
    deployment = deployment or "gemini-1.5-pro"
    url = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    async with httpx.AsyncClient(timeout=90.0) as client:
        async with client.stream(
            "POST", url,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {config['api_key']}"},
            json={
                "model": deployment,
                "messages": messages,
                "tools": tools if tools is not None else ASSISTANT_TOOLS,
                "max_completion_tokens": max_tokens,
                **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.3}),
                "stream": True,
            },
        ) as response:
            if response.status_code != 200:
                text = await response.aread()
                print(f"Google AI stream error: {response.status_code} - {text}")
                return
            async for line in response.aiter_lines():
                if line.startswith("data: ") and line.strip() != "data: [DONE]":
                    try:
                        data = json.loads(line[6:])
                        choices = data.get("choices", [])
                        if choices:
                            delta = choices[0].get("delta", {})
                            content = delta.get("content")
                            if content:
                                yield content
                    except json.JSONDecodeError:
                        pass


TOOL_LABELS = {
    "list_sessions": "Suche Sitzungen…",
    "get_session_details": "Lade Sitzungsdetails…",
    "propose_create_session": "Erstelle Sitzungsvorschlag…",
    "propose_update_session": "Erstelle Änderungsvorschlag…",
    "propose_delete_session": "Erstelle Löschvorschlag…",
    "list_patients": "Lade Patientenliste…",
    "propose_create_patient": "Erstelle Patientenvorschlag…",
    "propose_update_patient": "Erstelle Änderungsvorschlag…",
    "get_patient_protocols": "Lade Protokolle…",
    "get_protocol": "Lade Protokoll…",
    "get_patient_diagnoses": "Lade Diagnosen…",
    "propose_create_protocol": "Erstelle Protokollentwurf…",
    "search_protocols": "Durchsuche Protokolle…",
    "get_statistics": "Berechne Statistik…",
    "list_session_attachments": "Lade Anhänge…",
    "lookup_icd10": "Schlage im ICD-10-GM nach…",
    "get_patient_summary": "Lade Patienten-Zusammenfassung…",
    "ask_wiki": "Durchsuche das Wiki…",
    "list_supervisions": "Lade Supervisionen…",
    "get_supervision_prep": "Bereite Supervision vor…",
    "get_patients_near_limit": "Prüfe Stundenkontingente…",
    "get_patient_antraege": "Lade Anträge…",
    "get_education_progress": "Lade Ausbildungsfortschritt…",
    "check_supervision_due": "Prüfe fällige Supervisionen…",
    "suggest_epm_billing_code": "Ermittle EBM-Code…",
    "propose_add_highlight": "Erstelle Highlight-Vorschlag…",
    "propose_add_supervision_todo": "Erstelle Agenda-Vorschlag…",
    "propose_draft_bericht": "Erstelle Berichtsentwurf…",
    "get_agenda": "Lade Terminübersicht…",
    "get_finance_summary": "Lade Finanzübersicht…",
    "get_quarter_billing": "Lade Quartalsabrechnung…",
    "get_supervision_highlights": "Lade Highlights…",
    "compare_protocols": "Vergleiche Protokolle…",
    "get_supervisors": "Lade Supervisor:innen…",
    "get_session_recordings": "Lade Aufnahmen…",
    "draft_amdp_befund": "Stelle Befundmaterial zusammen…",
    "propose_create_diagnose": "Erstelle Diagnosevorschlag…",
    "propose_create_antrag": "Erstelle Antragsvorschlag…",
    "propose_assign_supervisor": "Erstelle Zuordnungsvorschlag…",
    "propose_schedule_recurring": "Erstelle Serienvorschlag…",
    "propose_document_edit": "Erstelle Änderungsvorschlag…",
}


@router.post("/assistant")
async def assistant_chat(
    request: AssistantRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Assistant chat with tool access to sessions, patients, protocols, ICD-10 lookup and change proposals"""
    from app.services.ai_service import (
        REASONING_INSTRUCTION,
        split_reasoning,
        supports_native_think,
        supports_vision,
    )

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    # Some Ollama tags think natively via its think parameter; for other
    # models reasoning is requested via the system prompt instead.
    native_think = provider == "local" and supports_native_think(local_model)
    vision_ok = provider in ("azure", "google", "anthropic") or supports_vision(local_model)

    if provider == "azure":
        config = get_azure_config()
        if not config:
            return {"response": "AI configuration missing.", "action": None}
    elif provider == "google":
        config = get_google_config()
        if not config:
            return {"response": "AI configuration missing.", "action": None}
    elif provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            return {"response": "Anthropic (Claude) ist nicht konfiguriert — bitte ANTHROPIC_API_KEY setzen.", "action": None}
        config = None
    else:
        config = None

    system_prompt = _build_assistant_system_prompt(db, current_user, request.patient_id)
    if request.mode == "therapy_helper":
        system_prompt += THERAPY_HELPER_PROMPT
    if request.mode == "diagnose_assist":
        system_prompt += DIAGNOSE_ASSIST_PROMPT
    if reasoning_on and not native_think:
        system_prompt += REASONING_INSTRUCTION
    if request.wiki_doc_ids:
        system_prompt += _build_wiki_context_block(db, current_user, request.wiki_doc_ids, request.message)
    if request.images:
        system_prompt += (
            "\n\nDer Nutzer hat dieser Nachricht Bilder angehängt (z. B. handschriftliche "
            "Notizen, Dokumente oder Befunde). Beziehe deren Inhalt in deine Antwort ein "
            "und achte auch dabei strikt auf Pseudonymisierung."
        )

    messages = [{"role": "system", "content": system_prompt}]
    for msg in _trim_history(request.history):
        messages.append(msg)
    messages.append({"role": "user", "content": _user_message_content(request.message, request.images, vision_ok)})

    proposed_action = None
    try:
        for _ in range(5):
            if provider == "azure":
                step = await _azure_assistant_step(messages, config, deployment=get_azure_model(http_request))
            elif provider == "google":
                step = await _google_assistant_step(messages, config, deployment=get_google_model(http_request))
            elif provider == "anthropic":
                from app.services import anthropic_service

                def _exec(name, a):
                    ex = ASSISTANT_TOOL_EXECUTORS.get(name)
                    return ex(a, db, current_user) if ex else ({"error": f"Unbekanntes Tool: {name}"}, None)

                res = await anthropic_service.run_assistant(
                    messages, ASSISTANT_TOOLS, _exec, model=get_anthropic_model(http_request),
                )
                answer, reasoning = split_reasoning((res.get("content") or "").strip())
                return {"response": answer, "action": res.get("action"), "reasoning": reasoning}
            else:
                from app.services.ai_service import assistant_chat as _local_step
                # Expose tools only while gathering data; once tool results are in the
                # history, run the answer step tools-stripped (weak local models blank
                # or reply generically when a large tool list is present alongside
                # results they should be summarising).
                step_tools = local_step_tools(messages, LOCAL_ASSISTANT_TOOLS)
                # Native thinking only on the tool-free answer step: think mode makes
                # weak local models reason about a tool call without emitting it, so the
                # gathering step (tools exposed) must run with reasoning off.
                step = await _local_step(
                    messages, step_tools,
                    model=local_model, reasoning=reasoning_on and step_tools is None,
                )

            if step.get("error"):
                return {"response": "Entschuldigung, ich konnte den KI-Dienst nicht erreichen.", "action": None}

            tool_calls = step.get("tool_calls")
            if not tool_calls:
                answer, reasoning = split_reasoning((step.get("content") or "").strip())
                # Local models sometimes blank out under a large tool list — no text,
                # no tool call. Retry once with tools stripped to force an answer.
                if provider == "local" and not answer:
                    retry = await _local_step(messages, None, model=local_model, reasoning=reasoning_on)
                    answer, reasoning = split_reasoning((retry.get("content") or "").strip())
                return {"response": answer, "action": proposed_action, "reasoning": reasoning}

            messages.append({
                "role": "assistant",
                "content": step.get("content"),
                "tool_calls": tool_calls,
            })
            for tool_call in tool_calls:
                name = tool_call.get("function", {}).get("name")
                try:
                    args = json.loads(tool_call.get("function", {}).get("arguments") or "{}")
                except ValueError:
                    args = {}

                executor = ASSISTANT_TOOL_EXECUTORS.get(name)
                if executor:
                    result, action = executor(args, db, current_user)
                    if action:
                        proposed_action = action
                else:
                    result = {"error": f"Unbekanntes Tool: {name}"}

                messages.append({
                    "role": "tool",
                    "tool_call_id": tool_call.get("id"),
                    "content": json.dumps(result, ensure_ascii=False, default=str),
                })

        return {
            "response": "Ich konnte die Anfrage nicht abschließen – bitte formuliere sie etwas konkreter.",
            "action": proposed_action,
        }
    except Exception as e:
        print(f"Assistant error: {e}")
        return {"response": f"Fehler bei der Anfrage: {str(e)}", "action": None}


@router.post("/assistant/stream")
async def assistant_chat_stream_endpoint(
    request: AssistantRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Streaming variant of /assistant: emits SSE events (token, reasoning, tool, action, done)."""
    from app.services.ai_service import (
        REASONING_INSTRUCTION,
        ThinkStreamFilter,
        split_reasoning,
        supports_native_think,
        supports_vision,
    )
    from app.services.ai_service import (
        assistant_chat_stream as _local_stream,
    )

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    native_think = provider == "local" and supports_native_think(local_model)
    vision_ok = provider in ("azure", "google", "anthropic") or supports_vision(local_model)
    if provider == "azure":
        config = get_azure_config()
    elif provider == "google":
        config = get_google_config()
    else:
        config = None

    system_prompt = _build_assistant_system_prompt(db, current_user, request.patient_id)
    if request.mode == "therapy_helper":
        system_prompt += THERAPY_HELPER_PROMPT
    if request.mode == "diagnose_assist":
        system_prompt += DIAGNOSE_ASSIST_PROMPT
    if reasoning_on and not native_think:
        system_prompt += REASONING_INSTRUCTION
    if request.wiki_doc_ids:
        system_prompt += _build_wiki_context_block(db, current_user, request.wiki_doc_ids, request.message)
    if request.images:
        system_prompt += (
            "\n\nDer Nutzer hat dieser Nachricht Bilder angehängt (z. B. handschriftliche "
            "Notizen, Dokumente oder Befunde). Beziehe deren Inhalt in deine Antwort ein "
            "und achte auch dabei strikt auf Pseudonymisierung."
        )

    messages = [{"role": "system", "content": system_prompt}]
    for msg in _trim_history(request.history):
        messages.append(msg)
    messages.append({"role": "user", "content": _user_message_content(request.message, request.images, vision_ok)})

    def sse(payload: dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    _STEP_TIMEOUT = 300 if request.mode in ("diagnose_assist", "therapy_helper") else 120

    async def event_gen():
        q: asyncio.Queue = asyncio.Queue()

        async def keepalive_worker():
            """Send a ping every 20 s so proxies don't close an idle SSE connection."""
            while True:
                await asyncio.sleep(20)
                await q.put(sse({"type": "ping"}))

        async def pipeline():
            proposed_action = None
            try:
                for _ in range(5):
                    if provider in ("azure", "google"):
                        if not config:
                            await q.put(sse({"type": "error", "message": f"{'Azure OpenAI' if provider == 'azure' else 'Google AI'} nicht konfiguriert."}))
                            return
                        try:
                            async with asyncio.timeout(_STEP_TIMEOUT):
                                if provider == "azure":
                                    step = await _azure_assistant_step(messages, config, deployment=get_azure_model(http_request))
                                else:
                                    step = await _google_assistant_step(messages, config, deployment=get_google_model(http_request))
                        except TimeoutError:
                            await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                            return
                        if step.get("error"):
                            await q.put(sse({"type": "error", "message": "KI-Dienst nicht erreichbar."}))
                            return
                        tool_calls = step.get("tool_calls")
                        if not tool_calls:
                            answer, reasoning = split_reasoning((step.get("content") or "").strip())
                            if reasoning:
                                await q.put(sse({"type": "reasoning", "content": reasoning}))
                            if answer:
                                await q.put(sse({"type": "token", "content": answer}))
                            await q.put(sse({"type": "done", "action": proposed_action}))
                            return
                        final_message = {"content": step.get("content"), "tool_calls": tool_calls}
                    elif provider == "anthropic":
                        from app.services import anthropic_service
                        if not anthropic_service.is_configured():
                            await q.put(sse({"type": "error", "message": "Anthropic (Claude) nicht konfiguriert — bitte ANTHROPIC_API_KEY setzen."}))
                            return
                        _max_tok = 4000 if request.mode in ("diagnose_assist", "therapy_helper") else 2000

                        def _exec(name, a):
                            ex = ASSISTANT_TOOL_EXECUTORS.get(name)
                            return ex(a, db, current_user) if ex else ({"error": f"Unbekanntes Tool: {name}"}, None)

                        try:
                            async with asyncio.timeout(_STEP_TIMEOUT):
                                async for ev in anthropic_service.stream_assistant(
                                    messages, ASSISTANT_TOOLS, _exec,
                                    model=get_anthropic_model(http_request), max_tokens=_max_tok,
                                ):
                                    if ev["type"] == "token":
                                        await q.put(sse({"type": "token", "content": ev["content"]}))
                                    elif ev["type"] == "clear":
                                        await q.put(sse({"type": "clear"}))
                                    elif ev["type"] == "tool":
                                        await q.put(sse({"type": "tool", "name": ev["name"], "label": TOOL_LABELS.get(ev["name"], "Arbeite…")}))
                                    elif ev["type"] == "done":
                                        await q.put(sse({"type": "done", "action": ev.get("action")}))
                        except TimeoutError:
                            await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                            return
                        except Exception as e:  # noqa: BLE001
                            print(f"Anthropic stream error: {e}")
                            await q.put(sse({"type": "error", "message": "Claude-Dienst nicht erreichbar."}))
                            return
                        return
                    else:
                        _max_tok = 4000 if request.mode in ("diagnose_assist", "therapy_helper") else 2000

                        async def _run_local_step(tools):
                            """Stream one local step; returns (final_message, emitted_text).

                            Native thinking (Ollama only) is enabled ONLY on the
                            prose/answer step (tools stripped). While tools are exposed the
                            model must emit a tool call, and think mode makes weak local
                            models reason about the call without ever emitting it — the turn
                            ends after the think block, leaving no tool call and no content.
                            So reasoning is gated to tool-free steps to keep tool calling
                            reliable while preserving reasoning where the user reads it.
                            """
                            step_reasoning = reasoning_on and tools is None
                            think = ThinkStreamFilter()
                            final_message = None
                            emitted = ""
                            async with asyncio.timeout(_STEP_TIMEOUT):
                                async for event in _local_stream(messages, tools, model=local_model, reasoning=step_reasoning, max_tokens=_max_tok):
                                    if event["type"] == "token":
                                        for kind, text in think.feed(event["content"]):
                                            if kind == "token":
                                                emitted += text
                                            await q.put(sse({"type": kind, "content": text}))
                                    elif event["type"] == "reasoning":
                                        await q.put(sse({"type": "reasoning", "content": event["content"]}))
                                    else:
                                        final_message = event["message"]
                            for kind, text in think.flush():
                                if kind == "token":
                                    emitted += text
                                await q.put(sse({"type": kind, "content": text}))
                            return final_message, emitted

                        # Weak local models reliably answer with few
                        # or no tools but degrade to empty / generic replies under a
                        # large tool list. So expose tools only while gathering data;
                        # once tool results are in the history, run the answer step
                        # with tools stripped so the model actually uses them.
                        step_tools = local_step_tools(messages, LOCAL_ASSISTANT_TOOLS)
                        try:
                            final_message, emitted = await _run_local_step(step_tools)
                        except TimeoutError:
                            await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim Warten auf die KI-Antwort. Bitte versuche es erneut oder kürze den Kontext."}))
                            return
                        tool_calls = (final_message or {}).get("tool_calls")
                        if not tool_calls:
                            # Local models intermittently return an
                            # *empty* completion once the tool list is large — no text,
                            # no tool call. When that happens, retry the same step with
                            # the tools stripped so the model reliably writes the answer
                            # from the context/tool results it already has.
                            if not emitted.strip():
                                await q.put(sse({"type": "clear"}))
                                try:
                                    _, emitted = await _run_local_step(None)
                                except TimeoutError:
                                    await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim Warten auf die KI-Antwort. Bitte versuche es erneut oder kürze den Kontext."}))
                                    return
                            await q.put(sse({"type": "done", "action": proposed_action}))
                            return

                    # Tool calls: clear any partial streamed step content on the client
                    await q.put(sse({"type": "clear"}))
                    messages.append({
                        "role": "assistant",
                        "content": final_message.get("content"),
                        "tool_calls": tool_calls,
                    })
                    for tool_call in tool_calls:
                        name = tool_call.get("function", {}).get("name")
                        await q.put(sse({"type": "tool", "name": name, "label": TOOL_LABELS.get(name, "Arbeite…")}))
                        try:
                            args = json.loads(tool_call.get("function", {}).get("arguments") or "{}")
                        except ValueError:
                            args = {}
                        executor = ASSISTANT_TOOL_EXECUTORS.get(name)
                        if executor:
                            result, action = executor(args, db, current_user)
                            if action:
                                proposed_action = action
                        else:
                            result = {"error": f"Unbekanntes Tool: {name}"}
                        messages.append({
                            "role": "tool",
                            "tool_call_id": tool_call.get("id"),
                            "content": json.dumps(result, ensure_ascii=False, default=str),
                        })

                await q.put(sse({"type": "token", "content": "Ich konnte die Anfrage nicht abschließen – bitte formuliere sie etwas konkreter."}))
                await q.put(sse({"type": "done", "action": proposed_action}))
            except Exception as e:
                print(f"Assistant stream error: {e}")
                await q.put(sse({"type": "error", "message": f"Fehler bei der Anfrage: {e}"}))
            finally:
                await q.put(None)  # sentinel: pipeline finished

        ka_task = asyncio.create_task(keepalive_worker())
        pl_task = asyncio.create_task(pipeline())
        try:
            while True:
                item = await q.get()
                if item is None:
                    break
                yield item
        finally:
            ka_task.cancel()
            pl_task.cancel()

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/chat")
async def chat_with_patient_context(
    request: ChatRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Chat with AI about a specific patient's history"""
    from app.db.model.model import SessionType

    provider = get_provider(http_request)
    config = get_azure_config() if provider == "azure" else None

    # 1. Fetch patient context if patient_id is provided
    context_str = ""
    if request.patient_id:
        # Find all session IDs for this patient
        session_ids = db.query(SessionPatient.session_id).filter(
            SessionPatient.patient_id == request.patient_id
        ).all()
        session_ids = [sid[0] for sid in session_ids]

        if session_ids:
            # Get recent protocols (limit to last 10 to fit in context)
            protocols = db.query(SessionProtocol).join(SessionLog).filter(
                SessionProtocol.session_id.in_(session_ids),
                SessionLog.user_id == current_user.id
            ).order_by(SessionLog.date.desc()).limit(10).all()

            context_parts = []
            for p in protocols:
                session = p.session
                s_type = db.query(SessionType).filter(SessionType.id == session.session_type_id).first()
                type_name = s_type.name if s_type else "Unbekannt"
                date_str = session.date.strftime("%d.%m.%Y")

                # Simple strip HTML (very basic)
                import re
                clean_text = re.sub('<[^<]+?>', '', p.protocol_text or "")

                context_parts.append(f"--- Sitzung vom {date_str} ({type_name}) ---\n{clean_text[:1000]}") # Limit per protocol

            context_str = "\n\n".join(context_parts)

    # 2. Build System Prompt
    system_prompt = """Du bist ein hilfreicher Assistent für einen Psychotherapeuten.
Du hast Zugriff auf die vergangenen Sitzungsprotokolle des Patienten.
Nutze diese Informationen, um Fragen des Therapeuten präzise zu beantworten.
Antworte professionell, kurz und bündig.
Wenn du eine Information nicht in den Protokollen findest, sage das ehrlich.
Achte streng auf Datenschutz und Vertraulichkeit."""

    if context_str:
        system_prompt += f"\n\nHIER SIND DIE VERGANGENEN PROTOKOLLE DES PATIENTEN:\n{context_str}"
    else:
        system_prompt += "\n\n(Keine vorangegangenen Protokolle für diesen Patienten gefunden oder kein Patient ausgewählt.)"

    # 3. Call Azure OpenAI if configured, otherwise fall back to Ollama
    relevant_history = request.history[-10:] if request.history else []

    if provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            return {"response": "Anthropic (Claude) ist nicht konfiguriert — bitte ANTHROPIC_API_KEY setzen."}
        try:
            reply = await anthropic_service.simple_chat(
                system_prompt, relevant_history, request.message,
                model=get_anthropic_model(http_request),
            )
            return {"response": reply}
        except Exception as e:
            print(f"Anthropic chat error: {e}")
            return {"response": "Claude-Dienst nicht erreichbar."}

    if config:
        try:
            deployment = os.environ.get("AZURE_OPENAI_DEPLOYMENT_CHAT", config["deployment"])
            url = f"{config['endpoint']}/openai/deployments/{deployment}/chat/completions?api-version={config['api_version']}"

            messages = [{"role": "system", "content": system_prompt}]
            for msg in relevant_history:
                if msg.get("role") in ["user", "assistant"] and msg.get("content"):
                    messages.append({"role": msg["role"], "content": msg["content"]})
            messages.append({"role": "user", "content": request.message})

            async with httpx.AsyncClient(timeout=30.0) as client:
                response = await client.post(
                    url,
                    headers={"Content-Type": "application/json", "api-key": config["api_key"]},
                    json={"messages": messages, "max_completion_tokens": 800, **({} if _skip_temperature(locals().get("deployment")) else {"temperature": 0.5, "top_p": 0.95})},
                )
                if response.status_code != 200:
                    print(f"Azure OpenAI Chat error: {response.status_code} - {response.text}")
                    return {"response": "Entschuldigung, ich konnte den Chat-Dienst nicht erreichen."}
                data = response.json()
                llm_usage.record_openai_response("azure", deployment, data)
                reply = data.get("choices", [{}])[0].get("message", {}).get("content", "").strip()
                return {"response": reply}
        except Exception as e:
            print(f"Chat completion error: {e}")
            return {"response": f"Fehler bei der Anfrage: {str(e)}"}
    else:
        # Ollama fallback (desktop mode)
        from app.services.ai_service import (
            REASONING_INSTRUCTION,
            split_reasoning,
            supports_native_think,
        )
        from app.services.ai_service import (
            chat_with_context as _chat,
        )
        try:
            local_model = get_local_model(http_request)
            reasoning_on = get_reasoning(http_request)
            if reasoning_on and not supports_native_think(local_model):
                system_prompt += REASONING_INSTRUCTION
            reply = await _chat(
                request.message, relevant_history, system_prompt,
                model=local_model, reasoning=reasoning_on,
            )
            answer, reasoning = split_reasoning(reply)
            return {"response": answer, "reasoning": reasoning}
        except Exception as e:
            print(f"Ollama chat error: {e}")
            return {"response": "KI-Dienst nicht erreichbar. Läuft Ollama auf localhost:11434?"}


