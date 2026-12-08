"""
GigAmp health check: the last step of the refresh workflow, and the only one allowed to
turn the run red.

scrape.py and enrich.py never fail on a bad day. A site that turns the runner away keeps
yesterday's listings, and that is the right call for one day. This script is what stops
it being the right call for three weeks: it fails the run when any source a city relies
on has not produced fresh listings for max_stale_days, so GitHub emails the repo owner.

Reads docs/data/health.json (written by scrape.py and enrich.py). No network, no secrets.

Usage:
  python scraper/healthcheck.py
"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = json.loads((ROOT / "scraper" / "cities.json").read_text())
HEALTH_FILE = ROOT / "docs" / "data" / "health.json"


def expected_sources(city: dict) -> list[str]:
    out = ["songkick"]
    for name in ("do604", "skiddle"):
        if (city.get(name) or {}).get("enabled"):
            out.append(name)
    return out


def problems(health: dict, config: dict, now: datetime) -> list[str]:
    limit = config.get("max_stale_days", 3)
    out = []
    for city in config["cities"]:
        sources = ((health.get("cities") or {}).get(city["slug"]) or {}).get("sources") or {}
        for name in expected_sources(city):
            rec = sources.get(name) or {}
            last_ok = rec.get("last_ok")
            if not last_ok:
                # A new city or source gets the same grace as a stale one before it is an alarm,
                # so adding Belfast does not turn the first run red.
                first = rec.get("first_seen")
                waited = (now - datetime.fromisoformat(first)).total_seconds() / 86400 if first else limit + 1
                if not rec or waited > limit:
                    out.append(f"{city['slug']}/{name}: has never succeeded. Last error: {rec.get('error') or 'none recorded'}")
                continue
            age = (now - datetime.fromisoformat(last_ok)).total_seconds() / 86400
            if age > limit:
                out.append(f"{city['slug']}/{name}: no fresh listings for {age:.1f} days (limit {limit}). "
                           f"Last error: {rec.get('error') or 'none recorded'}")
            elif rec.get("ok") and not rec.get("events"):
                out.append(f"{city['slug']}/{name}: fetched but returned zero events")
    lf = health.get("lastfm") or {}
    if lf and lf.get("enabled") and not lf.get("ok"):
        out.append(f"lastfm: {lf.get('failed')} lookups failed. {lf.get('error')}. Without Last.fm there is no audience "
                   f"size, songs are picked by search order, and small-room acts cannot be vetted. Check the LASTFM_API_KEY secret.")
    elif lf and not lf.get("enabled"):
        out.append("lastfm: LASTFM_API_KEY is not set")
    return out


def main():
    if not HEALTH_FILE.exists():
        sys.exit("::error::docs/data/health.json is missing: scrape.py did not run")
    health = json.loads(HEALTH_FILE.read_text())
    found = problems(health, CONFIG, datetime.now(timezone.utc))
    sp = health.get("spotify") or {}
    if sp:
        print(f"Spotify: {sp.get('calls')} calls this run, quota {'HIT' if sp.get('quota_hit') else 'not hit'}; "
              f"Last.fm: {sp.get('lastfm_calls')} calls")
    for line in found:
        print(f"::error::{line}")
    if found:
        sys.exit(1)
    print("All sources fresh.")


if __name__ == "__main__":
    main()
