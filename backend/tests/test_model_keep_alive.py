"""The local call paths must carry the residency policy into Ollama.

keep_alive is what actually decides whether a model stays in memory, so these
assert it reaches the wire rather than just being computed.
"""
import asyncio

import pytest

from app.services import ai_service
from app.services import model_registry as mr


@pytest.fixture(autouse=True)
def clean_registry(ollama_backend):
    def reset():
        mr._resident = None
        mr._loading.clear()
        mr._loaded_until.clear()
        mr._pulls.clear()
        mr._pull_progress.clear()
        # These tests are about keep_alive, not acquisition: assume Ollama
        # already has the models, so no call goes looking for a download.
        mr._present.clear()
        mr._present.update({"qwen3:14b", "qwen3.5:2b", ai_service.MODEL_INLINE})

    reset()
    yield
    reset()
    mr._present.clear()


class _FakeResponse:
    status_code = 200

    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        return None

    def json(self):
        return self._payload


@pytest.fixture()
def captured_posts(monkeypatch):
    """Intercept the native /api/chat POST and hand back its body."""
    posts = []

    class _FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, json=None):
            posts.append((url, json))
            return _FakeResponse({"message": {"content": "ok"}})

    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)
    return posts


def test_chat_model_request_carries_the_resident_keep_alive(captured_posts):
    mr.set_chat_model("qwen3:14b")

    result = asyncio.run(
        ai_service._ollama_text([{"role": "user", "content": "hi"}], model="qwen3:14b")
    )

    assert result == "ok"
    _, body = captured_posts[0]
    assert body["keep_alive"] == mr.KEEP_ALIVE_RESIDENT


def test_non_chat_model_request_carries_the_transient_keep_alive(captured_posts):
    mr.set_chat_model("qwen3:14b")

    asyncio.run(
        ai_service._ollama_text([{"role": "user", "content": "hi"}], model="qwen3.5:2b")
    )

    _, body = captured_posts[0]
    assert body["keep_alive"] == mr.KEEP_ALIVE_TRANSIENT, "non-chat model must not linger"


def test_inline_model_is_transient_even_when_no_chat_model_is_selected(captured_posts):
    asyncio.run(
        ai_service._ollama_text(
            [{"role": "user", "content": "hi"}], model=ai_service.MODEL_INLINE
        )
    )

    _, body = captured_posts[0]
    assert body["keep_alive"] == mr.KEEP_ALIVE_TRANSIENT


def test_a_completed_call_marks_the_model_loaded(captured_posts):
    asyncio.run(
        ai_service._ollama_text([{"role": "user", "content": "hi"}], model="qwen3.5:2b")
    )

    assert mr.is_loaded("qwen3.5:2b")
    assert mr._loading == {}


def test_a_failed_call_does_not_claim_the_model_is_loaded(monkeypatch):
    """Otherwise the next call would skip the "loading" hint after a crash."""
    class _Boom:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url, json=None):
            raise RuntimeError("ollama down")

    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _Boom)

    async def boom_fallback(*a, **k):
        raise RuntimeError("also down")

    monkeypatch.setattr(
        ai_service._client.chat.completions, "create", boom_fallback
    )

    with pytest.raises(RuntimeError):
        asyncio.run(
            ai_service._ollama_text(
                [{"role": "user", "content": "hi"}], model="qwen3.5:2b"
            )
        )

    assert not mr.is_loaded("qwen3.5:2b")
    assert mr._loading == {}


def test_selecting_a_chat_model_makes_it_resident(monkeypatch):
    """One local chat model remains, so any key resolves to it and it goes resident."""
    monkeypatch.setattr(mr, "unload", lambda tag: None)

    assert ai_service._select_chat_model("qwen") == ai_service.MODEL_CHAT
    assert mr.resident_model() == ai_service.MODEL_CHAT
    assert mr.keep_alive_for("qwen3.5:2b") == mr.KEEP_ALIVE_TRANSIENT


def test_an_unknown_model_key_falls_back_to_the_chat_model(monkeypatch):
    """Older frontends may still send a key for a model that no longer exists."""
    monkeypatch.setattr(mr, "unload", lambda tag: None)

    assert ai_service.resolve_local_model("gemma") == ai_service.MODEL_CHAT
    assert ai_service.resolve_local_model(None) == ai_service.MODEL_CHAT
