from collections import defaultdict
from datetime import date

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import (
    CountryState,
    Credit,
    EducationSettings,
    HealthInsuranceFund,
    PrivateExpensesMonthly,
    SessionLog,
    SessionStatus,
    SessionType,
    Sidejob,
    TaxSettings,
    User,
)
from app.utils.tax_db_utils import calculate_user_taxes

router = APIRouter()


class TaxSettingsUpdate(BaseModel):
    country_state_id: int | None = None
    tax_class_id: int | None = None
    health_insurance_fund_id: int | None = None
    number_of_children: int | None = None
    is_in_church: bool | None = None
    is_married_jointly_assessed: bool | None = None
    is_rv_mandatory_self_employed: bool | None = None
    is_av_voluntary_self_employed: bool | None = None
    # Legacy fields
    tax_class: str | None = None
    church_tax: bool | None = None


class ExpenseUpdate(BaseModel):
    rent_costs: float | None = None
    utilities_costs: float | None = None
    internet_costs: float | None = None
    phone_costs: float | None = None
    health_insurance_costs: float | None = None
    other_costs: float | None = None
    rough_estimate: float | None = None


class SidejobCreate(BaseModel):
    job_name: str
    description: str | None = None
    hours_per_week: float
    hourly_rate: float | None = None
    monthly_income: float | None = None
    # Legacy field
    name: str | None = None


class CreditCreate(BaseModel):
    name: str
    principal: float
    interest_rate: float
    monthly_payment: float | None = None
    target_runtime_months: int | None = None
    start_date: date


@router.get("/tax-settings")
async def get_tax_settings(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get tax settings"""
    settings = db.query(TaxSettings).filter(
        TaxSettings.user_id == current_user.id
    ).first()

    if not settings:
        return None

    return {
        "country_state_id": settings.country_state_id,
        "tax_class_id": settings.tax_class_id,
        "health_insurance_fund_id": settings.health_insurance_fund_id,
        "number_of_children": settings.number_of_children,
        "is_in_church": settings.is_in_church,
        "is_married_jointly_assessed": settings.is_married_jointly_assessed,
        "is_rv_mandatory_self_employed": settings.is_rv_mandatory_self_employed,
        "is_av_voluntary_self_employed": settings.is_av_voluntary_self_employed,
        # Legacy fields
        "tax_class": settings.tax_class.code if settings.tax_class else None,
        "church_tax": settings.is_in_church
    }


@router.put("/tax-settings")
async def update_tax_settings(
    settings_update: TaxSettingsUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update tax settings"""
    settings = db.query(TaxSettings).filter(
        TaxSettings.user_id == current_user.id
    ).first()

    if not settings:
        settings = TaxSettings(user_id=current_user.id)
        db.add(settings)

    update_data = settings_update.dict(exclude_unset=True)
    # Handle legacy field mappings
    if "tax_class" in update_data and "tax_class_id" not in update_data:
        # Try to find tax class by code
        from app.db.model.model import TaxClass
        tax_class = db.query(TaxClass).filter(TaxClass.code == update_data["tax_class"]).first()
        if tax_class:
            update_data["tax_class_id"] = tax_class.id
        update_data.pop("tax_class")
    if "church_tax" in update_data and "is_in_church" not in update_data:
        update_data["is_in_church"] = update_data.pop("church_tax")

    for key, value in update_data.items():
        if hasattr(settings, key):
            setattr(settings, key, value)

    db.commit()
    db.refresh(settings)

    return {"message": "Tax settings updated"}


@router.get("/calculate-taxes")
async def calculate_taxes(
    gross_income: float,
    current_user: User = Depends(get_current_user)
):
    """Calculate taxes for given gross income"""
    result = calculate_user_taxes(current_user.id, gross_income)
    return result


@router.get("/income-summary")
async def get_income_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get income summary (all session types + side jobs)"""
    # Get COMPLETED status ID dynamically
    completed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "COMPLETED"
    ).first()

    # Get education settings for default rates
    education_settings = db.query(EducationSettings).filter(
        EducationSettings.user_id == current_user.id
    ).first()

    # Get all session types
    all_session_types = db.query(SessionType).all()
    session_type_map = {st.code: st for st in all_session_types}

    # Initialize monthly totals for each session type
    session_type_monthly_revenue = defaultdict(lambda: defaultdict(float))
    session_type_monthly_costs = defaultdict(lambda: defaultdict(float))

    if completed_status:
        # Get all completed sessions
        completed_sessions = db.query(SessionLog).filter(
            SessionLog.user_id == current_user.id,
            SessionLog.session_status_id == completed_status.id
        ).all()

        for session in completed_sessions:
            session_type = session_type_map.get(session.session_type.code) if session.session_type else None
            if not session_type:
                continue

            # Calculate revenue
            if session.revenue_override:
                session_revenue = session.revenue_override
            else:
                # Use default rates based on session type
                if session_type.code == "EINZEL_THERAPIE" or session_type.code == "GRUPPEN_THERAPIE":
                    revenue_per_hour = education_settings.revenue_per_hour_private_therapy if education_settings else 0.0
                    session_revenue = (session.duration_hours or 0) * revenue_per_hour
                else:
                    # Other session types don't generate revenue by default
                    session_revenue = 0.0

            # Calculate costs
            if session.cost_override:
                session_cost = session.cost_override
            else:
                # A supervisor attached to a supervision session overrides the
                # global per-hour rate with that supervisor's own cost.
                supervisor_rate = None
                if session.supervisor_id and session_type.code in ("EINZEL_SUPERVISION", "GRUPPEN_SUPERVISION"):
                    from app.db.model.model import Supervisor
                    supervisor = db.query(Supervisor).filter(Supervisor.id == session.supervisor_id).first()
                    if supervisor and supervisor.cost_per_hour:
                        supervisor_rate = supervisor.cost_per_hour

                # Use default rates based on session type
                if supervisor_rate is not None:
                    cost_per_hour = supervisor_rate
                elif education_settings:
                    if session_type.code == "EINZEL_SUPERVISION":
                        cost_per_hour = education_settings.costs_single_supervision_per_hour or 0.0
                    elif session_type.code == "GRUPPEN_SUPERVISION":
                        cost_per_hour = education_settings.costs_group_supervision_per_hour or 0.0
                    elif session_type.code == "SELBSTERFAHRUNG":
                        cost_per_hour = education_settings.costs_self_experience_per_hour or 0.0
                    elif session_type.code == "SEMINAR_THEORIE":
                        cost_per_hour = education_settings.costs_seminars_per_hour or 0.0
                    else:
                        cost_per_hour = 0.0
                else:
                    cost_per_hour = 0.0
                session_cost = (session.duration_hours or 0) * cost_per_hour

            # Group by year-month (YYYY-MM)
            year_month = session.date.strftime("%Y-%m")
            session_type_monthly_revenue[session_type.code][year_month] += session_revenue
            session_type_monthly_costs[session_type.code][year_month] += session_cost

    # Calculate average monthly values for each session type
    session_type_avg_revenue = {}
    session_type_avg_costs = {}

    for session_type_code, monthly_revenue in session_type_monthly_revenue.items():
        if monthly_revenue:
            session_type_avg_revenue[session_type_code] = sum(monthly_revenue.values()) / len(monthly_revenue)
        else:
            session_type_avg_revenue[session_type_code] = 0.0

    for session_type_code, monthly_costs in session_type_monthly_costs.items():
        if monthly_costs:
            session_type_avg_costs[session_type_code] = sum(monthly_costs.values()) / len(monthly_costs)
        else:
            session_type_avg_costs[session_type_code] = 0.0

    # Calculate totals
    total_therapy_income_monthly = (
        session_type_avg_revenue.get("EINZEL_THERAPIE", 0.0) +
        session_type_avg_revenue.get("GRUPPEN_THERAPIE", 0.0)
    )
    total_session_costs_monthly = sum(session_type_avg_costs.values())

    # Calculate side job income
    sidejobs = db.query(Sidejob).filter(
        Sidejob.user_id == current_user.id
    ).all()

    sidejob_income_monthly = sum(
        (sj.monthly_income or (sj.hours_per_week * (sj.hourly_rate or 0) * 4.33)) for sj in sidejobs
    )

    total_monthly = total_therapy_income_monthly + sidejob_income_monthly - total_session_costs_monthly
    total_annual = total_monthly * 12

    return {
        "therapy_income_monthly": total_therapy_income_monthly,
        "sidejob_income_monthly": sidejob_income_monthly,
        "session_costs_monthly": total_session_costs_monthly,
        "total_monthly": total_monthly,
        "total_annual": total_annual,
        "session_type_revenue": {
            code: {
                "name": session_type_map[code].name if code in session_type_map else code,
                "monthly_avg": revenue
            }
            for code, revenue in session_type_avg_revenue.items()
        },
        "session_type_costs": {
            code: {
                "name": session_type_map[code].name if code in session_type_map else code,
                "monthly_avg": costs
            }
            for code, costs in session_type_avg_costs.items()
        }
    }


@router.get("/monthly-breakdown")
async def get_monthly_breakdown(
    months: int = 12,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get income/cost broken down per calendar month (for the monthly chart)."""
    completed_status = db.query(SessionStatus).filter(
        SessionStatus.code == "COMPLETED"
    ).first()

    education_settings = db.query(EducationSettings).filter(
        EducationSettings.user_id == current_user.id
    ).first()

    all_session_types = db.query(SessionType).all()
    session_type_map = {st.code: st for st in all_session_types}

    # month_data[year_month][session_type_code] = {"revenue": x, "cost": y}
    month_data: dict[str, dict[str, dict[str, float]]] = defaultdict(
        lambda: defaultdict(lambda: {"revenue": 0.0, "cost": 0.0})
    )

    if completed_status:
        completed_sessions = db.query(SessionLog).filter(
            SessionLog.user_id == current_user.id,
            SessionLog.session_status_id == completed_status.id
        ).all()

        for session in completed_sessions:
            session_type = session_type_map.get(session.session_type.code) if session.session_type else None
            if not session_type:
                continue

            if session.revenue_override:
                session_revenue = session.revenue_override
            else:
                if session_type.code in ("EINZEL_THERAPIE", "GRUPPEN_THERAPIE"):
                    revenue_per_hour = education_settings.revenue_per_hour_private_therapy if education_settings else 0.0
                    session_revenue = (session.duration_hours or 0) * revenue_per_hour
                else:
                    session_revenue = 0.0

            if session.cost_override:
                session_cost = session.cost_override
            else:
                supervisor_rate = None
                if session.supervisor_id and session_type.code in ("EINZEL_SUPERVISION", "GRUPPEN_SUPERVISION"):
                    from app.db.model.model import Supervisor
                    supervisor = db.query(Supervisor).filter(Supervisor.id == session.supervisor_id).first()
                    if supervisor and supervisor.cost_per_hour:
                        supervisor_rate = supervisor.cost_per_hour

                if supervisor_rate is not None:
                    cost_per_hour = supervisor_rate
                elif education_settings:
                    if session_type.code == "EINZEL_SUPERVISION":
                        cost_per_hour = education_settings.costs_single_supervision_per_hour or 0.0
                    elif session_type.code == "GRUPPEN_SUPERVISION":
                        cost_per_hour = education_settings.costs_group_supervision_per_hour or 0.0
                    elif session_type.code == "SELBSTERFAHRUNG":
                        cost_per_hour = education_settings.costs_self_experience_per_hour or 0.0
                    elif session_type.code == "SEMINAR_THEORIE":
                        cost_per_hour = education_settings.costs_seminars_per_hour or 0.0
                    else:
                        cost_per_hour = 0.0
                else:
                    cost_per_hour = 0.0
                session_cost = (session.duration_hours or 0) * cost_per_hour

            year_month = session.date.strftime("%Y-%m")
            month_data[year_month][session_type.code]["revenue"] += session_revenue
            month_data[year_month][session_type.code]["cost"] += session_cost

    sidejobs = db.query(Sidejob).filter(
        Sidejob.user_id == current_user.id
    ).all()
    sidejob_income_monthly = sum(
        (sj.monthly_income or (sj.hours_per_week * (sj.hourly_rate or 0) * 4.33)) for sj in sidejobs
    )

    # Build a contiguous list of the last `months` calendar months, oldest first,
    # filling in zeros where there was no session data.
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
        types = month_data.get(key, {})

        therapy_income = sum(
            types.get(code, {}).get("revenue", 0.0) for code in ("EINZEL_THERAPIE", "GRUPPEN_THERAPIE")
        )
        session_costs = sum(t.get("cost", 0.0) for t in types.values())
        net = therapy_income + sidejob_income_monthly - session_costs

        result.append({
            "year": y,
            "month": m,
            "label": key,
            "therapy_income": therapy_income,
            "sidejob_income": sidejob_income_monthly,
            "session_costs": session_costs,
            "net": net,
            "by_type_revenue": {
                code: {
                    "name": session_type_map[code].name if code in session_type_map else code,
                    "value": vals.get("revenue", 0.0)
                }
                for code, vals in types.items() if vals.get("revenue", 0.0) > 0
            },
            "by_type_costs": {
                code: {
                    "name": session_type_map[code].name if code in session_type_map else code,
                    "value": vals.get("cost", 0.0)
                }
                for code, vals in types.items() if vals.get("cost", 0.0) > 0
            }
        })

    return {"months": result}


@router.get("/expenses")
async def get_expenses(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get monthly expenses"""
    expenses = db.query(PrivateExpensesMonthly).filter(
        PrivateExpensesMonthly.user_id == current_user.id
    ).first()

    if not expenses:
        return {
            "rent_costs": 0,
            "utilities_costs": 0,
            "internet_costs": 0,
            "phone_costs": 0,
            "health_insurance_costs": 0,
            "other_costs": 0,
            "rough_estimate": 0
        }

    return {
        "id": expenses.id,
        "rent_costs": expenses.rent_costs or 0,
        "utilities_costs": expenses.utilities_costs or 0,
        "internet_costs": expenses.internet_costs or 0,
        "phone_costs": expenses.phone_costs or 0,
        "health_insurance_costs": expenses.health_insurance_costs or 0,
        "other_costs": expenses.other_costs or 0,
        "rough_estimate": expenses.rough_estimate or 0
    }


@router.put("/expenses")
async def update_expenses(
    expense_data: ExpenseUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Update monthly expenses"""
    expenses = db.query(PrivateExpensesMonthly).filter(
        PrivateExpensesMonthly.user_id == current_user.id
    ).first()

    if not expenses:
        expenses = PrivateExpensesMonthly(user_id=current_user.id)
        db.add(expenses)

    update_data = expense_data.dict(exclude_unset=True)
    for key, value in update_data.items():
        setattr(expenses, key, value)

    db.commit()
    db.refresh(expenses)

    return {
        "id": expenses.id,
        "rent_costs": expenses.rent_costs or 0,
        "utilities_costs": expenses.utilities_costs or 0,
        "internet_costs": expenses.internet_costs or 0,
        "phone_costs": expenses.phone_costs or 0,
        "health_insurance_costs": expenses.health_insurance_costs or 0,
        "other_costs": expenses.other_costs or 0,
        "rough_estimate": expenses.rough_estimate or 0
    }


@router.get("/sidejobs")
async def get_sidejobs(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get side jobs"""
    sidejobs = db.query(Sidejob).filter(
        Sidejob.user_id == current_user.id
    ).all()

    return [{
        "id": sj.id,
        "job_name": sj.job_name,
        "description": sj.description,
        "hours_per_week": sj.hours_per_week,
        "hourly_rate": sj.hourly_rate,
        "monthly_income": sj.monthly_income,
        "name": sj.job_name  # Legacy field
    } for sj in sidejobs]


@router.post("/sidejobs")
async def create_sidejob(
    sidejob_data: SidejobCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create side job"""
    job_dict = sidejob_data.dict(exclude_unset=True)
    # Handle legacy field mapping
    if "name" in job_dict and "job_name" not in job_dict:
        job_dict["job_name"] = job_dict.pop("name")

    sidejob = Sidejob(
        user_id=current_user.id,
        **job_dict
    )
    db.add(sidejob)
    db.commit()
    db.refresh(sidejob)

    return {
        "id": sidejob.id,
        "job_name": sidejob.job_name,
        "description": sidejob.description,
        "hours_per_week": sidejob.hours_per_week,
        "hourly_rate": sidejob.hourly_rate,
        "monthly_income": sidejob.monthly_income,
        "name": sidejob.job_name  # Legacy field
    }


@router.delete("/sidejobs/{sidejob_id}")
async def delete_sidejob(
    sidejob_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Delete side job"""
    sidejob = db.query(Sidejob).filter(
        Sidejob.id == sidejob_id,
        Sidejob.user_id == current_user.id
    ).first()

    if not sidejob:
        raise HTTPException(status_code=404, detail="Side job not found")

    db.delete(sidejob)
    db.commit()

    return {"message": "Side job deleted"}


@router.get("/credits")
async def get_credits(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Get credits"""
    credits = db.query(Credit).filter(
        Credit.user_id == current_user.id
    ).all()

    return [{
        "id": c.id,
        "name": c.name,
        "principal": c.principal,
        "interest_rate": c.interest_rate,
        "monthly_payment": c.monthly_payment,
        "target_runtime_months": c.target_runtime_months,
        "start_date": c.start_date
    } for c in credits]


@router.post("/credits")
async def create_credit(
    credit_data: CreditCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Create credit"""
    credit = Credit(
        user_id=current_user.id,
        **credit_data.dict()
    )
    db.add(credit)
    db.commit()
    db.refresh(credit)

    return {
        "id": credit.id,
        "name": credit.name,
        "principal": credit.principal,
        "interest_rate": credit.interest_rate,
        "monthly_payment": credit.monthly_payment,
        "target_runtime_months": credit.target_runtime_months,
        "start_date": credit.start_date
    }


@router.get("/reference-data/states")
async def get_states(db: Session = Depends(get_db)):
    """Get German states"""
    states = db.query(CountryState).all()
    return [{"id": s.id, "name": s.name, "code": s.code} for s in states]


@router.get("/reference-data/insurance-funds")
async def get_insurance_funds(db: Session = Depends(get_db)):
    """Get health insurance funds"""
    funds = db.query(HealthInsuranceFund).all()
    return [{"id": f.id, "name": f.name, "contribution_rate": f.contribution_rate} for f in funds]
