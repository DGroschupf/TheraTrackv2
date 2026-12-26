"""Clinical reports (Berichte) that are distinct from Anträge.

An Antrag requests session hours; a Bericht is a written report:
  GUTACHTER_UEBUNG — practice Gutachten, sent to a linked supervisor
  ABSCHLUSS        — written when a therapy is finished
  FALL             — covers one patient's whole therapy
  GROSSER_FALL     — covers several patients (up to 6), detailed

The ``/reminders`` endpoint computes which documents are due per patient,
using thresholds configurable in the education settings.
"""
import json
import re

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.api.patients import _batch_granted_hours
from app.db.model.model import (
    EducationSettings,
    Patient,
    PatientAntrag,
    PatientBericht,
    SessionLog,
    SessionPatient,
    SessionStatus,
    SessionType,
    User,
)

router = APIRouter()

# Report types offered in the UI. needs_supervisor → show a supervisor picker;
# multi_patient → show a multi-select of finished patients (Großer Fallbericht).
BERICHT_TYPES = [
    {"code": "GUTACHTER_UEBUNG", "label": "Gutachterübungsbericht",
     "description": "Übungsbericht im Gutachterstil, geht an die Supervisor:in.",
     "needs_supervisor": True, "multi_patient": False},
    {"code": "ABSCHLUSS", "label": "Abschlussbericht",
     "description": "Bericht zum Abschluss der Therapie.",
     "needs_supervisor": False, "multi_patient": False},
    {"code": "FALL", "label": "Fallbericht",
     "description": "Bericht über den gesamten Therapieverlauf eines Patienten.",
     "needs_supervisor": False, "multi_patient": False},
    {"code": "GROSSER_FALL", "label": "Großer Fallbericht",
     "description": "Ausführlicher Bericht über die gesamte Therapie mehrerer Patient:innen (bis zu 6).",
     "needs_supervisor": False, "multi_patient": True},
]

_ACTIVE_ANTRAG_STATES = ("DRAFT", "SUBMITTED", "GRANTED")


class BerichtCreate(BaseModel):
    patient_id: int | None = None
    bericht_type: str
    title: str | None = None
    status: str | None = "DRAFT"
    supervisor_id: int | None = None
    source_antrag_id: int | None = None
    patient_ids: list[int] | None = None  # for GROSSER_FALL


class BerichtUpdate(BaseModel):
    bericht_type: str | None = None
    title: str | None = None
    bericht_text: str | None = None
    status: str | None = None
    supervisor_id: int | None = None
    source_antrag_id: int | None = None
    patient_ids: list[int] | None = None


class BerichtResponse(BaseModel):
    id: int
    patient_id: int | None
    bericht_type: str
    title: str | None
    bericht_text: str | None
    status: str
    supervisor_id: int | None
    source_antrag_id: int | None
    patient_ids: list[int] | None

    class Config:
        from_attributes = True


def _to_response(b: PatientBericht) -> dict:
    ids = None
    if b.patient_ids_json:
        try:
            ids = json.loads(b.patient_ids_json)
        except (ValueError, TypeError):
            ids = None
    return {
        "id": b.id,
        "patient_id": b.patient_id,
        "bericht_type": b.bericht_type,
        "title": b.title,
        "bericht_text": b.bericht_text,
        "status": b.status,
        "supervisor_id": b.supervisor_id,
        "source_antrag_id": b.source_antrag_id,
        "patient_ids": ids,
    }


@router.get("/types")
async def get_bericht_types(current_user: User = Depends(get_current_user)):
    """Available Bericht types with UI hints."""
    return BERICHT_TYPES


@router.get("/", response_model=list[BerichtResponse])
async def get_berichte(
    patient_id: int | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """List reports, optionally filtered by patient."""
    query = db.query(PatientBericht).filter(PatientBericht.user_id == current_user.id)
    if patient_id:
        query = query.filter(PatientBericht.patient_id == patient_id)
    berichte = query.order_by(PatientBericht.created_at.desc()).all()
    return [_to_response(b) for b in berichte]


@router.get("/{bericht_id}", response_model=BerichtResponse)
async def get_bericht(
    bericht_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bericht = db.query(PatientBericht).filter(
        PatientBericht.id == bericht_id,
        PatientBericht.user_id == current_user.id,
    ).first()
    if not bericht:
        raise HTTPException(status_code=404, detail="Bericht not found")
    return _to_response(bericht)


@router.post("/", response_model=BerichtResponse)
async def create_bericht(
    data: BerichtCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if data.patient_id is not None:
        patient = db.query(Patient).filter(
            Patient.id == data.patient_id, Patient.user_id == current_user.id
        ).first()
        if not patient:
            raise HTTPException(status_code=404, detail="Patient not found")

    bericht = PatientBericht(
        user_id=current_user.id,
        patient_id=data.patient_id,
        bericht_type=data.bericht_type,
        title=data.title,
        status=data.status or "DRAFT",
        supervisor_id=data.supervisor_id,
        source_antrag_id=data.source_antrag_id,
        patient_ids_json=json.dumps(data.patient_ids) if data.patient_ids else None,
    )
    db.add(bericht)
    db.commit()
    db.refresh(bericht)
    return _to_response(bericht)


@router.put("/{bericht_id}", response_model=BerichtResponse)
async def update_bericht(
    bericht_id: int,
    data: BerichtUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bericht = db.query(PatientBericht).filter(
        PatientBericht.id == bericht_id,
        PatientBericht.user_id == current_user.id,
    ).first()
    if not bericht:
        raise HTTPException(status_code=404, detail="Bericht not found")

    update_data = data.dict(exclude_unset=True)
    if "patient_ids" in update_data:
        ids = update_data.pop("patient_ids")
        bericht.patient_ids_json = json.dumps(ids) if ids else None
    for key, value in update_data.items():
        setattr(bericht, key, value)

    db.commit()
    db.refresh(bericht)
    return _to_response(bericht)


@router.delete("/{bericht_id}")
async def delete_bericht(
    bericht_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    bericht = db.query(PatientBericht).filter(
        PatientBericht.id == bericht_id,
        PatientBericht.user_id == current_user.id,
    ).first()
    if not bericht:
        raise HTTPException(status_code=404, detail="Bericht not found")
    db.delete(bericht)
    db.commit()
    return {"message": "Bericht deleted"}


# --------------------------------------------------------------------------
# Reminders
# --------------------------------------------------------------------------

def _batch_completed_therapy_hours(db: Session, user_id: int, patient_ids: list[int]) -> dict[int, float]:
    """Sum of duration_hours over COMPLETED Einzel-/Gruppen-Therapie sessions, per
    patient — one query for all patients instead of one per patient."""
    if not patient_ids:
        return {}
    therapy_type_ids = [
        row[0] for row in db.query(SessionType.id).filter(
            SessionType.code.in_(["EINZEL_THERAPIE", "GRUPPEN_THERAPIE"])
        ).all()
    ]
    completed = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    if not therapy_type_ids or not completed:
        return {}
    rows = db.query(SessionPatient.patient_id, SessionLog.duration_hours).join(
        SessionLog, SessionLog.id == SessionPatient.session_id
    ).filter(
        SessionPatient.patient_id.in_(patient_ids),
        SessionLog.user_id == user_id,
        SessionLog.session_type_id.in_(therapy_type_ids),
        SessionLog.session_status_id == completed.id,
    ).all()
    hours: dict[int, float] = {}
    for pid, duration in rows:
        hours[pid] = hours.get(pid, 0.0) + (duration or 0)
    return hours


def _batch_completed_probatorik_counts(db: Session, user_id: int, patient_ids: list[int]) -> dict[int, int]:
    """Distinct completed P1..P6 EPM sessions per patient — batched version of the
    per-patient probatorik lookup."""
    if not patient_ids:
        return {}
    completed = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    q = db.query(SessionPatient.patient_id, SessionLog.epm).join(
        SessionLog, SessionLog.id == SessionPatient.session_id
    ).filter(
        SessionPatient.patient_id.in_(patient_ids),
        SessionLog.user_id == user_id,
        SessionLog.epm.isnot(None),
    )
    if completed:
        q = q.filter(SessionLog.session_status_id == completed.id)
    codes_by_patient: dict[int, set[str]] = {}
    for pid, epm in q.all():
        if epm and re.match(r"^P[1-6]$", epm.strip().upper()):
            codes_by_patient.setdefault(pid, set()).add(epm.strip().upper())
    return {pid: min(len(codes), 6) for pid, codes in codes_by_patient.items()}


@router.get("/reminders/all")
async def get_reminders(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Compute which reports/Anträge are due per patient.

    kind ∈ {UEBUNGSBERICHT, UMWANDLUNG, FOLGE, ABSCHLUSS, FALLBERICHT}.
    Thresholds come from the user's education settings (with sane defaults).
    """
    settings = db.query(EducationSettings).filter(
        EducationSettings.user_id == current_user.id
    ).first()
    umwandlung_thr = getattr(settings, "antrag_umwandlung_threshold_hours", None) or 3
    folge_thr = getattr(settings, "antrag_folge_threshold_hours", None) or 5
    kzt_total = getattr(settings, "kzt_total_hours", None) or 24
    remind_uebung = getattr(settings, "remind_uebungsbericht", True) if settings else True

    patients = db.query(Patient).filter(Patient.user_id == current_user.id).all()
    patient_ids = [p.id for p in patients]
    berichte = db.query(PatientBericht).filter(PatientBericht.user_id == current_user.id).all()
    antraege = db.query(PatientAntrag).filter(PatientAntrag.user_id == current_user.id).all()

    bericht_types_by_patient: dict[int, set[str]] = {}
    for b in berichte:
        if b.patient_id is not None:
            bericht_types_by_patient.setdefault(b.patient_id, set()).add(b.bericht_type)

    antraege_by_patient: dict[int, list[PatientAntrag]] = {}
    for a in antraege:
        antraege_by_patient.setdefault(a.patient_id, []).append(a)

    # Batched once for every patient — avoids the N+1 query storm this endpoint
    # used to do per patient (session-type/status lookups, therapy-hours sums,
    # probatorik counts, granted-hours totals) on every dashboard load.
    completed_therapy_by_patient = _batch_completed_therapy_hours(db, current_user.id, patient_ids)
    probatorik_counts_by_patient = _batch_completed_probatorik_counts(db, current_user.id, patient_ids)
    granted_by_patient = _batch_granted_hours(db, current_user.id, patient_ids)

    reminders = []
    for p in patients:
        p_berichte = bericht_types_by_patient.get(p.id, set())
        p_antraege = antraege_by_patient.get(p.id, [])
        completed_therapy = completed_therapy_by_patient.get(p.id, 0.0)
        finished = (p.therapy_status or "ACTIVE") == "FINISHED"

        has_type = lambda t: any(a.antrag_type == t for a in p_antraege)  # noqa: E731
        has_granted = lambda t: any(  # noqa: E731
            a.antrag_type == t and a.status == "GRANTED" and a.is_active for a in p_antraege
        )
        has_active = lambda t: any(  # noqa: E731
            a.antrag_type == t and a.status in _ACTIVE_ANTRAG_STATES for a in p_antraege
        )

        # 1) Gutachterübungsbericht — after Probatorik, before the Gutachten is due.
        if remind_uebung and "GUTACHTER_UEBUNG" not in p_berichte:
            prob_count = probatorik_counts_by_patient.get(p.id, 0)
            has_therapy_antrag = any(
                has_type(t) for t in ("KZT1", "KZT2", "LZT", "UMWANDLUNG")
            )
            if prob_count >= 1 and (has_therapy_antrag or prob_count >= 4):
                reminders.append({
                    "kind": "UEBUNGSBERICHT", "patient_id": p.id, "pseudonym": p.pseudonym,
                    "reason": "Probatorik abgeschlossen",
                    "detail": "Gutachterübungsbericht für die Supervision schreiben.",
                })

        # 2) Umwandlungsantrag — KZT2 running out, convert to LZT.
        if has_granted("KZT2") and not has_active("LZT") and not has_active("UMWANDLUNG"):
            kzt_remaining = kzt_total - completed_therapy
            if kzt_remaining <= umwandlung_thr:
                reminders.append({
                    "kind": "UMWANDLUNG", "patient_id": p.id, "pseudonym": p.pseudonym,
                    "reason": f"KZT-Kontingent fast erschöpft ({max(kzt_remaining, 0):.0f}h übrig)",
                    "detail": "Umwandlungsantrag (KZT→LZT) stellen.",
                })

        # 3) Folgeantrag — LZT running out, request more hours.
        if (has_granted("LZT") or has_granted("UMWANDLUNG")) and not has_active("FOLGE"):
            total_granted = granted_by_patient.get(p.id, 0)
            lzt_remaining = total_granted - completed_therapy
            if lzt_remaining <= folge_thr:
                reminders.append({
                    "kind": "FOLGE", "patient_id": p.id, "pseudonym": p.pseudonym,
                    "reason": f"LZT-Kontingent fast erschöpft ({max(lzt_remaining, 0):.0f}h übrig)",
                    "detail": "Folgeantrag (LZT) stellen.",
                })

        # 4) Abschlussbericht — therapy finished.
        if finished and "ABSCHLUSS" not in p_berichte:
            reminders.append({
                "kind": "ABSCHLUSS", "patient_id": p.id, "pseudonym": p.pseudonym,
                "reason": "Therapie abgeschlossen",
                "detail": "Abschlussbericht schreiben.",
            })

        # 5) Fallbericht — therapy finished.
        if finished and "FALL" not in p_berichte:
            reminders.append({
                "kind": "FALLBERICHT", "patient_id": p.id, "pseudonym": p.pseudonym,
                "reason": "Therapie abgeschlossen",
                "detail": "Fallbericht über den gesamten Verlauf schreiben.",
            })

    return {"reminders": reminders}
