"""AES-GCM helpers for stored Spotify credentials."""
from __future__ import annotations

import base64
import hashlib
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def _encryption_key() -> bytes:
    raw = os.environ.get("AUDRA_ENCRYPTION_KEY")
    if raw:
        key = base64.b64decode(raw)
        if len(key) != 32:
            raise ValueError("AUDRA_ENCRYPTION_KEY must decode to 32 bytes")
        return key
    # Dev-only fallback — set AUDRA_ENCRYPTION_KEY in production.
    return hashlib.sha256(b"audra-dev-encryption-key").digest()


def encrypt_text(plaintext: str) -> str:
    nonce = os.urandom(12)
    ciphertext = AESGCM(_encryption_key()).encrypt(nonce, plaintext.encode("utf-8"), None)
    return base64.b64encode(nonce + ciphertext).decode("ascii")


def decrypt_text(blob: str) -> str:
    raw = base64.b64decode(blob)
    nonce, ciphertext = raw[:12], raw[12:]
    plain = AESGCM(_encryption_key()).decrypt(nonce, ciphertext, None)
    return plain.decode("utf-8")
