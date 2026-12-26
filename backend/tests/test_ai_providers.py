"""Cloud provider credentials: where they come from, and what leaves the API.

The desktop build has no .env, so these keys live in the database. Two things
therefore have to hold: a stored key must beat the environment (otherwise
Settings would appear to do nothing on a machine that happens to have env vars),
and a stored key must never come back out over HTTP.
"""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import app.api.dependencies as deps
# Imported at collection time on purpose: this module calls load_dotenv(), so a
# later import would repopulate the very environment variables _no_env() clears.
import app.db.connection  # noqa: F401
from app.api import ai_completion, ai_providers
from app.db.model.model import AIProviderCredential
from app.services import provider_config


@pytest.fixture(autouse=True)
def clean_cache():
    provider_config.invalidate()
    yield
    provider_config.invalidate()


@pytest.fixture()
def client(db, user, monkeypatch):
    """The settings API, with provider_config reading the same in-memory DB."""
    from contextlib import contextmanager

    @contextmanager
    def session():
        yield db

    monkeypatch.setattr("app.db.connection.get_db_session", session)

    app = FastAPI()
    app.include_router(ai_providers.router, prefix="/api/ai/providers")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app)


def _no_env(monkeypatch):
    """Start from a machine with no provider environment at all.

    Every AZURE_OPENAI_* name is cleared rather than a fixed list: the
    deployment picker discovers deployments by scanning for the
    AZURE_OPENAI_DEPLOYMENT_CHAT* prefix, so a developer's .env would otherwise
    leak into the assertions.
    """
    import os

    for var in list(os.environ):
        if var.startswith("AZURE_OPENAI_") or var in ("GOOGLE_API_KEY", "GOOGLE_MODEL",
                                                      "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"):
            monkeypatch.delenv(var, raising=False)


# ── resolution ───────────────────────────────────────────────────────────────

def test_nothing_configured_reports_unconfigured(client, monkeypatch):
    _no_env(monkeypatch)

    body = client.get("/api/ai/providers").json()
    by_name = {p["provider"]: p for p in body["providers"]}

    assert set(by_name) == {"azure", "google", "anthropic"}
    assert all(not p["configured"] for p in by_name.values())
    assert all(p["source"] == "none" for p in by_name.values())


def test_the_environment_is_used_when_nothing_is_stored(client, monkeypatch):
    """Server deployments configure providers this way and must keep working."""
    _no_env(monkeypatch)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "env-key-1234")

    assert provider_config.anthropic()["api_key"] == "env-key-1234"
    entry = next(p for p in client.get("/api/ai/providers").json()["providers"]
                 if p["provider"] == "anthropic")
    assert entry["configured"] and entry["source"] == "env"
    # Nothing was stored, so there is no masked key to show for it.
    assert entry["api_key_masked"] is None


def test_a_stored_key_beats_the_environment(client, monkeypatch):
    _no_env(monkeypatch)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "env-key-1234")

    client.put("/api/ai/providers/anthropic", json={"api_key": "stored-key-9876"})

    assert provider_config.anthropic()["api_key"] == "stored-key-9876"
    assert provider_config.source("anthropic") == "db"


def test_clearing_falls_back_to_the_environment(client, monkeypatch):
    _no_env(monkeypatch)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "env-key-1234")
    client.put("/api/ai/providers/anthropic", json={"api_key": "stored-key-9876"})

    client.delete("/api/ai/providers/anthropic")

    assert provider_config.anthropic()["api_key"] == "env-key-1234"
    assert provider_config.source("anthropic") == "env"


def test_azure_needs_both_endpoint_and_key(client, monkeypatch):
    _no_env(monkeypatch)

    client.put("/api/ai/providers/azure", json={"api_key": "k"})
    assert provider_config.azure() is None, "a key without an endpoint is not usable"

    client.put("/api/ai/providers/azure", json={"endpoint": "https://x.openai.azure.com/"})
    config = provider_config.azure()
    assert config["endpoint"] == "https://x.openai.azure.com", "trailing slash trimmed"
    assert config["api_version"] == "2024-02-01", "falls back to a working default"


# ── secret handling ──────────────────────────────────────────────────────────

def test_a_key_is_never_returned_over_http(client, monkeypatch):
    _no_env(monkeypatch)
    secret = "sk-ant-super-secret-3f9a"

    written = client.put("/api/ai/providers/anthropic", json={"api_key": secret}).json()
    listed = client.get("/api/ai/providers").text

    assert secret not in str(written)
    assert secret not in listed
    assert written["api_key_masked"] == "••••3f9a"


def test_saving_other_fields_keeps_the_stored_key(client, monkeypatch):
    """Editing the endpoint must not force the user to re-type the secret."""
    _no_env(monkeypatch)
    client.put("/api/ai/providers/azure",
               json={"api_key": "secret-abcd", "endpoint": "https://a.example.com"})

    client.put("/api/ai/providers/azure", json={"endpoint": "https://b.example.com"})

    config = provider_config.azure()
    assert config["api_key"] == "secret-abcd"
    assert config["endpoint"] == "https://b.example.com"


def test_an_explicit_empty_key_clears_it(client, monkeypatch):
    _no_env(monkeypatch)
    client.put("/api/ai/providers/google", json={"api_key": "secret-abcd"})

    client.put("/api/ai/providers/google", json={"api_key": ""})

    assert provider_config.google() is None


def test_unknown_providers_are_rejected(client):
    assert client.put("/api/ai/providers/openai", json={"api_key": "x"}).status_code == 404


def test_only_a_providers_own_fields_are_stored(client, db, monkeypatch):
    """Anthropic has no endpoint; sending one must not quietly persist."""
    _no_env(monkeypatch)

    client.put("/api/ai/providers/anthropic",
               json={"api_key": "k", "endpoint": "https://nope.example.com"})

    row = db.query(AIProviderCredential).filter_by(provider="anthropic").one()
    assert row.endpoint is None


# ── behaviour of the consumers ───────────────────────────────────────────────

def test_azure_deployment_list_includes_stored_extras(client, monkeypatch):
    _no_env(monkeypatch)

    client.put("/api/ai/providers/azure", json={
        "api_key": "k",
        "endpoint": "https://x.openai.azure.com",
        "deployment": "gpt-main",
        "extra_deployments": "gpt-mini, gpt-nano",
    })

    assert ai_completion.get_available_azure_deployments() == ["gpt-main", "gpt-mini", "gpt-nano"]


def test_anthropic_default_model_follows_settings(client, monkeypatch):
    _no_env(monkeypatch)
    from app.services import anthropic_service

    assert not anthropic_service.is_configured()

    client.put("/api/ai/providers/anthropic", json={"api_key": "k", "model": "claude-sonnet-5"})

    assert anthropic_service.is_configured()
    assert anthropic_service.default_model() == "claude-sonnet-5"


def test_reading_settings_survives_the_session_closing(db, monkeypatch):
    """Regression: provider_config used to return the ORM row itself.

    Its session is opened and closed inside the call, so the instance came back
    detached and touching any column raised DetachedInstanceError — which only
    showed up against a real server, not against a test fixture that keeps one
    session open forever.
    """
    from sqlalchemy.orm import sessionmaker

    _no_env(monkeypatch)
    db.add(AIProviderCredential(provider="google", api_key="stored-key"))
    db.commit()

    # A session factory that really opens and closes, like the app's does.
    factory = sessionmaker(bind=db.get_bind())
    from contextlib import contextmanager

    @contextmanager
    def session():
        s = factory()
        try:
            yield s
            s.commit()
        finally:
            s.close()

    monkeypatch.setattr("app.db.connection.get_db_session", session)
    provider_config.invalidate()

    assert provider_config.google()["api_key"] == "stored-key"
    assert provider_config.source("google") == "db"


def test_a_locked_database_falls_back_instead_of_raising(monkeypatch):
    """provider_config runs on paths that may precede unlock; it must not 500."""
    _no_env(monkeypatch)
    monkeypatch.setenv("GOOGLE_API_KEY", "env-key")
    from app.db.connection import DatabaseLocked

    def locked():
        raise DatabaseLocked("locked")

    monkeypatch.setattr("app.db.connection.get_db_session", locked)
    provider_config.invalidate()

    assert provider_config.google()["api_key"] == "env-key"
