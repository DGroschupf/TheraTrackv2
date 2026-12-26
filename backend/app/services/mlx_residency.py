"""Idle-unload policy for the MLX backend.

`mlx_lm.server` (see the installed package's server.py, class `ModelProvider`)
holds exactly one model in process memory, has no `keep_alive` concept, no idle
timeout, and no unload endpoint — unlike Ollama, which manages its own
residency internally (see model_registry.py). The only way to actually free
that memory, and any swap backing it, is to kill the process; the OS reclaims
everything the instant it exits. Reloading means starting it again from
scratch.

That process is owned and spawned by Electron (electron/main.js), which has no
visibility into when the model is actually being used. This module owns the
opposite half: the backend sees every local call (through ai_service._model_use)
and decides when the server has been idle long enough to stop, then asks
Electron — over a small loopback HTTP control server — to stop or restart it.

Only active when MLX_CONTROL_URL is set, which Electron only provides when it
is both the active backend (Apple Silicon) and running under Electron at all.
A bare `uv run uvicorn` dev checkout has no control URL, so everything here is
a no-op there — MLX behaves as it always has, resident for the life of the
process a developer started by hand.
"""

import asyncio
import logging
import os
import time

logger = logging.getLogger(__name__)

MLX_CONTROL_URL = os.environ.get("MLX_CONTROL_URL")

# How long the server may sit unused before it is stopped. Comfortably larger
# than any single generation (the request timeout itself, DEFAULT_TIMEOUT in
# local_backend.py, tops out at the same 900s scale), so a call in flight is
# never killed mid-response.
IDLE_SECONDS = float(os.environ.get("MLX_IDLE_SECONDS", "900"))

_TICK_SECONDS = 30.0

# Electron already waits for MLX to answer before starting the backend, so a
# freshly started process begins believing it is up.
_running_believed = True
_last_activity = time.monotonic()


def mark_activity() -> None:
    global _last_activity
    _last_activity = time.monotonic()


async def ensure_running() -> None:
    """Call before every local MLX request. Restarts the server if our own
    idle timer already stopped it; otherwise just records activity."""
    global _running_believed
    mark_activity()
    if _running_believed or not MLX_CONTROL_URL:
        return

    import httpx

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(f"{MLX_CONTROL_URL}/mlx/ensure")
            resp.raise_for_status()
        _running_believed = True
        logger.info("mlx server restarted after idle-unload")
    except Exception as exc:  # noqa: BLE001 - the actual request below surfaces the real error
        logger.warning("could not restart mlx server: %s", exc)


async def idle_monitor_loop() -> None:
    """Background loop: stop the mlx server once it has sat idle past
    IDLE_SECONDS. No-op forever if MLX_CONTROL_URL is unset."""
    if not MLX_CONTROL_URL:
        return

    global _running_believed

    import httpx

    while True:
        await asyncio.sleep(_TICK_SECONDS)
        if not _running_believed:
            continue
        if time.monotonic() - _last_activity < IDLE_SECONDS:
            continue

        # Flip before the await: any request landing after this point sees
        # _running_believed == False and goes through ensure_running()'s
        # restart path instead of hitting a server we are about to kill.
        _running_believed = False
        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                resp = await client.post(f"{MLX_CONTROL_URL}/mlx/stop")
                resp.raise_for_status()
            logger.info("mlx server stopped after %.0fs idle", IDLE_SECONDS)
        except Exception as exc:  # noqa: BLE001 - best-effort, matches Ollama's unload()
            logger.warning("could not stop idle mlx server: %s", exc)
