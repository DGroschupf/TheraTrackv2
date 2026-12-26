"""Anthropic (Claude) chat provider.

Uses the official `anthropic` Python SDK — not the OpenAI-compatible shim the
Azure/Google providers go through — because Claude's Messages API has a distinct
shape (system prompt is a separate field, content blocks for vision, etc.).

The rest of the app speaks OpenAI chat-message dicts (`{"role", "content"}` with
an optional `system` role and OpenAI-style image_url blocks). `_to_anthropic`
translates that into the Messages API shape.

Credentials come from `provider_config` — the Settings screen on the desktop,
`ANTHROPIC_API_KEY` in the environment on a server. Never hardcode a key.
`ANTHROPIC_MODEL`, or the model field in Settings, overrides the default model.
"""
import json
import os
from collections.abc import AsyncGenerator, Callable

# Fallback when neither the request header nor the stored settings name a model.
FALLBACK_MODEL = "claude-opus-4-8"

# Cached client, keyed by the API key it was built with, so re-keying in
# Settings takes effect without a restart.
_client = None
_client_key: str | None = None


def default_model() -> str:
    """The configured default model, or the built-in fallback."""
    from app.services import provider_config

    config = provider_config.anthropic() or {}
    return config.get("model") or FALLBACK_MODEL


def is_configured() -> bool:
    from app.services import provider_config

    return provider_config.anthropic() is not None


def _get_client():
    """The Anthropic client for the currently configured key.

    The key is passed explicitly rather than left to the SDK's environment
    lookup: on the desktop build there is no ANTHROPIC_API_KEY in the
    environment at all, it lives in the database.
    """
    global _client, _client_key
    from app.services import provider_config

    config = provider_config.anthropic()
    if config is None:
        raise RuntimeError("Anthropic ist nicht konfiguriert — bitte API-Key in den Einstellungen hinterlegen.")

    if _client is None or _client_key != config["api_key"]:
        from anthropic import AsyncAnthropic
        _client = AsyncAnthropic(api_key=config["api_key"])
        _client_key = config["api_key"]
    return _client


def _meter(model: str | None, usage) -> None:
    """Record token usage for the current request (no-op outside a metered request)."""
    if usage is None:
        return
    try:
        from app.services import llm_usage
        llm_usage.record_tokens(
            "anthropic", model or default_model(),
            getattr(usage, "input_tokens", 0), getattr(usage, "output_tokens", 0),
        )
    except Exception as e:  # metering must never break a response
        print(f"Anthropic usage metering failed: {e}")


def _flatten_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            b.get("text", "") for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        ).strip()
    return ""


def _convert_user_content(content):
    """OpenAI user content → Anthropic content blocks (handles vision images)."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content)
    blocks = []
    for b in content:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "text":
            blocks.append({"type": "text", "text": b.get("text", "")})
        elif b.get("type") == "image_url":
            url = (b.get("image_url") or {}).get("url", "")
            if url.startswith("data:"):
                # data:<media_type>;base64,<data>
                try:
                    header, data = url.split(",", 1)
                    media_type = header.split(";")[0].split(":", 1)[1] or "image/png"
                    blocks.append({
                        "type": "image",
                        "source": {"type": "base64", "media_type": media_type, "data": data},
                    })
                except (ValueError, IndexError):
                    continue
            elif url:
                blocks.append({"type": "image", "source": {"type": "url", "url": url}})
    return blocks or ""


def _to_anthropic(messages: list[dict]) -> tuple[str, list[dict]]:
    """Split OpenAI-style messages into (system_text, anthropic_messages).

    - `system` role entries are concatenated into the top-level system string.
    - Assistant turns keep their text only (Claude tool use is not wired on this
      path; the system prompt already carries patient/session context).
    - The conversation must start with a user turn, so leading assistant turns
      are dropped.
    """
    system_parts: list[str] = []
    conv: list[dict] = []
    for m in messages:
        role = m.get("role")
        content = m.get("content")
        if role == "system":
            text = _flatten_text(content)
            if text:
                system_parts.append(text)
        elif role == "assistant":
            text = _flatten_text(content)
            if text:
                conv.append({"role": "assistant", "content": text})
        elif role == "user":
            conv.append({"role": "user", "content": _convert_user_content(content)})
        # tool/other roles are ignored on the Claude path
    while conv and conv[0]["role"] != "user":
        conv.pop(0)
    return "\n".join(system_parts), conv


async def assistant_step(messages: list[dict], model: str | None = None) -> dict:
    """Non-streaming single turn. Returns {"content": str} or {"error": ...}.

    Mirrors the shape of the Azure/Google assistant steps (minus tool calls).
    """
    system, conv = _to_anthropic(messages)
    if not conv:
        return {"content": "", "tool_calls": None}
    client = _get_client()
    try:
        resp = await client.messages.create(
            model=model or default_model(),
            max_tokens=2000,
            system=system,
            messages=conv,
        )
        _meter(model, getattr(resp, "usage", None))
        text = "".join(b.text for b in resp.content if b.type == "text")
        return {"content": text, "tool_calls": None}
    except Exception as e:  # noqa: BLE001 — surface as a soft error like the others
        print(f"Anthropic assistant error: {e}")
        return {"error": "anthropic_unreachable"}


async def assistant_stream(
    messages: list[dict], model: str | None = None, max_tokens: int = 4000
) -> AsyncGenerator[str]:
    """Stream assistant text deltas. Raises on transport errors so the caller
    can emit an SSE error event."""
    system, conv = _to_anthropic(messages)
    if not conv:
        return
    client = _get_client()
    async with client.messages.stream(
        model=model or default_model(),
        max_tokens=max_tokens,
        system=system,
        messages=conv,
    ) as stream:
        async for text in stream.text_stream:
            yield text
        try:
            final = await stream.get_final_message()
            _meter(model, getattr(final, "usage", None))
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Tool use (native Claude tool calling)
# ---------------------------------------------------------------------------
def _to_anthropic_tools(openai_tools: list[dict]) -> list[dict]:
    """Convert the app's OpenAI-format tool defs to Anthropic tool defs."""
    out = []
    for t in openai_tools or []:
        fn = t.get("function", t)
        out.append({
            "name": fn["name"],
            "description": fn.get("description", ""),
            "input_schema": fn.get("parameters", {"type": "object", "properties": {}}),
        })
    return out


# execute(name, args) -> (result_dict, action_or_None) — a synchronous dispatch.
ToolExecutor = Callable[[str, dict], tuple[dict, dict | None]]


async def run_assistant(
    messages: list[dict], openai_tools: list[dict], execute: ToolExecutor,
    model: str | None = None, max_tokens: int = 2000, max_steps: int = 5,
) -> dict:
    """Non-streaming assistant loop with native Claude tool calling.

    Returns {"content": str, "action": dict|None}. The last proposed action (from a
    propose_* tool) is threaded through, mirroring the other providers.
    """
    system, conv = _to_anthropic(messages)
    tools = _to_anthropic_tools(openai_tools)
    client = _get_client()
    action = None
    for _ in range(max_steps):
        resp = await client.messages.create(
            model=model or default_model(), max_tokens=max_tokens,
            system=system, messages=conv, tools=tools,
        )
        _meter(model, getattr(resp, "usage", None))
        tool_uses = [b for b in resp.content if b.type == "tool_use"]
        text = "".join(b.text for b in resp.content if b.type == "text")
        if not tool_uses:
            return {"content": text, "action": action}
        conv.append({"role": "assistant", "content": resp.content})
        results = []
        for tu in tool_uses:
            result, act = execute(tu.name, tu.input or {})
            if act:
                action = act
            results.append({
                "type": "tool_result", "tool_use_id": tu.id,
                "content": json.dumps(result, ensure_ascii=False, default=str),
            })
        conv.append({"role": "user", "content": results})
    return {"content": "Ich konnte die Anfrage nicht abschließen – bitte formuliere sie etwas konkreter.", "action": action}


async def stream_assistant(
    messages: list[dict], openai_tools: list[dict], execute: ToolExecutor,
    model: str | None = None, max_tokens: int = 2000, max_steps: int = 5,
) -> AsyncGenerator[dict]:
    """Streaming assistant loop with tool calling.

    Yields event dicts: {"type": "token"|"tool"|"clear"|"done", ...}. Intermediate
    turns stream their text; after each turn any tool_use blocks are executed and
    fed back, then the loop continues until Claude stops calling tools.
    """
    system, conv = _to_anthropic(messages)
    tools = _to_anthropic_tools(openai_tools)
    client = _get_client()
    action = None
    for _ in range(max_steps):
        async with client.messages.stream(
            model=model or default_model(), max_tokens=max_tokens,
            system=system, messages=conv, tools=tools,
        ) as stream:
            async for text in stream.text_stream:
                if text:
                    yield {"type": "token", "content": text}
            final = await stream.get_final_message()
        _meter(model, getattr(final, "usage", None))
        tool_uses = [b for b in final.content if b.type == "tool_use"]
        if not tool_uses:
            yield {"type": "done", "action": action}
            return
        # A tool call follows — clear any partial text streamed this turn.
        yield {"type": "clear"}
        conv.append({"role": "assistant", "content": final.content})
        results = []
        for tu in tool_uses:
            yield {"type": "tool", "name": tu.name}
            result, act = execute(tu.name, tu.input or {})
            if act:
                action = act
            results.append({
                "type": "tool_result", "tool_use_id": tu.id,
                "content": json.dumps(result, ensure_ascii=False, default=str),
            })
        conv.append({"role": "user", "content": results})
    yield {"type": "done", "action": action}


async def simple_chat(system: str, history: list[dict], message: str, model: str | None = None) -> str:
    """Convenience wrapper for the plain /chat endpoint."""
    msgs = [{"role": "system", "content": system}] if system else []
    msgs += list(history or [])
    msgs.append({"role": "user", "content": message})
    step = await assistant_step(msgs, model=model)
    return step.get("content") or ""
