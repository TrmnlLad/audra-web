"""Pathfinder transport: one persisted query in, one JSON body out.

Everything here is about *getting a body back*: URL selection, header
resolution, the three-attempt auth escalation, and the partial-success policy
for GraphQL `errors`. Which query to send and what its variables look like is
`operations.py`'s job; what the body means is the mapper's.
"""
from __future__ import annotations

import json
import logging
import urllib.parse
from typing import Any

import httpx

from ..spotify_auth import SpotifyAuthError, _spotify_client, force_refresh_token
from ..spotify_guest_session import (
    effective_gql_profile_id,
    get_guest_headers,
    invalidate_pathfinder_headers,
    profile_uses_guest_metadata,
    resolve_pathfinder_headers,
)

# Named after the package on purpose: `assertLogs("app.services.spotify_gql")`
# and the existing log grep both key on this name, and the split into
# transport/operations is an implementation detail the log should not leak.
logger = logging.getLogger("app.services.spotify_gql")

PATHFINDER_V1 = "https://api-partner.spotify.com/pathfinder/v1/query"
PATHFINDER_V2 = "https://api-partner.spotify.com/pathfinder/v2/query"

# Search sub-trees Audra never renders (playlists ARE rendered now). A resolver failure under one of these
# changes nothing on screen, so it is DEBUG: the episodes resolver alone
# failed a dozen times in one day, and a WARNING that never means anything
# trains people to ignore the log.
_UNRENDERED_SEARCH_SECTIONS = frozenset(
    {"episodes", "podcasts", "topResults", "genres", "audiobooks",
     "users", "chipOrder", "shows"}
)


async def pathfinder_query(
    profile_id: int,
    *,
    operation_name: str,
    variables: dict[str, Any],
    sha256_hash: str,
    method: str = "GET",
    version: int = 1,
    own_session: bool = False,
    anonymous: bool = False,
) -> dict[str, Any]:
    """Run a persisted Pathfinder query.

    `own_session=True` forces this profile's own credentials instead of the
    guest-pool relay. Use it for every personal-data read (library import) —
    see `resolve_pathfinder_headers`.

    `anonymous=True` sends the query as a logged-out web player, with no
    account behind it. Use it for every read whose *answer* Spotify
    personalises (the home feed) on behalf of someone who is not the account
    owner: through a relay, that answer is the relay owner's listening.
    `profile_id` is then only carried for the call's signature.
    """
    if anonymous and own_session:
        raise ValueError("anonymous and own_session are mutually exclusive")
    last_error: SpotifyAuthError | None = None
    url = PATHFINDER_V2 if version == 2 else PATHFINDER_V1
    via_guest = (
        not anonymous and not own_session and profile_uses_guest_metadata(profile_id)
    )

    for attempt in range(3):
        force = attempt > 0
        if anonymous:
            headers = await get_guest_headers(force_refresh=force)
        else:
            if force:
                invalidate_pathfinder_headers(profile_id, own_session=own_session)
            if attempt == 2:
                refresh_id = (
                    effective_gql_profile_id(profile_id) if via_guest else profile_id
                )
                if not via_guest or refresh_id != profile_id:
                    try:
                        await force_refresh_token(refresh_id)
                    except SpotifyAuthError as exc:
                        last_error = exc
                        if not via_guest:
                            break

            headers = await resolve_pathfinder_headers(
                profile_id, force_refresh=force, own_session=own_session
            )
        try:
            async with _spotify_client() as client:
                body = await _execute_pathfinder(
                    client,
                    url,
                    headers.as_dict(),
                    operation_name,
                    variables,
                    sha256_hash,
                    method=method,
                )
        except SpotifyAuthError as exc:
            last_error = exc
            continue

        if _is_auth_error(body):
            last_error = SpotifyAuthError(
                "Spotify session rejected by Pathfinder",
                reconnect=attempt >= 1,
            )
            continue

        if errors := body.get("errors"):
            msg = errors[0].get("message", "Pathfinder query failed")
            if _looks_like_auth(msg):
                last_error = SpotifyAuthError(msg, reconnect=attempt >= 1)
                continue
            # GraphQL is partial-success by design: a response may carry fully
            # populated `data` *alongside* an `errors` array naming only the
            # sub-resolvers that failed. Spotify does this routinely — when its
            # `search.topResults.featured` resolver broke, every section we
            # actually render (tracks, albums, artists) still came back intact,
            # and failing the whole request threw all of it away and surfaced to
            # the user as a dead search box. Only fail when nothing usable came
            # back at all. The mapper reads `errors` to name the sections that
            # did fail (`SearchResults.degraded`).
            if _has_payload(body.get("data")):
                paths = [err.get("path") for err in errors]
                logger.log(
                    _partial_data_level(operation_name, paths),
                    "Pathfinder %s returned partial data; failed paths=%s first=%s",
                    operation_name,
                    paths[:5],
                    msg,
                )
                return body
            request = httpx.Request(method, url)
            response = httpx.Response(502, text=msg)
            raise httpx.HTTPStatusError(msg, request=request, response=response)
        return body

    if last_error is not None:
        raise last_error
    raise SpotifyAuthError("Spotify session unavailable", reconnect=True)


def _partial_data_level(operation_name: str, paths: list[Any]) -> int:
    """WARNING when a failed path touches something we render, else DEBUG."""
    if operation_name != "searchDesktop":
        return logging.WARNING
    for path in paths:
        if not isinstance(path, list) or len(path) < 2 or path[0] != "search":
            return logging.WARNING
        if path[1] not in _UNRENDERED_SEARCH_SECTIONS:
            return logging.WARNING
    return logging.DEBUG


def _is_auth_error(body: dict[str, Any]) -> bool:
    for err in body.get("errors") or []:
        ext = err.get("extensions") or {}
        if ext.get("code") in ("UNAUTHENTICATED", "FORBIDDEN"):
            return True
    return False


def _looks_like_auth(msg: str) -> bool:
    lower = msg.lower()
    return "token" in lower or "auth" in lower or "unauthenticated" in lower


def _has_payload(node: Any) -> bool:
    """True when any leaf beneath `node` actually carries a value.

    Distinguishes a *partial* GraphQL response — some resolvers succeeded,
    others errored and left their fields null — from a total failure, where
    `data` is absent or nulls all the way down. Deliberately generic rather
    than keyed to any one query's shape, so every Pathfinder operation gets
    the same treatment.
    """
    if node is None:
        return False
    if isinstance(node, dict):
        return any(_has_payload(value) for value in node.values())
    if isinstance(node, list):
        return any(_has_payload(value) for value in node)
    return True


async def _execute_pathfinder(
    client: httpx.AsyncClient,
    url: str,
    headers: dict[str, str],
    operation_name: str,
    variables: dict[str, Any],
    sha256_hash: str,
    *,
    method: str = "GET",
) -> dict[str, Any]:
    payload = {
        "operationName": operation_name,
        "variables": variables,
        "extensions": {
            "persistedQuery": {"version": 1, "sha256Hash": sha256_hash},
        },
    }
    if method.upper() == "POST":
        resp = await client.post(
            url,
            headers={**headers, "Content-Type": "application/json"},
            json=payload,
        )
    else:
        # Compact separators on purpose: Spotify keys its cache on the literal
        # query string, and whitespace here defeats it.
        vars_json = json.dumps(variables, separators=(",", ":"))
        ext_json = json.dumps(payload["extensions"], separators=(",", ":"))
        params = (
            f"operationName={operation_name}"
            f"&variables={urllib.parse.quote(vars_json)}"
            f"&extensions={urllib.parse.quote(ext_json)}"
        )
        resp = await client.get(f"{url}?{params}", headers=headers)
    if resp.status_code in (401, 403):
        raise SpotifyAuthError("Spotify token rejected", reconnect=False)
    resp.raise_for_status()
    return resp.json()
