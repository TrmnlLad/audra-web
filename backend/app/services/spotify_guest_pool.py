"""Shared Spotify metadata pool for profiles without their own sp_dc.

Connected accounts' sessions are reused server-side — guest users never see
login, cookies, or connect flows. Home/browse/search ride pooled Pathfinder
GQL backed by relay profile_ids; audio uses the same relay via librespot.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from itertools import cycle
from typing import Iterator

from sqlalchemy.orm import Session

from .. import crud
from ..database import SessionLocal
from ..schemas import HomeResponse, HomeSection, Track
from .cache import metadata_cache
from .crypto_util import decrypt_text
from .spotify_auth import normalize_sp_dc
from .spotify_gql import fetch_home, fetch_whats_new
from .spotify_gql_mapper import map_home_gql

logger = logging.getLogger(__name__)

_POOL_HOME_KEY = "spotify_guest:pool:home"
_POOL_HOME_TTL = 900.0
_POOL_REFRESH_SEC = 600.0

_relay_cycle: Iterator[int] | None = None
_relay_cycle_ids: tuple[int, ...] = ()


def invalidate_guest_pool() -> None:
    """Drop pooled browse cache (e.g. after connect/disconnect)."""
    metadata_cache.delete(_POOL_HOME_KEY)
    _reset_relay_cycle()


def _reset_relay_cycle() -> None:
    global _relay_cycle, _relay_cycle_ids
    _relay_cycle = None
    _relay_cycle_ids = ()


def _spotify_account_fingerprint(db: Session, profile_id: int) -> str | None:
    auth = crud.get_spotify_auth(db, profile_id)
    if auth is None:
        return None
    try:
        sp_dc = normalize_sp_dc(decrypt_text(auth.encrypted_sp_dc))
    except Exception:  # noqa: BLE001
        return None
    return hashlib.sha256(sp_dc.encode()).hexdigest()[:24]


def list_pool_profile_ids(db: Session) -> list[int]:
    """One relay profile per unique connected Spotify account (shared sp_dc)."""
    ids = crud.list_spotify_connected_profile_ids(db)
    seen: dict[str, int] = {}
    for pid in ids:
        fp = _spotify_account_fingerprint(db, pid)
        if fp is None:
            continue
        seen.setdefault(fp, pid)
    return list(seen.values())


def pool_profile_count(db: Session) -> int:
    return len(list_pool_profile_ids(db))


def pick_relay_profile_id(db: Session, *, seed: int | None = None) -> int | None:
    """Round-robin across connected profiles (stable per seed when provided)."""
    ids = list_pool_profile_ids(db)
    if not ids:
        return None

    override = os.environ.get("AUDRA_SPOTIFY_AUDIO_RELAY_PROFILE_ID", "").strip()
    if override:
        try:
            pinned = int(override)
        except ValueError:
            pinned = None
        if pinned is not None and pinned in ids:
            return pinned

    if seed is not None:
        return ids[seed % len(ids)]

    global _relay_cycle, _relay_cycle_ids
    key = tuple(ids)
    if _relay_cycle is None or _relay_cycle_ids != key:
        _relay_cycle_ids = key
        _relay_cycle = cycle(ids)
    assert _relay_cycle is not None
    return next(_relay_cycle)


def resolve_guest_gql_profile_id(db: Session, requesting_profile_id: int) -> int | None:
    """Connected profile whose sp_dc backs Pathfinder for a guest profile."""
    return pick_relay_profile_id(db, seed=requesting_profile_id)


def resolve_guest_gql_profile_id_scoped(requesting_profile_id: int) -> int | None:
    db = SessionLocal()
    try:
        return resolve_guest_gql_profile_id(db, requesting_profile_id)
    finally:
        db.close()


def get_pooled_home() -> HomeResponse | None:
    cached = metadata_cache.get(_POOL_HOME_KEY)
    if isinstance(cached, HomeResponse):
        return cached
    return None


def merge_home_responses(responses: list[HomeResponse]) -> HomeResponse:
    """Combine home rows scraped from multiple connected accounts."""
    seen_sections: set[str] = set()
    sections: list[HomeSection] = []
    quick_by_id: dict[str, Track] = {}

    for resp in responses:
        for track in resp.quick_access:
            quick_by_id[track.id] = track
        for section in resp.sections:
            key = f"{section.kind}:{section.heading.strip().lower()}"
            if key in seen_sections:
                continue
            seen_sections.add(key)
            sections.append(section)

    return HomeResponse(
        quick_access=list(quick_by_id.values())[:16],
        sections=sections[:24],
    )


async def refresh_guest_catalog_pool() -> bool:
    """Scrape home + what's new from every connected profile; merge into pool."""
    db = SessionLocal()
    try:
        profile_ids = list_pool_profile_ids(db)
    finally:
        db.close()

    if not profile_ids:
        invalidate_guest_pool()
        logger.info("Spotify guest pool: no relay profiles — pool empty")
        return False

    async def _scrape(pid: int) -> HomeResponse | None:
        try:
            home_raw = await fetch_home(pid, limit=12)
            whats_new = None
            try:
                new_raw = await asyncio.wait_for(
                    fetch_whats_new(pid, limit=12),
                    timeout=8.0,
                )
                if isinstance(new_raw, dict):
                    whats_new = new_raw
            except Exception:  # noqa: BLE001
                pass
            return map_home_gql(home_raw, whats_new=whats_new)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Guest pool scrape failed for profile %s: %s", pid, exc)
            return None

    results = await asyncio.gather(*[_scrape(pid) for pid in profile_ids])
    merged_inputs = [r for r in results if r is not None]
    if not merged_inputs:
        logger.warning("Spotify guest pool: all scrapes failed")
        return False

    merged = merge_home_responses(merged_inputs)
    metadata_cache.set(_POOL_HOME_KEY, merged, ttl=_POOL_HOME_TTL)
    logger.info(
        "Spotify guest pool refreshed from %s profile(s): %s sections",
        len(merged_inputs),
        len(merged.sections),
    )
    return True
