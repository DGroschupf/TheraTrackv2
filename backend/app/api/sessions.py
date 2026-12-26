from datetime import date as DateObj
from datetime import time as TimeObj
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, field_validator
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import (
    BillingCode,
    Patient,
    SessionLog,
    SessionPatient,
    SessionSeries,
    SessionStatus,
    SessionType,
    User,
)
from app.utils.cache_utils import invalidate_progress_caches

router = APIRouter()


class SessionCreate(BaseModel):
    session_type_id: int
    session_status_id: int
    date: DateObj
    start_time: str | None = None  # HH:MM format
    duration_hours: float
    notes: str | None = None
    cost_override: float | None = None
    revenue_override: float | None = None
    billing_code: str | None = None
    patient_ids: list[int] | None = None
    epm: str | None = None
    supervisor_id: int | None = None
    session_notes: str | None = None


class SessionUpdate(BaseModel):
    session_type_id: int | None = None
    session_status_id: int | None = None
    date: DateObj | None = None
    start_time: str | None = None  # HH:MM format
    duration_hours: float | None = None
    notes: str | None = None
    cost_override: float | None = None
    revenue_override: float | None = None
    billing_code: str | None = None
    patient_ids: list[int] | None = None
    epm: str | None = None
    supervisor_id: int | None = None
    session_notes: str | None = None
    update_series: bool | None = False  # If true, update all sessions in series

    @field_validator('billing_code', 'notes', mode='before')
    @classmethod
    def empty_str_to_none(cls, v):
        if v == "":
            return None
        return v

    @field_validator('cost_override', 'revenue_override', mode='before')
    @classmethod
    def empty_to_none(cls, v):
        if v == "" or v is None:
            return None
        return v


class RecurringSessionCreate(BaseModel):
    session_type_id: int
    date: DateObj
    time: str | None = None
    duration_hours: float
    patient_ids: list[int] | None = None
    billing_code: str | None = None
    notes: str | None = None
    recurrence_interval: str  # 'daily', 'weekly', 'monthly', 'custom'
    recurrence_interval_days: int | None = None  # For 'custom'
    recurrence_end_date: DateObj | None = None


class SessionResponse(BaseModel):
    id: int
    session_type_id: int
    session_status_id: int
    date: DateObj
    start_time: str | None
    duration_hours: float
    notes: str | None
    cost_override: float | None
    revenue_override: float | None
    billing_code: str | None
    patient_ids: list[int]
    epm: str | None

    class Config:
        from_attributes = True


@router.get("/")
async def get_sessions(
    session_type_id: int | None = Query(None),
    session_status_id: int | None = Query(None),
    patient_id: int | None = Query(None),
    start_date: DateObj | None = Query(None),
    end_date: DateObj | None = Query(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get sessions with filters"""
    query = db.query(SessionLog).filter(SessionLog.user_id == current_user.id)

    if session_type_id:
        query = query.filter(SessionLog.session_type_id == session_type_id)
    if session_status_id:
        query = query.filter(SessionLog.session_status_id == session_status_id)
    if start_date:
        query = query.filter(SessionLog.date >= start_date)
    if end_date:
        query = query.filter(SessionLog.date <= end_date)

    sessions = query.order_by(SessionLog.date.desc()).all()

    # Filter by patient if specified
    if patient_id:
        sessions = [s for s in sessions if any(
            sp.patient_id == patient_id for sp in s.patient_assignments
        )]

    result = []
    for session in sessions:
        patient_ids = [sp.patient_id for sp in session.patient_assignments]
        result.append({
            "id": session.id,
            "session_type_id": session.session_type_id,
            "session_status_id": session.session_status_id,
            "date": session.date,
            "start_time": session.start_time.strftime("%H:%M") if session.start_time else None,
            "duration_hours": session.duration_hours,
            "notes": session.notes,
            "cost_override": session.cost_override,
            "revenue_override": session.revenue_override,
            "billing_code": session.billing_code,
            "patient_ids": patient_ids,
            "session_series_id": session.session_series_id,
            "epm": session.epm,
            "supervisor_id": session.supervisor_id,
            "session_notes": session.session_notes,
            "has_protocol": session.protocol is not None and bool((session.protocol.protocol_text or "").strip())
        })

    return result


@router.get("/quarter-billing")
async def get_quarter_billing(
    year: int = Query(..., description="Year (e.g., 2025)"),
    quarter: int = Query(..., description="Quarter (1-4)"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get quarter billing data: hours per patient per billing code"""
    from collections import defaultdict
    from datetime import date

    # Validate inputs
    if year < 2000 or year > 2100:
        raise HTTPException(status_code=400, detail="Year must be between 2000 and 2100")
    if quarter < 1 or quarter > 4:
        raise HTTPException(status_code=400, detail="Quarter must be between 1 and 4")

    # Calculate quarter date range
    quarter_start_month = (quarter - 1) * 3 + 1
    start_date = date(year, quarter_start_month, 1)

    if quarter == 4:
        end_date = date(year + 1, 1, 1)  # First day of next year
    else:
        end_date = date(year, quarter_start_month + 3, 1)  # First day of next quarter

    # Get Einzel-Therapie and Gruppen-Therapie session types
    einzel_therapie = db.query(SessionType).filter(
        SessionType.code == "EINZEL_THERAPIE"
    ).first()
    gruppen_therapie = db.query(SessionType).filter(
        SessionType.code == "GRUPPEN_THERAPIE"
    ).first()

    if not einzel_therapie or not gruppen_therapie:
        raise HTTPException(status_code=404, detail="Session types not found")

    # Get all sessions in the quarter for these types
    sessions = db.query(SessionLog).filter(
        SessionLog.user_id == current_user.id,
        SessionLog.date >= start_date,
        SessionLog.date < end_date,
        SessionLog.session_type_id.in_([einzel_therapie.id, gruppen_therapie.id])
    ).all()

    # Get all billing codes
    billing_codes = db.query(BillingCode).order_by(BillingCode.code).all()
    billing_code_list = [bc.code for bc in billing_codes]

    # Aggregate: patient -> billing_code -> hours
    patient_billing_hours = defaultdict(lambda: defaultdict(float))
    has_no_code_sessions = False

    for session in sessions:
        # Get patient assignments
        patient_assignments = db.query(SessionPatient).filter(
            SessionPatient.session_id == session.id
        ).all()

        billing_code = session.billing_code or "Kein Code"
        if billing_code == "Kein Code":
            has_no_code_sessions = True
        hours = session.duration_hours

        for assignment in patient_assignments:
            patient = db.query(Patient).filter(Patient.id == assignment.patient_id).first()
            if patient:
                patient_billing_hours[patient.pseudonym][billing_code] += hours

    # Add "Kein Code" to billing codes list if there are sessions without codes
    if has_no_code_sessions and "Kein Code" not in billing_code_list:
        billing_code_list.append("Kein Code")

    # Build result: list of patient rows
    result = []
    all_patients = sorted(patient_billing_hours.keys())

    for patient_pseudonym in all_patients:
        row = {
            "patient": patient_pseudonym,
            "total_hours": 0.0
        }

        # Add hours for each billing code
        for billing_code in billing_code_list:
            hours = patient_billing_hours[patient_pseudonym].get(billing_code, 0.0)
            row[billing_code] = hours
            row["total_hours"] += hours

        # Also include any billing codes not in the standard list (shouldn't happen, but just in case)
        for billing_code, hours in patient_billing_hours[patient_pseudonym].items():
            if billing_code not in billing_code_list:
                row[billing_code] = hours
                row["total_hours"] += hours

        result.append(row)

    return {
        "quarter": quarter,
        "year": year,
        "start_date": start_date.isoformat(),
        "end_date": end_date.isoformat(),
        "billing_codes": billing_code_list,
        "data": result
    }


@router.get("/{session_id}")
async def get_session(
    session_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get single session"""
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    patient_ids = [sp.patient_id for sp in session.patient_assignments]
    return {
        "id": session.id,
        "session_type_id": session.session_type_id,
        "session_status_id": session.session_status_id,
        "date": session.date,
        "start_time": session.start_time.strftime("%H:%M") if session.start_time else None,
        "duration_hours": session.duration_hours,
        "notes": session.notes,
        "cost_override": session.cost_override,
        "revenue_override": session.revenue_override,
        "billing_code": session.billing_code,
        "patient_ids": patient_ids,
        "epm": session.epm,
        "supervisor_id": session.supervisor_id,
        "session_notes": session.session_notes
    }


@router.post("/")
async def create_session(
    session_data: SessionCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create new session"""
    session_data_dict = session_data.model_dump(exclude={"patient_ids"})
    # Convert empty strings to None
    if session_data_dict.get("billing_code") == "":
        session_data_dict["billing_code"] = None
    if session_data_dict.get("notes") == "":
        session_data_dict["notes"] = None
    if session_data_dict.get("epm") == "":
        session_data_dict["epm"] = None
    # Parse start_time string "HH:MM" → time object
    raw_time = session_data_dict.pop("start_time", None)
    parsed_time = None
    if raw_time:
        try:
            parsed_time = TimeObj.fromisoformat(raw_time[:5])
        except ValueError:
            pass
    session_data_dict["start_time"] = parsed_time

    session = SessionLog(
        user_id=current_user.id,
        **session_data_dict
    )
    db.add(session)
    db.flush()

    # Add patient assignments
    if session_data.patient_ids:
        for patient_id in session_data.patient_ids:
            # Verify patient belongs to user
            patient = db.query(Patient).filter(
                Patient.id == patient_id,
                Patient.user_id == current_user.id
            ).first()
            if patient:
                assignment = SessionPatient(
                    session_id=session.id,
                    patient_id=patient_id
                )
                db.add(assignment)

    db.commit()
    db.refresh(session)

    invalidate_progress_caches(current_user.id)

    patient_ids = [sp.patient_id for sp in session.patient_assignments]
    return {
        "id": session.id,
        "session_type_id": session.session_type_id,
        "session_status_id": session.session_status_id,
        "date": session.date,
        "start_time": session.start_time.strftime("%H:%M") if session.start_time else None,
        "duration_hours": session.duration_hours,
        "notes": session.notes,
        "cost_override": session.cost_override,
        "revenue_override": session.revenue_override,
        "billing_code": session.billing_code,
        "patient_ids": patient_ids,
        "epm": session.epm,
        "supervisor_id": session.supervisor_id,
        "session_notes": session.session_notes
    }


@router.put("/{session_id}")
async def update_session(
    session_id: int,
    session_data: SessionUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update session"""
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    update_data = session_data.model_dump(exclude_unset=True, exclude={"patient_ids", "update_series"})

    # Handle empty coding for EPM
    if "epm" in update_data and update_data["epm"] == "":
        update_data["epm"] = None

    # Parse start_time string "HH:MM" → time object
    if "start_time" in update_data:
        raw_time = update_data["start_time"]
        if raw_time:
            try:
                update_data["start_time"] = TimeObj.fromisoformat(raw_time[:5])
            except ValueError:
                update_data["start_time"] = None
        else:
            update_data["start_time"] = None

    # If update_series is True and session is part of a series, update all sessions in series
    if session_data.update_series and session.session_series_id:
        series_sessions = db.query(SessionLog).filter(
            SessionLog.session_series_id == session.session_series_id,
            SessionLog.user_id == current_user.id
        ).all()

        for series_session in series_sessions:
            # Update fields
            for key, value in update_data.items():
                setattr(series_session, key, value)

            # Update patient assignments for each session
            if session_data.patient_ids is not None:
                db.query(SessionPatient).filter(
                    SessionPatient.session_id == series_session.id
                ).delete()

                for patient_id in session_data.patient_ids:
                    patient = db.query(Patient).filter(
                        Patient.id == patient_id,
                        Patient.user_id == current_user.id
                    ).first()
                    if patient:
                        assignment = SessionPatient(
                            session_id=series_session.id,
                            patient_id=patient_id
                        )
                        db.add(assignment)
    else:
        # Update only this session
        for key, value in update_data.items():
            setattr(session, key, value)

        # Update patient assignments
        if session_data.patient_ids is not None:
            # Remove existing
            db.query(SessionPatient).filter(
                SessionPatient.session_id == session_id
            ).delete()

            # Add new
            for patient_id in session_data.patient_ids:
                patient = db.query(Patient).filter(
                    Patient.id == patient_id,
                    Patient.user_id == current_user.id
                ).first()
                if patient:
                    assignment = SessionPatient(
                        session_id=session.id,
                        patient_id=patient_id
                    )
                    db.add(assignment)

    db.commit()
    db.refresh(session)

    invalidate_progress_caches(current_user.id)

    patient_ids = [sp.patient_id for sp in session.patient_assignments]
    return {
        "id": session.id,
        "session_type_id": session.session_type_id,
        "session_status_id": session.session_status_id,
        "date": session.date,
        "start_time": session.start_time.strftime("%H:%M") if session.start_time else None,
        "duration_hours": session.duration_hours,
        "notes": session.notes,
        "cost_override": session.cost_override,
        "revenue_override": session.revenue_override,
        "billing_code": session.billing_code,
        "patient_ids": patient_ids,
        "epm": session.epm,
        "supervisor_id": session.supervisor_id,
        "session_notes": session.session_notes
    }


@router.delete("/delete-all")
async def delete_all_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete all sessions for current user, including dependent rows.

    Bulk .delete() bypasses ORM cascade, so protocols/attachments/recordings/
    session-patient links must be removed explicitly to avoid orphaned rows.
    """
    from app.db.model.model import ProtocolAttachment, SessionProtocol, SessionRecording

    session_ids = [r[0] for r in db.query(SessionLog.id).filter(SessionLog.user_id == current_user.id).all()]
    protocol_ids = [r[0] for r in db.query(SessionProtocol.id).filter(SessionProtocol.user_id == current_user.id).all()]

    if protocol_ids:
        db.query(ProtocolAttachment).filter(ProtocolAttachment.protocol_id.in_(protocol_ids)).delete(synchronize_session=False)
    db.query(SessionProtocol).filter(SessionProtocol.user_id == current_user.id).delete(synchronize_session=False)
    if session_ids:
        db.query(SessionPatient).filter(SessionPatient.session_id.in_(session_ids)).delete(synchronize_session=False)
    db.query(SessionRecording).filter(SessionRecording.user_id == current_user.id).delete(synchronize_session=False)
    db.query(SessionLog).filter(SessionLog.user_id == current_user.id).delete(synchronize_session=False)
    db.query(SessionSeries).filter(SessionSeries.user_id == current_user.id).delete(synchronize_session=False)
    db.commit()
    invalidate_progress_caches(current_user.id)
    return {"message": "All sessions deleted"}


@router.delete("/{session_id}")
async def delete_session(
    session_id: int,
    delete_series: bool = Query(False, description="Delete all sessions in series"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete session"""
    session = db.query(SessionLog).filter(
        SessionLog.id == session_id,
        SessionLog.user_id == current_user.id
    ).first()

    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    # If delete_series is True and session is part of a series, delete all sessions in series
    if delete_series and session.session_series_id:
        series_sessions = db.query(SessionLog).filter(
            SessionLog.session_series_id == session.session_series_id,
            SessionLog.user_id == current_user.id
        ).all()

        for series_session in series_sessions:
            db.delete(series_session)

        # Also delete the series itself
        series = db.query(SessionSeries).filter(
            SessionSeries.id == session.session_series_id,
            SessionSeries.user_id == current_user.id
        ).first()
        if series:
            db.delete(series)
    else:
        db.delete(session)

    db.commit()

    invalidate_progress_caches(current_user.id)

    return {"message": "Session deleted"}


@router.get("/types/list")
async def get_session_types(
    db: Session = Depends(get_db)
):
    """Get all session types"""
    types = db.query(SessionType).all()
    return [{"id": t.id, "name": t.name, "code": t.code} for t in types]


@router.get("/statuses/list")
async def get_session_statuses(
    db: Session = Depends(get_db)
):
    """Get all session statuses"""
    statuses = db.query(SessionStatus).all()
    return [{"id": s.id, "name": s.name, "code": s.code} for s in statuses]


@router.get("/billing-codes/list")
async def get_billing_codes(
    db: Session = Depends(get_db)
):
    """Get all billing codes"""
    codes = db.query(BillingCode).order_by(BillingCode.code).all()
    return [{"id": c.id, "code": c.code, "description": c.description} for c in codes]


@router.post("/recurring")
async def create_recurring_session(
    session_data: RecurringSessionCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create a recurring session series"""
    from datetime import datetime as dt
    from datetime import timedelta

    from dateutil.rrule import DAILY, MONTHLY, WEEKLY, rrule

    # Get TO_BE_CONFIRMED status (or PLANNED as fallback)
    to_be_confirmed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "TO_BE_CONFIRMED"
    ).first()
    if not to_be_confirmed_status:
        to_be_confirmed_status = db.query(SessionStatus).filter(
            SessionStatus.code == "PLANNED"
        ).first()

    # Calculate end date (default to 1 year from start)
    start_date = session_data.date
    if session_data.recurrence_end_date:
        end_date = session_data.recurrence_end_date
    else:
        end_date = start_date + timedelta(days=365)

    # Generate RRULE based on interval
    start_datetime = dt.combine(start_date, dt.min.time())
    end_datetime = dt.combine(end_date, dt.max.time())

    if session_data.recurrence_interval == 'daily':
        rule = rrule(DAILY, dtstart=start_datetime, until=end_datetime)
    elif session_data.recurrence_interval == 'weekly':
        rule = rrule(WEEKLY, dtstart=start_datetime, until=end_datetime)
    elif session_data.recurrence_interval == 'monthly':
        rule = rrule(MONTHLY, dtstart=start_datetime, until=end_datetime)
    elif session_data.recurrence_interval == 'custom':
        interval_days = session_data.recurrence_interval_days or 7
        rule = rrule(DAILY, interval=interval_days, dtstart=start_datetime, until=end_datetime)
    else:
        raise HTTPException(status_code=400, detail="Invalid recurrence interval")

    # Create session series
    series = SessionSeries(
        user_id=current_user.id,
        title=f"Wiederkehrende Sitzung - {start_date}",
        rrule=str(rule),
        session_type_id=session_data.session_type_id,
        duration_hours=session_data.duration_hours
    )
    db.add(series)
    db.flush()

    # Generate sessions for dates up to end_date
    session_dates = list(rule)
    created_count = 0

    for session_date in session_dates:
        # Check if session already exists
        existing = db.query(SessionLog).filter(
            SessionLog.user_id == current_user.id,
            SessionLog.date == session_date.date(),
            SessionLog.session_type_id == session_data.session_type_id,
            SessionLog.session_series_id == series.id
        ).first()

        if existing:
            continue

        # All recurring sessions start as TO_BE_CONFIRMED
        status = to_be_confirmed_status

        session_log = SessionLog(
            user_id=current_user.id,
            session_type_id=session_data.session_type_id,
            session_status_id=status.id,
            date=session_date.date(),
            duration_hours=session_data.duration_hours,
            notes=session_data.notes,
            billing_code=session_data.billing_code,
            session_series_id=series.id
        )
        db.add(session_log)
        db.flush()

        # Add patient assignments
        if session_data.patient_ids:
            for patient_id in session_data.patient_ids:
                patient = db.query(Patient).filter(
                    Patient.id == patient_id,
                    Patient.user_id == current_user.id
                ).first()
                if patient:
                    assignment = SessionPatient(
                        session_id=session_log.id,
                        patient_id=patient_id
                    )
                    db.add(assignment)

        created_count += 1

    db.commit()
    invalidate_progress_caches(current_user.id)

    return {
        "message": f"Recurring session series created with {created_count} sessions",
        "series_id": series.id,
        "sessions_created": created_count
    }


@router.post("/generate-recurring")
async def generate_recurring_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Generate sessions from recurring series that haven't been created yet"""
    from datetime import date, timedelta

    from dateutil.rrule import rrulestr

    # Get TO_BE_CONFIRMED status
    to_be_confirmed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "TO_BE_CONFIRMED"
    ).first()
    if not to_be_confirmed_status:
        to_be_confirmed_status = db.query(SessionStatus).filter(
            SessionStatus.code == "PLANNED"
        ).first()

    # Get all active series
    series_list = db.query(SessionSeries).filter(
        SessionSeries.user_id == current_user.id
    ).all()

    created_count = 0
    today = date.today()
    end_date = today + timedelta(days=365)  # Generate up to 1 year ahead

    for series in series_list:
        try:
            rule = rrulestr(series.rrule)
            # Get dates from today to end_date
            future_dates = [d.date() for d in rule if d.date() >= today and d.date() <= end_date]

            for session_date in future_dates:
                # Check if session already exists
                existing = db.query(SessionLog).filter(
                    SessionLog.user_id == current_user.id,
                    SessionLog.date == session_date,
                    SessionLog.session_type_id == series.session_type_id,
                    SessionLog.session_series_id == series.id
                ).first()

                if existing:
                    continue

                # Create session
                session_log = SessionLog(
                    user_id=current_user.id,
                    session_type_id=series.session_type_id,
                    session_status_id=to_be_confirmed_status.id,
                    date=session_date,
                    duration_hours=series.duration_hours,
                    session_series_id=series.id
                )
                db.add(session_log)
                created_count += 1
        except Exception as e:
            print(f"Error processing series {series.id}: {e}")
            continue

    db.commit()
    invalidate_progress_caches(current_user.id)

    return {
        "message": f"Generated {created_count} sessions from recurring series",
        "sessions_created": created_count
    }


@router.post("/transition-past-planned")
async def transition_past_planned_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Transition past PLANNED sessions to TO_BE_CONFIRMED status"""
    from datetime import date

    # Get PLANNED and TO_BE_CONFIRMED statuses
    planned_status = db.query(SessionStatus).filter(
        SessionStatus.code == "PLANNED"
    ).first()
    to_be_confirmed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "TO_BE_CONFIRMED"
    ).first()

    if not planned_status or not to_be_confirmed_status:
        return {"message": "Required statuses not found", "transitioned_count": 0}

    today = date.today()

    # Find all PLANNED sessions in the past
    past_planned_sessions = db.query(SessionLog).filter(
        SessionLog.user_id == current_user.id,
        SessionLog.session_status_id == planned_status.id,
        SessionLog.date < today
    ).all()

    transitioned_count = 0
    for session in past_planned_sessions:
        session.session_status_id = to_be_confirmed_status.id
        transitioned_count += 1

    db.commit()

    if transitioned_count > 0:
        invalidate_progress_caches(current_user.id)

    return {
        "message": f"Transitioned {transitioned_count} past planned sessions to 'Zu Bestätigen'",
        "transitioned_count": transitioned_count
    }
@router.post("/preview-import")
async def preview_session_import(
    import_request: dict[str, str],
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Parse raw text and return preview of import data"""
    from app.services.import_service import parse_import_text, prepare_import_preview

    raw_text = import_request.get("text", "")
    parsed_data = parse_import_text(raw_text)

    if "error" in parsed_data:
        raise HTTPException(status_code=400, detail=parsed_data["error"])

    preview = prepare_import_preview(parsed_data, current_user.id, db)
    return preview


@router.post("/import")
async def execute_session_import(
    import_data: dict[str, Any],
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Execute import of sessions"""
    from app.services.import_service import execute_import

    import_type = import_data.get("import_type")
    rows = import_data.get("rows", [])

    if not rows:
        return {"created_sessions": 0, "created_patients": 0}

    result = execute_import(rows, current_user.id, db)

    invalidate_progress_caches(current_user.id)

    return result
