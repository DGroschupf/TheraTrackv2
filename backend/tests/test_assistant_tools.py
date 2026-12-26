"""The LLM-callable assistant tools: read tools return data, propose_* tools
return a confirm-in-UI action. Exercises the executors directly against a
seeded DB (no LLM, no network)."""

import datetime

import pytest

# ai_completion pulls the AI stack; skip cleanly if optional deps are absent.
ai = pytest.importorskip("app.api.ai_completion")
from app.api.assistant_tools import ASSISTANT_TOOL_EXECUTORS
EX = ASSISTANT_TOOL_EXECUTORS

from app.db.model.model import (  # noqa: E402
    EducationProgress,
    EducationSettings,
    PatientAntrag,
    PatientSummary,
    Supervisor,
)


@pytest.fixture()
def rich(db, seed):
    """Add the rows the read tools report on."""
    u, p1 = seed.user, seed.p1
    db.add(
        PatientSummary(
            patient_id=p1.id,
            user_id=u.id,
            summary_text="Patient stabil, Angst rückläufig.",
            status="done",
        )
    )
    db.add(
        PatientAntrag(
            patient_id=p1.id,
            user_id=u.id,
            antrag_type="KZT1",
            session_count=24,
            status="GRANTED",
            is_active=True,
        )
    )
    db.add(
        EducationSettings(
            user_id=u.id,
            needed_hours_single_supervision=50,
            needed_hours_pt1=600,
            start_date=datetime.date(2026, 1, 1),
            interval_supervision_per_private_therapy=4,
        )
    )
    db.add(
        EducationProgress(
            user_id=u.id, completed_hours_single_supervision=12, completed_hours_pt1=100
        )
    )
    db.add(Supervisor(user_id=u.id, name="Dr. Klein", cost_per_hour=90))
    db.commit()
    return seed


def call(name, args, db, user):
    return EX[name](args, db, user)


def test_all_new_tools_registered():
    expected = {
        "get_patient_summary",
        "ask_wiki",
        "list_supervisions",
        "get_supervision_prep",
        "get_patients_near_limit",
        "get_patient_antraege",
        "get_education_progress",
        "check_supervision_due",
        "suggest_epm_billing_code",
        "propose_add_highlight",
        "propose_add_supervision_todo",
        "propose_draft_bericht",
        "get_agenda",
        "get_finance_summary",
        "get_quarter_billing",
        "get_supervision_highlights",
        "compare_protocols",
        "get_supervisors",
        "get_session_recordings",
        "draft_amdp_befund",
        "propose_create_diagnose",
        "propose_create_antrag",
        "propose_assign_supervisor",
        "propose_schedule_recurring",
    }
    assert expected <= set(EX)


def test_patient_summary(rich, db):
    r, _ = call("get_patient_summary", {"patient_id": rich.p1.id}, db, rich.user)
    assert r["summary"].startswith("Patient stabil")


def test_supervision_prep_window(rich, db):
    r, _ = call("get_supervision_prep", {"session_id": rich.target.id}, db, rich.user)
    assert len(r["patients"][0]["sessions"]) == 4


def test_patients_near_limit(rich, db):
    r, _ = call("get_patients_near_limit", {"threshold": 30}, db, rich.user)
    assert any(x["pseudonym"] == "P-A" for x in r["patients"])


def test_education_progress(rich, db):
    r, _ = call("get_education_progress", {}, db, rich.user)
    assert r["categories"]["einzel_supervision"]["remaining"] == 38.0


def test_check_supervision_due_ignores_planned(rich, db):
    # 4 therapy hours since the completed supervision; the future planned one must not reset it.
    r, _ = call("check_supervision_due", {}, db, rich.user)
    assert any(x["pseudonym"] == "P-A" for x in r["due"])


def test_finance_and_quarter_billing_via_sync_driver(rich, db):
    r, _ = call("get_finance_summary", {}, db, rich.user)
    assert "total_monthly" in r and "total_annual" in r
    r, _ = call("get_quarter_billing", {"year": 2026, "quarter": 1}, db, rich.user)
    assert "billing_codes" in r and "data" in r


def test_get_supervisors(rich, db):
    r, _ = call("get_supervisors", {}, db, rich.user)
    assert r["supervisors"][0]["name"] == "Dr. Klein"


def test_propose_actions_shapes(rich, db):
    u = rich.user
    _, a = call(
        "propose_add_highlight", {"session_id": rich.target.id, "label": "X"}, db, u
    )
    assert a["type"] == "add_highlight" and a["payload"]["session_id"] == rich.target.id

    _, a = call(
        "propose_create_diagnose",
        {"patient_id": rich.p1.id, "icd10_code": "F32.1", "title": "Depression"},
        db,
        u,
    )
    assert a["type"] == "create_diagnose" and a["payload"]["icd10_code"] == "F32.1"

    _, a = call(
        "propose_create_antrag",
        {"patient_id": rich.p1.id, "antrag_type": "kzt1", "session_count": 12},
        db,
        u,
    )
    assert a["type"] == "create_antrag" and a["payload"]["antrag_type"] == "KZT1"

    sup_id = call("get_supervisors", {}, db, u)[0]["supervisors"][0]["supervisor_id"]
    _, a = call(
        "propose_assign_supervisor",
        {"session_id": rich.target.id, "supervisor_id": sup_id},
        db,
        u,
    )
    assert (
        a["type"] == "assign_supervisor"
        and a["payload"]["data"]["supervisor_id"] == sup_id
    )

    _, a = call(
        "propose_schedule_recurring",
        {
            "session_type_id": rich.t_ther.id,
            "date": "2026-08-01",
            "recurrence_interval": "weekly",
            "patient_ids": [rich.p1.id],
        },
        db,
        u,
    )
    assert (
        a["type"] == "create_recurring"
        and a["payload"]["recurrence_interval"] == "weekly"
    )


def test_propose_create_antrag_rejects_bad_type(rich, db):
    r, a = call(
        "propose_create_antrag",
        {"patient_id": rich.p1.id, "antrag_type": "BOGUS", "session_count": 12},
        db,
        rich.user,
    )
    assert a is None and "error" in r
