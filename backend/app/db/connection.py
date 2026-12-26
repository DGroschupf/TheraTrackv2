import os
from collections.abc import Generator
from contextlib import contextmanager

from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import NullPool, QueuePool

from app import paths

# Load environment variables from .env file
load_dotenv()

# Packaged desktop builds set THERATRACK_DATA_DIR (see app/paths.py); dev keeps
# the file next to the backend. An explicit DB_URL (Azure/Postgres, tests) wins.
DB_URL = os.getenv("DB_URL") or f"sqlite:///{paths.db_path()}"

_engine = None
_session_factory = None


class DatabaseLocked(RuntimeError):
    """Raised when the encrypted SQLite database is accessed before the vault is
    unlocked. The API layer maps this to HTTP 423 (Locked)."""


def _sqlite_path(url: str) -> str:
    """Extract the on-disk file path from a sqlite:/// URL."""
    return url.split("sqlite:///", 1)[1] if "sqlite:///" in url else url.split("sqlite://", 1)[1]


def _create_sqlite_engine():
    """SQLite engine encrypted with SQLCipher, keyed by the in-memory master key.

    The key is never read from disk or an env var — it is derived from the user's
    login password by the vault (see app/utils/vault.py). Until a user unlocks the
    vault, the database cannot be opened at all.
    """
    from app.utils import vault

    # A brand-new install (no vault yet) has no encrypted DB. Whole-DB encryption
    # is mandatory once set up, so refuse to open an unencrypted SQLite file here.
    if not vault.is_initialized():
        raise DatabaseLocked(
            "No vault configured yet — complete first-run setup before using the database."
        )
    if not vault.is_unlocked():
        raise DatabaseLocked("Database is locked — log in to unlock it.")

    try:
        import sqlcipher3  # from `sqlcipher3-binary` (Linux) or `sqlcipher3` (macOS)
    except ImportError as e:  # fail loud — never fall back to a plaintext DB
        raise RuntimeError(
            "The SQLCipher driver is not installed. Linux: "
            "`pip install sqlcipher3-binary`. macOS: `brew install sqlcipher` then "
            "build `sqlcipher3` against it (see backend/SECURITY.md → Installing the "
            "SQLCipher driver)."
        ) from e

    db_path = _sqlite_path(DB_URL)
    # Raw 32-byte key as 64 hex chars → SQLCipher uses it directly (no KDF). Hex
    # only, so there is nothing to escape / inject in the PRAGMA.
    key_hex = vault.get_master_key().hex()

    def _creator():
        conn = sqlcipher3.connect(db_path, check_same_thread=False)
        conn.execute(f"PRAGMA key = \"x'{key_hex}'\"")
        # Force key verification now so a bad key fails fast, not mid-request.
        conn.execute("SELECT count(*) FROM sqlite_master")
        return conn

    # Pass the real file URL (not "sqlite://") so SQLAlchemy uses the file dialect
    # + QueuePool. An empty "sqlite://" URL is treated as in-memory and selects
    # SingletonThreadPool, which closes per-thread connections under FastAPI's
    # threadpool — causing "Cannot operate on a closed database" on commit.
    # Connections still come from the creator (keyed sqlcipher3 connections).
    # pool_size/max_overflow raised above the SQLAlchemy default (5/10 = 15
    # total) — bulk protocol import queues one RAPTOR-indexing background task
    # per protocol, each holding a connection for the whole (LLM-backed) build,
    # so a large folder import can otherwise exhaust the default pool.
    return create_engine(
        DB_URL, creator=_creator, poolclass=QueuePool, pool_size=15, max_overflow=30,
    )


def probe_sqlcipher_key(db_path: str, master_key: bytes) -> bool:
    """True if ``db_path`` is a SQLCipher database that opens with ``master_key``.

    Used to validate a backup bundle *before* it replaces the live files: a DB
    and vault that do not belong together must never be installed."""
    try:
        import sqlcipher3
    except ImportError as e:  # same rule as the engine: never fall back to plaintext
        raise RuntimeError("The SQLCipher driver is not installed.") from e

    conn = sqlcipher3.connect(db_path)
    try:
        conn.execute(f"PRAGMA key = \"x'{master_key.hex()}'\"")
        conn.execute("SELECT count(*) FROM sqlite_master")
        return True
    except Exception:
        return False
    finally:
        conn.close()


def get_engine():
    """Get or create SQLAlchemy engine.

    For SQLite the engine is built lazily *after* the vault is unlocked, so it is
    only cached once a valid master key exists. Postgres is unaffected and relies
    on platform-level encryption (TDE).
    """
    global _engine
    if _engine is None:
        if DB_URL.startswith("sqlite"):
            _engine = _create_sqlite_engine()
        else:
            try:
                _engine = create_engine(DB_URL, pool_pre_ping=True)
            except Exception as e:
                print(f"Connection error, using NullPool: {e}")
                _engine = create_engine(DB_URL, poolclass=NullPool)
    return _engine


def reset_engine() -> None:
    """Dispose and drop the cached engine/session factory. Called on logout so
    that open encrypted connections are torn down when the vault relocks."""
    global _engine, _session_factory
    if _engine is not None:
        _engine.dispose()
    _engine = None
    _session_factory = None


def get_session_factory():
    """Get or create session factory"""
    global _session_factory
    if _session_factory is None:
        engine = get_engine()
        _session_factory = sessionmaker(bind=engine)
    return _session_factory


@contextmanager
def get_db_session() -> Generator[Session]:
    """Context manager for database sessions"""
    factory = get_session_factory()
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()
