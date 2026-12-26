"""
Caching utilities for frequently accessed data
In a production environment, consider using Redis or similar
"""
from datetime import datetime, timedelta

from app.db.connection import get_db_session
from app.db.model.model import (
    EducationJob,
    EducationProgress,
    EducationSettings,
    SessionLog,
    SessionStatus,
    SessionType,
)

# Simple in-memory cache with TTL
_cache: dict[str, tuple] = {}  # key -> (data, expiry_time)


def _get_cache_key(prefix: str, *args) -> str:
    """Generate cache key"""
    return f"{prefix}:{':'.join(str(a) for a in args)}"


def _is_expired(expiry_time: datetime) -> bool:
    """Check if cache entry is expired"""
    return datetime.now() > expiry_time


def _get_cached(key: str, ttl_minutes: int = 5):
    """Get from cache if not expired"""
    if key in _cache:
        data, expiry = _cache[key]
        if not _is_expired(expiry):
            return data
        del _cache[key]
    return None


def _set_cached(key: str, data, ttl_minutes: int = 5):
    """Set cache with TTL"""
    expiry = datetime.now() + timedelta(minutes=ttl_minutes)
    _cache[key] = (data, expiry)


def invalidate_cache(prefix: str = None):
    """Invalidate cache entries matching prefix"""
    if prefix:
        keys_to_delete = [k for k in _cache.keys() if k.startswith(prefix)]
        for k in keys_to_delete:
            del _cache[k]
    else:
        _cache.clear()


def get_session_type_map() -> dict[int, str]:
    """Get mapping of session type ID to name"""
    key = _get_cache_key("session_types")
    cached = _get_cached(key, ttl_minutes=10)
    if cached:
        return cached

    with get_db_session() as session:
        types = session.query(SessionType).all()
        type_map = {t.id: t.code for t in types}
        _set_cached(key, type_map, ttl_minutes=10)
        return type_map


def get_education_progress(user_id: int) -> dict | None:
    """Get education progress for user"""
    key = _get_cache_key("education_progress", user_id)
    cached = _get_cached(key, ttl_minutes=2)
    if cached:
        return cached

    with get_db_session() as session:
        progress = session.query(EducationProgress).filter(
            EducationProgress.user_id == user_id
        ).first()

        if not progress:
            return None

        # Calculate from sessions
        settings = session.query(EducationSettings).filter(
            EducationSettings.user_id == user_id
        ).first()

        # Get COMPLETED status ID
        completed_status = session.query(SessionStatus).filter(
            SessionStatus.code == "COMPLETED"
        ).first()

        if not completed_status:
            # Fallback: if no COMPLETED status exists, return progress without session hours
            return {
                "completed_hours_private_therapy": progress.completed_hours_private_therapy,
                "completed_hours_seminars": progress.completed_hours_seminars,
                "completed_hours_single_supervision": progress.completed_hours_single_supervision,
                "completed_hours_group_supervision": progress.completed_hours_group_supervision,
                "completed_hours_self_experience": progress.completed_hours_self_experience,
                "completed_hours_pt1": progress.completed_hours_pt1,
                "completed_hours_pt2": progress.completed_hours_pt2,
                # Legacy field names
                "pt1_hours_completed": progress.completed_hours_pt1,
                "pt2_hours_completed": progress.completed_hours_pt2,
                "supervision_hours_completed": progress.completed_hours_single_supervision + progress.completed_hours_group_supervision,
                "selbsterfahrung_hours_completed": progress.completed_hours_self_experience,
                "theory_hours_completed": progress.completed_hours_seminars,
            }

        # Aggregate hours by session type name (only COMPLETED sessions)
        sessions = session.query(SessionLog).filter(
            SessionLog.user_id == user_id,
            SessionLog.session_status_id == completed_status.id
        ).all()

        # Map session types to progress fields based on session type names
        # Session types: Einzel-Therapie, Gruppen-Therapie, Einzel-Supervision, Gruppen-Supervision, Selbsterfahrung, Seminar-Theorie, PT1, PT2
        type_name_map = session.query(SessionType).all()
        type_name_to_code = {t.id: t.name for t in type_name_map}

        # Aggregate by session type name
        hours_by_name = {}
        for s in sessions:
            type_name = type_name_to_code.get(s.session_type_id, "")
            hours_by_name[type_name] = hours_by_name.get(type_name, 0) + s.duration_hours

        # Map to progress fields
        private_therapy_hours = hours_by_name.get("Einzel-Therapie", 0) + hours_by_name.get("Gruppen-Therapie", 0)
        single_supervision_hours = hours_by_name.get("Einzel-Supervision", 0)
        group_supervision_hours = hours_by_name.get("Gruppen-Supervision", 0)
        selbsterfahrung_hours = hours_by_name.get("Selbsterfahrung", 0)
        seminar_hours = hours_by_name.get("Seminar-Theorie", 0)
        pt1_hours = hours_by_name.get("PT1", 0)
        pt2_hours = hours_by_name.get("PT2", 0)

        # Add job hours (from EducationJob that contribute to PT1/PT2)
        jobs = session.query(EducationJob).filter(
            EducationJob.user_id == user_id
        ).all()

        for job in jobs:
            if job.contributes_to_session_type_id:
                type_name = type_name_to_code.get(job.contributes_to_session_type_id, "")
                if type_name == "PT1":
                    pt1_hours += job.hours_per_week * 52  # Approximate annual hours
                elif type_name == "PT2":
                    pt2_hours += job.hours_per_week * 52

        result = {
            "completed_hours_private_therapy": private_therapy_hours + progress.completed_hours_private_therapy,
            "completed_hours_single_supervision": single_supervision_hours + progress.completed_hours_single_supervision,
            "completed_hours_group_supervision": group_supervision_hours + progress.completed_hours_group_supervision,
            "completed_hours_self_experience": selbsterfahrung_hours + progress.completed_hours_self_experience,
            "completed_hours_seminars": seminar_hours + progress.completed_hours_seminars,
            "completed_hours_pt1": pt1_hours + progress.completed_hours_pt1,
            "completed_hours_pt2": pt2_hours + progress.completed_hours_pt2,
            # Legacy field names for backward compatibility
            "pt1_hours_completed": pt1_hours + progress.completed_hours_pt1,
            "pt2_hours_completed": pt2_hours + progress.completed_hours_pt2,
            "supervision_hours_completed": (single_supervision_hours + group_supervision_hours) + (progress.completed_hours_single_supervision + progress.completed_hours_group_supervision),
            "selbsterfahrung_hours_completed": selbsterfahrung_hours + progress.completed_hours_self_experience,
            "theory_hours_completed": seminar_hours + progress.completed_hours_seminars,
        }

        _set_cached(key, result, ttl_minutes=2)
        return result


def invalidate_progress_caches(user_id: int):
    """Invalidate education progress caches for user"""
    invalidate_cache("education_progress")
    invalidate_cache("education_settings")


def get_education_settings(user_id: int) -> dict | None:
    """Get education settings for user"""
    key = _get_cache_key("education_settings", user_id)
    cached = _get_cached(key, ttl_minutes=5)
    if cached:
        return cached

    with get_db_session() as session:
        settings = session.query(EducationSettings).filter(
            EducationSettings.user_id == user_id
        ).first()

        if not settings:
            return None

        result = {
            # New field names
            "needed_hours_private_therapy": settings.needed_hours_private_therapy,
            "needed_hours_seminars": settings.needed_hours_seminars,
            "needed_hours_single_supervision": settings.needed_hours_single_supervision,
            "needed_hours_group_supervision": settings.needed_hours_group_supervision,
            "needed_hours_self_experience": settings.needed_hours_self_experience,
            "needed_hours_pt1": settings.needed_hours_pt1,
            "needed_hours_pt2": settings.needed_hours_pt2,
            "costs_single_supervision_per_hour": settings.costs_single_supervision_per_hour,
            "costs_group_supervision_per_hour": settings.costs_group_supervision_per_hour,
            "costs_self_experience_per_hour": settings.costs_self_experience_per_hour,
            "costs_seminars_per_hour": settings.costs_seminars_per_hour,
            "revenue_per_hour_private_therapy": settings.revenue_per_hour_private_therapy,
            "interval_supervision_per_private_therapy": settings.interval_supervision_per_private_therapy,
            "antrag_umwandlung_threshold_hours": getattr(settings, "antrag_umwandlung_threshold_hours", 3),
            "antrag_folge_threshold_hours": getattr(settings, "antrag_folge_threshold_hours", 5),
            "kzt_total_hours": getattr(settings, "kzt_total_hours", 24),
            "remind_uebungsbericht": getattr(settings, "remind_uebungsbericht", True),
            "base_costs_education": settings.base_costs_education,
            "paid_base_costs_education": settings.paid_base_costs_education,
            "start_date": settings.start_date.isoformat() if settings.start_date else None,
            # Legacy field names for backward compatibility
            "pt1_hours_required": settings.needed_hours_pt1,
            "pt2_hours_required": settings.needed_hours_pt2,
            "supervision_hours_required": settings.needed_hours_single_supervision + settings.needed_hours_group_supervision,
            "selbsterfahrung_hours_required": settings.needed_hours_self_experience,
            "theory_hours_required": settings.needed_hours_seminars,
            "pt1_cost_per_hour": 0,  # Not in new model
            "pt2_cost_per_hour": 0,  # Not in new model
            "supervision_cost_per_hour": settings.costs_single_supervision_per_hour,
            "supervision_interval_hours": settings.interval_supervision_per_private_therapy or 0,
            "base_education_fee": settings.base_costs_education,
        }

        _set_cached(key, result, ttl_minutes=5)
        return result

