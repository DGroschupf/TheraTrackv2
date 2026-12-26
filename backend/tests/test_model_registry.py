"""Residency policy for local models.

Only the chat-selected model may stay loaded; the vision and inline models are
loaded on demand and released again, and callers can see when a cold load is in
progress.
"""
import asyncio

import pytest

from app.services import model_registry as mr


@pytest.fixture(autouse=True)
def clean_registry():
    mr._resident = None
    mr._loading.clear()
    mr._loaded_until.clear()
    yield
    mr._resident = None
    mr._loading.clear()
    mr._loaded_until.clear()


@pytest.mark.parametrize(
    ("value", "expected"),
    [("30m", 1800), ("60s", 60), ("45", 45), (0, 0), (-1, -1), ("2h", 7200), ("", 0)],
)
def test_keep_alive_parsing(value, expected):
    assert mr._keep_alive_seconds(value) == expected


def test_only_the_chat_model_gets_the_long_keep_alive():
    mr._resident = "qwen3:14b"
    assert mr.keep_alive_for("qwen3:14b") == mr.KEEP_ALIVE_RESIDENT
    assert mr.keep_alive_for("qwen3.5:2b") == mr.KEEP_ALIVE_TRANSIENT


def test_switching_chat_model_evicts_the_previous_one(monkeypatch):
    evicted = []

    async def fake_unload(tag):
        evicted.append(tag)

    monkeypatch.setattr(mr, "unload", fake_unload)

    async def scenario():
        mr.set_chat_model("qwen3:14b")
        mr.set_chat_model("qwen3.5:2b")
        await asyncio.sleep(0)  # let the fire-and-forget eviction task run

    asyncio.run(scenario())

    assert evicted == ["qwen3:14b"], "the model it replaced must be freed"
    assert mr.resident_model() == "qwen3.5:2b"


def test_reselecting_the_same_model_evicts_nothing(monkeypatch):
    evicted = []
    monkeypatch.setattr(mr, "unload", lambda tag: evicted.append(tag))

    async def scenario():
        mr.set_chat_model("qwen3:14b")
        mr.set_chat_model("qwen3:14b")
        await asyncio.sleep(0)

    asyncio.run(scenario())
    assert evicted == []


def test_cold_model_reports_loading_until_the_call_finishes():
    assert mr.snapshot.__name__  # sanity: module imported
    was_loading = mr.begin_use("qwen3.5:2b")

    assert was_loading is True
    assert mr._loading == {"qwen3.5:2b": 1}, "visible as loading while cold"

    mr.end_use("qwen3.5:2b", was_loading, keep_alive="60s")

    assert mr._loading == {}, "no longer loading once the call returned"
    assert mr.is_loaded("qwen3.5:2b")


def test_second_call_to_a_warm_model_is_not_a_load():
    mr.end_use("qwen3:14b", False, keep_alive="30m")
    assert mr.begin_use("qwen3:14b") is False
    assert mr._loading == {}


def test_concurrent_cold_calls_clear_together():
    a = mr.begin_use("qwen3.5:2b")
    b = mr.begin_use("qwen3.5:2b")
    assert (a, b) == (True, True)
    assert mr._loading == {"qwen3.5:2b": 2}

    mr.end_use("qwen3.5:2b", a, keep_alive="60s")
    assert mr._loading == {"qwen3.5:2b": 1}, "still loading for the other caller"
    mr.end_use("qwen3.5:2b", b, keep_alive="60s")
    assert mr._loading == {}


def test_zero_keep_alive_leaves_nothing_resident():
    mr.end_use("qwen3.5:2b", True, keep_alive=0)
    assert not mr.is_loaded("qwen3.5:2b"), "keep_alive 0 means Ollama drops it"


def test_expired_belief_counts_as_cold(monkeypatch):
    mr.end_use("qwen3.5:2b", False, keep_alive="60s")
    assert mr.is_loaded("qwen3.5:2b")

    now = mr.time.monotonic()
    monkeypatch.setattr(mr.time, "monotonic", lambda: now + 61)
    assert not mr.is_loaded("qwen3.5:2b")
    assert mr.begin_use("qwen3.5:2b") is True
