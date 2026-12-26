import csv
import io
from datetime import date, datetime
from typing import Any

from sqlalchemy.orm import Session

from app.db.model.model import (
    BillingCode,
    EducationSettings,
    Patient,
    SessionLog,
    SessionPatient,
    SessionStatus,
    SessionType,
)

_DATE_FORMATS = ("%d.%m.%Y", "%d.%m.%y", "%Y-%m-%d", "%d/%m/%Y", "%d/%m/%y")


def _parse_date(date_str: str):
    """Parse a date string, trying common German + ISO formats."""
    s = (date_str or "").strip()
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"Unsupported date format: '{date_str}'")

def parse_import_text(text: str) -> dict[str, Any]:
    """
    Parse raw text pasted from Excel.
    Auto-detects format: Therapy or Supervision.
    """
    if not text or not text.strip():
        return {"error": "Empty text"}

    lines = text.strip().split('\n')
    if not lines:
        return {"error": "Empty text"}

    # Detect header
    header_line = lines[0].lower()

    # Check for Supervision format
    if "supervision" in header_line and "datum" in header_line:
        return _parse_supervision(lines)

    # Check for Therapy format
    # Example: "Name", "ZQ", "Datum", "Anz. Therapie-stunden", "EBM"
    if ("name" in header_line or "pseudonym" in header_line) and "datum" in header_line:
        return _parse_therapy(lines)

    return {"error": "Format could not be detected. Header must contain 'Supervision' and 'Datum' OR 'Name' and 'Datum'."}


def _parse_therapy(lines: list[str]) -> dict[str, Any]:
    """Parse therapy sessions (one patient per row)"""
    reader = csv.DictReader(io.StringIO('\n'.join(lines)), delimiter='\t')

    parsed_rows = []
    errors = []

    for i, row in enumerate(reader):
        try:
            # Flexible key mapping
            keys = {k.lower(): k for k in row.keys() if k}

            # Name/Pseudonym
            name_key = next((k for k in keys if 'name' in k or 'patient' in k or 'pseudonym' in k), None)
            pseudonym = row[keys[name_key]].strip() if name_key and row[keys[name_key]] else None

            # Date
            date_key = next((k for k in keys if 'datum' in k), None)
            date_str = row[keys[date_key]].strip() if date_key and row[keys[date_key]] else None

            # Duration
            duration_key = next((k for k in keys if 'stunden' in k or 'dauer' in k or 'anz' in k), None)
            duration_str = row[keys[duration_key]].strip() if duration_key and row[keys[duration_key]] else "1"

            # EBM / EPM
            ebm_key = next((k for k in keys if 'ebm' in k or 'epm' in k), None)
            ebm_code = row[keys[ebm_key]].strip() if ebm_key and row[keys[ebm_key]] else ""

            if not pseudonym or not date_str:
                continue

            # Parse date
            try:
                date_obj = _parse_date(date_str)
            except ValueError as ve:
                errors.append(f"Row {i+2}: {ve}")
                continue

            # Parse duration
            try:
                duration_hours = float(duration_str.replace(',', '.'))
            except ValueError:
                duration_hours = 1.0

            parsed_rows.append({
                "type": "THERAPY",
                "pseudonym": pseudonym,
                "date": date_obj,
                "duration_hours": duration_hours,
                "epm": ebm_code,
                "original_row": dict(row)
            })

        except Exception as e:
            errors.append(f"Row {i+2}: Error parsing ({str(e)})")

    return {
        "type": "THERAPY",
        "data": parsed_rows,
        "errors": errors
    }


def _parse_supervision(lines: list[str]) -> dict[str, Any]:
    """Parse supervision sessions (multiple patients possible)"""
    reader = csv.DictReader(io.StringIO('\n'.join(lines)), delimiter='\t')

    parsed_rows = []
    errors = []

    for i, row in enumerate(reader):
        try:
            keys = {k.lower(): k for k in row.keys() if k}

            # Supervision Type
            type_key = next((k for k in keys if 'supervision' in k), None)
            sup_type_str = row[keys[type_key]].strip() if type_key and row[keys[type_key]] else ""

            # Date
            date_key = next((k for k in keys if 'datum' in k), None)
            date_str = row[keys[date_key]].strip() if date_key and row[keys[date_key]] else None

            # Duration (Einheiten)
            units_key = next((k for k in keys if 'einheiten' in k or 'dauer' in k), None)
            units_str = row[keys[units_key]].strip() if units_key and row[keys[units_key]] else "1"

            # Extract patient names
            patient_names = []
            for k, v in row.items():
                if k and 'name' in k.lower() and v and v.strip():
                    patient_names.append(v.strip())

            if not date_str:
                continue

            # Parse date
            try:
                date_obj = _parse_date(date_str)
            except ValueError as ve:
                errors.append(f"Row {i+2}: {ve}")
                continue

            try:
                duration_val = float(units_str.replace(',', '.'))
            except ValueError:
                duration_val = 1.0

            # Map supervision type
            if 'einzel' in sup_type_str.lower():
                session_type = "Einzel-Supervision"
            elif 'gruppe' in sup_type_str.lower():
                session_type = "Gruppen-Supervision"
            else:
                session_type = "Einzel-Supervision"

            parsed_rows.append({
                "type": "SUPERVISION",
                "session_type_name": session_type,
                "date": date_obj,
                "duration_hours": duration_val,
                "patient_pseudonyms": patient_names,
                "original_row": dict(row)
            })

        except Exception as e:
            errors.append(f"Row {i+2}: Error parsing ({str(e)})")

    return {
        "type": "SUPERVISION",
        "data": parsed_rows,
        "errors": errors
    }


def prepare_import_preview(data: dict[str, Any], user_id: int, db: Session) -> dict[str, Any]:
    """
    Take parsed data, validate against DB (existing patients, duplicates),
    calculate Billing Codes / Financials, and return a preview for the UI.
    """
    if "error" in data:
        return data

    import_type = data.get("type")
    rows = data.get("data", [])

    # Pre-fetch relevant data
    existing_patients = db.query(Patient).filter(Patient.user_id == user_id).all()
    patient_map = {p.pseudonym: p for p in existing_patients}

    # Session Types
    st_einzel = db.query(SessionType).filter(SessionType.name == "Einzel-Therapie").first()
    st_sup_einzel = db.query(SessionType).filter(SessionType.name == "Einzel-Supervision").first()
    st_sup_group = db.query(SessionType).filter(SessionType.name == "Gruppen-Supervision").first()

    # Valid billing codes for validation
    valid_billing_codes = {bc.code for bc in db.query(BillingCode).all()}

    # Settings
    settings = db.query(EducationSettings).filter(EducationSettings.user_id == user_id).first()

    preview_rows = []

    for row in rows:
        preview_item = {
            "date": row["date"].strftime("%Y-%m-%d"),
            "duration_hours": row["duration_hours"],
            "notes": row.get("epm") or "",
            "status": "VALID",
            "messages": []
        }

        # 1. Resolve Patients
        if import_type == "THERAPY":
            pseudonym = row["pseudonym"]
            if pseudonym in patient_map:
                preview_item["patient_ids"] = [patient_map[pseudonym].id]
                preview_item["patient_names"] = [pseudonym]
                preview_item["new_patients"] = []
            else:
                preview_item["patient_ids"] = []
                preview_item["patient_names"] = [pseudonym]
                preview_item["new_patients"] = [pseudonym]
                preview_item["messages"].append(f"Patient '{pseudonym}' wird neu angelegt.")
                preview_item["status"] = "WARNING"

            # Session Type
            preview_item["session_type_id"] = st_einzel.id if st_einzel else None
            preview_item["session_type_name"] = "Einzel-Therapie"

            # EBM Logic
            ebm_code = row.get("epm", "")
            billing_code = _map_ebm_to_billing(ebm_code)
            if billing_code and valid_billing_codes and billing_code not in valid_billing_codes:
                preview_item["messages"].append(
                    f"Abrechnungscode '{billing_code}' nicht in Stammdaten – wird trotzdem importiert."
                )
                if preview_item["status"] == "VALID":
                    preview_item["status"] = "WARNING"
            if ebm_code and billing_code is None:
                preview_item["messages"].append(
                    f"EBM-Code '{ebm_code}' konnte keinem Abrechnungscode zugeordnet werden."
                )
                if preview_item["status"] == "VALID":
                    preview_item["status"] = "WARNING"
            preview_item["billing_code"] = billing_code
            preview_item["epm"] = ebm_code

            # Revenue
            if settings and settings.revenue_per_hour_private_therapy:
                preview_item["revenue_override"] = row["duration_hours"] * settings.revenue_per_hour_private_therapy
                preview_item["cost_override"] = 0.0
            else:
                preview_item["revenue_override"] = 0.0
                preview_item["cost_override"] = 0.0

        elif import_type == "SUPERVISION":
            patient_pseudonyms = row["patient_pseudonyms"]
            p_ids = []
            p_names = []
            new_p = []

            for p_name in patient_pseudonyms:
                if p_name in patient_map:
                    p_ids.append(patient_map[p_name].id)
                    p_names.append(p_name)
                else:
                    p_names.append(p_name)
                    new_p.append(p_name)

            preview_item["patient_ids"] = p_ids
            preview_item["patient_names"] = p_names
            preview_item["new_patients"] = new_p
            if new_p:
                 preview_item["messages"].append(f"Patienten werden neu angelegt: {', '.join(new_p)}")
                 preview_item["status"] = "WARNING"

            # Session Type
            target_type = st_sup_einzel if row["session_type_name"] == "Einzel-Supervision" else st_sup_group
            preview_item["session_type_id"] = target_type.id if target_type else None
            preview_item["session_type_name"] = row["session_type_name"]

            # Costs
            hourly_cost = 0.0
            if settings:
                if row["session_type_name"] == "Einzel-Supervision":
                    hourly_cost = settings.costs_single_supervision_per_hour or 0.0
                else:
                    hourly_cost = settings.costs_group_supervision_per_hour or 0.0

            preview_item["cost_override"] = row["duration_hours"] * hourly_cost
            preview_item["revenue_override"] = 0.0
            preview_item["billing_code"] = None
            preview_item["epm"] = None

        # 2. Check Duplicates
        if not preview_item["new_patients"]:
            is_dupe = _check_duplicate(db, user_id,
                                       date.fromisoformat(preview_item["date"]),
                                       preview_item["session_type_id"],
                                       preview_item["patient_ids"])
            if is_dupe:
                preview_item["messages"].append("Mögliches Duplikat")
                preview_item["status"] = "WARNING"
                preview_item["is_duplicate"] = True
            else:
                preview_item["is_duplicate"] = False
        else:
             preview_item["is_duplicate"] = False

        preview_rows.append(preview_item)

    return {
        "import_type": import_type,
        "rows": preview_rows,
        "summary": {
            "total_rows": len(preview_rows),
            "new_patients_count": sum(len(r["new_patients"]) for r in preview_rows)
        }
    }


def execute_import(preview_data: list[dict[str, Any]], user_id: int, db: Session) -> dict[str, Any]:
    """Execute import: Create patients and sessions."""
    created_sessions = 0
    created_patients = 0

    # Reload patients map
    existing_patients = db.query(Patient).filter(Patient.user_id == user_id).all()
    patient_map = {p.pseudonym: p for p in existing_patients}

    status_completed = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    status_id = status_completed.id if status_completed else 1

    for row in preview_data:
        current_patient_ids = []

        # Create missing patients
        for p_name in row.get("patient_names", []):
            if p_name in patient_map:
                current_patient_ids.append(patient_map[p_name].id)
            else:
                new_patient = Patient(user_id=user_id, pseudonym=p_name)
                db.add(new_patient)
                db.flush()
                patient_map[p_name] = new_patient
                current_patient_ids.append(new_patient.id)
                created_patients += 1

        user_notes = (row.get("notes") or "").strip()
        notes = f"Imported. {user_notes}".strip() if user_notes else "Imported."

        session = SessionLog(
            user_id=user_id,
            session_type_id=row["session_type_id"],
            session_status_id=status_id,
            date=datetime.strptime(row["date"], "%Y-%m-%d").date(),
            duration_hours=row["duration_hours"],
            notes=notes,
            cost_override=row.get("cost_override"),
            revenue_override=row.get("revenue_override"),
            billing_code=row.get("billing_code"),
            epm=row.get("epm")
        )
        db.add(session)
        db.flush()

        for pid in current_patient_ids:
            db.add(SessionPatient(session_id=session.id, patient_id=pid))

        created_sessions += 1

    db.commit()

    return {
        "created_sessions": created_sessions,
        "created_patients": created_patients
    }


def _map_ebm_to_billing(ebm_code: str) -> str | None:
    """Map EBM/EPM session codes (P1, P2, T1, T2, ...) to billing codes.

    - P1/P2 → 35151 (Sprechstunde 25 min units)
    - other P* → 35150 (Probatorische Sitzungen)
    - T1–T12 → 35421 (Kurzzeittherapie I)
    - T13–T24 → 35422 (Kurzzeittherapie II)
    - T25+ → 35425 (Langzeittherapie)
    """
    if not ebm_code:
        return None

    upper = ebm_code.strip().upper()

    if upper.startswith('P'):
        return "35151" if upper in ("P1", "P2") else "35150"

    if upper.startswith('T'):
        try:
            t_num = int(upper[1:])
        except ValueError:
            return None
        if 1 <= t_num <= 12:
            return "35421"
        if 13 <= t_num <= 24:
            return "35422"
        return "35425"

    return None

def _check_duplicate(db: Session, user_id: int, date_obj: date, type_id: int, patient_ids: list[int]) -> bool:
    """Check identity."""
    if not patient_ids: return False

    candidates = db.query(SessionLog).filter(
        SessionLog.user_id == user_id,
        SessionLog.date == date_obj,
        SessionLog.session_type_id == type_id
    ).all()

    for sess in candidates:
        sess_pids = [sp.patient_id for sp in sess.patient_assignments]
        if set(sess_pids) == set(patient_ids):
            return True

    return False
