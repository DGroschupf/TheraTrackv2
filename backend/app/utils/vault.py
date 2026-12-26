"""Password-unlocked master-key vault (envelope encryption).

A single random 32-byte **master key (MK)** encrypts the database (via SQLCipher)
and all at-rest PHI. MK itself is never stored in plaintext and never read from an
env var: it is persisted only *wrapped* by keys derived (PBKDF2-HMAC-SHA256) from
each user's password and from a one-time recovery code. "Unlocking" derives a
wrapping key from a supplied secret, decrypts MK into this process's memory, and
keeps it there until `lock()` or process exit.

Design constraints (see ENV_SETUP / security notes):
- **Desktop / single-worker backend only.** MK lives in this process's memory and
  is shared across requests. A multi-worker server (gunicorn -w N) would unlock MK
  in one worker only — do not use this there; use a KMS instead.
- **Zero-knowledge.** No key on disk, no env var, no escrow beyond the recovery
  code. Lose both the password and the recovery code → data is unrecoverable.
- The vault file holds only ciphertext (wrapped MK) + salts + usernames. Losing it
  is not a plaintext leak, but it *is* required to unlock — back it up alongside
  the DB.
"""
from __future__ import annotations

import base64
import json
import os
import secrets
import threading
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from app import paths

# OWASP 2023 minimum for PBKDF2-HMAC-SHA256.
_PBKDF2_ITERATIONS = 600_000
_MK_BYTES = 32  # SQLCipher raw key length

_lock = threading.Lock()
_master_key: bytes | None = None  # raw 32-byte MK once unlocked, else None


def _vault_path() -> Path:
    """Resolved at call time so tests can point VAULT_PATH at a temp file."""
    override = os.getenv("VAULT_PATH")
    return Path(override) if override else paths.vault_path()


def _derive(secret: str, salt: bytes) -> bytes:
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(), length=32, salt=salt, iterations=_PBKDF2_ITERATIONS
    )
    # Fernet needs a urlsafe-b64 32-byte key.
    return base64.urlsafe_b64encode(kdf.derive(secret.encode()))


def _wrap(mk: bytes, secret: str) -> dict:
    salt = secrets.token_bytes(16)
    token = Fernet(_derive(secret, salt)).encrypt(mk)
    return {"salt": base64.b64encode(salt).decode(), "wrapped": token.decode()}


def _unwrap(entry: dict, secret: str) -> bytes | None:
    salt = base64.b64decode(entry["salt"])
    try:
        return Fernet(_derive(secret, salt)).decrypt(entry["wrapped"].encode())
    except (InvalidToken, KeyError, ValueError):
        return None


def _load() -> dict:
    path = _vault_path()
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {"version": 1, "users": {}, "recovery": None}


def _save(vault: dict) -> None:
    path = _vault_path()
    path.write_text(json.dumps(vault, indent=2), encoding="utf-8")
    try:
        os.chmod(path, 0o600)  # owner-only
    except OSError:
        pass


# --- public API -----------------------------------------------------------

def vault_path() -> Path:
    """Where the vault file lives (``VAULT_PATH``, default ``vault.json``)."""
    return _vault_path()


def unwrap_from_file(path: Path, username: str, password: str) -> bytes | None:
    """Try to unwrap the MK stored in an arbitrary vault file (e.g. one inside
    an uploaded backup bundle) without touching this process's vault state.
    Returns the raw MK on success, else None."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    entry = (data.get("users") or {}).get(username) if isinstance(data, dict) else None
    if not entry:
        return None
    return _unwrap(entry, password)


def usernames_in_file(path: Path) -> list[str]:
    """Usernames that have a wrap in the given vault file (no secrets)."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    users = data.get("users") if isinstance(data, dict) else None
    return sorted(users.keys()) if isinstance(users, dict) else []


def is_initialized() -> bool:
    """True once a first user has set up the vault (MK exists, wrapped)."""
    return bool(_load().get("users"))


def is_unlocked() -> bool:
    return _master_key is not None


def get_master_key() -> bytes:
    """Raw 32-byte MK. Raises if the vault is locked."""
    if _master_key is None:
        raise RuntimeError("Vault is locked")
    return _master_key


def lock() -> None:
    """Drop MK from memory (logout / shutdown)."""
    global _master_key
    with _lock:
        _master_key = None


def setup(username: str, password: str) -> str:
    """First-run initialisation. Generates MK, wraps it by ``password`` and by a
    fresh recovery code, persists both, and unlocks the vault. Returns the
    recovery code — show it to the user once; it is not recoverable afterwards.
    """
    global _master_key
    with _lock:
        if _load().get("users"):
            raise RuntimeError("Vault already initialized")
        mk = secrets.token_bytes(_MK_BYTES)
        recovery_code = secrets.token_urlsafe(24)
        vault = {
            "version": 1,
            "users": {username: _wrap(mk, password)},
            "recovery": _wrap(mk, recovery_code),
        }
        _save(vault)
        _master_key = mk
    return recovery_code


def unlock(username: str, password: str) -> bool:
    """Derive the wrapping key from ``password`` and try to unwrap MK. Success
    both authenticates the user and unlocks the vault for the process."""
    global _master_key
    entry = _load().get("users", {}).get(username)
    if not entry:
        return False
    mk = _unwrap(entry, password)
    if mk is None:
        return False
    with _lock:
        _master_key = mk
    return True


def unlock_with_recovery(recovery_code: str) -> bool:
    """Unlock via the recovery code instead of a password."""
    global _master_key
    entry = _load().get("recovery")
    if not entry:
        return False
    mk = _unwrap(entry, recovery_code)
    if mk is None:
        return False
    with _lock:
        _master_key = mk
    return True


def add_user(username: str, password: str) -> None:
    """Wrap the (already unlocked) MK for a new user. Requires an unlocked vault —
    an existing user must be logged in to onboard another."""
    if _master_key is None:
        raise RuntimeError("Vault is locked")
    with _lock:
        vault = _load()
        if username in vault.get("users", {}):
            raise RuntimeError("User already exists in vault")
        vault.setdefault("users", {})[username] = _wrap(_master_key, password)
        _save(vault)


def change_password(username: str, old_password: str, new_password: str) -> bool:
    """Re-wrap MK for ``username`` under a new password. Does not touch data."""
    with _lock:
        vault = _load()
        entry = vault.get("users", {}).get(username)
        if not entry:
            return False
        mk = _unwrap(entry, old_password)
        if mk is None:
            return False
        vault["users"][username] = _wrap(mk, new_password)
        _save(vault)
    return True


def set_password(username: str, new_password: str) -> None:
    """(Re-)wrap MK for ``username`` under a new password using the in-memory MK.

    Requires an unlocked vault — used by the recovery flow (unlock with the
    recovery code, then set a new password) and to add a wrap for an existing
    DB user who has no vault entry yet. Does not touch data."""
    if _master_key is None:
        raise RuntimeError("Vault is locked")
    with _lock:
        vault = _load()
        vault.setdefault("users", {})[username] = _wrap(_master_key, new_password)
        _save(vault)


def reset_recovery_code() -> str:
    """Issue a fresh recovery code (requires unlocked vault). Returns it once."""
    if _master_key is None:
        raise RuntimeError("Vault is locked")
    with _lock:
        vault = _load()
        recovery_code = secrets.token_urlsafe(24)
        vault["recovery"] = _wrap(_master_key, recovery_code)
        _save(vault)
    return recovery_code
