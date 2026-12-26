"""Wiki PDF library: upload, list, view, RAPTOR tree build, document chat with citations."""
import asyncio
import json
import logging
import os

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
)
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from app import paths
from app.api.ai_completion import get_local_model, get_provider, get_reasoning
from app.api.dependencies import get_current_user, get_db
from app.db.model.model import User, WikiDocument

router = APIRouter()
logger = logging.getLogger(__name__)

WIKI_DIR = str(paths.upload_subdir("wiki"))


def _fmt(doc: WikiDocument) -> dict:
    return {
        "id": doc.id,
        "filename": doc.filename,
        "original_filename": doc.original_filename,
        "title": doc.title,
        "description": doc.description,
        "file_size": doc.file_size,
        "page_count": doc.page_count,
        "chunk_count": doc.chunk_count,
        "extract_status": doc.extract_status,
        "rag_status": doc.rag_status,
        "raptor_progress": doc.raptor_progress,
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
    }


# ── background pipeline ───────────────────────────────────────────────────────
# Stages reflected in rag_status:
#   pending → extracting → ingesting → building_tree → done / error

async def _do_extract_and_ingest(doc_id: int, file_path: str) -> None:
    from app.db.connection import get_session_factory
    from app.db.model.model import WikiDocument as WD

    # Use the shared, SQLCipher-keyed session factory. Building a bare
    # create_engine() here would open the encrypted DB without the master key
    # PRAGMA → "file is not a database". The vault lives in this same process,
    # so the key is already in memory.
    db = get_session_factory()()

    def _update(**kwargs):
        db.query(WD).filter(WD.id == doc_id).update(kwargs)
        db.commit()

    try:
        doc = db.query(WD).filter(WD.id == doc_id).first()
        if not doc:
            return

        # ── Phase 1: extract text page-by-page ───────────────────────────────
        _update(extract_status="extracting")
        pages_content: list[tuple[int, str]] = []   # (page_num, text)
        try:
            def _extract():
                import pdfplumber
                import re
                res = []
                with pdfplumber.open(file_path) as pdf:
                    pc = len(pdf.pages)
                    for page_num, page in enumerate(pdf.pages, start=1):
                        text = page.extract_text()
                        if text and text.strip():
                            clean_text = re.sub(r'\(cid:\d+\)', '', text)
                            res.append((page_num, clean_text))
                return pc, res

            page_count, pages_content = await asyncio.to_thread(_extract)
            full_text = "\n\n".join(t for _, t in pages_content)
            _update(
                page_count=page_count,
                extracted_text=full_text,
                extract_status="done",
            )
        except Exception:
            _update(extract_status="error", rag_status="error")
            return

        if not pages_content:
            _update(rag_status="error")
            return

        # ── Phase 2: flat ChromaDB ingest (used as immediate fallback) ────────
        _update(rag_status="ingesting")
        title = doc.title
        source = doc.original_filename or doc.filename

        try:
            from app.services.rag_service import ingest_wiki_document
            n_chunks = await asyncio.to_thread(ingest_wiki_document, doc_id, full_text, title, source)
            _update(chunk_count=n_chunks)
        except Exception:
            # Non-fatal: continue to RAPTOR even if flat ingest failed
            pass

        # ── Phase 3: RAPTOR tree ──────────────────────────────────────────────
        _update(rag_status="building_tree", raptor_progress="Starte…")
        try:
            from app.services.raptor_service import (
                RAPTOR_WIKI_COLLECTION,
                build_raptor_tree,
            )

            def _progress(msg: str):
                _update(raptor_progress=msg)

            stats = await build_raptor_tree(
                doc_id=doc_id,
                pages_content=pages_content,
                title=title,
                source=source,
                collection_name=RAPTOR_WIKI_COLLECTION,
                on_progress=_progress,
            )
            _update(
                chunk_count=stats["leaf_count"],
                rag_status="done",
                raptor_progress=None,
            )
        except Exception:
            # Tree failed but flat ingest may still work
            _update(rag_status="error", raptor_progress=None)

    finally:
        db.close()


async def resume_stuck_wiki_uploads() -> None:
    """Re-run wiki ingestion left mid-pipeline by a killed/crashed backend.

    _do_extract_and_ingest() runs as a fire-and-forget BackgroundTasks job with no
    persistent queue — if the process dies mid-run (Electron window closed, logout
    tearing down the DB engine), the row is stuck at extracting/ingesting/
    building_tree forever and the frontend progress bar never resolves. Call this
    once on startup (Postgres) / vault unlock (encrypted SQLite) to reschedule
    anything left stuck. Restarting from Phase 1 is safe: flat ingest upserts by
    deterministic id and the RAPTOR tree is deleted-then-rebuilt per doc_id.
    """
    from app.db.connection import get_session_factory
    from app.db.model.model import WikiDocument as WD

    db = get_session_factory()()
    try:
        stuck = [
            (row.id, row.filename) for row in db.query(WD)
            .filter(WD.rag_status.notin_(["done", "error"]))
            .all()
        ]
    finally:
        db.close()

    for doc_id, filename in stuck:
        file_path = os.path.join(WIKI_DIR, filename)
        if not os.path.exists(file_path):
            logger.warning("stuck wiki doc id=%d: source file missing, marking error", doc_id)
            db2 = get_session_factory()()
            try:
                db2.query(WD).filter(WD.id == doc_id).update({"rag_status": "error"})
                db2.commit()
            finally:
                db2.close()
            continue
        logger.info("resuming stuck wiki upload doc_id=%d", doc_id)
        asyncio.create_task(_do_extract_and_ingest(doc_id, file_path))


# ── routes ────────────────────────────────────────────────────────────────────

@router.get("/", response_model=list[dict])
def list_documents(
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    docs = (
        db.query(WikiDocument)
        .filter(WikiDocument.user_id == user.id)
        .order_by(WikiDocument.created_at.desc())
        .all()
    )
    return [_fmt(d) for d in docs]


@router.get("/{doc_id}")
def get_document(
    doc_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    doc = db.query(WikiDocument).filter(
        WikiDocument.id == doc_id,
        WikiDocument.user_id == user.id,
    ).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Dokument nicht gefunden")
    result = _fmt(doc)
    result["extracted_text"] = doc.extracted_text
    return result


@router.post("/")
async def upload_document(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    title: str = Form(...),
    description: str | None = Form(None),
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if not (file.filename or "").lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Nur PDF-Dateien erlaubt")

    dest_filename = f"wiki_{user.id}_{os.urandom(8).hex()}.pdf"
    dest_path = os.path.join(WIKI_DIR, dest_filename)

    size = 0
    with open(dest_path, "wb") as f:
        while chunk := await file.read(65536):
            f.write(chunk)
            size += len(chunk)

    doc = WikiDocument(
        user_id=user.id,
        filename=dest_filename,
        original_filename=file.filename,
        title=title,
        description=description,
        file_size=size,
        extract_status="pending",
        rag_status="pending",
    )
    db.add(doc)
    db.commit()
    db.refresh(doc)

    background_tasks.add_task(_do_extract_and_ingest, doc.id, dest_path)
    return _fmt(doc)


@router.post("/{doc_id}/reingest")
async def reingest_document(
    doc_id: int,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    doc = db.query(WikiDocument).filter(
        WikiDocument.id == doc_id,
        WikiDocument.user_id == user.id,
    ).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Dokument nicht gefunden")
    if doc.extract_status != "done":
        raise HTTPException(status_code=400, detail="Text noch nicht extrahiert")

    file_path = os.path.join(WIKI_DIR, doc.filename)
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Datei nicht gefunden")

    db.query(WikiDocument).filter(WikiDocument.id == doc_id).update({"rag_status": "pending"})
    db.commit()

    background_tasks.add_task(_do_extract_and_ingest, doc.id, file_path)
    return _fmt(doc)


# ── ask / RAG ─────────────────────────────────────────────────────────────────

class AskRequest(BaseModel):
    question: str
    doc_id: int | None = None
    doc_ids: list[int] | None = None  # @-mention context: restrict retrieval to these docs
    patient_id: int | None = None     # @-mention patient: activates therapy-suggestion mode


def _build_patient_block(patient_id: int, db: DbSession, user) -> str:
    """Patient context for therapy-suggestion mode: AI summary + active diagnoses.

    Raises 404 when the patient doesn't belong to the user.
    """
    from app.db.model.model import Diagnose, Patient, PatientSummary
    from app.services.patient_summary_service import summary_context_text

    patient = db.query(Patient).filter(
        Patient.id == patient_id, Patient.user_id == user.id,
    ).first()
    if not patient:
        raise HTTPException(status_code=404, detail="Patient nicht gefunden")

    summary = db.query(PatientSummary).filter(
        PatientSummary.patient_id == patient_id
    ).first()
    diagnoses = db.query(Diagnose).filter(
        Diagnose.patient_id == patient_id,
        Diagnose.is_active == True,  # noqa: E712
    ).all()

    lines = [f"Patient: {patient.pseudonym}"]
    if diagnoses:
        lines.append("Aktive Diagnosen:")
        for d in diagnoses:
            lines.append(
                f"- {d.icd10_code or '?'} {d.title}"
                + (f" ({d.severity})" if d.severity else "")
            )
    summary_context = summary_context_text(summary)
    if summary_context:
        lines.append("")
        lines.append("Klinische Zusammenfassung (KI-generiert aus den Sitzungsprotokollen, "
                     "Referenzen [P<id> – <Datum>] verweisen auf Protokolle):")
        lines.append(summary_context)
    elif summary and summary.status in ("pending", "updating"):
        lines.append("(Zusammenfassung wird gerade erstellt — Basis sind nur die Diagnosen.)")
    else:
        lines.append("(Noch keine KI-Zusammenfassung vorhanden — Basis sind nur die Diagnosen.)")
    return "\n".join(lines)


def _resolve_ask_docs(body: AskRequest, db: DbSession, user: User) -> tuple[dict, list[int] | None]:
    """Validate ownership/readiness and return (doc_filenames, doc_ids_filter).

    Priority: explicit doc_ids (@-mentions) > selected doc_id > all ready docs.
    doc_ids_filter is None when retrieval should search all of the user's docs.
    """
    if body.doc_ids:
        mention_docs = db.query(WikiDocument).filter(
            WikiDocument.id.in_(body.doc_ids),
            WikiDocument.user_id == user.id,
            WikiDocument.rag_status.in_(["done", "building_tree"]),
        ).all()
        if not mention_docs:
            raise HTTPException(status_code=400, detail="Keines der gewählten Dokumente ist bereit")
        return {d.id: d.filename for d in mention_docs}, [d.id for d in mention_docs]

    if body.doc_id:
        doc = db.query(WikiDocument).filter(
            WikiDocument.id == body.doc_id,
            WikiDocument.user_id == user.id,
        ).first()
        if not doc:
            raise HTTPException(status_code=404, detail="Dokument nicht gefunden")
        if doc.rag_status not in ("done", "building_tree"):
            raise HTTPException(status_code=400, detail="Dokument noch nicht eingelesen")
        return {doc.id: doc.filename}, [doc.id]

    ready_docs = db.query(WikiDocument).filter(
        WikiDocument.user_id == user.id,
        WikiDocument.rag_status.in_(["done", "building_tree"]),
    ).all()
    if not ready_docs:
        raise HTTPException(status_code=400, detail="Noch keine Dokumente eingelesen")
    return {d.id: d.filename for d in ready_docs}, None


# Assumed Ollama context window (input + output). Override via env when the
# server runs with a different num_ctx (e.g. OLLAMA_CONTEXT_LENGTH).
WIKI_NUM_CTX = int(os.environ.get("WIKI_NUM_CTX", "16384"))
_CHARS_PER_TOKEN = 3  # conservative for German subword tokenization
_PROMPT_OVERHEAD_TOKENS = 400  # instructions + question + message framing


def _node_to_source(node: dict, doc_filenames: dict) -> dict:
    return {
        "doc_id": node["doc_id"],
        "title": node["title"],
        "pages": node["pages"],
        "filename": doc_filenames.get(node["doc_id"], ""),
        "level": node["level"],
    }


def _build_ask_prompt(question: str, context: str, patient_block: str | None = None) -> str:
    """Question-answer prompt; switches to therapy-suggestion mode when a patient is linked."""
    if patient_block:
        return (
            "Du bist ein klinischer Assistent für einen Psychotherapeuten. "
            "Erstelle auf Basis des Patientenkontexts und der Fachquellen konkrete, "
            "praxisnahe Interventions- und Therapievorschläge. "
            "Begründe jeden Vorschlag kurz: welcher Befund aus dem Patientenkontext "
            "(zitiere die Protokollreferenzen wie [P12 – 2026-05-02]) und welche Stelle "
            "der Fachquellen (mit Seitenangabe) ihn stützen. "
            "Mit 'Überblick' markierte Abschnitte dienen nur der Orientierung. "
            "Antworte auf Deutsch, strukturiert, fachlich präzise.\n\n"
            f"── Patientenkontext ──\n{patient_block}\n\n"
            f"── Fachquellen ──\n{context}\n\n"
            f"Anfrage: {question}"
        )
    return (
        "Du bist ein medizinischer Assistent für einen Psychotherapeuten. "
        "Beantworte die folgende Frage ausschließlich auf Basis der bereitgestellten Textauszüge. "
        "Mit 'Überblick' markierte Abschnitte dienen nur der Orientierung — "
        "zitiere Fakten aus den seitenmarkierten Textauszügen. "
        "Sei präzise und fachlich korrekt. Antworte auf Deutsch.\n\n"
        f"Textauszüge:\n{context}\n\n"
        f"Frage: {question}"
    )


def _retrieve_and_pack(
    question: str,
    doc_filenames: dict,
    doc_ids_filter: list[int] | None,
    max_output_tokens: int,
    reserved_chars: int = 0,
) -> tuple[str, list[dict]]:
    """
    RAPTOR navigation retrieval + token-budget-aware context packing.

    Summaries steer the descent to the right sections; only leaf chunks (exact
    text, exact pages) plus a short per-document overview go into the context.
    The packed context never exceeds (num_ctx − max_output − overhead) so long
    answers cannot push the prompt out of the model's window.
    """
    from app.services.rag_service import retrieve_wiki
    from app.services.raptor_service import (
        RAPTOR_WIKI_COLLECTION,
        collapsed_retrieval,
        wiki_navigate_retrieval,
    )

    target_ids = doc_ids_filter or list(doc_filenames.keys())
    nav = wiki_navigate_retrieval(question, doc_ids=target_ids, n_results=10)
    leaves, overviews = nav["leaves"], nav["overviews"]

    # Fallback chain: collapsed RAPTOR → flat wiki collection
    if not leaves:
        leaves = collapsed_retrieval(
            question, n_results=6,
            collection_name=RAPTOR_WIKI_COLLECTION, doc_ids=doc_ids_filter,
        )
    if not leaves:
        flat = retrieve_wiki(question, n_results=6, doc_ids=doc_ids_filter)
        return (flat or ""), []

    # ── pack within token budget ──────────────────────────────────────────────
    budget_tokens = max(WIKI_NUM_CTX - max_output_tokens - _PROMPT_OVERHEAD_TOKENS, 1000)
    budget_chars = max(budget_tokens * _CHARS_PER_TOKEN - reserved_chars, 2000)
    used = 0
    parts: list[str] = []
    sources: list[dict] = []
    seen_keys: set[str] = set()

    def _try_add(text: str, min_keep: int = 300) -> bool:
        nonlocal used
        remaining = budget_chars - used
        if remaining <= min_keep:
            return False
        if len(text) > remaining:
            text = text[:remaining - 2] + " …"
        parts.append(text)
        used += len(text)
        return True

    # Overview first: cheap orientation for the model, capped hard
    for ov in overviews:
        if _try_add(f"Überblick ({ov['title']}):\n{ov['text'][:700]}"):
            key = f"{ov['doc_id']}:{sorted(ov['pages'])}"
            if key not in seen_keys:
                seen_keys.add(key)
                sources.append(_node_to_source(ov, doc_filenames))

    # Leaves in relevance order until the budget is exhausted
    for leaf in leaves:
        pages_str = ", ".join(str(p) for p in sorted(leaf["pages"])) or "?"
        if not _try_add(f"[{leaf['title']} — S.{pages_str}]\n{leaf['text']}"):
            break
        key = f"{leaf['doc_id']}:{sorted(leaf['pages'])}"
        if key not in seen_keys:
            seen_keys.add(key)
            sources.append(_node_to_source(leaf, doc_filenames))

    return "\n\n---\n\n".join(parts), sources


@router.post("/ask")
async def ask_wiki(
    body: AskRequest,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """
    Semantic RAG answer with structured source citations.

    Uses RAPTOR collapsed retrieval if tree is ready; falls back to flat
    retrieve_wiki otherwise.

    Response:
      {
        "answer": "...",
        "sources": [
          {"doc_id": 1, "title": "...", "pages": [3,4], "filename": "...", "level": 0},
          ...
        ]
      }
    """
    # Ownership check + doc filter resolution (@-mentions > selected doc > all)
    doc_filenames, doc_ids_filter = _resolve_ask_docs(body, db, user)

    # Therapy-suggestion mode when a patient is @-mentioned
    patient_block = _build_patient_block(body.patient_id, db, user) if body.patient_id else None

    # RAPTOR navigation retrieval + budget-aware packing
    context, sources = _retrieve_and_pack(
        body.question, doc_filenames, doc_ids_filter, max_output_tokens=2500,
        reserved_chars=len(patient_block or ""),
    )
    if not context:
        raise HTTPException(status_code=400, detail="Keine relevanten Textstellen gefunden")

    prompt = _build_ask_prompt(body.question, context, patient_block)

    from app.services.ai_service import MODEL_PROTOCOL, _think_body
    from app.services.ai_service import _client as ollama
    resp = await ollama.chat.completions.create(
        model=MODEL_PROTOCOL,
        messages=[{"role": "user", "content": prompt}],
        extra_body=_think_body(MODEL_PROTOCOL, False),
    )
    answer = resp.choices[0].message.content or ""

    return {"answer": answer, "sources": sources}


@router.post("/ask/stream")
async def ask_wiki_stream(
    body: AskRequest,
    http_request: Request,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Streaming SSE variant of /ask — same RAG retrieval, streamed tokens."""
    # Ownership check + doc filter resolution (@-mentions > selected doc > all)
    doc_filenames, doc_ids_filter = _resolve_ask_docs(body, db, user)

    # ── model / provider selection (same headers as assistant) ────────────────
    provider = get_provider(http_request)
    local_model = get_local_model(http_request)
    reasoning_on = get_reasoning(http_request)

    # Reasoning eats into the token budget — without headroom the answer gets
    # cut off mid-sentence after a long think phase.
    max_out = 6000 if reasoning_on else 2500

    # Therapy-suggestion mode when a patient is @-mentioned
    patient_block = _build_patient_block(body.patient_id, db, user) if body.patient_id else None

    # RAPTOR navigation retrieval + budget-aware packing (budget shrinks as
    # max_out grows so prompt + answer always fit the context window)
    context, sources = _retrieve_and_pack(
        body.question, doc_filenames, doc_ids_filter, max_output_tokens=max_out,
        reserved_chars=len(patient_block or ""),
    )
    if not context:
        raise HTTPException(status_code=400, detail="Keine relevanten Textstellen gefunden")

    prompt = _build_ask_prompt(body.question, context, patient_block)
    messages = [{"role": "user", "content": prompt}]

    def sse(payload: dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    async def event_gen():
        # Send sources immediately so frontend can render chips while tokens stream
        yield sse({"type": "sources", "data": sources})

        try:
            if provider == "azure":
                from app.api.ai_completion import (
                    _azure_assistant_step,
                    get_azure_config,
                    get_azure_model,
                )
                from app.services.ai_service import split_reasoning
                config = get_azure_config()
                if not config:
                    yield sse({"type": "error", "message": "Azure nicht konfiguriert."})
                    return
                step = await _azure_assistant_step(messages, config, deployment=get_azure_model(http_request))
                if step.get("error"):
                    yield sse({"type": "error", "message": "Azure nicht erreichbar."})
                    return
                answer, reasoning = split_reasoning((step.get("content") or "").strip())
                if reasoning:
                    yield sse({"type": "reasoning", "content": reasoning})
                if answer:
                    yield sse({"type": "token", "content": answer})
            else:
                from app.services.ai_service import (
                    ThinkStreamFilter,
                )
                from app.services.ai_service import (
                    assistant_chat_stream as _local_stream,
                )
                think = ThinkStreamFilter()
                async with asyncio.timeout(300):
                    async for event in _local_stream(
                        messages, [], model=local_model, reasoning=reasoning_on,
                        max_tokens=max_out,
                    ):
                        if event["type"] == "token":
                            for kind, text in think.feed(event["content"]):
                                yield sse({"type": kind, "content": text})
                        elif event["type"] == "reasoning":
                            yield sse({"type": "reasoning", "content": event["content"]})
                for kind, text in think.flush():
                    yield sse({"type": kind, "content": text})

            yield sse({"type": "done"})
        except TimeoutError:
            yield sse({"type": "error", "message": "Zeitüberschreitung."})
        except Exception as exc:
            yield sse({"type": "error", "message": str(exc)})

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.put("/{doc_id}")
def update_document(
    doc_id: int,
    title: str | None = None,
    description: str | None = None,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    doc = db.query(WikiDocument).filter(
        WikiDocument.id == doc_id,
        WikiDocument.user_id == user.id,
    ).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Dokument nicht gefunden")
    if title is not None:
        doc.title = title
    if description is not None:
        doc.description = description
    db.commit()
    db.refresh(doc)
    return _fmt(doc)


@router.delete("/{doc_id}")
def delete_document(
    doc_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Delete document — removes DB record, PDF file, flat chunks, and RAPTOR tree."""
    doc = db.query(WikiDocument).filter(
        WikiDocument.id == doc_id,
        WikiDocument.user_id == user.id,
    ).first()
    if not doc:
        raise HTTPException(status_code=404, detail="Dokument nicht gefunden")

    file_path = os.path.join(WIKI_DIR, doc.filename)
    if os.path.exists(file_path):
        try:
            os.unlink(file_path)
        except OSError:
            pass

    from app.services.rag_service import delete_wiki_document
    from app.services.raptor_service import RAPTOR_WIKI_COLLECTION, delete_raptor_tree
    delete_wiki_document(doc_id)
    delete_raptor_tree(doc_id, collection_name=RAPTOR_WIKI_COLLECTION)

    db.delete(doc)
    db.commit()
    return {"ok": True}
