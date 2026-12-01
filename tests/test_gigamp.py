import json
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scraper"))

from scrape import classify, parse_page  # noqa: E402
from common import select_tracks  # noqa: E402


def test_classify_filters():
    assert classify("The Musical Box: A Genesis Tribute", ["The Musical Box"]) == "tribute"
    assert classify("Gimme Gimme Disco @ Rickshaw", ["Gimme Gimme Disco"]) == "club_night"
    assert classify("Comedy Night", ["Some Comedian"]) == "non_music"
    assert classify("Empty", []) == "no_performers"
    # Headline DJs / producers are ordinary billed acts and stay in.
    assert classify("BISCITS @ Commodore Ballroom", ["BISCITS", "Matroda"]) is None
    assert classify("Satin Jackets @ Village Studios", ["Satin Jackets"]) is None
    assert classify("Tame Impala @ Rogers Arena", ["Tame Impala", "Dominic Fike"]) is None


def test_parse_fixture():
    html = (ROOT / "tests" / "fixtures" / "songkick_page.html").read_text()
    events = parse_page(html)
    assert len(events) == 11
    e = events[0]
    assert e["venue"] == "Rogers Arena"
    assert [p["name"] for p in e["performers"]] == ["Tame Impala", "Dominic Fike"]
    assert "?" not in e["url"]
    assert e["status"] == "EventScheduled"


def _artist(name, genres, n):
    return {"name": name, "genres": genres, "songkick_genres": [],
            "tracks": [{"uri": f"spotify:track:{n}a", "name": "A"}, {"uri": f"spotify:track:{n}b", "name": "B"}]}


DATA = {"events": [
    {"date": "2026-09-10", "start": "2026-09-10T20:00", "venue": "Vogue Theatre",
     "artists": [_artist("Head", ["indie rock"], 1), _artist("Support", ["shoegaze"], 2)]},
    {"date": "2026-09-20", "start": "2026-09-20T20:00", "venue": "Rogers Arena",
     "artists": [_artist("Big", ["pop"], 3)]},
    {"date": "2026-11-01", "start": "2026-11-01T20:00", "venue": "Vogue Theatre",
     "artists": [_artist("Later", ["indie rock"], 4)]},
]}


def test_select_window_and_filters():
    today = date(2026, 9, 6)
    all_ = select_tracks(DATA, days=30, today=today)
    assert len(all_["uris"]) == 6 and len(all_["shows"]) == 2
    vogue = select_tracks(DATA, days=30, venues=["vogue theatre"], today=today)
    assert [s["venue"] for s in vogue["shows"]] == ["Vogue Theatre"]
    indie = select_tracks(DATA, days=30, genres=["indie"], today=today)
    assert indie["shows"][0]["artists"] == ["Head"]
    heads = select_tracks(DATA, days=30, headliners_only=True, today=today)
    assert len(heads["uris"]) == 4
    short = select_tracks(DATA, days=7, today=today)
    assert len(short["shows"]) == 1


def test_do604_source():
    from do604 import extract_artists, scrape_do604, JUNK_RE
    assert extract_artists("Tame Impala - The Deadbeat Tour") == ["Tame Impala"]
    assert extract_artists("Altın Gün America Tour 2026, Support Alex Maas") == ["Altın Gün", "Alex Maas"]
    assert extract_artists("Kamelot w/ Visions of Atlantis, Frozen Crown") == ["Kamelot", "Visions of Atlantis", "Frozen Crown"]
    assert extract_artists("Olive Klug with Special Guests") == ["Olive Klug"]
    assert extract_artists("Dirge 'Inherent Suffering' record release") == ["Dirge"]
    assert JUNK_RE.search("The Roxy presents Saturday at the Roxy")
    assert JUNK_RE.search("Vancouver Is Funny, MRG Live Andre Kim")
    html = (ROOT / "tests" / "fixtures" / "do604_page.html").read_text()
    city = json.loads((ROOT / "scraper" / "cities.json").read_text())["cities"][0]
    ev = scrape_do604(city, 35, fixture_html=html)
    assert [e["venue"] for e in ev] == ["Green Auto", "The Pearl"]   # arena not in curated list; weekly/junk dropped
    assert all(e["source"] == "do604" and e["performers"][0]["strict"] for e in ev)


def test_reach_tiers_and_filter():
    from lastfm import tier_for
    assert [tier_for(x) for x in (0, 1, 4999, 5000, 49999, 50000, 499999, 500000, 5_000_000)] == [0, 1, 1, 2, 2, 3, 3, 4, 4]
    data = {"events": [{"date": "2026-09-10", "start": "2026-09-10T20:00", "venue": "V", "artists": [
        {**_artist("Tiny", [], 1), "reach": {"tier": 1, "listeners": 900, "tags": ["noise rock"]}},
        {**_artist("Huge", [], 2), "reach": {"tier": 4, "listeners": 3_000_000, "tags": []}},
        {**_artist("Nobody", [], 3)}]}]}
    from common import artist_genres
    assert artist_genres(data["events"][0]["artists"][0]) == ["noise"]          # Last.fm tags as genre fallback, through the canonical vocabulary
    small = select_tracks(data, days=30, today=date(2026, 9, 6), reach=(0, 2))
    assert small["shows"][0]["artists"] == ["Tiny", "Nobody"]
    big = select_tracks(data, days=30, today=date(2026, 9, 6), reach=(4, 4))
    assert big["shows"][0]["artists"] == ["Huge"]


def test_do604_svelte_markup():
    """The markup Do604 has served since Oct 2026. The old parser read zero events from it
    for seven weeks and nothing noticed."""
    from datetime import date as _d
    from do604 import parse_page as do604_parse, scrape_do604, has_next, _start_from_text
    day = _d(2026, 12, 4)
    html = (ROOT / "tests" / "fixtures" / "do604_cards.html").read_text().replace("__DAY__", "Fri, Dec 4")
    items = do604_parse(html, day, "America/Vancouver")
    assert [i["venue"] for i in items] == ["Green Auto", "The Roxy", "The Pearl", "Rickshaw Theatre", "Rogers Arena"]
    assert items[0]["start"] == "" and items[0]["banner"] == "through"       # multi-day run
    assert items[1]["start"] == "" and items[1]["banner"] == "every"         # weekly
    assert items[2]["start"] == "2026-12-04T19:00-0700"                      # the city's offset (BC is on -07:00 all year now), not the runner's
    assert items[3]["start"] == "2026-12-04T18:30-0700"
    assert items[2]["url"] == "/events/2026/12/4/daniel-james-mcfadyen-tickets"
    assert items[3]["url"] == "/events/2026/12/4/guilt-trip-tickets"
    assert has_next(html, 1) and not has_next(html, 2)
    assert _start_from_text("Fri, Jul 3 | 8 pm", _d(2026, 7, 3), "Europe/London") == "2026-07-03T20:00+0100"
    assert _start_from_text("Sat, Dec 5 | 8 pm", day, "America/Vancouver") == ""  # another day's listing

    city = json.loads((ROOT / "scraper" / "cities.json").read_text())["cities"][0]
    today = _d.today()
    live = html.replace("Fri, Dec 4", today.strftime("%a, %b ") + str(today.day))
    ev = scrape_do604(city, 35, fixture_html=live)
    assert [e["venue"] for e in ev] == ["The Pearl", "Rickshaw Theatre"]     # run, weekly and arena dropped
    assert ev[0]["url"].startswith("https://do604.com/events/")
    assert [p["name"] for p in ev[0]["performers"]] == ["Daniel James Mcfadyen", "Kieran Campbell", "Dakota Cooney"]


def test_do604_markup_change_is_loud():
    import pytest
    from do604 import scrape_do604, Do604Broken
    city = json.loads((ROOT / "scraper" / "cities.json").read_text())["cities"][0]
    with pytest.raises(Do604Broken):
        scrape_do604(city, 35, fixture_html="<html><body><p>redesigned again</p></body></html>")


def test_healthcheck():
    from datetime import datetime, timezone, timedelta
    from healthcheck import problems
    now = datetime(2026, 12, 1, tzinfo=timezone.utc)
    cfg = {"max_stale_days": 3, "cities": [{"slug": "vancouver", "do604": {"enabled": True}}, {"slug": "belfast"}]}
    iso = lambda days: (now - timedelta(days=days)).isoformat()
    fresh = {"cities": {
        "vancouver": {"sources": {"songkick": {"ok": False, "error": "HTTP 403", "last_ok": iso(2), "events": 0},
                                  "do604": {"ok": True, "last_ok": iso(0), "events": 200}}},
        "belfast": {"sources": {"songkick": {"ok": True, "last_ok": iso(1), "events": 60}}}}}
    assert problems(fresh, cfg, now) == []                    # one bad day is not an alarm
    fresh["cities"]["vancouver"]["sources"]["songkick"]["last_ok"] = iso(4)
    assert len(problems(fresh, cfg, now)) == 1 and "HTTP 403" in problems(fresh, cfg, now)[0]
    del fresh["cities"]["vancouver"]["sources"]["do604"]
    assert any("do604: has never succeeded" in p for p in problems(fresh, cfg, now))
    assert len(problems({}, cfg, now)) == 3
