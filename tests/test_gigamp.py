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
    # A source added today is not an alarm until it has had max_stale_days to succeed.
    fresh["cities"]["belfast"]["sources"]["skiddle"] = {"ok": False, "error": "SKIDDLE_API_KEY is not set", "first_seen": iso(1)}
    cfg["cities"][1]["skiddle"] = {"enabled": True}
    assert not any("skiddle" in p for p in problems(fresh, cfg, now))
    fresh["cities"]["belfast"]["sources"]["skiddle"]["first_seen"] = iso(4)
    assert any("belfast/skiddle: has never succeeded" in p and "SKIDDLE_API_KEY" in p for p in problems(fresh, cfg, now))


def _city(slug):
    return next(c for c in json.loads((ROOT / "scraper" / "cities.json").read_text())["cities"] if c["slug"] == slug)


def test_three_cities_configured():
    cfg = json.loads((ROOT / "scraper" / "cities.json").read_text())
    assert [c["slug"] for c in cfg["cities"]] == ["vancouver", "belfast", "glasgow"]
    for slug in ("belfast", "glasgow"):
        c = _city(slug)
        assert c["timezone"] == "Europe/London" and c["market"] == "GB"
        assert c["centre"]["lat"] and c["centre"]["lng"] and 5 <= c["radius_km"] <= 20
        assert c["skiddle"]["enabled"] and c["venue_aliases"] and c["venue_denylist"] and c["big_venues"]
        assert c["songkick_metro_id"].endswith("uk-" + slug)


def test_skiddle_source():
    """Fixture: real titles from the live API on 1 Dec 2026 (which returns no artist names),
    plus two made-up entries for the documented artists and genres arrays."""
    from skiddle import parse_events, clean_title, _price
    ev = {e["name"]: e for e in parse_events(json.loads((ROOT / "tests" / "fixtures" / "skiddle_events.json").read_text()))}
    acts = lambda title: [p["name"] for p in ev[title]["performers"]]
    assert acts("Nxbodies Live at Voodoo") == ["Nxbodies"]
    assert acts("KEG Belfast") == ["KEG"]
    assert acts("NuMuze Presents: Disorder + XL Poncho & Penny's Band") == ["Disorder", "XL Poncho", "Penny's Band"]
    assert acts("Sweet Unrest Glasgow Headline") == ["Sweet Unrest"]
    assert acts("Room 2 Events Presents... Lussa") == ["Lussa"]
    assert acts("Unholy Communion II: Uru Gana + Evil Home Stereo + Eat The Friek") == ["Uru Gana", "Evil Home Stereo", "Eat The Friek"]
    assert acts("Deltamanic @ Room 2, Glasgow") == ["Deltamanic"]
    assert all(p["strict"] for e in ev.values() if e["name"] != "Problem Patterns + Mucker" for p in e["performers"])  # guessed names must match exactly
    assert acts("Problem Patterns + Mucker") == ["Problem Patterns", "Mucker"] and not any(p.get("strict") for p in ev["Problem Patterns + Mucker"]["performers"])
    # Not gigs, tributes by tag, tributes by name, cancelled.
    for gone in ("Christmas with The Motown Sensations", "5th Element Battle of the Bands", "Definitely Oasis & The Complete Stone Roses", "Cancelled Band", "The Smyths"):
        assert gone not in ev
    a = ev["KEG Belfast"]
    assert a["source"] == "skiddle" and a["id"] == "skiddle-42577386" and "?" not in a["url"] and a["locality"] == "Belfast"
    assert a["start"] == "2026-12-10T20:00:00+00:00" and a["price"] == "£11"
    b = ev["NuMuze Presents: Disorder + XL Poncho & Penny's Band"]
    assert b["start"] == "2026-12-12T19:30" and b["price"] == "£8"          # no startdate: date plus doors
    assert ev["Nxbodies Live at Voodoo"]["price"] is None and ev["Ryan McMullan"]["price"] is None
    assert clean_title("Zaimie live") == "Zaimie live" and _price("£10 adv") == "£10 adv" and _price("") is None


def test_radius_and_denylist():
    from scrape import in_city, denied, km_between
    from skiddle import parse_events
    belfast, glasgow, vancouver = _city("belfast"), _city("glasgow"), _city("vancouver")
    ev = {e["name"]: e for e in parse_events(json.loads((ROOT / "tests" / "fixtures" / "skiddle_events.json").read_text()))}
    assert in_city(ev["KEG Belfast"], belfast) and not in_city(ev["Ryan McMullan"], belfast)   # Lisburn is outside the 10 km circle
    assert 5 < km_between(55.8642, -4.2518, 55.8456, -4.4239) < 12           # Glasgow to Paisley
    assert in_city({"lat": 55.8553, "lng": -4.2368}, glasgow)               # Barrowland
    assert not in_city({"lat": 55.8456, "lng": -4.4239}, glasgow)           # Paisley Town Hall
    assert not in_city({"lat": 56.1165, "lng": -3.9369}, glasgow)           # Stirling
    assert in_city({"lat": None, "lng": None, "locality": "Glasgow, UK"}, glasgow)
    assert not in_city({"locality": "Oban, UK"}, glasgow)
    assert in_city({"lat": 49.05, "lng": -122.3}, vancouver)                # no radius set: whole metro area, as before
    assert denied({"venue": "The Glee Club Glasgow"}, glasgow) and denied({"venue": "Bluedog"}, glasgow) and not denied({"venue": "Stereo"}, glasgow)


def test_unlooked_up_acts_keep_their_show():
    """With a per-run Spotify cap, a new city's acts arrive over several days. A show whose
    acts have not been looked up yet is still listed, without tracks."""
    from enrich import build_city, norm
    raw = {"scraped_at": "2026-12-01T00:00:00+00:00", "horizon_days": 35, "source": "x", "events": [
        {"id": "1", "name": "A", "start": "2026-12-05T19:30:00+00:00", "venue": "Voodoo", "venue_id": "voodoo", "locality": "Belfast",
         "url": "u", "source": "skiddle", "price": "£8", "performers": [{"name": "Not Yet Seen"}, {"name": "Known Act"}]},
        {"id": "2", "name": "B", "start": "2026-12-06T19:30:00+00:00", "venue": "Voodoo", "venue_id": "voodoo", "locality": "Belfast",
         "url": "u", "performers": [{"name": "Looked Up No Match"}]}]}
    cache = {norm("Known Act"): {"spotify_id": "k1", "spotify_name": "Known Act", "url": "u", "genres": ["punk"],
                                 "tracks": [{"id": "t", "uri": "spotify:track:t", "name": "T"}], "reach": {"listeners": 10, "tier": 1, "tags": []}},
             norm("Looked Up No Match"): {"spotify_id": None, "fetched_at": "2026-12-01T00:00:00+00:00"}}
    out = build_city(_city("belfast"), raw, cache, ["Not Yet Seen"], "cap")
    assert len(out["events"]) == 1 and out["events"][0]["price"] == "£8"
    arts = out["events"][0]["artists"]
    assert [a["name"] for a in arts] == ["Not Yet Seen", "Known Act"]
    assert arts[0]["pending"] and arts[0]["tracks"] == [] and not arts[1].get("pending")
    assert out["unmatched"][0]["artist"] == "Looked Up No Match"           # looked up and unmatched is still left out
    assert out["sources"] == ["skiddle"] and "SSE Arena" in out["big_venues"] and out["timezone"] == "Europe/London"


def test_supabase_schema_and_keepalive():
    from keepalive import read_config
    assert read_config('supabaseUrl: "https://abc.supabase.co/",\n  supabaseKey: "pk_123",') == ("https://abc.supabase.co", "pk_123")
    assert read_config((ROOT / "docs" / "config.js").read_text()) == ("", "")      # shipped blank: sign-in is off until set up
    sql = (ROOT / "supabase" / "schema.sql").read_text().lower()
    for table in ("profiles", "saved_shows", "saved_artists", "events"):
        assert f"create table if not exists public.{table}" in sql
        assert f"alter table public.{table}" in sql and "enable row level security" in sql
        assert f"on public.{table} for all to authenticated" in sql                # owner-only policy on every table
    assert sql.count("on delete cascade") >= 4 and "delete_my_account" in sql
    assert "to anon" not in sql.replace("select to anon, authenticated using (true)", "").replace("grant select on public.keepalive to anon", "").replace("grant usage on schema public to anon", "")


class _Resp:
    def __init__(self, payload, status=200):
        self._p, self.status_code = payload, status

    def json(self):
        return self._p


class _Session:
    def __init__(self, answers):
        self.answers, self.n = answers, 0

    def get(self, url, params=None, **kw):
        self.n += 1
        a = self.answers(params)
        return a if isinstance(a, _Resp) else _Resp(a)


def test_lastfm_error_is_not_unknown(monkeypatch):
    """6 Dec 2026: a failing key made every act read as 'not on Last.fm'."""
    import pytest
    import lastfm
    monkeypatch.setattr(lastfm.time, "sleep", lambda s: None)
    ok = {"artist": {"name": "Culture Club", "url": "u", "mbid": "m", "stats": {"listeners": "1500000", "playcount": "9"}, "tags": {"tag": [{"name": "Pop"}]}}}
    lf = lastfm.LastFM("k"); lf.s = _Session(lambda p: ok)
    assert lf.artist_info("Culture Club")["listeners"] == 1500000
    lf.s = _Session(lambda p: {"error": 6, "message": "The artist you supplied could not be found"})
    assert lf.artist_info("Zzzz Nobody") is None and lf.errors == 0           # a real answer, not a failure

    bad = lastfm.LastFM("k"); bad.s = _Session(lambda p: _Resp({"error": 10, "message": "Invalid API key"}, 403))
    with pytest.raises(lastfm.LastFMError, match="error 10"):
        bad.artist_info("Culture Club")
    with pytest.raises(lastfm.LastFMError):
        bad.artist_info("Anyone")
    assert bad.s.n == 1 and bad.errors == 1 and "Invalid API key" in bad.dead   # a refused key is asked once per run, not per act
    assert bad.top_tracks("Culture Club") == []

    flaky = lastfm.LastFM("k"); seq = iter([{"error": 29, "message": "Rate Limit Exceeded"}, ok])
    flaky.s = _Session(lambda p: next(seq))
    assert flaky.artist_info("Culture Club")["listeners"] == 1500000 and flaky.errors == 0   # a rate limit is retried
    down = lastfm.LastFM("k"); down.s = _Session(lambda p: _Resp({}, 503))
    with pytest.raises(lastfm.LastFMError, match="HTTP 503"):
        down.artist_info("Culture Club")
    assert down.dead is None                                                   # an outage may pass: keep asking


def test_lookups_survive_lastfm_being_down_and_repair_after(monkeypatch):
    import enrich
    from lastfm import LastFMError

    class SP:
        calls = 0
        top_tracks_available = False
        def get(self, path, **params):
            self.calls += 1
            return {"artists": {"items": [{"id": "sp1", "name": "Culture Club", "genres": ["pop"], "external_urls": {"spotify": "u"}, "images": []}]},
                    "tracks": {"items": [{"id": f"t{i}", "uri": f"spotify:track:t{i}", "name": n, "artists": [{"id": "sp1", "name": "Culture Club"}],
                                          "album": {"name": "A", "album_type": "album", "release_date": "1983"}, "duration_ms": 1, "explicit": False}
                                         for i, n in enumerate(["Karma Chameleon", "Do You Really Want to Hurt Me", "Time"])]}}

    class LF:
        enabled = True
        def __init__(self, up): self.up = up
        def artist_info(self, name):
            if not self.up: raise LastFMError("Last.fm error 10: Invalid API key")
            return {"name": name, "listeners": 1500000, "playcount": 9, "tags": ["pop"], "url": "u", "mbid": "m"} if "Culture" in name else None
        def top_tracks(self, name, mbid=None, limit=10):
            return [{"name": "Time", "listeners": 9, "playcount": 9}, {"name": "Karma Chameleon", "listeners": 8, "playcount": 8}] if self.up else []

    cache, sp = {}, SP()
    # Last.fm down: a billed act is still matched, flagged as unasked; a guessed name is not cached at all.
    e = enrich.lookup_artist(sp, "Culture Club", "GB", cache, False, LF(False))
    assert e["spotify_id"] == "sp1" and e["reach"] is None and e["lfm_checked"] is False and e["rank_source"] == "search"
    g = enrich.lookup_artist(sp, "Some Guessed Name", "GB", cache, True, LF(False))
    assert g.get("unvetted") and enrich.norm("Some Guessed Name") not in cache
    city = {"slug": "x", "name": "X, Y", "market": "GB", "timezone": "Europe/London"}
    raw = {"scraped_at": "2026-12-07T00:00:00+00:00", "horizon_days": 35, "source": "s", "events": [
        {"id": "1", "name": "n", "start": "2026-12-20T19:30", "venue": "V", "venue_id": "v", "locality": "X", "url": "u",
         "performers": [{"name": "Culture Club"}, {"name": "Some Guessed Name", "strict": True}]}]}
    out = enrich.build_city(city, raw, cache, [], None)
    arts = out["events"][0]["artists"]
    assert [a["name"] for a in arts] == ["Culture Club"] and arts[0]["reach_unknown"]      # no false "not on Last.fm", no unvetted name

    # Last.fm back: the same cached entry gets its audience and its songs re-picked, with no new artist search.
    r = enrich.lookup_artist(sp, "Culture Club", "GB", cache, False, LF(True))
    assert r["reach"]["listeners"] == 1500000 and r["reach"]["tier"] == 4 and r["lfm_checked"]
    assert sorted(t["name"] for t in r["tracks"]) == ["Karma Chameleon", "Time"] and r["rank_source"] == "lastfm"   # was Karma + Do You Really
    assert "reach_unknown" not in enrich.build_city(city, raw, cache, [], None)["events"][0]["artists"][0]
    # An entry written as 'not on Last.fm' while it was down (as on 3 Dec) is asked again; a vetted one is final.
    k = enrich.norm("Culture Club Jr")
    cache[k] = {"query": "Culture Club Jr", "fetched_at": "2026-12-03T16:44:32+00:00", "spotify_id": None, "reach": None, "skip_reason": "not_on_lastfm", "matcher": enrich.MATCHER_VERSION}
    assert enrich.lookup_artist(sp, "Culture Club Jr", "GB", cache, True, LF(True)).get("spotify_id") == "sp1" or cache[k].get("lfm_checked")
    k2 = enrich.norm("Nobody At All")
    n = sp.calls
    first = enrich.lookup_artist(sp, "Nobody At All", "GB", cache, True, LF(True))
    assert first["skip_reason"] == "not_on_lastfm" and first["lfm_checked"] and sp.calls == n
    assert enrich.lookup_artist(sp, "Nobody At All", "GB", cache, True, LF(True)) is cache[k2]


def test_healthcheck_reports_lastfm():
    from datetime import datetime, timezone
    from healthcheck import problems
    now = datetime(2026, 12, 7, tzinfo=timezone.utc)
    h = {"cities": {}, "lastfm": {"enabled": True, "ok": False, "failed": 73, "error": "Last.fm error 10: Invalid API key"}}
    assert any("lastfm: 73 lookups failed" in p and "Invalid API key" in p for p in problems(h, {"cities": []}, now))
    h["lastfm"] = {"enabled": True, "ok": True, "failed": 0, "error": None}
    assert problems(h, {"cities": []}, now) == []
