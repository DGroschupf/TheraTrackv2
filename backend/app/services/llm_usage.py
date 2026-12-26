"""Tracking and limiting of external-LLM token usage and cost.

Only external cloud providers are metered — Claude (Anthropic), Azure OpenAI and
Google AI. Local Ollama calls are free and never counted.

Two things happen here:

1. **Tracking** — every external model call records the tokens it used (and an
   estimated USD cost) to the ``llm_usage_records`` table, attributed to the
   current user. Because the low-level provider helpers don't have the user id,
   the id is carried in a ``ContextVar`` set for the duration of the request by
   the :func:`usage_guard` dependency; the recorder writes through its own DB
   session so it never interferes with the request transaction.

2. **Limiting** — before an external call runs, :func:`check_limit` compares the
   user's usage in the configured rolling window against their per-provider cap
   (by tokens or by money) and raises HTTP 429 when the cap is reached.

Cost is an estimate: it multiplies token counts by a per-model price table
(USD per 1M tokens). Provider/model pricing changes over time, so the numbers
are guidance, not billing.
"""
from __future__ import annotations

import contextvars
from datetime import datetime, timedelta

from fastapi import Depends, HTTPException, Request
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.connection import get_db_session
from app.db.model.model import LLMUsageLimit, LLMUsageRecord, User

# Providers that cost money and are therefore metered. "local" (Ollama) is free.
EXTERNAL_PROVIDERS = ("anthropic", "azure", "google")

PROVIDER_LABELS = {
    "anthropic": "Claude (Anthropic)",
    "azure": "Azure OpenAI",
    "google": "Google AI",
}

# Per-model price in USD per 1,000,000 tokens as (input, output). Keys are matched
# as a *prefix* against the (lower-cased) model / deployment name; the longest
# matching prefix wins. Deployment names on Azure are user-defined, so a generic
# per-provider fallback (DEFAULT_PRICING) covers anything unmatched. These are
# approximate list prices and are meant for budgeting, not exact billing.
PRICE_TABLE: dict[str, tuple[float, float]] = {
    # ── Anthropic (Claude) ────────────────────────────────────────────────
    "claude-fable-5": (10.0, 50.0),
    "claude-opus-5": (5.0, 25.0),
    "claude-opus-4": (5.0, 25.0),
    "claude-sonnet-5": (3.0, 15.0),
    "claude-sonnet-4": (3.0, 15.0),
    "claude-haiku-4": (1.0, 5.0),
    "claude-3-opus": (15.0, 75.0),
    "claude-3-5-haiku": (0.8, 4.0),
    "claude-3-haiku": (0.25, 1.25),
    "claude": (5.0, 25.0),  # generic Claude fallback
    # ── Azure OpenAI / OpenAI GPT ────────────────────────────────────────
    "gpt-5-nano": (0.05, 0.4),
    "gpt-5-mini": (0.25, 2.0),
    "gpt-5": (1.25, 10.0),
    "gpt-4.1-nano": (0.1, 0.4),
    "gpt-4.1-mini": (0.4, 1.6),
    "gpt-4.1": (2.0, 8.0),
    "gpt-4o-mini": (0.15, 0.6),
    "gpt-4o": (2.5, 10.0),
    "o1-mini": (1.1, 4.4),
    "o3-mini": (1.1, 4.4),
    "o1": (15.0, 60.0),
    "o3": (2.0, 8.0),
    "gpt-4-turbo": (10.0, 30.0),
    "gpt-4": (30.0, 60.0),
    "gpt-35": (0.5, 1.5),
    "gpt-3.5": (0.5, 1.5),
    # ── Google AI (Gemini) ───────────────────────────────────────────────
    "gemini-2.5-pro": (1.25, 10.0),
    "gemini-2.5-flash-lite": (0.1, 0.4),
    "gemini-2.5-flash": (0.3, 2.5),
    "gemini-2.0-flash": (0.1, 0.4),
    "gemini-1.5-pro": (1.25, 5.0),
    "gemini-1.5-flash": (0.075, 0.3),
    "gemini-flash": (0.3, 2.5),
    "gemini-pro": (1.25, 5.0),
    "gemini": (0.3, 2.5),
}

# Per-provider fallback when the model name matches nothing in PRICE_TABLE.
DEFAULT_PRICING: dict[str, tuple[float, float]] = {
    "anthropic": (5.0, 25.0),
    "azure": (2.5, 10.0),
    "google": (0.3, 2.5),
}

PERIODS = ("total", "daily", "weekly", "monthly")
LIMIT_TYPES = ("none", "tokens", "money")

# Carries the authenticated user id down to the low-level provider helpers, which
# don't otherwise have access to it. Set per-request by usage_guard.
_user_ctx: contextvars.ContextVar[int | None] = contextvars.ContextVar(
    "llm_usage_user_id", default=None
)


# ── Pricing ───────────────────────────────────────────────────────────────────
def _price_for(provider: str, model: str | None) -> tuple[float, float]:
    name = (model or "").lower()
    best_prefix = ""
    best_price: tuple[float, float] | None = None
    for prefix, price in PRICE_TABLE.items():
        if name.startswith(prefix) and len(prefix) > len(best_prefix):
            best_prefix, best_price = prefix, price
    if best_price is not None:
        return best_price
    return DEFAULT_PRICING.get(provider, (0.0, 0.0))


def estimate_cost_usd(provider: str, model: str | None, input_tokens: int, output_tokens: int) -> float:
    price_in, price_out = _price_for(provider, model)
    return (input_tokens / 1_000_000.0) * price_in + (output_tokens / 1_000_000.0) * price_out


# ── Recording ───────────────────────────────────────────────────────────────
def set_usage_user(user_id: int):
    """Bind the current user for usage recording; returns a reset token."""
    return _user_ctx.set(user_id)


def reset_usage_user(token) -> None:
    _user_ctx.reset(token)


def _record(provider: str, model: str | None, input_tokens, output_tokens) -> None:
    user_id = _user_ctx.get()
    if not user_id or provider not in EXTERNAL_PROVIDERS:
        return
    try:
        input_tokens = int(input_tokens or 0)
        output_tokens = int(output_tokens or 0)
    except (TypeError, ValueError):
        return
    if input_tokens <= 0 and output_tokens <= 0:
        return
    cost = estimate_cost_usd(provider, model, input_tokens, output_tokens)
    try:
        with get_db_session() as session:
            session.add(LLMUsageRecord(
                user_id=user_id,
                provider=provider,
                model=(model or "")[:200],
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cost_usd=cost,
            ))
    except Exception as e:  # never let metering break an AI response
        print(f"LLM usage recording failed: {e}")


def record_tokens(provider: str, model: str | None, input_tokens, output_tokens) -> None:
    """Record raw token counts (used by the Anthropic SDK path)."""
    _record(provider, model, input_tokens, output_tokens)


def record_openai_response(provider: str, model: str | None, data: dict) -> None:
    """Record usage from an OpenAI-compatible chat/completions JSON response
    (Azure OpenAI and Google's OpenAI-compat endpoint)."""
    usage = (data or {}).get("usage") or {}
    _record(provider, model, usage.get("prompt_tokens"), usage.get("completion_tokens"))


# ── Aggregation & limits ────────────────────────────────────────────────────
def _period_start(period: str) -> datetime | None:
    now = datetime.utcnow()
    if period == "daily":
        return now - timedelta(days=1)
    if period == "weekly":
        return now - timedelta(days=7)
    if period == "monthly":
        return now - timedelta(days=30)
    return None  # "total" → no lower bound


def usage_for(db: Session, user_id: int, provider: str, period: str) -> dict:
    q = db.query(
        func.coalesce(func.sum(LLMUsageRecord.input_tokens), 0),
        func.coalesce(func.sum(LLMUsageRecord.output_tokens), 0),
        func.coalesce(func.sum(LLMUsageRecord.cost_usd), 0.0),
    ).filter(
        LLMUsageRecord.user_id == user_id,
        LLMUsageRecord.provider == provider,
    )
    start = _period_start(period)
    if start is not None:
        q = q.filter(LLMUsageRecord.created_at >= start)
    inp, out, cost = q.one()
    inp, out = int(inp or 0), int(out or 0)
    return {
        "input_tokens": inp,
        "output_tokens": out,
        "tokens": inp + out,
        "cost_usd": round(float(cost or 0.0), 6),
    }


def get_limit(db: Session, user_id: int, provider: str) -> LLMUsageLimit | None:
    return (
        db.query(LLMUsageLimit)
        .filter(LLMUsageLimit.user_id == user_id, LLMUsageLimit.provider == provider)
        .first()
    )


def limit_as_dict(limit: LLMUsageLimit | None) -> dict:
    if not limit:
        return {"limit_type": "none", "limit_value": None, "period": "monthly"}
    return {
        "limit_type": limit.limit_type or "none",
        "limit_value": limit.limit_value,
        "period": limit.period or "monthly",
    }


def check_limit(db: Session, user_id: int, provider: str) -> None:
    """Raise HTTP 429 if the user has reached their cap for this provider."""
    limit = get_limit(db, user_id, provider)
    if not limit or limit.limit_type not in ("tokens", "money"):
        return
    if not limit.limit_value or limit.limit_value <= 0:
        return
    usage = usage_for(db, user_id, provider, limit.period or "monthly")
    label = PROVIDER_LABELS.get(provider, provider)
    if limit.limit_type == "tokens" and usage["tokens"] >= limit.limit_value:
        raise HTTPException(
            status_code=429,
            detail=(
                f"Token-Limit für {label} erreicht "
                f"({usage['tokens']:,} / {int(limit.limit_value):,} Token). "
                "Bitte das Limit in den Einstellungen anpassen oder ein lokales Modell verwenden."
            ),
        )
    if limit.limit_type == "money" and usage["cost_usd"] >= limit.limit_value:
        raise HTTPException(
            status_code=429,
            detail=(
                f"Kostenlimit für {label} erreicht "
                f"(${usage['cost_usd']:.2f} / ${limit.limit_value:.2f}). "
                "Bitte das Limit in den Einstellungen anpassen oder ein lokales Modell verwenden."
            ),
        )


def set_limit(db: Session, user_id: int, provider: str, limit_type: str,
              limit_value: float | None, period: str) -> LLMUsageLimit:
    if provider not in EXTERNAL_PROVIDERS:
        raise HTTPException(status_code=400, detail=f"Unbekannter Anbieter: {provider}")
    if limit_type not in LIMIT_TYPES:
        limit_type = "none"
    if period not in PERIODS:
        period = "monthly"
    if limit_type == "none":
        limit_value = None
    limit = get_limit(db, user_id, provider)
    if limit is None:
        limit = LLMUsageLimit(user_id=user_id, provider=provider)
        db.add(limit)
    limit.limit_type = limit_type
    limit.limit_value = limit_value
    limit.period = period
    db.commit()
    db.refresh(limit)
    return limit


def build_summary(db: Session, user_id: int) -> dict:
    """Per-provider limit config + usage (for the limit's window) + all-time totals."""
    providers = {}
    for provider in EXTERNAL_PROVIDERS:
        limit = get_limit(db, user_id, provider)
        cfg = limit_as_dict(limit)
        window = cfg["period"] if cfg["limit_type"] != "none" else "monthly"
        providers[provider] = {
            "label": PROVIDER_LABELS[provider],
            "limit": cfg,
            "usage": usage_for(db, user_id, provider, window),
            "usage_period": window,
            "total": usage_for(db, user_id, provider, "total"),
        }
    return {"providers": providers}


# ── FastAPI dependency ──────────────────────────────────────────────────────
async def usage_guard(
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Gate + meter an AI endpoint.

    Pre-flight: reject the request with 429 when the user is over their cap for
    the selected external provider. Then bind the user id so any external model
    call in this request (including background streaming tasks, which inherit the
    context) is attributed to them.
    """
    provider = (request.headers.get("X-AI-Provider") or "local").lower()
    if provider in EXTERNAL_PROVIDERS:
        check_limit(db, current_user.id, provider)
    token = set_usage_user(current_user.id)
    try:
        yield
    finally:
        reset_usage_user(token)
