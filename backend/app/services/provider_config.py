"""Where cloud AI provider credentials come from.

Two deployments need two different answers:

* **Azure / server**: configuration arrives as environment variables, set once
  on the App Service. That is how it has always worked and it keeps working.
* **Desktop**: there is no environment to configure. The app is an installer
  that many people can hold a copy of, so baking keys into it is out; instead
  the user types them into Settings and they are stored in the database — the
  same store, with the same SQLCipher encryption, that holds patient data.

So: a row in `ai_provider_credentials` wins, and the environment is the
fallback. A provider with neither is simply not configured, and the API layer
says so rather than failing mid-request.

Results are cached because these are read on every AI call; `invalidate()` is
called whenever the settings API writes.
"""

import logging
import os

logger = logging.getLogger(__name__)

PROVIDERS = ("azure", "google", "anthropic")

# provider -> resolved config dict (or None). Cleared on write and on lock.
_cache: dict[str, dict | None] = {}


def invalidate(provider: str | None = None) -> None:
    """Drop cached configuration, for one provider or all of them."""
    if provider is None:
        _cache.clear()
    else:
        _cache.pop(provider, None)


_COLUMNS = ("api_key", "endpoint", "api_version", "deployment", "extra_deployments", "model")


def _row(provider: str) -> dict:
    """The stored settings for a provider as a plain dict, empty if there are none.

    Deliberately not an ORM instance: the session is opened and closed here, and
    a returned instance would be detached — reading any attribute off it then
    raises DetachedInstanceError. Copying the values out while the session is
    still open keeps that impossible.

    A locked vault is not an error: it just means the database cannot answer
    yet, so the environment decides. That keeps startup and any pre-login call
    working instead of raising.
    """
    from app.db.connection import DatabaseLocked

    try:
        from app.db.connection import get_db_session
        from app.db.model.model import AIProviderCredential

        with get_db_session() as db:
            row = (
                db.query(AIProviderCredential)
                .filter(AIProviderCredential.provider == provider)
                .one_or_none()
            )
            if row is None:
                return {}
            return {column: getattr(row, column) for column in _COLUMNS}
    except DatabaseLocked:
        return {}
    except Exception as exc:  # noqa: BLE001 - configuration must never 500 a request
        logger.debug("could not read %s credentials: %s", provider, exc)
        return {}


def _clean(value: str | None) -> str | None:
    value = (value or "").strip()
    return value or None


def azure() -> dict | None:
    """Azure OpenAI config, or None when it is not configured."""
    if "azure" in _cache:
        return _cache["azure"]

    row = _row("azure")
    endpoint = _clean(row.get("endpoint")) or _clean(os.environ.get("AZURE_OPENAI_ENDPOINT"))
    api_key = _clean(row.get("api_key")) or _clean(os.environ.get("AZURE_OPENAI_API_KEY"))
    deployment = (
        _clean(row.get("deployment"))
        or _clean(os.environ.get("AZURE_OPENAI_DEPLOYMENT_NAME"))
        or "gpt-5.4-nano"
    )
    api_version = (
        _clean(row.get("api_version"))
        or _clean(os.environ.get("AZURE_OPENAI_API_VERSION"))
        or "2024-02-01"
    )

    config = None
    if endpoint and api_key:
        config = {
            "endpoint": endpoint.rstrip("/"),
            "api_key": api_key,
            "deployment": deployment,
            "api_version": api_version,
            "extra_deployments": _deployment_list(row.get("extra_deployments")),
        }
    _cache["azure"] = config
    return config


def _deployment_list(raw: str | None) -> list[str]:
    return [d.strip() for d in (raw or "").split(",") if d.strip()]


def google() -> dict | None:
    if "google" in _cache:
        return _cache["google"]

    row = _row("google")
    api_key = _clean(row.get("api_key")) or _clean(os.environ.get("GOOGLE_API_KEY"))
    model = _clean(row.get("model")) or _clean(os.environ.get("GOOGLE_MODEL"))

    config = {"api_key": api_key, "model": model} if api_key else None
    _cache["google"] = config
    return config


def anthropic() -> dict | None:
    if "anthropic" in _cache:
        return _cache["anthropic"]

    row = _row("anthropic")
    api_key = _clean(row.get("api_key")) or _clean(os.environ.get("ANTHROPIC_API_KEY"))
    model = _clean(row.get("model")) or _clean(os.environ.get("ANTHROPIC_MODEL"))

    config = {"api_key": api_key, "model": model} if api_key else None
    _cache["anthropic"] = config
    return config


def get(provider: str) -> dict | None:
    return {"azure": azure, "google": google, "anthropic": anthropic}[provider]()


def source(provider: str) -> str:
    """Where the effective key came from — for the settings UI, never the key itself."""
    row = _row(provider)
    if row is not None and _clean(row.get("api_key")):
        return "db"
    env_var = {
        "azure": "AZURE_OPENAI_API_KEY",
        "google": "GOOGLE_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
    }[provider]
    return "env" if _clean(os.environ.get(env_var)) else "none"


def mask(secret: str | None) -> str | None:
    """A key rendered so it can be recognised but not used or reconstructed."""
    secret = _clean(secret)
    if not secret:
        return None
    return f"••••{secret[-4:]}" if len(secret) > 8 else "••••"
