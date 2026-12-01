"""
Do604 source: locally curated Vancouver listings, strong on small and DIY rooms that
Songkick misses (Green Auto, Red Gate, Lana Lou's...). Pages are per day:
https://do604.com/events/music/YYYY/MM/DD[?page=N], each listing carrying schema.org
microdata (name, location, startDate). Titles are free text, so artist names are
extracted heuristically and later validated against Spotify (strict name match).

Configure per city in cities.json:
  "do604": {"enabled": true, "venues": ["Green Auto", "Red Gate", ...]}
An empty venues list means "all venues" (noisy: Do604's music category includes
pub nights, comedy and festivals). The curated list is the recommended mode.
"""
import re
import time
from datetime import date, datetime, timedelta

import requests
from bs4 import BeautifulSoup

BASE = "https://do604.com/events/music/{d:%Y/%m/%d}"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/128.0 Safari/537.36 GigAmp/0.2")

# Whole-listing rejects (Do604's "music" category is loose).
JUNK_RE = re.compile(
    r"\b(karaoke|trivia|bingo|comedy|comedian|improv|open mic|jam night|jam session|"
    r"happy hour|brunch|wings?|ribs|tacos?|burger|pint|(?:daily|drink|food|lunch|dinner) specials?|drag|burlesque|is funny|"
    r"festival|fest\b|fair\b|fringe|market|closed|patio|workshop|class|lesson|"
    r"screening|film|theatre|theater|musical|ballet|opera|symphony|orchestra|choir|"
    r"dance party|disco|night out|singalong|sing-along|tribute|the music of|"
    r"vinyl night|dj night|industry night|showcase night|every (mon|tue|wed|thu|fri|sat|sun)|"
    r"(?:mon|tues|wednes|thurs|fri|satur|sun)days?\s+(?:at|night|live)\b|"
    r"(?:mon|tues|wednes|thurs|fri|satur|sun)days\b|long weekend|"
    r"(?:[6-9]0|2000|2010)'?s\b|decades?|strip night|cinema|movie|\bvol\.?\s*\d+|"
    r"centennial|celebration of|@ ?\d{2,3}\b|year anniversary|year end|"
    r"open stage|jam\b|jazz room|radio hour|"
    r"\$\d)\b",
    re.I,
)
# Prefix noise: "Early Show:", "MODO-LIVE presents", "MRG Live x Timbre present" ...
PREFIX_RE = re.compile(
    r"^(?:(?:early|late|matinee|second|2nd|first|1st)\s+show\s*[:\-]\s*|"
    r"(?:[\w'&.\- ]{2,40}\s+(?:presents?|present:|pres\.|x)\s+)+|"
    r"(?:best in vancouver|from [a-z ]{2,20}|viff live|hot jazz wednesdays|live at [a-z' ]+|"
    r"an evening with|a night with|early|late|matinee)\s*:\s*|"
    r"do604\s+presents?\s+|sold out[:\- ]+)",
    re.I,
)
# Suffix noise: " - The Deadbeat Tour", " Tour 2026", " (Album Release)", " | 19+", " Tickets"
SUFFIX_RE = re.compile(
    r"(\s*[\-–—|:]\s*(?:the\s+)?[\w' .&!:]*(?:tour|release|anniversary|years? of|live in|"
    r"in concert|residency|edition|night|party|show|celebration|farewell|reunion)\b.*$)|"
    r"(\s*\((?:[^)]*(?:tour|release|guests?|19\+|all ages|matinee|sold out)[^)]*)\)\s*$)|"
    r"(\s+(?:(?:north|south|american?|america|world|european?|europe|canadian|canada|uk|west coast|east coast|"
    r"pacific|fall|spring|summer|winter|autumn|farewell|anniversary|reunion|the|debut|headline|20\d\d)\s+)*tour(?:\s+20\d\d)?\b.*$)|"
    r"(\s+\w+\s+tour\s*$)|(\s*\([^)]*\)\s*$)|"
    r"(\s+tickets?\s*$)|(\s+live\s*$)",
    re.I,
)
SUPPORT_SPLIT_RE = re.compile(
    r"\s*(?:,|\s/{1,2}\s|\bwith\b|\bw/\s*|\bplus\b|\+|\bfe?a?t(?:\.|uring)?(?=\s)|\bsupport(?:ed by)?:?\b|\bopeners?\b)\s*", re.I)
AMP_SPLIT_RE = re.compile(r"\s+(?:&|and)\s+(?!the\s)", re.I)   # "X & the Y" is one band
JUNK2_RE = re.compile(r"@\s?\d{2,3}\b|\bwine\b|/\s*wednesday|karaoke", re.I)
RELEASE_RE = re.compile(r"\s*(?:['\u2018\u2019\"\u201c\u201d][^'\u2018\u2019\"\u201c\u201d]{1,60}['\u2018\u2019\"\u201c\u201d]\s*)?(?:record|album|ep|single|vinyl|cassette)\s+release(?:\s+(?:show|party|concert))?", re.I)
DROP_TOKEN_RE = re.compile(
    r"^(?:special guests?|guests?(?:\s+tba|\s+tbd)?|friends|tba|tbd|more|and more|others|dj set|dj|live|"
    r"support|opening act|album release|record release|band|the band|full band|quintet|trio|duo|"
    r"\d+(?:pm|am)?.*|.*\bsold out\b.*)$",
    re.I,
)


def extract_artists(title: str) -> list[str]:
    """Best-effort artist names from a Do604 listing title. Empty list = give up."""
    t = title.strip()
    t = PREFIX_RE.sub("", t)
    t = RELEASE_RE.sub("", t)
    t = re.sub(r"\s+", " ", t).strip(" -–—|:,")
    if not t or len(t) < 2:
        return []
    parts = [SUFFIX_RE.sub("", p).strip(" -–—|:,'\"") for p in SUPPORT_SPLIT_RE.split(t)]
    parts = [p for p in parts if p]
    if len(parts) >= 2:
        # A bill with several acts: "Kruelty w/ Dead Heat, Dying Remains & Kill Chain" -> split the & too.
        # (A lone "Dave Hause & The Mermaid" stays whole: & inside a single-act title is usually the band name.)
        parts = [q.strip() for p in parts for q in AMP_SPLIT_RE.split(p)]
    out = []
    for p in parts:
        # "Cody Johnson & Friends" -> keep whole; only split on & / and when it's a list.
        if not p or DROP_TOKEN_RE.match(p) or len(p) > 60:
            continue
        p = re.sub(r"\s+&\s+friends$", "", p, flags=re.I)
        if p.lower() not in {x.lower() for x in out}:
            out.append(p)
    return out[:6]


def norm_venue(v: str) -> str:
    v = re.sub(r"\(.*?\)", "", v or "").lower()
    v = re.sub(r"\b(the|at|vancouver|bc)\b", " ", v)
    return re.sub(r"[^a-z0-9]+", " ", v).strip()


class Do604Broken(RuntimeError):
    """Pages came back but nothing on them parsed: the markup has changed again."""


MONTHS = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}
DAY_RE = re.compile(r"^[A-Za-z]{3},\s+([A-Za-z]{3})[a-z]*\s+(\d{1,2})\b")
TIME_RE = re.compile(r"\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b", re.I)


def _utc_offset(day: date, tz: str | None) -> str:
    """'-0800' for the city's own zone on that day, so times never depend on the runner's clock."""
    if not tz:
        return ""
    try:
        from zoneinfo import ZoneInfo
        return datetime(day.year, day.month, day.day, 12, tzinfo=ZoneInfo(tz)).strftime("%z")
    except Exception:
        return ""


def _start_from_text(text: str, day: date, tz: str | None) -> str:
    """'Fri, Dec 4 | 7 pm' -> '2026-12-04T19:00-0800'. Date ranges and weeklies return ''."""
    m = DAY_RE.match(text.strip())
    if not m or MONTHS.get(m.group(1).lower()) != day.month or int(m.group(2)) != day.day:
        return ""
    t = TIME_RE.search(text.split("|", 1)[1] if "|" in text else "")
    if not t:
        return day.isoformat()
    hour = int(t.group(1)) % 12 + (12 if t.group(3).lower() == "pm" else 0)
    return f"{day.isoformat()}T{hour:02d}:{t.group(2) or '00'}{_utc_offset(day, tz)}"


def parse_page(html: str, day: date | None = None, tz: str | None = None) -> list[dict]:
    """Listings on one day page. Do604 moved to a SvelteKit front end in Oct 2026: each
    listing is now a [data-card-kind="event"] card (h3 title, p.date, then the venue in a
    class-less p). The pre-October .ds-listing microdata is still parsed as a fallback."""
    soup = BeautifulSoup(html, "html.parser")
    day = day or date.today()
    out = []
    for card in soup.select('[data-card-kind="event"]'):
        title_el = card.select_one("h3")
        date_el = card.select_one("p.date")
        if not (title_el and date_el):
            continue
        when = date_el.get_text(" ", strip=True)
        venue = ""
        for sib in date_el.find_next_siblings("p"):
            if not ({"eyebrow", "enrichment", "date"} & set(sib.get("class") or [])):
                venue = sib.get_text(" ", strip=True)
                break
        if not venue:
            continue
        link = card.select_one('a[href*="/events/"]')
        href = (link.get("href") if link else "") or ""
        href = "/" + href.split("#")[0].split("?")[0].lstrip("./")
        start = _start_from_text(when, day, tz)
        out.append({
            "title": title_el.get_text(" ", strip=True),
            "venue": venue,
            "start": start,
            # no single-day start = a weekly ("Every Friday") or a multi-day run
            "banner": "" if start else ("every" if re.match(r"every\b", when, re.I) else "through"),
            "url": href if href != "/" else "",
        })
    if out:
        return out
    for li in soup.select(".ds-listing"):
        name_el = li.select_one(".ds-listing-event-title-text") or li.select_one('[itemprop="name"]')
        venue_el = li.select_one(".ds-venue-name")
        start_el = li.select_one('[itemprop="startDate"]')
        banner = (li.select_one(".ds-listing-banners") or li.select_one(".ds-listing-series"))
        banner_txt = banner.get_text(" ", strip=True) if banner else ""
        url_el = li.select_one('a[href*="/events/"]')
        if not (name_el and venue_el and start_el):
            continue
        out.append({
            "title": name_el.get_text(" ", strip=True),
            "venue": venue_el.get_text(" ", strip=True),
            "start": start_el.get("content") or start_el.get("datetime") or "",
            "banner": banner_txt,
            "url": (li.get("data-permalink") or (url_el.get("href") if url_el else "") or "").split("?")[0],
        })
    return out


def has_next(html: str, page: int = 1) -> bool:
    return f"page={page + 1}" in html or "Next Page" in html or 'rel="next"' in html


def fetch_day(d: date, session: requests.Session, tz: str | None = None) -> list[dict]:
    items, page = [], 1
    while page <= 6:
        url = BASE.format(d=d) + (f"?page={page}" if page > 1 else "")
        r = session.get(url, headers={"User-Agent": UA}, timeout=30)
        if r.status_code == 404:
            break
        r.raise_for_status()
        found = parse_page(r.text, d, tz)
        items += found
        if not found or not has_next(r.text, page):
            break
        page += 1
        time.sleep(1.0)
    return items


def scrape_do604(city: dict, horizon_days: int, fixture_html: str | None = None) -> list[dict]:
    """Return events in the same raw shape scrape.py uses, tagged source='do604'."""
    cfg = city.get("do604") or {}
    wanted = {norm_venue(v) for v in cfg.get("venues", [])}
    today = date.today()
    session = requests.Session()
    tz = city.get("timezone")
    events, seen, listings_seen = [], set(), 0
    days = [today + timedelta(days=i) for i in range(horizon_days + 1)]
    for d in days:
        items = parse_page(fixture_html, today, tz) if fixture_html else fetch_day(d, session, tz)
        listings_seen += len(items)
        if not fixture_html:
            time.sleep(1.2)
        for it in items:
            if not it["start"].startswith(d.isoformat()) and not fixture_html:
                continue                                  # multi-day runs repeat on every page
            if wanted and norm_venue(it["venue"]) not in wanted:
                continue
            if re.match(r"^(every|through)\b", it["banner"], re.I):
                continue                                  # weeklies and multi-day runs
            if JUNK_RE.search(it["title"]) or JUNK2_RE.search(it["title"]):
                continue
            artists = extract_artists(it["title"])
            if not artists:
                continue
            key = (it["start"][:10], norm_venue(it["venue"]), tuple(a.lower() for a in artists))
            if key in seen:
                continue
            seen.add(key)
            slug = it["url"].rstrip("/").rsplit("/", 1)[-1]
            events.append({
                "id": f"do604-{it['start'][:10]}-{slug[:40]}" if slug else None,
                "name": it["title"],
                "start": it["start"],
                "status": "EventScheduled",
                "venue": it["venue"],
                "venue_url": None,
                "locality": "Vancouver",
                "url": ("https://do604.com" + it["url"]) if it["url"].startswith("/") else it["url"],
                "performers": [{"name": a, "songkick_genres": [], "strict": True} for a in artists],
                "source": "do604",
            })
        if fixture_html:
            break
    if not listings_seen:
        # Five weeks of a city's music listings is never empty. Zero parsed cards means the
        # markup changed, which is how this source silently died from Oct to Nov 2026.
        raise Do604Broken("no listings parsed on any day page: Do604 markup has probably changed")
    return events
