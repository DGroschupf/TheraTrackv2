"""Patient real-name encryption: vault-keyed v2 format, legacy fallbacks, and
the create/update/decrypt API flow (server encrypts at rest, re-auth to reveal,
legacy rows migrate on read)."""
import importlib

import pytest

from app.utils import encryption as enc
from app.utils import vault as vault_mod
from app.utils.auth import hash_password


@pytest.fixture()
def vault(tmp_path, monkeypatch):
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "vault.json"))
    importlib.reload(vault_mod)
    vault_mod.setup("alice", "correct horse")
    yield vault_mod
    vault_mod.lock()


# --- module -----------------------------------------------------------------

def test_v2_round_trip(vault):
    stored = enc.encrypt_name("Erika Mustermann")
    assert stored.startswith("v2:")
    assert "Erika" not in stored
    assert enc.decrypt_name(stored) == "Erika Mustermann"
    assert not enc.needs_migration(stored)


def test_v2_fails_with_a_different_vault_key(vault, tmp_path, monkeypatch):
    stored = enc.encrypt_name("Erika Mustermann")
    # Simulate "same DB, different device": a fresh vault with another MK.
    vault.lock()
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "other-vault.json"))
    vault.setup("alice", "correct horse")
    with pytest.raises(enc.NameDecryptionError):
        enc.decrypt_name(stored)


def test_legacy_plaintext_is_returned_and_flagged(vault):
    assert enc.decrypt_name("Max Mustermann") == "Max Mustermann"
    assert enc.needs_migration("Max Mustermann")
    assert not enc.looks_like_legacy_token("Max Mustermann")


def test_legacy_password_token(vault):
    token = enc.encrypt_data("Max Mustermann", "old master pw")
    assert enc.looks_like_legacy_token(token)
    assert enc.decrypt_name(token, legacy_password="old master pw") == "Max Mustermann"
    with pytest.raises(enc.NameDecryptionError):
        enc.decrypt_name(token, legacy_password="wrong")
    with pytest.raises(enc.NameDecryptionError):
        enc.decrypt_name(token)


def test_v2_works_without_vault_via_server_secret(tmp_path, monkeypatch):
    # Cloud deployment: no vault; key comes from the server secret (same rule as
    # media_crypto), so names are still encrypted at rest and decryptable.
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "none.json"))
    importlib.reload(vault_mod)
    monkeypatch.setenv("MEDIA_ENCRYPTION_KEY", "server-secret")
    assert not vault_mod.is_unlocked()
    stored = enc.encrypt_name("Cloud Patient")
    assert enc.decrypt_name(stored) == "Cloud Patient"


# --- API --------------------------------------------------------------------

@pytest.fixture()
def patients_client(db, vault):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    import app.api.dependencies as deps
    from app.api import patients as patients_api
    from app.db.model.model import User

    user = User(username="alice", email="a@example.com", hashed_password=hash_password("correct horse"))
    db.add(user)
    db.commit()

    app = FastAPI()
    app.include_router(patients_api.router, prefix="/api/patients")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app), db, user


def _mapping(db, patient_id):
    from app.db.model.model import Patient

    db.expire_all()
    return db.query(Patient).get(patient_id).pseudonym_mapping


def test_create_encrypts_and_decrypt_requires_login_password(patients_client):
    client, db, _ = patients_client
    r = client.post("/api/patients/", json={"pseudonym": "P-1", "encrypted_name": "Erika Mustermann"})
    assert r.status_code == 200, r.text
    pid = r.json()["id"]

    stored = _mapping(db, pid).patient_name_encrypted
    assert stored.startswith("v2:") and "Erika" not in stored

    r = client.post(f"/api/patients/{pid}/decrypt", json={"master_password": "wrong"})
    assert r.status_code == 400

    r = client.post(f"/api/patients/{pid}/decrypt", json={"master_password": "correct horse"})
    assert r.status_code == 200
    assert r.json()["decrypted_name"] == "Erika Mustermann"


def test_update_with_empty_name_keeps_existing_mapping(patients_client):
    client, db, _ = patients_client
    pid = client.post("/api/patients/", json={"pseudonym": "P-1", "encrypted_name": "Erika"}).json()["id"]
    before = _mapping(db, pid).patient_name_encrypted

    # The edit form cannot display the encrypted name and submits "" — that
    # used to overwrite the mapping and make decryption impossible.
    r = client.put(f"/api/patients/{pid}", json={"pseudonym": "P-1b", "encrypted_name": ""})
    assert r.status_code == 200, r.text
    assert _mapping(db, pid).patient_name_encrypted == before

    r = client.put(f"/api/patients/{pid}", json={"encrypted_name": "Erika Neu"})
    assert r.status_code == 200
    r = client.post(f"/api/patients/{pid}/decrypt", json={"master_password": "correct horse"})
    assert r.json()["decrypted_name"] == "Erika Neu"


def test_legacy_plaintext_row_decrypts_and_migrates(patients_client):
    from app.db.model.model import Patient, PseudonymMapping

    client, db, user = patients_client
    m = PseudonymMapping(patient_name_encrypted="Max Mustermann", nonce="00")
    db.add(m)
    db.flush()
    p = Patient(user_id=user.id, pseudonym="P-old", pseudonym_mapping_id=m.id)
    db.add(p)
    db.commit()

    r = client.post(f"/api/patients/{p.id}/decrypt", json={"master_password": "correct horse"})
    assert r.status_code == 200
    assert r.json()["decrypted_name"] == "Max Mustermann"
    migrated = _mapping(db, p.id).patient_name_encrypted
    assert migrated.startswith("v2:")
    assert enc.decrypt_name(migrated) == "Max Mustermann"


def test_legacy_password_token_row_decrypts_with_old_master_password(patients_client):
    from app.db.model.model import Patient, PseudonymMapping

    client, db, user = patients_client
    m = PseudonymMapping(patient_name_encrypted=enc.encrypt_data("Max", "old master pw"), nonce="00")
    db.add(m)
    db.flush()
    p = Patient(user_id=user.id, pseudonym="P-old", pseudonym_mapping_id=m.id)
    db.add(p)
    db.commit()

    r = client.post(f"/api/patients/{p.id}/decrypt", json={"master_password": "correct horse"})
    assert r.status_code == 400  # login password is not the legacy master password
    r = client.post(f"/api/patients/{p.id}/decrypt", json={"master_password": "old master pw"})
    assert r.status_code == 200 and r.json()["decrypted_name"] == "Max"
    assert _mapping(db, p.id).patient_name_encrypted.startswith("v2:")


def test_v2_row_from_other_device_gives_clear_error(patients_client, tmp_path, monkeypatch):
    client, _db, _ = patients_client
    pid = client.post("/api/patients/", json={"pseudonym": "P-1", "encrypted_name": "Erika"}).json()["id"]

    vault_mod.lock()
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "device-b.json"))
    vault_mod.setup("alice", "correct horse")

    r = client.post(f"/api/patients/{pid}/decrypt", json={"master_password": "correct horse"})
    assert r.status_code == 409
    assert "vault.json" in r.json()["detail"]
