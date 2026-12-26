"""EncryptedCollection: document payloads are ciphertext at rest, transparent to
callers. Uses a stub collection (no real ChromaDB) and the unlocked vault."""
import importlib

import pytest
from app.services import chroma_crypto
from app.utils import vault as vault_mod


class StubCollection:
    """Records exactly what was stored, and echoes it back on read — standing in
    for a real Chroma collection so we can inspect the at-rest bytes."""

    def __init__(self):
        self.stored_documents = None
        self.stored_ids = None

    def upsert(self, ids=None, embeddings=None, documents=None, metadatas=None):
        self.stored_ids = ids
        self.stored_documents = documents

    def query(self, **kwargs):
        # emulate Chroma's list-of-lists shape (one row per query embedding)
        return {"documents": [list(self.stored_documents)], "ids": [list(self.stored_ids)]}

    def get(self, **kwargs):
        return {"documents": list(self.stored_documents), "ids": list(self.stored_ids)}

    def delete(self, **kwargs):
        return "deleted"


@pytest.fixture()
def vault(tmp_path, monkeypatch):
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "vault.json"))
    importlib.reload(vault_mod)
    importlib.reload(chroma_crypto)
    yield vault_mod
    vault_mod.lock()


def test_documents_encrypted_at_rest_but_transparent_on_read(vault):
    vault.setup("alice", "pw")
    stub = StubCollection()
    col = chroma_crypto.wrap(stub)

    secret = "Patient klagt über Angstsymptome seit drei Wochen."
    col.upsert(ids=["n1"], embeddings=[[0.1, 0.2]], documents=[secret], metadatas=[{}])

    # what's on disk (the stub) must NOT contain the plaintext
    assert stub.stored_documents[0].startswith("enc:v1:")
    assert secret not in stub.stored_documents[0]

    # reads transparently decrypt
    assert col.get()["documents"][0] == secret
    assert col.query(query_embeddings=[[0.1, 0.2]])["documents"][0][0] == secret


def test_passthrough_when_locked(vault):
    # never set up / unlocked → no key → plaintext passthrough (server/TDE mode)
    stub = StubCollection()
    col = chroma_crypto.wrap(stub)
    col.upsert(ids=["n1"], embeddings=[[0.1]], documents=["plain text"], metadatas=[{}])
    assert stub.stored_documents == ["plain text"]
    assert col.get()["documents"] == ["plain text"]


def test_non_document_methods_pass_through(vault):
    vault.setup("alice", "pw")
    stub = StubCollection()
    col = chroma_crypto.wrap(stub)
    assert col.delete(ids=["n1"]) == "deleted"


def test_legacy_plaintext_still_readable(vault):
    vault.setup("alice", "pw")
    stub = StubCollection()
    stub.stored_documents = ["old plaintext chunk"]  # written before encryption
    stub.stored_ids = ["n1"]
    col = chroma_crypto.wrap(stub)
    assert col.get()["documents"] == ["old plaintext chunk"]
