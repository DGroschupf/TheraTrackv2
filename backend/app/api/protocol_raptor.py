"""
Task 2 — Standalone RAPTOR retrieval for therapy session protocols.

Indexes SessionProtocol records into a separate RAPTOR tree
(collection: raptor_protocols) with rich metadata:
  session_date, patient_id, protocol_id, session_type

Exposed as a FastAPI router at /api/protocols/raptor/* so it integrates cleanly
with the existing protocol infrastructure without touching the wiki pipeline.

Typical flow
────────────
  POST /api/protocols/raptor/index          — rebuild full tree for user
  POST /api/protocols/raptor/index/{id}     — index / re-index single protocol
  GET  /api/protocols/raptor/search?q=...   — tree-traversal retrieval
  DELETE /api/protocols/raptor/index/{id}   — remove one protocol's nodes
"""

import re

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from sqlalchemy.orm import Session as DbSession

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import SessionProtocol, User
from app.services.raptor_service import (
    RAPTOR_PROTOCOLS_COLLECTION,
    build_raptor_tree,
    delete_raptor_tree,
    tree_traversal_retrieval,
)

router = APIRouter()


# ── text helpers ──────────────────────────────────────────────────────────────

_HTML_RE = re.compile(r"<[^>]+>")


def _strip_html(html: str) -> str:
    return _HTML_RE.sub(" ", html or "").strip()


def _protocol_to_pages(text: str) -> list[tuple[int, str]]:
    """
    Protocols have no physical pages, but we split them into logical 400-word
    'pages' so the RAPTOR chunker can tag chunks with a positional reference
    that maps back to paragraph ranges in the protocol editor.
    """
    words = text.split()
    PAGE_SIZE = 400
    pages: list[tuple[int, str]] = []
    for i, start in enumerate(range(0, len(words), PAGE_SIZE)):
        segment = " ".join(words[start : start + PAGE_SIZE])
        if segment.strip():
            pages.append((i + 1, segment))  # 1-indexed logical page
    return pages if pages else [(1, text[:2000])]


# ── background index task ─────────────────────────────────────────────────────

async def _index_protocol_task(
    protocol_id: int,
) -> None:
    """Background task: extract text from one protocol and build/update its RAPTOR subtree.

    Uses the app's shared, keyed engine — a freshly built create_engine() has no
    SQLCipher PRAGMA key and cannot read the encrypted vault.
    """
    from app.db.connection import get_session_factory
    from app.db.model.model import Patient as PT
    from app.db.model.model import SessionLog as SL
    from app.db.model.model import SessionProtocol as SP

    db = get_session_factory()()
    try:
        proto = db.query(SP).filter(SP.id == protocol_id).first()
        if not proto or not proto.protocol_text:
            return

        session = db.query(SL).filter(SL.id == proto.session_id).first()
        session_date = str(session.date) if session else ""
        session_type = (session.session_type.name if session and session.session_type else "")
        patient_ids = (
            [sp.patient_id for sp in session.patient_assignments] if session else []
        )
        patient_id = patient_ids[0] if patient_ids else None
        patient = db.query(PT).filter(PT.id == patient_id).first() if patient_id else None

        raw_text = _strip_html(proto.protocol_text)
        pages_content = _protocol_to_pages(raw_text)
        title = proto.protocol_title or f"Protokoll {session_date}"
        queue_label = f"{patient.pseudonym} – {title}" if patient else title

        await build_raptor_tree(
            doc_id=protocol_id,
            pages_content=pages_content,
            title=title,
            source=f"protokoll_{protocol_id}",
            collection_name=RAPTOR_PROTOCOLS_COLLECTION,
            queue_label=queue_label,
            extra_metadata={
                "protocol_id": protocol_id,
                "session_date": session_date,
                "session_type": session_type,
                "patient_id": patient_id if patient_id is not None else -1,
                "user_id": proto.user_id,
            },
        )
        db.query(SP).filter(SP.id == protocol_id).update({"raptor_indexed": True})
        db.commit()
    finally:
        db.close()


async def _index_all_task(user_id: int) -> None:
    from app.db.connection import get_session_factory
    from app.db.model.model import SessionProtocol as SP

    db = get_session_factory()()
    try:
        protocols = db.query(SP).filter(SP.user_id == user_id).all()
        ids = [p.id for p in protocols if p.protocol_text]
    finally:
        db.close()

    # Index sequentially to avoid Ollama overload
    for pid in ids:
        await _index_protocol_task(pid)


# ── routes ────────────────────────────────────────────────────────────────────

@router.post("/index")
async def index_all_protocols(
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Re-index all protocols for the current user (background)."""
    count = db.query(SessionProtocol).filter(
        SessionProtocol.user_id == user.id,
        SessionProtocol.protocol_text.isnot(None),
    ).count()

    background_tasks.add_task(_index_all_task, user.id)
    return {
        "queued": count,
        "message": f"{count} Protokolle werden im Hintergrund eingelesen.",
    }


@router.post("/index/{protocol_id}")
async def index_single_protocol(
    protocol_id: int,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Index / re-index a single protocol."""
    proto = db.query(SessionProtocol).filter(
        SessionProtocol.id == protocol_id,
        SessionProtocol.user_id == user.id,
    ).first()
    if not proto:
        raise HTTPException(status_code=404, detail="Protokoll nicht gefunden")
    if not proto.protocol_text:
        raise HTTPException(status_code=400, detail="Protokoll hat keinen Text")

    background_tasks.add_task(_index_protocol_task, protocol_id)
    return {"protocol_id": protocol_id, "status": "indexing"}


@router.get("/search")
def search_protocols(
    q: str = Query(..., min_length=2),
    patient_id: int | None = Query(None),
    n_results: int = Query(5, ge=1, le=20),
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """
    RAPTOR tree-traversal search over indexed therapy protocols.

    Returns matched text chunks with full provenance metadata:
      protocol_id, session_date, patient_id, logical page range, node level.

    When patient_id is provided the tree is filtered to that patient's protocols
    before traversal (ChromaDB where-clause at every level).
    """
    # Collect protocol IDs accessible to this user (+ optional patient filter)
    query = db.query(SessionProtocol.id).filter(SessionProtocol.user_id == user.id)
    if patient_id is not None:
        # SessionProtocol → SessionLog → SessionPatient chain
        from app.db.model.model import SessionLog as SL
        from app.db.model.model import SessionPatient as SPA
        accessible_session_ids = (
            db.query(SPA.session_id)
            .filter(SPA.patient_id == patient_id)
            .subquery()
        )
        accessible_proto_ids = (
            db.query(SL.id)
            .filter(SL.id.in_(accessible_session_ids))
            .subquery()
        )
        query = query.filter(SessionProtocol.session_id.in_(accessible_proto_ids))

    accessible_ids = {row[0] for row in query.all()}
    if not accessible_ids:
        return {"results": [], "query": q}

    # Run tree traversal (no doc_id filter = search all indexed protocols)
    # Then filter results by ownership
    raw = tree_traversal_retrieval(
        query=q,
        doc_id=None,
        n_results=n_results * 2,  # fetch extra, then filter
        collection_name=RAPTOR_PROTOCOLS_COLLECTION,
    )

    filtered = [
        r for r in raw
        if r.get("doc_id") in accessible_ids
        or r.get("protocol_id") in accessible_ids
    ][:n_results]

    return {
        "query": q,
        "results": filtered,
    }


@router.delete("/index/{protocol_id}")
def delete_protocol_index(
    protocol_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Remove all RAPTOR nodes for one protocol."""
    proto = db.query(SessionProtocol).filter(
        SessionProtocol.id == protocol_id,
        SessionProtocol.user_id == user.id,
    ).first()
    if not proto:
        raise HTTPException(status_code=404, detail="Protokoll nicht gefunden")

    delete_raptor_tree(protocol_id, collection_name=RAPTOR_PROTOCOLS_COLLECTION)
    return {"ok": True, "protocol_id": protocol_id}
