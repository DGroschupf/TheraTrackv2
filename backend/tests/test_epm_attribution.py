"""Tests for the deterministic EPM-offset helpers (app.utils.epm) and the
AI-based antrag-phase attribution step (app.services.epm_attribution_service)
used by the Word protocol import flow.

No pytest-asyncio in this project's dependencies, so async entry points are
driven with asyncio.run() from plain sync test functions.
"""
import asyncio
import json

import pytest
from app.utils.epm import epm_from_antrag_phase, epm_from_session_no
from starlette.requests import Request


def _make_request(headers: dict[str, str] | None = None) -> Request:
    raw_headers = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    return Request({"type": "http", "headers": raw_headers, "method": "GET", "path": "/"})


class TestEpmFromAntragPhase:
    @pytest.mark.parametrize("antrag_type,phase_no,expected", [
        ("PROBATORIK", 3, "P3"),
        ("KZT1", 4, "T4"),
        ("KZT1", 12, "T12"),
        ("KZT2", 4, "T16"),
        ("KZT2", 12, "T24"),
        ("LZT", 4, "T28"),
        ("LZT", 100, "T124"),
        ("kzt1", 4, "T4"),  # case-insensitive
        ("KZT 1", 4, "T4"),  # tolerant of a stray space
    ])
    def test_valid(self, antrag_type, phase_no, expected):
        assert epm_from_antrag_phase(antrag_type, phase_no) == expected

    @pytest.mark.parametrize("antrag_type,phase_no", [
        ("KZT1", 13),
        ("KZT2", 13),
        ("UNKNOWN", 1),
        (None, 1),
        ("KZT1", None),
        ("KZT1", 0),
        ("KZT1", -1),
    ])
    def test_invalid(self, antrag_type, phase_no):
        assert epm_from_antrag_phase(antrag_type, phase_no) is None


class TestEpmFromSessionNo:
    @pytest.mark.parametrize("session_no,expected", [
        (1, "P1"), (6, "P6"), (7, "T1"), (18, "T12"), (100, "T94"),
    ])
    def test_valid(self, session_no, expected):
        assert epm_from_session_no(session_no) == expected

    @pytest.mark.parametrize("session_no", [None, 0, -1])
    def test_invalid(self, session_no):
        assert epm_from_session_no(session_no) is None


def test_attribute_epm_for_texts_success(monkeypatch):
    async def fake_dispatch_text(provider, http_request, system_prompt, user_message, *, max_tokens=2048):
        return json.dumps([{"index": 0, "antrag_type": "KZT1", "phase_session_no": 4}])

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "local")

    from app.services.epm_attribution_service import attribute_epm_for_texts
    results = asyncio.run(attribute_epm_for_texts(["Sitzung Nr.: KZT 1; S4"], _make_request()))
    assert results[0] == {"antrag_type_detected": "KZT1", "phase_session_no": 4, "epm_computed": "T4"}


def test_attribute_epm_for_texts_strips_code_fence(monkeypatch):
    async def fake_dispatch_text(provider, http_request, system_prompt, user_message, *, max_tokens=2048):
        return "```json\n" + json.dumps([{"index": 0, "antrag_type": "LZT", "phase_session_no": 13}]) + "\n```"

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "anthropic")

    from app.services.epm_attribution_service import attribute_epm_for_texts
    results = asyncio.run(attribute_epm_for_texts(["Sitzung Nr.: 43; LZT S13"], _make_request()))
    assert results[0]["epm_computed"] == "T37"


def test_attribute_epm_for_texts_failure_falls_back_to_none(monkeypatch):
    async def fake_dispatch_text(*args, **kwargs):
        raise RuntimeError("provider unreachable")

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "local")

    from app.services.epm_attribution_service import attribute_epm_for_texts
    results = asyncio.run(attribute_epm_for_texts(["Sitzung Nr.: KZT 1; S4"], _make_request()))
    assert results[0] == {"antrag_type_detected": None, "phase_session_no": None, "epm_computed": None}


def test_attribute_epm_for_texts_skips_ai_call_when_no_text(monkeypatch):
    called = False

    async def fake_dispatch_text(*args, **kwargs):
        nonlocal called
        called = True
        return "[]"

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "local")

    from app.services.epm_attribution_service import attribute_epm_for_texts
    results = asyncio.run(attribute_epm_for_texts([None, ""], _make_request()))
    assert results == [
        {"antrag_type_detected": None, "phase_session_no": None, "epm_computed": None},
        {"antrag_type_detected": None, "phase_session_no": None, "epm_computed": None},
    ]
    assert called is False


def test_attribute_protocols_plain_number_is_deterministic_no_ai_call(monkeypatch):
    called = False

    async def fake_dispatch_text(*args, **kwargs):
        nonlocal called
        called = True
        return "[]"

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "local")

    from app.services.epm_attribution_service import attribute_protocols
    protocols = [{"session_no": 7, "session_marker_raw": None}]
    result = asyncio.run(attribute_protocols(protocols, _make_request()))
    assert result[0]["epm_computed"] == "T1"
    assert result[0]["antrag_type_detected"] is None
    assert called is False


def test_attribute_protocols_mixed_batch(monkeypatch):
    async def fake_dispatch_text(provider, http_request, system_prompt, user_message, *, max_tokens=2048):
        return json.dumps([{"index": 0, "antrag_type": "KZT2", "phase_session_no": 9}])

    monkeypatch.setattr("app.api.ai_completion._dispatch_text", fake_dispatch_text)
    monkeypatch.setattr("app.api.ai_completion.get_provider", lambda req: "local")

    from app.services.epm_attribution_service import attribute_protocols
    protocols = [
        {"session_no": 2, "session_marker_raw": None},
        {"session_no": None, "session_marker_raw": "Sitzung Nr.: KZT 2; S9"},
    ]
    result = asyncio.run(attribute_protocols(protocols, _make_request()))
    assert result[0]["epm_computed"] == "P2"
    assert result[1]["epm_computed"] == "T21"
    assert result[1]["antrag_type_detected"] == "KZT2"
