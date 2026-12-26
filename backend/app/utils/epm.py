"""EPM (Einzelpsychotherapie) code progression + billing-code derivation.

Mirrors the frontend's `epm.ts` rules. Shared by the assistant tools and the
calendar-classification endpoint, so it lives in a leaf module to keep both
importers free of circular dependencies.
"""
import re

from sqlalchemy.orm import Session

from app.db.model.model import SessionLog, SessionPatient


def next_epm(last: str | None) -> str | None:
    """P1→P2→…→P5→T1→T2→… (same logic as the frontend nextEpm)."""
    if not last:
        return "P1"
    m = re.match(r"^([PT])(\d{1,2})$", last.strip().upper())
    if not m:
        return None
    letter, num = m.group(1), int(m.group(2))
    if letter == "P":
        return "T1" if num >= 5 else f"P{num + 1}"
    return f"T{num + 1}"


def billing_code_for_epm(epm: str, is_g96: bool = False) -> str | None:
    """Derive billing code from an EPM code (same rules as the frontend)."""
    upper = epm.upper()
    if upper.startswith("P"):
        return "35151" if upper in ("P1", "P2") else "35150"
    if upper.startswith("T"):
        if is_g96:
            return "35425"
        try:
            num = int(upper[1:])
        except ValueError:
            return None
        if 1 <= num <= 12:
            return "35421"
        if 13 <= num <= 24:
            return "35422"
        return "35425"
    return None


# Antrag-phase → (EPM letter, offset, phase slot count or None = open-ended).
# Fixed by the EBM billing rules (KZT1/KZT2 each run 12 sessions), independent
# of any one patient's actual history — so this stays plain arithmetic, never
# something an LLM is asked to compute.
_ANTRAG_PHASE_OFFSETS: dict[str, tuple[str, int, int | None]] = {
    "PROBATORIK": ("P", 0, 6),
    "KZT1": ("T", 0, 12),
    "KZT2": ("T", 12, 12),
    "LZT": ("T", 24, None),
}


def epm_from_antrag_phase(antrag_type: str | None, phase_session_no: int | None) -> str | None:
    """Canonical EPM code from an antrag-phase + in-phase session number, e.g.
    ("KZT1", 4) -> "T4", ("KZT2", 4) -> "T16", ("LZT", 4) -> "T28".

    Rule (Probatorik P1-P6, KZT1 T1-T12, KZT2 T13-T24, LZT T25+) is a fixed
    billing-cycle offset, not derived from a specific patient's session
    history. Returns None for an unknown antrag_type, a missing/non-positive
    phase_session_no, or a phase_session_no beyond that phase's slot count.
    """
    if phase_session_no is None or phase_session_no < 1:
        return None
    cfg = _ANTRAG_PHASE_OFFSETS.get((antrag_type or "").strip().upper().replace(" ", ""))
    if not cfg:
        return None
    letter, offset, max_no = cfg
    if max_no is not None and phase_session_no > max_no:
        return None
    return f"{letter}{offset + phase_session_no}"


def epm_from_session_no(session_no: int | None) -> str | None:
    """Cumulative "Sitzung Nr." -> canonical EPM code, using the fixed
    Probatorik(1-6)+Therapie(7+) cadence: 1-6 -> P1-P6, 7+ -> T1, T2, ...
    Same fixed-cadence assumption as epm_from_antrag_phase, for headers that
    carry a plain running number instead of an antrag-phase code (e.g.
    "Sitzung Nr.: 2" -> "P2", "Sitzung Nr.: 7" -> "T1")."""
    if session_no is None or session_no < 1:
        return None
    if session_no <= 6:
        return f"P{session_no}"
    return f"T{session_no - 6}"


def compute_patient_next_epm(
    db: Session, user_id: int, patient_id: int
) -> str | None:
    """Look up the latest EPM-bearing session for a patient and return the next EPM."""
    rows = (
        db.query(SessionLog)
        .join(SessionPatient)
        .filter(
            SessionLog.user_id == user_id,
            SessionPatient.patient_id == patient_id,
            SessionLog.epm.isnot(None),
            SessionLog.epm != "",
        )
        .order_by(SessionLog.date.desc())
        .limit(1)
        .all()
    )
    if not rows:
        return "P1"
    last_epm = rows[0].epm
    if not last_epm or not re.match(r"^[PT]\d{1,2}$", last_epm.strip(), re.IGNORECASE):
        return "P1"
    return next_epm(last_epm)
