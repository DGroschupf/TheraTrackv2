"""Residency policy for the local Ollama models.

Only meaningful when the Ollama backend is active. Under MLX the server owns
residency and the weights come out of the Hugging Face cache, so
`local_backend.MANAGES_RESIDENCY` / `CAN_PULL` are False and the call sites in
ai_service skip this module entirely; the functions here stay safe to call and
simply report an empty policy.

Only one model — whichever the user picked for chat — is allowed to stay
resident. Everything else (the multimodal vision model, the small inline
completion model) is loaded on demand and released again shortly after, so a
14B chat model, a 12B vision model and a 2B completer never occupy VRAM at the
same time. On a unified-memory Mac that ceiling is also the app's RAM ceiling.

Ollama decides residency per request from `keep_alive`, so the policy here is
just "which keep_alive does this call get". Switching chat models additionally
evicts the previous one instead of waiting out its timer.

The registry also tracks which tags are *currently being loaded*. A cold 14B
load is tens of seconds during which Ollama returns nothing, which is
indistinguishable from a hang; /api/ai/local-queue surfaces this so the UI can
say "Modell wird geladen".

Finally, it owns **acquisition**. Only the chat model is downloaded during the
app's first-run setup; the vision and inline-completion models are pulled the
first time something actually asks for them, because most users never touch
those features and each one is several GB. Ollama does not pull implicitly — a
request for a model it does not have returns `model '...' not found` — so
ensure_available() does it, once per tag, with the progress visible through the
same /api/ai/local-queue snapshot.
"""

import asyncio
import json
import logging
import os
import re
import time

logger = logging.getLogger(__name__)

# keep_alive for the chat-selected model: long enough to survive the pauses in a
# conversation, so the model the user is actually talking to never reloads.
KEEP_ALIVE_RESIDENT = os.environ.get("OLLAMA_KEEP_ALIVE_RESIDENT", "30m")

# keep_alive for on-demand models. Short, but deliberately not 0: inline
# completion fires in bursts while typing and background summary batches issue
# many calls back to back — unloading between them would reload the weights
# every few seconds. Set to "0" to evict the instant each call finishes.
KEEP_ALIVE_TRANSIENT = os.environ.get("OLLAMA_KEEP_ALIVE_TRANSIENT", "60s")

_DURATION_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*([smh]?)\s*$")
_UNIT_SECONDS = {"": 1, "s": 1, "m": 60, "h": 3600}

# The one tag allowed to stay loaded. None until a chat request names one.
_resident: str | None = None

# tag -> number of in-flight calls that found it cold and are loading it now.
_loading: dict[str, int] = {}

# tag -> monotonic deadline until which we believe Ollama still holds the model.
# Our own belief, not a query: it decides whether the *next* call counts as a
# load, and being wrong only mislabels a progress hint.
_loaded_until: dict[str, float] = {}


# Tags Ollama is known to have on disk. Only ever grows: a pull that finished is
# not going to un-finish, and eviction from VRAM (which does happen) is a
# different question, tracked by _loaded_until above.
_present: set[str] = set()

# tag -> the single in-flight pull for it, so N concurrent callers share one
# download instead of starting N.
_pulls: dict[str, "asyncio.Task[None]"] = {}
_pull_progress: dict[str, dict] = {}
_pull_lock = asyncio.Lock()


class ModelDownloading(RuntimeError):
    """A model is being pulled and this caller asked not to wait for it."""

    def __init__(self, tag: str, percent: float | None = None):
        self.tag = tag
        self.percent = percent
        shown = f" ({percent:.0f} %)" if percent is not None else ""
        super().__init__(f"Modell {tag} wird heruntergeladen{shown}.")


def _keep_alive_seconds(keep_alive: str | int | float) -> float:
    """Parse Ollama's keep_alive ("30m", "60s", 0, -1) into seconds."""
    if isinstance(keep_alive, (int, float)):
        return float(keep_alive)
    match = _DURATION_RE.match(str(keep_alive))
    if not match:
        return 0.0
    value, unit = match.groups()
    return float(value) * _UNIT_SECONDS[unit]


def keep_alive_for(tag: str) -> str | int:
    """The keep_alive this model's requests should carry."""
    return KEEP_ALIVE_RESIDENT if tag == _resident else KEEP_ALIVE_TRANSIENT


def resident_model() -> str | None:
    return _resident


def is_loaded(tag: str) -> bool:
    """Whether we believe Ollama still holds this model."""
    until = _loaded_until.get(tag)
    return until is not None and until > time.monotonic()


def begin_use(tag: str) -> bool:
    """Register a call against `tag`. Returns True if it has to load the model.

    A caller that gets True is on the hook for the visible load and is counted
    in the snapshot until it calls end_use().
    """
    if is_loaded(tag):
        return False
    _loading[tag] = _loading.get(tag, 0) + 1
    return True


def end_use(tag: str, was_loading: bool, keep_alive: str | int | None = None) -> None:
    """Close out a call: the model is now loaded for keep_alive seconds."""
    if was_loading:
        remaining = _loading.get(tag, 1) - 1
        if remaining > 0:
            _loading[tag] = remaining
        else:
            _loading.pop(tag, None)
    seconds = _keep_alive_seconds(
        keep_alive if keep_alive is not None else keep_alive_for(tag)
    )
    if seconds > 0:
        _loaded_until[tag] = time.monotonic() + seconds
    else:
        # keep_alive <= 0 means Ollama drops it as soon as the call returns.
        _loaded_until.pop(tag, None)


def forget(tag: str) -> None:
    """Drop our belief that `tag` is loaded (after an eviction or a failure)."""
    _loaded_until.pop(tag, None)


def set_chat_model(tag: str) -> None:
    """Make `tag` the resident model and evict the one it replaces.

    Called from the chat paths, which is where "selected for chat" is actually
    observable — the frontend sends its pick on every request as X-AI-Model.
    """
    global _resident
    if tag == _resident:
        return
    previous, _resident = _resident, tag
    logger.info("resident local model: %s -> %s", previous, tag)
    if previous and previous != tag:
        # Fire-and-forget: freeing the old weights must not delay the reply the
        # user is waiting on, and Ollama evicts on its own timer if this fails.
        asyncio.create_task(unload(previous))


async def unload(tag: str) -> None:
    """Ask Ollama to drop `tag` from memory now (keep_alive 0, no generation)."""
    import httpx

    from app.services.ai_service import OLLAMA_BASE_URL

    forget(tag)
    url = OLLAMA_BASE_URL.replace("/v1/", "") + "/api/generate"
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(url, json={"model": tag, "keep_alive": 0})
            resp.raise_for_status()
        logger.info("unloaded local model %s", tag)
    except Exception as exc:  # noqa: BLE001 - eviction is best-effort
        logger.warning("could not unload local model %s: %s", tag, exc)


async def loaded_models() -> list[dict]:
    """Ground truth from Ollama's /api/ps — what is actually in memory."""
    import httpx

    from app.services.ai_service import OLLAMA_BASE_URL

    url = OLLAMA_BASE_URL.replace("/v1/", "") + "/api/ps"
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            data = resp.json()
    except Exception as exc:  # noqa: BLE001 - status display only
        logger.debug("could not read loaded models: %s", exc)
        return []
    return [
        {
            "model": m.get("model") or m.get("name"),
            "size_vram": m.get("size_vram"),
            "expires_at": m.get("expires_at"),
        }
        for m in (data.get("models") or [])
    ]


def _ollama_api(path: str) -> str:
    from app.services.ai_service import OLLAMA_BASE_URL

    return OLLAMA_BASE_URL.replace("/v1/", "") + path


async def installed_tags() -> set[str]:
    """What Ollama has on disk right now."""
    import httpx

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(_ollama_api("/api/tags"))
            resp.raise_for_status()
            data = resp.json()
    except Exception as exc:  # noqa: BLE001 - treated as "nothing known"
        logger.debug("could not list local models: %s", exc)
        return set()
    return {m.get("name") for m in (data.get("models") or []) if m.get("name")}


async def _pull(tag: str) -> None:
    """Download `tag` into Ollama, recording progress as it goes.

    Ollama streams NDJSON status lines with per-layer `completed`/`total`; that
    is what the settings UI renders as a download bar.
    """
    import httpx

    logger.info("pulling local model %s", tag)
    _pull_progress[tag] = {"status": "Start", "percent": 0.0}
    # No overall timeout: this is a multi-GB download. The connect timeout still
    # fails fast if Ollama is not up.
    timeout = httpx.Timeout(None, connect=10.0)
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            async with client.stream(
                "POST", _ollama_api("/api/pull"), json={"model": tag, "stream": True}
            ) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("error"):
                        raise RuntimeError(msg["error"])
                    completed, total = msg.get("completed"), msg.get("total")
                    progress = {"status": msg.get("status") or ""}
                    if isinstance(completed, (int, float)) and total:
                        progress |= {
                            "completed": completed,
                            "total": total,
                            "percent": 100.0 * completed / total,
                        }
                    _pull_progress[tag] = progress
        _present.add(tag)
        logger.info("pulled local model %s", tag)
    finally:
        _pull_progress.pop(tag, None)
        _pulls.pop(tag, None)


async def ensure_available(tag: str, *, wait: bool = True) -> None:
    """Make sure Ollama has `tag`, downloading it on first use.

    `wait=False` starts the download but refuses to block on it, raising
    ModelDownloading instead — for callers that fire constantly (inline
    completion) and must not hang on a multi-GB pull.
    """
    if tag in _present:
        return

    async with _pull_lock:
        task = _pulls.get(tag)
        if task is None:
            tags = await installed_tags()
            if tag in tags or f"{tag}:latest" in tags:
                _present.add(tag)
                return
            task = asyncio.create_task(_pull(tag))
            _pulls[tag] = task

    if not wait:
        raise ModelDownloading(tag, _pull_progress.get(tag, {}).get("percent"))
    await task


async def snapshot() -> dict:
    """Residency state for the settings/chat UI."""
    from app.services import local_backend

    if not local_backend.MANAGES_RESIDENCY:
        # MLX: no residency policy, no pulls, and the process may currently be
        # stopped by our own idle timer (see mlx_residency.py) — probe it so
        # the UI can tell "loaded" from "idled out" instead of always
        # claiming the chat model is resident.
        import httpx

        loaded = []
        try:
            async with httpx.AsyncClient(timeout=1.0) as client:
                resp = await client.get(local_backend.BASE_URL + "models")
                resp.raise_for_status()
            loaded = [{"model": local_backend.MODEL_CHAT, "size_vram": None, "expires_at": None}]
        except Exception:  # noqa: BLE001 - not running is a normal, expected state
            pass

        return {
            "backend": local_backend.BACKEND,
            "resident": local_backend.MODEL_CHAT,
            "loading": [],
            "downloading": {},
            "loaded": loaded,
            "keep_alive": {},
        }

    return {
        "backend": local_backend.BACKEND,
        "resident": _resident,
        "loading": sorted(_loading),
        "downloading": {tag: dict(p) for tag, p in _pull_progress.items()},
        "loaded": await loaded_models(),
        "keep_alive": {
            "resident": KEEP_ALIVE_RESIDENT,
            "transient": KEEP_ALIVE_TRANSIENT,
        },
    }
