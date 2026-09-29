"""Spotify audio extraction via spclient.wg.spotify.com internal API.

Uses existing Bearer + Client-Token auth to query the internal metadata
endpoint for audio file IDs / CDN URLs.

Architecture notes:
- Most tracks serve *Widevine-encrypted* audio in the ``file`` field.
- Some tracks also have DRM-free OGG Vorbis in the ``alt_file`` field
  (typically 96–160 kbps).
- The ``alt_file`` is what we target — it's directly playable.
- CDN URLs are reconstructed from the binary ``file_id``.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx

from .spotify_auth import SpotifyAuthError, _spotify_client
from .spotify_session import get_spotify_headers

SPCLIENT_BASE = "https://spclient.wg.spotify.com"
METADATA_PATH = "/metadata/4/track"

_FORMAT_PREFERENCE = [0, 1, 2]  # OGG_VORBIS_96, 160, 320

# Token → human label for logging
_FORMAT_NAMES = {
    0: "OGG 96k",
    1: "OGG 160k",
    2: "OGG 320k",
    3: "AAC 128k",
    4: "AAC 256k",
    5: "MP3 256k",
    6: "MP3 320k",
    7: "MP3 160k",
    8: "MP3 96k",
    9: "MP3 160k enc",
}

_CDN_HOSTS = [
    "https://audio-ak-spotify-com.akamaized.net",
    "https://audio-ak.spotify.com",
    "https://audio-fa.spotify.com",
]

_url_cache: dict[str, SpotifyAudioUrl | None] = {}
_cache_lock = asyncio.Lock()


@dataclass(slots=True)
class SpotifyAudioUrl:
    url: str
    format_name: str
    bitrate: int
    file_id_hex: str


def _format_label(fmt: int) -> str:
    return _FORMAT_NAMES.get(fmt, f"unknown({fmt})")


def _file_id_hex(file_id: bytes) -> str:
    return file_id.hex()


def _cdn_url(file_id_hex: str) -> str:
    return f"{_CDN_HOSTS[0]}/audio/{file_id_hex}/audio"


async def fetch_track_audio(
    profile_id: int,
    spotify_track_id: str,
) -> SpotifyAudioUrl | None:
    """Query spclient for raw Spotify track ID, returning playable audio URL if available.

    *spotify_track_id* is the bare Spotify ID (e.g.
    ``'4cOdK2wGLETKBW3PvgPWqT'``), NOT ``'spotify:track:...'``.

    Returns ``None`` when no DRM-free audio is found.
    """
    cache_key = f"{profile_id}:{spotify_track_id}"
    cached = _url_cache.get(cache_key)
    if cached is not None:
        return cached if cached.url else None

    async with _cache_lock:
        cached = _url_cache.get(cache_key)
        if cached is not None:
            return cached if cached.url else None

        result = await _fetch_audio(profile_id, spotify_track_id)
        _url_cache[cache_key] = result
        return result


async def _fetch_audio(
    profile_id: int,
    track_id: str,
) -> SpotifyAudioUrl | None:
    from .spotify_metadata_pb2 import AudioFormat, Track  # type: ignore[import-untyped]

    headers = await get_spotify_headers(None, profile_id)
    url = f"{SPCLIENT_BASE}{METADATA_PATH}/{track_id}"

    async with _spotify_client() as client:
        resp = await client.get(
            url,
            headers={
                **headers.as_dict(),
                "Accept": "application/protobuf",
            },
        )

    if resp.status_code == 404:
        return None
    if resp.status_code in (401, 403):
        raise SpotifyAuthError("Spotify token rejected by spclient", reconnect=False)
    resp.raise_for_status()

    track = Track()
    track.ParseFromString(resp.content)

    if not track.file and not track.alt_file:
        return None

    for source, label in [(track.alt_file, "alt_file"), (track.file, "file")]:
        if not source:
            continue
        for af in source:
            fmt = af.format if hasattr(af, "format") and af.format is not None else -1
            if fmt < 0:
                continue
            fid = af.file_id
            if not fid:
                continue
            hex_id = _file_id_hex(fid)
            if len(hex_id) < 8:
                continue
            bitrate = af.bitrate or 0
            cdn = _cdn_url(hex_id)
            result = SpotifyAudioUrl(
                url=cdn,
                format_name=_format_label(fmt),
                bitrate=bitrate,
                file_id_hex=hex_id,
            )
            return result

    return None


def invalidate_cache(track_id: str) -> None:
    _url_cache.pop(track_id, None)
