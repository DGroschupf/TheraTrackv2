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
from .chat import _azure_assistant_step, _google_assistant_step, _azure_assistant_step_stream, _google_assistant_step_stream, _user_message_content, _build_wiki_context_block
from .generation import ProtocolGenerationRequest
class ProtocolEditRequest(BaseModel):
    instruction: str
    protocol_html: str
    history: list[dict] = []
    # Optional context: patient (summary + diagnoses) and @-mentioned wiki sources
    patient_id: int | None = None
    wiki_doc_ids: list[int] | None = None
    # @-mentioned image attachments — their saved AI vision description is injected
    attachment_ids: list[int] | None = None


PROTOCOL_EDIT_SYSTEM_PROMPT = """Du bist ein Redaktionsassistent für Psychotherapeuten und überarbeitest Sitzungsprotokolle.
Du erhältst das aktuelle Protokoll als nummerierte Blöcke ([BLOCK-1], [BLOCK-2], …) sowie eine Anweisung des Therapeuten.

Änderungen vorschlagen:
- Rufe das Werkzeug propose_document_edit auf, um deine Änderungen vorzuschlagen.
- Referenziere im edits-Array die [BLOCK-N] Nummern der Blöcke, die du ändern möchtest.
- Operationen: "replace" (Block ersetzen), "insert_after" (neuen Block nach N einfügen), "delete" (Block entfernen).
- Gib im html-Feld reines HTML zurück (nur <h2>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <u>, <br>).
- Bei komplett leerem Dokument oder vollständiger Neufassung: nutze full_html statt edits.

Regeln:
- Wird ein markierter Abschnitt mitgeliefert, ersetze GENAU diesen Abschnitt über den passenden Block.
- Behalte die vorhandene Inline-Formatierung bei: fette, kursive und unterstrichene Textteile müssen auch im überarbeiteten Text dieselbe Formatierung behalten.
- Erfinde keine klinischen Fakten. Stütze neue Inhalte auf die im Protokoll vorhandenen Informationen; fehlen Informationen, formuliere einen neutralen Entwurf.
- Verwende professionelle, klinische Fachsprache.
- Ist die Anweisung mehrdeutig oder fehlen wesentliche Informationen, stelle EINE kurze Rückfrage als normalen Text (OHNE propose_document_edit aufzurufen).
- KEINE Markdown-Codeblöcke, keine <html>/<body>/<head>-Tags."""


_HTML_BLOCK_TAG_RE = re.compile(r"<(?:p|h[1-6]|ul|ol|li|div|table|section|article|blockquote|br|strong|em|b|i|u)\b", re.IGNORECASE)


def _strip_code_fences(text: str) -> str:
    """Remove markdown code fences (```html ... ```) anywhere in the text."""
    return re.sub(r"```[a-zA-Z0-9_-]*\n?", "", text or "").strip()


def _plaintext_to_html(text: str) -> str:
    """Convert plain text with blank-line paragraphs into simple HTML."""
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    return "".join(f"<p>{p.replace(chr(10), '<br>')}</p>" for p in paragraphs)


_TOP_LEVEL_BLOCK_RE = re.compile(
    r"(<(?:h[1-6]|p|ul|ol|table|div|section|article|blockquote)\b[^>]*>.*?</(?:h[1-6]|p|ul|ol|table|div|section|article|blockquote)>)",
    re.IGNORECASE | re.DOTALL,
)


def number_protocol_blocks(html: str) -> tuple[str, list[str]]:
    """Parse protocol HTML into numbered blocks for the model prompt.

    Returns (numbered_prompt_text, original_blocks) where original_blocks[i]
    is the raw HTML of block i+1 (0-indexed list, 1-indexed labels).
    Stray text between block tags is absorbed into the preceding block.
    """
    if not html or not html.strip():
        return "(Leeres Dokument)", []

    blocks: list[str] = []
    last_end = 0
    for m in _TOP_LEVEL_BLOCK_RE.finditer(html):
        # Capture any stray whitespace/text between blocks
        gap = html[last_end:m.start()].strip()
        if gap and blocks:
            # Attach stray text to previous block
            blocks[-1] += "\n" + gap
        elif gap:
            blocks.append(gap)
        blocks.append(m.group(0))
        last_end = m.end()
    # Trailing content after the last block tag
    trailing = html[last_end:].strip()
    if trailing and blocks:
        blocks[-1] += "\n" + trailing
    elif trailing:
        blocks.append(trailing)

    if not blocks:
        # No block-level tags found — treat the whole thing as one block
        blocks = [html.strip()]

    lines = []
    for i, block in enumerate(blocks, 1):
        lines.append(f"[BLOCK-{i}]")
        lines.append(block)
        lines.append("")

    return "\n".join(lines), blocks


def apply_block_edits(original_blocks: list[str], edits: list[dict]) -> str:
    """Apply block-level edits to produce the final HTML.

    Each edit is {block: int, operation: str, html?: str}.
    Operations: 'replace', 'insert_after', 'delete'.
    Edits are processed in reverse block order so indices stay valid.
    """
    result = list(original_blocks)
    # Sort by block number descending so later indices don't shift
    for edit in sorted(edits, key=lambda e: e.get("block", 0), reverse=True):
        idx = edit.get("block", 0) - 1  # 1-indexed → 0-indexed
        if idx < 0 or idx >= len(result):
            continue
        op = edit.get("operation", "replace")
        new_html = _strip_code_fences(edit.get("html", ""))
        if op == "replace" and new_html:
            result[idx] = new_html
        elif op == "delete":
            result.pop(idx)
        elif op == "insert_after" and new_html:
            result.insert(idx + 1, new_html)
    return "\n".join(result)


def _find_document_edit_call(tool_calls: list[dict] | None) -> dict | None:
    """Pull the parsed args of a propose_document_edit call out of an OpenAI-style
    tool_calls list (function.name / function.arguments-as-JSON-string), or None."""
    for tc in tool_calls or []:
        if tc.get("function", {}).get("name") == "propose_document_edit":
            try:
                return json.loads(tc["function"].get("arguments") or "{}")
            except (ValueError, TypeError):
                return {}
    return None


def _resolve_document_edit_args(args: dict, original_blocks: list[str]) -> tuple[str, str, str]:
    """Extract (summary, updated_html, message) from parsed propose_document_edit args.

    Returns the same triple as _parse_protocol_edit_response so callers can
    handle both paths uniformly.
    """
    summary = (args.get("summary") or "").strip()
    full_html = _strip_code_fences(args.get("full_html") or "")
    edits = args.get("edits")

    if full_html:
        # Complete document rewrite
        return summary, full_html, ""
    if edits and original_blocks:
        # Block-level edits — splice into original
        updated = apply_block_edits(original_blocks, edits)
        return summary, updated, ""
    # No edits and no full_html — treat as conversational (clarifying question)
    return "", "", summary or "Es konnte kein Änderungsvorschlag erstellt werden."


def _parse_protocol_edit_response(content: str) -> tuple[str, str, str]:
    """Split the model output into (summary, updated_html, message).

    ``message`` is a conversational reply — a clarifying question, refusal, or a
    "no data found" note — that must be shown in the chat, NEVER written into the
    editor. It is set only when the model produced no document at all (no
    ---HTML--- separator and no HTML block tags). Everything else keeps the
    document path and returns an empty ``message``.

    Tolerant towards common model formatting mistakes: code fences around or
    inside the output, numbered prefixes ("3. ```html"), missing ---HTML---
    separator, or wrapper tags like <html>/<body>.
    """
    text = _strip_code_fences(content)
    # Drop a leading list numbering the model sometimes adds ("3. ", "1) ")
    text = re.sub(r"^\s*\d+[\.\)]\s*", "", text)

    if "---HTML---" in text:
        summary, _, html = text.partition("---HTML---")
    else:
        match = _HTML_BLOCK_TAG_RE.search(text)
        if match:
            # No separator: everything before the first HTML tag is the summary
            summary, html = text[:match.start()], text[match.start():]
        else:
            # No document produced: the model replied conversationally (clarifying
            # question / refusal / "no data"). Route it to the chat, not the editor.
            return "", "", text.strip()

    summary = summary.strip()
    summary = re.sub(r"^\s*\d+[\.\)]\s*", "", summary)
    # The summary shown in the chat must never contain raw HTML
    summary = re.sub(r"<[^>]+>", " ", summary)
    summary = re.sub(r"\s{2,}", " ", summary).strip()

    html = _strip_code_fences(html)
    # Unwrap full-document output
    for tag in ("html", "head", "body"):
        html = re.sub(rf"</?{tag}[^>]*>", "", html, flags=re.IGNORECASE)
    html = html.strip()

    if html and "<" not in html:
        html = _plaintext_to_html(html)
    elif html:
        # Trailing prose after the last tag (e.g. model commentary) → own paragraph
        last_close = html.rfind(">")
        trailing = html[last_close + 1:].strip() if last_close != -1 else ""
        if trailing:
            html = html[:last_close + 1]
        leading_end = html.find("<")
        leading = html[:leading_end].strip() if leading_end > 0 else ""
        if leading:
            html = f"<p>{leading}</p>" + html[leading_end:]

    return summary, html, ""


def _patient_tool_hint(patient_id: int) -> str:
    """Tell the model to PULL patient context itself via the read tools (no static dump).

    Applies to every provider. Static injection was dropped: an observed weak local
    model ignored the injected summary anyway, so the dump only cost context. Models
    that need clinical facts must fetch them, which also lets them pull exactly what
    the instruction needs instead of a fixed budget of protocols.
    """
    return (
        f"\n\n(Patient-ID für Werkzeugaufrufe: {patient_id}. Hole dir den nötigen Kontext ÜBER DIE "
        "WERKZEUGE, BEVOR du schreibst. Starte IMMER mit get_patient_summary für den Therapieverlauf — "
        "sie zitiert die zugehörigen Protokolle als [P<id> – Datum]. Brauchst du den Volltext eines "
        "zitierten Protokolls (z. B. für ein wörtliches Detail), rufe DANACH get_protocol(protocol_id) mit "
        "genau dieser id auf — nicht list_sessions oder get_patient_protocols, das sind nur Indizes ohne "
        "Text. get_patient_diagnoses für Diagnosen. Rufe nur die für die Anweisung wirklich nötigen "
        "Werkzeuge auf.)"
    )


def _build_protocol_edit_context(db: Session, user: User, request: "ProtocolEditRequest") -> str:
    """Context appendix for protocol editing.

    Patient context is NOT injected — the model pulls it via the read tools (hint below).
    @-mentioned wiki docs / attachments ARE injected: no tool can target a specific
    doc_id or attachment_id, and the @-mention is an explicit "use exactly this source".
    """
    extra = ""
    if request.patient_id:
        extra += _patient_tool_hint(request.patient_id)
    if request.wiki_doc_ids:
        extra += _build_wiki_context_block(db, user, request.wiki_doc_ids, request.instruction)
    if request.attachment_ids:
        extra += _build_attachment_context_block(db, user, request.attachment_ids)
    return extra


def _build_attachment_context_block(db: Session, user: User, attachment_ids: list[int]) -> str:
    """Context appendix for @-mentioned image attachments: their saved AI descriptions.

    Only auth-owned attachments are included. Attachments without an ai_description
    (never analysed) are noted so the model does not invent content.
    """
    from app.db.model.model import ProtocolAttachment
    try:
        rows = db.query(ProtocolAttachment).join(SessionProtocol).join(SessionLog).filter(
            ProtocolAttachment.id.in_(attachment_ids),
            SessionLog.user_id == user.id,
        ).all()
    except Exception:
        return ""
    if not rows:
        return ""
    parts = []
    for a in rows:
        if a.ai_description:
            parts.append(f"[Anhang {a.id} – {a.filename}]:\n{a.ai_description.strip()[:3000]}")
        else:
            parts.append(
                f"[Anhang {a.id} – {a.filename}]: (noch nicht analysiert — "
                "keine Bildbeschreibung verfügbar, nichts erfinden)"
            )
    return (
        "\n\nReferenzierte Bildanhänge (vom Therapeuten mit @ erwähnt — als Faktenquelle "
        "nutzen, mit [Anhang <id>] zitieren):\n\n" + "\n\n---\n\n".join(parts)
    )


@router.post("/protocol-edit")
async def suggest_protocol_edit(
    request: ProtocolEditRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Suggest an edited version of a protocol based on a chat instruction"""
    if not request.instruction.strip():
        return {"updated_html": "", "summary": "", "error": "Keine Anweisung angegeben."}

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    system_prompt = (
        PROTOCOL_EDIT_SYSTEM_PROMPT + _EDIT_TOOLS_NOTE
        + _build_protocol_edit_context(db, current_user, request)
    )

    if provider == "azure":
        config = get_azure_config()
        if not config:
            return {"updated_html": "", "summary": "", "error": "AI configuration missing."}
    elif provider == "google":
        config = get_google_config()
        if not config:
            return {"updated_html": "", "summary": "", "error": "AI configuration missing."}
    elif provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            return {"updated_html": "", "summary": "", "error": "Anthropic (Claude) ist nicht konfiguriert."}
        config = None
    else:
        config = None

    numbered_protocol, original_blocks = number_protocol_blocks(request.protocol_html or "")

    messages = [{"role": "system", "content": system_prompt}]
    for msg in request.history[-6:]:
        if msg.get("role") in ["user", "assistant"] and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({
        "role": "user",
        "content": (
            f"Anweisung: {request.instruction}\n\n"
            f"Aktuelles Protokoll (nummerierte Blöcke):\n{numbered_protocol}"
        )
    })

    try:
        content, edit_args = await _document_edit_tool_loop(
            provider, config, http_request, messages, db, current_user,
            local_model=local_model, reasoning_on=reasoning_on,
        )
    except Exception as e:
        print(f"Protocol edit error: {e}")
        return {"updated_html": "", "summary": "", "error": str(e)}

    if edit_args is not None:
        summary, updated_html, message = _resolve_document_edit_args(edit_args, original_blocks)
    elif content:
        summary, updated_html, message = _parse_protocol_edit_response(content)
    else:
        return {"updated_html": "", "summary": "", "error": "AI request failed."}
    return {"updated_html": updated_html, "summary": summary, "message": message}


@router.post("/protocol-edit/stream")
async def suggest_protocol_edit_stream(
    request: ProtocolEditRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Streaming variant of /protocol-edit: emits SSE `token`/`tool`/`reasoning` events
    while generating, then one `done` event with the parsed {updated_html, summary,
    message} (same parsing as the non-streaming endpoint, run on the full text once
    generation completes — the ---HTML--- format can't be reliably parsed mid-stream).
    """
    from app.services.ai_service import ThinkStreamFilter, split_reasoning
    from app.services.ai_service import assistant_chat_stream as _local_stream

    def sse(payload: dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    if not request.instruction.strip():
        async def _empty():
            yield sse({"type": "error", "message": "Keine Anweisung angegeben."})
        return StreamingResponse(_empty(), media_type="text/event-stream")

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    system_prompt = (
        PROTOCOL_EDIT_SYSTEM_PROMPT + _EDIT_TOOLS_NOTE
        + _build_protocol_edit_context(db, current_user, request)
    )

    if provider == "azure":
        config = get_azure_config()
    elif provider == "google":
        config = get_google_config()
    else:
        config = None

    numbered_protocol, original_blocks = number_protocol_blocks(request.protocol_html or "")

    messages = [{"role": "system", "content": system_prompt}]
    for msg in request.history[-6:]:
        if msg.get("role") in ("user", "assistant") and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({
        "role": "user",
        "content": (
            f"Anweisung: {request.instruction}\n\n"
            f"Aktuelles Protokoll (nummerierte Blöcke):\n{numbered_protocol}"
        ),
    })

    _STEP_TIMEOUT = 120

    async def event_gen():
        q: asyncio.Queue = asyncio.Queue()

        async def keepalive_worker():
            while True:
                await asyncio.sleep(20)
                await q.put(sse({"type": "ping"}))

        async def pipeline():
            try:
                content = ""
                edit_args = None
                if provider == "anthropic":
                    from app.services import anthropic_service
                    if not anthropic_service.is_configured():
                        await q.put(sse({"type": "error", "message": "Anthropic (Claude) ist nicht konfiguriert."}))
                        return

                    captured: dict = {}

                    def _exec(name, a):
                        if name == "propose_document_edit":
                            captured["args"] = a
                            return {"status": "edit_proposed", "summary": a.get("summary", "")}, None
                        ex = ASSISTANT_TOOL_EXECUTORS.get(name)
                        return ex(a, db, current_user) if ex else ({"error": f"Unbekanntes Tool: {name}"}, None)

                    try:
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            async for ev in anthropic_service.stream_assistant(
                                messages, BERICHT_EDIT_TOOLS, _exec,
                                model=get_anthropic_model(http_request), max_tokens=4000,
                            ):
                                if ev["type"] == "token":
                                    content += ev["content"]
                                    await q.put(sse({"type": "token", "content": ev["content"]}))
                                elif ev["type"] == "clear":
                                    content = ""
                                    await q.put(sse({"type": "clear"}))
                                elif ev["type"] == "tool":
                                    await q.put(sse({"type": "tool", "label": TOOL_LABELS.get(ev["name"], "Arbeite…")}))
                    except TimeoutError:
                        await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                        return
                    edit_args = captured.get("args")
                elif provider in ("azure", "google"):
                    if not config:
                        await q.put(sse({"type": "error", "message": f"{'Azure OpenAI' if provider == 'azure' else 'Google AI'} nicht konfiguriert."}))
                        return
                    # Azure/Google steps aren't token-streamed upstream; emit the
                    # whole answer as one token event once it's ready.
                    try:
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            content, edit_args = await _document_edit_tool_loop(
                                provider, config, http_request, messages, db, current_user,
                                local_model=local_model, reasoning_on=reasoning_on, q=q
                            )
                    except TimeoutError:
                        await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                        return
                    if content:
                        await q.put(sse({"type": "token", "content": content}))
                else:
                    async def _run_local_step(tools, reasoning):
                        think = ThinkStreamFilter()
                        final_message = None
                        emitted = ""
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            async for event in _local_stream(messages, tools, model=local_model, reasoning=reasoning, max_tokens=4000):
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

                    for _ in range(5):
                        step_tools = local_step_tools(messages, LOCAL_BERICHT_EDIT_TOOLS)
                        try:
                            final_message, emitted = await _run_local_step(
                                step_tools, reasoning_on and step_tools is None,
                            )
                        except TimeoutError:
                            await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim Warten auf die KI-Antwort."}))
                            return
                        tool_calls = (final_message or {}).get("tool_calls")
                        if not tool_calls:
                            content = emitted
                            break
                        edit_args = _find_document_edit_call(tool_calls)
                        if edit_args is not None:
                            break
                        await q.put(sse({"type": "clear"}))
                        messages.append({
                            "role": "assistant",
                            "content": final_message.get("content"),
                            "tool_calls": tool_calls,
                        })
                        for tool_call in tool_calls:
                            name = tool_call.get("function", {}).get("name")
                            await q.put(sse({"type": "tool", "label": TOOL_LABELS.get(name, "Arbeite…")}))
                            try:
                                args = json.loads(tool_call.get("function", {}).get("arguments") or "{}")
                            except ValueError:
                                args = {}
                            executor = ASSISTANT_TOOL_EXECUTORS.get(name)
                            result = executor(args, db, current_user)[0] if executor else {"error": f"Unbekanntes Tool: {name}"}
                            messages.append({
                                "role": "tool",
                                "tool_call_id": tool_call.get("id"),
                                "content": json.dumps(result, ensure_ascii=False, default=str),
                            })
                    else:
                        # Exhausted the tool budget — tools are stripped on this final
                        # step, so ask for a plain-text fallback answer instead.
                        messages.append({
                            "role": "user",
                            "content": "Bitte gib jetzt eine kurze Zusammenfassung und das vollständige überarbeitete Dokument als HTML in Klartext aus.",
                        })
                        await q.put(sse({"type": "clear"}))
                        _, content = await _run_local_step(None, reasoning_on)

                if edit_args is not None:
                    summary, updated_html, message = _resolve_document_edit_args(edit_args, original_blocks)
                elif content:
                    answer, _ = split_reasoning(content.strip())
                    summary, updated_html, message = _parse_protocol_edit_response(answer)
                else:
                    await q.put(sse({"type": "error", "message": "AI request failed."}))
                    return
                await q.put(sse({"type": "done", "updated_html": updated_html, "summary": summary, "message": message}))
            except Exception as e:
                print(f"Protocol edit stream error: {e}")
                await q.put(sse({"type": "error", "message": str(e)}))
            finally:
                await q.put(None)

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


BERICHT_EDIT_TOOL_NAMES = {
    "get_patient_protocols", "get_protocol", "get_patient_diagnoses", "get_patient_summary",
    "compare_protocols", "search_protocols", "get_patient_antraege",
    "lookup_icd10", "ask_wiki", "propose_document_edit",
}


BERICHT_EDIT_TOOLS = [t for t in ASSISTANT_TOOLS if t["function"]["name"] in BERICHT_EDIT_TOOL_NAMES]


LOCAL_BERICHT_EDIT_TOOL_NAMES = BERICHT_EDIT_TOOL_NAMES - {"compare_protocols"}


LOCAL_BERICHT_EDIT_TOOLS = [
    t for t in ASSISTANT_TOOLS if t["function"]["name"] in LOCAL_BERICHT_EDIT_TOOL_NAMES
]


_EDIT_TOOLS_NOTE = (
    "\n\nDu kannst Werkzeuge aufrufen, um weiteren Kontext zu holen (frühere Protokolle, "
    "Diagnosen, KI-Zusammenfassung, ICD-10, Fachliteratur), BEVOR du das Protokoll überarbeitest. "
    "Um deine Überarbeitung am Ende einzureichen, rufe ZWINGEND das Werkzeug propose_document_edit auf."
)


_BERICHT_FORMAT_CONTRACT = """

Du erhältst das aktuelle Dokument als nummerierte Blöcke ([BLOCK-1], [BLOCK-2], …).
Wenn Werkzeuge verfügbar sind, rufe ZUERST die nötigen auf, um Protokolle, Diagnosen und den Therapieverlauf zu sammeln.

Um das fertige Dokument/die Änderungen einzureichen:
- Rufe das Werkzeug propose_document_edit auf.
- Referenziere im edits-Array die [BLOCK-N] Nummern der Blöcke, die du ändern möchtest.
- Bei einem komplett neuen Dokument (z.B. Bericht schreiben aus dem Nichts): nutze full_html statt edits.

Regeln:
- Setze die Anweisung des Therapeuten direkt um.
- Erfinde keine klinischen Fakten. Stütze dich auf die bereitgestellten bzw. über Werkzeuge abgerufenen Informationen; fehlen einzelne Details, formuliere einen neutralen, klar als Platzhalter erkennbaren Entwurf (z. B. „[bitte ergänzen: …]“).
- Ist die Anweisung selbst unklar oder fehlen dir für einen sinnvollen Bericht wesentliche Angaben, die weder im Dokument stehen noch über die Werkzeuge auffindbar sind, stelle EINE kurze, konkrete Rückfrage als normalen Text (OHNE propose_document_edit aufzurufen).
- Verwende professionelle, klinische Fachsprache und achte strikt auf Pseudonymisierung — niemals Klarnamen.
- KEINE Markdown-Codeblöcke (```), keine <html>/<body>/<head>-Tags."""


_BERICHT_TYPE_GUIDANCE = {
    "GUTACHTER_UEBUNG": (
        "Du schreibst einen GUTACHTERÜBUNGSBERICHT im Gutachterstil. Er dient als Übung für das echte "
        "Gutachten und geht an die Supervisor:in. Gliederung: 1. Symptomatik und psychischer Befund, "
        "2. lebensgeschichtliche/biografische Entwicklung, 3. Verhaltensanalyse bzw. Psychodynamik "
        "(z. B. SORCK, Makro-/Mikroanalyse), 4. Diagnose nach ICD-10 mit Kriterienbezug, 5. Therapieziele "
        "und Behandlungsplan, 6. Prognose."
    ),
    "UMWANDLUNG": (
        "Du schreibst das Gutachten (Bericht an den Gutachter) für einen UMWANDLUNGSANTRAG von Kurzzeit- "
        "auf Langzeittherapie. Begründe fachlich die Notwendigkeit der Fortführung als Langzeittherapie. "
        "Nutze die übliche Gutachtenstruktur (Symptomatik, Verhaltensanalyse/Psychodynamik, ICD-10-Diagnose, "
        "bisheriger Verlauf, Therapieziele, Prognose)."
    ),
    "FOLGE": (
        "Du schreibst das Gutachten (Bericht an den Gutachter) für einen FOLGEANTRAG (Fortführung der "
        "Langzeittherapie). Stelle den bisherigen Verlauf und die Zielerreichung dar und begründe den "
        "weiteren Behandlungsbedarf. Nutze die übliche Gutachtenstruktur."
    ),
    "ABSCHLUSS": (
        "Du schreibst einen ABSCHLUSSBERICHT zum Ende der Therapie. Gliederung: 1. Ausgangslage und Diagnose, "
        "2. Behandlungsverlauf und Interventionen, 3. Zielerreichung und Ergebnis, 4. Empfehlungen/Ausblick "
        "(inkl. Rezidivprophylaxe)."
    ),
    "FALL": (
        "Du schreibst einen ausführlichen FALLBERICHT über den GESAMTEN Therapieverlauf EINES Patienten. "
        "Gliederung: Anamnese, Diagnostik (ICD-10), Fallkonzeption/Verhaltensanalyse, Therapieverlauf mit "
        "Interventionen und Wendepunkten, Ergebnis/Zielerreichung, kritische Reflexion."
    ),
    "GROSSER_FALL": (
        "Du schreibst einen GROSSEN FALLBERICHT, der die gesamte Therapie MEHRERER Patient:innen ausführlich "
        "und detailliert darstellt. Behandle jede:n Patient:in in einem eigenen Abschnitt (Anamnese, Diagnostik, "
        "Fallkonzeption, Verlauf, Ergebnis, Reflexion) und schließe mit einer übergreifenden Reflexion ab."
    ),
}


def _bericht_system_prompt(doc_type: str) -> str:
    guidance = _BERICHT_TYPE_GUIDANCE.get(
        (doc_type or "").upper(),
        "Du bist ein Redaktionsassistent für Psychotherapeuten und hilfst beim Schreiben klinischer Berichte.",
    )
    return (
        "Du bist ein erfahrener Psychotherapeut und Redaktionsassistent, der klinische Berichte im deutschen "
        "Ausbildungs- und Gutachterkontext verfasst und überarbeitet.\n\n" + guidance + _BERICHT_FORMAT_CONTRACT
    )


class BerichtEditRequest(BaseModel):
    instruction: str
    document_html: str
    doc_type: str  # GUTACHTER_UEBUNG | ABSCHLUSS | FALL | GROSSER_FALL | UMWANDLUNG | FOLGE | GUTACHTEN
    history: list[dict] = []
    patient_id: int | None = None
    patient_ids: list[int] | None = None  # for GROSSER_FALL
    wiki_doc_ids: list[int] | None = None
    attachment_ids: list[int] | None = None


def _build_bericht_edit_context(db: Session, user: User, request: "BerichtEditRequest") -> str:
    """Context appendix for report editing.

    Patient context is NOT injected — the model pulls it via the read tools (per-patient
    hint below). @-mentioned wiki docs / attachments ARE injected: no tool can target a
    specific doc_id or attachment_id, and the @-mention is an explicit source pick.
    """
    doc_type = (request.doc_type or "").upper()
    extra = ""

    if doc_type == "GROSSER_FALL" and request.patient_ids:
        ids = request.patient_ids[:6]
        extra += (
            "\n\n(Patient-IDs für Werkzeugaufrufe: " + ", ".join(str(i) for i in ids)
            + " — rufe pro Patient:in get_patient_summary / get_patient_protocols / "
            "get_patient_diagnoses auf, BEVOR du den Abschnitt schreibst.)"
        )
    elif request.patient_id:
        extra += _patient_tool_hint(request.patient_id)

    if request.wiki_doc_ids:
        extra += _build_wiki_context_block(db, user, request.wiki_doc_ids, request.instruction)
    if request.attachment_ids:
        extra += _build_attachment_context_block(db, user, request.attachment_ids)
    return extra


async def _document_edit_tool_loop(provider: str, config: dict | None, http_request: Request,
                                   messages: list[dict], db: Session, user: User,
                                   local_model: str | None = None, reasoning_on: bool = False,
                                   max_iters: int = 5, q: asyncio.Queue | None = None) -> tuple[str, dict | None]:
    """Gather clinical context via read tools, then return the final result.

    Returns (content, edit_args): edit_args is the parsed propose_document_edit
    arguments when the model submitted its edit via the write tool (the normal
    path); content is the raw text answer when it replied conversationally
    instead (clarifying question, or a local model's text fallback once tools
    are stripped — see below).

    Works across all providers — including local (Ollama) models, which get the
    same read + write tools. For local models the tools are exposed only while
    gathering; once tool results are in the history the answer step runs
    tools-stripped, which keeps weak local models from blanking (same pattern
    as the /assistant loop) — such models fall back to a plain-text answer,
    parsed by the caller via _parse_protocol_edit_response.
    """
    from app.services.ai_service import split_reasoning

    if provider == "anthropic":
        from app.services import anthropic_service

        captured: dict = {}

        def _exec(name, a):
            if name == "propose_document_edit":
                captured["args"] = a
                return {"status": "edit_proposed", "summary": a.get("summary", "")}, None
            ex = ASSISTANT_TOOL_EXECUTORS.get(name)
            return ex(a, db, user) if ex else ({"error": f"Unbekanntes Tool: {name}"}, None)

        res = await anthropic_service.run_assistant(
            messages, BERICHT_EDIT_TOOLS, _exec,
            model=get_anthropic_model(http_request), max_tokens=4000,
        )
        if "args" in captured:
            return "", captured["args"]
        answer, _ = split_reasoning((res.get("content") or "").strip())
        return answer, None

    async def _step():
        if provider == "local":
            from app.services.ai_service import assistant_chat as _local_step
            step_tools = local_step_tools(messages, LOCAL_BERICHT_EDIT_TOOLS)
            return await _local_step(messages, step_tools, model=local_model,
                                     reasoning=reasoning_on and step_tools is None)
        if provider == "azure":
            return await _azure_assistant_step(messages, config, deployment=get_azure_model(http_request),
                                               tools=BERICHT_EDIT_TOOLS, max_tokens=4000)
        return await _google_assistant_step(messages, config, deployment=get_google_model(http_request),
                                            tools=BERICHT_EDIT_TOOLS, max_tokens=4000)

    for _ in range(max_iters):
        step = await _step()
        if step.get("error"):
            return "", None
        tool_calls = step.get("tool_calls")
        if not tool_calls:
            answer, _ = split_reasoning((step.get("content") or "").strip())
            return answer, None
        edit_args = _find_document_edit_call(tool_calls)
        if edit_args is not None:
            return "", edit_args
        messages.append({"role": "assistant", "content": step.get("content"), "tool_calls": tool_calls})
        for tool_call in tool_calls:
            name = tool_call.get("function", {}).get("name")
            try:
                args = json.loads(tool_call.get("function", {}).get("arguments") or "{}")
            except ValueError:
                args = {}
            executor = ASSISTANT_TOOL_EXECUTORS.get(name)
            result = executor(args, db, user)[0] if executor else {"error": f"Unbekanntes Tool: {name}"}
            messages.append({
                "role": "tool",
                "tool_call_id": tool_call.get("id"),
                "content": json.dumps(result, ensure_ascii=False, default=str),
            })

    # Exhausted the tool budget — nudge the model to submit its edit now.
    messages.append({
        "role": "user",
        "content": "Bitte rufe jetzt das Werkzeug propose_document_edit auf, um deine Änderungen einzureichen.",
    })

    if q and provider in ("azure", "google"):
        def sse(payload: dict) -> str:
            return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
        content = ""
        if provider == "azure":
            async for chunk in _azure_assistant_step_stream(messages, config, deployment=get_azure_model(http_request), tools=BERICHT_EDIT_TOOLS, max_tokens=4000):
                content += chunk
                await q.put(sse({"type": "token", "content": chunk}))
        else:
            async for chunk in _google_assistant_step_stream(messages, config, deployment=get_google_model(http_request), tools=BERICHT_EDIT_TOOLS, max_tokens=4000):
                content += chunk
                await q.put(sse({"type": "token", "content": chunk}))
        answer, _ = split_reasoning(content.strip())
        return answer, None

    step = await _step()
    edit_args = _find_document_edit_call(step.get("tool_calls"))
    if edit_args is not None:
        return "", edit_args
    answer, _ = split_reasoning((step.get("content") or "").strip())
    return answer, None


@router.post("/bericht-edit")
async def suggest_bericht_edit(
    request: BerichtEditRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Suggest an edited version of a clinical report, with a type-specific prompt and read tools."""
    if not request.instruction.strip():
        return {"updated_html": "", "summary": "", "error": "Keine Anweisung angegeben."}

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    system_prompt = _bericht_system_prompt(request.doc_type) + _build_bericht_edit_context(db, current_user, request)

    if provider == "azure":
        config = get_azure_config()
        if not config:
            return {"updated_html": "", "summary": "", "error": "AI configuration missing."}
    elif provider == "google":
        config = get_google_config()
        if not config:
            return {"updated_html": "", "summary": "", "error": "AI configuration missing."}
    elif provider == "anthropic":
        from app.services import anthropic_service
        if not anthropic_service.is_configured():
            return {"updated_html": "", "summary": "", "error": "Anthropic (Claude) ist nicht konfiguriert."}
        config = None
    else:
        config = None

    numbered_document, original_blocks = number_protocol_blocks(request.document_html or "")

    messages = [{"role": "system", "content": system_prompt}]
    for msg in request.history[-6:]:
        if msg.get("role") in ("user", "assistant") and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({
        "role": "user",
        "content": (
            f"Anweisung: {request.instruction}\n\n"
            f"Aktuelles Dokument (nummerierte Blöcke):\n{numbered_document}"
        ),
    })

    try:
        content, edit_args = await _document_edit_tool_loop(
            provider, config, http_request, messages, db, current_user,
            local_model=local_model, reasoning_on=reasoning_on,
        )
    except Exception as e:
        print(f"Bericht edit error: {e}")
        return {"updated_html": "", "summary": "", "error": str(e)}

    if edit_args is not None:
        summary, updated_html, message = _resolve_document_edit_args(edit_args, original_blocks)
    elif content:
        summary, updated_html, message = _parse_protocol_edit_response(content)
    else:
        return {"updated_html": "", "summary": "", "error": "AI request failed."}
    return {"updated_html": updated_html, "summary": summary, "message": message}


@router.post("/bericht-edit/stream")
async def suggest_bericht_edit_stream(
    request: BerichtEditRequest,
    http_request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    _usage=Depends(usage_guard),
):
    """Streaming variant of /protocol-edit: emits SSE `token`/`tool`/`reasoning` events
    while generating, then one `done` event with the parsed {updated_html, summary,
    message} (same parsing as the non-streaming endpoint, run on the full text once
    generation completes — the ---HTML--- format can't be reliably parsed mid-stream).
    """
    from app.services.ai_service import ThinkStreamFilter, split_reasoning
    from app.services.ai_service import assistant_chat_stream as _local_stream

    def sse(payload: dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    if not request.instruction.strip():
        async def _empty():
            yield sse({"type": "error", "message": "Keine Anweisung angegeben."})
        return StreamingResponse(_empty(), media_type="text/event-stream")

    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)
    system_prompt = (
        _bericht_system_prompt(request.doc_type) + _build_bericht_edit_context(db, current_user, request)
    )

    if provider == "azure":
        config = get_azure_config()
    elif provider == "google":
        config = get_google_config()
    else:
        config = None

    numbered_document, original_blocks = number_protocol_blocks(request.document_html or "")

    messages = [{"role": "system", "content": system_prompt}]
    for msg in request.history[-6:]:
        if msg.get("role") in ("user", "assistant") and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({
        "role": "user",
        "content": (
            f"Anweisung: {request.instruction}\n\n"
            f"Aktuelles Dokument (nummerierte Blöcke):\n{numbered_document}"
        ),
    })

    _STEP_TIMEOUT = 120

    async def event_gen():
        q: asyncio.Queue = asyncio.Queue()

        async def keepalive_worker():
            while True:
                await asyncio.sleep(20)
                await q.put(sse({"type": "ping"}))

        async def pipeline():
            try:
                content = ""
                edit_args = None
                if provider == "anthropic":
                    from app.services import anthropic_service
                    if not anthropic_service.is_configured():
                        await q.put(sse({"type": "error", "message": "Anthropic (Claude) ist nicht konfiguriert."}))
                        return

                    captured: dict = {}

                    def _exec(name, a):
                        if name == "propose_document_edit":
                            captured["args"] = a
                            return {"status": "edit_proposed", "summary": a.get("summary", "")}, None
                        ex = ASSISTANT_TOOL_EXECUTORS.get(name)
                        return ex(a, db, current_user) if ex else ({"error": f"Unbekanntes Tool: {name}"}, None)

                    try:
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            async for ev in anthropic_service.stream_assistant(
                                messages, BERICHT_EDIT_TOOLS, _exec,
                                model=get_anthropic_model(http_request), max_tokens=4000,
                            ):
                                if ev["type"] == "token":
                                    content += ev["content"]
                                    await q.put(sse({"type": "token", "content": ev["content"]}))
                                elif ev["type"] == "clear":
                                    content = ""
                                    await q.put(sse({"type": "clear"}))
                                elif ev["type"] == "tool":
                                    await q.put(sse({"type": "tool", "label": TOOL_LABELS.get(ev["name"], "Arbeite…")}))
                    except TimeoutError:
                        await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                        return
                    edit_args = captured.get("args")
                elif provider in ("azure", "google"):
                    if not config:
                        await q.put(sse({"type": "error", "message": f"{'Azure OpenAI' if provider == 'azure' else 'Google AI'} nicht konfiguriert."}))
                        return
                    # Azure/Google steps aren't token-streamed upstream; emit the
                    # whole answer as one token event once it's ready.
                    try:
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            content, edit_args = await _document_edit_tool_loop(
                                provider, config, http_request, messages, db, current_user,
                                local_model=local_model, reasoning_on=reasoning_on, q=q
                            )
                    except TimeoutError:
                        await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim KI-Aufruf."}))
                        return
                    if content:
                        await q.put(sse({"type": "token", "content": content}))
                else:
                    async def _run_local_step(tools, reasoning):
                        think = ThinkStreamFilter()
                        final_message = None
                        emitted = ""
                        async with asyncio.timeout(_STEP_TIMEOUT):
                            async for event in _local_stream(messages, tools, model=local_model, reasoning=reasoning, max_tokens=4000):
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

                    for _ in range(5):
                        step_tools = local_step_tools(messages, LOCAL_BERICHT_EDIT_TOOLS)
                        try:
                            final_message, emitted = await _run_local_step(
                                step_tools, reasoning_on and step_tools is None,
                            )
                        except TimeoutError:
                            await q.put(sse({"type": "error", "message": "Zeitüberschreitung beim Warten auf die KI-Antwort."}))
                            return
                        tool_calls = (final_message or {}).get("tool_calls")
                        if not tool_calls:
                            content = emitted
                            break
                        edit_args = _find_document_edit_call(tool_calls)
                        if edit_args is not None:
                            break
                        await q.put(sse({"type": "clear"}))
                        messages.append({
                            "role": "assistant",
                            "content": final_message.get("content"),
                            "tool_calls": tool_calls,
                        })
                        for tool_call in tool_calls:
                            name = tool_call.get("function", {}).get("name")
                            await q.put(sse({"type": "tool", "label": TOOL_LABELS.get(name, "Arbeite…")}))
                            try:
                                args = json.loads(tool_call.get("function", {}).get("arguments") or "{}")
                            except ValueError:
                                args = {}
                            executor = ASSISTANT_TOOL_EXECUTORS.get(name)
                            result = executor(args, db, current_user)[0] if executor else {"error": f"Unbekanntes Tool: {name}"}
                            messages.append({
                                "role": "tool",
                                "tool_call_id": tool_call.get("id"),
                                "content": json.dumps(result, ensure_ascii=False, default=str),
                            })
                    else:
                        # Exhausted the tool budget — tools are stripped on this final
                        # step, so ask for a plain-text fallback answer instead.
                        messages.append({
                            "role": "user",
                            "content": "Bitte gib jetzt eine kurze Zusammenfassung und das vollständige überarbeitete Dokument als HTML in Klartext aus.",
                        })
                        await q.put(sse({"type": "clear"}))
                        _, content = await _run_local_step(None, reasoning_on)

                if edit_args is not None:
                    summary, updated_html, message = _resolve_document_edit_args(edit_args, original_blocks)
                elif content:
                    answer, _ = split_reasoning(content.strip())
                    summary, updated_html, message = _parse_protocol_edit_response(answer)
                else:
                    await q.put(sse({"type": "error", "message": "AI request failed."}))
                    return
                await q.put(sse({"type": "done", "updated_html": updated_html, "summary": summary, "message": message}))
            except Exception as e:
                print(f"Bericht edit stream error: {e}")
                await q.put(sse({"type": "error", "message": str(e)}))
            finally:
                await q.put(None)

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


