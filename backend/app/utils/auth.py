import hashlib

import bcrypt


def _prepare(password: str) -> bytes:
    """Encode to bytes and enforce bcrypt's 72-byte input limit."""
    return password.encode("utf-8")[:72]


def hash_password(password: str) -> str:
    """Hash password using bcrypt (produces a standard ``$2b$`` hash)."""
    return bcrypt.hashpw(_prepare(password), bcrypt.gensalt()).decode("ascii")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a password against a bcrypt hash."""
    try:
        return bcrypt.checkpw(_prepare(plain_password), hashed_password.encode("ascii"))
    except (ValueError, TypeError):
        return False


def hash_master_password(password: str) -> str:
    """Hash master password for encryption key derivation (SHA-256)"""
    return hashlib.sha256(password.encode()).hexdigest()

