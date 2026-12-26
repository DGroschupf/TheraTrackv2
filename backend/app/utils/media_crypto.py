"""At-rest encryption for session recordings (audio/video).

Recordings hold PHI, so they are stored encrypted on disk and only decrypted
when an authenticated user streams them through the API. Even if the raw file
is exposed (e.g. via the static uploads mount), it is ciphertext.

Key source, in order:
1. The unlocked vault's master key (desktop) — the same password-derived key
   that encrypts the database, so recordings share the DB's zero-knowledge
   protection and no separate secret is needed.
2. `MEDIA_ENCRYPTION_KEY` / `SECRET_KEY` (server deployments without the vault,
   e.g. Azure/Postgres) — never hardcoded per-file.

Decryption of a value that isn't valid ciphertext falls back to returning it
unchanged, so recordings created before this feature (plaintext) keep working.
"""
import base64
import hashlib
import os

from cryptography.fernet import Fernet, InvalidToken


def _fernet() -> Fernet:
    from app.utils import vault

    if vault.is_unlocked():
        # Derive a Fernet key from the vault master key (kept in memory only).
        secret_bytes = vault.get_master_key()
    else:
        secret_bytes = (
            os.environ.get("MEDIA_ENCRYPTION_KEY")
            or os.environ.get("SECRET_KEY")
            or "your-secret-key-change-in-production"
        ).encode()
    key = base64.urlsafe_b64encode(hashlib.sha256(secret_bytes).digest())
    return Fernet(key)


def encrypt_bytes(data: bytes) -> bytes:
    return _fernet().encrypt(data)


def decrypt_bytes(blob: bytes) -> bytes:
    """Decrypt ciphertext; pass through legacy plaintext recordings untouched."""
    try:
        return _fernet().decrypt(blob)
    except InvalidToken:
        return blob
