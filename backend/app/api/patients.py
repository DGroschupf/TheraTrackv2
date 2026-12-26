import re
import secrets

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import (
    Patient,
    PatientAntrag,
    PseudonymMapping,
    SessionLog,
    SessionPatient,
    SessionSeries,
    SessionStatus,
    User,
)
from app.utils.auth import verify_password
from app.utils.encryption import (
    NameDecryptionError,
    decrypt_name,
    encrypt_name,
    is_v2,
    looks_like_legacy_token,
)

router = APIRouter()


class PatientCreate(BaseModel):
    pseudonym: str
    # Real name in plaintext over the (local/TLS) API; the server encrypts it
    # at rest with the vault master key before it touches the DB. The field
    # name is kept for client compatibility.
    encrypted_name: str
    therapy_hours_planned: float | None = 0
    comments: str | None = None


class PatientUpdate(BaseModel):
    pseudonym: str | None = None
    encrypted_name: str | None = None
    therapy_hours_planned: float | None = None
    comments: str | None = None


class PatientResponse(BaseModel):
    id: int
    pseudonym: str
    therapy_hours_planned: float
    comments: str | None
    session_count: int
    completed_sessions: int
    total_granted_sessions: int

    class Config:
        from_attributes = True


class PatientDecryptRequest(BaseModel):
    # The user's login password (re-authentication before revealing PHI). For
    # names written by an old version under a separate master password, that
    # password is accepted here instead.
    master_password: str


def _total_granted_hours(db: Session, user_id: int, patient_id: int) -> int:
    """Granted therapy hours for the progress bar.

    Granted Anträge (KZT1, KZT2, LZT, …) add their session_count — multiple
    granted Anträge stack (KZT1 12h + KZT2 12h = 24h). Probatorik is NOT taken
    from an Antrag: it is counted from the actual P-sessions held (distinct
    P1–P6 EPM codes, max 6 — typically 5 when therapy starts after P5).
    """
    import re

    granted = db.query(PatientAntrag).filter(
        PatientAntrag.patient_id == patient_id,
        PatientAntrag.status == "GRANTED",
        PatientAntrag.is_active == True,  # noqa: E712
        PatientAntrag.antrag_type.notin_(["PROBATORIK", "SPRECHSTUNDE"]),
    ).all()
    antrag_hours = sum(a.session_count for a in granted)

    epm_rows = db.query(SessionLog.epm).join(SessionPatient).filter(
        SessionPatient.patient_id == patient_id,
        SessionLog.user_id == user_id,
        SessionLog.epm.isnot(None),
    ).all()
    p_codes = {
        row[0].strip().upper()
        for row in epm_rows
        if row[0] and re.match(r"^P[1-6]$", row[0].strip().upper())
    }
    probatorik_hours = min(len(p_codes), 6)

    return antrag_hours + probatorik_hours


def _batch_granted_hours(db: Session, user_id: int, patient_ids: list[int]) -> dict[int, int]:
    """Same result as `_total_granted_hours` for every id in `patient_ids`, but
    2 queries total instead of 2 per patient — used wherever many patients are
    listed at once (patient list, dashboard reminders)."""
    if not patient_ids:
        return {}

    antrag_hours: dict[int, int] = {}
    granted = db.query(PatientAntrag).filter(
        PatientAntrag.patient_id.in_(patient_ids),
        PatientAntrag.status == "GRANTED",
        PatientAntrag.is_active == True,  # noqa: E712
        PatientAntrag.antrag_type.notin_(["PROBATORIK", "SPRECHSTUNDE"]),
    ).all()
    for a in granted:
        antrag_hours[a.patient_id] = antrag_hours.get(a.patient_id, 0) + a.session_count

    epm_rows = db.query(SessionPatient.patient_id, SessionLog.epm).join(
        SessionLog, SessionLog.id == SessionPatient.session_id
    ).filter(
        SessionPatient.patient_id.in_(patient_ids),
        SessionLog.user_id == user_id,
        SessionLog.epm.isnot(None),
    ).all()
    p_codes_by_patient: dict[int, set[str]] = {}
    for pid, epm in epm_rows:
        if epm and re.match(r"^P[1-6]$", epm.strip().upper()):
            p_codes_by_patient.setdefault(pid, set()).add(epm.strip().upper())

    return {
        pid: antrag_hours.get(pid, 0) + min(len(p_codes_by_patient.get(pid, set())), 6)
        for pid in patient_ids
    }


@router.get("/")
async def get_patients(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get all patients (pseudonyms only)"""
    patients = db.query(Patient).filter(
        Patient.user_id == current_user.id
    ).all()
    patient_ids = [p.id for p in patients]

    completed_status = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()

    session_counts: dict[int, int] = {}
    completed_counts: dict[int, int] = {}
    if patient_ids:
        session_counts = dict(
            db.query(SessionPatient.patient_id, func.count(SessionLog.id))
            .join(SessionLog, SessionLog.id == SessionPatient.session_id)
            .filter(
                SessionPatient.patient_id.in_(patient_ids),
                SessionLog.user_id == current_user.id,
            )
            .group_by(SessionPatient.patient_id)
            .all()
        )
        if completed_status:
            completed_counts = dict(
                db.query(SessionPatient.patient_id, func.count(SessionLog.id))
                .join(SessionLog, SessionLog.id == SessionPatient.session_id)
                .filter(
                    SessionPatient.patient_id.in_(patient_ids),
                    SessionLog.user_id == current_user.id,
                    SessionLog.session_status_id == completed_status.id,
                )
                .group_by(SessionPatient.patient_id)
                .all()
            )

    granted_by_patient = _batch_granted_hours(db, current_user.id, patient_ids)

    result = []
    for patient in patients:
        result.append({
            "id": patient.id,
            "pseudonym": patient.pseudonym,
            "therapy_hours_planned": patient.therapy_hours_planned,
            "comments": patient.comments,
            "session_count": session_counts.get(patient.id, 0),
            "completed_sessions": completed_counts.get(patient.id, 0),
            "total_granted_sessions": granted_by_patient.get(patient.id, 0),
            "therapy_status": patient.therapy_status or "ACTIVE",
            "therapy_finished_date": str(patient.therapy_finished_date) if patient.therapy_finished_date else None,
        })

    return result


@router.get("/{patient_id}")
async def get_patient(
    patient_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get patient by ID"""
    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    session_count = db.query(SessionLog).join(SessionPatient).filter(
        SessionPatient.patient_id == patient.id,
        SessionLog.user_id == current_user.id
    ).count()

    completed_status = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    completed_sessions = 0
    if completed_status:
        completed_sessions = db.query(SessionLog).join(SessionPatient).filter(
            SessionPatient.patient_id == patient.id,
            SessionLog.user_id == current_user.id,
            SessionLog.session_status_id == completed_status.id
        ).count()

    total_granted_sessions = _total_granted_hours(db, current_user.id, patient.id)

    return {
        "id": patient.id,
        "pseudonym": patient.pseudonym,
        "therapy_hours_planned": patient.therapy_hours_planned,
        "comments": patient.comments,
        "session_count": session_count,
        "completed_sessions": completed_sessions,
        "total_granted_sessions": total_granted_sessions,
        "therapy_status": patient.therapy_status or "ACTIVE",
        "therapy_finished_date": str(patient.therapy_finished_date) if patient.therapy_finished_date else None,
    }


class TherapyStatusUpdate(BaseModel):
    status: str  # ACTIVE | FINISHED
    finished_date: str | None = None


@router.put("/{patient_id}/therapy-status")
async def set_therapy_status(
    patient_id: int,
    payload: TherapyStatusUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Mark a therapy active or finished. Finishing unlocks the Abschluss-/Fallbericht reminders."""
    from datetime import date as _date
    from datetime import datetime as _dt

    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()
    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    status = (payload.status or "").upper()
    if status not in ("ACTIVE", "FINISHED"):
        raise HTTPException(status_code=400, detail="status must be ACTIVE or FINISHED")

    patient.therapy_status = status
    if status == "FINISHED":
        if payload.finished_date:
            patient.therapy_finished_date = _dt.fromisoformat(payload.finished_date).date()
        elif not patient.therapy_finished_date:
            patient.therapy_finished_date = _date.today()
    else:
        patient.therapy_finished_date = None

    db.commit()
    db.refresh(patient)
    return {
        "id": patient.id,
        "therapy_status": patient.therapy_status,
        "therapy_finished_date": str(patient.therapy_finished_date) if patient.therapy_finished_date else None,
    }


@router.post("/")
async def create_patient(
    patient_data: PatientCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create new patient"""
    patient_dict = patient_data.dict(exclude_unset=True)
    encrypted_name = patient_dict.pop("encrypted_name", None)

    # Create patient
    patient = Patient(
        user_id=current_user.id,
        **patient_dict
    )
    db.add(patient)
    db.flush()  # Flush to get patient.id

    # Create PseudonymMapping if a real name is provided
    if encrypted_name:
        # Generate a nonce (Fernet handles this internally, but we store it for reference)
        nonce = secrets.token_hex(16)
        pseudonym_mapping = PseudonymMapping(
            patient_name_encrypted=encrypt_name(encrypted_name),
            nonce=nonce
        )
        db.add(pseudonym_mapping)
        db.flush()  # Flush to get pseudonym_mapping.id
        patient.pseudonym_mapping_id = pseudonym_mapping.id

    db.commit()
    db.refresh(patient)

    return {
        "id": patient.id,
        "pseudonym": patient.pseudonym,
        "therapy_hours_planned": patient.therapy_hours_planned,
        "comments": patient.comments,
        "session_count": 0
    }


@router.put("/{patient_id}")
async def update_patient(
    patient_id: int,
    patient_data: PatientUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update patient"""
    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    update_data = patient_data.dict(exclude_unset=True)
    encrypted_name = update_data.pop("encrypted_name", None)

    # Update patient fields
    for key, value in update_data.items():
        setattr(patient, key, value)

    # Handle real-name update. The edit form cannot show the current (encrypted)
    # name, so it submits an empty string when the user leaves it untouched —
    # treat that as "unchanged" rather than wiping the mapping.
    if encrypted_name:
        if patient.pseudonym_mapping:
            # Update existing mapping
            patient.pseudonym_mapping.patient_name_encrypted = encrypt_name(encrypted_name)
            patient.pseudonym_mapping.nonce = secrets.token_hex(16)
        else:
            # Create new mapping
            nonce = secrets.token_hex(16)
            pseudonym_mapping = PseudonymMapping(
                patient_name_encrypted=encrypt_name(encrypted_name),
                nonce=nonce
            )
            db.add(pseudonym_mapping)
            db.flush()
            patient.pseudonym_mapping_id = pseudonym_mapping.id

    db.commit()
    db.refresh(patient)

    session_count = db.query(SessionLog).join(SessionPatient).filter(
        SessionPatient.patient_id == patient.id,
        SessionLog.user_id == current_user.id
    ).count()

    return {
        "id": patient.id,
        "pseudonym": patient.pseudonym,
        "therapy_hours_planned": patient.therapy_hours_planned,
        "comments": patient.comments,
        "session_count": session_count
    }


@router.delete("/delete-all")
async def delete_all_patients(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete all patients and sessions for the current user, including all
    dependent rows. Bulk .delete() bypasses ORM cascade, so every table that
    references a session or patient must be cleared explicitly to avoid
    orphaned protocols, attachments, diagnoses, summaries, etc."""
    from app.db.model.model import (
        Diagnose,
        PatientSummary,
        PlannedSession,
        ProtocolAttachment,
        SessionProtocol,
        SessionRecording,
    )

    patient_ids = [r[0] for r in db.query(Patient.id).filter(Patient.user_id == current_user.id).all()]
    session_ids = [r[0] for r in db.query(SessionLog.id).filter(SessionLog.user_id == current_user.id).all()]
    protocol_ids = [r[0] for r in db.query(SessionProtocol.id).filter(SessionProtocol.user_id == current_user.id).all()]

    # Session-dependent rows
    if protocol_ids:
        db.query(ProtocolAttachment).filter(ProtocolAttachment.protocol_id.in_(protocol_ids)).delete(synchronize_session=False)
    db.query(SessionProtocol).filter(SessionProtocol.user_id == current_user.id).delete(synchronize_session=False)
    if session_ids:
        db.query(SessionPatient).filter(SessionPatient.session_id.in_(session_ids)).delete(synchronize_session=False)
    db.query(SessionRecording).filter(SessionRecording.user_id == current_user.id).delete(synchronize_session=False)
    db.query(SessionLog).filter(SessionLog.user_id == current_user.id).delete(synchronize_session=False)
    db.query(SessionSeries).filter(SessionSeries.user_id == current_user.id).delete(synchronize_session=False)

    # Patient-dependent rows
    if patient_ids:
        db.query(PatientAntrag).filter(PatientAntrag.patient_id.in_(patient_ids)).delete(synchronize_session=False)
        db.query(PatientSummary).filter(PatientSummary.patient_id.in_(patient_ids)).delete(synchronize_session=False)
    db.query(PlannedSession).filter(PlannedSession.user_id == current_user.id).delete(synchronize_session=False)
    db.query(Diagnose).filter(Diagnose.user_id == current_user.id).delete(synchronize_session=False)

    # Delete patients
    db.query(Patient).filter(Patient.user_id == current_user.id).delete(synchronize_session=False)

    db.commit()

    from app.utils.cache_utils import invalidate_progress_caches
    invalidate_progress_caches(current_user.id)

    return {"message": "All patients and sessions deleted"}


@router.delete("/{patient_id}")
async def delete_patient(
    patient_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete patient"""
    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    db.delete(patient)
    db.commit()

    return {"message": "Patient deleted"}


@router.post("/{patient_id}/decrypt")
async def decrypt_patient_name(
    patient_id: int,
    request: PatientDecryptRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Reveal a patient's real name.

    Re-authenticates with the user's login password (the same password that
    unlocked the vault key the name is encrypted with), then decrypts. Values
    still stored in a legacy format are migrated to the current one on the way
    out so later reads no longer depend on the old key/plaintext."""
    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    mapping = patient.pseudonym_mapping
    if not mapping or not mapping.patient_name_encrypted:
        raise HTTPException(status_code=404, detail="Encrypted name not found for this patient")

    stored = mapping.patient_name_encrypted
    password_ok = verify_password(request.master_password, current_user.hashed_password)

    if is_v2(stored):
        if not password_ok:
            raise HTTPException(status_code=400, detail="Falsches Passwort")
        try:
            name = decrypt_name(stored)
        except NameDecryptionError:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Entschlüsselung nicht möglich: Der Name wurde mit einem anderen "
                    "Schlüssel verschlüsselt. Beim Übertragen auf ein anderes Gerät muss "
                    "das verschlüsselte Backup (Datenbank + vault.json) gemeinsam "
                    "wiederhergestellt werden."
                ),
            )
        return {"decrypted_name": name}

    # Legacy formats: an old password-derived token (needs that master password)
    # or plaintext written by an old client (needs only re-authentication).
    if looks_like_legacy_token(stored):
        try:
            name = decrypt_name(stored, legacy_password=request.master_password)
        except NameDecryptionError:
            raise HTTPException(
                status_code=400,
                detail="Entschlüsselung fehlgeschlagen: Falsches (Legacy-)Master-Passwort",
            )
    else:
        if not password_ok:
            raise HTTPException(status_code=400, detail="Falsches Passwort")
        name = stored

    # Migrate to the current vault-keyed format.
    mapping.patient_name_encrypted = encrypt_name(name)
    mapping.nonce = secrets.token_hex(16)
    db.commit()
    return {"decrypted_name": name}


@router.get("/{patient_id}/sessions")
async def get_patient_sessions(
    patient_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get all sessions for a patient"""
    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    sessions = db.query(SessionLog).join(SessionPatient).filter(
        SessionPatient.patient_id == patient_id,
        SessionLog.user_id == current_user.id
    ).order_by(SessionLog.date.desc()).all()

    return [{
        "id": s.id,
        "date": s.date,
        "duration_hours": s.duration_hours,
        "session_type_id": s.session_type_id,
        "session_status_id": s.session_status_id,
        "notes": s.notes,
        "has_protocol": s.protocol is not None
    } for s in sessions]


@router.get("/{patient_id}/summary")
async def get_patient_summary(
    patient_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """AI-maintained clinical summary (rebuilt after every protocol/diagnosis change)."""
    import json as _json

    from app.db.model.model import PatientSummary

    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()
    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    summary = db.query(PatientSummary).filter(
        PatientSummary.patient_id == patient_id
    ).first()
    if not summary:
        return {
            "patient_id": patient_id, "status": "none",
            "summary_text": None, "recent_text": None, "source_refs": [],
        }

    return {
        "patient_id": patient_id,
        "status": summary.status,
        "summary_text": summary.summary_text,
        "recent_text": summary.recent_text,
        "source_refs": _json.loads(summary.source_refs_json or "[]"),
        "updated_at": summary.updated_at.isoformat() if summary.updated_at else None,
    }


@router.post("/{patient_id}/summary/rebuild")
async def rebuild_summary_endpoint(
    patient_id: int,
    background_tasks: BackgroundTasks,
    scratch: bool = False,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Manually trigger a summary rebuild (background).

    Manual means a full refold of the baseline, not just the "what's new" layer —
    this is the button the therapist presses when the summary looks wrong.
    `scratch=True` additionally drops the diff layer so nothing is carried over
    from the previous summary text.
    """
    from app.services.patient_summary_service import rebuild_patient_summary

    patient = db.query(Patient).filter(
        Patient.id == patient_id,
        Patient.user_id == current_user.id
    ).first()
    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    background_tasks.add_task(rebuild_patient_summary, patient_id, True, scratch)
    return {"patient_id": patient_id, "status": "updating"}

@router.get("/reminders/limits")
async def get_patient_reminders(
    threshold: int = 3,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get patients that are near their granted session limit"""
    patients = db.query(Patient).filter(Patient.user_id == current_user.id).all()
    completed_status = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()

    reminders = []

    if not completed_status:
        return reminders

    for patient in patients:
        # Get completed sessions
        completed_sessions = db.query(SessionLog).join(SessionPatient).filter(
            SessionPatient.patient_id == patient.id,
            SessionLog.user_id == current_user.id,
            SessionLog.session_status_id == completed_status.id
        ).count()

        # Determine total allowed sessions (prefer manual override if > 0, else sum of granted antraege)
        total_allowed = 0
        if patient.therapy_hours_planned and patient.therapy_hours_planned > 0:
            total_allowed = int(patient.therapy_hours_planned)
        else:
            granted_antraege = db.query(PatientAntrag).filter(
                PatientAntrag.patient_id == patient.id,
                PatientAntrag.status == "GRANTED",
                PatientAntrag.is_active == True
            ).all()
            total_allowed = sum(a.session_count for a in granted_antraege)

        if total_allowed > 0:
            remaining = total_allowed - completed_sessions
            if remaining <= threshold and remaining >= 0:
                reminders.append({
                    "patient_id": patient.id,
                    "pseudonym": patient.pseudonym,
                    "completed_sessions": completed_sessions,
                    "total_allowed": total_allowed,
                    "remaining_sessions": remaining,
                    "threshold": threshold
                })

    return reminders
