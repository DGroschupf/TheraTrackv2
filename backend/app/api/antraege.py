from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import Patient, PatientAntrag, User

router = APIRouter()

class AntragCreate(BaseModel):
    patient_id: int
    antrag_type: str
    session_count: int
    granted_date: date | None = None
    notes: str | None = None
    status: str | None = "DRAFT"

class AntragUpdate(BaseModel):
    antrag_type: str | None = None
    session_count: int | None = None
    granted_date: date | None = None
    status: str | None = None
    notes: str | None = None
    antrag_text: str | None = None
    is_active: bool | None = None

class AntragResponse(BaseModel):
    id: int
    patient_id: int
    antrag_type: str
    session_count: int
    granted_date: date | None
    status: str
    notes: str | None
    antrag_text: str | None
    is_active: bool

    class Config:
        from_attributes = True

# Constants for default values
ANTRAEGE_TYPES = [
    {"code": "SPRECHSTUNDE", "label": "Psychotherapeutische Sprechstunde", "default_sessions": 6},
    {"code": "PROBATORIK", "label": "Probatorik", "default_sessions": 4},
    {"code": "KZT1", "label": "Kurzzeittherapie 1 (KZT1)", "default_sessions": 12},
    {"code": "KZT2", "label": "Kurzzeittherapie 2 (KZT2)", "default_sessions": 12},
    {"code": "LZT", "label": "Langzeittherapie (LZT)", "default_sessions": 60}, # Adjusted based on modality on client
    {"code": "UMWANDLUNG", "label": "Umwandlungsantrag (KZT→LZT)", "default_sessions": 60},
    {"code": "FOLGE", "label": "Folgeantrag (LZT)", "default_sessions": 20},
    {"code": "REZIDIV", "label": "Rezidivprophylaxe", "default_sessions": 8},
    {"code": "KRISEN", "label": "Krisenintervention", "default_sessions": 12},
]

@router.get("/types")
async def get_antrag_types(current_user: User = Depends(get_current_user)):
    """Get all available antrag types with their default session counts"""
    return ANTRAEGE_TYPES

@router.get("/", response_model=list[AntragResponse])
async def get_antraege(
    patient_id: int | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get all antraege, optionally filtered by patient"""
    query = db.query(PatientAntrag).filter(PatientAntrag.user_id == current_user.id)

    if patient_id:
        query = query.filter(PatientAntrag.patient_id == patient_id)

    return query.order_by(PatientAntrag.created_at.desc()).all()

@router.get("/{antrag_id}", response_model=AntragResponse)
async def get_antrag(
    antrag_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get an antrag by ID"""
    antrag = db.query(PatientAntrag).filter(
        PatientAntrag.id == antrag_id,
        PatientAntrag.user_id == current_user.id
    ).first()

    if not antrag:
        raise HTTPException(status_code=404, detail="Antrag not found")

    return antrag

@router.post("/", response_model=AntragResponse)
async def create_antrag(
    antrag_data: AntragCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create a new antrag"""
    # Verify patient belongs to user
    patient = db.query(Patient).filter(
        Patient.id == antrag_data.patient_id,
        Patient.user_id == current_user.id
    ).first()

    if not patient:
        raise HTTPException(status_code=404, detail="Patient not found")

    antrag = PatientAntrag(
        user_id=current_user.id,
        **antrag_data.dict()
    )

    db.add(antrag)
    db.commit()
    db.refresh(antrag)

    return antrag

@router.put("/{antrag_id}", response_model=AntragResponse)
async def update_antrag(
    antrag_id: int,
    antrag_data: AntragUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update an antrag"""
    antrag = db.query(PatientAntrag).filter(
        PatientAntrag.id == antrag_id,
        PatientAntrag.user_id == current_user.id
    ).first()

    if not antrag:
        raise HTTPException(status_code=404, detail="Antrag not found")

    update_data = antrag_data.dict(exclude_unset=True)
    for key, value in update_data.items():
        setattr(antrag, key, value)

    db.commit()
    db.refresh(antrag)

    return antrag

@router.delete("/{antrag_id}")
async def delete_antrag(
    antrag_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete an antrag"""
    antrag = db.query(PatientAntrag).filter(
        PatientAntrag.id == antrag_id,
        PatientAntrag.user_id == current_user.id
    ).first()

    if not antrag:
        raise HTTPException(status_code=404, detail="Antrag not found")

    db.delete(antrag)
    db.commit()

    return {"message": "Antrag deleted"}
