"""
Skiddle source: UK gig listings from Skiddle's official events API, searched by a centre
point and a radius. It is the second source for Belfast and Glasgow, where Do604 has no
equivalent: promoters list their own shows on Skiddle, so it carries small-room and
self-promoted nights that Songkick misses. It also carries tribute and club nights, which
scrape.py's existing filters drop.

Free API, key required: https://www.skiddle.com/api/  (env SKIDDLE_API_KEY, a GitHub secret).
Docs: https://github.com/Skiddle/web-api/wiki/Events-API

Configure per city in cities.json:
  "centre": {"lat": 54.5973, "lng": -5.9301}, "radius_km": 10,
  "skiddle": {"enabled": true}
"""
import os
import re
import time
from datetime import date, timedelta

import requests

from do604 import JUNK_RE, extract_artists

API = "https://www.skiddle.com/api/v1/events/search/"
PAGE = 100
MAX_PAGES = 12


# Skiddle is where the UK's tribute circuit lists itself. Events tagged as such are dropped
# here; untagged ones ("Definitely Oasis") are caught later because a name guessed from a
# title must match a Spotify artist exactly and exist on Last.fm before it is listed.
TRIBUTE_TAG_RE = re.compile(r"\b(tribute|covers?)\b", re.I)


# What the live API showed on 1 Dec 2026: the search response carries no artist names at
# all (the artists and genres arrays come back empty), so every act has to be read out of a
# promoter's free-text title. Much of a city's LIVE category is not gigs: pub residencies,
# Christmas parties, ceilidhs, open mics.
NOT_A_GIG_RE = re.compile(
    r"\b(xmas|christmas|hogmanay|nye|nyd|new year|ceilidh|battle of the bands|soir[ée]e|live lounge|open mic|"
    r"party|showcase|cabaret|bingo|brunch|lunch|raver|candlelight|boxing day|takeover|album turns|turns \d+)\b", re.I)
# Tribute acts that do not use the word. Checked against the act's name, not the title.
TRIBUTE_NAME_RE = re.compile(r"^(definitely|the complete|ultimate|absolute|totally|simply|the bootleg|abba )\b|\b(sessions|odyssey|experience)$", re.I)


def clean_title(title: str, town: str = "") -> str:
    """A promoter's listing title down to the billing: who is playing, and nothing else.
    'Room 2 Events Presents... Lussa' -> 'Lussa'; 'Sweet Unrest Glasgow Headline' -> 'Sweet Unrest';
    'Unholy Communion II: Uru Gana + Evil Home Stereo' -> 'Uru Gana + Evil Home Stereo'."""
    t = re.sub(r"\s+", " ", title).strip()
    t = re.sub(r"\s*[|@].*$", "", t)                                        # "| One Night Only in Glasgow", "@ Room 2, Glasgow"
    t = re.sub(r"^.{2,40}?\bpres(?:ents?|\.)[.:\s]+", "", t, flags=re.I)      # "NuMuze Presents: ", "Powerhouse Pres. "
    t = re.sub(r"^(?:music from|an evening with|a night with)\s+", "", t, flags=re.I)
    t = re.sub(r"\s+live\s+(?:at|from|in)\b.*$", "", t, flags=re.I)           # "Nxbodies Live at Voodoo"
    for sep in (":", " - ", " – "):                                          # "Night Name: Act + Act"
        head, found, tail = t.partition(sep)
        if found and re.search(r"[+,]", tail) and not re.search(r"[+,]", head):
            t = tail.strip()
    if town:
        t = re.sub(rf"\s*[-–:,]?\s*{re.escape(town)}(?:\s+headline(?:\s+show)?)?\s*$", "", t, flags=re.I)
    return t.strip(" -–:,") or title


class SkiddleUnavailable(RuntimeError):
    pass


def _price(text) -> str | None:
    """'£8.00' / '8' / '£10 adv, £12 door' -> a short display string, or None."""
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    if not t or t in ("0", "0.00"):
        return None
    if re.fullmatch(r"\d+(\.\d{1,2})?", t):
        t = "£" + t
    t = re.sub(r"(\d)\.00\b", r"\1", t)
    return t if len(t) <= 24 else None


def parse_events(payload: dict) -> list[dict]:
    """Skiddle API results -> the raw event shape scrape.py uses, tagged source='skiddle'."""
    out = []
    for r in payload.get("results") or []:
        if str(r.get("cancelled") or "0") not in ("0", "", "False", "false"):
            continue
        venue = r.get("venue") or {}
        title = (r.get("eventname") or "").strip()
        day = (r.get("date") or (r.get("startdate") or "")[:10] or "").strip()
        if not (title and day and venue.get("name")):
            continue
        # startdate is local time with an offset; fall back to the date plus door time.
        start = (r.get("startdate") or "").strip()
        if not start.startswith(day):
            doors = ((r.get("openingtimes") or {}).get("doorsopen") or "").strip()
            start = f"{day}T{doors}" if re.fullmatch(r"\d{2}:\d{2}", doors) else day
        tags = " ".join(str((g.get("name") if isinstance(g, dict) else g) or "") for g in (r.get("genres") or []))
        if TRIBUTE_TAG_RE.search(tags) or NOT_A_GIG_RE.search(title) or JUNK_RE.search(title):
            continue
        billing = clean_title(title, (venue.get("town") or "").strip())
        billed = [(a.get("name") or "").strip() for a in (r.get("artists") or []) if isinstance(a, dict)]
        billed = [n for n in billed if n]
        if billed:      # tagged by the promoter against Skiddle's artist list: trustworthy names
            performers = [{"name": n, "songkick_genres": []} for n in billed[:8]]
        else:           # free-text title: same heuristics as Do604, and a strict Spotify match
            performers = [{"name": n, "songkick_genres": [], "strict": True}
                          for n in extract_artists(billing) if not TRIBUTE_NAME_RE.search(n)]
            if not performers:
                continue
        try:
            lat, lng = float(venue.get("latitude")), float(venue.get("longitude"))
        except (TypeError, ValueError):
            lat = lng = None
        out.append({
            "source": "skiddle",
            "id": f"skiddle-{r.get('id')}",
            "name": title,
            "start": start,
            "status": "EventScheduled",
            "venue": venue["name"].strip(),
            "venue_url": None,
            "locality": (venue.get("town") or "").strip() or None,
            "lat": lat, "lng": lng,
            "url": (r.get("link") or "").split("?")[0],
            "price": _price(r.get("entryprice")),
            "performers": performers,
        })
    return out


def scrape_skiddle(city: dict, horizon_days: int, session: requests.Session | None = None) -> list[dict]:
    key = os.environ.get("SKIDDLE_API_KEY")
    if not key:
        raise SkiddleUnavailable("SKIDDLE_API_KEY is not set (add it as a GitHub Actions secret)")
    centre = city.get("centre") or {}
    if "lat" not in centre or "lng" not in centre or not city.get("radius_km"):
        raise SkiddleUnavailable(f"{city['slug']}: needs centre and radius_km in cities.json")
    session = session or requests.Session()
    today = date.today()
    params = {
        "api_key": key, "latitude": centre["lat"], "longitude": centre["lng"],
        "radius": round(city["radius_km"] / 1.609, 1),          # the API takes miles
        "eventcode": "LIVE", "order": "date", "description": 1, "limit": PAGE,   # description=1 adds the artists array
        "minDate": today.isoformat(), "maxDate": (today + timedelta(days=horizon_days)).isoformat(),
    }
    events, offset = [], 0
    for _ in range(MAX_PAGES):
        r = session.get(API, params={**params, "offset": offset}, timeout=30)
        if r.status_code in (401, 403):
            raise SkiddleUnavailable(f"HTTP {r.status_code}: the API key was refused")
        r.raise_for_status()
        payload = r.json()
        if str(payload.get("error") or "0") not in ("0", ""):
            raise SkiddleUnavailable(f"API error: {str(payload.get('errormessage') or payload.get('error'))[:200]}")
        events += parse_events(payload)
        offset += PAGE
        if offset >= int(payload.get("totalcount") or 0) or not payload.get("results"):
            break
        time.sleep(1.0)
    return events
