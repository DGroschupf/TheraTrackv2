"""Concurrency behaviour of the patient-summary rebuild gate.

Covers the fan-out that caused an OOM: many rebuilds resident at once (a group
session, or a login resuming N stuck rows), each pinning a DB session and every
decrypted protocol body while only one of them could ever run.

Async entry points are driven with asyncio.run() from plain sync test functions.
"""
import asyncio

import pytest
from app.services import patient_summary_service as pss


@pytest.fixture(autouse=True)
def clean_gate_state():
    """Each test gets a fresh pending map and lock table."""
    pss._PENDING.clear()
    pss._PATIENT_LOCKS.clear()
    yield
    pss._PENDING.clear()
    pss._PATIENT_LOCKS.clear()


@pytest.fixture()
def recorder(monkeypatch):
    """Replace the real rebuild with a probe that tracks overlap and flags.

    The gate is re-created per test: asyncio.Semaphore binds to the loop that
    first awaits it, and every test runs its own loop.
    """
    monkeypatch.setattr(pss, "_REBUILD_GATE", asyncio.Semaphore(1))
    state = {"live": 0, "peak": 0, "runs": []}

    async def fake_rebuild(patient_id, full=False, scratch=False):
        state["live"] += 1
        state["peak"] = max(state["peak"], state["live"])
        try:
            await asyncio.sleep(0.01)  # hold the slot long enough to collide
            state["runs"].append((patient_id, full, scratch))
        finally:
            state["live"] -= 1

    monkeypatch.setattr(pss, "_rebuild_patient_summary", fake_rebuild)
    monkeypatch.setattr(pss, "_mark_updating", lambda patient_id: None)
    return state


def test_rebuilds_never_run_concurrently(recorder):
    """Ten patients queued at once still run one at a time."""
    async def scenario():
        await asyncio.gather(*[pss.rebuild_patient_summary(pid) for pid in range(10)])

    asyncio.run(scenario())

    assert recorder["peak"] == 1
    assert sorted(pid for pid, _, _ in recorder["runs"]) == list(range(10))


def test_queued_duplicates_coalesce_and_or_flags(recorder):
    """Requests stacking up behind the gate collapse into one run per patient."""
    async def scenario():
        # Patient 0 takes the single slot; patient 1's three requests queue behind it.
        await asyncio.gather(
            pss.rebuild_patient_summary(0),
            pss.rebuild_patient_summary(1, full=False, scratch=False),
            pss.rebuild_patient_summary(1, full=True, scratch=False),
            pss.rebuild_patient_summary(1, full=False, scratch=True),
        )

    asyncio.run(scenario())

    runs_for_1 = [r for r in recorder["runs"] if r[0] == 1]
    assert runs_for_1 == [(1, True, True)], "one run, carrying the OR-ed flags"


def test_request_during_a_running_rebuild_is_not_swallowed(recorder):
    """A save landing mid-rebuild must schedule a follow-up, not vanish.

    Coalescing only applies to work that has not started — otherwise the
    protocol that triggered the request would never reach the summary.
    """
    async def scenario():
        first = asyncio.ensure_future(pss.rebuild_patient_summary(7))
        await asyncio.sleep(0.005)  # let it clear the gate and start running
        assert recorder["live"] == 1
        await pss.rebuild_patient_summary(7)
        await first

    asyncio.run(scenario())

    assert [r for r in recorder["runs"] if r[0] == 7] == [(7, False, False)] * 2


def test_pending_map_drains(recorder):
    """No leaked entries — a stale one would suppress a later real rebuild."""
    async def scenario():
        await asyncio.gather(*[pss.rebuild_patient_summary(i % 3) for i in range(9)])

    asyncio.run(scenario())
    assert pss._PENDING == {}


def test_failing_rebuild_releases_the_gate(monkeypatch):
    """One patient blowing up must not wedge every other patient's summary."""
    monkeypatch.setattr(pss, "_REBUILD_GATE", asyncio.Semaphore(1))
    calls = []

    async def boom(patient_id, full=False, scratch=False):
        calls.append(patient_id)
        if patient_id == 0:
            raise RuntimeError("digest exploded")

    monkeypatch.setattr(pss, "_rebuild_patient_summary", boom)
    monkeypatch.setattr(pss, "_mark_updating", lambda patient_id: None)

    async def scenario():
        return await asyncio.gather(
            pss.rebuild_patient_summary(0),
            pss.rebuild_patient_summary(1),
            return_exceptions=True,
        )

    results = asyncio.run(scenario())

    assert isinstance(results[0], RuntimeError)
    assert results[1] is None
    assert sorted(calls) == [0, 1]
    assert pss._PENDING == {}
