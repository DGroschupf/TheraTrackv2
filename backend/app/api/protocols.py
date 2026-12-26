import os
import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app import paths
from app.api.dependencies import get_current_user, get_db
from app.db.model.model import ProtocolAttachment, SessionLog, SessionProtocol, SessionStatus, User

router = APIRouter()

UPLOAD_DIR = str(paths.upload_subdir("protocols"))


class ProtocolUpdate(BaseModel):
    protocol_text: str | None = None
    protocol_title: str | None = None
    audio_transcription: str | None = None
    # Legacy field
    content: str | None = None


class ProtocolResponse(BaseModel):
    id: int
    session_id: int
    protocol_text: str | None
    protocol_title: str | None
    audio_transcription: str | None
    audio_file_path: str | None
    version: int
    attachments: list[dict]
    # Legacy field
    content: str | None = None
    epm: str | None = None

    class Config:
        from_attributes = True


@router.get("/all")
async def get_all_protocols(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get all protocols for the current user with session and patient info"""
    from app.db.model.model import Patient, SessionPatient, SessionType
    from sqlalchemy.orm import joinedload

    protocols = db.query(SessionProtocol).options(
        joinedload(SessionProtocol.session).joinedload(SessionLog.session_type),
        joinedload(SessionProtocol.session).joinedload(SessionLog.patient_assignments).joinedload(SessionPatient.patient)
    ).join(SessionLog).filter(
        SessionLog.user_id == current_user.id
    ).order_by(SessionLog.date.desc()).all()

    result = []
    for protocol in protocols:
        session = protocol.session
        session_type = session.session_type

        # Get patient names
        patient_names = []
        for pa in session.patient_assignments:
            if pa.patient:
                patient_names.append(pa.patient.pseudonym or f"Patient {pa.patient.id}")

        result.append({
            "id": protocol.id,
            "session_id": protocol.session_id,
            "session_date": session.date.isoformat() if session.date else None,
            "session_type": session_type.name if session_type else None,
            "patient_names": patient_names,
            "protocol_title": protocol.protocol_title,
            "protocol_text": protocol.protocol_text,
            "version": protocol.version,
            "raptor_indexed": bool(protocol.raptor_indexed),
            "created_at": protocol.created_at.isoformat() if protocol.created_at else None,
            "updated_at": protocol.updated_at.isoformat() if protocol.updated_at else None,
            "epm": session.epm
        })

    return result


@router.get("/session/{session_id}")
async def get_protocol(
    session_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get protocol for session"""
    # Verify session belongs to user
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    protocol = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == session_id
    ).first()

    if not protocol:
        return None

    attachments = [
        {
            "id": a.id,
            "filename": a.filename,
            "file_size": a.file_size,
            "mime_type": a.mime_type,
            "created_at": a.created_at.isoformat(),
            "ai_description": a.ai_description,
        }
        for a in protocol.attachments
    ]

    return {
        "id": protocol.id,
        "session_id": protocol.session_id,
        "protocol_text": protocol.protocol_text,
        "protocol_title": protocol.protocol_title,
        "audio_transcription": protocol.audio_transcription,
        "audio_file_path": protocol.audio_file_path,
        "version": protocol.version,
        "attachments": attachments,
        "content": protocol.protocol_text,  # Legacy field
        "created_at": protocol.created_at.isoformat() if protocol.created_at else None,
        "updated_at": protocol.updated_at.isoformat() if protocol.updated_at else None,
        "epm": session.epm
    }


@router.post("/session/{session_id}")
async def create_or_update_protocol(
    session_id: int,
    protocol_data: ProtocolUpdate,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    skip_summary_rebuild: bool = False,
):
    """Create or update protocol.

    skip_summary_rebuild: set by bulk/folder import, which saves many protocols
    for the same patient back to back — queuing a rebuild after every single
    save would fire N redundant LLM rebuilds and pile up N background DB
    connections at once. The importer instead skips it here and triggers one
    rebuild after the whole batch via POST /patients/{id}/summary/rebuild.
    """
    # Verify session belongs to user
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    protocol = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == session_id
    ).first()

    update_data = protocol_data.dict(exclude_unset=True)
    # Handle legacy field mapping
    if "content" in update_data and "protocol_text" not in update_data:
        update_data["protocol_text"] = update_data.pop("content")

    if not protocol:
        protocol = SessionProtocol(
            session_id=session_id,
            user_id=current_user.id,
            protocol_text=update_data.get("protocol_text", ""),
            protocol_title=update_data.get("protocol_title"),
            audio_transcription=update_data.get("audio_transcription"),
            audio_file_path=update_data.get("audio_file_path")
        )
        db.add(protocol)
    else:
        if "protocol_text" in update_data:
            protocol.protocol_text = update_data["protocol_text"]
        if "protocol_title" in update_data:
            protocol.protocol_title = update_data["protocol_title"]
        if "audio_transcription" in update_data:
            protocol.audio_transcription = update_data["audio_transcription"]
        if "audio_file_path" in update_data:
            protocol.audio_file_path = update_data["audio_file_path"]
        protocol.version += 1

    db.commit()
    db.refresh(protocol)

    # Auto-index into RAPTOR in background so semantic search stays current.
    if protocol.protocol_text and protocol.protocol_text.strip():
        from app.api.protocol_raptor import _index_protocol_task
        background_tasks.add_task(_index_protocol_task, protocol.id)

        # A protocol with content means the session happened — mark it completed.
        # Sessions without a protocol keep their status and are confirmed manually
        # (past PLANNED sessions move to TO_BE_CONFIRMED elsewhere). A cancelled
        # session is left untouched.
        current_status = db.query(SessionStatus).filter(
            SessionStatus.id == session.session_status_id
        ).first()
        if not current_status or current_status.code not in ("COMPLETED", "CANCELLED"):
            completed_status = db.query(SessionStatus).filter(
                SessionStatus.code == "COMPLETED"
            ).first()
            if completed_status:
                session.session_status_id = completed_status.id
                db.commit()

    # Rebuild AI patient summary for every patient linked to this session.
    if not skip_summary_rebuild:
        from app.db.model.model import SessionPatient
        from app.services.patient_summary_service import rebuild_patient_summary
        patient_ids = [
            row[0] for row in db.query(SessionPatient.patient_id).filter(
                SessionPatient.session_id == session_id
            ).all()
        ]
        for pid in patient_ids:
            background_tasks.add_task(rebuild_patient_summary, pid)

    attachments = [
        {
            "id": a.id,
            "filename": a.filename,
            "file_size": a.file_size,
            "mime_type": a.mime_type,
            "ai_description": a.ai_description,
        }
        for a in protocol.attachments
    ]

    return {
        "id": protocol.id,
        "session_id": protocol.session_id,
        "protocol_text": protocol.protocol_text,
        "protocol_title": protocol.protocol_title,
        "audio_transcription": protocol.audio_transcription,
        "audio_file_path": protocol.audio_file_path,
        "version": protocol.version,
        "attachments": attachments,
        "content": protocol.protocol_text,  # Legacy field
        "created_at": protocol.created_at.isoformat() if protocol.created_at else None,
        "updated_at": protocol.updated_at.isoformat() if protocol.updated_at else None,
        "epm": session.epm
    }


@router.delete("/session/{session_id}")
async def delete_protocol(
    session_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete the protocol (and its attachments) for a session, leaving the session itself intact."""
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    protocol = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == session_id
    ).first()
    if not protocol:
        raise HTTPException(status_code=404, detail="Protocol not found")

    for attachment in protocol.attachments:
        if os.path.exists(attachment.file_path):
            os.remove(attachment.file_path)

    if protocol.raptor_indexed:
        from app.services.raptor_service import RAPTOR_PROTOCOLS_COLLECTION, delete_raptor_tree
        try:
            delete_raptor_tree(protocol.id, collection_name=RAPTOR_PROTOCOLS_COLLECTION)
        except Exception:
            pass  # best-effort — a missing/stale index entry shouldn't block deletion

    protocol_id = protocol.id
    db.delete(protocol)
    db.commit()

    # Rebuild AI patient summary for every patient linked to this session — the
    # deleted protocol's content must drop out of it.
    from app.db.model.model import SessionPatient
    from app.services.patient_summary_service import rebuild_patient_summary
    patient_ids = [
        row[0] for row in db.query(SessionPatient.patient_id).filter(
            SessionPatient.session_id == session_id
        ).all()
    ]
    for pid in patient_ids:
        background_tasks.add_task(rebuild_patient_summary, pid)

    return {"message": "Protocol deleted", "protocol_id": protocol_id}


class ProtocolReassign(BaseModel):
    target_session_id: int


@router.post("/session/{session_id}/reassign")
async def reassign_protocol(
    session_id: int,
    data: ProtocolReassign,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Move a protocol from one session to another (change its session attribution)."""
    from app.db.model.model import SessionPatient
    from app.services.patient_summary_service import rebuild_patient_summary

    target_session_id = data.target_session_id
    if target_session_id == session_id:
        raise HTTPException(status_code=400, detail="Protocol is already attributed to this session")

    # Both sessions must belong to the current user.
    source_session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()
    if not source_session:
        raise HTTPException(status_code=404, detail="Session not found")

    target_session = db.query(SessionLog).filter(
        SessionLog.id == target_session_id,
        SessionLog.user_id == current_user.id
    ).first()
    if not target_session:
        raise HTTPException(status_code=404, detail="Target session not found")

    protocol = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == session_id
    ).first()
    if not protocol:
        raise HTTPException(status_code=404, detail="Protocol not found")

    # The target session may not already carry a protocol (session_id is unique).
    existing = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == target_session_id
    ).first()
    if existing:
        raise HTTPException(status_code=409, detail="Target session already has a protocol")

    # Patients before/after the move — both need their AI summary rebuilt.
    old_patient_ids = [
        row[0] for row in db.query(SessionPatient.patient_id).filter(
            SessionPatient.session_id == session_id
        ).all()
    ]

    protocol.session_id = target_session_id
    db.commit()
    db.refresh(protocol)

    new_patient_ids = [
        row[0] for row in db.query(SessionPatient.patient_id).filter(
            SessionPatient.session_id == target_session_id
        ).all()
    ]

    # The RAPTOR index caches session date/type/patient in its metadata — re-index
    # so semantic search reflects the new attribution.
    if protocol.protocol_text and protocol.protocol_text.strip():
        from app.api.protocol_raptor import _index_protocol_task
        background_tasks.add_task(_index_protocol_task, protocol.id)

    for pid in set(old_patient_ids) | set(new_patient_ids):
        background_tasks.add_task(rebuild_patient_summary, pid)

    return {"message": "Protocol reassigned", "session_id": protocol.session_id}

@router.post("/session/{session_id}/attachments")
async def upload_attachment(
    session_id: int,
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Upload attachment to protocol"""
    # Verify session belongs to user
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    # Get or create protocol
    protocol = db.query(SessionProtocol).filter(
        SessionProtocol.session_id == session_id
    ).first()

    if not protocol:
        protocol = SessionProtocol(session_id=session_id, user_id=current_user.id, protocol_text="")
        db.add(protocol)
        db.flush()

    # Save file
    file_ext = os.path.splitext(file.filename)[1]
    unique_filename = f"{uuid.uuid4()}{file_ext}"
    file_path = os.path.join(UPLOAD_DIR, unique_filename)

    with open(file_path, "wb") as f:
        content = await file.read()
        f.write(content)

    # Create attachment record
    attachment = ProtocolAttachment(
        protocol_id=protocol.id,
        filename=file.filename,
        file_path=file_path,
        file_size=len(content),
        mime_type=file.content_type
    )
    db.add(attachment)
    db.commit()
    db.refresh(attachment)

    return {
        "id": attachment.id,
        "filename": attachment.filename,
        "file_size": attachment.file_size,
        "mime_type": attachment.mime_type
    }


@router.get("/attachments/{attachment_id}/download")
async def download_attachment(
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Download/preview a protocol attachment"""
    from fastapi.responses import FileResponse

    attachment = db.query(ProtocolAttachment).join(SessionProtocol).join(SessionLog).filter(
        ProtocolAttachment.id == attachment_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not attachment:
        raise HTTPException(status_code=404, detail="Attachment not found")
    if not os.path.exists(attachment.file_path):
        raise HTTPException(status_code=404, detail="File missing on disk")

    return FileResponse(
        attachment.file_path,
        filename=attachment.filename,
        media_type=attachment.mime_type or "application/octet-stream",
    )


@router.delete("/attachments/{attachment_id}")
async def delete_attachment(
    attachment_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete attachment"""
    attachment = db.query(ProtocolAttachment).join(SessionProtocol).join(SessionLog).filter(
        ProtocolAttachment.id == attachment_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not attachment:
        raise HTTPException(status_code=404, detail="Attachment not found")

    # Delete file
    if os.path.exists(attachment.file_path):
        os.remove(attachment.file_path)

    db.delete(attachment)
    db.commit()

    return {"message": "Attachment deleted"}


@router.post("/import/preview")
async def preview_word_import(
    http_request: Request,
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
):
    """Parse an uploaded Word (.docx) file into one or more protocols.

    Splits wherever a paragraph carries the 'Sitzung Nr.:' marker — on its own
    title line or inside a combined 'Patient*in: … Datum: … Sitzung Nr.: …' header
    row — lifts patient name / date / session number out of that header, drops the
    doc-title and name/date remnants, and returns each protocol as
    {title, body_html, session_no, epm_hint, patient_name, session_date,
    session_marker_raw, antrag_type_detected, phase_session_no, epm_computed}
    for the frontend to review and attribute to sessions. Nothing is persisted.

    Headers whose 'Sitzung Nr.:' carries an antrag-phase code instead of a
    plain cumulative number (e.g. "Sitzung Nr.: KZT 1; S4") are additionally
    run through the configured AI provider to derive a canonical EPM code
    (epm_computed); this step is best-effort and never blocks the import.
    """
    filename = (file.filename or "").lower()
    if not filename.endswith(".docx"):
        raise HTTPException(status_code=400, detail="Nur .docx-Dateien werden unterstützt.")

    content = await file.read()
    try:
        from app.services.docx_protocol_parser import parse_protocols
        protocols = parse_protocols(content)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Word-Datei konnte nicht gelesen werden: {e}")

    if not protocols:
        raise HTTPException(
            status_code=422,
            detail="Keine Protokolle gefunden. Erwartet werden Abschnitte mit einer 'Sitzung Nr.:'-Angabe (eigene Zeile oder Kopfzeile).",
        )

    try:
        from app.services.epm_attribution_service import attribute_protocols
        protocols = await attribute_protocols(protocols, http_request)
    except Exception as e:  # noqa: BLE001 - AI enrichment is best-effort, never blocks the upload
        print(f"EPM attribution failed, falling back to regex-only fields: {e}")

    return {"protocols": protocols, "count": len(protocols)}


@router.post("/import/preview-bulk")
async def preview_word_import_bulk(
    http_request: Request,
    files: list[UploadFile] = File(...),
    current_user: User = Depends(get_current_user),
):
    """Parse several uploaded Word (.docx) files (e.g. a patient folder) at once.

    Each file is parsed independently with the same logic as ``/import/preview``,
    including the same best-effort AI EPM attribution for antrag-phase headers.
    Non-.docx files are skipped and a single bad file never aborts the batch —
    instead it is returned with an ``error`` so the frontend can flag it. Returns
    ``{files: [{filename, protocols, count, error}], file_count, protocol_count}``.
    Nothing is persisted.
    """
    from app.services.docx_protocol_parser import parse_protocols
    from app.services.epm_attribution_service import attribute_protocols

    results: list[dict] = []
    total_protocols = 0
    for file in files:
        filename = file.filename or "unbenannt.docx"
        if not filename.lower().endswith(".docx"):
            # Silently skip non-Word files a folder upload may include.
            continue
        try:
            content = await file.read()
            protocols = parse_protocols(content)
        except Exception as e:  # noqa: BLE001 - report per-file, keep the batch alive
            results.append({"filename": filename, "protocols": [], "count": 0, "error": str(e)})
            continue
        if not protocols:
            results.append({
                "filename": filename,
                "protocols": [],
                "count": 0,
                "error": "Keine 'Sitzung Nr.:'-Angabe gefunden.",
            })
            continue
        try:
            protocols = await attribute_protocols(protocols, http_request)
        except Exception as e:  # noqa: BLE001 - AI enrichment is best-effort, never blocks this file
            print(f"EPM attribution failed for {filename}, falling back to regex-only fields: {e}")
        results.append({"filename": filename, "protocols": protocols, "count": len(protocols), "error": None})
        total_protocols += len(protocols)

    if not results:
        raise HTTPException(status_code=422, detail="Keine .docx-Dateien im ausgewählten Ordner gefunden.")

    return {"files": results, "file_count": len(results), "protocol_count": total_protocols}


@router.get("/patient/{patient_id}")
async def get_protocols_for_patient(
    patient_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get all protocols for sessions linked to a specific patient"""
    from app.db.model.model import SessionPatient, SessionType

    # Find all session IDs for this patient
    session_ids = db.query(SessionPatient.session_id).filter(
        SessionPatient.patient_id == patient_id
    ).all()
    session_ids = [sid[0] for sid in session_ids]

    if not session_ids:
        return []

    # Get all protocols for those sessions (only user's sessions)
    protocols = db.query(SessionProtocol).join(SessionLog).filter(
        SessionProtocol.session_id.in_(session_ids),
        SessionLog.user_id == current_user.id
    ).order_by(SessionLog.date.desc()).all()

    result = []
    for protocol in protocols:
        session = protocol.session
        session_type = db.query(SessionType).filter(
            SessionType.id == session.session_type_id
        ).first()

        result.append({
            "id": protocol.id,
            "session_id": protocol.session_id,
            "session_date": session.date.isoformat() if session.date else None,
            "session_type": session_type.name if session_type else None,
            "protocol_title": protocol.protocol_title,
            "protocol_text": protocol.protocol_text,
            "version": protocol.version,
            "created_at": protocol.created_at.isoformat() if protocol.created_at else None,
            "updated_at": protocol.updated_at.isoformat() if protocol.updated_at else None,
            "epm": session.epm, # Add EPM
        })

    return result
