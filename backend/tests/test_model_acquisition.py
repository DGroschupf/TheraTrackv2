"""Only the chat model is installed up front; the rest arrive on first use.

Ollama does not pull implicitly — asking for a model it lacks just fails — so
the registry has to do it. These cover the parts that are easy to get wrong:
pulling once for N concurrent callers, and never blocking the inline completer
on a multi-GB download.
"""
import asyncio

import pytest

from app.services import ai_service
from app.services import model_registry as mr


@pytest.fixture(autouse=True)
def clean_registry(ollama_backend):
    def reset():
        mr._present.clear()
        mr._pulls.clear()
        mr._pull_progress.clear()
        mr._loading.clear()
        mr._loaded_until.clear()

    reset()
    yield
    reset()


def _fake_tags(monkeypatch, tags):
    async def installed():
        return set(tags)

    monkeypatch.setattr(mr, "installed_tags", installed)


def _fake_pull(monkeypatch, *, delay=0.0, fail=None):
    """Replace the real download with a counter, keeping _pull's contract."""
    calls = []

    async def pull(tag):
        calls.append(tag)
        mr._pull_progress[tag] = {"percent": 42.0, "status": "pulling"}
        try:
            if delay:
                await asyncio.sleep(delay)
            if fail:
                raise RuntimeError(fail)
            mr._present.add(tag)
        finally:
            mr._pull_progress.pop(tag, None)
            mr._pulls.pop(tag, None)

    monkeypatch.setattr(mr, "_pull", pull)
    return calls


def test_an_installed_model_is_not_pulled(monkeypatch):
    _fake_tags(monkeypatch, {"qwen3:14b"})
    calls = _fake_pull(monkeypatch)

    asyncio.run(mr.ensure_available("qwen3:14b"))

    assert calls == []


def test_a_latest_tag_counts_as_installed(monkeypatch):
    """Ollama reports an untagged pull as "<name>:latest"."""
    _fake_tags(monkeypatch, {"qwen3:14b:latest"})
    calls = _fake_pull(monkeypatch)

    asyncio.run(mr.ensure_available("qwen3:14b"))

    assert calls == []


def test_a_missing_model_is_pulled_once_for_concurrent_callers(monkeypatch):
    _fake_tags(monkeypatch, set())
    calls = _fake_pull(monkeypatch, delay=0.01)

    async def scenario():
        await asyncio.gather(*(mr.ensure_available("qwen3.5:2b") for _ in range(5)))

    asyncio.run(scenario())

    assert calls == ["qwen3.5:2b"], "five callers must share one download"
    assert mr._pulls == {}


def test_the_result_is_cached_so_the_second_call_asks_nobody(monkeypatch):
    _fake_tags(monkeypatch, set())
    calls = _fake_pull(monkeypatch)

    async def scenario():
        await mr.ensure_available("qwen3.5:2b")

        async def explode():
            raise AssertionError("installed_tags must not be queried again")

        monkeypatch.setattr(mr, "installed_tags", explode)
        await mr.ensure_available("qwen3.5:2b")

    asyncio.run(scenario())

    assert calls == ["qwen3.5:2b"]


def test_a_failed_pull_is_raised_and_can_be_retried(monkeypatch):
    _fake_tags(monkeypatch, set())
    calls = _fake_pull(monkeypatch, fail="no space left on device")

    async def scenario():
        for _ in range(2):
            with pytest.raises(RuntimeError, match="no space left"):
                await mr.ensure_available("qwen3.5:2b")

    asyncio.run(scenario())

    assert calls == ["qwen3.5:2b", "qwen3.5:2b"], "a failure must not be cached"


def test_a_caller_that_cannot_wait_gets_told_it_is_downloading(monkeypatch):
    _fake_tags(monkeypatch, set())
    calls = _fake_pull(monkeypatch, delay=0.05)

    async def scenario():
        with pytest.raises(mr.ModelDownloading) as excinfo:
            await mr.ensure_available("qwen3.5:2b", wait=False)
        assert excinfo.value.tag == "qwen3.5:2b"
        # ...but the download it kicked off keeps running.
        await mr._pulls["qwen3.5:2b"]
        assert "qwen3.5:2b" in mr._present

    asyncio.run(scenario())

    assert calls == ["qwen3.5:2b"]


def test_inline_completion_never_waits_for_a_download(monkeypatch):
    """A pull takes minutes; the cursor cannot stall that long on a keystroke."""
    _fake_tags(monkeypatch, set())
    _fake_pull(monkeypatch, delay=0.05)

    async def explode(*a, **k):
        raise AssertionError("no generation may be attempted while pulling")

    monkeypatch.setattr(ai_service._client.chat.completions, "create", explode)

    assert asyncio.run(ai_service.inline_suggest("Der Patient")) == ""


def test_a_download_shows_up_in_the_status_snapshot(monkeypatch):
    """/api/ai/local-queue is where the UI learns a model is still arriving."""
    _fake_tags(monkeypatch, set())
    _fake_pull(monkeypatch, delay=0.05)

    async def no_ps():
        return []

    monkeypatch.setattr(mr, "loaded_models", no_ps)

    async def scenario():
        with pytest.raises(mr.ModelDownloading):
            await mr.ensure_available("qwen3.5:2b", wait=False)
        await asyncio.sleep(0)  # let the pull task actually start

        snap = await mr.snapshot()
        assert snap["downloading"]["qwen3.5:2b"]["percent"] == 42.0

        await mr._pulls["qwen3.5:2b"]
        assert (await mr.snapshot())["downloading"] == {}

    asyncio.run(scenario())
