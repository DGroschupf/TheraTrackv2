"""Transparent at-rest encryption for ChromaDB document payloads.

The vector store persists the same clinical text as the database (protocol
chunks, RAPTOR summaries, wiki text) under ``backend/data/chroma/``. SQLCipher
only covers the SQLite file, not this directory, so without this the text would
sit in plaintext on disk.

``EncryptedCollection`` wraps a Chroma collection and, using the unlocked vault
master key, encrypts the ``documents`` field on write (upsert/add) and decrypts
it on read (query/get). Embeddings are computed from the plaintext *before* the
wrapper sees the call, so semantic search keeps working — only the stored,
human-readable payload is ciphertext.

When the vault is locked (server deployments that don't use it, or tests),
everything passes through unchanged — those rely on platform disk encryption.
Legacy plaintext payloads decrypt-as-passthrough, so a store written before this
feature keeps working.
"""
from __future__ import annotations

import base64
import hashlib
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

_PREFIX = "enc:v1:"  # marks a value this module encrypted


def _fernet() -> Fernet | None:
    """Fernet keyed by the vault master key, or None when the vault is locked."""
    from app.utils import vault

    if not vault.is_unlocked():
        return None
    key = base64.urlsafe_b64encode(hashlib.sha256(vault.get_master_key()).digest())
    return Fernet(key)


def _enc_one(text: Any, f: Fernet) -> Any:
    if not isinstance(text, str):
        return text
    return _PREFIX + f.encrypt(text.encode()).decode()


def _dec_one(value: Any, f: Fernet | None) -> Any:
    if not isinstance(value, str) or not value.startswith(_PREFIX):
        return value  # legacy plaintext or non-string → leave as-is
    if f is None:
        return value  # locked: cannot decrypt, hand back the ciphertext marker
    try:
        return f.decrypt(value[len(_PREFIX):].encode()).decode()
    except InvalidToken:
        return value


def _encrypt_documents(documents: Any) -> Any:
    f = _fernet()
    if f is None or documents is None:
        return documents
    return [_enc_one(d, f) for d in documents]


def _decrypt_field(value: Any, f: Fernet | None) -> Any:
    """Decrypt a ``documents`` value that may be a flat list (get) or a list of
    lists (query returns one list per query embedding)."""
    if value is None:
        return value
    if value and isinstance(value[0], list):
        return [[_dec_one(d, f) for d in inner] for inner in value]
    return [_dec_one(d, f) for d in value]


class EncryptedCollection:
    """Proxy around a Chroma collection: encrypts document payloads on write,
    decrypts them on read. All other attributes/methods pass straight through."""

    def __init__(self, collection: Any):
        self._c = collection

    def __getattr__(self, name: str) -> Any:
        # delete, count, name, etc. — untouched
        return getattr(self._c, name)

    def upsert(self, *args, documents=None, **kwargs):
        return self._c.upsert(*args, documents=_encrypt_documents(documents), **kwargs)

    def add(self, *args, documents=None, **kwargs):
        return self._c.add(*args, documents=_encrypt_documents(documents), **kwargs)

    def query(self, *args, **kwargs):
        result = self._c.query(*args, **kwargs)
        if isinstance(result, dict) and result.get("documents") is not None:
            result["documents"] = _decrypt_field(result["documents"], _fernet())
        return result

    def get(self, *args, **kwargs):
        result = self._c.get(*args, **kwargs)
        if isinstance(result, dict) and result.get("documents") is not None:
            result["documents"] = _decrypt_field(result["documents"], _fernet())
        return result


def wrap(collection: Any) -> EncryptedCollection:
    """Wrap a Chroma collection so document payloads are encrypted at rest."""
    return EncryptedCollection(collection)


class EncryptedClient:
    """Proxy around a Chroma client whose ``get_collection`` /
    ``get_or_create_collection`` return encrypted collections. Everything else
    (list_collections, delete_collection, …) passes through."""

    def __init__(self, client: Any):
        self._client = client

    def __getattr__(self, name: str) -> Any:
        return getattr(self._client, name)

    def get_collection(self, *args, **kwargs) -> EncryptedCollection:
        return wrap(self._client.get_collection(*args, **kwargs))

    def get_or_create_collection(self, *args, **kwargs) -> EncryptedCollection:
        return wrap(self._client.get_or_create_collection(*args, **kwargs))


def wrap_client(client: Any) -> EncryptedClient:
    """Wrap a Chroma client so every collection it hands out is encrypted."""
    return EncryptedClient(client)
