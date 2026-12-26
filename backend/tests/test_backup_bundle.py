"""Portable encrypted backup bundle (DB + vault.json): creation, verified
restore onto another "device", and plaintext JSON export/import of real names."""
import importlib
import json
import sqlite3
import zipfile
from pathlib import Path

import pytest

from app.services import backup_service as bs
from app.utils import encryption as enc
from app.utils import vault as vault_mod


@pytest.fixture()
def device_a(tmp_path, monkeypatch):
    """A set-up install: vault with user alice, a (plain sqlite stand-in) DB."""
    root = tmp_path / "a"
    root.mkdir()
    monkeypatch.setenv("VAULT_PATH", str(root / "vault.json"))
    importlib.reload(vault_mod)
    vault_mod.setup("alice", "correct horse")
    db = root / "theratrack.db"
    sqlite3.connect(db).execute("CREATE TABLE t (x)").connection.commit()
    monkeypatch.setattr(bs, "DB_URL", f"sqlite:///{db}")
    monkeypatch.setattr(bs, "BACKUP_DIR", str(root / "backups"))
    # No SQLCipher in the test env: pretend the probe succeeds only when the
    # bundled key equals the one alice's vault wraps.
    mk = vault_mod.get_master_key()
    monkeypatch.setattr(bs, "_probe_bundle_db", lambda path, key: key == mk)
    yield root, db, mk
    vault_mod.lock()


def test_bundle_contains_db_vault_and_manifest(device_a):
    _root, db, _ = device_a
    bundle = bs.create_encrypted_bundle()
    with zipfile.ZipFile(bundle) as zf:
        names = set(zf.namelist())
        assert names == {"theratrack.db", "vault.json", "manifest.json"}
        manifest = json.loads(zf.read("manifest.json"))
        assert manifest["format"] == bs.BUNDLE_FORMAT
        assert manifest["users"] == ["alice"]
        assert zf.read("theratrack.db") == db.read_bytes()


def test_restore_onto_fresh_device(device_a, tmp_path, monkeypatch):
    _root, db, mk = device_a
    bundle = bs.create_encrypted_bundle()

    # "Device B": fresh install, no vault, no DB.
    root_b = tmp_path / "b"
    root_b.mkdir()
    vault_mod.lock()
    monkeypatch.setenv("VAULT_PATH", str(root_b / "vault.json"))
    db_b = root_b / "theratrack.db"
    monkeypatch.setattr(bs, "DB_URL", f"sqlite:///{db_b}")
    monkeypatch.setattr(bs, "BACKUP_DIR", str(root_b / "backups"))
    assert not vault_mod.is_initialized()

    info = bs.restore_encrypted_bundle(bundle, "alice", "correct horse")
    assert info["users"] == ["alice"]
    assert db_b.read_bytes() == db.read_bytes()
    assert vault_mod.is_initialized() and not vault_mod.is_unlocked()
    # The restored vault unlocks with the original password and yields the same
    # master key → everything encrypted on device A is readable on device B.
    assert vault_mod.unlock("alice", "correct horse")
    assert vault_mod.get_master_key() == mk
    assert not list((root_b / "backups").glob("_restore_*"))  # staging cleaned


def test_restore_rejects_wrong_password_without_touching_files(device_a):
    _root, db, _ = device_a
    bundle = bs.create_encrypted_bundle()
    before_db, before_vault = db.read_bytes(), Path(vault_mod.vault_path()).read_bytes()
    with pytest.raises(ValueError, match="Passwort"):
        bs.restore_encrypted_bundle(bundle, "alice", "wrong")
    with pytest.raises(ValueError, match="Passwort"):
        bs.restore_encrypted_bundle(bundle, "nobody", "correct horse")
    assert db.read_bytes() == before_db
    assert Path(vault_mod.vault_path()).read_bytes() == before_vault
    assert vault_mod.is_unlocked()  # untouched


def test_restore_rejects_bare_db_or_mismatched_pair(device_a, tmp_path, monkeypatch):
    _root, db, _ = device_a
    bare = tmp_path / "bare.zip"
    with zipfile.ZipFile(bare, "w") as zf:
        zf.write(db, "theratrack.db")
    with pytest.raises(ValueError, match="vault.json"):
        bs.restore_encrypted_bundle(str(bare), "alice", "correct horse")

    # DB that does not open with the bundled vault's key → refused.
    bundle = bs.create_encrypted_bundle()
    monkeypatch.setattr(bs, "_probe_bundle_db", lambda path, key: False)
    with pytest.raises(ValueError, match="beschädigt"):
        bs.restore_encrypted_bundle(bundle, "alice", "correct horse")

    with pytest.raises(ValueError, match="ZIP"):
        bs.restore_encrypted_bundle(str(db), "alice", "correct horse")


def test_restore_keeps_reverted_copies_of_current_files(device_a):
    root, _db, _ = device_a
    bundle = bs.create_encrypted_bundle()
    bs.restore_encrypted_bundle(bundle, "alice", "correct horse")
    backups = root / "backups"
    assert list(backups.glob("theratrack_auto_reverted_*.db"))
    assert list(backups.glob("vault_reverted_*.json"))


# --- plaintext JSON export / import ------------------------------------------

def test_json_export_decrypts_names_and_import_reencrypts(db, user, device_a):
    from app.db.model.model import Patient, PseudonymMapping

    m = PseudonymMapping(patient_name_encrypted=enc.encrypt_name("Erika Mustermann"), nonce="00")
    db.add(m)
    db.flush()
    db.add(Patient(user_id=user.id, pseudonym="P-1", pseudonym_mapping_id=m.id))
    db.commit()

    data = bs.export_user_data_to_json(db, user.id)
    assert data["pseudonym_mappings"][0]["patient_name_encrypted"] == "Erika Mustermann"

    # Import (same DB here, but the point is: a different device with a
    # different key can import the plaintext and gets a locally-encrypted row).
    bs.import_user_data_from_json(db, user.id, json.loads(json.dumps(data)))
    db.expire_all()
    stored = db.query(PseudonymMapping).one().patient_name_encrypted
    assert stored.startswith("v2:")
    assert enc.decrypt_name(stored) == "Erika Mustermann"


def test_reencrypt_leaves_legacy_tokens_alone():
    token = enc.encrypt_data("Max", "old master pw")
    rows = [{"patient_name_encrypted": token}, {"patient_name_encrypted": None}]
    bs._reencrypt_patient_names(rows)
    assert rows[0]["patient_name_encrypted"] == token
    assert rows[1]["patient_name_encrypted"] is None
