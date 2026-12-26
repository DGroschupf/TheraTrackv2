from collections import defaultdict
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import (
    EducationJob,
    EducationProgress,
    EducationSettings,
    SessionLog,
    SessionStatus,
    SessionType,
    User,
)
from app.utils.cache_utils import (
    get_education_progress,
    get_education_settings,
    invalidate_progress_caches,
)

# session_type.code -> progress category key
CATEGORY_CODES = {
    'EINZEL_THERAPIE': 'therapy',
    'GRUPPEN_THERAPIE': 'therapy',
    'PT1': 'pt1',
    'PT2': 'pt2',
    'EINZEL_SUPERVISION': 'single_supervision',
    'GRUPPEN_SUPERVISION': 'group_supervision',
    'SELBSTERFAHRUNG': 'self_experience',
    'SEMINAR_THEORIE': 'seminars',
}

router = APIRouter()


class EducationSettingsUpdate(BaseModel):
    # Required hours
    needed_hours_private_therapy: float | None = None
    needed_hours_seminars: float | None = None
    needed_hours_single_supervision: float | None = None
    needed_hours_group_supervision: float | None = None
    needed_hours_self_experience: float | None = None
    needed_hours_pt1: float | None = None
    needed_hours_pt2: float | None = None
    # Costs per hour
    costs_single_supervision_per_hour: float | None = None
    costs_group_supervision_per_hour: float | None = None
    costs_self_experience_per_hour: float | None = None
    costs_seminars_per_hour: float | None = None
    # Revenue
    revenue_per_hour_private_therapy: float | None = None
    # Supervision interval
    interval_supervision_per_private_therapy: float | None = None
    # Bericht / Antrag reminder thresholds
    antrag_umwandlung_threshold_hours: float | None = None
    antrag_folge_threshold_hours: float | None = None
    kzt_total_hours: float | None = None
    remind_uebungsbericht: bool | None = None
    # Base costs
    base_costs_education: float | None = None
    paid_base_costs_education: float | None = None
    # Start date
    start_date: str | None = None
    # Legacy fields for backward compatibility
    pt1_hours_required: float | None = None
    pt2_hours_required: float | None = None
    supervision_hours_required: float | None = None
    selbsterfahrung_hours_required: float | None = None
    theory_hours_required: float | None = None
    pt1_cost_per_hour: float | None = None
    pt2_cost_per_hour: float | None = None
    supervision_cost_per_hour: float | None = None
    supervision_interval_hours: float | None = None
    base_education_fee: float | None = None


class EducationJobCreate(BaseModel):
    job_name: str
    description: str | None = None
    hours_per_week: float
    hourly_rate: float | None = None
    monthly_income: float | None = None
    contributes_to_session_type_id: int | None = None
    # Legacy field
    name: str | None = None
    session_type_id: int | None = None


class EducationJobResponse(BaseModel):
    id: int
    job_name: str
    description: str | None = None
    hours_per_week: float
    hourly_rate: float | None = None
    monthly_income: float | None = None
    contributes_to_session_type_id: int | None = None
    # Legacy fields
    name: str | None = None
    session_type_id: int | None = None

    class Config:
        from_attributes = True


@router.get("/progress")
async def get_progress(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get education progress"""
    progress = get_education_progress(current_user.id)
    settings = get_education_settings(current_user.id)

    if not progress or not settings:
        return {"error": "Education data not initialized"}

    return {
        "progress": progress,
        "settings": settings,
        "remaining": {
            "private_therapy": max(0, settings.get("needed_hours_private_therapy", 0) - progress.get("completed_hours_private_therapy", 0)),
            "seminars": max(0, settings.get("needed_hours_seminars", 0) - progress.get("completed_hours_seminars", 0)),
            "single_supervision": max(0, settings.get("needed_hours_single_supervision", 0) - progress.get("completed_hours_single_supervision", 0)),
            "group_supervision": max(0, settings.get("needed_hours_group_supervision", 0) - progress.get("completed_hours_group_supervision", 0)),
            "self_experience": max(0, settings.get("needed_hours_self_experience", 0) - progress.get("completed_hours_self_experience", 0)),
            "pt1": max(0, settings.get("needed_hours_pt1", settings.get("pt1_hours_required", 0)) - progress.get("completed_hours_pt1", progress.get("pt1_hours_completed", 0))),
            "pt2": max(0, settings.get("needed_hours_pt2", settings.get("pt2_hours_required", 0)) - progress.get("completed_hours_pt2", progress.get("pt2_hours_completed", 0))),
            # Legacy fields
            "supervision": max(0, settings.get("supervision_hours_required", 0) - progress.get("supervision_hours_completed", 0)),
            "selbsterfahrung": max(0, settings.get("selbsterfahrung_hours_required", 0) - progress.get("selbsterfahrung_hours_completed", 0)),
            "theory": max(0, settings.get("theory_hours_required", 0) - progress.get("theory_hours_completed", 0)),
        }
    }


@router.get("/monthly-breakdown")
async def get_monthly_breakdown(
    months: int = 12,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Hours completed per calendar month per category, from actual session data.

    Used to project training completion / financial trends from real pace
    instead of manually-typed hypothetical hours-per-week.
    """
    completed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "COMPLETED"
    ).first()

    # month_hours[year_month][category_key] = hours
    month_hours: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))

    if completed_status:
        completed_sessions = db.query(SessionLog).filter(
            SessionLog.user_id == current_user.id,
            SessionLog.session_status_id == completed_status.id
        ).all()

        for session in completed_sessions:
            code = session.session_type.code if session.session_type else None
            category = CATEGORY_CODES.get(code)
            if not category:
                continue
            year_month = session.date.strftime("%Y-%m")
            month_hours[year_month][category] += (session.duration_hours or 0)

    today = date.today()
    year_months: list[tuple[int, int]] = []
    y, m = today.year, today.month
    for _ in range(months):
        year_months.append((y, m))
        m -= 1
        if m == 0:
            m = 12
            y -= 1
    year_months.reverse()

    result = []
    for y, m in year_months:
        key = f"{y:04d}-{m:02d}"
        hours = month_hours.get(key, {})
        result.append({
            "year": y,
            "month": m,
            "label": key,
            "hours": {cat: hours.get(cat, 0.0) for cat in set(CATEGORY_CODES.values())},
            "total_hours": sum(hours.values())
        })

    return {"months": result}


@router.get("/settings")
async def get_settings(
    current_user: User = Depends(get_current_user)
):
    """Get education settings"""
    settings = get_education_settings(current_user.id)
    if not settings:
        raise HTTPException(status_code=404, detail="Settings not found")
    return settings


@router.put("/settings")
async def update_settings(
    settings_update: EducationSettingsUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update education settings"""
    settings = db.query(EducationSettings).filter(
        EducationSettings.user_id == current_user.id
    ).first()

    if not settings:
        settings = EducationSettings(user_id=current_user.id)
        db.add(settings)

    from datetime import datetime as dt
    # Use model_dump instead of dict for Pydantic v2 compatibility, or dict for v1
    try:
        update_data = settings_update.model_dump(exclude_unset=True)
    except AttributeError:
        # Fallback for Pydantic v1
        update_data = settings_update.dict(exclude_unset=True)

    print(f"DEBUG: Received update_data: {update_data}")
    print(f"DEBUG: interval_supervision_per_private_therapy in update_data: {'interval_supervision_per_private_therapy' in update_data}")
    if 'interval_supervision_per_private_therapy' in update_data:
        print(f"DEBUG: interval_supervision_per_private_therapy value: {update_data['interval_supervision_per_private_therapy']}")

    # Handle legacy field mappings
    # Only map legacy fields if new fields are NOT present
    if "pt1_hours_required" in update_data:
        val = update_data.pop("pt1_hours_required")
        if "needed_hours_pt1" not in update_data:
            update_data["needed_hours_pt1"] = val

    if "pt2_hours_required" in update_data:
        val = update_data.pop("pt2_hours_required")
        if "needed_hours_pt2" not in update_data:
            update_data["needed_hours_pt2"] = val

    if "supervision_hours_required" in update_data:
        val = update_data.pop("supervision_hours_required")
        if "needed_hours_single_supervision" not in update_data and "needed_hours_group_supervision" not in update_data:
            # Split between single and group (default 50/50)
            update_data["needed_hours_single_supervision"] = val * 0.5
            update_data["needed_hours_group_supervision"] = val * 0.5

    if "selbsterfahrung_hours_required" in update_data:
        val = update_data.pop("selbsterfahrung_hours_required")
        if "needed_hours_self_experience" not in update_data:
            update_data["needed_hours_self_experience"] = val

    if "theory_hours_required" in update_data:
        val = update_data.pop("theory_hours_required")
        if "needed_hours_seminars" not in update_data:
            update_data["needed_hours_seminars"] = val

    if "supervision_cost_per_hour" in update_data:
        val = update_data.pop("supervision_cost_per_hour")
        if "costs_single_supervision_per_hour" not in update_data:
            update_data["costs_single_supervision_per_hour"] = val
        if "costs_group_supervision_per_hour" not in update_data:
            update_data["costs_group_supervision_per_hour"] = val

    # Only use legacy field if new field is not already set
    if "supervision_interval_hours" in update_data:
        val = update_data.pop("supervision_interval_hours")
        if "interval_supervision_per_private_therapy" not in update_data:
            update_data["interval_supervision_per_private_therapy"] = val

    if "base_education_fee" in update_data:
        val = update_data.pop("base_education_fee")
        if "base_costs_education" not in update_data:
            update_data["base_costs_education"] = val
    if "start_date" in update_data and isinstance(update_data["start_date"], str):
        update_data["start_date"] = dt.fromisoformat(update_data["start_date"]).date()

    for key, value in update_data.items():
        if hasattr(settings, key):
            print(f"DEBUG: Setting {key} = {value} (type: {type(value)})")
            setattr(settings, key, value)

    db.commit()
    db.refresh(settings)
    print(f"DEBUG: After save, interval_supervision_per_private_therapy = {settings.interval_supervision_per_private_therapy}")

    invalidate_progress_caches(current_user.id)

    return {"message": "Settings updated", "settings": get_education_settings(current_user.id)}


@router.get("/jobs")
async def get_jobs(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get education jobs"""
    jobs = db.query(EducationJob).filter(
        EducationJob.user_id == current_user.id
    ).all()
    return [EducationJobResponse.model_validate(job) for job in jobs]


@router.post("/jobs")
async def create_job(
    job_data: EducationJobCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create education job"""
    job_dict = job_data.dict(exclude_unset=True)
    # Handle legacy field mappings
    if "name" in job_dict and "job_name" not in job_dict:
        job_dict["job_name"] = job_dict.pop("name")
    if "session_type_id" in job_dict and "contributes_to_session_type_id" not in job_dict:
        job_dict["contributes_to_session_type_id"] = job_dict.pop("session_type_id")

    job = EducationJob(
        user_id=current_user.id,
        **job_dict
    )
    db.add(job)
    db.commit()
    db.refresh(job)

    invalidate_progress_caches(current_user.id)

    return EducationJobResponse.model_validate(job)


@router.delete("/jobs/{job_id}")
async def delete_job(
    job_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete education job"""
    job = db.query(EducationJob).filter(
        EducationJob.id == job_id,
        EducationJob.user_id == current_user.id
    ).first()

    if not job:
        raise HTTPException(status_code=404, detail="Job not found")

    db.delete(job)
    db.commit()

    invalidate_progress_caches(current_user.id)

    return {"message": "Job deleted"}


class EducationProgressUpdate(BaseModel):
    """Manual adjustment to education progress"""
    category: str  # private_therapy, seminars, single_supervision, group_supervision, self_experience, pt1, pt2
    hours: float
    notes: str | None = None


@router.put("/progress/adjust")
async def adjust_progress(
    adjustment: EducationProgressUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Manually adjust education progress (add hours to a category)"""
    progress = db.query(EducationProgress).filter(
        EducationProgress.user_id == current_user.id
    ).first()

    if not progress:
        progress = EducationProgress(user_id=current_user.id)
        db.add(progress)

    # Map category to field name
    category_map = {
        "private_therapy": "completed_hours_private_therapy",
        "seminars": "completed_hours_seminars",
        "single_supervision": "completed_hours_single_supervision",
        "group_supervision": "completed_hours_group_supervision",
        "self_experience": "completed_hours_self_experience",
        "pt1": "completed_hours_pt1",
        "pt2": "completed_hours_pt2",
    }

    field_name = category_map.get(adjustment.category)
    if not field_name:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid category. Must be one of: {', '.join(category_map.keys())}"
        )

    # Add hours to the field
    current_value = getattr(progress, field_name, 0.0) or 0.0
    setattr(progress, field_name, current_value + adjustment.hours)

    db.commit()
    db.refresh(progress)

    invalidate_progress_caches(current_user.id)

    return {
        "message": "Progress adjusted",
        "category": adjustment.category,
        "hours_added": adjustment.hours,
        "new_total": getattr(progress, field_name)
    }


class EducationImportTotals(BaseModel):
    """Absolute education totals imported from the GOAL Zeitmanagement sheet."""
    self_experience: float | None = None
    seminars: float | None = None


@router.put("/progress/import-totals")
async def import_progress_totals(
    payload: EducationImportTotals,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Set (not add) the manual progress offsets for Selbsterfahrung and
    Theoriestunden. These categories have no individual sessions, so the stored
    offset equals the displayed total. Setting avoids double-counting on
    repeated imports."""
    progress = db.query(EducationProgress).filter(
        EducationProgress.user_id == current_user.id
    ).first()
    if not progress:
        progress = EducationProgress(user_id=current_user.id)
        db.add(progress)

    if payload.self_experience is not None:
        progress.completed_hours_self_experience = payload.self_experience
    if payload.seminars is not None:
        progress.completed_hours_seminars = payload.seminars

    db.commit()
    db.refresh(progress)
    invalidate_progress_caches(current_user.id)
    return {
        "message": "Education totals imported",
        "self_experience": progress.completed_hours_self_experience,
        "seminars": progress.completed_hours_seminars,
    }


@router.post("/progress/reset")
async def reset_progress(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Reset education progress to zero (useful after data migration)"""
    progress = db.query(EducationProgress).filter(
        EducationProgress.user_id == current_user.id
    ).first()

    if not progress:
        progress = EducationProgress(user_id=current_user.id)
        db.add(progress)

    # Reset all progress fields to 0
    progress.completed_hours_private_therapy = 0.0
    progress.completed_hours_seminars = 0.0
    progress.completed_hours_single_supervision = 0.0
    progress.completed_hours_group_supervision = 0.0
    progress.completed_hours_self_experience = 0.0
    progress.completed_hours_pt1 = 0.0
    progress.completed_hours_pt2 = 0.0

    db.commit()
    db.refresh(progress)

    invalidate_progress_caches(current_user.id)

    return {
        "message": "Progress reset to zero. Progress will now be calculated only from sessions.",
        "progress": {
            "completed_hours_private_therapy": 0.0,
            "completed_hours_seminars": 0.0,
            "completed_hours_single_supervision": 0.0,
            "completed_hours_group_supervision": 0.0,
            "completed_hours_self_experience": 0.0,
            "completed_hours_pt1": 0.0,
            "completed_hours_pt2": 0.0,
        }
    }
