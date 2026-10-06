"""Shared Spotify metadata pool for profiles without their own sp_dc.

Connected accounts' sessions are reused server-side — guest users never see
login, cookies, or connect flows. Browse/search ride pooled Pathfinder GQL
backed by relay profile_ids; audio uses the same relay via librespot.

The home feed is deliberately *not* pooled. It used to be scraped from every
connected account and merged into one feed for all guests, which showed each
relay owner's personal listening to every other profile. `home_feed` builds a
per-profile feed instead.
"""
from __future__ import annotations

import hashlib
import os
from itertools import cycle
from typing import Iterator

from sqlalchemy.orm import Session

from .. import crud
from ..database import SessionLocal
from .crypto_util import decrypt_text
from .spotify_auth import normalize_sp_dc

_relay_cycle: Iterator[int] | None = None
_relay_cycle_ids: tuple[int, ...] = ()


def invalidate_guest_pool() -> None:
    """Re-pick relays after a connect/disconnect changes the pool."""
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
