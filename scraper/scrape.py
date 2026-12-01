"""
GigAmp scraper: pulls upcoming concerts for each configured city from Songkick's
metro-area listing pages (JSON-LD MusicEvent blocks), adds the city's second source
for small rooms (Do604 in Vancouver, Skiddle in Belfast and Glasgow), keeps only what
is inside the city's radius, and writes a raw events file.

Usage:
  python scraper/scrape.py                 # all cities in cities.json
  python scraper/scrape.py --city vancouver
  python scraper/scrape.py --fixture tests/fixtures/songkick_page.html --city vancouver

Output: docs/data/raw/<city>.json
"""
import argparse
import json
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

sys.path.insert(0, str(Path(__file__).resolve().parent))
import math

from do604 import scrape_do604  # noqa: E402
from skiddle import scrape_skiddle  # noqa: E402
from venues import canonicalize, dedupe_shows  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "scraper" / "cities.json").read_text())
RAW_DIR = ROOT / "docs" / "data" / "raw"
HEALTH_FILE = ROOT / "docs" / "data" / "health.json"

UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/128.0 Safari/537.36 GigAmp/0.1 (+https://github.com)")

# --- Filters -----------------------------------------------------------------
# Tribute / cover acts: excluded per Brian's spec.
TRIBUTE_RE = re.compile(
    r"\b(tribute|a tribute to|covers? band|cover show|the music of|plays the music of|"
    r"performs the (?:album|music|songs) of|celebrat(?:ing|ion of) the music of|"
    r"the .{2,40} experience|revisited|reimagined|symphonic .{2,40} concert|\w{3,}mania|"
    r"a celebration of|the songs of|an evening of .{2,30} music|played by|performed by candlelight|candlelight)\b",
    re.I,
)
# Club nights / themed party events: excluded, unless a real headline act is billed.
CLUB_NIGHT_RE = re.compile(
    r"\b(emo night|disco night|dance party|club night|silent disco|karaoke|"
    r"gimme gimme disco|frosh|throwback|theme(?:d)? party|rave|after ?party|"
    r"drag brunch|bingo|trivia|open mic|jam night|showcase night|dj night|"
    r"night out|singalong|sing-along)\b",
    re.I,
)
# Things that are not gigs at all.
NON_MUSIC_RE = re.compile(
    r"\b(comedy|comedian|stand[- ]?up|podcast|lecture|film|screening|orchestra|"
    r"symphony|ballet|opera|musical theatre|circus|magic show)\b",
    re.I,
)


def classify(event_name: str, performers: list[str]) -> str | None:
    """Return a skip reason, or None if the event should be kept."""
    text = " | ".join([event_name] + performers)
    if TRIBUTE_RE.search(text):
        return "tribute"
    if NON_MUSIC_RE.search(text):
        return "non_music"
    if CLUB_NIGHT_RE.search(text):
        return "club_night"
    if not performers:
        return "no_performers"
    return None


# --- Where ---------------------------------------------------------------------
def km_between(lat1, lng1, lat2, lng2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
    return 6371.0 * 2 * math.asin(math.sqrt(a))


def in_city(e: dict, city: dict) -> bool:
    """Inside the city's circle. Songkick's metro areas are much wider than the city
    (Glasgow's reaches Stirling and Oban), so a city with a centre and radius_km keeps
    only what falls inside it. A city without them keeps the whole metro area, as
    Vancouver always has. An event with no coordinates is kept if its locality names
    the city."""
    centre, radius = city.get("centre"), city.get("radius_km")
    if not centre or not radius:
        return True
    try:
        return km_between(float(e["lat"]), float(e["lng"]), centre["lat"], centre["lng"]) <= radius
    except (KeyError, TypeError, ValueError):
        return city["name"].split(",")[0].lower() in (e.get("locality") or "").lower()


def denied(e: dict, city: dict) -> bool:
    """venue_denylist: rooms that are never gigs for our purposes (comedy clubs and the like)."""
    v = re.sub(r"[^a-z0-9]+", " ", (e.get("venue") or "").lower()).strip()
    return any(re.sub(r"[^a-z0-9]+", " ", d.lower()).strip() == v for d in city.get("venue_denylist") or [])


# --- Parsing -----------------------------------------------------------------
def parse_page(html: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    events = []
    for tag in soup.select('script[type="application/ld+json"]'):
        try:
            data = json.loads(tag.string or "")
        except (json.JSONDecodeError, TypeError):
            continue
        for item in data if isinstance(data, list) else [data]:
            if item.get("@type") != "MusicEvent":
                continue
            loc = item.get("location") or {}
            addr = loc.get("address") or {}
            geo = loc.get("geo") or {}
            performers = []
            for p in item.get("performer") or []:
                name = (p.get("name") or "").strip()
                if name:
                    performers.append({
                        "name": name,
                        "songkick_genres": p.get("genre") or [],
                        "songkick_url": p.get("sameAs"),
                    })
            url = (item.get("url") or "").split("?")[0]
            events.append({
                "source": "songkick",
                "id": re.sub(r"\D", "", url.rsplit("/", 1)[-1])[:12] or None,
                "name": item.get("name"),
                "start": item.get("startDate"),
                "status": (item.get("eventStatus") or "").rsplit("/", 1)[-1],
                "venue": loc.get("name"),
                "venue_url": loc.get("sameAs"),
                "locality": addr.get("addressLocality"),
                "lat": geo.get("latitude"),
                "lng": geo.get("longitude"),
                "url": url,
                "performers": performers,
            })
    return events


def next_page_exists(html: str, page: int) -> bool:
    return f"page={page + 1}" in html


# --- Fetching ----------------------------------------------------------------
def fetch(url: str, session: requests.Session, retries: int = 4) -> str:
    for attempt in range(retries):
        r = session.get(url, headers={"User-Agent": UA}, timeout=30)
        if r.status_code == 200:
            return r.text
        if r.status_code in (403, 429, 502, 503):   # Songkick turns away GitHub's runners about every other day
            if attempt < retries - 1:
                time.sleep(min(int(r.headers.get("Retry-After", 0) or 20 * (attempt + 1)), 90))
            continue
        r.raise_for_status()
    raise RuntimeError(f"HTTP {r.status_code} from {url} after {retries} tries")


def scrape_city(city: dict, horizon_days: int, max_pages: int, fixture: Path | None = None,
                prev: dict | None = None) -> dict:
    now = datetime.now(timezone.utc)
    horizon = now + timedelta(days=horizon_days)
    base = f"https://www.songkick.com/metro-areas/{city['songkick_metro_id']}"
    session = requests.Session()
    all_events, page = [], 1
    while page <= max_pages:
        if fixture:
            html = fixture.read_text()
        else:
            url = base if page == 1 else f"{base}?page={page}"
            html = fetch(url, session)
            time.sleep(1.5)  # be polite
        events = parse_page(html)
        all_events.extend(events)
        past_horizon = [e for e in events if e["start"] and e["start"][:10] > horizon.strftime("%Y-%m-%d")]
        if fixture or not events or past_horizon or not next_page_exists(html, page):
            break
        page += 1

    # Second source: Do604 for the small rooms Songkick misses. Songkick wins on overlap
    # (same date + venue) because its artist data is structured.
    sources = {"songkick": {"ok": True, "events": len(all_events), "error": None}}
    # Second sources for the small rooms Songkick misses. Songkick wins on overlap (same
    # date and venue) because its artist data is structured.
    second = []
    if (city.get("do604") or {}).get("enabled"):
        second.append(("do604", lambda: scrape_do604(city, horizon_days)))
    if (city.get("skiddle") or {}).get("enabled"):
        second.append(("skiddle", lambda: scrape_skiddle(city, horizon_days)))
    added = {}
    for name, fetch_source in ([] if fixture else second):
        try:
            got = fetch_source()
            all_events.extend(got)
            added[name] = len(got)
            sources[name] = {"ok": True, "events": len(got), "error": None}
        except Exception as ex:
            # An outage here must not sink the Songkick data, and must not quietly empty
            # the small rooms either: keep the shows this source gave us last time, and
            # record the failure so healthcheck.py can fail the run if it goes on.
            kept_prev = [e for e in (prev or {}).get("events", []) if e.get("source") == name]
            all_events.extend(kept_prev)
            added[name] = len(kept_prev)
            sources[name] = {"ok": False, "events": len(kept_prev), "error": f"{type(ex).__name__}: {ex}"[:300]}
            print(f"::warning::{name}: failed, keeping {len(kept_prev)} earlier shows ({ex})", file=sys.stderr)
    do604_added = added.get("do604", 0)
    outside = [e for e in all_events if not in_city(e, city)]
    all_events = [e for e in all_events if in_city(e, city) and not denied(e, city)]

    # One venue id per room regardless of spelling/source, then one record per show.
    venues = canonicalize(all_events, city.get("venue_aliases"))
    all_events, merged = dedupe_shows(all_events)

    kept, skipped, seen = [], [], set()
    for e in all_events:
        if not e["start"] or e["start"][:10] > horizon.strftime("%Y-%m-%d"):
            continue
        if e["start"][:10] < now.strftime("%Y-%m-%d"):
            continue
        if e["status"] in ("EventCancelled", "EventPostponed"):
            continue
        key = (e["start"][:10], e.get("venue_id") or (e["venue"] or "").lower(), tuple(p["name"].lower() for p in e["performers"]))
        if key in seen:
            continue
        seen.add(key)
        reason = classify(e["name"] or "", [p["name"] for p in e["performers"]])
        sk_genres = [g for p in e["performers"] for g in (p.get("songkick_genres") or [])]
        if not reason and sk_genres and all(g == "comedy" for g in sk_genres):
            reason = "non_music"                   # Songkick lists stand-up under a 'comedy' genre tag
        if reason:
            e["skip_reason"] = reason
            skipped.append(e)
        else:
            kept.append(e)

    return {
        "city": city["slug"],
        "city_name": city["name"],
        "source": base,
        "scraped_at": now.isoformat(timespec="seconds"),
        "horizon_days": horizon_days,
        "pages_fetched": page,
        "do604_events": do604_added,
        "second_source_events": added,
        "outside_radius": len(outside),
        "sources": sources,
        "merged_duplicates": merged,
        "venues": venues,
        "events": kept,
        "skipped": skipped,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--city")
    ap.add_argument("--fixture", type=Path)
    args = ap.parse_args()

    RAW_DIR.mkdir(parents=True, exist_ok=True)
    cities = [c for c in CONFIG["cities"] if not args.city or c["slug"] == args.city]
    if not cities:
        sys.exit(f"No city matching {args.city!r} in cities.json")
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    health = json.loads(HEALTH_FILE.read_text()) if HEALTH_FILE.exists() else {}
    health.setdefault("cities", {})
    failures = 0
    for city in cities:
        out = RAW_DIR / f"{city['slug']}.json"
        prev = json.loads(out.read_text()) if out.exists() else None
        rec = health["cities"].setdefault(city["slug"], {}).setdefault("sources", {})
        try:
            result = scrape_city(city, CONFIG["horizon_days"], CONFIG["max_pages"], args.fixture, prev)
        except Exception as ex:
            # Keep the previous listings rather than emptying the site, but write the failure
            # down. Before Dec 2026 this path left no trace and the run still went green.
            failures += 1
            sk = rec.setdefault("songkick", {})
            sk.setdefault("first_seen", now)
            sk.update({"ok": False, "error": f"{type(ex).__name__}: {ex}"[:300], "checked_at": now})
            if prev and not sk.get("last_ok"):
                sk["last_ok"] = prev["scraped_at"]
            level = "warning" if prev else "error"
            print(f"::{level}::{city['slug']}: Songkick scrape failed ({ex}); "
                  f"{'keeping listings from ' + prev['scraped_at'][:10] if prev else 'no previous data'}", file=sys.stderr)
            continue
        for name, src in result["sources"].items():
            r = rec.setdefault(name, {})
            r.setdefault("first_seen", now)
            r.update({"ok": src["ok"], "events": src["events"], "error": src["error"], "checked_at": now})
            if src["ok"]:
                r["last_ok"] = now
        out.write_text(json.dumps(result, indent=1, ensure_ascii=False))
        print(f"{city['slug']}: {len(result['events'])} events kept "
              f"({', '.join(f'{n} from {k}' for k, n in result['second_source_events'].items()) or 'Songkick only'}, "
              f"{result['outside_radius']} outside the radius, {result['merged_duplicates']} duplicates merged, "
              f"{len(result['venues'])} venues), {len(result['skipped'])} skipped, "
              f"{result['pages_fetched']} Songkick page(s) -> {out.relative_to(ROOT)}")
    if not args.fixture:
        health["checked_at"] = now
        HEALTH_FILE.write_text(json.dumps(health, indent=1))
    if failures and not any((RAW_DIR / f"{c['slug']}.json").exists() for c in cities):
        sys.exit(1)


if __name__ == "__main__":
    main()
