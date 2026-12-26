"""anthropic_service: OpenAI→Anthropic message/tool conversion and the native
tool-calling loop, driven against a stubbed Anthropic client (no network/key)."""
import asyncio

from app.services import anthropic_service as a


def test_message_conversion_splits_system_and_vision():
    msgs = [
        {"role": "system", "content": "Du bist ein Assistent."},
        {"role": "assistant", "content": "Hallo!"},
        {"role": "user", "content": [
            {"type": "text", "text": "Was ist auf dem Bild?"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]},
    ]
    system, conv = a._to_anthropic(msgs)
    assert system == "Du bist ein Assistent."
    assert conv[0]["role"] == "user" or conv[0]["role"] == "assistant"
    blocks = conv[-1]["content"]
    assert any(b["type"] == "image" and b["source"]["media_type"] == "image/png" for b in blocks)


def test_leading_assistant_dropped():
    _, conv = a._to_anthropic([
        {"role": "system", "content": "S"},
        {"role": "assistant", "content": "first"},
        {"role": "user", "content": "hi"},
    ])
    assert conv[0]["role"] == "user"


def test_tool_schema_conversion():
    tools = [{"type": "function", "function": {
        "name": "get_x", "description": "d",
        "parameters": {"type": "object", "properties": {"id": {"type": "integer"}}}}}]
    at = a._to_anthropic_tools(tools)
    assert at[0]["name"] == "get_x" and "input_schema" in at[0]


class _Block:
    def __init__(self, type, text=None, name=None, id=None, input=None):
        self.type, self.text, self.name, self.id, self.input = type, text, name, id, input


class _Resp:
    def __init__(self, content):
        self.content = content


class _Messages:
    def __init__(self):
        self.calls = 0

    async def create(self, **kw):
        self.calls += 1
        if self.calls == 1:
            return _Resp([_Block("text", "Moment…"),
                          _Block("tool_use", name="get_x", id="tu1", input={"id": 1})])
        return _Resp([_Block("text", "Fertig: alles gut.")])


class _Client:
    def __init__(self):
        self.messages = _Messages()


def test_run_assistant_tool_loop(monkeypatch):
    # Credentials now come from provider_config, and _get_client rebuilds the
    # client whenever the configured key changes — so a stub has to be pinned to
    # the key that is configured, or it would be thrown away and rebuilt for real.
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    from app.services import provider_config
    provider_config.invalidate("anthropic")
    monkeypatch.setattr(a, "_client", _Client())
    monkeypatch.setattr(a, "_client_key", "test-key")
    tools = [{"type": "function", "function": {"name": "get_x", "description": "d",
             "parameters": {"type": "object", "properties": {"id": {"type": "integer"}}}}}]
    calls = []

    def execute(name, args):
        calls.append((name, args))
        return ({"ok": True}, {"type": "noop"})

    msgs = [{"role": "system", "content": "S"}, {"role": "user", "content": "hi"}]
    res = asyncio.run(a.run_assistant(msgs, tools, execute))
    assert res["content"].startswith("Fertig")
    assert res["action"] == {"type": "noop"}
    assert calls == [("get_x", {"id": 1})]
