from sqlalchemy import inspect as sa_inspect
from sqlalchemy import text

from app.db.connection import get_engine
from app.db.model.model import (
    BillingCode,
    CountryState,
    DeclarativeBase,
    GlobalTaxRules,
    HealthInsuranceFund,
    SessionStatus,
    SessionType,
    TaxClass,
)


def create_all():
    """Create all database tables"""
    engine = get_engine()
    DeclarativeBase.metadata.create_all(bind=engine)
    # Run migrations for new columns on existing tables
    _run_migrations(engine)


def ensure_db_ready():
    """Idempotently create the schema and seed reference data.

    Called after the vault is unlocked (first-run setup or login) because the
    encrypted SQLite database cannot be opened until then. Safe to call on every
    login: create_all and seed_enums are both no-ops when already applied.
    """
    create_all()
    seed_enums()


def _run_migrations(engine):
    """Add new columns to existing tables (safe to run repeatedly)"""
    inspector = sa_inspect(engine)

    # Add protocol_title + raptor_indexed to session_protocols if missing
    if inspector.has_table("session_protocols"):
        columns = [col["name"] for col in inspector.get_columns("session_protocols")]
        with engine.connect() as conn:
            if "protocol_title" not in columns:
                conn.execute(text("ALTER TABLE session_protocols ADD COLUMN protocol_title VARCHAR"))
                conn.commit()
                print("✓ Added protocol_title column to session_protocols")
            if "raptor_indexed" not in columns:
                conn.execute(text("ALTER TABLE session_protocols ADD COLUMN raptor_indexed BOOLEAN DEFAULT 0"))
                conn.commit()
                print("✓ Added raptor_indexed column to session_protocols")
            if "digest_text" not in columns:
                conn.execute(text("ALTER TABLE session_protocols ADD COLUMN digest_text TEXT"))
                conn.commit()
                print("✓ Added digest_text column to session_protocols")
            if "digest_version" not in columns:
                conn.execute(text("ALTER TABLE session_protocols ADD COLUMN digest_version INTEGER"))
                conn.commit()
                print("✓ Added digest_version column to session_protocols")

    # Add ai_description columns to protocol_attachments if missing (image analysis)
    if inspector.has_table("protocol_attachments"):
        columns = [col["name"] for col in inspector.get_columns("protocol_attachments")]
        with engine.connect() as conn:
            if "ai_description" not in columns:
                conn.execute(text("ALTER TABLE protocol_attachments ADD COLUMN ai_description TEXT"))
                conn.commit()
                print("✓ Added ai_description column to protocol_attachments")
            if "ai_description_at" not in columns:
                conn.execute(text("ALTER TABLE protocol_attachments ADD COLUMN ai_description_at DATETIME"))
                conn.commit()
                print("✓ Added ai_description_at column to protocol_attachments")

    # Add epm to session_logs if missing
    if inspector.has_table("session_logs"):
        columns = [col["name"] for col in inspector.get_columns("session_logs")]
        if "epm" not in columns:
            with engine.connect() as conn:
                conn.execute(text("ALTER TABLE session_logs ADD COLUMN epm VARCHAR"))
                conn.commit()
                print("✓ Added epm column to session_logs")

    # Add start_time to session_logs if missing
    if inspector.has_table("session_logs"):
        columns = [col["name"] for col in inspector.get_columns("session_logs")]
        if "start_time" not in columns:
            with engine.connect() as conn:
                conn.execute(text("ALTER TABLE session_logs ADD COLUMN start_time TIME"))
                conn.commit()
                print("✓ Added start_time column to session_logs")

    # Add media_type to session_recordings if missing (video feature)
    if inspector.has_table("session_recordings"):
        columns = [col["name"] for col in inspector.get_columns("session_recordings")]
        if "media_type" not in columns:
            with engine.connect() as conn:
                conn.execute(text("ALTER TABLE session_recordings ADD COLUMN media_type VARCHAR DEFAULT 'audio'"))
                conn.commit()
                print("✓ Added media_type column to session_recordings")

    # Add supervisor_id + session_notes to session_logs if missing (supervision feature)
    if inspector.has_table("session_logs"):
        columns = [col["name"] for col in inspector.get_columns("session_logs")]
        with engine.connect() as conn:
            if "supervisor_id" not in columns:
                conn.execute(text("ALTER TABLE session_logs ADD COLUMN supervisor_id INTEGER"))
                conn.commit()
                print("✓ Added supervisor_id column to session_logs")
            if "session_notes" not in columns:
                conn.execute(text("ALTER TABLE session_logs ADD COLUMN session_notes TEXT"))
                conn.commit()
                print("✓ Added session_notes column to session_logs")

    # Add rag_status + chunk_count to wiki_documents if missing
    if inspector.has_table("wiki_documents"):
        columns = [col["name"] for col in inspector.get_columns("wiki_documents")]
        with engine.connect() as conn:
            if "rag_status" not in columns:
                conn.execute(text("ALTER TABLE wiki_documents ADD COLUMN rag_status VARCHAR DEFAULT 'pending'"))
                conn.commit()
                print("✓ Added rag_status column to wiki_documents")
            if "chunk_count" not in columns:
                conn.execute(text("ALTER TABLE wiki_documents ADD COLUMN chunk_count INTEGER"))
                conn.commit()
                print("✓ Added chunk_count column to wiki_documents")
            if "raptor_progress" not in columns:
                conn.execute(text("ALTER TABLE wiki_documents ADD COLUMN raptor_progress VARCHAR"))
                conn.commit()
                print("✓ Added raptor_progress column to wiki_documents")

    # Add the two-layer summary columns to patient_summaries if missing
    if inspector.has_table("patient_summaries"):
        columns = [col["name"] for col in inspector.get_columns("patient_summaries")]
        with engine.connect() as conn:
            if "recent_text" not in columns:
                conn.execute(text("ALTER TABLE patient_summaries ADD COLUMN recent_text TEXT"))
                conn.commit()
                print("✓ Added recent_text column to patient_summaries")
            if "baseline_refs_json" not in columns:
                conn.execute(text("ALTER TABLE patient_summaries ADD COLUMN baseline_refs_json TEXT"))
                conn.commit()
                print("✓ Added baseline_refs_json column to patient_summaries")
            if "model_tag" not in columns:
                conn.execute(text("ALTER TABLE patient_summaries ADD COLUMN model_tag VARCHAR"))
                conn.commit()
                print("✓ Added model_tag column to patient_summaries")

    # Add therapy_modality to config_user_settings if missing
    if inspector.has_table("config_user_settings"):
        columns = [col["name"] for col in inspector.get_columns("config_user_settings")]
        if "therapy_modality" not in columns:
            with engine.connect() as conn:
                conn.execute(text("ALTER TABLE config_user_settings ADD COLUMN therapy_modality VARCHAR DEFAULT 'VT'"))
                conn.commit()
                print("✓ Added therapy_modality column to config_user_settings")

    # Drop the retired therapy_cadence column from patients (SQLite 3.35+)
    if inspector.has_table("patients"):
        columns = [col["name"] for col in inspector.get_columns("patients")]
        if "therapy_cadence" in columns:
            with engine.connect() as conn:
                conn.execute(text("ALTER TABLE patients DROP COLUMN therapy_cadence"))
                conn.commit()
                print("✓ Dropped therapy_cadence column from patients")

    # Add therapy lifecycle columns to patients (Abschluss-/Fallbericht reminders)
    if inspector.has_table("patients"):
        columns = [col["name"] for col in inspector.get_columns("patients")]
        with engine.connect() as conn:
            if "therapy_status" not in columns:
                conn.execute(text("ALTER TABLE patients ADD COLUMN therapy_status VARCHAR DEFAULT 'ACTIVE'"))
                conn.commit()
                print("✓ Added therapy_status column to patients")
            if "therapy_finished_date" not in columns:
                conn.execute(text("ALTER TABLE patients ADD COLUMN therapy_finished_date DATE"))
                conn.commit()
                print("✓ Added therapy_finished_date column to patients")

    # Add configurable Bericht/Antrag reminder thresholds to education_settings
    if inspector.has_table("education_settings"):
        columns = [col["name"] for col in inspector.get_columns("education_settings")]
        with engine.connect() as conn:
            if "antrag_umwandlung_threshold_hours" not in columns:
                conn.execute(text("ALTER TABLE education_settings ADD COLUMN antrag_umwandlung_threshold_hours FLOAT DEFAULT 3"))
                conn.commit()
                print("✓ Added antrag_umwandlung_threshold_hours column to education_settings")
            if "antrag_folge_threshold_hours" not in columns:
                conn.execute(text("ALTER TABLE education_settings ADD COLUMN antrag_folge_threshold_hours FLOAT DEFAULT 5"))
                conn.commit()
                print("✓ Added antrag_folge_threshold_hours column to education_settings")
            if "kzt_total_hours" not in columns:
                conn.execute(text("ALTER TABLE education_settings ADD COLUMN kzt_total_hours FLOAT DEFAULT 24"))
                conn.commit()
                print("✓ Added kzt_total_hours column to education_settings")
            if "remind_uebungsbericht" not in columns:
                conn.execute(text("ALTER TABLE education_settings ADD COLUMN remind_uebungsbericht BOOLEAN DEFAULT 1"))
                conn.commit()
                print("✓ Added remind_uebungsbericht column to education_settings")


def seed_enums():
    """Seed reference data (session types, statuses, tax data)"""
    from app.db.connection import get_db_session

    with get_db_session() as session:
        # Session Types
        session_types = [
            SessionType(name="Einzel-Therapie", code="EINZEL_THERAPIE", description="Einzel-Therapie"),
            SessionType(name="Gruppen-Therapie", code="GRUPPEN_THERAPIE", description="Gruppen-Therapie"),
            SessionType(name="Einzel-Supervision", code="EINZEL_SUPERVISION", description="Einzel-Supervision"),
            SessionType(name="Gruppen-Supervision", code="GRUPPEN_SUPERVISION", description="Gruppen-Supervision"),
            SessionType(name="Selbsterfahrung", code="SELBSTERFAHRUNG", description="Selbsterfahrung"),
            SessionType(name="Seminar-Theorie", code="SEMINAR_THEORIE", description="Seminar-Theorie"),
            SessionType(name="PT1", code="PT1", description="Praktische Tätigkeit 1"),
            SessionType(name="PT2", code="PT2", description="Praktische Tätigkeit 2"),
        ]
        for st in session_types:
            if not session.query(SessionType).filter(SessionType.code == st.code).first():
                session.add(st)

        # Session Statuses
        session_statuses = [
            SessionStatus(name="Geplant", code="PLANNED", description="Geplante Sitzung"),
            SessionStatus(name="Abgeschlossen", code="COMPLETED", description="Abgeschlossene Sitzung"),
            SessionStatus(name="Abgesagt", code="CANCELLED", description="Abgesagte Sitzung"),
            SessionStatus(name="Verschoben", code="POSTPONED", description="Verschobene Sitzung"),
            SessionStatus(name="Zu bestätigen", code="TO_BE_CONFIRMED", description="Sitzung muss bestätigt werden"),
        ]
        for ss in session_statuses:
            if not session.query(SessionStatus).filter(SessionStatus.code == ss.code).first():
                session.add(ss)

        # German States
        states = [
            CountryState(name="Baden-Württemberg", code="BW"),
            CountryState(name="Bayern", code="BY"),
            CountryState(name="Berlin", code="BE"),
            CountryState(name="Brandenburg", code="BB"),
            CountryState(name="Bremen", code="HB"),
            CountryState(name="Hamburg", code="HH"),
            CountryState(name="Hessen", code="HE"),
            CountryState(name="Mecklenburg-Vorpommern", code="MV"),
            CountryState(name="Niedersachsen", code="NI"),
            CountryState(name="Nordrhein-Westfalen", code="NW"),
            CountryState(name="Rheinland-Pfalz", code="RP"),
            CountryState(name="Saarland", code="SL"),
            CountryState(name="Sachsen", code="SN"),
            CountryState(name="Sachsen-Anhalt", code="ST"),
            CountryState(name="Schleswig-Holstein", code="SH"),
            CountryState(name="Thüringen", code="TH"),
        ]
        for state in states:
            if not session.query(CountryState).filter(CountryState.code == state.code).first():
                session.add(state)

        # Tax Classes
        tax_classes = [
            TaxClass(code="1", description="Ledig, verwitwet, geschieden"),
            TaxClass(code="2", description="Alleinerziehend"),
            TaxClass(code="3", description="Verheiratet (höheres Einkommen)"),
            TaxClass(code="4", description="Verheiratet (gleiches Einkommen)"),
            TaxClass(code="5", description="Verheiratet (niedrigeres Einkommen)"),
            TaxClass(code="6", description="Zweitjob"),
        ]
        for tc in tax_classes:
            if not session.query(TaxClass).filter(TaxClass.code == tc.code).first():
                session.add(tc)

        # Health Insurance Funds (sample)
        funds = [
            HealthInsuranceFund(name="AOK", contribution_rate=0.146),
            HealthInsuranceFund(name="TK", contribution_rate=0.146),
            HealthInsuranceFund(name="Barmer", contribution_rate=0.146),
        ]
        for fund in funds:
            if not session.query(HealthInsuranceFund).filter(HealthInsuranceFund.name == fund.name).first():
                session.add(fund)

        # Global Tax Rules for 2025
        if not session.query(GlobalTaxRules).filter(GlobalTaxRules.year == 2025).first():
            session.add(GlobalTaxRules(
                year=2025,
                basic_tax_free_allowance=10908,
                soli_exemption_limit_single=17584,
                soli_rate=0.0055,
                rv_rate=0.186,  # Total pension insurance rate (employee + employer)
                av_rate=0.026,  # Total unemployment insurance rate (employee + employer)
                kv_pv_contribution_ceiling=59850,
                rv_av_contribution_ceiling=87600,
                kv_base_rate=0.146,
                pv_base_rate=0.034,
                pv_childless_surcharge=0.006,
                pv_child_discount_rate=0.0025,
                pv_employer_share_default=0.017,
                pv_employer_share_saxony=0.012,
            ))

        # Global Tax Rules for 2026 (Grundfreibetrag adjusted; rest carried over until finalized)
        if not session.query(GlobalTaxRules).filter(GlobalTaxRules.year == 2026).first():
            session.add(GlobalTaxRules(
                year=2026,
                basic_tax_free_allowance=12096,
                soli_exemption_limit_single=19950,
                soli_rate=0.0055,
                rv_rate=0.186,
                av_rate=0.026,
                kv_pv_contribution_ceiling=66150,
                rv_av_contribution_ceiling=96600,
                kv_base_rate=0.146,
                pv_base_rate=0.034,
                pv_childless_surcharge=0.006,
                pv_child_discount_rate=0.0025,
                pv_employer_share_default=0.017,
                pv_employer_share_saxony=0.012,
            ))

        # Billing Codes (EBM/Psychotherapie)
        billing_codes = [
            BillingCode(code="35150", description="Probatorische Sitzungen: 3-4h"),
            BillingCode(code="35151", description="Psychotherapeutische Sprechstunde: 1 Code entspricht 25min"),
            BillingCode(code="35421", description="Kurzzeittherapie I: 12h"),
            BillingCode(code="35422", description="Kurzzeittherapie II: 12h"),
            BillingCode(code="35425", description="Langzeittherapie"),
        ]
        for bc in billing_codes:
            if not session.query(BillingCode).filter(BillingCode.code == bc.code).first():
                session.add(bc)

        session.commit()


if __name__ == "__main__":
    """Run database initialization when executed directly"""
    import sys
    print("Initializing database...")
    try:
        print("Creating tables...")
        create_all()
        print("✓ Tables created successfully")

        print("Seeding reference data...")
        seed_enums()
        print("✓ Reference data seeded successfully")

        print("\nDatabase initialization complete!")
    except Exception as e:
        print(f"\n✗ Error during database initialization: {e}")
        import traceback
        traceback.print_exc()
        sys.exit(1)
