"""In-process notification bus for background-task progress.

Background tasks (summary rebuild, digest generation, indexing) run detached from
any request, so the UI cannot observe them by watching the response. Instead each
task pushes a small event here; the frontend polls `/api/notifications?since=<id>`
and turns new events into auto-dismissing toasts.

Deliberately in-memory and process-local: this is a single-user desktop app, the
events are ephemeral ("digest done"), and losing them on restart is harmless. A
bounded ring buffer keeps memory flat. Thread-safe because FastAPI background
tasks may run on the threadpool.
"""

import itertools
import threading
import time

_lock = threading.Lock()
_events: list[dict] = []
_ids = itertools.count(1)

# Keep only the most recent N events — a slow/absent poller must never grow this
# without bound.
_MAX_EVENTS = 200


def push(user_id: int, type: str, message: str, meta: dict | None = None) -> dict:
    """Append an event for one user and return it (with its assigned id)."""
    with _lock:
        event = {
            "id": next(_ids),
            "user_id": user_id,
            "type": type,
            "message": message,
            "meta": meta or {},
            "ts": time.time(),
        }
        _events.append(event)
        if len(_events) > _MAX_EVENTS:
            del _events[: len(_events) - _MAX_EVENTS]
        return event


def since(user_id: int, cursor: int) -> list[dict]:
    """Events for this user with id greater than `cursor`, oldest first."""
    with _lock:
        return [e for e in _events if e["id"] > cursor and e["user_id"] == user_id]


def latest_id() -> int:
    """Highest id issued so far (0 if none) — used as the next poll cursor."""
    with _lock:
        return _events[-1]["id"] if _events else 0
