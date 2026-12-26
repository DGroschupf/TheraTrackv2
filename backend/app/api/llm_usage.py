"""Endpoints for the external-LLM usage tracker & limiter (Settings.tsx)."""
from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import LLMUsageRecord, User
from app.services import llm_usage

router = APIRouter()


class LimitIn(BaseModel):
    provider: str  # anthropic | azure | google
    limit_type: str = "none"  # none | tokens | money
    limit_value: float | None = None
    period: str = "monthly"  # total | daily | weekly | monthly


class LimitsUpdate(BaseModel):
    limits: list[LimitIn]


@router.get("/summary")
async def usage_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Per-provider limit config + current-window usage + all-time totals."""
    return llm_usage.build_summary(db, current_user.id)


@router.get("/limits")
async def get_limits(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    return {
        "limits": {
            provider: llm_usage.limit_as_dict(llm_usage.get_limit(db, current_user.id, provider))
            for provider in llm_usage.EXTERNAL_PROVIDERS
        }
    }


@router.put("/limits")
async def update_limits(
    body: LimitsUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Upsert one or more per-provider limits."""
    for item in body.limits:
        llm_usage.set_limit(
            db, current_user.id, item.provider,
            item.limit_type, item.limit_value, item.period,
        )
    return llm_usage.build_summary(db, current_user.id)


@router.post("/reset")
async def reset_usage(
    provider: str | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Delete recorded usage for this user (optionally only one provider). Limits are kept."""
    q = db.query(LLMUsageRecord).filter(LLMUsageRecord.user_id == current_user.id)
    if provider:
        q = q.filter(LLMUsageRecord.provider == provider)
    deleted = q.delete(synchronize_session=False)
    db.commit()
    return {"deleted": deleted, **llm_usage.build_summary(db, current_user.id)}
