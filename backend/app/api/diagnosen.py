from datetime import date as DateObj

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import Diagnose, Patient, User
from app.services.patient_summary_service import rebuild_patient_summary

router = APIRouter()


class DiagnoseCreate(BaseModel):
    patient_id: int
    icd10_code: str | None = None
    title: str
    description: str | None = None
    severity: str | None = None
    date_diagnosed: DateObj | None = None
    is_active: bool = True


class DiagnoseUpdate(BaseModel):
    icd10_code: str | None = None
    title: str | None = None
    description: str | None = None
    severity: str | None = None
    date_diagnosed: DateObj | None = None
    is_active: bool | None = None


class DiagnoseResponse(BaseModel):
    id: int
    patient_id: int
    icd10_code: str | None
    title: str
    description: str | None
    severity: str | None
    date_diagnosed: DateObj | None
    is_active: bool

    class Config:
        from_attributes = True


@router.get("/", response_model=list[DiagnoseResponse])
def list_diagnosen(
    patient_id: int | None = None,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """List all diagnoses for the current user, optionally filtered by patient."""
    query = db.query(Diagnose).filter(Diagnose.user_id == user.id)
    if patient_id:
        query = query.filter(Diagnose.patient_id == patient_id)
    return query.order_by(Diagnose.date_diagnosed.desc().nullslast(), Diagnose.created_at.desc()).all()


@router.get("/{diagnose_id}", response_model=DiagnoseResponse)
def get_diagnose(
    diagnose_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    diagnose = db.query(Diagnose).filter(
        Diagnose.id == diagnose_id,
        Diagnose.user_id == user.id,
    ).first()
    if not diagnose:
        raise HTTPException(status_code=404, detail="Diagnose nicht gefunden")
    return diagnose


@router.post("/", response_model=DiagnoseResponse)
def create_diagnose(
    body: DiagnoseCreate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    patient = db.query(Patient).filter(
        Patient.id == body.patient_id,
        Patient.user_id == user.id,
    ).first()
    if not patient:
        raise HTTPException(status_code=404, detail="Patient nicht gefunden")

    diagnose = Diagnose(
        user_id=user.id,
        **body.model_dump(),
    )
    db.add(diagnose)
    db.commit()
    db.refresh(diagnose)
    background_tasks.add_task(rebuild_patient_summary, diagnose.patient_id)
    return diagnose


@router.put("/{diagnose_id}", response_model=DiagnoseResponse)
def update_diagnose(
    diagnose_id: int,
    body: DiagnoseUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    diagnose = db.query(Diagnose).filter(
        Diagnose.id == diagnose_id,
        Diagnose.user_id == user.id,
    ).first()
    if not diagnose:
        raise HTTPException(status_code=404, detail="Diagnose nicht gefunden")

    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(diagnose, key, value)
    db.commit()
    db.refresh(diagnose)
    background_tasks.add_task(rebuild_patient_summary, diagnose.patient_id)
    return diagnose


@router.delete("/{diagnose_id}")
def delete_diagnose(
    diagnose_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    diagnose = db.query(Diagnose).filter(
        Diagnose.id == diagnose_id,
        Diagnose.user_id == user.id,
    ).first()
    if not diagnose:
        raise HTTPException(status_code=404, detail="Diagnose nicht gefunden")
    patient_id = diagnose.patient_id
    db.delete(diagnose)
    db.commit()
    background_tasks.add_task(rebuild_patient_summary, patient_id)
    return {"ok": True}
