"""Canonical metadata IDs: `spotify:abc`.

`deezer:` survives only as a LEGACY namespace: ids saved to the library before
Deezer was removed. They are parsed so those rows keep a stable cache key and
keep playing from their snapshot, but nothing ever looks them up. A bare
numeric id is such a legacy id, hence the default below.
"""
from __future__ import annotations

LEGACY_SOURCE = "deezer"

VALID_SOURCES = frozenset({"deezer", "spotify", "soundcloud"})


def parse_entity_id(value: str, *, default_source: str = "deezer") -> tuple[str, str]:
    """Split `source:raw` or treat bare ids as *default_source*."""
    if ":" in value:
        source, raw = value.split(":", 1)
        if source in VALID_SOURCES and raw:
            return source, raw
    return default_source, value


def format_entity_id(source: str, raw_id: str) -> str:
    if ":" in raw_id:
        return raw_id
    return f"{source}:{raw_id}"


def canonical_track_id(value: str) -> str:
    source, raw = parse_entity_id(value)
    return format_entity_id(source, raw)
