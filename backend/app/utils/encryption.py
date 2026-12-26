"""Field-level encryption for patient real names (pseudonym mappings).

The patient list only ever shows the pseudonym; the real name is stored in
``PseudonymMapping.patient_name_encrypted`` and must never be readable without
the key. Three storage formats exist and all three still decrypt:

``v2`` (current)
    ``v2:<fernet token>`` — Fernet keyed by the vault master key (MK). The MK is
    the same password-unlocked, in-memory key that encrypts the SQLite file,
    recordings and Chroma payloads, so the real name is protected by the same
    zero-knowledge scheme and, crucially, **travels with the vault**: a DB +
    ``vault.json`` bundle restored on another device decrypts with the user's
    password there too. On server deployments without the vault the key falls
    back to ``MEDIA_ENCRYPTION_KEY`` / ``SECRET_KEY`` (same rule as
    ``media_crypto``).

legacy token
    ``base64(fernet token)`` produced by :func:`encrypt_data` with a key derived
    (PBKDF2, fixed salt) from a separate "master password". Only decryptable if
    the caller still supplies that password. Nothing writes this format anymore.

legacy plaintext
    Earlier clients sent the real name unencrypted under the ``encrypted_name``
    field and the server stored it verbatim, which is why "Entschlüsselung" then
    failed for every patient (Fernet cannot decrypt plaintext). Such values are
    recognised and returned as-is so they can be re-encrypted (migrated) to
    ``v2`` on the next read/write.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import os

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.backends import default_backend
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

_V2_PREFIX = "v2:"
# base64("gAAAA…") — every Fernet token starts with version byte 0x80 + timestamp,
# which base64-encodes to this prefix. Used to tell legacy tokens from plaintext.
_LEGACY_TOKEN_PREFIX = "Z0FBQUF"
_KEY_CONTEXT = b"theratrack:patient-name:v2:"


class NameDecryptionError(Exception):
    """The stored name cannot be decrypted with the available key(s)."""


# --- v2: vault-master-key based --------------------------------------------

def _secret_bytes() -> bytes:
    """Key material: the unlocked vault MK, else the server-side secret."""
    from app.utils import vault

    if vault.is_unlocked():
        return vault.get_master_key()
    return (
        os.environ.get("MEDIA_ENCRYPTION_KEY")
        or os.environ.get("SECRET_KEY")
        or "your-secret-key-change-in-production"
    ).encode()


def _fernet() -> Fernet:
    # Domain-separated from the media/Chroma keys derived from the same MK.
    key = base64.urlsafe_b64encode(hashlib.sha256(_KEY_CONTEXT + _secret_bytes()).digest())
    return Fernet(key)


def is_v2(stored: str | None) -> bool:
    return isinstance(stored, str) and stored.startswith(_V2_PREFIX)


def looks_like_legacy_token(stored: str | None) -> bool:
    """True for values written by the old password-derived :func:`encrypt_data`."""
    return isinstance(stored, str) and stored.startswith(_LEGACY_TOKEN_PREFIX)


def encrypt_name(plaintext: str) -> str:
    """Encrypt a real name for storage (current ``v2`` format)."""
    return _V2_PREFIX + _fernet().encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_name(stored: str, legacy_password: str | None = None) -> str:
    """Decrypt a stored real name in any of the supported formats.

    ``legacy_password`` is only consulted for legacy password-derived tokens.
    Raises :class:`NameDecryptionError` when nothing applies — for ``v2`` that
    means the vault key does not match the one that wrote the value (e.g. a DB
    restored without its ``vault.json``).
    """
    if is_v2(stored):
        try:
            return _fernet().decrypt(stored[len(_V2_PREFIX):].encode("ascii")).decode("utf-8")
        except (InvalidToken, ValueError, UnicodeDecodeError) as e:
            raise NameDecryptionError(
                "Name was encrypted with a different vault key"
            ) from e

    if looks_like_legacy_token(stored):
        if legacy_password:
            try:
                return decrypt_data(stored, legacy_password)
            except (InvalidToken, ValueError, binascii.Error, UnicodeDecodeError):
                pass
        raise NameDecryptionError("Legacy-encrypted name: master password required")

    # Legacy plaintext (old client never encrypted). Hand it back so the caller
    # can migrate it to v2.
    return stored


def needs_migration(stored: str | None) -> bool:
    return bool(stored) and not is_v2(stored)


# --- legacy: password-derived (read-only support) ---------------------------

def derive_key_from_password(password: str, salt: bytes | None = None) -> bytes:
    """Derive the legacy encryption key from a password using PBKDF2."""
    if salt is None:
        salt = b'theratrack_salt'

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=100000,
        backend=default_backend()
    )
    key = base64.urlsafe_b64encode(kdf.derive(password.encode()))
    return key


def encrypt_data(data: str, password: str) -> str:
    """Legacy: encrypt with a password-derived key. Kept for tests/migration
    only — new writes go through :func:`encrypt_name`."""
    key = derive_key_from_password(password)
    f = Fernet(key)
    encrypted = f.encrypt(data.encode())
    return base64.b64encode(encrypted).decode()


def decrypt_data(encrypted_data: str, password: str) -> str:
    """Legacy: decrypt a value written by :func:`encrypt_data`."""
    key = derive_key_from_password(password)
    f = Fernet(key)
    encrypted_bytes = base64.b64decode(encrypted_data.encode())
    decrypted = f.decrypt(encrypted_bytes)
    return decrypted.decode()
