/* GigAmp front end. Static: reads data/*.json produced by the daily GitHub Action.
   No sign-in of any kind. For You is built from what the visitor does in this
   browser (stars, plays, ticket links, opened bills) and from nothing they are asked.
   For You RANKS the event list; it never removes anything from All Gigs. */
(() => {
  const CFG = window.GIGAMP_CONFIG || {};
  const $ = (s) => document.querySelector(s);
  // Guard against an index.html that predates this script (missing optional elements):
  // create inert stand-ins so one missing id never takes the whole page down.
  (function ensureElements() {
    const need = {
      dock: () => { const d = document.createElement("div"); d.id = "dock"; d.hidden = true;
        d.innerHTML = `<div class="dockwrap"><div id="dockTitle"></div><div id="dockPlayer"></div><button id="dockClose" aria-label="Close player">×</button></div>`;
        document.body.appendChild(d); },
      savedBtn: () => { const b = document.createElement("button"); b.id = "savedBtn"; b.className = "btn ghost saved-toggle"; b.textContent = "★ My shows";
        ($("#share") || document.body).insertAdjacentElement("beforebegin", b); },
      reachRange: () => { const wrap = document.createElement("div"); wrap.hidden = true; wrap.innerHTML =
        `<div class="range" id="reachRange"><div class="track"></div><div class="fill" id="reachFill"></div><input type="range" id="reachMin" min="0" max="4" value="0"><input type="range" id="reachMax" min="0" max="4" value="4"></div><div id="reachLabel"></div>`;
        document.body.appendChild(wrap); },
      forYou: () => { const s = document.createElement("section"); s.id = "forYou"; s.hidden = true;
        ($("#results") || document.body).insertAdjacentElement("beforebegin", s); },
      city: () => { const sel = document.createElement("select"); sel.id = "city"; sel.hidden = true; document.body.appendChild(sel); },
      personalModule: () => { const d = document.createElement("details"); d.id = "personalModule"; d.className = "module"; d.hidden = true;
        d.innerHTML = `<summary><h2 id="fyTitle">For you</h2><span class="modSub" id="fySub"></span></summary><div class="modBody"><div id="forYou"></div></div>`;
        ($("#results") || document.body).insertAdjacentElement("beforebegin", d); },
      advancedModule: () => { const d = document.createElement("details"); d.id = "advancedModule"; d.className = "module"; document.body.appendChild(d); },
      facePanel: () => { const d = document.createElement("details"); d.id = "facePanel"; d.className = "faceplate"; d.open = true;
        d.innerHTML = `<summary class="faceSummary"><span class="faceLabel">Search</span><span id="faceNow"></span></summary>`;
        ($("#knobs") || document.body).insertAdjacentElement("beforebegin", d); },
    };
    for (const [id, make] of Object.entries(need)) if (!document.getElementById(id)) { try { make(); } catch {} }
    for (const id of ["status", "results", "unmatched", "dataAge", "nShows", "nArtists", "nTracks", "allGigsHead",
      "copyList", "knobs", "fySub", "fyTitle", "filterSummary", "faceCount", "citySelectWrap", "forYou", "faceNow"])
      if (!document.getElementById(id)) { const el = document.createElement("div"); el.id = id; el.hidden = true; document.body.appendChild(el); }
  })();

  const ARENA_RE = /\b(arena|stadium|coliseum|place|amphitheatre|amphitheater|pne|forum|arch|centre for the performing arts)\b/i;
  // Community tags that aren't genres (mirrors TAG_JUNK_RE in scraper/lastfm.py for older cache entries)
  const TAG_JUNK = /^(seen live|video|all|favou?rites?|awesome|love|beautiful|amazing|good|great|my \w+|new|local|canada|canadian|vancouver|british columbia|usa|american|british|uk|england|english|scottish|irish|ireland|italian|italy|german|germany|french|france|swedish|sweden|norwegian|norway|finnish|finland|danish|denmark|japanese|japan|korean|korea|australian|australia|spanish|spain|mexican|mexico|brazilian|brazil|dutch|netherlands|belgian|polish|russian|chinese|turkish|turkey|portuguese|portugal|icelandic|iceland|austrian|swiss|greek|african|european|toronto|montreal|seattle|portland|bc|ontario|quebec|nyc|new york|los angeles|california|texas|chicago|\d{2,4}s?)$/i;

  const SONGKICK_GENRE_LABELS = {
    indie_alternative: "indie / alternative", rock: "rock", pop: "pop", metal: "metal", punk: "punk",
    hip_hop_rap: "hip hop / rap", rnb: "r&b", electronic: "electronic", dance: "dance",
    folk_blues: "folk / blues", country: "country", jazz: "jazz", classical: "classical",
    reggae: "reggae", latin: "latin", world: "world", soul_funk: "soul / funk",
  };

  /* ===================================================================== */
  /* Signals: what the visitor actually did                                 */
  /* ===================================================================== */
  /* For You is built from four things someone does on this page and nothing they
     are asked. Each is logged with enough about the act (genres, audience tier,
     venue, who else was on the bill) that it still means something after the gig
     has left the listings.
       ticket  opened the ticket link                      strongest
       star    saved the show
       play    played one of the act's tracks
       expand  opened the rest of a bill, or the act's page  weakest
     Recent actions count for more: a signal's weight halves every halfLifeDays.
     Signals live in this browser (gigamp:signals). gigamp:anon is the key they
     will be merged under if the visitor ever signs in. */
  const FY = Object.assign({ minSignals: 3, halfLifeDays: 30, maxSignals: 400 }, CFG.forYou || {});
  FY.weights = Object.assign({ ticket: 3, star: 2, play: 1, expand: 0.5 }, (CFG.forYou || {}).weights || {});
  const RAIL = Object.assign({ size: 2, expanded: 6, seedPool: 6 }, CFG.rails || {});
  const SIGNALS_KEY = "gigamp:signals";
  const UI_KEY = "gigamp:ui";          // which modules the visitor left open
  const ROT_KEY = "gigamp:rot";        // rotates the "because you liked" seed per visit
  const DAY_MS = 864e5;
  let signals = [];
  let profile = null;

  function anonId() {
    let id = store.get("gigamp:anon", null);
    if (!id) {
      id = (crypto.randomUUID && crypto.randomUUID()) ||
        ("xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
          const r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
        }));
      store.set("gigamp:anon", id);
    }
    return id;
  }

  const venueKey = (e) => e.venue_id || norm(e.venue);
  const leadOf = (e) => { const arts = collapseSameSpotify(e.artists || []); return arts.find((a) => a.tracks?.length) || arts[0] || null; };
  const actOn = (e, key) => collapseSameSpotify(e.artists || []).find((a) => artistKey(a) === key) || leadOf(e);

  /** Record one thing the visitor did. `at` is only passed by the migration and tests. */
  function logSignal(type, e, a, at = Date.now()) {
    if (!e || !a || !(type in FY.weights)) return false;
    const key = artistKey(a), sk = showKey(e);
    // One of each kind per act per day. Replaying a track ten times is one signal.
    if (signals.some((s) => s.t === type && s.a === key && Math.abs(at - s.at) < DAY_MS
      && (type === "play" || type === "expand" || s.s === sk))) return false;
    const bill = collapseSameSpotify(e.artists || []).map(artistKey).filter((k) => k !== key).slice(0, 6);
    signals.push({ t: type, a: key, n: a.name, s: sk, c: state.city, v: venueKey(e), vn: e.venue || "",
      g: artistGenres(a).slice(0, 4), r: tierOf(a), b: bill, at });
    if (signals.length > FY.maxSignals) signals = signals.slice(-FY.maxSignals);
    store.set(SIGNALS_KEY, signals);
    recomputeProfile();
    return true;
  }
  function dropSignals(match) {
    signals = signals.filter((s) => !match(s));
    store.set(SIGNALS_KEY, signals);
    recomputeProfile();
  }

  /** Everything For You knows, rebuilt from the raw log every time so that changing a
      weight here re-ranks existing visitors without touching what is stored. */
  function recomputeProfile(now = Date.now()) {
    const genre = {}, venue = {}, venueNames = {}, venueVia = {}, artist = {}, acts = {}, billmates = {};
    let tierNum = 0, tierDen = 0;
    for (const s of signals) {
      const w = (FY.weights[s.t] || 0) * Math.pow(0.5, Math.max(0, now - s.at) / (FY.halfLifeDays * DAY_MS));
      if (!w) continue;
      artist[s.a] = (artist[s.a] || 0) + w;
      const act = acts[s.a] || (acts[s.a] = { key: s.a, name: s.n, genres: [], bill: new Set(), top: null, topW: 0, shows: new Set() });
      for (const g of s.g || []) { genre[g] = (genre[g] || 0) + w / s.g.length; if (!act.genres.includes(g)) act.genres.push(g); }
      for (const k of s.b || []) { act.bill.add(k); if (!billmates[k] || billmates[k].w < w) billmates[k] = { w, via: s.n }; }
      if (FY.weights[s.t] > act.topW) { act.topW = FY.weights[s.t]; act.top = s.t; }
      if (s.t === "star" || s.t === "ticket") {
        act.shows.add(s.s);
        // A venue is somewhere they go only once they have saved or gone to buy there.
        if (s.v) { venue[s.v] = (venue[s.v] || 0) + w; venueNames[s.v] = s.vn; if (venueVia[s.v] !== "ticket") venueVia[s.v] = s.t; }
      }
      if (s.r > 0) { tierNum += w * s.r; tierDen += w; }
    }
    profile = { n: signals.length, genre, genreMax: Math.max(0, ...Object.values(genre)),
      venue, venueMax: Math.max(0, ...Object.values(venue)), venueNames, venueVia, artist, acts, billmates,
      tier: tierDen ? tierNum / tierDen : null };
  }
  const hasHistory = () => signals.length >= FY.minSignals;

  /** One-off: carry stars and plays from before Dec 2026 into the signal log, then
      drop the comparison-game profile. Needs the city data, so it runs after loadCity. */
  function migrateOldProfile() {
    const stored = store.get(SIGNALS_KEY, null);
    if (Array.isArray(stored)) { signals = stored.filter((s) => s && s.t && s.a && s.at); return; }
    signals = [];
    const old = store.get("gigamp:taste", null);
    const byAct = new Map();
    for (const e of state.data?.events || []) {
      if (saved.has(showKey(e)) && leadOf(e)) logSignal("star", e, leadOf(e));
      for (const a of collapseSameSpotify(e.artists || [])) if (!byAct.has(artistKey(a))) byAct.set(artistKey(a), [e, a]);
    }
    for (const [type, bag] of [["play", old?.behaviour?.plays], ["ticket", old?.behaviour?.ticketClicks]])
      for (const k of Object.keys(bag || {})) if (byAct.has(k)) logSignal(type, ...byAct.get(k));
    store.set(SIGNALS_KEY, signals);
    try { localStorage.removeItem("gigamp:taste"); } catch {}
  }


  // ---------- state ----------
  const state = {
    city: null, days: 30, venues: null /* null = all */, genres: [], headliners: false,
    sources: ["songkick", "do604"],
    reach: [0, 4],    // inclusive tier range: 0 unknown, 1 underground, 2 emerging, 3 established, 4 big
    savedOnly: false,
    index: null, data: null,
    pool: [],         // every act with a gig in this city and a playable track
    poolByKey: new Map(),
    showByKey: new Map(),
    railOpen: new Set(),
    billOpen: new Set(),   // rail cards whose full bill has been opened
  };
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k) ?? "null") ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const saved = new Set(store.get("gigamp:saved", []));
  const showKey = (e) => e.id || `${e.date}|${e.venue}|${e.headliner}`;
  const artistKey = (a) => a.spotify_id || norm(a.name);
  let playing = null;   // { key, trackId }

  /* The share link. A default view is just the city: https://gigamp.app/#city=belfast.
     Everything else is written only when it differs from the default, and venues are
     written as whichever is shorter, the ones switched off (x=) or the ones left on
     (i=), by venue id. The Nov 2026 link listed all 63 venue names and ran to 1,302
     characters. Old v=Name|Name links are still read. */
  const DEFAULT_DAYS = 30;
  const venueNames = () => [...new Set((state.data?.events || []).map((e) => e.venue).filter(Boolean))];
  const venueIds = () => { const m = new Map(); for (const e of state.data?.events || []) if (e.venue) m.set(e.venue, e.venue_id || norm(e.venue).replace(/\s+/g, "-")); return m; };
  /** What a first-time visitor sees: every room except the arenas. null means "all". */
  function defaultVenues() {
    const all = venueNames(), small = all.filter((v) => !isBigRoom(v));
    return small.length < all.length ? small : null;
  }
  /** Arenas, stadiums and park shows: by name, plus the city's own list from cities.json
      (nothing in "OVO Hydro" or "Custom House Square" says how big it is). */
  const isBigRoom = (v) => ARENA_RE.test(v) || (state.data?.big_venues || []).some((b) => norm(b) === norm(v));
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  function readHash() {
    const h = new URLSearchParams(location.hash.replace(/^#/, ""));
    if (h.get("city")) state.city = h.get("city");
    if (h.get("days")) state.days = +h.get("days");
    // Venues can only be resolved against the city's data, so keep the request for later.
    state.venueAsk = h.get("x") ? { off: h.get("x").split(".") } : h.get("i") ? { on: h.get("i").split(".") }
      : h.get("v") === "all" ? { all: true } : h.has("v") ? { names: h.get("v") ? h.get("v").split("|") : [] } : null;
    if (h.get("g")) state.genres = h.get("g").split("|");
    if (h.get("h")) state.headliners = h.get("h") === "1";
    if (h.get("s")) state.sources = h.get("s").split("|");
    if (h.get("r")) { const [a, b] = h.get("r").split("-").map(Number); if (a >= 0 && b <= 4 && a <= b) state.reach = [a, b]; }
  }
  /** Turn whatever the link asked for into state.venues, once the city data is in. */
  function applyVenueAsk() {
    const ask = state.venueAsk, ids = venueIds(), all = venueNames();
    state.venueAsk = null;
    if (!ask) state.venues = defaultVenues();
    else if (ask.all) state.venues = null;
    else if (ask.names) state.venues = ask.names;
    else if (ask.off) state.venues = all.filter((v) => !ask.off.includes(ids.get(v)));
    else state.venues = all.filter((v) => ask.on.includes(ids.get(v)));
  }
  function writeHash() {
    const h = new URLSearchParams();
    h.set("city", state.city);
    if (state.days !== DEFAULT_DAYS) h.set("days", state.days);
    const def = defaultVenues();
    if (state.venues === null) { if (def) h.set("v", "all"); }
    else if (!(def && sameSet(state.venues, def))) {
      const ids = venueIds(), all = venueNames();
      const on = all.filter((v) => state.venues.includes(v)).map((v) => ids.get(v));
      const off = all.filter((v) => !state.venues.includes(v)).map((v) => ids.get(v));
      if (off.length <= on.length) h.set("x", off.join(".")); else h.set("i", on.join("."));
    }
    if (state.genres.length) h.set("g", state.genres.join("|"));
    if (state.headliners) h.set("h", "1");
    if (state.sources.length !== 2) h.set("s", state.sources.join("|"));
    if (state.reach[0] !== 0 || state.reach[1] !== 4) h.set("r", state.reach.join("-"));
    const hash = "#" + h.toString().replace(/%7C/g, "|");
    history.replaceState(null, "", hash);
    state.wroteHash = hash;
    try { localStorage.setItem("gigamp:sel", hash); } catch {}
  }
  // A share link pasted into a tab that already has GigAmp open only changes the hash.
  // Load it properly rather than leave the old city on screen.
  window.addEventListener("hashchange", () => { if (location.hash && location.hash !== state.wroteHash) location.reload(); });

  // ---------- selection (mirrors scraper/common.py) ----------
  // Controlled genre vocabulary (docs/genres.json), mirrors scraper/common.py. Loaded at boot;
  // until then (or if it fails) fall back to the precomputed genres_canon on each artist.
  let VOCAB = null;
  async function loadVocab() {
    try {
      const v = await (await fetch("genres.json", { cache: "no-cache" })).json();
      VOCAB = { max: v.max_per_artist || 3, junk: (v.junk || []).map((p) => new RegExp(p, "i")),
        genres: v.genres.map((g) => ({ id: g.id, label: g.label, pats: g.match.map((p) => new RegExp(p, "i")) })) };
    } catch { VOCAB = null; }
  }
  function mapTag(tag) {
    if (!VOCAB) return null;
    let t = String(tag || "").trim().toLowerCase();
    if (!t || VOCAB.junk.some((p) => p.test(t))) return null;
    t = t.replace(/_/g, " ");
    for (const g of VOCAB.genres) if (g.pats.some((p) => p.test(t))) return g.label;
    return null;
  }
  const artistGenres = (a) => {
    if (a.genres_canon) return a.genres_canon.map((g) => g.toLowerCase());
    if (!VOCAB) return [];
    const raw = [...(a.genres || []), ...(a.reach?.tags || []), ...(a.songkick_genres || [])];
    const out = [];
    for (const tag of raw) { const g = mapTag(tag); if (g && !out.includes(g)) out.push(g); if (out.length >= VOCAB.max) break; }
    return out;
  };
  const TIER_NAMES = ["unknown", "underground", "emerging", "established", "big"];
  const tierOf = (a) => Number(a.reach?.tier || 0);
  const reachOk = (a) => tierOf(a) >= state.reach[0] && tierOf(a) <= state.reach[1];
  const fmtListeners = (n) => !n ? "" : n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
  const genreMatch = (a) => !state.genres.length ||
    artistGenres(a).some((g) => state.genres.some((w) => g.includes(w.toLowerCase())));

  // Two kinds of source: Songkick (touring, ticketed) and the city's local one (Do604 in
  // Vancouver, Skiddle in Belfast and Glasgow). The local bucket keeps the key "do604"
  // so that s=do604 links from before the UK cities still mean "local".
  const isLocal = (e) => (e.source || "songkick") !== "songkick";
  const srcOk = (e) => state.sources.includes(isLocal(e) ? "do604" : "songkick");
  const SOURCE_NAMES = { songkick: ["Songkick", "https://www.songkick.com"], do604: ["Do604", "https://do604.com"], skiddle: ["Skiddle", "https://www.skiddle.com"] };
  // Same Spotify artist billed twice on one show ("Sasha & John Digweed" + "John Digweed") = one act.
  function collapseSameSpotify(arts) {
    const seen = new Map(), out = [];
    for (const a of arts) {
      const k = a.spotify_id || a.name;
      const prev = seen.get(k);
      if (!prev) { const c = { ...a, also_billed: [...(a.also_billed || [])] }; seen.set(k, c); out.push(c); continue; }
      const exactNew = norm(a.name) === norm(a.spotify_name || ""), exactOld = norm(prev.name) === norm(prev.spotify_name || "");
      if (exactNew && !exactOld) { const loserName = prev.name; Object.assign(prev, a, { also_billed: [loserName, ...(prev.also_billed || [])] }); }
      else if (a.name !== prev.name && !prev.also_billed.includes(a.name)) prev.also_billed.push(a.name);
    }
    return out;
  }
  /** Today's date where the gigs are, not where the visitor is: at 6pm in Vancouver it
      is already tomorrow in Belfast, and tonight's Belfast gigs are over. */
  function cityToday() {
    try { return new Date().toLocaleDateString("en-CA", { timeZone: state.data?.timezone || undefined }); }
    catch { return new Date().toLocaleDateString("en-CA"); }
  }
  function windowBounds(days) {
    const t0 = cityToday();
    const end = new Date(t0 + "T12:00:00Z"); end.setUTCDate(end.getUTCDate() + (days ?? state.days));
    return [t0, end.toISOString().slice(0, 10)];
  }
  function select() {
    const [t0, t1] = windowBounds();
    const venues = state.venues && new Set(state.venues.map((v) => v.toLowerCase()));
    const shows = [], uris = [], seen = new Set(); let nArtists = 0;
    for (const e of [...state.data.events].sort((a, b) => a.start.localeCompare(b.start))) {
      if (e.date < t0 || e.date > t1) continue;
      if (!srcOk(e)) continue;
      if (state.savedOnly && !saved.has(showKey(e))) continue;
      if (venues && !venues.has((e.venue || "").toLowerCase())) continue;
      let arts = collapseSameSpotify(state.headliners ? e.artists.slice(0, 1) : e.artists);
      arts = arts.filter(genreMatch).filter(reachOk);
      if (!arts.length) continue;
      nArtists += arts.length;
      for (const a of arts) for (const t of a.tracks) if (!seen.has(t.uri)) { seen.add(t.uri); uris.push(t.uri); }
      shows.push({ ...e, artists: arts });
    }
    return { shows, uris, nArtists, t0, t1 };
  }

  /* ===================================================================== */
  /* Artist pool                                                            */
  /* ===================================================================== */
  /* Built from the whole city file, never from the visitor's filters, so For You
     can see acts the filters are currently hiding. */
  function buildPool() {
    const by = new Map(), shows = new Map();
    for (const e of state.data.events) {
      shows.set(showKey(e), e);
      for (const a of collapseSameSpotify(e.artists)) {
        if (!a.tracks || !a.tracks.length) continue;         // needs a track so Play works
        const key = artistKey(a);
        let p = by.get(key);
        if (!p) {
          p = { key, name: a.name, image: a.image, url: a.url, tracks: a.tracks,
            tier: tierOf(a), listeners: a.reach?.listeners || 0, genres: artistGenres(a), events: [], nextDate: null };
          by.set(key, p);
        }
        p.events.push(e);
        if (!p.nextDate || e.date < p.nextDate) p.nextDate = e.date;
      }
    }
    state.pool = [...by.values()];
    state.poolByKey = by;
    state.showByKey = shows;
  }

  /* ===================================================================== */
  /* Recommendations. A ranking over the existing events, never a filter.    */
  /* ===================================================================== */
  /* Four ways a gig can resemble what someone went for: the act shares genres with
     acts they engaged with, draws a similar size of audience, plays a room they go
     to, or has shared a bill with an act they liked. */
  const SCORE_W = { genre: 0.5, tier: 0.15, venue: 0.2, bill: 0.15 };
  function genreFit(genres) {
    if (!genres?.length || !profile.genreMax) return 0;
    const fits = genres.map((g) => (profile.genre[g] || 0) / profile.genreMax);
    // Mostly the best match, tempered by the rest: one shared genre out of four still counts.
    return 0.6 * Math.max(...fits) + 0.4 * (fits.reduce((s, x) => s + x, 0) / fits.length);
  }
  const tierFit = (tier) => profile.tier == null || !tier ? 0.5 : 1 - Math.min(1, Math.abs(tier - profile.tier) / 3);
  const venueFit = (e) => profile.venueMax ? (profile.venue[venueKey(e)] || 0) / profile.venueMax : 0;
  function artistScore(p, e) {
    return SCORE_W.genre * genreFit(p.genres) + SCORE_W.tier * tierFit(p.tier)
      + SCORE_W.venue * (e ? venueFit(e) : 0) + SCORE_W.bill * (profile.billmates[p.key] ? 1 : 0);
  }

  /** Candidate events for the rails: same city, window and sources as All Gigs, but
      deliberately ignoring the genre / venue / audience-size filters, because For You
      is a layer over the listings and not a view of them. */
  function recommendCandidates() {
    const [t0, t1] = windowBounds(Math.max(state.days, 14));
    const out = [];
    for (const e of state.data.events) {
      if (e.date < t0 || e.date > t1) continue;
      if (!srcOk(e)) continue;
      const arts = collapseSameSpotify(e.artists).filter((a) => a.tracks?.length);
      if (!arts.length) continue;
      let best = null, bestScore = -Infinity;
      for (const a of arts) {
        const p = state.poolByKey.get(artistKey(a));
        if (!p) continue;
        const s = artistScore(p, e);
        if (s > bestScore) { bestScore = s; best = p; }
      }
      if (!best) continue;
      out.push({ e, artists: arts, lead: best, score: bestScore });
    }
    out.sort((x, y) => y.score - x.score || x.e.start.localeCompare(y.e.start));
    return out;
  }

  /* Rails. Two dedupe rules run across the whole For You block: an event appears
     at most once, and so does an ARTIST. Three nights of the same band is a
     calendar, not discovery. Each rail shows RAIL.size cards with a link to open
     the rest, and each rail says in one line why it is there. */
  const DID = { ticket: "went for tickets to", star: "starred", play: "played", expand: "looked at" };
  /** The acts a "Because you liked" rail can be built around: whatever they engaged
      with most, recency included. Rotated one per page load. */
  function becauseSeeds() {
    return Object.values(profile.acts)
      .filter((a) => profile.artist[a.key] >= 0.5 * FY.weights.play)
      .sort((a, b) => profile.artist[b.key] - profile.artist[a.key])
      .slice(0, RAIL.seedPool);
  }
  function railBecause(cands, ctx) {
    const seeds = becauseSeeds();
    if (!seeds.length) return [];
    // Rotate on every load, and skip a seed that cannot fill a rail this time.
    const spin = store.get(ROT_KEY, 0);
    for (let n = 0; n < seeds.length; n++) {
      const seed = seeds[(spin + n) % seeds.length];
      const pool = [];
      for (const c of cands) {
        if (!free(c, ctx)) continue;
        if (c.lead.key === seed.key) {
          // Their own gig, unless they have already starred it or gone for tickets.
          if (!seed.shows.has(showKey(c.e)) && !saved.has(showKey(c.e))) pool.push({ ...c, own: true, rank: 2 });
          continue;
        }
        const shared = (c.lead.genres || []).filter((g) => seed.genres.includes(g));
        const billed = seed.bill.has(c.lead.key);
        if (!shared.length && !billed) continue;
        const rel = shared.length / Math.max(1, Math.min(c.lead.genres.length, seed.genres.length));
        pool.push({ ...c, shared, billed, rank: 0.5 * rel + (billed ? 0.3 : 0) + 0.3 * c.score });
      }
      pool.sort((a, b) => b.rank - a.rank || a.e.start.localeCompare(b.e.start));
      const items = dedupeByArtist(pool, ctx, RAIL.expanded);
      if (!items.filter((it) => !it.own).length) continue;
      for (const it of items) {
        claim(it, ctx);
        // The rail heading already says "Because you liked X", so a card says what the link is.
        it.reason = it.own ? `${seed.name}, playing here`
          : it.billed ? `Shared a bill with ${seed.name}`
          : `Also ${it.shared.slice(0, 2).join(" and ")}`;
      }
      return [{ id: "because", title: `Because you liked ${seed.name}`, items, seedKey: seed.key,
        blurb: `You ${DID[seed.top] || "liked"} ${seed.name}.` }];
    }
    return [];
  }
  function railVenues(cands, ctx) {
    const rooms = Object.keys(profile.venue).sort((a, b) => profile.venue[b] - profile.venue[a]).slice(0, 4);
    if (!rooms.length) return null;
    const pool = cands.filter((c) => free(c, ctx) && rooms.includes(venueKey(c.e)) && !saved.has(showKey(c.e)))
      .sort((a, b) => b.score - a.score || a.e.start.localeCompare(b.e.start));
    const items = dedupeByArtist(pool, ctx, RAIL.expanded);
    if (!items.length) return null;
    const said = new Set();
    for (const it of items) {
      claim(it, ctx);
      const v = venueKey(it.e), name = it.e.venue || profile.venueNames[v];
      it.reason = said.has(v) ? `Also at ${name}`
        : profile.venueVia[v] === "ticket" ? `You went for tickets at ${name}` : `You starred a show at ${name}`;
      said.add(v);
    }
    return { id: "venues", title: "More at venues you go to", items,
      blurb: "Other nights in rooms you have starred or gone for tickets at." };
  }
  function railEmerging(cands, ctx) {
    // Only acts the visitor has shown no sign of knowing: anything they have played,
    // starred or opened is not a discovery.
    const pool = cands.filter((c) => free(c, ctx) && c.lead.tier > 0 && c.lead.tier <= 2
      && !profile.artist[c.lead.key] && genreFit(c.lead.genres) >= 0.3)
      .sort((a, b) => b.score - a.score);
    const items = dedupeByArtist(pool, ctx, RAIL.expanded);
    if (!items.length) return null;
    // The act of theirs this one sits nearest, by shared genres.
    const nearest = (p) => {
      let best = null, bs = 0;
      for (const a of Object.values(profile.acts)) {
        const n = a.genres.filter((g) => (p.genres || []).includes(g)).length * (profile.artist[a.key] || 0);
        if (n > bs) { bs = n; best = a; }
      }
      return best;
    };
    items.forEach((it, i) => {
      claim(it, ctx);
      const seed = nearest(it.lead);
      const shared = seed ? seed.genres.filter((g) => (it.lead.genres || []).includes(g)) : [];
      // Only the first card makes the full argument; repeating it on every card drones.
      it.reason = i === 0 && seed ? `You liked ${seed.name}. Catch ${it.lead.name} first.`
        : shared.length ? `${cap(TIER_NAMES[it.lead.tier])}, and ${shared.slice(0, 2).join(" and ")}`
        : `${cap(TIER_NAMES[it.lead.tier])} act near what you go for`;
    });
    return { id: "emerging", title: "Before they blow up", items, blurb: "Small acts close to what you have been going for." };
  }
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  // Shared dedupe bookkeeping for the rails above.
  // Only the lead act is rendered on a rail card, so that is what must not repeat.
  const free = (c, ctx) => !ctx.events.has(showKey(c.e)) && !ctx.artists.has(c.lead.key);
  const claim = (c, ctx) => { ctx.events.add(showKey(c.e)); ctx.artists.add(c.lead.key); };
  function dedupeByArtist(list, ctx, n) {
    const out = [], seen = new Set();
    for (const c of list) {
      if (seen.has(c.lead.key) || ctx.artists.has(c.lead.key)) continue;
      seen.add(c.lead.key); out.push(c);
      if (out.length === n) break;
    }
    return out;
  }


  // ---------- rendering ----------
  /* ---- the faceplate: four click-to-step dials ----------------------------
     A dial points at the value you click, like a real one: the click angle picks
     the position. Clicking the centre cap steps on by one, and the arrow keys work,
     so nothing here depends on a gesture anyone has to discover. */
  /* Audience size on the faceplate is a ceiling, not a range: "nothing bigger than
     this". That is genuinely one value, so a single-pointer dial is honest rather
     than a lossy stand-in for two, and it behaves like a volume knob - turned down
     for the underground, up for everything. Anyone who wants a floor as well uses
     the two-ended slider in Advanced search, and the dial then reads "custom". */
  const CEILING_PRESETS = [
    { label: "Underground only", sub: "under 5k listeners", max: 1 },
    { label: "Up to emerging", sub: "under 50k listeners", max: 2 },
    { label: "Up to established", sub: "under 500k listeners", max: 3 },
    { label: "Any size", sub: "no limit", max: 4 },
  ];
  const SOURCE_PRESETS = [
    { label: "Everything", value: ["songkick", "do604"] },
    { label: "Touring", sub: "ticketed", value: ["songkick"] },
    { label: "Local", sub: "DIY rooms", value: ["do604"] },
  ];
  const WINDOW_PRESETS = [
    { label: "7 days", value: 7 }, { label: "14 days", value: 14 },
    { label: "30 days", value: 30 }, { label: "All listed", value: 45 },
  ];
  const sameArr = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  /** A phrase for the current audience range. The raw tier names read badly on their
      own ("unknown–emerging"), so a named preset wins and anything else is spelled out. */
  function reachLabel() {
    const [lo, hi] = state.reach;
    if (lo === 0) {
      const hit = CEILING_PRESETS.find((p) => p.max === hi);
      if (hit) return hit.label.toLowerCase();
    }
    if (lo === hi) return `${TIER_NAMES[lo]} acts only`;
    return `${TIER_NAMES[lo]} to ${TIER_NAMES[hi]} acts`;
  }

  const KNOBS = [
    {
      id: "city", label: "City",
      options: () => state.index.cities.map((c) => ({ label: c.name.split(",")[0], sub: (c.name.split(",")[1] || "").trim() })),
      index: () => Math.max(0, state.index.cities.findIndex((c) => c.slug === state.city)),
      set: async (i) => {
        const c = state.index.cities[i]; if (!c || c.slug === state.city) return;
        state.city = c.slug; state.genres = [];
        await loadCity(); state.venues = defaultVenues(); buildPool(); renderAll();
      },
    },
    {
      id: "source", label: "Sources",
      options: () => SOURCE_PRESETS,
      index: () => Math.max(0, SOURCE_PRESETS.findIndex((p) => sameArr(p.value, state.sources))),
      set: (i) => { state.sources = [...SOURCE_PRESETS[i].value]; renderSources(); renderVenues(); renderGenres(); renderReach(); renderKnobs(); renderForYou(); renderResults(); writeHash(); },
    },
    {
      id: "size", label: "Audience",
      options: () => CEILING_PRESETS,
      // A floor set on the slider is not a ceiling, so the dial declines to guess.
      index: () => state.reach[0] !== 0 ? -1 : CEILING_PRESETS.findIndex((p) => p.max === state.reach[1]),
      set: (i) => { state.reach = [0, CEILING_PRESETS[i].max]; renderReach(); renderKnobs(); renderFilterSummary(); renderForYou(); renderResults(); writeHash(); },
    },
    {
      id: "window", label: "Window",
      options: () => WINDOW_PRESETS,
      index: () => Math.max(0, WINDOW_PRESETS.findIndex((p) => p.value === state.days)),
      set: (i) => { state.days = WINDOW_PRESETS[i].value; renderKnobs(); renderForYou(); renderResults(); writeHash(); },
    },
  ];
  const SWEEP = 270;                                    // degrees from first tick to last
  const angleFor = (i, n) => n <= 1 ? 0 : -SWEEP / 2 + (SWEEP * i) / (n - 1);

  function knobSvg(i, n) {
    const ticks = Array.from({ length: n }, (_, k) => {
      const a = (angleFor(k, n) - 90) * Math.PI / 180;
      const x1 = 50 + 39 * Math.cos(a), y1 = 50 + 39 * Math.sin(a);
      const x2 = 50 + 48 * Math.cos(a), y2 = 50 + 48 * Math.sin(a);
      return `<line class="tick${k === i ? " on" : ""}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`;
    }).join("");
    const rot = i < 0 ? 0 : angleFor(i, n);
    return `<svg viewBox="0 0 100 100" aria-hidden="true">${ticks}
      <circle class="face" cx="50" cy="50" r="32"/>
      <circle class="skirt" cx="50" cy="50" r="26"/>
      <line class="pointer" x1="50" y1="42" x2="50" y2="21" transform="rotate(${rot.toFixed(1)} 50 50)"${i < 0 ? ' opacity="0.25"' : ""}/>
      <circle class="cap" cx="50" cy="50" r="7"/></svg>`;
  }
  const NARROW = () => window.matchMedia("(max-width:560px)").matches;
  /** The panel is only collapsible on a phone. On a wide screen it is forced open,
      whatever a previous phone session stored, or the dials would vanish entirely. */
  function applyFaceState() {
    const el = $("#facePanel");
    state.applyingUi = true;
    el.open = NARROW() ? (store.get(UI_KEY, {}).facePanel ?? false) : true;
    state.applyingUi = false;
  }
  function renderKnobs() {
    if (!state.index || !state.data) return;
    const host = $("#knobs");
    host.innerHTML = KNOBS.map((k) => {
      const opts = k.options(), i = k.index();
      const cur = i >= 0 ? opts[i] : { label: "Custom", sub: reachLabel() };
      // Every position is written out and the chosen one is highlighted, so the dial
      // reads like a faceplate rather than a mystery. The words are buttons too.
      const words = opts.map((o, n) => `<button class="knobOpt${n === i ? " on" : ""}" data-knob-opt="${k.id}:${n}"
        title="${esc(o.label)}${o.sub ? " — " + esc(o.sub) : ""}">${esc(o.label)}</button>`).join("");
      return `<div class="knob">
        <div class="knobLabel">${esc(k.label)}</div>
        <div class="knobDial" data-knob="${k.id}" role="slider" tabindex="0"
             aria-label="${esc(k.label)}" aria-valuemin="0" aria-valuemax="${opts.length - 1}"
             aria-valuenow="${Math.max(0, i)}" aria-valuetext="${esc(cur.label)}">${knobSvg(i, opts.length)}</div>
        <div class="knobOpts">${i < 0 ? `<button class="knobOpt on" disabled>${esc(cur.label)}</button>` : ""}${words}</div>
      </div>`;
    }).join("");
    // Many cities will not fit on a dial; fall back to the select in the filters module.
    const many = state.index.cities.length > 6;
    $("#citySelectWrap").hidden = !many;
    if (many) { const sel = $("#city"); sel.innerHTML = state.index.cities.map((c) => `<option value="${c.slug}">${esc(c.name)}</option>`).join(""); sel.value = state.city; }
    $("#faceCount").textContent = refreshedText();
    // The collapsed phone readout: every dial's current position on one line.
    $("#faceNow").textContent = KNOBS.map((k) => {
      const i = k.index();
      return i >= 0 ? k.options()[i].label : reachLabel();
    }).join(" · ");
    applyFaceState();
  }
  function knobStep(k, i) { const n = k.options().length; return Math.max(0, Math.min(n - 1, i)); }
  function onKnobPoint(el, ev) {
    const k = KNOBS.find((x) => x.id === el.dataset.knob); if (!k) return;
    const n = k.options().length, box = el.getBoundingClientRect();
    const dx = ev.clientX - (box.left + box.width / 2), dy = ev.clientY - (box.top + box.height / 2);
    const r = Math.hypot(dx, dy) / (box.width / 2);
    let i;
    if (r < 0.34) { i = knobStep(k, (Math.max(0, k.index()) + 1) % n); }   // centre cap: step on
    else {
      let deg = Math.atan2(dx, -dy) * 180 / Math.PI;                       // 0 = pointing up
      deg = Math.max(-SWEEP / 2, Math.min(SWEEP / 2, deg));
      i = knobStep(k, Math.round(((deg + SWEEP / 2) / SWEEP) * (n - 1)));
    }
    k.set(i);
  }
  $("#knobs").addEventListener("click", (ev) => {
    const opt = ev.target.closest("[data-knob-opt]");
    if (opt) {
      const [id, n] = opt.dataset.knobOpt.split(":");
      const k = KNOBS.find((x) => x.id === id);
      if (k) k.set(knobStep(k, +n));
      return;
    }
    const el = ev.target.closest("[data-knob]"); if (!el) return;
    onKnobPoint(el, ev);
  });
  $("#knobs").addEventListener("keydown", (ev) => {
    const el = ev.target.closest("[data-knob]"); if (!el) return;
    const k = KNOBS.find((x) => x.id === el.dataset.knob); if (!k) return;
    const n = k.options().length, cur = Math.max(0, k.index());
    let i = null;
    if (ev.key === "ArrowRight" || ev.key === "ArrowUp") i = knobStep(k, cur + 1);
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowDown") i = knobStep(k, cur - 1);
    else if (ev.key === "Home") i = 0;
    else if (ev.key === "End") i = n - 1;
    else if (ev.key === " " || ev.key === "Enter") i = knobStep(k, (cur + 1) % n);
    if (i === null) return;
    ev.preventDefault();
    k.set(i);
  });
  function renderVenues() {
    const counts = new Map(), locs = new Map();
    for (const e of state.data.events.filter(srcOk)) {
      counts.set(e.venue, (counts.get(e.venue) || 0) + 1);
      if (e.locality && e.locality !== state.data.city_name.split(",")[0]) locs.set(e.venue, e.locality);
    }
    const all = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const on = state.venues ? new Set(state.venues) : null;
    $("#venues").innerHTML = all.map(([v, n]) => `
      <label><input type="checkbox" data-v="${esc(v)}" ${!on || on.has(v) ? "checked" : ""}>
        <span>${esc(v)}${locs.has(v) ? ` <span class="loc">· ${esc(locs.get(v))}</span>` : ""}</span><span class="n">${n}</span></label>`).join("");
  }
  function renderGenres() {
    const counts = new Map();
    for (const e of state.data.events.filter(srcOk)) for (const a of e.artists) for (const g of new Set(artistGenres(a))) counts.set(g, (counts.get(g) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 48);
    const on = new Set(state.genres.map((g) => g.toLowerCase()));
    $("#genres").innerHTML = top.map(([g, n]) =>
      `<button class="chip" data-g="${esc(g)}" aria-pressed="${on.has(g)}">${esc(g)}<span class="n">${n}</span></button>`).join("")
      || `<span style="color:var(--muted);font-size:13px">No genre data for this city yet.</span>`;
    $("#headliners").checked = state.headliners;
  }

  /* ---- For You ---- */
  /** The one show card on the site. All Gigs and every For You rail render this,
      so the two can never drift apart; the rails just pass a reason line and a
      date, which All Gigs gets from its own day heading instead. */
  function showCard(e, artists, opts = {}) {
    const k = showKey(e), isSaved = saved.has(k);
    const srcLabel = e.source === "do604" ? "Details on Do604" : e.source === "skiddle" ? "Tickets on Skiddle" : "Tickets & info";
    // Where and when: the supporting line under the headliner's name.
    const head = `<div class="showhead">
        <div class="venue">${opts.withDate ? `<span class="vdate">${fmtDate(e.date)}</span> · ` : ""}<span class="vname">${esc(e.venue || "Venue TBA")}</span>${isLocal(e) ? ` <span class="pill">local</span>` : ""}${e.locality && !e.venue?.includes(e.locality) ? ` · ${esc(e.locality)}` : ""}${timeOf(e.start) ? `<span class="time">${timeOf(e.start).replace(" · ", "")}</span>` : ""}${e.price ? `<span class="time price">${esc(e.price)}</span>` : ""}</div>
        <div class="showactions"><a class="lnk" href="${esc(e.url)}" target="_blank" rel="noopener" data-ticket="${esc(artistKey(artists[0] || {}))}">${srcLabel} ↗</a>${(e.also_listed || []).filter((x) => x.url).map((x) => `<a class="lnk" href="${esc(x.url)}" target="_blank" rel="noopener">${(SOURCE_NAMES[x.source] || SOURCE_NAMES.songkick)[0]} ↗</a>`).join("")}</div>
      </div>`;
    const star = `<button class="star${isSaved ? " on" : ""}" data-save="${esc(k)}" title="${isSaved ? "Remove from my shows" : "Save to my shows"}" aria-pressed="${isSaved}">${isSaved ? "★" : "☆"}</button>`;
    return `<article class="show${isSaved ? " saved" : ""}" data-key="${esc(k)}">
      ${opts.why ? `<div class="why">${esc(opts.why)}</div>` : ""}
      ${artists.map((a, i) => artistRow(a, k, i === 0 ? { head, star } : null)).join("") || head}
      ${opts.more ? `<button class="alsoOn" data-bill="${esc(k)}">+${opts.more} more on the bill</button>` : ""}
    </article>`;
  }
  /* The card leads with who is playing, because the point is to hear someone new.
     The first act's name is the headline, where and when sit under it, and Play is a
     real button: after the name it is the most prominent thing on the card. */
  function artistRow(a, k, lead) {
    return `<div class="artist${lead ? " lead" : ""}" data-artist-id="${esc(artistKey(a))}">
      ${a.image ? `<img src="${esc(a.image)}" alt="" loading="lazy">` : ""}
      <div class="ainfo">
        <div class="whoRow"><div class="who">${a.url ? `<a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.name)}</a>` : `<span class="noLink">${esc(a.name)}</span>`}${a.pending ? `<small>tracks on the way</small>` : ""}${a.spotify_name && norm(a.spotify_name) !== norm(a.name) ? `<small>as “${esc(a.spotify_name)}” on Spotify</small>` : ""}${a.also_billed?.length ? `<small>also billed as ${a.also_billed.map((n) => `“${esc(n)}”`).join(", ")}</small>` : ""}${a.reach?.listeners ? `<span class="reach" title="Last.fm listeners">${fmtListeners(a.reach.listeners)} listeners</span>` : a.pending ? "" : `<span class="reach">not on Last.fm</span>`}${artistGenres(a).slice(0, 3).map((g) => `<small class="pill">${esc(g)}</small>`).join(" ")}</div>${lead ? lead.star : ""}</div>
        ${lead ? lead.head : ""}
        <div class="tracks">${(a.tracks || []).map((t) => { const on = playing && playing.trackId === t.id; return `<span class="trk"><button class="play${on ? " on" : ""}" data-play="${t.id}" data-key="${esc(k)}" data-artist="${esc(a.name)}" data-track="${esc(t.name)}" data-pool="${esc(artistKey(a))}" title="Play here" aria-label="Play ${esc(t.name)}"><i>${on ? "◼" : "▶"}</i><span>${esc(t.name)}</span></button><a href="https://open.spotify.com/track/${t.id}" target="_blank" rel="noopener" title="Open in Spotify" aria-label="Open ${esc(t.name)} in Spotify">↗</a></span>`; }).join("")}</div>
      </div>
    </div>`;
  }
  /* A rail card is the same card as All Gigs, but only the act the rail is actually
     about. Three rails of full bills ran to six screens; the rest of the lineup is a
     tap away in the list below, so the card names it and moves on. */
  const gigCard = (item) => {
    const lead = item.artists.find((a) => artistKey(a) === item.lead.key) || item.artists[0];
    if (state.billOpen.has(showKey(item.e))) return showCard(item.e, item.artists, { why: item.reason, withDate: true });
    return showCard(item.e, [lead],
      { why: item.reason, withDate: true, more: Math.max(0, item.artists.length - 1) });
  };

  /** Open state for the two modules. For you is open until the visitor closes it;
      Advanced search is closed until they open it. Both choices stick. */
  function applyUiState() {
    const ui = store.get(UI_KEY, {});
    state.applyingUi = true;
    $("#personalModule").open = ui.personalModule !== undefined ? ui.personalModule : true;
    $("#advancedModule").open = ui.advancedModule !== undefined ? ui.advancedModule : false;
    state.applyingUi = false;
  }
  function syncPersonalHeader() {
    const t = state.fyCount || 0;
    $("#fyTitle").textContent = "For you";
    $("#fySub").textContent = t ? `${t} show${t === 1 ? "" : "s"} picked for you` : "";
  }

  /** For You does not exist for a visitor with no history: no empty state, no
      placeholder, no invitation. It appears once there are FY.minSignals signals. */
  function renderForYou() {
    const mod = $("#personalModule"), el = $("#forYou");
    const hide = () => { el.innerHTML = ""; mod.hidden = true; $("#allGigsHead").hidden = true; state.fyCount = 0; };
    if (!state.data || !profile || !hasHistory()) return hide();
    const cands = recommendCandidates();
    const ctx = { events: new Set(), artists: new Set() };
    const rails = [...railBecause(cands, ctx)];
    const vn = railVenues(cands, ctx); if (vn) rails.push(vn);
    const em = railEmerging(cands, ctx); if (em) rails.push(em);
    if (!rails.length) return hide();

    mod.hidden = false;
    applyUiState();
    state.fyCount = rails.reduce((n, r) => n + Math.min(r.items.length, RAIL.size), 0);
    syncPersonalHeader();
    const n = signals.length;
    el.innerHTML = `
      <p class="fyLine">From ${n} thing${n === 1 ? "" : "s"} you have starred, played or opened in this browser. <button class="railMore" id="fyClear" style="margin-left:6px">forget these</button></p>
      ${rails.map((r) => {
        const open = state.railOpen.has(r.id + "|" + r.title);
        const shown = open ? r.items : r.items.slice(0, RAIL.size);
        const hidden = r.items.length - shown.length;
        return `<div class="rail" data-rail="${r.id}">
          <div class="railHead">
            <h3>${esc(r.title)}</h3>${r.blurb ? `<span class="railBlurb">${esc(r.blurb)}</span>` : ""}
            ${hidden > 0 || open ? `<button class="railMore" data-more="${esc(r.id + "|" + r.title)}">${open ? "show less" : `${hidden} more`}</button>` : ""}
          </div>
          <div class="railItems">${shown.map(gigCard).join("")}</div>
        </div>`;
      }).join("")}`;
    // Stars stay: they are the visitor's list, not our guess about them.
    $("#fyClear").onclick = (ev) => { ev.preventDefault(); dropSignals(() => true); renderForYou(); };
    $("#allGigsHead").hidden = false;
  }


  function renderResults() {
    const r = select();
    $("#nShows").textContent = r.shows.length;
    $("#nArtists").textContent = r.nArtists;
    $("#nTracks").textContent = r.uris.length;
    $("#copyList").disabled = !r.uris.length;
    if (!r.shows.length) {
      $("#results").innerHTML = `<div class="empty">Nothing matches. Widen the window or tick more venues.</div>`;
    } else {
      let html = "", day = "";
      for (const e of r.shows) {
        if (e.date !== day) { day = e.date; html += `<div class="day">${fmtDate(e.date)}</div>`; }
        html += showCard(e, e.artists);
      }
      $("#results").innerHTML = html;
    }
    $("#savedBtn").textContent = `★ My shows${saved.size ? ` (${saved.size})` : ""}`;
    $("#savedBtn").setAttribute("aria-pressed", state.savedOnly);
    if (!r.shows.length && state.savedOnly) $("#results").innerHTML = `<div class="empty">No saved shows in this window. Tap ☆ on a show to save it.</div>`;
    const src = $("#srcLine");
    if (src) {
      const used = (state.data.sources?.length ? state.data.sources : ["songkick", "do604"]).filter((k) => SOURCE_NAMES[k]).sort((a, b) => (a === "songkick" ? -1 : b === "songkick" ? 1 : 0));
      src.innerHTML = "Listings from " + used.map((k) => `<a href="${SOURCE_NAMES[k][1]}" target="_blank" rel="noopener">${SOURCE_NAMES[k][0]}</a>`).join(" and ")
        + `, with times as they are in ${esc((state.data.city_name || "").split(",")[0] || "the city")}`;
    }
    const um = state.data.unmatched?.length || 0;
    $("#unmatched").textContent = um ? ` ${um} billed act${um === 1 ? "" : "s"} had no Spotify match and ${um === 1 ? "was" : "were"} left out.` : "";
    const pend = state.data.pending?.length || 0;
    const rf = $("#refreshed"); if (rf) rf.textContent = ` ${refreshedText()}.`;
    // One count on the page, and it is the one that matches the list (the stats row).
    $("#dataAge").textContent = pend ? `${pend} act${pend === 1 ? "" : "s"} still being matched to their tracks` : "";
  }
  // When the listings were last actually fetched (scraped_at), in the city's own time.
  // Not generated_at: that is re-stamped on every run, including runs where the scrape
  // failed and yesterday's listings were kept, which is how a stale page claimed to be fresh.
  function refreshedText() {
    const d = state.data || {};
    const at = new Date(d.scraped_at || d.generated_at);
    if (isNaN(at)) return "";
    const day = at.toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: d.timezone || undefined });
    const ageDays = (Date.now() - at.getTime()) / 864e5;
    return `Listings refreshed ${day}` + (ageDays > 3 ? " · the refresh is running behind" : "");
  }
  function renderReach() {
    const [lo, hi] = state.reach;
    $("#reachMin").value = lo; $("#reachMax").value = hi;
    const pct = (v) => 9 + (v / 4) * (($("#reachRange").clientWidth || 300) - 18);
    $("#reachFill").style.left = pct(lo) + "px"; $("#reachFill").style.width = Math.max(0, pct(hi) - pct(lo)) + "px";
    const counts = [0, 0, 0, 0, 0];
    for (const e of state.data.events.filter(srcOk)) for (const a of e.artists) counts[tierOf(a)]++;
    const inRange = counts.slice(lo, hi + 1).reduce((x, y) => x + y, 0);
    $("#reachLabel").innerHTML = lo === 0 && hi === 4 ? `All sizes · <b>${inRange}</b> acts`
      : `<b>${TIER_NAMES[lo]}</b>${lo !== hi ? ` to <b>${TIER_NAMES[hi]}</b>` : ""} · <b>${inRange}</b> of ${counts.reduce((x, y) => x + y, 0)} acts`;
  }
  function onReachInput() {
    let lo = +$("#reachMin").value, hi = +$("#reachMax").value;
    if (lo > hi) { if (this && this.id === "reachMin") hi = lo; else lo = hi; }
    state.reach = [lo, hi]; renderReach(); renderKnobs(); renderFilterSummary(); renderForYou(); renderResults(); writeHash();
  }
  $("#reachMin").addEventListener("input", onReachInput); $("#reachMax").addEventListener("input", onReachInput);
  window.addEventListener("resize", () => state.data && renderReach());
  function renderSources() { for (const b of document.querySelectorAll("[data-src]")) b.checked = state.sources.includes(b.dataset.src); }
  function renderAll() {
    renderSources(); renderKnobs(); renderVenues(); renderGenres(); renderReach();
    renderFilterSummary(); renderForYou(); renderResults(); writeHash();
  }
  /** One line on the collapsed filters module, so nothing is silently narrowing the list. */
  function renderFilterSummary() {
    const bits = [];
    if (state.venues) bits.push(`${state.venues.length} venue${state.venues.length === 1 ? "" : "s"}`);
    if (state.genres.length) bits.push(state.genres.slice(0, 3).join(", ") + (state.genres.length > 3 ? "…" : ""));
    if (state.headliners) bits.push("headliners only");
    if (state.reach[0] !== 0 || state.reach[1] !== 4) bits.push(reachLabel());
    $("#filterSummary").textContent = bits.length ? bits.join(" · ") : "all venues, all genres";
  }
  for (const b of document.querySelectorAll("[data-src]")) b.addEventListener("change", () => {
    state.sources = [...document.querySelectorAll("[data-src]")].filter((x) => x.checked).map((x) => x.dataset.src);
    renderVenues(); renderGenres(); renderReach(); renderForYou(); renderResults(); writeHash();
  });

  // ---------- docked player (lives outside #results so re-renders never interrupt playback) ----------
  const dock = { api: null, controller: null, ready: false, pendingUri: null };
  window.onSpotifyIframeApiReady = (IFrameAPI) => { dock.api = IFrameAPI; if (dock.pendingUri) dockPlay(dock.pendingUri); };
  (function loadIframeApi() {
    const sc = document.createElement("script"); sc.src = "https://open.spotify.com/embed/iframe-api/v1"; sc.async = true;
    sc.onerror = () => { dock.api = "failed"; if (dock.pendingUri) dockPlay(dock.pendingUri); };
    document.head.appendChild(sc);
  })();
  function dockPlay(uri) {
    const host = $("#dockPlayer");
    if (!dock.api) { dock.pendingUri = uri; return; }             // API still loading: play once it lands
    dock.pendingUri = null;
    if (dock.api === "failed") {                                 // fallback: plain embed (user presses play inside)
      host.innerHTML = `<iframe src="https://open.spotify.com/embed/track/${uri.split(":").pop()}?utm_source=generator&theme=0" width="100%" height="80" frameborder="0" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" title="Spotify player"></iframe>`;
      return;
    }
    if (dock.controller) { dock.controller.loadUri(uri); dock.controller.play(); return; }
    host.innerHTML = `<div id="dockEmbed"></div>`;
    dock.api.createController($("#dockEmbed"), { uri, width: "100%", height: 80, theme: "dark" }, (controller) => {
      dock.controller = controller;
      controller.addListener("ready", () => controller.play());
      controller.addListener("playback_update", (ev) => {
        // Reflect real player state on the ▶ buttons (paused inside the widget, track ended...)
        const isPaused = ev?.data?.isPaused, pos = ev?.data?.position, dur = ev?.data?.duration;
        if (isPaused && pos && dur && pos >= dur - 500) { playing = null; syncPlayButtons(); }
      });
    });
  }
  function syncPlayButtons() {
    for (const b of document.querySelectorAll("[data-play]")) {
      const on = !!playing && b.dataset.play === playing.trackId;
      b.classList.toggle("on", on);
      const ic = b.querySelector("i"); if (ic) ic.textContent = on ? "◼" : "▶";
    }
  }
  function showDock(artist, track) {
    $("#dock").hidden = false; document.body.classList.add("has-dock");
    $("#dockTitle").innerHTML = `<b>${esc(artist)}</b> <span>${esc(track)}</span>`;
  }
  function closeDock() {
    playing = null; syncPlayButtons();
    try { dock.controller?.pause(); } catch {}
    $("#dock").hidden = true; document.body.classList.remove("has-dock");
  }
  $("#dockClose").onclick = closeDock;

  /** One play path for the whole site: gig cards, For You cards and the
      rails go through this, so there is a single audio system. */
  function handlePlayClick(pb) {
    const id = pb.dataset.play;
    const poolKey = pb.dataset.pool;
    if (playing && playing.trackId === id) {                    // same track: pause/stop
      try { dock.controller?.pause(); } catch {}
      playing = null; syncPlayButtons(); return;
    }
    playing = { key: pb.dataset.key, trackId: id };
    showDock(pb.dataset.artist, pb.dataset.track);
    dockPlay(`spotify:track:${id}`);
    syncPlayButtons();
    const e = state.showByKey.get(pb.dataset.key);
    if (e && poolKey) logSignal("play", e, actOn(e, poolKey));
  }
  function handleSaveClick(sb) {
    // Toggle in place: no re-render, so nothing playing is interrupted.
    const k = sb.dataset.save;
    const on = !saved.has(k);
    if (on) saved.add(k); else saved.delete(k);
    store.set("gigamp:saved", [...saved]);
    for (const b of document.querySelectorAll(`[data-save="${CSS.escape(k)}"]`)) {
      b.classList.toggle("on", on); b.textContent = on ? "★" : "☆"; b.setAttribute("aria-pressed", on);
      b.title = on ? "Remove from my shows" : "Save to my shows";
      b.closest(".show,.rec")?.classList.toggle("saved", on);
    }
    $("#savedBtn").textContent = `★ My shows${saved.size ? ` (${saved.size})` : ""}`;
    // Starring is the clearest thing a visitor tells us. It is logged now; the rails pick
    // it up on the next render rather than rearranging under the hand that just tapped.
    const e = state.showByKey.get(k);
    if (on && e && leadOf(e)) logSignal("star", e, leadOf(e));
    if (!on) dropSignals((s) => s.t === "star" && s.s === k);
  }
  function delegate(root) {
    root.addEventListener("click", (e) => {
      const pb = e.target.closest("[data-play]"); if (pb) return handlePlayClick(pb);
      const sb = e.target.closest("[data-save]");
      if (sb) { handleSaveClick(sb); if (state.savedOnly) renderResults(); return; }
      const mb = e.target.closest("[data-more]");
      if (mb) {
        const k = mb.dataset.more;
        if (state.railOpen.has(k)) state.railOpen.delete(k); else state.railOpen.add(k);
        renderForYou(); return;
      }
      const card = e.target.closest(".show"), show = card && state.showByKey.get(card.dataset.key);
      const bl = e.target.closest("[data-bill]");
      if (bl) {
        if (show && leadOf(show)) logSignal("expand", show, leadOf(show));
        state.billOpen.add(bl.dataset.bill); renderForYou(); return;
      }
      if (!show) return;
      // Links are left to open normally; we only note that they were followed.
      const tk = e.target.closest("[data-ticket]");
      if (tk) return void logSignal("ticket", show, actOn(show, tk.dataset.ticket));
      const who = e.target.closest(".who a");
      if (who) logSignal("expand", show, actOn(show, who.closest(".artist")?.dataset.artistId));
    });
  }
  delegate($("#results")); delegate($("#forYou"));
  $("#savedBtn").onclick = () => { state.savedOnly = !state.savedOnly; renderResults(); };
  // Remember a manual collapse of For You so a re-render does not reopen it.
  // Collapsing the whole personalised block is remembered, so someone who only wants
  // the listings gets them straight away on every visit.
  window.matchMedia("(max-width:560px)").addEventListener("change", applyFaceState);
  for (const id of ["personalModule", "advancedModule", "facePanel"]) {
    $("#" + id).addEventListener("toggle", (e) => {
      if (state.applyingUi) return;
      if (id === "facePanel" && !NARROW()) return;      // desktop has no collapsed state to remember
      const ui = store.get(UI_KEY, {});
      ui[id] = e.target.open;
      store.set(UI_KEY, ui);
    });
  }

  // ---------- events ----------
  $("#city").addEventListener("change", async (e) => { state.city = e.target.value; state.genres = []; await loadCity(); state.venues = defaultVenues(); buildPool(); renderAll(); });
  $("#venues").addEventListener("change", () => {
    const boxes = [...$("#venues").querySelectorAll("input")];
    const on = boxes.filter((b) => b.checked).map((b) => b.dataset.v);
    state.venues = on.length === boxes.length ? null : on;
    renderFilterSummary(); renderResults(); writeHash();
  });
  $("#vAll").onclick = () => { state.venues = null; renderVenues(); renderFilterSummary(); renderResults(); writeHash(); };
  $("#vNone").onclick = () => { state.venues = []; renderVenues(); renderFilterSummary(); renderResults(); writeHash(); };
  $("#vSmall").onclick = () => { state.venues = [...new Set(state.data.events.map((e) => e.venue))].filter((v) => v && !isBigRoom(v)); renderVenues(); renderFilterSummary(); renderResults(); writeHash(); };
  $("#genres").addEventListener("click", (e) => {
    const b = e.target.closest(".chip"); if (!b) return;
    const g = b.dataset.g; const i = state.genres.indexOf(g);
    if (i >= 0) state.genres.splice(i, 1); else state.genres.push(g);
    renderGenres(); renderFilterSummary(); renderResults(); writeHash();
  });
  $("#gClear").onclick = () => { state.genres = []; renderGenres(); renderFilterSummary(); renderResults(); writeHash(); };
  // Ticking every genre is the same result as ticking none, but it is the starting
  // point for "everything except these two", which is what people actually want.
  $("#gAll").onclick = () => {
    state.genres = [...$("#genres").querySelectorAll(".chip")].map((b) => b.dataset.g);
    renderGenres(); renderFilterSummary(); renderResults(); writeHash();
  };
  $("#headliners").addEventListener("change", (e) => { state.headliners = e.target.checked; renderFilterSummary(); renderResults(); writeHash(); });
  $("#share").onclick = async () => {
    writeHash();
    try { await navigator.clipboard.writeText(location.href); status("Link copied. Anyone opening it sees this city and these filters."); }
    catch { status(`Share this link: ${location.href}`); }
  };
  // Playlist handoff without any sign-in: the track list goes to the clipboard,
  // ready to paste into a Spotify (or anything else) search / import box.
  /* Spotify has no "paste a tracklist" import, so the old Artist - Track text did
     nothing on the Spotify side. What its desktop app and web player DO accept is a
     paste of track URLs straight into a playlist (mechanism 1 in the export plan),
     and we already hold a Spotify track id for every song. The plain list stays as a
     second option, because that is the format Soundiiz and TuneMyMusic take. */
  function exportTracks() {
    const r = select();
    const urls = [], text = [], seenId = new Set(), seenLine = new Set();
    for (const sh of r.shows) for (const a of sh.artists) for (const t of a.tracks) {
      if (t.id && !seenId.has(t.id)) { seenId.add(t.id); urls.push(`https://open.spotify.com/track/${t.id}`); }
      const line = `${a.name} - ${t.name}`;
      if (!seenLine.has(line)) { seenLine.add(line); text.push(line); }
    }
    return { urls, text };
  }
  async function copyOut(what) {
    const { urls, text } = exportTracks();
    const payload = what === "text" ? text : urls;
    if (!payload.length) return;
    try { await navigator.clipboard.writeText(payload.join("\n")); }
    catch { return status("Copy failed — your browser blocked clipboard access.", true); }
    if (what === "text") {
      status(`${payload.length} tracks copied as a plain list. Paste it into Soundiiz or TuneMyMusic to build the playlist on any service.`);
      return;
    }
    status(NARROW()
      ? `${payload.length} Spotify links copied. The Spotify phone app can't paste a list — open this on a computer, or use <button class="linkish" data-copy="text">the plain list</button> with a transfer service.`
      : `${payload.length} Spotify links copied. In Spotify (desktop app or web player) open a playlist, click the empty space below the tracks, and paste. <button class="linkish" data-copy="text">Need a plain list instead?</button>`);
  }
  $("#copyList").onclick = () => copyOut("spotify");
  $("#status").addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]"); if (b) copyOut(b.dataset.copy);
  });

  // ---------- data ----------
  async function loadIndex() {
    const r = await fetch("data/index.json", { cache: "no-cache" });
    if (!r.ok) throw new Error("No data yet. Run the refresh workflow once.");
    state.index = await r.json();
    if (!state.city || !state.index.cities.some((c) => c.slug === state.city)) state.city = CFG.defaultCity || state.index.cities[0]?.slug;
  }
  async function loadCity() {
    const r = await fetch(`data/${state.city}.json`, { cache: "no-cache" });
    if (!r.ok) throw new Error(`No data for ${state.city}`);
    state.data = await r.json();
  }

  // ---------- utils ----------
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const fmtDate = (iso) => new Date(iso + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const timeOf = (start) => { const m = /T(\d{2}):(\d{2})/.exec(start || ""); if (!m) return ""; const h = +m[1]; return ` · ${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? "am" : "pm"}`; };
  function status(msg, err) { const el = $("#status"); el.innerHTML = msg; el.className = "status" + (err ? " err" : ""); }

  // ---------- boot ----------
  (async () => {
    try {
      // Old Spotify callback links may still carry ?code= / ?error=; drop them.
      if (/[?&](code|error)=/.test(location.search)) history.replaceState(null, "", location.pathname + location.hash);
      anonId();

      if (!location.hash) { try { const s = localStorage.getItem("gigamp:sel"); if (s) history.replaceState(null, "", s); } catch {} }
      readHash();
      await Promise.all([loadIndex(), loadVocab()]); await loadCity();
      applyVenueAsk();
      buildPool();
      migrateOldProfile();                     // needs the city data to resolve old stars
      recomputeProfile();
      store.set(ROT_KEY, (store.get(ROT_KEY, 0) + 1) % 997);   // next visit leads with a different act
      renderAll();
    } catch (e) { status(esc(e.message), true); console.error("GigAmp failed to start:", e); }
  })();
  window.addEventListener("error", (ev) => { const el = $("#status"); if (el && !el.textContent) { el.textContent = "Something broke on this page: " + (ev.message || "unknown error") + ". Try a hard refresh (Cmd+Shift+R)."; el.className = "status err"; } });

  // Exposed for the node test harness in tests/. No behaviour depends on it.
  window.__gigamp = { FY, state, get signals() { return signals; }, get profile() { return profile; },
    logSignal, dropSignals, recomputeProfile, artistScore, recommendCandidates, renderForYou };
})();
