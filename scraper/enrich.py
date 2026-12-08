"""
GigAmp enrichment: matches scraped performers to Spotify artists (client-credentials
flow, no user login needed), pulls genres and the two top tracks per artist, and
writes the per-city dataset the site consumes.

Quota-aware: Spotify Development Mode has an unpublished daily request quota (a
QUOTA_EXCEEDED 429 with a ~24 h Retry-After). So this script
  * spends one request per artist where it can (combined artist+track search),
  * works nearest-show-first so the next few weeks are always covered,
  * stops cleanly when the quota trips, writes whatever it has, and exits 0,
  * keeps a cache (docs/data/cache/artists.json) so the next daily run resumes.

Env: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET

Usage:
  python scraper/enrich.py            # all cities with a raw file
  python scraper/enrich.py --city vancouver

Output: docs/data/<city>.json, docs/data/index.json, docs/data/cache/artists.json
"""
import argparse
import base64
import json
import os
import re
import sys
import time
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lastfm import LastFM, LastFMError, tier_for  # noqa: E402
import lastfm as lastfm_mod  # noqa: E402
from common import canonical_genres  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "scraper" / "cities.json").read_text())
DATA_DIR = ROOT / "docs" / "data"
RAW_DIR = DATA_DIR / "raw"
CACHE_FILE = DATA_DIR / "cache" / "artists.json"
CACHE_TTL_DAYS = 30          # re-check an artist's tracks roughly monthly
MISS_TTL_DAYS = 14           # re-try artists we couldn't match after two weeks
MATCHER_VERSION = 4          # v4: Last.fm listener ranking picks the songs; Spotify only resolves IDs          # bump when matching logic improves: cached misses get retried
TRACKS_PER_ARTIST = 2
# Hard cap on Spotify requests per run, across all cities. A new city brings hundreds of
# unseen acts at once; the cap spreads them over several days instead of tripping the
# Development Mode daily quota (the one measured trip was after 682 calls in a run).
MAX_CALLS_PER_RUN = int(os.environ.get("GIGAMP_MAX_CALLS", "0")) or None

API = "https://api.spotify.com/v1"


class QuotaExceeded(RuntimeError):
    pass


# --- Spotify client ----------------------------------------------------------
class Spotify:
    def __init__(self, client_id: str, client_secret: str):
        self.client_id, self.client_secret = client_id, client_secret
        self.token, self.token_expiry = None, 0
        self.s = requests.Session()
        self.calls = 0
        self.top_tracks_available = True   # flipped off on the first 403/404 from that endpoint

    def _auth(self):
        if self.token and time.time() < self.token_expiry - 60:
            return
        basic = base64.b64encode(f"{self.client_id}:{self.client_secret}".encode()).decode()
        r = self.s.post("https://accounts.spotify.com/api/token",
                        data={"grant_type": "client_credentials"},
                        headers={"Authorization": f"Basic {basic}"}, timeout=30)
        r.raise_for_status()
        j = r.json()
        self.token, self.token_expiry = j["access_token"], time.time() + j.get("expires_in", 3600)

    def get(self, path: str, **params):
        if MAX_CALLS_PER_RUN and self.calls >= MAX_CALLS_PER_RUN:
            raise QuotaExceeded(f"Hit GIGAMP_MAX_CALLS={MAX_CALLS_PER_RUN}")
        self._auth()
        for attempt in range(6):
            r = self.s.get(f"{API}{path}", params=params,
                           headers={"Authorization": f"Bearer {self.token}"}, timeout=30)
            self.calls += 1
            if r.status_code == 429:
                wait = int(r.headers.get("Retry-After", "5"))
                body = {}
                try:
                    body = r.json()
                except ValueError:
                    pass
                if body.get("reason") == "QUOTA_EXCEEDED" or wait > 120:
                    raise QuotaExceeded(f"Spotify daily quota exceeded after {self.calls} calls "
                                        f"(Retry-After {wait}s ≈ {wait // 3600}h)")
                time.sleep(wait + 1)
                continue
            if r.status_code == 401:
                self.token = None
                self._auth()
                continue
            if r.status_code in (500, 502, 503):
                time.sleep(3 * (attempt + 1))
                continue
            r.raise_for_status()
            return r.json()
        raise RuntimeError(f"Spotify GET {path} failed after retries")


# --- Matching ----------------------------------------------------------------
FOLD = str.maketrans({"ı": "i", "ø": "o", "Ø": "O", "ß": "ss", "æ": "ae", "Æ": "AE", "œ": "oe", "ł": "l", "Ł": "L",
                      "đ": "d", "Đ": "D", "þ": "th", "ð": "d", "ħ": "h", "ŋ": "ng"})


def fold(s: str) -> str:
    """ASCII-fold a name: Altın Gün -> Altin Gun, Dälek -> Dalek."""
    s = unicodedata.normalize("NFKD", (s or "").translate(FOLD))
    return "".join(ch for ch in s if not unicodedata.combining(ch)).encode("ascii", "ignore").decode()


PAREN_RE = re.compile(r"\s*\((?:[^)]{1,30})\)\s*$")     # "Stitch (CA)", "Toro Y Moi (DJ Set)"


def name_variants(name: str) -> list[str]:
    """Search strings to try, in order, for one billed name."""
    out, seen = [], set()
    for v in (name, PAREN_RE.sub("", name), fold(name), fold(PAREN_RE.sub("", name))):
        v = v.strip()
        if v and v.lower() not in seen:
            seen.add(v.lower())
            out.append(v)
    return out


def norm(s: str) -> str:
    s = fold(s)
    s = s.lower().replace("&", "and")
    s = re.sub(r"\b(the|a|an)\b", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def pick_artist(name: str, candidates: list[dict], strict: bool = False) -> dict | None:
    """Search results are relevance-ranked. Prefer an exact name match, then a
    containing match; among ties keep Spotify's order (followers/popularity are
    no longer returned to Development Mode apps, so we can't rank on them)."""
    target = norm(name)
    exact = [c for c in candidates if norm(c["name"]) == target]
    if exact:
        exact.sort(key=lambda c: (c.get("followers") or {}).get("total") or 0, reverse=True)
        return exact[0]
    if strict:
        return None                        # heuristic names (Do604 titles) must match exactly
    tw = target.split()
    # Billing adds words around a real name: "Boy George And Culture Club" -> Culture Club,
    # "Sasha & John Digweed" -> John Digweed. Safe when the candidate is a whole-word phrase
    # inside the billed name and not trivially short; prefer the longest such candidate.
    contained = [c for c in candidates if len(norm(c["name"])) >= 5 and f" {norm(c['name'])} " in f" {target} "]
    if contained:
        return max(contained, key=lambda c: len(norm(c["name"])))
    for c in candidates:
        cn = norm(c["name"]); cw = cn.split()
        if not cn or not tw:
            continue
        # The other direction is where "Sleep" -> Sleep Token and "The Post" -> The Postal Service
        # came from. Only allow it for multi-word billed names with at most one extra word.
        if len(tw) >= 2 and f" {target} " in f" {cn} " and len(cw) <= len(tw) + 1:
            return c
    return None


def _track_dict(t: dict) -> dict:
    return {
        "id": t["id"],
        "uri": t["uri"],
        "name": t["name"],
        "popularity": t.get("popularity"),
        "album": t["album"]["name"],
        "album_type": t["album"].get("album_type"),
        "release_date": t["album"].get("release_date"),
        "duration_ms": t.get("duration_ms"),
        "explicit": t.get("explicit"),
    }


VERSION_RE = re.compile(r"\s*[-–(\[]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?|remix|mix|edit|version|live|stripped|acoustic|"
                        r"demo|mono|stereo|radio|single|album|extended|instrumental|deluxe|bonus|re-?recorded|"
                        r"anniversary|from|feat\.?|ft\.?|prod\.?|with)\b.*$", re.I)


def _dedupe_take(tracks: list[dict], n: int) -> list[dict]:
    """Take the first n distinct songs, treating remasters/mixes/edits of a song as the same song."""
    out, seen = [], set()
    for t in tracks:
        base = re.sub(r"\s+[-–]\s+.*$|\s*\(.*?\)|\s*\[.*?\]", "", t["name"])
        key = norm(VERSION_RE.sub("", base)) or norm(base) or norm(t["name"])
        if key in seen:
            continue                          # same song on album + single
        seen.add(key)
        out.append(_track_dict(t))
        if len(out) == n:
            break
    return out


def artist_entry(a: dict, tracks: list[dict], rank_source: str) -> dict:
    return {
        "spotify_id": a["id"],
        "spotify_name": a["name"],
        "url": a["external_urls"]["spotify"],
        "genres": a.get("genres", []),
        "popularity": a.get("popularity"),
        "followers": (a.get("followers") or {}).get("total"),
        "image": (a.get("images") or [{}])[-1].get("url"),
        "tracks": tracks,
        "rank_source": rank_source,
        "mbid": None,
    }


def _by_artist(pool: list[dict], artist_id: str) -> list[dict]:
    return [t for t in pool if any(x["id"] == artist_id for x in t.get("artists", []))]


def _song_key(title: str) -> str:
    base = re.sub(r"\s+[-–]\s+.*$|\s*\(.*?\)|\s*\[.*?\]", "", title or "")
    return norm(VERSION_RE.sub("", base)) or norm(base) or norm(title)


def pick_tracks(sp: Spotify, a: dict, market: str, tracks_pool: list[dict],
                lfm: LastFM | None, mbid: str | None) -> tuple[list[dict], str]:
    """Choose the artist's two songs.

    Ranking source, in order of preference:
      1. Spotify artist top-tracks (Extended Quota Mode apps only; Dev Mode lost it Feb 2026)
      2. Last.fm artist.getTopTracks - ranked by listeners, free, no quota. Spotify search is
         then used only to resolve each chosen song to a track ID for the embed player.
      3. Spotify search relevance (the old behaviour) when Last.fm has nothing.
    """
    if sp.top_tracks_available:
        try:
            j = sp.get(f"/artists/{a['id']}/top-tracks", market=market)
            tracks = _dedupe_take(j.get("tracks", []), TRACKS_PER_ARTIST)
            if tracks:
                return tracks, "top_tracks"
        except requests.HTTPError as e:
            if e.response is not None and e.response.status_code in (403, 404, 410):
                sp.top_tracks_available = False    # Development Mode: don't waste calls retrying
            else:
                raise

    own = _by_artist(tracks_pool, a["id"])
    lfm_top = lfm.top_tracks(a["name"], mbid) if (lfm and lfm.enabled) else []
    if lfm_top:
        wanted = []
        for t in lfm_top:
            k = _song_key(t["name"])
            if k and k not in wanted:
                wanted.append(k)
        chosen, used = [], set()
        pool_by_key = {}
        for t in own:
            pool_by_key.setdefault(_song_key(t["name"]), t)
        for k in wanted:
            if len(chosen) == TRACKS_PER_ARTIST:
                break
            t = pool_by_key.get(k)
            if t is None and len(chosen) < TRACKS_PER_ARTIST:
                # Not among the ten tracks the combined search returned: one targeted lookup.
                title = next(x["name"] for x in lfm_top if _song_key(x["name"]) == k)
                j = sp.get("/search", q=f'track:"{title}" artist:"{a["name"]}"', type="track", limit=5, market=market)
                cands = _by_artist(j.get("tracks", {}).get("items", []), a["id"])
                t = next((c for c in cands if _song_key(c["name"]) == k), cands[0] if cands else None)
            if t and t["id"] not in used:
                used.add(t["id"])
                chosen.append(_track_dict(t))
            if len(wanted) > 6 and len(chosen) == 0 and wanted.index(k) >= 3:
                break                               # three misses in a row: not on Spotify under these titles
        if len(chosen) == TRACKS_PER_ARTIST:
            return chosen, "lastfm"
        if chosen:                                  # top up from search order
            for t in _dedupe_take(own, 6):
                if t["id"] not in used and _song_key(t["name"]) not in {_song_key(c["name"]) for c in chosen}:
                    chosen.append(t)
                    if len(chosen) == TRACKS_PER_ARTIST:
                        break
            return chosen, "lastfm+search"

    if not own:
        # The scoped search's track list can be crowded out by look-alike names
        # (artist:"Elder" also matches Elderbrook), so search tracks by the matched name.
        j = sp.get("/search", q=f'artist:"{a["name"]}"', type="track", limit=10, market=market)
        own = _by_artist(j.get("tracks", {}).get("items", []), a["id"])
    if not own:
        j = sp.get("/search", q=f'{a["name"]}', type="track", limit=10, market=market)
        own = _by_artist(j.get("tracks", {}).get("items", []), a["id"])
    return _dedupe_take(own, TRACKS_PER_ARTIST), "search"


def rerank_cached(sp: Spotify, hit: dict, market: str, lfm: LastFM) -> None:
    """One-off upgrade of a cached, search-ranked artist to Last.fm ranking. Costs Last.fm calls
    (free) and at most a couple of Spotify calls when the top songs aren't in the cached pair."""
    try:
        lfm_top = lfm.top_tracks(hit["spotify_name"], (hit.get("reach") or {}).get("mbid"))
        if not lfm_top:
            return
        wanted = []
        for t in lfm_top:
            k = _song_key(t["name"])
            if k and k not in wanted:
                wanted.append(k)
        have = {_song_key(t["name"]): t for t in hit.get("tracks", [])}
        chosen = [have[k] for k in wanted if k in have][:TRACKS_PER_ARTIST]
        if len(chosen) < TRACKS_PER_ARTIST:
            a = {"id": hit["spotify_id"], "name": hit["spotify_name"]}
            for k in wanted:
                if len(chosen) == TRACKS_PER_ARTIST:
                    break
                if k in {_song_key(c["name"]) for c in chosen}:
                    continue
                title = next(x["name"] for x in lfm_top if _song_key(x["name"]) == k)
                j = sp.get("/search", q=f'track:"{title}" artist:"{a["name"]}"', type="track", limit=5, market=market)
                cands = _by_artist(j.get("tracks", {}).get("items", []), a["id"])
                t = next((c for c in cands if _song_key(c["name"]) == k), None)
                if t:
                    chosen.append(_track_dict(t))
                if wanted.index(k) >= 3 and not chosen:
                    break
        if chosen:
            for t in hit.get("tracks", []):
                if len(chosen) == TRACKS_PER_ARTIST:
                    break
                if _song_key(t["name"]) not in {_song_key(c["name"]) for c in chosen}:
                    chosen.append(t)
            hit["tracks"] = chosen[:TRACKS_PER_ARTIST]
            hit["rank_source"] = "lastfm" if len([k for k in wanted[:TRACKS_PER_ARTIST]]) else "lastfm+search"
    except QuotaExceeded:
        raise
    except Exception as ex:                       # never let a re-rank break the run
        print(f"rerank failed for {hit.get('spotify_name')}: {ex}", file=sys.stderr)


def lookup_artist(sp: Spotify, name: str, market: str, cache: dict, strict: bool = False,
                  lfm: LastFM | None = None) -> dict:
    """Resolve one billed act to a Spotify artist + two tracks, cheaply.

    1. One combined search (type=artist,track, artist-scoped query) usually yields
       both the artist and their top-ranked tracks: 1 request.
    2. If the app still has /artists/{id}/top-tracks (Extended Quota Mode), use it
       for Spotify's own popularity ranking: +1 request, tried once per run.
    3. If the scoped query found no artist, retry with a plain query: +1 request.
    """
    key = norm(name)
    hit = cache.get(key)
    lfm_on = bool(lfm and lfm.enabled)
    # "Not on Last.fm" recorded without Last.fm actually having been asked (every entry
    # written while the key was failing, 2-7 Dec 2026) is not a verdict. Look it up again.
    if hit and hit.get("skip_reason") == "not_on_lastfm" and not hit.get("lfm_checked") and lfm_on:
        hit = None
    if hit and hit.get("fetched_at"):
        age = datetime.now(timezone.utc) - datetime.fromisoformat(hit["fetched_at"])
        ttl = CACHE_TTL_DAYS if hit.get("spotify_id") else MISS_TTL_DAYS
        stale_miss = hit.get("matcher") != MATCHER_VERSION and (
            not hit.get("spotify_id") or norm(hit.get("spotify_name", "")) != norm(hit.get("query", name)))
        # Cached hits ranked by Spotify search get re-ranked by Last.fm listeners once, cheaply.
        if (age < timedelta(days=ttl) and not stale_miss and hit.get("spotify_id") and lfm_on
                and hit.get("rank_source") == "search" and hit.get("matcher") != MATCHER_VERSION):
            rerank_cached(sp, hit, market, lfm)
            hit["matcher"] = MATCHER_VERSION
        if age < timedelta(days=ttl) and not stale_miss:
            # Backfill Last.fm for entries that never had it, or had it without the MusicBrainz
            # id, or were written while Last.fm could not be asked (no reach, not checked).
            unasked = not hit.get("reach") and not hit.get("lfm_checked")
            needs_lfm = "reach" not in hit or unasked or (hit.get("reach") and "mbid" not in hit["reach"])
            if needs_lfm and lfm_on:
                try:
                    info = lfm.artist_info(hit.get("spotify_name") or name)
                except LastFMError:
                    return hit                          # still cannot ask: try again next run
                hit["lfm_checked"] = True
                hit["reach"] = ({"listeners": info["listeners"], "playcount": info["playcount"], "tags": info["tags"],
                                 "tier": tier_for(info["listeners"]), "lastfm_url": info["url"], "mbid": info.get("mbid")}
                                if info else (hit.get("reach") or None))
                if info and info.get("mbid"):
                    hit["mbid"] = info["mbid"]
                # Songs for these were picked by search order because Last.fm was not answering.
                if info and unasked and hit.get("spotify_id") and hit.get("rank_source") == "search":
                    rerank_cached(sp, hit, market, lfm)
            return hit

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")

    # Free step first: Last.fm audience size + tags. Also the quota gate for heuristic
    # (Do604- and Skiddle-derived) names: if nobody has ever scrobbled it, don't spend a
    # Spotify call. The gate only closes on a real answer, never on a Last.fm failure.
    reach, lfm_checked = None, False
    if lfm_on:
        try:
            info = lfm.artist_info(name)
            lfm_checked = True
        except LastFMError:
            info = None
        if info:
            reach = {"listeners": info["listeners"], "playcount": info["playcount"], "tags": info["tags"],
                     "tier": tier_for(info["listeners"]), "lastfm_url": info["url"], "mbid": info.get("mbid")}
        elif strict and not lfm_checked:
            # A name guessed from a listing title cannot be vetted while Last.fm is down.
            # Leave it out of the cache entirely so the next run asks again.
            cache.pop(key, None)
            return {"query": name, "spotify_id": None, "unvetted": True}
        elif strict:
            cache[key] = {"query": name, "fetched_at": now, "spotify_id": None, "reach": None,
                          "skip_reason": "not_on_lastfm", "matcher": MATCHER_VERSION, "lfm_checked": True}
            return cache[key]

    # Search ladder: scoped combined search on the name; then a plain artist search
    # (non-strict only); then the same with parentheticals dropped / accents folded.
    a, tracks_pool, seen_cands = None, [], []
    variants = name_variants(name)
    for i, v in enumerate(variants):
        res = sp.get("/search", q=f'artist:"{v}"', type="artist,track", limit=10, market=market)
        cands = res.get("artists", {}).get("items", [])
        seen_cands += [c["name"] for c in cands[:3]]
        a = pick_artist(v, cands, strict) or pick_artist(name, cands, strict)
        if a:
            tracks_pool = res.get("tracks", {}).get("items", [])
            break
        if not strict:
            res = sp.get("/search", q=v, type="artist", limit=5, market=market)
            cands = res.get("artists", {}).get("items", [])
            seen_cands += [c["name"] for c in cands[:3]]
            a = pick_artist(v, cands) or pick_artist(name, cands)
            if a:
                break
        if strict and i >= 1:
            break                              # heuristic names: two tries is plenty
    if not a:
        cache[key] = {"query": name, "fetched_at": now, "spotify_id": None, "reach": reach, "lfm_checked": lfm_checked,
                      "matcher": MATCHER_VERSION, "candidates": list(dict.fromkeys(seen_cands))[:6]}
        return cache[key]

    tracks, rank_source = pick_tracks(sp, a, market, tracks_pool, lfm, (reach or {}).get("mbid"))

    if lfm and lfm.enabled and norm(a["name"]) != norm(name):
        # Billed as "Boy George And Culture Club", matched to Culture Club: measure the real act.
        try:
            info = lfm.artist_info(a["name"])
        except LastFMError:
            info, lfm_checked = None, False
        if info and info["listeners"] > ((reach or {}).get("listeners") or 0):
            reach = {"listeners": info["listeners"], "playcount": info["playcount"], "tags": info["tags"],
                     "tier": tier_for(info["listeners"]), "lastfm_url": info["url"]}
    entry = {"query": name, "fetched_at": now, "reach": reach, "matcher": MATCHER_VERSION, "lfm_checked": lfm_checked}
    entry.update(artist_entry(a, tracks, rank_source))
    entry["mbid"] = (reach or {}).get("mbid")
    cache[key] = entry
    return entry


# --- Build -------------------------------------------------------------------
def build_city(city: dict, raw: dict, cache: dict, pending: list[str], stopped_reason: str | None) -> dict:
    """Assemble the site dataset from the raw events and whatever the cache holds."""
    events_out, unmatched = [], []
    for e in raw["events"]:
        artists = []
        for p in e["performers"]:
            a = cache.get(norm(p["name"]))
            if a and a.get("spotify_id") and a.get("tracks"):
                artists.append({
                    "name": p["name"],
                    "spotify_name": a["spotify_name"],
                    "spotify_id": a["spotify_id"],
                    "url": a["url"],
                    "genres": a["genres"],
                    "songkick_genres": p.get("songkick_genres", []),
                    "popularity": a.get("popularity"),
                    "followers": a.get("followers"),
                    "image": a.get("image"),
                    "tracks": a["tracks"],
                    "rank_source": a.get("rank_source"),
                    "mbid": a.get("mbid") or (a.get("reach") or {}).get("mbid"),
                    "reach": a.get("reach") or {"listeners": 0, "tier": 0, "tags": []},
                })
                if not a.get("reach") and not a.get("lfm_checked"):
                    artists[-1]["reach_unknown"] = True     # Last.fm has not been asked yet: say nothing, not "not on Last.fm"
                artists[-1]["genres_canon"] = canonical_genres(artists[-1])
            elif a is None and p.get("strict"):
                continue        # a name guessed from a listing title is not shown until it has been vetted
            elif a is None:
                # Not looked up yet: the per-run Spotify cap or the daily quota stopped us first.
                # Keep the act on the bill without tracks so the show is still listed; the next
                # run fills it in. (An act we looked up and could not match is left out below.)
                artists.append({"name": p["name"], "pending": True, "spotify_name": None, "spotify_id": None,
                                "url": None, "genres": [], "songkick_genres": p.get("songkick_genres", []),
                                "image": None, "tracks": [], "genres_canon": canonical_genres({"songkick_genres": p.get("songkick_genres", [])}),
                                "reach": {"listeners": 0, "tier": 0, "tags": []}})
            elif p["name"] not in {u["artist"] for u in unmatched}:   # looked up, no usable match
                unmatched.append({"artist": p["name"], "event": e["name"], "date": e["start"][:10],
                                  "reason": a.get("skip_reason") or ("no_tracks" if a.get("spotify_id") else "no_match"),
                                  "candidates": a.get("candidates", [])})
        artists = collapse_same_spotify(artists)
        if artists:
            events_out.append({
                "id": e["id"], "name": e["name"], "source": e.get("source", "songkick"),
                "date": e["start"][:10], "start": e["start"],
                "venue": e["venue"], "venue_id": e.get("venue_id"), "locality": e["locality"], "url": e["url"],
                "also_listed": e.get("also_listed", []), "price": e.get("price"),
                "lat": e.get("lat"), "lng": e.get("lng"),
                "headliner": artists[0]["name"], "artists": artists,
            })
    return {
        "city": city["slug"],
        "city_name": city["name"],
        "market": city.get("market", "US"),
        "timezone": city.get("timezone"),
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "scraped_at": raw["scraped_at"],
        "horizon_days": raw["horizon_days"],
        "source": raw["source"],
        "venues": raw.get("venues", {}),
        "big_venues": city.get("big_venues", []),
        "sources": sorted({e["source"] for e in events_out}),
        "events": events_out,
        "unmatched": unmatched,
        "pending": pending,                     # acts not yet looked up (quota); next run continues
        "stopped_reason": stopped_reason,
        "skipped": [{"name": s["name"], "date": s["start"][:10], "venue": s["venue"], "reason": s["skip_reason"]}
                    for s in raw.get("skipped", [])],
    }


def collapse_same_spotify(artists: list[dict]) -> list[dict]:
    """Two billed names that resolved to the same Spotify artist are one act on the bill
    ("Sasha & John Digweed" -> John Digweed, plus "John Digweed"). Keep the entry whose
    billed name matches Spotify exactly, else the first; remember the other billing."""
    by_id, order = {}, []
    for a in artists:
        sid = a.get("spotify_id")
        if sid not in by_id:
            by_id[sid] = a
            order.append(sid)
            continue
        kept = by_id[sid]
        exact_new = norm(a["name"]) == norm(a.get("spotify_name", ""))
        exact_old = norm(kept["name"]) == norm(kept.get("spotify_name", ""))
        winner, loser = (a, kept) if (exact_new and not exact_old) else (kept, a)
        winner.setdefault("also_billed", [])
        if loser["name"] != winner["name"] and loser["name"] not in winner["also_billed"]:
            winner["also_billed"].append(loser["name"])
        for n in loser.get("also_billed", []):
            if n not in winner["also_billed"] and n != winner["name"]:
                winner["also_billed"].append(n)
        by_id[sid] = winner
    return [by_id[sid] for sid in order]


def enrich_city(sp: Spotify, city: dict, cache: dict, lfm: LastFM | None = None) -> dict:
    raw = json.loads((RAW_DIR / f"{city['slug']}.json").read_text())
    market = city.get("market", "US")
    # Nearest shows first, headliners before support, each act once.
    queue, seen = [], set()
    for e in sorted(raw["events"], key=lambda e: e["start"]):
        for p in e["performers"]:
            k = norm(p["name"])
            if k and k not in seen:
                seen.add(k)
                queue.append((p["name"], bool(p.get("strict"))))
    stopped, pending = None, []
    for i, (name, strict) in enumerate(queue):
        try:
            lookup_artist(sp, name, market, cache, strict, lfm)
        except QuotaExceeded as e:
            stopped = str(e)
            pending = [n for n, _ in queue[i:] if norm(n) not in cache]   # only the acts still unseen
            break
    return build_city(city, raw, cache, pending, stopped)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--city")
    args = ap.parse_args()

    cid, sec = os.environ.get("SPOTIFY_CLIENT_ID"), os.environ.get("SPOTIFY_CLIENT_SECRET")
    if not cid or not sec:
        sys.exit("Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET")
    sp = Spotify(cid, sec)
    lfm = lastfm_mod.from_env()
    if not lfm.enabled:
        print("LASTFM_API_KEY not set: audience-size data disabled, no Spotify pre-filter", file=sys.stderr)

    CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
    cache = json.loads(CACHE_FILE.read_text()) if CACHE_FILE.exists() else {}

    index = {"generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "cities": []}
    quota_hit = False
    for city in CONFIG["cities"]:
        if args.city and city["slug"] != args.city:
            continue
        if not (RAW_DIR / f"{city['slug']}.json").exists():
            print(f"{city['slug']}: no raw file, run scrape.py first", file=sys.stderr)
            continue
        try:
            data = enrich_city(sp, city, cache, lfm)
        finally:
            CACHE_FILE.write_text(json.dumps(cache, indent=0, ensure_ascii=False))
        (DATA_DIR / f"{city['slug']}.json").write_text(json.dumps(data, indent=1, ensure_ascii=False))
        n_art = sum(len(e["artists"]) for e in data["events"])
        index["cities"].append({
            "slug": city["slug"], "name": city["name"], "timezone": city.get("timezone"),
            "events": len(data["events"]), "artists": n_art, "pending": len(data["pending"]),
            "generated_at": data["generated_at"],
        })
        print(f"{city['slug']}: {len(data['events'])} events, {n_art} artists matched, "
              f"{len(data['unmatched'])} unmatched, {len(data['pending'])} pending, "
              f"{sp.calls} Spotify calls, {lfm.calls} Last.fm calls, top-tracks endpoint {'available' if sp.top_tracks_available else 'unavailable (Dev Mode)'}")
        if data["stopped_reason"]:
            quota_hit = True
            print(f"  stopped early: {data['stopped_reason']} - the next run picks up the remaining acts.")

    idx_path = DATA_DIR / "index.json"
    if idx_path.exists() and args.city:
        old = json.loads(idx_path.read_text())
        done = {c["slug"] for c in index["cities"]}
        index["cities"] += [c for c in old.get("cities", []) if c["slug"] not in done]
    idx_path.write_text(json.dumps(index, indent=1))
    # Measured, not guessed: how much of the Dev Mode daily quota a run really spends.
    health_path = DATA_DIR / "health.json"
    health = json.loads(health_path.read_text()) if health_path.exists() else {}
    runs = (health.get("spotify") or {}).get("recent", [])
    runs = (runs + [{"at": index["generated_at"], "calls": sp.calls, "quota_hit": quota_hit}])[-14:]
    health["lastfm"] = {"at": index["generated_at"], "ok": lfm.errors == 0, "calls": lfm.calls, "failed": lfm.errors,
                        "error": lfm.last_error if lfm.errors else None, "enabled": lfm.enabled}
    if lfm.errors:
        print(f"::warning::Last.fm failed on {lfm.errors} lookups ({lfm.last_error}). Acts looked up in this run have no "
              f"audience size yet and will be filled in when Last.fm answers again.")
    health["spotify"] = {"at": index["generated_at"], "calls": sp.calls, "lastfm_calls": lfm.calls,
                         "quota_hit": quota_hit, "recent": runs}
    health_path.write_text(json.dumps(health, indent=1))
    if quota_hit:
        print("::warning::Spotify daily quota reached; dataset is partial and will fill in on the next run.")


if __name__ == "__main__":
    main()
