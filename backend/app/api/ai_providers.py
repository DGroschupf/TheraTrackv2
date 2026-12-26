"""Settings API for cloud AI provider credentials.

The desktop build ships without an .env — putting API keys in an installer
would hand them to everyone who has a copy — so the keys are entered here and
stored in the (encrypted) database instead. See services/provider_config.py for
how they are resolved at call time.

Secrets travel in one direction only. A key can be written and replaced, never
read back: every response carries a masked form ("••••3f9a") that is enough to
recognise which key is stored and useless for anything else.
"""

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import AIProviderCredential, User
from app.services import provider_config

logger = logging.getLogger(__name__)

router = APIRouter()

# Which fields each provider actually uses, so the UI can render only those.
FIELDS = {
    "azure": ["api_key", "endpoint", "api_version", "deployment", "extra_deployments"],
    "google": ["api_key", "model"],
    "anthropic": ["api_key", "model"],
}


class ProviderSettings(BaseModel):
    """A settings write. Every field is optional; omitted fields stay as they are.

    `api_key` is the exception worth naming: omitting it keeps the stored key,
    while an explicit empty string clears it. Without that distinction the UI
    could not save an endpoint change without also re-typing the secret.
    """

    api_key: str | None = None
    endpoint: str | None = None
    api_version: str | None = None
    deployment: str | None = None
    extra_deployments: str | None = None
    model: str | None = None


def _require_known(provider: str) -> str:
    if provider not in FIELDS:
        raise HTTPException(status_code=404, detail=f"Unbekannter Anbieter: {provider}")
    return provider


def _view(provider: str, row: AIProviderCredential | None) -> dict:
    """Public shape for one provider — configuration without the secret."""
    config = provider_config.get(provider)
    return {
        "provider": provider,
        "fields": FIELDS[provider],
        # Whether an AI call would work right now, from either source.
        "configured": config is not None,
        # "db" (entered in Settings), "env" (server environment) or "none".
        "source": provider_config.source(provider),
        "api_key_masked": provider_config.mask(getattr(row, "api_key", None)),
        "endpoint": getattr(row, "endpoint", None) or (config or {}).get("endpoint"),
        "api_version": getattr(row, "api_version", None) or (config or {}).get("api_version"),
        "deployment": getattr(row, "deployment", None) or (config or {}).get("deployment"),
        "extra_deployments": getattr(row, "extra_deployments", None),
        "model": getattr(row, "model", None) or (config or {}).get("model"),
    }


def _rows(db: DbSession) -> dict[str, AIProviderCredential]:
    return {r.provider: r for r in db.query(AIProviderCredential).all()}


@router.get("")
async def list_providers(
    db: DbSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Configuration state of every cloud provider. Never includes a key."""
    rows = _rows(db)
    return {"providers": [_view(p, rows.get(p)) for p in provider_config.PROVIDERS]}


@router.put("/{provider}")
async def save_provider(
    provider: str,
    settings: ProviderSettings,
    db: DbSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Create or update one provider's settings."""
    _require_known(provider)

    row = (
        db.query(AIProviderCredential)
        .filter(AIProviderCredential.provider == provider)
        .one_or_none()
    )
    if row is None:
        row = AIProviderCredential(provider=provider)
        db.add(row)

    allowed = FIELDS[provider]
    for field in ("api_key", "endpoint", "api_version", "deployment", "extra_deployments", "model"):
        if field not in allowed:
            continue
        value = getattr(settings, field)
        if value is None:
            continue  # not sent → leave as is
        setattr(row, field, value.strip() or None)

    db.commit()
    provider_config.invalidate(provider)
    logger.info("AI provider settings updated: %s", provider)  # never the key itself

    db.refresh(row)
    return _view(provider, row)


@router.delete("/{provider}")
async def clear_provider(
    provider: str,
    db: DbSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Forget the stored settings. Any environment configuration takes over again."""
    _require_known(provider)

    row = (
        db.query(AIProviderCredential)
        .filter(AIProviderCredential.provider == provider)
        .one_or_none()
    )
    if row is not None:
        db.delete(row)
        db.commit()
    provider_config.invalidate(provider)
    logger.info("AI provider settings cleared: %s", provider)

    return _view(provider, None)


@router.post("/{provider}/test")
async def test_provider(
    provider: str,
    current_user: User = Depends(get_current_user),
):
    """Make the smallest real call the provider allows, and report what happened.

    Saving a key that turns out to be wrong is otherwise only discovered in the
    middle of writing a protocol, which is the worst moment to find out.
    """
    _require_known(provider)

    config = provider_config.get(provider)
    if config is None:
        return {"ok": False, "detail": "Nicht konfiguriert — bitte API-Key hinterlegen."}

    try:
        detail = await _probe(provider, config)
        return {"ok": True, "detail": detail}
    except Exception as exc:  # noqa: BLE001 - the point is to report the failure
        return {"ok": False, "detail": _explain(exc)}


async def _probe(provider: str, config: dict) -> str:
    import httpx

    if provider == "azure":
        url = (
            f"{config['endpoint']}/openai/deployments/{config['deployment']}"
            f"/chat/completions?api-version={config['api_version']}"
        )
        # A real (tiny) completion rather than a models listing: it proves the
        # deployment name is right too, and a wrong deployment is the more
        # common mistake than a wrong key.
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                url,
                headers={"api-key": config["api_key"], "Content-Type": "application/json"},
                json={"messages": [{"role": "user", "content": "ping"}], "max_completion_tokens": 32},
            )
        if resp.status_code == 400 and "max_tokens" in resp.text:
            # Reasoning models can spend the whole budget before emitting text.
            # The request was accepted, which is what this check is asking.
            return f"Verbindung zu Deployment „{config['deployment']}\" erfolgreich."
        if resp.status_code != 200:
            raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:160]}")
        return f"Verbindung zu Deployment „{config['deployment']}\" erfolgreich."

    if provider == "google":
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.get(
                "https://generativelanguage.googleapis.com/v1beta/models",
                params={"key": config["api_key"]},
            )
        if resp.status_code != 200:
            raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:160]}")
        count = len(resp.json().get("models") or [])
        return f"Verbindung erfolgreich — {count} Modelle verfügbar."

    from app.services import anthropic_service

    client = anthropic_service._get_client()
    model = anthropic_service.default_model()
    await client.messages.create(
        model=model, max_tokens=1, messages=[{"role": "user", "content": "ping"}]
    )
    return f"Verbindung erfolgreich — Modell „{model}\"."


def _explain(exc: Exception) -> str:
    """Turn a provider error into something a therapist can act on."""
    text = str(exc)
    lowered = text.lower()
    if "401" in text or "unauthenticated" in lowered or "invalid api key" in lowered or "authentication" in lowered:
        return "API-Key wurde abgelehnt. Bitte prüfen und neu eintragen."
    if "403" in text or "permission" in lowered:
        return "Zugriff verweigert — der Key hat keine Berechtigung für dieses Modell."
    if "404" in text:
        return "Endpunkt oder Deployment nicht gefunden. Bitte Adresse und Deployment-Namen prüfen."
    if "429" in text:
        return "Kontingent erschöpft oder zu viele Anfragen (429)."
    if "timeout" in lowered or "timed out" in lowered:
        return "Zeitüberschreitung — keine Antwort vom Anbieter."
    if "name or service not known" in lowered or "getaddrinfo" in lowered or "connecterror" in lowered:
        return "Keine Verbindung — Adresse nicht erreichbar oder keine Internetverbindung."
    return f"Fehlgeschlagen: {text[:200]}"
