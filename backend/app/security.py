"""PIN hashing helpers (stdlib pbkdf2, no external deps).

PINs are never stored in plaintext. We store a salted PBKDF2-SHA256 digest in
the format ``pbkdf2_sha256$<iterations>$<salt_b64>$<hash_b64>``.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os

_ALGO = "pbkdf2_sha256"
_ITERATIONS = 120_000
_SALT_BYTES = 16


def hash_pin(pin: str) -> str:
    """Return a salted PBKDF2 digest string for ``pin``."""
    salt = os.urandom(_SALT_BYTES)
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, _ITERATIONS)
    return (
        f"{_ALGO}${_ITERATIONS}$"
        f"{base64.b64encode(salt).decode('ascii')}$"
        f"{base64.b64encode(dk).decode('ascii')}"
    )


def verify_pin(pin: str, stored: str | None) -> bool:
    """Constant-time check of ``pin`` against a stored digest."""
    if not stored:
        return False
    try:
        algo, iterations_s, salt_b64, hash_b64 = stored.split("$")
        if algo != _ALGO:
            return False
        iterations = int(iterations_s)
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(hash_b64)
    except (ValueError, TypeError):
        return False
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, iterations)
    return hmac.compare_digest(dk, expected)
