"""Supervision & session-preparation API.

Covers three things that share the same target-session model:
  * prep data  — the raw material shown in the left pane of the prep board
  * highlights — curated spans of that material (prep-scoped)
  * todos      — the agenda / checklist for the session
Plus two AI-assist endpoints (suggest highlights, generate summary) that reuse
the existing local-model service.
"""
import json as _json

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import (
    Diagnose,
    Highlight,
    Patient,
    PatientSummary,
    SessionLog,
    SessionPatient,
    SessionProtocol,
    SessionRecording,
    SessionStatus,
    SessionType,
    SupervisionTodo,
    Supervisor,
    User,
)
from app.services.patient_summary_service import summary_context_text

router = APIRouter()


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
def _supervision_type_ids(db: DbSession) -> list[int]:
    rows = db.query(SessionType.id).filter(SessionType.code.like("%SUPERVISION%")).all()
    return [r[0] for r in rows]


def _get_target(db: DbSession, session_id: int, user: User) -> SessionLog:
    s = db.query(SessionLog).filter(
        SessionLog.id == session_id, SessionLog.user_id == user.id
    ).first()
    if not s:
        raise HTTPException(status_code=404, detail="Sitzung nicht gefunden")
    return s


def _serialize_session_source(db: DbSession, s: SessionLog, user: User,
                              type_names: dict, status_names: dict) -> dict:
    """One source card: a session with its protocol, recordings and attachments."""
    protocol = db.query(SessionProtocol).filter(SessionProtocol.session_id == s.id).first()
    protocol_dict = None
    if protocol:
        protocol_dict = {
            "id": protocol.id,
            "title": protocol.protocol_title,
            "text": protocol.protocol_text,
            "transcription": protocol.audio_transcription,
        }
    recordings = db.query(SessionRecording).filter(
        SessionRecording.session_id == s.id, SessionRecording.user_id == user.id
    ).all()
    rec_list = [{
        "id": r.id,
        "filename": r.filename,
        "original_filename": r.original_filename,
        "media_type": getattr(r, "media_type", None) or "audio",
        "duration_seconds": r.duration_seconds,
        "transcript": r.transcript,
        "transcript_status": r.transcript_status,
        "media_url": f"/api/recordings/{r.id}/media",
        "audio_url": f"/api/recordings/{r.id}/media",  # back-compat alias
    } for r in recordings]
    attachments = []
    if protocol:
        attachments = [{
            "id": a.id, "filename": a.filename, "mime_type": a.mime_type,
        } for a in protocol.attachments]
    return {
        "id": s.id,
        "date": s.date.isoformat() if s.date else None,
        "type": type_names.get(s.session_type_id),
        "epm": s.epm,
        "status": status_names.get(s.session_status_id),
        "notes": s.notes,
        "protocol": protocol_dict,
        "recordings": rec_list,
        "attachments": attachments,
    }


# ---------------------------------------------------------------------------
# list supervision sessions
# ---------------------------------------------------------------------------
@router.get("/list")
def list_supervision_sessions(
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    sup_ids = _supervision_type_ids(db)
    if not sup_ids:
        return []
    sessions = db.query(SessionLog).filter(
        SessionLog.user_id == user.id,
        SessionLog.session_type_id.in_(sup_ids),
    ).order_by(SessionLog.date.desc()).all()
    type_names = {t.id: t.name for t in db.query(SessionType).all()}
    result = []
    for s in sessions:
        patient_ids = [sp.patient_id for sp in s.patient_assignments]
        patients = db.query(Patient).filter(Patient.id.in_(patient_ids)).all() if patient_ids else []
        supervisor = None
        if s.supervisor_id:
            sup = db.query(Supervisor).filter(Supervisor.id == s.supervisor_id).first()
            supervisor = sup.name if sup else None
        result.append({
            "id": s.id,
            "date": s.date.isoformat() if s.date else None,
            "type": type_names.get(s.session_type_id),
            "supervisor": supervisor,
            "supervisor_id": s.supervisor_id,
            "patient_pseudonyms": [p.pseudonym for p in patients],
            "patient_count": len(patient_ids),
            "highlight_count": db.query(Highlight).filter(Highlight.target_session_id == s.id).count(),
        })
    return result


# ---------------------------------------------------------------------------
# preparation data
# ---------------------------------------------------------------------------
@router.get("/prep/{session_id}")
def get_prep_data(
    session_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Build the left-pane source data for a session's preparation.

    Therapy target  → each linked patient's full session history.
    Supervision target → each linked patient's sessions since that patient's
    previous supervision (the "since last supervision" delta).
    """
    target = _get_target(db, session_id, user)
    sup_ids = _supervision_type_ids(db)
    is_supervision = target.session_type_id in sup_ids

    type_names = {t.id: t.name for t in db.query(SessionType).all()}
    status_names = {s.id: s.name for s in db.query(SessionStatus).all()}

    patient_ids = [sp.patient_id for sp in target.patient_assignments]
    patients_data = []
    for pid in patient_ids:
        patient = db.query(Patient).filter(Patient.id == pid, Patient.user_id == user.id).first()
        if not patient:
            continue

        cutoff_date = None
        if is_supervision:
            prev_sup = db.query(SessionLog).join(
                SessionPatient, SessionPatient.session_id == SessionLog.id
            ).filter(
                SessionPatient.patient_id == pid,
                SessionLog.user_id == user.id,
                SessionLog.session_type_id.in_(sup_ids),
                SessionLog.id != target.id,
                SessionLog.date < target.date,
            ).order_by(SessionLog.date.desc()).first()
            cutoff_date = prev_sup.date if prev_sup else None

        q = db.query(SessionLog).join(
            SessionPatient, SessionPatient.session_id == SessionLog.id
        ).filter(
            SessionPatient.patient_id == pid,
            SessionLog.user_id == user.id,
            SessionLog.id != target.id,
        )
        if is_supervision:
            # therapy sessions (non-supervision) in the delta window
            q = q.filter(~SessionLog.session_type_id.in_(sup_ids))
            q = q.filter(SessionLog.date <= target.date)
            if cutoff_date:
                q = q.filter(SessionLog.date > cutoff_date)
        sessions = q.order_by(SessionLog.date.desc()).all()

        # diagnoses + AI summary give the therapist quick orientation
        diagnoses = db.query(Diagnose).filter(
            Diagnose.patient_id == pid, Diagnose.is_active == True  # noqa: E712
        ).all()
        summary = db.query(PatientSummary).filter(PatientSummary.patient_id == pid).first()

        patients_data.append({
            "patient_id": pid,
            "pseudonym": patient.pseudonym,
            "cutoff_date": cutoff_date.isoformat() if cutoff_date else None,
            "summary": summary_context_text(summary) or None,
            "diagnoses": [{"icd10_code": d.icd10_code, "title": d.title} for d in diagnoses],
            "sessions": [
                _serialize_session_source(db, s, user, type_names, status_names)
                for s in sessions
            ],
        })

    return {
        "target_session_id": target.id,
        "target_date": target.date.isoformat() if target.date else None,
        "is_supervision": is_supervision,
        "patients": patients_data,
    }


# ---------------------------------------------------------------------------
# highlights
# ---------------------------------------------------------------------------
class HighlightCreate(BaseModel):
    patient_id: int | None = None
    source_type: str  # recording | protocol | note
    source_recording_id: int | None = None
    source_protocol_id: int | None = None
    source_session_id: int | None = None
    start_seconds: float | None = None
    end_seconds: float | None = None
    text_quote: str | None = None
    char_start: int | None = None
    char_end: int | None = None
    label: str | None = None
    note: str | None = None
    order_index: int | None = None


class HighlightUpdate(BaseModel):
    label: str | None = None
    note: str | None = None
    order_index: int | None = None


def _highlight_origin(db: DbSession, h: Highlight) -> dict:
    """Where a highlight came from — patient and source session, for display.

    The prep board and the live view both show highlights out of context, so
    each one has to carry its own origin label.
    """
    pseudonym = None
    if h.patient_id:
        p = db.query(Patient.pseudonym).filter(Patient.id == h.patient_id).first()
        pseudonym = p[0] if p else None
    date, type_name = None, None
    if h.source_session_id:
        row = db.query(SessionLog.date, SessionType.name).join(
            SessionType, SessionType.id == SessionLog.session_type_id
        ).filter(SessionLog.id == h.source_session_id).first()
        if row:
            date = row[0].isoformat() if row[0] else None
            type_name = row[1]
    return {
        "patient_pseudonym": pseudonym,
        "source_session_date": date,
        "source_session_type": type_name,
    }


def _fmt_highlight(h: Highlight, db: DbSession | None = None) -> dict:
    origin = _highlight_origin(db, h) if db is not None else {}
    return {
        **origin,
        "id": h.id,
        "target_session_id": h.target_session_id,
        "patient_id": h.patient_id,
        "source_type": h.source_type,
        "source_recording_id": h.source_recording_id,
        "source_protocol_id": h.source_protocol_id,
        "source_session_id": h.source_session_id,
        "start_seconds": h.start_seconds,
        "end_seconds": h.end_seconds,
        "text_quote": h.text_quote,
        "char_start": h.char_start,
        "char_end": h.char_end,
        "label": h.label,
        "note": h.note,
        "order_index": h.order_index,
    }


@router.get("/{session_id}/highlights")
def list_highlights(
    session_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    _get_target(db, session_id, user)
    hs = db.query(Highlight).filter(
        Highlight.target_session_id == session_id, Highlight.user_id == user.id
    ).order_by(Highlight.order_index, Highlight.id).all()
    return [_fmt_highlight(h, db) for h in hs]


@router.post("/{session_id}/highlights")
def create_highlight(
    session_id: int,
    body: HighlightCreate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    _get_target(db, session_id, user)
    if body.order_index is None:
        max_order = db.query(Highlight).filter(
            Highlight.target_session_id == session_id
        ).count()
        order_index = max_order
    else:
        order_index = body.order_index
    h = Highlight(
        user_id=user.id,
        target_session_id=session_id,
        **body.model_dump(exclude={"order_index"}),
        order_index=order_index,
    )
    db.add(h)
    db.commit()
    db.refresh(h)
    return _fmt_highlight(h, db)


@router.put("/highlights/{highlight_id}")
def update_highlight(
    highlight_id: int,
    body: HighlightUpdate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    h = db.query(Highlight).filter(
        Highlight.id == highlight_id, Highlight.user_id == user.id
    ).first()
    if not h:
        raise HTTPException(status_code=404, detail="Highlight nicht gefunden")
    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(h, key, value)
    db.commit()
    db.refresh(h)
    return _fmt_highlight(h, db)


@router.delete("/highlights/{highlight_id}")
def delete_highlight(
    highlight_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    h = db.query(Highlight).filter(
        Highlight.id == highlight_id, Highlight.user_id == user.id
    ).first()
    if not h:
        raise HTTPException(status_code=404, detail="Highlight nicht gefunden")
    db.delete(h)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# todos
# ---------------------------------------------------------------------------
class TodoCreate(BaseModel):
    text: str
    patient_id: int | None = None


class TodoUpdate(BaseModel):
    text: str | None = None
    done: bool | None = None
    order_index: int | None = None


def _fmt_todo(t: SupervisionTodo) -> dict:
    return {
        "id": t.id,
        "target_session_id": t.target_session_id,
        "patient_id": t.patient_id,
        "text": t.text,
        "done": t.done,
        "order_index": t.order_index,
    }


@router.get("/{session_id}/todos")
def list_todos(
    session_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    _get_target(db, session_id, user)
    ts = db.query(SupervisionTodo).filter(
        SupervisionTodo.target_session_id == session_id, SupervisionTodo.user_id == user.id
    ).order_by(SupervisionTodo.order_index, SupervisionTodo.id).all()
    return [_fmt_todo(t) for t in ts]


@router.post("/{session_id}/todos")
def create_todo(
    session_id: int,
    body: TodoCreate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    _get_target(db, session_id, user)
    order_index = db.query(SupervisionTodo).filter(
        SupervisionTodo.target_session_id == session_id
    ).count()
    t = SupervisionTodo(
        user_id=user.id,
        target_session_id=session_id,
        text=body.text,
        patient_id=body.patient_id,
        order_index=order_index,
    )
    db.add(t)
    db.commit()
    db.refresh(t)
    return _fmt_todo(t)


@router.put("/todos/{todo_id}")
def update_todo(
    todo_id: int,
    body: TodoUpdate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    t = db.query(SupervisionTodo).filter(
        SupervisionTodo.id == todo_id, SupervisionTodo.user_id == user.id
    ).first()
    if not t:
        raise HTTPException(status_code=404, detail="Todo nicht gefunden")
    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(t, key, value)
    db.commit()
    db.refresh(t)
    return _fmt_todo(t)


@router.delete("/todos/{todo_id}")
def delete_todo(
    todo_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    t = db.query(SupervisionTodo).filter(
        SupervisionTodo.id == todo_id, SupervisionTodo.user_id == user.id
    ).first()
    if not t:
        raise HTTPException(status_code=404, detail="Todo nicht gefunden")
    db.delete(t)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# AI assist
# ---------------------------------------------------------------------------
def _collect_prep_text(prep: dict, limit: int = 12000) -> str:
    """Flatten prep data into a compact text block for the model."""
    parts = []
    for p in prep.get("patients", []):
        parts.append(f"### Patient: {p['pseudonym']}")
        if p.get("summary"):
            parts.append(f"Zusammenfassung: {p['summary']}")
        for s in p.get("sessions", []):
            header = f"[Sitzung {s['date']} · {s.get('type') or ''}]"
            proto = (s.get("protocol") or {}).get("text") or ""
            transcripts = " ".join(
                (r.get("transcript") or "") for r in s.get("recordings", [])
            )
            body = (proto + " " + transcripts).strip()
            if body:
                parts.append(f"{header}\n{body}")
    text = "\n\n".join(parts)
    return text[:limit]


@router.post("/{session_id}/suggest-highlights")
async def suggest_highlights(
    session_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Ask the local model to propose key moments worth marking."""
    from app.services.ai_service import chat_with_context, split_reasoning

    prep = get_prep_data(session_id, db, user)
    material = _collect_prep_text(prep)
    if not material.strip():
        return {"suggestions": []}

    system = (
        "Du bist ein klinischer Supervisions-Assistent. Analysiere das Sitzungsmaterial "
        "und schlage die wichtigsten Momente vor, die in einer Supervision besprochen "
        "werden sollten (therapeutische Wendepunkte, Risiken, unklare Interventionen, "
        "Beziehungsdynamik). Antworte AUSSCHLIESSLICH als JSON-Array mit Objekten der Form "
        '{"label": "kurzer Titel", "note": "1 Satz warum relevant"}. Maximal 6 Einträge.'
    )
    try:
        raw = await chat_with_context(material, [], system)
        clean, _ = split_reasoning(raw)
        clean = clean.strip()
        # tolerate code fences / prose around the JSON
        start = clean.find("[")
        end = clean.rfind("]")
        suggestions = _json.loads(clean[start:end + 1]) if start >= 0 and end > start else []
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"KI-Vorschläge fehlgeschlagen: {e}")

    return {"suggestions": suggestions if isinstance(suggestions, list) else []}


class SummaryRequest(BaseModel):
    notes: str | None = None


@router.post("/{session_id}/summary")
async def generate_summary(
    session_id: int,
    body: SummaryRequest,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Draft a summary for the Finish step from the highlights + live notes."""
    from app.services.ai_service import chat_with_context, split_reasoning

    _get_target(db, session_id, user)
    highlights = db.query(Highlight).filter(
        Highlight.target_session_id == session_id, Highlight.user_id == user.id
    ).order_by(Highlight.order_index).all()
    hl_lines = []
    for h in highlights:
        piece = h.label or h.text_quote or ""
        if h.note:
            piece += f" — {h.note}"
        if piece.strip():
            hl_lines.append(f"- {piece.strip()}")
    hl_block = "\n".join(hl_lines) or "(keine Highlights markiert)"
    notes = (body.notes or "").strip() or "(keine Notizen)"

    system = (
        "Du bist ein Assistent für Psychotherapeuten. Formuliere aus den markierten "
        "Highlights und den Sitzungsnotizen eine strukturierte, sachliche Zusammenfassung "
        "der Sitzung auf Deutsch. Nutze kurze Absätze. Gib nur die Zusammenfassung zurück."
    )
    message = f"Highlights:\n{hl_block}\n\nNotizen:\n{notes}"
    try:
        raw = await chat_with_context(message, [], system)
        clean, _ = split_reasoning(raw)
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Zusammenfassung fehlgeschlagen: {e}")

    return {"summary": clean.strip()}
