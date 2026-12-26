"""CRUD for supervisors — named people with an hourly cost that a supervision
session can be attributed to."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import SessionLog, Supervisor, User

router = APIRouter()


class SupervisorCreate(BaseModel):
    name: str
    cost_per_hour: float | None = 0.0
    notes: str | None = None
    is_active: bool | None = True


class SupervisorUpdate(BaseModel):
    name: str | None = None
    cost_per_hour: float | None = None
    notes: str | None = None
    is_active: bool | None = None


def _fmt(s: Supervisor, session_count: int = 0) -> dict:
    return {
        "id": s.id,
        "name": s.name,
        "cost_per_hour": s.cost_per_hour,
        "notes": s.notes,
        "is_active": s.is_active,
        "session_count": session_count,
        "created_at": s.created_at.isoformat() if s.created_at else None,
    }


@router.get("/", response_model=list[dict])
def list_supervisors(
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    supervisors = (
        db.query(Supervisor)
        .filter(Supervisor.user_id == user.id)
        .order_by(Supervisor.is_active.desc(), Supervisor.name)
        .all()
    )
    result = []
    for s in supervisors:
        count = db.query(SessionLog).filter(
            SessionLog.user_id == user.id, SessionLog.supervisor_id == s.id
        ).count()
        result.append(_fmt(s, count))
    return result


@router.post("/")
def create_supervisor(
    body: SupervisorCreate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    s = Supervisor(
        user_id=user.id,
        name=body.name,
        cost_per_hour=body.cost_per_hour or 0.0,
        notes=body.notes,
        is_active=body.is_active if body.is_active is not None else True,
    )
    db.add(s)
    db.commit()
    db.refresh(s)
    return _fmt(s)


@router.put("/{supervisor_id}")
def update_supervisor(
    supervisor_id: int,
    body: SupervisorUpdate,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    s = db.query(Supervisor).filter(
        Supervisor.id == supervisor_id, Supervisor.user_id == user.id
    ).first()
    if not s:
        raise HTTPException(status_code=404, detail="Supervisor nicht gefunden")
    for key, value in body.model_dump(exclude_unset=True).items():
        setattr(s, key, value)
    db.commit()
    db.refresh(s)
    return _fmt(s)


@router.delete("/{supervisor_id}")
def delete_supervisor(
    supervisor_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    s = db.query(Supervisor).filter(
        Supervisor.id == supervisor_id, Supervisor.user_id == user.id
    ).first()
    if not s:
        raise HTTPException(status_code=404, detail="Supervisor nicht gefunden")
    # Detach from any sessions rather than blocking deletion.
    db.query(SessionLog).filter(
        SessionLog.user_id == user.id, SessionLog.supervisor_id == supervisor_id
    ).update({"supervisor_id": None})
    db.delete(s)
    db.commit()
    return {"ok": True}
