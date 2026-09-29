"""The one shared outbound HTTP client (INVARIANT 4).

Created once in `main.lifespan` and reused by the streaming proxy, the bridge
stitcher and anything else that talks to a CDN. Per-request clients would pay a
fresh TLS handshake to googlevideo on every Range read, which is the dominant
cost of a seek over a tethered uplink.

This used to live in the Deezer module for historical reasons; Deezer is gone,
the client is not.
"""
from __future__ import annotations

import httpx

_client: httpx.AsyncClient | None = None


def set_client(client: httpx.AsyncClient) -> None:
    global _client
    _client = client


def get_client() -> httpx.AsyncClient:
    if _client is None:  # pragma: no cover - defensive
        raise RuntimeError("shared HTTP client not initialized")
    return _client
