"""mlx_lm.server has no keep_alive/unload API of its own (see mlx_residency.py's
docstring), so the idle-unload behaviour Ollama gets for free has to be driven
by this module instead: stop the process after it sits idle, restart it
transparently on the next call. These tests assert that policy against a fake
control server rather than a real Electron process.
"""
import asyncio
import contextlib

import pytest


class _FakeResponse:
    def raise_for_status(self):
        return None


def _fake_client(calls, *, raise_on: str | None = None):
    class _FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def post(self, url):
            calls.append(url)
            if raise_on and url.endswith(raise_on):
                raise RuntimeError("control server unreachable")
            return _FakeResponse()

    return _FakeClient


def test_ensure_running_is_a_noop_when_already_believed_running(mlx_control, monkeypatch):
    calls = []
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _fake_client(calls))

    asyncio.run(mlx_control.ensure_running())

    assert calls == [], "no network call needed on the hot path"


def test_ensure_running_restarts_and_flips_belief_when_stopped(mlx_control, monkeypatch):
    mlx_control._running_believed = False
    calls = []
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _fake_client(calls))

    asyncio.run(mlx_control.ensure_running())

    assert calls == ["http://127.0.0.1:1/control/mlx/ensure"]
    assert mlx_control._running_believed is True


def test_ensure_running_is_a_noop_without_a_control_url(mlx_control, monkeypatch):
    monkeypatch.setattr(mlx_control, "MLX_CONTROL_URL", None)
    mlx_control._running_believed = False
    calls = []
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _fake_client(calls))

    asyncio.run(mlx_control.ensure_running())

    assert calls == []
    assert mlx_control._running_believed is False, "nothing to believe without a control URL"


def test_idle_monitor_stops_the_server_past_the_threshold(mlx_control, monkeypatch):
    monkeypatch.setattr(mlx_control, "_TICK_SECONDS", 0.01)
    monkeypatch.setattr(mlx_control, "IDLE_SECONDS", 0.0)
    calls = []
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _fake_client(calls))

    async def run_one_tick():
        task = asyncio.create_task(mlx_control.idle_monitor_loop())
        await asyncio.sleep(0.05)
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    asyncio.run(run_one_tick())

    assert calls == ["http://127.0.0.1:1/control/mlx/stop"]
    assert mlx_control._running_believed is False


def test_idle_monitor_leaves_a_freshly_active_server_alone(mlx_control, monkeypatch):
    monkeypatch.setattr(mlx_control, "_TICK_SECONDS", 0.01)
    monkeypatch.setattr(mlx_control, "IDLE_SECONDS", 900.0)
    calls = []
    import httpx

    monkeypatch.setattr(httpx, "AsyncClient", _fake_client(calls))

    async def run_one_tick():
        task = asyncio.create_task(mlx_control.idle_monitor_loop())
        await asyncio.sleep(0.05)
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task

    asyncio.run(run_one_tick())

    assert calls == []
    assert mlx_control._running_believed is True


def test_idle_monitor_is_a_noop_without_a_control_url(mlx_control, monkeypatch):
    monkeypatch.setattr(mlx_control, "MLX_CONTROL_URL", None)
    monkeypatch.setattr(mlx_control, "_TICK_SECONDS", 0.01)
    monkeypatch.setattr(mlx_control, "IDLE_SECONDS", 0.0)

    async def run_briefly():
        task = asyncio.create_task(mlx_control.idle_monitor_loop())
        await asyncio.sleep(0.05)
        done = task.done()
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        return done

    returned_immediately = asyncio.run(run_briefly())
    assert returned_immediately, "the loop must not spin at all without a control URL"


def test_a_completed_local_call_marks_activity(mlx_control, monkeypatch):
    from app.services import ai_service

    monkeypatch.setattr(mlx_control, "_last_activity", 0.0)

    async def one_call():
        async with ai_service._model_use("mlx-community/Qwen3-14B-4bit"):
            pass

    asyncio.run(one_call())

    assert mlx_control._last_activity > 0.0
