from __future__ import annotations

import logging
import struct
import subprocess
import time
from pathlib import Path
from typing import Any

from google.protobuf.internal import encoder as _encoder

_log = logging.getLogger(__name__)

_PLAYPLAY_DEFAULT_TOKEN = bytes.fromhex("01a7cbe0d515351f69c2abf73b337a6b")
_PLAYPLAY_DEFAULT_VERSION = 3

_PLAYPLAY_SPCLIENT_HOSTS = [
    "gew4-spclient.spotify.com",
    "gue1-spclient.spotify.com",
    "spclient.wg.spotify.com",
]


def _make_playplay_request(
    version: int = _PLAYPLAY_DEFAULT_VERSION,
    token: bytes = _PLAYPLAY_DEFAULT_TOKEN,
    interactivity: int = 1,
    content_type: int = 1,
    timestamp: int | None = None,
) -> bytes:
    if timestamp is None:
        timestamp = int(time.time())
    buf = bytearray()
    buf.append(0x08)
    buf.extend(_encoder._VarintBytes(version))
    buf.append(0x12)
    buf.extend(_encoder._VarintBytes(len(token)))
    buf.extend(token)
    buf.append(0x20)
    buf.extend(_encoder._VarintBytes(interactivity))
    buf.append(0x28)
    buf.extend(_encoder._VarintBytes(content_type))
    buf.append(0x30)
    buf.extend(_encoder._VarintBytes(timestamp))
    return bytes(buf)


def _parse_playplay_response(data: bytes) -> dict[str, Any]:
    result: dict[str, Any] = {}
    i = 0
    while i < len(data):
        tag = data[i]
        field_num = tag >> 3
        wire_type = tag & 0x07
        i += 1
        if wire_type == 2:
            length = 0
            shift = 0
            while True:
                byte = data[i]
                length |= (byte & 0x7F) << shift
                i += 1
                shift += 7
                if not (byte & 0x80):
                    break
            value = data[i : i + length]
            i += length
            if field_num == 1:
                result["obfuscated_key"] = value
            elif field_num == 2:
                result["cache_key"] = value
        else:
            break
    return result


def fetch_playplay_key(
    access_token: str,
    file_id_hex: str,
    version: int = _PLAYPLAY_DEFAULT_VERSION,
    token: bytes = _PLAYPLAY_DEFAULT_TOKEN,
) -> bytes | None:
    import httpx as _httpx

    payload = _make_playplay_request(version=version, token=token)
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "*/*",
        "Content-Type": "application/x-protobuf",
    }
    for host in _PLAYPLAY_SPCLIENT_HOSTS:
        url = f"https://{host}/playplay/v1/key/{file_id_hex}"
        try:
            with _httpx.Client(timeout=10.0) as client:
                resp = client.post(url, headers=headers, content=payload)
                if resp.status_code == 200:
                    parsed = _parse_playplay_response(resp.content)
                    obfuscated = parsed.get("obfuscated_key")
                    if obfuscated and len(obfuscated) == 16:
                        _log.info(
                            "Playplay key fetched for file %s from %s",
                            file_id_hex[:12],
                            host,
                        )
                        return obfuscated
                    _log.warning(
                        "Playplay response missing obfuscated_key: %s",
                        resp.content.hex()[:60],
                    )
                else:
                    _log.debug("Playplay %s returned %d", host, resp.status_code)
        except Exception as exc:
            _log.debug("Playplay %s failed: %s", host, exc)
    return None


def deobfuscate_playplay_key(
    obfuscated_key: bytes,
    file_id_hex: str,
    binary_path: str | Path = "playplay",
) -> bytes | None:
    try:
        result = subprocess.run(
            [str(binary_path), file_id_hex, obfuscated_key.hex()],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if result.returncode == 0:
            key_hex = result.stdout.strip()
            key = bytes.fromhex(key_hex)
            if len(key) == 16:
                _log.info("Playplay deobfuscated key for %s", file_id_hex[:12])
                return key
            _log.warning("Playplay binary returned unexpected key length: %d", len(key))
        else:
            _log.warning(
                "Playplay binary failed (code %d): %s",
                result.returncode,
                result.stderr[:200],
            )
    except FileNotFoundError:
        _log.debug("Playplay binary not found at %s", binary_path)
    except Exception as exc:
        _log.debug("Playplay deobfuscation error: %s", exc)
    return None


def try_unplayplay(
    obfuscated_key: bytes,
    file_id_hex: str,
    dll_path: str | Path | None = None,
) -> bytes | None:
    try:
        from unplayplay import KeyEmu

        if dll_path:
            source = Path(dll_path)
        else:
            candidates = [
                Path("Spotify.dll"),
                Path("/Applications/Spotify.app/Contents/MacOS/Spotify"),
            ]
            source = next((c for c in candidates if c.exists()), None)
            if source is None:
                _log.debug("No Spotify binary found for unplayplay")
                return None
        emu = KeyEmu(source)
        key = emu.get_aes_key(obfuscated_key, bytes.fromhex(file_id_hex))
        if len(key) == 16:
            _log.info("unplayplay deobfuscated key for %s", file_id_hex[:12])
            return bytes(key)
    except ImportError:
        _log.debug("unplayplay not installed")
    except Exception as exc:
        _log.debug("unplayplay deobfuscation error: %s", exc)
    return None
