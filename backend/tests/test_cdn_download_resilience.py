"""Regression tests for the Spotify CDN audio-download path.

Streaming went dead on a cellular/hotspot uplink because ``_fetch_cdn_range``
had no retry: an OGG track is pulled as ~20-32 *sequential* 128 KB chunks, and
the hotspot resets idle TCP connections often enough that a single mid-download
``ReadError`` was near-certain — and one failed chunk failed the entire track.
These tests pin the retry semantics so that regression cannot come back:

  * a transient reset on a chunk is retried and the download still succeeds
  * a non-retryable status (403/410 — expired CDN URL) fails *immediately*,
    without burning the whole retry budget, so the caller can re-resolve
  * a persistently reset chunk gives up after the capped number of attempts

Stdlib unittest on purpose — pytest is not installed in the production venv.
Run with `.venv/bin/python -m unittest discover tests`.
"""
from __future__ import annotations

import asyncio
import unittest
from typing import Any
from unittest import mock

import httpx

from app.services import spotify_browser
from app.services.spotify_browser import (
    _CDN_RETRY_ATTEMPTS,
    _cdn_get,
    _fetch_cdn_range,
)


def _resp(status: int, *, content: bytes = b"", content_range: str | None = None) -> Any:
    """A minimal stand-in for httpx.Response carrying the fields we read."""
    headers = {}
    if content_range is not None:
        headers["content-range"] = content_range
    return httpx.Response(status, content=content, headers=headers)


class _ScriptedClient:
    """An httpx.AsyncClient stub whose ``get`` replays a scripted sequence.

    Each scripted item is either an Exception to raise or a Response to return,
    letting a test express "reset twice, then a good 206" precisely.
    """

    def __init__(self, script: list[Any]) -> None:
        self._script = list(script)
        self.calls = 0

    async def get(self, url: str, headers: dict[str, str] | None = None) -> Any:
        self.calls += 1
        item = self._script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class CdnRetryTest(unittest.TestCase):
    def setUp(self) -> None:
        # Never actually sleep between retries — keep the suite instant.
        patcher = mock.patch.object(
            spotify_browser.asyncio, "sleep", new=mock.AsyncMock()
        )
        self.sleep = patcher.start()
        self.addCleanup(patcher.stop)

    def test_transient_reset_is_retried_then_succeeds(self) -> None:
        """Two peer resets followed by a good 206 → the chunk is returned."""
        good = _resp(206, content=b"audio-bytes")
        client = _ScriptedClient(
            [httpx.ReadError(""), httpx.ReadError(""), good]
        )
        out = asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertEqual(out, b"audio-bytes")
        self.assertEqual(client.calls, 3)

    def test_connect_error_is_retried(self) -> None:
        """ConnectError (fresh-connection reset) is treated as transient too."""
        good = _resp(206, content=b"ok")
        client = _ScriptedClient([httpx.ConnectError(""), good])
        out = asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertEqual(out, b"ok")
        self.assertEqual(client.calls, 2)

    def test_retryable_5xx_is_retried(self) -> None:
        client = _ScriptedClient([_resp(503), _resp(206, content=b"ok")])
        out = asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertEqual(out, b"ok")
        self.assertEqual(client.calls, 2)

    def test_expired_url_403_fails_immediately(self) -> None:
        """A 403 (expired CDN URL) must NOT burn the retry budget."""
        client = _ScriptedClient([_resp(403)] + [_resp(206)] * 5)
        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertIn("403", str(ctx.exception))
        self.assertEqual(client.calls, 1)  # exactly one attempt, no retries
        self.sleep.assert_not_awaited()

    def test_410_fails_immediately(self) -> None:
        client = _ScriptedClient([_resp(410)])
        with self.assertRaises(RuntimeError):
            asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertEqual(client.calls, 1)

    def test_persistent_reset_gives_up_after_cap(self) -> None:
        """A chunk that always resets fails after exactly the capped attempts."""
        client = _ScriptedClient([httpx.ReadError("")] * (_CDN_RETRY_ATTEMPTS + 3))
        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(_fetch_cdn_range(client, "https://cdn/x", 0, 1023))
        self.assertIn("after", str(ctx.exception))
        self.assertEqual(client.calls, _CDN_RETRY_ATTEMPTS)

    def test_probe_range_returns_response_with_headers(self) -> None:
        """The size probe (bytes=0-0) is retried the same way and yields headers."""
        client = _ScriptedClient(
            [httpx.ReadError(""), _resp(206, content_range="bytes 0-0/4096")]
        )
        resp = asyncio.run(_cdn_get(client, "https://cdn/x", "bytes=0-0"))
        self.assertEqual(resp.headers.get("content-range"), "bytes 0-0/4096")
        self.assertEqual(client.calls, 2)


if __name__ == "__main__":
    unittest.main()
