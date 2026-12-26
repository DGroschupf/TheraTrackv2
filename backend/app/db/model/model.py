import enum

from sqlalchemy import (
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    Time,
)
from sqlalchemy.orm import declarative_base, relationship
from sqlalchemy.sql import func

DeclarativeBase = declarative_base()


# Enums
class SessionTypeEnum(str, enum.Enum):
    PT1 = "PT1"
    PT2 = "PT2"
    SUPERVISION = "SUPERVISION"
    SELBSTERFAHRUNG = "SELBSTERFAHRUNG"
    THEORY = "THEORY"
    OTHER = "OTHER"


class SessionStatusEnum(str, enum.Enum):
    PLANNED = "PLANNED"
    COMPLETED = "COMPLETED"
    CANCELLED = "CANCELLED"
    POSTPONED = "POSTPONED"


class TaxClassEnum(str, enum.Enum):
    CLASS_1 = "1"
    CLASS_2 = "2"
    CLASS_3 = "3"
    CLASS_4 = "4"
    CLASS_5 = "5"
    CLASS_6 = "6"


# User Model
class User(DeclarativeBase):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String, unique=True, index=True, nullable=False)
    name = Column(String, nullable=True)  # Full name
    email = Column(String, unique=True, index=True, nullable=False)
    hashed_password = Column(String, nullable=False)
    master_encryption_hash = Column(String)  # Hash of master password for encryption (alias for patient_encryption_password_hash)
    birth_date = Column(Date, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    # Relationships
    patients = relationship("Patient", back_populates="user", cascade="all, delete-orphan")
    sessions = relationship("SessionLog", back_populates="user", cascade="all, delete-orphan")
    education_progress = relationship("EducationProgress", back_populates="user", uselist=False, cascade="all, delete-orphan")
    education_settings = relationship("EducationSettings", back_populates="user", uselist=False, cascade="all, delete-orphan")
    education_jobs = relationship("EducationJob", back_populates="user", cascade="all, delete-orphan")
    tax_settings = relationship("TaxSettings", back_populates="user", uselist=False, cascade="all, delete-orphan")
    expenses = relationship("PrivateExpensesMonthly", back_populates="user", cascade="all, delete-orphan")
    sidejobs = relationship("Sidejob", back_populates="user", cascade="all, delete-orphan")
    credits = relationship("Credit", back_populates="user", cascade="all, delete-orphan")
    config_user_settings = relationship("ConfigUserSettings", back_populates="user", cascade="all, delete-orphan")
    user_income = relationship("UserIncome", back_populates="user", cascade="all, delete-orphan")
    chat_conversations = relationship("ChatConversation", back_populates="user", cascade="all, delete-orphan")
    supervisors = relationship("Supervisor", back_populates="user", cascade="all, delete-orphan")


# Patient Models
class PseudonymMapping(DeclarativeBase):
    __tablename__ = "pseudonym_mappings"

    id = Column(Integer, primary_key=True, index=True)
    patient_name_encrypted = Column(Text, nullable=False)  # Encrypted real name
    nonce = Column(String, nullable=False)  # Nonce for encryption
    created_at = Column(DateTime, server_default=func.now())

    patient = relationship("Patient", back_populates="pseudonym_mapping", uselist=False)


class Patient(DeclarativeBase):
    __tablename__ = "patients"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    pseudonym = Column(String, nullable=False)  # Alias for patient_pseudonym
    pseudonym_mapping_id = Column(Integer, ForeignKey("pseudonym_mappings.id"), nullable=True, unique=True)
    therapy_hours_planned = Column(Float, default=0)  # Alias for hours
    comments = Column(Text)  # Alias for comment
    # Therapy lifecycle: ACTIVE | FINISHED. Marking a therapy finished unlocks the
    # Abschluss-/Fallbericht reminders on the dashboard.
    therapy_status = Column(String, default="ACTIVE")
    therapy_finished_date = Column(Date, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="patients")
    pseudonym_mapping = relationship("PseudonymMapping", back_populates="patient", uselist=False)
    session_assignments = relationship("SessionPatient", back_populates="patient", cascade="all, delete-orphan")
    diagnosen = relationship("Diagnose", back_populates="patient", cascade="all, delete-orphan")
    antraege = relationship("PatientAntrag", back_populates="patient", cascade="all, delete-orphan")
    berichte = relationship("PatientBericht", back_populates="patient", cascade="all, delete-orphan")


class PatientAntrag(DeclarativeBase):
    __tablename__ = "patient_antraege"

    id = Column(Integer, primary_key=True, index=True)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    antrag_type = Column(String, nullable=False)  # e.g. "SPRECHSTUNDE", "PROBATORIK", "KZT1", "LZT"
    session_count = Column(Integer, nullable=False)  # Number of sessions granted
    granted_date = Column(Date, nullable=True)       # When it was granted
    status = Column(String, default="DRAFT")         # DRAFT, SUBMITTED, GRANTED, REJECTED
    notes = Column(Text, nullable=True)
    antrag_text = Column(Text, nullable=True)        # The rich-text draft of the Bericht
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    patient = relationship("Patient", back_populates="antraege")
    user = relationship("User")


class PatientBericht(DeclarativeBase):
    """A clinical report distinct from an Antrag (which requests sessions).

    Covers the training reports a therapist must produce:
      GUTACHTER_UEBUNG — Gutachterübungsbericht, practice for the real Gutachten,
                         sent to a linked supervisor.
      ABSCHLUSS        — Abschlussbericht, written when a therapy is finished.
      FALL             — Fallbericht covering one patient's whole therapy.
      GROSSER_FALL     — Großer Fallbericht covering several patients (up to 6),
                         detailed; patient_ids_json holds the covered patients.
    """
    __tablename__ = "patient_berichte"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=True)  # primary patient (null for GROSSER_FALL)
    bericht_type = Column(String, nullable=False)  # GUTACHTER_UEBUNG | ABSCHLUSS | FALL | GROSSER_FALL
    title = Column(String, nullable=True)
    bericht_text = Column(Text, nullable=True)  # rich-text draft (HTML)
    status = Column(String, default="DRAFT")    # DRAFT, IN_REVIEW, SUBMITTED, DONE
    supervisor_id = Column(Integer, ForeignKey("supervisors.id"), nullable=True)  # for GUTACHTER_UEBUNG
    source_antrag_id = Column(Integer, ForeignKey("patient_antraege.id"), nullable=True)  # Gutachten this practices for
    patient_ids_json = Column(Text, nullable=True)  # JSON list of patient ids for GROSSER_FALL
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    patient = relationship("Patient", back_populates="berichte")
    user = relationship("User")
    supervisor = relationship("Supervisor")


# Session Models
class SessionType(DeclarativeBase):
    __tablename__ = "session_types"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, unique=True, nullable=False)
    code = Column(String, unique=True, nullable=False)
    description = Column(Text)

    sessions = relationship("SessionLog", back_populates="session_type")


class SessionStatus(DeclarativeBase):
    __tablename__ = "session_statuses"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, unique=True, nullable=False)
    code = Column(String, unique=True, nullable=False)
    description = Column(Text)

    sessions = relationship("SessionLog", back_populates="session_status")


class BillingCode(DeclarativeBase):
    __tablename__ = "billing_codes"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String(50), unique=True, nullable=False)
    description = Column(Text)
    created_at = Column(DateTime, server_default=func.now())

    session_logs = relationship("SessionLog", back_populates="billing_code_ref")


class SessionLog(DeclarativeBase):
    __tablename__ = "session_logs"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    session_type_id = Column(Integer, ForeignKey("session_types.id"), nullable=False)
    session_status_id = Column(Integer, ForeignKey("session_statuses.id"), nullable=False)
    date = Column(Date, nullable=False)  # Alias for session_date
    start_time = Column(Time, nullable=True)  # Optional time-of-day for the session
    duration_hours = Column(Float, nullable=False)  # Store as hours, convert from minutes if needed
    duration_minutes = Column(Integer)  # For backward compatibility
    notes = Column(Text)
    cost_override = Column(Float)  # Alias for cost_total
    revenue_override = Column(Float)  # Alias for revenue_total
    billing_code_id = Column(Integer, ForeignKey("billing_codes.id"), nullable=True)
    billing_code = Column(String)  # String code for quick access
    epm = Column(String, nullable=True)  # EBM shorthand code (e.g., T1, P1)
    session_series_id = Column(Integer, ForeignKey("session_series.id"))
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=True)  # Deprecated, kept for backward compatibility
    supervisor_id = Column(Integer, ForeignKey("supervisors.id"), nullable=True)  # For supervision sessions
    session_notes = Column(Text, nullable=True)  # Live scratch notes taken during the session (distinct from the protocol)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="sessions")
    session_type = relationship("SessionType", back_populates="sessions")
    session_status = relationship("SessionStatus", back_populates="sessions")
    session_series = relationship("SessionSeries", back_populates="sessions")
    patient_assignments = relationship("SessionPatient", back_populates="session", cascade="all, delete-orphan")
    billing_code_ref = relationship("BillingCode", back_populates="session_logs")
    protocol = relationship("SessionProtocol", back_populates="session", uselist=False, cascade="all, delete-orphan")
    supervisor = relationship("Supervisor", back_populates="sessions", foreign_keys=[supervisor_id])
    highlights = relationship(
        "Highlight", back_populates="target_session",
        foreign_keys="Highlight.target_session_id", cascade="all, delete-orphan",
    )
    todos = relationship(
        "SupervisionTodo", back_populates="target_session",
        foreign_keys="SupervisionTodo.target_session_id", cascade="all, delete-orphan",
    )


class SessionPatient(DeclarativeBase):
    __tablename__ = "session_patients"

    id = Column(Integer, primary_key=True, index=True)
    session_id = Column(Integer, ForeignKey("session_logs.id"), nullable=False)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=False)

    session = relationship("SessionLog", back_populates="patient_assignments")
    patient = relationship("Patient", back_populates="session_assignments")


class SessionSeries(DeclarativeBase):
    __tablename__ = "session_series"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String, nullable=False)
    rrule = Column(Text)  # Recurrence rule
    session_type_id = Column(Integer, ForeignKey("session_types.id"))
    duration_hours = Column(Float, default=1.0)
    created_at = Column(DateTime, server_default=func.now())

    sessions = relationship("SessionLog", back_populates="session_series")


class PlannedSession(DeclarativeBase):
    __tablename__ = "planned_sessions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String, nullable=False)
    start_time = Column(DateTime, nullable=False)
    end_time = Column(DateTime, nullable=False)
    session_type_id = Column(Integer, ForeignKey("session_types.id"))
    patient_id = Column(Integer, ForeignKey("patients.id"))
    notes = Column(Text)
    created_at = Column(DateTime, server_default=func.now())


# Education Models
class EducationSettings(DeclarativeBase):
    __tablename__ = "education_settings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    # Required hours
    needed_hours_private_therapy = Column(Float, default=600)  # Einzel/Gruppen-Therapie
    needed_hours_seminars = Column(Float, default=600)  # Seminar-Theorie
    needed_hours_single_supervision = Column(Float, default=50)  # Einzel-Supervision
    needed_hours_group_supervision = Column(Float, default=100)  # Gruppen-Supervision
    needed_hours_self_experience = Column(Float, default=116)  # Selbsterfahrung
    needed_hours_pt1 = Column(Float, default=600)  # PT1
    needed_hours_pt2 = Column(Float, default=600)  # PT2
    # Costs per hour
    costs_single_supervision_per_hour = Column(Float, default=0)
    costs_group_supervision_per_hour = Column(Float, default=0)
    costs_self_experience_per_hour = Column(Float, default=0)
    costs_seminars_per_hour = Column(Float, default=0)
    # Revenue
    revenue_per_hour_private_therapy = Column(Float, default=100)
    # Supervision interval
    interval_supervision_per_private_therapy = Column(Float, nullable=True)  # Hours of therapy before supervision needed
    # Bericht / Antrag reminder thresholds (configurable on the dashboard reminders)
    antrag_umwandlung_threshold_hours = Column(Float, default=3)   # remind for Umwandlungsantrag when KZT remaining <= this
    antrag_folge_threshold_hours = Column(Float, default=5)        # remind for Folgeantrag when LZT remaining <= this
    kzt_total_hours = Column(Float, default=24)                    # total KZT contingent (KZT1 + KZT2)
    remind_uebungsbericht = Column(Boolean, default=True)          # remind for Gutachterübungsbericht after Probatorik
    # Base costs
    base_costs_education = Column(Float, default=0)
    paid_base_costs_education = Column(Float, default=0.0)
    # Start date
    start_date = Column(Date, nullable=False, default=func.current_date())
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="education_settings")


class EducationProgress(DeclarativeBase):
    __tablename__ = "education_progress"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    completed_hours_private_therapy = Column(Float, default=0.0)  # Einzel/Gruppen-Therapie
    completed_hours_seminars = Column(Float, default=0.0)  # Seminar-Theorie
    completed_hours_single_supervision = Column(Float, default=0.0)  # Einzel-Supervision
    completed_hours_group_supervision = Column(Float, default=0.0)  # Gruppen-Supervision
    completed_hours_self_experience = Column(Float, default=0.0)  # Selbsterfahrung
    completed_hours_pt1 = Column(Float, default=0.0)  # PT1
    completed_hours_pt2 = Column(Float, default=0.0)  # PT2
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="education_progress")


class EducationJob(DeclarativeBase):
    __tablename__ = "education_jobs"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    job_name = Column(String, nullable=False)  # Alias for name
    description = Column(Text)
    hours_per_week = Column(Float, default=0)
    hourly_rate = Column(Float, nullable=True)
    monthly_income = Column(Float, nullable=True)
    contributes_to_session_type_id = Column(Integer, ForeignKey("session_types.id"), nullable=True)  # PT1 or PT2
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="education_jobs")
    contributes_to_session_type = relationship("SessionType")


# Protocol Models
class SessionProtocol(DeclarativeBase):
    __tablename__ = "session_protocols"

    id = Column(Integer, primary_key=True, index=True)
    session_id = Column(Integer, ForeignKey("session_logs.id"), unique=True, nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    protocol_text = Column(Text)  # Alias for content
    protocol_title = Column(String, nullable=True)  # Protocol title
    audio_transcription = Column(Text, nullable=True)
    audio_file_path = Column(String, nullable=True)
    version = Column(Integer, default=1)
    raptor_indexed = Column(Boolean, default=False)
    # Cached clinical digest of this one protocol — the leaf layer of the patient
    # summary. Stale when digest_version != version, then regenerated on demand.
    digest_text = Column(Text, nullable=True)
    digest_version = Column(Integer, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    session = relationship("SessionLog", back_populates="protocol")
    user = relationship("User")
    attachments = relationship("ProtocolAttachment", back_populates="protocol", cascade="all, delete-orphan")


class ProtocolAttachment(DeclarativeBase):
    __tablename__ = "protocol_attachments"

    id = Column(Integer, primary_key=True, index=True)
    protocol_id = Column(Integer, ForeignKey("session_protocols.id"), nullable=False)
    filename = Column(String, nullable=False)
    file_path = Column(String, nullable=False)
    file_size = Column(Integer, nullable=False)  # in bytes
    mime_type = Column(String, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    # AI vision analysis of image attachments (whiteboard/notes/drawing description
    # + verbatim text). Feeds protocol summary + @attachment chat context.
    ai_description = Column(Text, nullable=True)
    ai_description_at = Column(DateTime, nullable=True)

    protocol = relationship("SessionProtocol", back_populates="attachments")


# Financial Models
class PrivateExpensesMonthly(DeclarativeBase):
    __tablename__ = "private_expenses_monthly"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    rent_costs = Column(Float, nullable=True)
    utilities_costs = Column(Float, nullable=True)
    internet_costs = Column(Float, nullable=True)
    phone_costs = Column(Float, nullable=True)
    health_insurance_costs = Column(Float, nullable=True)
    other_costs = Column(Float, nullable=True)
    rough_estimate = Column(Float, nullable=True)  # Lebenshaltung
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="expenses")


class Sidejob(DeclarativeBase):
    __tablename__ = "sidejobs"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    job_name = Column(String, nullable=False)  # Alias for name
    description = Column(Text)
    hours_per_week = Column(Float, default=0)
    hourly_rate = Column(Float, nullable=True)
    monthly_income = Column(Float, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="sidejobs")


class Credit(DeclarativeBase):
    __tablename__ = "credits"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    name = Column(String, nullable=False)
    principal = Column(Float, nullable=False)
    interest_rate = Column(Float, nullable=False)
    monthly_payment = Column(Float)
    target_runtime_months = Column(Integer)
    start_date = Column(Date, nullable=False)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="credits")


# Tax Models
class TaxSettings(DeclarativeBase):
    __tablename__ = "tax_settings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), unique=True, nullable=False)
    country_state_id = Column(Integer, ForeignKey("country_states.id"))
    tax_class_id = Column(Integer, ForeignKey("tax_classes.id"))
    health_insurance_fund_id = Column(Integer, ForeignKey("health_insurance_funds.id"))
    number_of_children = Column(Integer, default=0)
    is_in_church = Column(Boolean, default=False)  # Alias for church_tax
    is_married_jointly_assessed = Column(Boolean, default=False)
    is_rv_mandatory_self_employed = Column(Boolean, default=False)
    is_av_voluntary_self_employed = Column(Boolean, default=False)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="tax_settings")
    country_state = relationship("CountryState", back_populates="tax_settings")
    tax_class = relationship("TaxClass", back_populates="tax_settings")
    health_insurance_fund = relationship("HealthInsuranceFund", back_populates="tax_settings")
    config_user_settings = relationship("ConfigUserSettings", back_populates="tax_settings")


class CountryState(DeclarativeBase):
    __tablename__ = "country_states"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, unique=True, nullable=False)  # Alias for state_name
    code = Column(String, unique=True, nullable=False)
    is_pv_saxony_rule = Column(Boolean, default=False)  # Special PV rule for Saxony
    church_tax_rate = Column(Float, nullable=False, default=9.0)  # 8.0 or 9.0

    tax_settings = relationship("TaxSettings", back_populates="country_state")


class TaxClass(DeclarativeBase):
    __tablename__ = "tax_classes"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String, unique=True, nullable=False)  # "1", "2", "3", "4", "5", "6"
    class_name = Column(String, nullable=True)  # "I", "II", "III", etc.
    description = Column(Text)

    tax_settings = relationship("TaxSettings", back_populates="tax_class")


class HealthInsuranceFund(DeclarativeBase):
    __tablename__ = "health_insurance_funds"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, unique=True, nullable=False)  # Alias for fund_name
    supplementary_rate = Column(Float, nullable=False, default=0.0)  # Individual supplementary contribution
    contribution_rate = Column(Float, default=0.146)  # Base rate 14.6%
    is_private = Column(Boolean, default=False)

    tax_settings = relationship("TaxSettings", back_populates="health_insurance_fund")


class GlobalTaxRules(DeclarativeBase):
    __tablename__ = "global_tax_rules"

    year = Column(Integer, primary_key=True)  # Primary key, not id
    basic_tax_free_allowance = Column(Float, default=10908)  # Alias for basic_allowance
    child_allowance = Column(Float, default=0.0)  # Per child
    soli_rate = Column(Float, default=0.0055)  # Alias for solidarity_surcharge_rate
    soli_exemption_limit_single = Column(Float, default=17584)  # Alias for solidarity_surcharge_threshold
    kv_pv_contribution_ceiling = Column(Float, default=59850)  # Alias for health_insurance_ceiling
    rv_av_contribution_ceiling = Column(Float, default=87600)  # Alias for pension_insurance_ceiling
    kv_base_rate = Column(Float, default=0.146)  # Health insurance base rate
    rv_rate = Column(Float, default=0.186)  # Pension insurance rate
    av_rate = Column(Float, default=0.026)  # Unemployment insurance rate
    pv_base_rate = Column(Float, default=0.034)  # Care insurance base rate
    pv_childless_surcharge = Column(Float, default=0.006)  # Additional for childless
    pv_child_discount_rate = Column(Float, default=0.0025)  # Discount per child (2nd-5th)
    pv_employer_share_default = Column(Float, default=0.017)  # Standard employer share
    pv_employer_share_saxony = Column(Float, default=0.012)  # Saxony employer share


class ConfigUserSettings(DeclarativeBase):
    __tablename__ = "config_user_settings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    hourly_rate_private_therapy = Column(Float, nullable=False)
    hourly_rate_supervision = Column(Float, nullable=False)
    income_after_education = Column(Float, nullable=False)
    tax_settings_id = Column(Integer, ForeignKey("tax_settings.id"), nullable=False)
    therapy_modality = Column(String, nullable=True, default="VT")
    created_at = Column(DateTime, server_default=func.now())

    user = relationship("User", back_populates="config_user_settings")
    tax_settings = relationship("TaxSettings", back_populates="config_user_settings")


class UserIncome(DeclarativeBase):
    __tablename__ = "user_income"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    year = Column(Integer, nullable=False)
    employment_gross_salary = Column(Float, default=0.0)
    employment_paid_wage_tax = Column(Float, default=0.0)
    self_employment_revenue = Column(Float, default=0.0)
    self_employment_expenses = Column(Float, default=0.0)
    prepaid_income_tax = Column(Float, default=0.0)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="user_income")


# Session Recording Model
class SessionRecording(DeclarativeBase):
    __tablename__ = "session_recordings"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    session_id = Column(Integer, ForeignKey("session_logs.id"), nullable=True)
    filename = Column(String, nullable=False)
    original_filename = Column(String, nullable=True)
    media_type = Column(String, default="audio")  # "audio" | "video"
    duration_seconds = Column(Float, nullable=True)
    transcript = Column(Text, nullable=True)
    transcript_status = Column(String, default="pending")  # pending, transcribing, done, error, skipped
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User")
    session = relationship("SessionLog")


# Supervision Models
class Supervisor(DeclarativeBase):
    """A named supervisor with an hourly cost.

    Attaching a supervisor to a supervision session makes finance use this
    supervisor's cost_per_hour instead of the global education-settings rate.
    """
    __tablename__ = "supervisors"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    name = Column(String, nullable=False)
    cost_per_hour = Column(Float, default=0.0)
    notes = Column(Text, nullable=True)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="supervisors")
    sessions = relationship("SessionLog", back_populates="supervisor")


class Highlight(DeclarativeBase):
    """A marked span of source data, curated during preparation.

    Prep-scoped: a highlight belongs to exactly one target session (the therapy
    or supervision session being prepared) and points at one piece of source
    data — an audio span on a recording or a text span on a protocol.
    """
    __tablename__ = "highlights"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    target_session_id = Column(Integer, ForeignKey("session_logs.id"), nullable=False)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=True)
    source_type = Column(String, nullable=False)  # "recording" | "protocol" | "note"
    source_recording_id = Column(Integer, ForeignKey("session_recordings.id"), nullable=True)
    source_protocol_id = Column(Integer, ForeignKey("session_protocols.id"), nullable=True)
    source_session_id = Column(Integer, ForeignKey("session_logs.id"), nullable=True)  # session the source belongs to
    # Audio span (seconds)
    start_seconds = Column(Float, nullable=True)
    end_seconds = Column(Float, nullable=True)
    # Text span
    text_quote = Column(Text, nullable=True)
    char_start = Column(Integer, nullable=True)
    char_end = Column(Integer, nullable=True)
    label = Column(String, nullable=True)
    note = Column(Text, nullable=True)
    order_index = Column(Integer, default=0)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User")
    target_session = relationship("SessionLog", back_populates="highlights", foreign_keys=[target_session_id])
    patient = relationship("Patient")


class SupervisionTodo(DeclarativeBase):
    """A checklist item / agenda point for a session's preparation."""
    __tablename__ = "supervision_todos"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    target_session_id = Column(Integer, ForeignKey("session_logs.id"), nullable=False)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=True)
    text = Column(Text, nullable=False)
    done = Column(Boolean, default=False)
    order_index = Column(Integer, default=0)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User")
    target_session = relationship("SessionLog", back_populates="todos", foreign_keys=[target_session_id])


# Diagnosen Model
class Diagnose(DeclarativeBase):
    __tablename__ = "diagnosen"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=False)
    icd10_code = Column(String, nullable=True)
    title = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    severity = Column(String, nullable=True)  # e.g. "leicht", "mittelgradig", "schwer"
    date_diagnosed = Column(Date, nullable=True)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User")
    patient = relationship("Patient", back_populates="diagnosen")


class PatientSummary(DeclarativeBase):
    """AI-maintained clinical summary per patient.

    Two layers, both built from cached per-protocol digests:
      summary_text — the baseline course over the whole therapy, refolded rarely
      recent_text  — what changed in the newest protocols, refreshed every save

    source_refs_json lists the protocols the summary draws from:
      [{"protocol_id": 12, "session_date": "2026-05-02", "title": "..."}]
    """
    __tablename__ = "patient_summaries"

    id = Column(Integer, primary_key=True, index=True)
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=False, unique=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    summary_text = Column(Text, nullable=True)
    recent_text = Column(Text, nullable=True)
    source_refs_json = Column(Text, nullable=True)
    # Protocol ids the current baseline was folded from — lets us tell how many
    # new protocols landed since, and refold only when that count crosses a bound.
    baseline_refs_json = Column(Text, nullable=True)
    # Model tag the baseline was written with; a model switch invalidates it.
    model_tag = Column(String, nullable=True)
    status = Column(String, default="pending")  # pending | updating | done | error
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    patient = relationship("Patient")


# Wiki Document Model
class WikiDocument(DeclarativeBase):
    __tablename__ = "wiki_documents"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    filename = Column(String, nullable=False)
    original_filename = Column(String, nullable=True)
    title = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    file_size = Column(Integer, nullable=True)
    page_count = Column(Integer, nullable=True)
    extracted_text = Column(Text, nullable=True)
    extract_status = Column(String, default="pending")  # pending, extracting, done, error
    rag_status = Column(String, default="pending")  # pending, ingesting, done, error
    chunk_count = Column(Integer, nullable=True)
    raptor_progress = Column(String, nullable=True)  # e.g. "L1: 12/19"
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User")


# Chat Conversation Model
class ChatConversation(DeclarativeBase):
    __tablename__ = "chat_conversations"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String, nullable=False, default="Neuer Chat")
    patient_id = Column(Integer, ForeignKey("patients.id"), nullable=True)
    session_id = Column(Integer, nullable=True)
    messages_json = Column(Text, nullable=False, default="[]")
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())

    user = relationship("User", back_populates="chat_conversations")


class LLMUsageRecord(DeclarativeBase):
    """Append-only log of external-LLM token usage (one row per model call).

    Only external providers (Claude/Anthropic, Azure OpenAI, Google AI) are
    tracked — local Ollama calls are free and never recorded. Cost is an estimate
    derived from a per-model price table (see app/services/llm_usage.py)."""
    __tablename__ = "llm_usage_records"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    provider = Column(String, nullable=False, index=True)  # anthropic | azure | google
    model = Column(String, nullable=True)
    input_tokens = Column(Integer, nullable=False, default=0)
    output_tokens = Column(Integer, nullable=False, default=0)
    cost_usd = Column(Float, nullable=False, default=0.0)
    created_at = Column(DateTime, server_default=func.now(), index=True)


class AIProviderCredential(DeclarativeBase):
    """Cloud AI provider credentials, entered in Settings rather than the environment.

    The desktop build has no .env to read — shipping API keys inside an installer
    would hand them to everyone who gets a copy — so the keys live here instead,
    one row per provider, protected exactly like the rest of the row data:
    SQLCipher on the desktop, platform TDE on Azure.

    Environment variables still work: provider_config falls back to them when a
    provider has no row here, which keeps the dev checkout and the Azure
    deployment running unchanged.
    """

    __tablename__ = "ai_provider_credentials"

    id = Column(Integer, primary_key=True, index=True)
    provider = Column(String, nullable=False, unique=True, index=True)  # azure | google | anthropic
    api_key = Column(Text, nullable=True)
    # Azure only: which resource to talk to and which API surface it exposes.
    endpoint = Column(String, nullable=True)
    api_version = Column(String, nullable=True)
    deployment = Column(String, nullable=True)
    # Azure only: further selectable deployments, comma-separated.
    extra_deployments = Column(Text, nullable=True)
    # Anthropic / Google: default model when no request header overrides it.
    model = Column(String, nullable=True)
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())


class LLMUsageLimit(DeclarativeBase):
    """Per-user, per-provider usage cap for external LLMs.

    limit_type is 'none' (no cap), 'tokens' (cap total tokens) or 'money' (cap
    estimated USD cost). period bounds the rolling window the cap applies to."""
    __tablename__ = "llm_usage_limits"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    provider = Column(String, nullable=False)  # anthropic | azure | google
    limit_type = Column(String, nullable=False, default="none")  # none | tokens | money
    limit_value = Column(Float, nullable=True)
    period = Column(String, nullable=False, default="monthly")  # total | daily | weekly | monthly
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())
