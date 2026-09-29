"""Background refresh for the shared Spotify guest metadata pool."""
from __future__ import annotations

import asyncio
import logging

from .spotify_guest_pool import _POOL_REFRESH_SEC, refresh_guest_catalog_pool

logger = logging.getLogger(__name__)


async def spotify_guest_pool_keeper() -> None:
    """Periodically scrape home/browse from connected accounts for guest profiles."""
    await asyncio.sleep(5.0)
    while True:
        try:
            await refresh_guest_catalog_pool()
        except Exception:  # noqa: BLE001
            logger.exception("Spotify guest pool keeper failed")
        await asyncio.sleep(_POOL_REFRESH_SEC)
