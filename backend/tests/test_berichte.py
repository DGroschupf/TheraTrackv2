"""Tests for the Berichte (clinical reports) API and the dashboard reminders."""
import datetime

import pytest
from app.db.model.model import (
    EducationSettings,
    PatientAntrag,
    PatientBericht,
    SessionLog,
    SessionPatient,
    SessionStatus,
    SessionType,
)


@pytest.fixture()
def client(db, user):
    import app.api.dependencies as deps
    from app.api import antraege as antraege_api
    from app.api import berichte as berichte_api
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(berichte_api.router, prefix="/api/berichte")
    app.include_router(antraege_api.router, prefix="/api/antraege")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app)


def _completed_status(db):
    st = SessionStatus(name="Abgeschlossen", code="COMPLETED")
    db.add(st)
    db.flush()
    return st


def _therapy_type(db):
    t = SessionType(name="Einzel-Therapie", code="EINZEL_THERAPIE")
    db.add(t)
    db.flush()
    return t


# --------------------------------------------------------------------------
# CRUD + types
# --------------------------------------------------------------------------

def test_bericht_types_endpoint(client):
    r = client.get("/api/berichte/types")
    assert r.status_code == 200
    codes = {t["code"] for t in r.json()}
    assert {"GUTACHTER_UEBUNG", "ABSCHLUSS", "FALL", "GROSSER_FALL"} <= codes
    grosser = next(t for t in r.json() if t["code"] == "GROSSER_FALL")
    assert grosser["multi_patient"] is True
    uebung = next(t for t in r.json() if t["code"] == "GUTACHTER_UEBUNG")
    assert uebung["needs_supervisor"] is True


def test_bericht_crud(client, db, user):
    from app.db.model.model import Patient
    p = Patient(user_id=user.id, pseudonym="P-A")
    db.add(p)
    db.commit()

    created = client.post("/api/berichte/", json={
        "patient_id": p.id, "bericht_type": "FALL", "status": "DRAFT",
    }).json()
    assert created["bericht_type"] == "FALL"
    bid = created["id"]

    upd = client.put(f"/api/berichte/{bid}", json={"bericht_text": "<p>Verlauf</p>", "status": "DONE"}).json()
    assert upd["bericht_text"] == "<p>Verlauf</p>"
    assert upd["status"] == "DONE"

    listed = client.get("/api/berichte/", params={"patient_id": p.id}).json()
    assert len(listed) == 1

    assert client.delete(f"/api/berichte/{bid}").status_code == 200
    assert client.get("/api/berichte/", params={"patient_id": p.id}).json() == []


def test_grosser_fallbericht_patient_ids_roundtrip(client, db, user):
    from app.db.model.model import Patient
    ps = [Patient(user_id=user.id, pseudonym=f"P-{i}") for i in range(3)]
    db.add_all(ps)
    db.commit()
    ids = [p.id for p in ps]

    created = client.post("/api/berichte/", json={
        "bericht_type": "GROSSER_FALL", "patient_ids": ids,
    }).json()
    assert created["patient_ids"] == ids
    assert created["patient_id"] is None


# --------------------------------------------------------------------------
# Antrag type additions
# --------------------------------------------------------------------------

def test_antrag_types_include_umwandlung_and_folge(client):
    codes = {t["code"] for t in client.get("/api/antraege/types").json()}
    assert "UMWANDLUNG" in codes
    assert "FOLGE" in codes


# --------------------------------------------------------------------------
# Reminders
# --------------------------------------------------------------------------

def test_reminders_abschluss_and_fall_on_finished_therapy(client, db, user):
    from app.db.model.model import Patient
    p = Patient(user_id=user.id, pseudonym="P-Fin", therapy_status="FINISHED",
                therapy_finished_date=datetime.date(2026, 6, 1))
    db.add(p)
    db.commit()

    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "ABSCHLUSS" in kinds
    assert "FALLBERICHT" in kinds

    # Writing the Abschlussbericht clears its reminder but not the Fallbericht.
    client.post("/api/berichte/", json={"patient_id": p.id, "bericht_type": "ABSCHLUSS"})
    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "ABSCHLUSS" not in kinds
    assert "FALLBERICHT" in kinds


def test_reminders_umwandlung_when_kzt_exhausted(client, db, user):
    from app.db.model.model import Patient
    p = Patient(user_id=user.id, pseudonym="P-KZT")
    db.add(p)
    # Low KZT contingent so the threshold trips without seeding many sessions.
    db.add(EducationSettings(user_id=user.id, kzt_total_hours=3,
                             antrag_umwandlung_threshold_hours=3))
    db.flush()
    db.add(PatientAntrag(user_id=user.id, patient_id=p.id, antrag_type="KZT2",
                         session_count=12, status="GRANTED", is_active=True))
    db.commit()

    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "UMWANDLUNG" in kinds

    # Once an LZT antrag is in progress, the Umwandlung reminder stops.
    db.add(PatientAntrag(user_id=user.id, patient_id=p.id, antrag_type="LZT",
                         session_count=60, status="DRAFT", is_active=True))
    db.commit()
    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "UMWANDLUNG" not in kinds


def test_reminders_uebungsbericht_after_probatorik(client, db, user):
    from app.db.model.model import Patient
    p = Patient(user_id=user.id, pseudonym="P-Prob")
    db.add(p)
    st = _completed_status(db)
    tt = _therapy_type(db)
    # A completed Probatorik EPM session + a KZT1 antrag → Übungsbericht is due.
    s = SessionLog(user_id=user.id, session_type_id=tt.id, session_status_id=st.id,
                   date=datetime.date(2026, 2, 1), duration_hours=1.0, epm="P1")
    db.add(s)
    db.flush()
    db.add(SessionPatient(session_id=s.id, patient_id=p.id))
    db.add(PatientAntrag(user_id=user.id, patient_id=p.id, antrag_type="KZT1",
                         session_count=12, status="DRAFT", is_active=True))
    db.commit()

    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "UEBUNGSBERICHT" in kinds

    # Once the Übungsbericht exists, the reminder disappears.
    client.post("/api/berichte/", json={"patient_id": p.id, "bericht_type": "GUTACHTER_UEBUNG"})
    kinds = {r["kind"] for r in client.get("/api/berichte/reminders/all").json()["reminders"]
             if r["patient_id"] == p.id}
    assert "UEBUNGSBERICHT" not in kinds
