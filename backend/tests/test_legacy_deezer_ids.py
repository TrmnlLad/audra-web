"""Legacy Deezer ids after Deezer's removal.

Deezer was removed as a metadata provider. Library rows saved before that still
carry its ids — bare numeric (`3893300941`) or `deezer:`-prefixed. The rules:

1. A legacy track plays from the snapshot saved with its library row, which is
   the only description of it that still exists. It is never looked up: it is
   not a Spotify id, and even on Deezer those ids had drifted — "leavemealone"
   by Fred again.. came back as Ariana Grande's "34+35 - Remix".
2. No snapshot, no playback: an honest 404, never a guess.
3. A legacy album / artist / track / playlist id is refused by every lookup
   endpoint rather than being misread as a Spotify id.
4. A bare *Spotify* id (base62) is never mistaken for a legacy one — Deezer
   ids are always numeric.

Stdlib unittest — pytest is not installed in the production venv.
"""
from __future__ import annotations

import unittest
from unittest import mock

from fastapi import HTTPException

from app.routers import catalog


class _Row:
    """Stand-in for a liked/playlist/recent library row."""

    def __init__(self, title, artist, album=None, duration=0, isrc=None):
        self.title = title
        self.artist = artist
        self.album = album
        self.duration = duration
        self.isrc = isrc


class LegacyIdTest(unittest.TestCase):
    def test_numeric_and_prefixed_ids_are_legacy(self) -> None:
        self.assertTrue(catalog._is_legacy_id("3893300941"))
        self.assertTrue(catalog._is_legacy_id("deezer:3893300941"))

    def test_spotify_ids_are_not(self) -> None:
        self.assertFalse(catalog._is_legacy_id("spotify:37i9dQZF1DX4UtSsGT1Sbe"))
        # A bare base62 id is a Spotify id sent without its prefix.
        self.assertFalse(catalog._is_legacy_id("37i9dQZF1DX4UtSsGT1Sbe"))

    def test_lookups_refuse_legacy_ids(self) -> None:
        for kind in ("album", "artist", "track", "playlist"):
            with self.subTest(kind=kind):
                with self.assertRaises(HTTPException) as ctx:
                    catalog._reject_legacy_id("deezer:123", kind)
                self.assertEqual(ctx.exception.status_code, 404)
        catalog._reject_legacy_id("spotify:abc", "album")  # no raise


class ResolveMetaTest(unittest.IsolatedAsyncioTestCase):
    async def test_legacy_track_uses_its_snapshot_and_nothing_else(self) -> None:
        row = _Row("leavemealone", "Fred again..", "leavemealone", 222)
        provider = mock.Mock()
        with (
            mock.patch.object(catalog.crud, "get_stored_track_meta", return_value=row),
            mock.patch.object(catalog, "_provider_for_track", provider),
            mock.patch.object(catalog, "fetch_track_from_embed", mock.AsyncMock()) as embed,
        ):
            track = await catalog._resolve_meta("deezer:3893300941", profile_id=3, source=None)
        self.assertEqual((track.title, track.artist, track.duration), ("leavemealone", "Fred again..", 222))
        provider.assert_not_called()
        embed.assert_not_called()

    async def test_legacy_track_without_snapshot_is_404(self) -> None:
        with mock.patch.object(catalog.crud, "get_stored_track_meta", return_value=None):
            with self.assertRaises(HTTPException) as ctx:
                await catalog._resolve_meta("deezer:999", profile_id=3, source=None)
        self.assertEqual(ctx.exception.status_code, 404)


class StoredSnapshotTest(unittest.TestCase):
    def test_snapshot_keeps_the_requested_id(self) -> None:
        row = _Row("leavemealone", "Fred again..", "leavemealone", 222)
        with mock.patch.object(catalog.crud, "get_stored_track_meta", return_value=row):
            track = catalog._stored_snapshot_track("deezer:3893300941")
        assert track is not None
        # Keeps the requested id so cache keys stay consistent downstream.
        self.assertEqual(track.id, "deezer:3893300941")

    def test_bare_and_prefixed_ids_both_find_the_row(self) -> None:
        """Rows were saved under the bare numeric id; lookups use the canonical
        `deezer:` form. Both must hit."""
        seen: list[str] = []

        def fake(_db, key):
            seen.append(key)
            return _Row("leavemealone", "Fred again..") if key == "3893300941" else None

        with mock.patch.object(catalog.crud, "get_stored_track_meta", side_effect=fake):
            track = catalog._stored_snapshot_track("deezer:3893300941")
        assert track is not None
        self.assertIn("3893300941", seen)

    def test_untitled_row_is_rejected(self) -> None:
        with mock.patch.object(
            catalog.crud, "get_stored_track_meta", return_value=_Row("", "Someone")
        ):
            self.assertIsNone(catalog._stored_snapshot_track("deezer:999"))


class RegistryTest(unittest.TestCase):
    def test_deezer_is_not_a_source(self) -> None:
        from app.services import provider_registry

        self.assertNotIn("deezer", provider_registry.VALID_SOURCES)
        with self.assertRaises(HTTPException):
            provider_registry.get_provider("deezer", profile_id=1)

    def test_unset_preference_defaults_to_the_guest_pool(self) -> None:
        from app.services import provider_registry

        with mock.patch.object(provider_registry.crud, "get_profile_metadata_source", return_value=None):
            self.assertEqual(
                provider_registry.resolve_source_name(mock.Mock(), profile_id=5, source_override=None),
                "spotify_guest",
            )

    def test_stale_deezer_preference_is_ignored(self) -> None:
        from app.services import provider_registry

        with mock.patch.object(provider_registry.crud, "get_profile_metadata_source", return_value="deezer"):
            self.assertEqual(
                provider_registry.resolve_source_name(mock.Mock(), profile_id=5, source_override=None),
                "spotify_guest",
            )


if __name__ == "__main__":
    unittest.main()
