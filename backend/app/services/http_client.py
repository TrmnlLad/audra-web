"""The one shared outbound HTTP client (INVARIANT 4).

Created once in `main.lifespan` and reused by the streaming proxy, the bridge
stitcher and anything else that talks to a CDN. Per-request clients would pay a
fresh TLS handshake to googlevideo on every Range read, which is the dominant
cost of a seek over a tethered uplink.

This used to live in the Deezer module for historical reasons; Deezer is gone,
the client is not.
"""
from __future__ import annotations

import os

import httpx

#: The IP family YouTube traffic goes out on: "4", "6", or "auto" (the OS
#: default, which prefers IPv6). YouTube rates the two addresses separately,
#: and on 2026-11-26 it walled this server's IPv6 address ("Sign in to confirm
#: you're not a bot", for every player client) while IPv4 still worked. Every
#: request in a play must use the same family, because a googlevideo URL is
#: signed for the address that asked for it (`ip=`): an extraction made over
#: IPv4 and streamed over IPv6 is refused. So the extractor, the fast path and
#: the streaming proxy all read this one setting.
YOUTUBE_IP_FAMILY = os.environ.get("AUDRA_YT_IP_FAMILY", "4").strip().lower()


def youtube_source_address() -> str | None:
    """The local address to bind for YouTube traffic, or None for the default."""
    return {"4": "0.0.0.0", "6": "::"}.get(YOUTUBE_IP_FAMILY)


def transport(limits: httpx.Limits) -> httpx.AsyncHTTPTransport:
    """A transport pinned to the YouTube IP family.

    A client given a transport ignores its own `limits`, so they go here.
    """
    return httpx.AsyncHTTPTransport(local_address=youtube_source_address(), limits=limits)

_client: httpx.AsyncClient | None = None


def set_client(client: httpx.AsyncClient) -> None:
    global _client
    _client = client


def get_client() -> httpx.AsyncClient:
    if _client is None:  # pragma: no cover - defensive
        raise RuntimeError("shared HTTP client not initialized")
    return _client
