"""Collapse the same recording listed under several catalog ids.

Search upstreams (Spotify especially) return one row per *release* a recording
appears on: the album, the single, every compilation and every anniversary
reissue. Six "Hotel California - 2013 Remaster" rows with six ids is one song
to a listener. This module decides which rows are the same recording, and is
provider-agnostic on purpose so both Spotify access modes cannot
drift — it is applied at the router, after the provider has mapped its shape.

The key deliberately errs on the side of keeping rows apart: a qualifier that
is not recognised is treated as meaningful, because merging two different
recordings is a worse mistake than showing one twice.
"""
from __future__ import annotations

import re
import unicodedata

from ..schemas import Artist, SearchResults, Track

# ── Title qualifiers ────────────────────────────────────────────────────────
#
# A qualifier is a parenthesised / bracketed segment, or a " - " suffix. Each
# one is classified in this order:
#   1. STRIP  — fullmatch: describes the same master (packaging, remaster tag).
#   2. KEEP   — search: names a different recording; it stays in the key.
#   3. unknown — kept in the key, because we cannot prove it is the same take.
#
# Every pattern carries the reason it is on its list, so the next person can
# argue with the classification rather than the regex.

_STRIP_QUALIFIERS: list[tuple[re.Pattern[str], str]] = [
    (
        re.compile(r"(digitally )?remaster(ed)?( version)?( \d{4})?"),
        "a remaster is the same performance mastered again",
    ),
    (
        re.compile(r"\d{4}( digital(ly)?)? remaster(ed)?( version)?"),
        "year-prefixed remaster tag, same master",
    ),
    (
        re.compile(
            r"(single|album|original|lp|original album|album cut|full length|"
            r"original single) version"
        ),
        "release-slot label on the same take",
    ),
    (
        re.compile(r"original mix"),
        "the un-remixed original, i.e. the canonical recording",
    ),
    (
        re.compile(r"(\d{4} )?(re-?issue|reissued)"),
        "a reissue re-presses the same master",
    ),
    (
        re.compile(r"bonus track"),
        "placement on the album, not a different take",
    ),
    (
        re.compile(
            r"((\d+(st|nd|rd|th) )?(anniversary|deluxe|expanded|special|"
            r"collector'?s|super deluxe|platinum|legacy|limited)( edition| version)?"
            r"( \d{4})?)"
        ),
        "packaging tier of the same recording",
    ),
    (
        re.compile(r"(music )?from (the )?.+|.*soundtrack.*|original motion picture.*"),
        "soundtrack sourcing tag on the same master",
    ),
    (
        re.compile(r"(explicit|clean)"),
        "content rating is carried by Track.explicit, not the title",
    ),
]

_KEEP_QUALIFIERS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\blive\b|\bunplugged\b|\bconcert\b|\bbootleg\b"), "a live cut is a different performance"),
    (re.compile(r"\bacoustic\b|\bpiano\b|\borchestral\b|\bsymphonic\b|\bstripped\b"), "re-arranged, re-recorded"),
    (re.compile(r"\bremix\b|\bmix\b|\bflip\b|\bbootleg\b|\bdub\b"), "a remix is a different production"),
    (re.compile(r"\bsped[\s-]?up\b|\bslowed\b|\bnightcore\b|\breverb\b|\bchopped\b"), "tempo/pitch-altered edit"),
    (re.compile(r"\bversion\b"), "any other 'X version' (country, Taylor's, español) is a re-recording"),
    (re.compile(r"\binstrumental\b|\bkaraoke\b|\ba ?cappella\b|\bacapella\b"), "vocals or backing removed"),
    (re.compile(r"\bdemo\b|\brehearsal\b|\bsession\b|\bsessions\b|\btake \d+\b|\bouttake\b|\boutake\b"), "an earlier or alternate take"),
    (re.compile(r"\bradio edit\b|\bedit\b|\bextended\b|\bshort\b"), "a different cut length"),
    (re.compile(r"\bcover\b|\btribute\b"), "a different performer's recording"),
    (re.compile(r"\bmono\b|\bstereo\b"), "different mix of the same session"),
    (re.compile(r"\bcensored\b|\bclean edit\b"), "an altered vocal take"),
]

_FEAT_RE = re.compile(r"^(?:feat\.?|ft\.?|featuring|with)\s+(.+)$")
_BRACKET_RE = re.compile(r"[\(\[\{]([^\)\]\}]*)[\)\]\}]")
_DASH_SPLIT_RE = re.compile(r"\s+[-–—]\s+")
_ARTIST_SPLIT_RE = re.compile(
    r",|&|/|;|\+|\band\b|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bvs\.?\b|\bwith\b"
)
_NON_ALNUM_RE = re.compile(r"[^0-9a-z]+")
_APOSTROPHE_RE = re.compile(r"['’`]")

# Three-second tolerance. The same master shows up as 391s on every
# compilation, give or take a second of padding, while a live cut or an edit
# is minutes off. `recording_key` buckets by this for a printable key;
# `dedupe_tracks` compares actual durations so two rows one second apart are
# never split by a bucket boundary.
_DURATION_TOLERANCE_SEC = 3


def _fold(text: str) -> str:
    """Casefold and strip diacritics, so 'Beyoncé' and 'Beyonce' agree."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch)).casefold()


def _squash(text: str) -> str:
    """Reduce to `[a-z0-9 ]` with single spaces — punctuation never disambiguates."""
    text = _APOSTROPHE_RE.sub("", text)
    return _NON_ALNUM_RE.sub(" ", text).strip()


def _split_names(names: str) -> list[str]:
    return [n for n in (_squash(p) for p in _ARTIST_SPLIT_RE.split(names)) if n]


def _classify_qualifier(segment: str, artist_folded: str) -> str | None:
    """Return the normalised qualifier to keep, or None to drop it."""
    seg = _squash(segment)
    if not seg:
        return None

    feat = _FEAT_RE.match(seg)
    if feat:
        # "(feat. X)" is only decoration when X is already credited in the
        # artist field; otherwise the featured name may mark a different
        # release (a remix with a guest verse), so it stays in the key.
        featured = _split_names(feat.group(1))
        if featured and all(name in artist_folded for name in featured):
            return None
        return "feat " + " ".join(featured)

    for pattern, _why in _STRIP_QUALIFIERS:
        if pattern.fullmatch(seg):
            return None
    for pattern, _why in _KEEP_QUALIFIERS:
        if pattern.search(seg):
            return seg
    return seg


def normalized_title(title: str, artist: str = "") -> str:
    """Title reduced to the recording it names: base text + meaningful qualifiers."""
    folded = _fold(title)
    artist_folded = _squash(_fold(artist))

    kept: list[str] = []
    for match in _BRACKET_RE.finditer(folded):
        q = _classify_qualifier(match.group(1), artist_folded)
        if q:
            kept.append(q)
    without_brackets = _BRACKET_RE.sub(" ", folded)

    parts = _DASH_SPLIT_RE.split(without_brackets)
    base = _squash(parts[0])
    for segment in parts[1:]:
        q = _classify_qualifier(segment, artist_folded)
        if q:
            kept.append(q)

    if not base:
        # A title that was *only* qualifiers ("(Intro)") keeps them as its base.
        base = " ".join(kept)
        kept = []
    return base + ("|" + "+".join(sorted(kept)) if kept else "")


def normalized_artist(artist: str) -> str:
    """First credited artist only, so 'A & B' and 'A, B' agree with 'A'."""
    names = _split_names(_fold(artist))
    return names[0] if names else ""


def _explicit_flag(track: Track) -> str:
    if track.explicit is True:
        return "e"
    if track.explicit is False:
        return "c"
    return "?"


def _identity(track: Track) -> tuple[str, int | None, str | None]:
    """(base, duration, explicit flag) — or (isrc, None, None) when ISRC is known."""
    isrc = (track.isrc or "").strip().upper()
    if isrc:
        return f"isrc:{isrc}", None, None
    base = (
        f"{normalized_title(track.title, track.artist)}"
        f"|{normalized_artist(track.artist)}"
    )
    return base, max(0, int(track.duration or 0)), _explicit_flag(track)


def recording_key(track: Track) -> str:
    """Identity of the recording a search row represents.

    ISRC wins when a provider supplies one (library snapshots can; Spotify search does
    not). Otherwise `(title, primary artist, duration bucket, explicit flag)`.
    The explicit flag is `e` / `c` / `?`; see `dedupe_tracks` for how `?`
    matches either known value.
    """
    base, duration, flag = _identity(track)
    if duration is None:
        return base
    return f"{base}|{round(duration / _DURATION_TOLERANCE_SEC)}|{flag}"


def _same_rating(flag: str | None, kept_flag: str | None) -> bool:
    if flag is None or flag == "?" or kept_flag == "?":
        # ISRC match, or an unknown rating on either side: the same song.
        return True
    # Both ratings known: clean and explicit are different masters.
    return flag == kept_flag


def dedupe_tracks(tracks: list[Track]) -> list[Track]:
    """Keep the first row of each recording, in the order given.

    Order is preserved on purpose — upstream ranking already puts the
    canonical release first, so "first occurrence wins" is what picks the
    album cut over the compilation. Idempotent: a row is only ever compared
    against rows that were themselves kept.
    """
    seen_ids: set[str] = set()
    kept: dict[str, list[tuple[int | None, str | None]]] = {}
    out: list[Track] = []
    for track in tracks:
        if track.id in seen_ids:
            continue
        base, duration, flag = _identity(track)
        duplicate = any(
            _same_rating(flag, kept_flag)
            and (
                duration is None
                or kept_duration is None
                or abs(duration - kept_duration) <= _DURATION_TOLERANCE_SEC
            )
            for kept_duration, kept_flag in kept.get(base, ())
        )
        if duplicate:
            continue
        seen_ids.add(track.id)
        kept.setdefault(base, []).append((duration, flag))
        out.append(track)
    return out


def dedupe_search_results(results: SearchResults) -> SearchResults:
    """Each recording listed once, and each playlist once. Albums/artists untouched.

    Playlists dedupe by id only: two playlists with the same name are two
    different curators' lists, which is exactly what a listener browsing
    "80s songs" wants to see side by side.
    """
    deduped = dedupe_tracks(results.tracks)
    seen: set[str] = set()
    playlists = []
    for playlist in results.playlists:
        if playlist.id in seen:
            continue
        seen.add(playlist.id)
        playlists.append(playlist)
    if len(deduped) == len(results.tracks) and len(playlists) == len(results.playlists):
        return results
    return results.model_copy(update={"tracks": deduped, "playlists": playlists})


def dedupe_artist_top_tracks(artist: Artist) -> Artist:
    """An artist page's top tracks carry the same release-per-row duplication.

    Album tracklists and playlists are *not* deduped anywhere: a playlist can
    legitimately contain a song twice.
    """
    deduped = dedupe_tracks(artist.top_tracks)
    if len(deduped) == len(artist.top_tracks):
        return artist
    return artist.model_copy(update={"top_tracks": deduped})
