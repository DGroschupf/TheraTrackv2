"""At-rest media encryption: round-trips, ciphertext is opaque, and legacy
plaintext recordings decrypt transparently."""
from app.utils import media_crypto as mc


def test_round_trip():
    data = b"\x00\x01binary audio bytes \xff\xfe"
    enc = mc.encrypt_bytes(data)
    assert enc != data
    assert mc.decrypt_bytes(enc) == data


def test_ciphertext_is_not_plaintext():
    data = b"secret therapy recording"
    enc = mc.encrypt_bytes(data)
    assert data not in enc  # the payload is not sitting in the blob verbatim


def test_legacy_plaintext_passthrough():
    # A recording written before encryption is not valid Fernet ciphertext; it
    # must come back unchanged rather than raising.
    legacy = b"OggS\x00plain webm bytes"
    assert mc.decrypt_bytes(legacy) == legacy
