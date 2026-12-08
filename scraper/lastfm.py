"""
Last.fm lookups: free, generous, and the only open source of artist audience size that
covers tiny acts. artist.getInfo gives total listeners + playcount + community tags.

We use it for two things:
  * "reach" (audience-size tiers on a log scale) for the site's slider
  * a cheap pre-filter: an act Last.fm has never seen is almost never on Spotify either,
    so we skip the (quota-limited) Spotify request for heuristic names.

Env: LASTFM_API_KEY  (free key: https://www.last.fm/api/account/create)
"""
import os
import re
import time

import requests

API = "https://ws.audioscrobbler.com/2.0/"
UA = "GigAmp/0.4 (+https://github.com/brianmagennis/GigAmp)"

# Tag noise Last.fm users add that isn't a genre.
TAG_JUNK_RE = re.compile(
    r"^(seen live|all|favorites?|favourites?|awesome|love|beautiful|amazing|good|great|"
    r"under \d+ listeners|\d{2,4}s?|canada|canadian|vancouver|british columbia|usa|american|"
    r"british|uk|female vocalists?|male vocalists?|singer-songwriter|songwriter|"
    r"my music|check out|new|local|indie\s*$|"
    r"italian|italy|german|germany|french|france|swedish|sweden|norwegian|norway|finnish|finland|danish|denmark|"
    r"japanese|japan|korean|korea|k-pop girl group|australian|australia|british|england|english|scottish|irish|ireland|"
    r"spanish|spain|mexican|mexico|brazilian|brazil|dutch|netherlands|belgian|polish|russian|chinese|turkish|turkey|"
    r"portuguese|portugal|icelandic|iceland|austrian|swiss|greek|argentin\w*|chilean|colombian|african|european|"
    r"vancouver|toronto|montreal|seattle|portland|bc|ontario|quebec|nyc|new york|los angeles|california|texas|chicago)$", re.I)

# Audience tiers on Last.fm total listeners (log-ish). Index doubles as slider position.
TIERS = [
    ("unknown", 0, 0),                     # not on Last.fm at all
    ("underground", 1, 5_000),
    ("emerging", 5_000, 50_000),
    ("established", 50_000, 500_000),
    ("big", 500_000, float("inf")),
]


def tier_for(listeners) -> int:
    if not listeners:
        return 0
    for i, (_, lo, hi) in enumerate(TIERS[1:], start=1):
        if lo <= listeners < hi:
            return i
    return len(TIERS) - 1


class LastFMError(RuntimeError):
    """Last.fm did not answer the question: a bad or suspended key, a rate limit, an outage.
    Not the same thing as 'Last.fm has never heard of this act', which is a real answer."""


# https://www.last.fm/api/errorcodes
NOT_FOUND = 6                       # "The artist you supplied could not be found": a real answer
RETRY = {11, 16, 29}                # service offline, temporary error, rate limit exceeded
FATAL = {4, 10, 13, 26}             # auth failed, invalid key, bad signature, suspended key


class LastFM:
    def __init__(self, api_key: str | None):
        self.key = api_key
        self.s = requests.Session()
        self.calls = 0
        self.errors = 0
        self.last_error = None
        self.dead = None            # set once the key itself is refused: no point asking again this run

    @property
    def enabled(self) -> bool:
        return bool(self.key)

    def _call(self, params: dict) -> dict | None:
        """The parsed response, None for 'not found', or LastFMError.

        Until Dec 2026 every error was read as 'not found'. When the key stopped working,
        each act looked up was recorded as unknown to Last.fm: no audience size, songs
        picked by search order, and every Do604 act rejected by the not-on-Last.fm gate."""
        if self.dead:
            raise LastFMError(self.dead)
        problem = "no response"
        for attempt in range(3):
            try:
                r = self.s.get(API, params={**params, "api_key": self.key, "format": "json"},
                               headers={"User-Agent": UA}, timeout=20)
            except requests.RequestException as ex:
                problem = f"{type(ex).__name__}"
                time.sleep(2 * (attempt + 1))
                continue
            self.calls += 1
            try:
                j = r.json()
            except ValueError:
                j = {}
            code = j.get("error")
            if code is not None:
                code = int(code)
                if code == NOT_FOUND:
                    return None
                problem = f"Last.fm error {code}: {str(j.get('message') or '')[:120]}"
                if code in FATAL:
                    self.dead = problem
                    break
                time.sleep((5 if code == 29 else 2) * (attempt + 1))
                continue
            if r.status_code == 429 or r.status_code >= 500 or not j:
                problem = f"HTTP {r.status_code}"
                time.sleep(2 * (attempt + 1))
                continue
            return j
        self.errors += 1
        self.last_error = problem
        raise LastFMError(problem)

    def artist_info(self, name: str) -> dict | None:
        """{'name','listeners','playcount','tags','url','mbid'}, or None if Last.fm does not
        know the act. Raises LastFMError when Last.fm could not be asked."""
        if not self.key:
            return None
        j = self._call({"method": "artist.getInfo", "artist": name, "autocorrect": 0})
        a = (j or {}).get("artist")
        if not a:
            return None
        stats = a.get("stats") or {}
        tags = [t["name"].lower() for t in (a.get("tags") or {}).get("tag", []) if isinstance(t, dict)]
        tags = [t for t in tags if not TAG_JUNK_RE.match(t)][:4]
        listeners = int(stats.get("listeners") or 0)
        # Last.fm auto-creates empty pages for anything ever scrobbled once; treat ~0 as unknown.
        if listeners < 2:
            return None
        return {"name": a.get("name"), "listeners": listeners, "playcount": int(stats.get("playcount") or 0),
                "tags": tags, "url": a.get("url"), "mbid": a.get("mbid") or None}

    def top_tracks(self, name: str, mbid: str | None = None, limit: int = 10) -> list[dict]:
        """Artist's top tracks ranked by Last.fm listeners: [{'name','listeners','playcount'}].
        Empty when unknown, and also when Last.fm cannot be asked: the caller then falls back
        to search order and the act is re-ranked once Last.fm is answering again."""
        if not self.key:
            return []
        params = {"method": "artist.getTopTracks", "limit": limit, "autocorrect": 0}
        params.update({"mbid": mbid} if mbid else {"artist": name})
        try:
            j = self._call(params)
        except LastFMError:
            return []
        items = ((j or {}).get("toptracks") or {}).get("track") or []
        if isinstance(items, dict):
            items = [items]
        return [{"name": t.get("name", ""), "listeners": int(t.get("listeners") or 0),
                 "playcount": int(t.get("playcount") or 0)} for t in items if t.get("name")]


def from_env() -> LastFM:
    return LastFM(os.environ.get("LASTFM_API_KEY"))
