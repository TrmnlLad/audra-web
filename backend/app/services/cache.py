"""A tiny in-process TTL cache for metadata responses."""
from __future__ import annotations

import time
from threading import Lock
from typing import Any


class TTLCache:
    """Thread-safe key/value cache with per-entry time-to-live (seconds)."""

    def __init__(self, default_ttl: float = 300.0) -> None:
        self._store: dict[str, tuple[float, Any]] = {}
        self._lock = Lock()
        self._default_ttl = default_ttl

    def get(self, key: str) -> Any | None:
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return None
            expires_at, value = entry
            if time.monotonic() > expires_at:
                # Deliberately *not* evicted here.
                #
                # Callers pair get() with get_stale() so that a failed upstream
                # refresh can fall back to the last good value. Evicting on read
                # destroyed the entry before that fallback could ever see it,
                # which silently disabled the entire stale grace — get_stale()
                # returned None every single time. get_stale() is what evicts,
                # once an entry is past its grace window, so the store stays
                # bounded by the grace period rather than by the TTL.
                return None
            return value

    def get_stale(self, key: str, *, grace_sec: float = 86_400.0) -> Any | None:
        """Return a recently expired entry (offline / auth-failure fallback)."""
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return None
            expired_at, value = entry
            if time.monotonic() <= expired_at:
                return value
            if time.monotonic() - expired_at <= grace_sec:
                return value
            self._store.pop(key, None)
            return None

    def set(self, key: str, value: Any, ttl: float | None = None) -> None:
        with self._lock:
            ttl = self._default_ttl if ttl is None else ttl
            self._store[key] = (time.monotonic() + ttl, value)

    def delete(self, key: str) -> None:
        with self._lock:
            self._store.pop(key, None)


metadata_cache = TTLCache(default_ttl=300.0)
