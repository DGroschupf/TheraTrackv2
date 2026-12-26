"""Shared pytest fixtures for the TheraTrack backend tests.

Runs against an in-memory SQLite database (StaticPool so the connection is
shared across threads) with FastAPI dependency overrides for auth. No network,
no real Postgres, no API keys.
"""
import sys
import types

# `python-jose` pulls in `cryptography`, whose Rust binding fails to load in some
# sandboxes. Auth is overridden in every test, so a lightweight stub is enough
# when the real import is unavailable (in CI with a working binding this is a
# no-op — the real module imports fine and the stub is never installed).
try:  # pragma: no cover - environment dependent
    import jose  # noqa: F401
except Exception:  # noqa: BLE001
    _jose = types.ModuleType("jose")
    _jose.JWTError = type("JWTError", (Exception,), {})
    _jose.jwt = types.SimpleNamespace(decode=lambda *a, **k: {}, encode=lambda *a, **k: "")
    sys.modules["jose"] = _jose

import datetime  # noqa: E402

import pytest  # noqa: E402
from app.db.model.model import (  # noqa: E402
    DeclarativeBase,
    Patient,
    SessionLog,
    SessionPatient,
    SessionStatus,
    SessionType,
    User,
)
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402


@pytest.fixture()
def db():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    DeclarativeBase.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


@pytest.fixture()
def user(db):
    u = User(username="tester", email="tester@example.com", hashed_password="x")
    db.add(u)
    db.commit()
    return u


@pytest.fixture()
def seed(db, user):
    """A small but realistic corpus: two patients, session types/statuses, and a
    supervision preceded by therapy sessions."""
    ns = types.SimpleNamespace(user=user)
    p1 = Patient(user_id=user.id, pseudonym="P-A", therapy_hours_planned=24)
    p2 = Patient(user_id=user.id, pseudonym="P-B")
    db.add_all([p1, p2])
    db.flush()
    t_sup = SessionType(name="Einzel-Supervision", code="EINZEL_SUPERVISION")
    t_ther = SessionType(name="Einzel-Therapie", code="EINZEL_THERAPIE")
    t_grp = SessionType(name="Gruppen-Therapie", code="GRUPPEN_THERAPIE")
    st_done = SessionStatus(name="Abgeschlossen", code="COMPLETED")
    st_plan = SessionStatus(name="Geplant", code="PLANNED")
    db.add_all([t_sup, t_ther, t_grp, st_done, st_plan])
    db.flush()

    def mk(type_id, d, pid, status_id, dur=1.0):
        s = SessionLog(user_id=user.id, session_type_id=type_id, session_status_id=status_id,
                       date=d, duration_hours=dur)
        db.add(s)
        db.flush()
        db.add(SessionPatient(session_id=s.id, patient_id=pid))
        db.flush()
        return s

    ns.p1, ns.p2 = p1, p2
    ns.t_sup, ns.t_ther, ns.t_grp = t_sup, t_ther, t_grp
    ns.st_done, ns.st_plan = st_done, st_plan
    ns.old_sup = mk(t_sup.id, datetime.date(2026, 1, 1), p1.id, st_done.id)
    ns.therapy = [mk(t_ther.id, datetime.date(2026, m, 1), p1.id, st_done.id) for m in (2, 3, 4, 5)]
    ns.target = mk(t_sup.id, datetime.date(2026, 6, 1), p1.id, st_plan.id)
    db.commit()
    return ns


@pytest.fixture()
def api_client(db, user):
    """A TestClient over the supervisors + supervision routers with auth overridden."""
    import app.api.dependencies as deps
    from app.api import supervision as supv_api
    from app.api import supervisors as sup_api
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(sup_api.router, prefix="/api/supervisors")
    app.include_router(supv_api.router, prefix="/api/supervision")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app)


@pytest.fixture()
def ollama_backend(monkeypatch):
    """Force the Ollama backend for tests that cover Ollama-only behaviour.

    keep_alive residency and on-demand pulls exist only there; MLX (the default
    on an Apple Silicon dev machine) has neither, so without this the same tests
    would pass or fail depending on the host they run on.
    """
    from app.services import ai_service, local_backend

    monkeypatch.setattr(local_backend, "BACKEND", local_backend.OLLAMA)
    monkeypatch.setattr(local_backend, "IS_MLX", False)
    monkeypatch.setattr(local_backend, "MANAGES_RESIDENCY", True)
    monkeypatch.setattr(local_backend, "CAN_PULL", True)
    monkeypatch.setattr(
        local_backend, "NATIVE_CHAT_URL", "http://localhost:11434/api/chat"
    )
    monkeypatch.setattr(ai_service, "OLLAMA_NATIVE_URL", local_backend.NATIVE_CHAT_URL)
    return local_backend


@pytest.fixture()
def mlx_control(monkeypatch):
    """Force the MLX backend with a fake control URL, for tests covering the
    idle-unload policy in mlx_residency.py (see mlx_residency.py's own
    docstring for why MLX needs its own timer where Ollama doesn't). Resets
    the module's idle-timer state around the test so tests don't depend on
    run order or wall-clock.
    """
    import time as _time

    from app.services import local_backend, mlx_residency

    monkeypatch.setattr(local_backend, "BACKEND", local_backend.MLX)
    monkeypatch.setattr(local_backend, "IS_MLX", True)
    monkeypatch.setattr(local_backend, "MANAGES_RESIDENCY", False)
    monkeypatch.setattr(local_backend, "CAN_PULL", False)
    monkeypatch.setattr(mlx_residency, "MLX_CONTROL_URL", "http://127.0.0.1:1/control")
    monkeypatch.setattr(mlx_residency, "_running_believed", True)
    monkeypatch.setattr(mlx_residency, "_last_activity", _time.monotonic())
    return mlx_residency

