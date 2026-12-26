"""Filesystem layout for user data.

Two very different situations share this module:

* **Dev / server**: everything is relative to the backend working directory
  (``backend/theratrack.db``, ``backend/uploads``, ``backend/data/chroma``) —
  exactly what it always was, so nothing changes for `uv run uvicorn`.
* **Packaged desktop app**: the app bundle is read-only (and on macOS
  signed — writing into it breaks the signature), so Electron passes
  ``THERATRACK_DATA_DIR`` pointing at the per-user data directory and every
  writable artifact lands there.

Individual overrides (``DB_URL``, ``VAULT_PATH``) still win, so tests that point
those at a tmp_path keep working.
"""

import os
from pathlib import Path

# backend/ — the repo checkout root for the Python side.
_BACKEND_ROOT = Path(__file__).resolve().parents[1]


def data_dir() -> Path:
    """Root of everything the app writes. Created on demand."""
    override = os.getenv("THERATRACK_DATA_DIR")
    root = Path(override).expanduser() if override else _BACKEND_ROOT
    root.mkdir(parents=True, exist_ok=True)
    return root


def db_path() -> Path:
    return data_dir() / "theratrack.db"


def vault_path() -> Path:
    return data_dir() / "vault.json"


def uploads_dir() -> Path:
    d = data_dir() / "uploads"
    d.mkdir(parents=True, exist_ok=True)
    return d


def upload_subdir(name: str) -> Path:
    d = uploads_dir() / name
    d.mkdir(parents=True, exist_ok=True)
    return d


def chroma_dir() -> Path:
    d = data_dir() / "data" / "chroma"
    d.mkdir(parents=True, exist_ok=True)
    return d
