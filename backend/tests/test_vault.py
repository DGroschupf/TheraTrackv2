"""Envelope key-management vault: setup, per-user unlock, recovery, onboarding.

Pure crypto — no DB, no network. Each test points VAULT_PATH at a temp file and
resets the in-memory master key so cases don't leak state into each other.
"""
import importlib

import pytest
from app.utils import vault as vault_mod


@pytest.fixture()
def vault(tmp_path, monkeypatch):
    monkeypatch.setenv("VAULT_PATH", str(tmp_path / "vault.json"))
    # fresh module state each test (in-memory MK is module-global)
    importlib.reload(vault_mod)
    yield vault_mod
    vault_mod.lock()


def test_setup_initializes_and_unlocks(vault):
    assert not vault.is_initialized()
    code = vault.setup("alice", "correct horse")
    assert code and len(code) > 20
    assert vault.is_initialized()
    assert vault.is_unlocked()
    assert len(vault.get_master_key()) == 32


def test_setup_twice_rejected(vault):
    vault.setup("alice", "pw")
    with pytest.raises(RuntimeError):
        vault.setup("bob", "pw2")


def test_unlock_correct_and_wrong_password(vault):
    vault.setup("alice", "correct horse")
    mk = vault.get_master_key()
    vault.lock()
    assert not vault.is_unlocked()

    assert vault.unlock("alice", "wrong") is False
    assert not vault.is_unlocked()

    assert vault.unlock("alice", "correct horse") is True
    assert vault.get_master_key() == mk  # same MK recovered


def test_unlock_unknown_user(vault):
    vault.setup("alice", "pw")
    assert vault.unlock("mallory", "pw") is False


def test_recovery_code_unlocks_same_mk(vault):
    code = vault.setup("alice", "pw")
    mk = vault.get_master_key()
    vault.lock()
    assert vault.unlock_with_recovery("nope") is False
    assert vault.unlock_with_recovery(code) is True
    assert vault.get_master_key() == mk


def test_add_user_shares_same_mk(vault):
    vault.setup("alice", "pw-a")
    mk = vault.get_master_key()
    vault.add_user("bob", "pw-b")
    vault.lock()
    # bob unlocks the SAME shared master key
    assert vault.unlock("bob", "pw-b") is True
    assert vault.get_master_key() == mk


def test_add_user_requires_unlocked(vault):
    vault.setup("alice", "pw")
    vault.lock()
    with pytest.raises(RuntimeError):
        vault.add_user("bob", "pw-b")


def test_add_duplicate_user_rejected(vault):
    vault.setup("alice", "pw")
    with pytest.raises(RuntimeError):
        vault.add_user("alice", "other")


def test_change_password_rewraps_same_mk(vault):
    vault.setup("alice", "old")
    mk = vault.get_master_key()
    assert vault.change_password("alice", "wrong", "new") is False
    assert vault.change_password("alice", "old", "new") is True
    vault.lock()
    assert vault.unlock("alice", "old") is False
    assert vault.unlock("alice", "new") is True
    assert vault.get_master_key() == mk


def test_recovery_then_set_new_password(vault):
    code = vault.setup("alice", "old")
    mk = vault.get_master_key()
    vault.lock()
    # forgot password → unlock with recovery, then set a new one
    assert vault.unlock_with_recovery(code) is True
    vault.set_password("alice", "brand-new")
    vault.lock()
    assert vault.unlock("alice", "old") is False
    assert vault.unlock("alice", "brand-new") is True
    assert vault.get_master_key() == mk


def test_set_password_requires_unlocked(vault):
    vault.setup("alice", "pw")
    vault.lock()
    with pytest.raises(RuntimeError):
        vault.set_password("alice", "x")


def test_vault_file_holds_no_plaintext_mk(vault, tmp_path):
    vault.setup("alice", "pw")
    mk = vault.get_master_key()
    raw = (tmp_path / "vault.json").read_bytes()
    # neither the raw MK bytes nor its hex appear in the on-disk vault
    assert mk not in raw
    assert mk.hex().encode() not in raw
