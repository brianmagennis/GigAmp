/* Drives the real For You ranking through several simulated visitors and checks the
   properties the design depends on: what someone went for decides what leads, a
   ticket click outweighs a star outweighs a play outweighs an opened bill, recent
   behaviour beats old behaviour, a venue and a shared bill each pull a gig up, and
   below three signals there is nothing at all. No clicks here: signals are written
   straight into the engine, so this isolates the scoring from the page.
   Run: python3 tests/make_fixture.py && node tests/selector_test.mjs */
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json" };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split("?")[0]);
  const p = path.join(DOCS, rel === "/" ? "index.html" : rel);
  if (!p.startsWith(DOCS) || !fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}/`;

let failures = 0, checks = 0;
const ok = (cond, label, extra = "") => {
  checks++;
  if (cond) console.log(`  PASS  ${label}${extra ? " — " + extra : ""}`);
  else { failures++; console.log(`  FAIL  ${label}${extra ? " — " + extra : ""}`); }
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
await ctx.route("**open.spotify.com/**", (r) => r.abort());
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });

/** Reset, apply a list of [type, headliner name, daysAgo] signals, and report what For You does. */
const visitor = (script) => page.evaluate((script) => {
  const g = window.__gigamp, s = g.state;
  g.dropSignals(() => true);
  const used = [];
  for (const [type, name, daysAgo = 0] of script) {
    const e = s.data.events.find((x) => x.artists[0].name === name);
    if (!e) throw new Error("fixture has no show headlined by " + name);
    g.logSignal(type, e, e.artists[0], Date.now() - daysAgo * 864e5);
    used.push(e.artists[0].spotify_id);
  }
  g.renderForYou();
  const cands = g.recommendCandidates().filter((c) => !used.includes(c.lead.key));
  const top = cands.slice(0, 8);
  const count = (re) => top.filter((c) => c.lead.genres.some((x) => re.test(x))).length;
  return {
    visible: !document.querySelector("#personalModule").hidden,
    rails: [...document.querySelectorAll("#forYou .rail")].map((r) => r.dataset.rail),
    top: top.map((c) => c.lead.name), topGenres: top.map((c) => c.lead.genres),
    punk: count(/punk|garage|hardcore/), dance: count(/house|techno|electronic/), roots: count(/country|americana|folk/),
    meanTier: top.reduce((n, c) => n + c.lead.tier, 0) / Math.max(1, top.length),
    weights: Object.fromEntries(used.map((k, i) => [script[i][1], g.profile.artist[k]])),
    venues: g.profile.venue, tier: g.profile.tier, n: g.signals.length,
    score: Object.fromEntries(cands.map((c) => [c.e.id, c.score])),
    cands: cands.map((c) => ({ id: c.e.id, lead: c.lead.name, key: c.lead.key, venue: c.e.venue_id, score: c.score })),
  };
}, script);

console.log("\n1. Nothing below three signals");
let v = await visitor([]);
ok(!v.visible && v.n === 0, "no signals, no For You");
v = await visitor([["star", "Dumb"], ["play", "Necking"]]);
ok(!v.visible && v.n === 2, "two signals, still nothing");
v = await visitor([["star", "Dumb"], ["play", "Necking"], ["expand", "Bratboy"]]);
ok(v.visible && v.rails.length > 0, "three signals, For You appears", v.rails.join(", "));

console.log("\n2. What they went for decides what leads");
const punk = await visitor([["ticket", "Dumb"], ["star", "Necking"], ["play", "Bratboy"], ["play", "Amyl and the Sniffers"]]);
const dance = await visitor([["ticket", "Yu Su"], ["star", "Ishome"], ["play", "Peggy Gou"], ["play", "Overmono"]]);
const roots = await visitor([["ticket", "Sierra Ferrell"], ["star", "Sturgill Simpson"], ["play", "Zach Bryan"], ["play", "Big Thief"]]);
console.log("  punk visitor:  ", punk.top.slice(0, 5).join(", "));
console.log("  dance visitor: ", dance.top.slice(0, 5).join(", "));
console.log("  roots visitor: ", roots.top.slice(0, 5).join(", "));
ok(punk.punk >= 5 && punk.punk > punk.dance && punk.punk > punk.roots, "a punk visitor's top eight are mostly punk", `${punk.punk}/8`);
ok(dance.dance >= 5 && dance.dance > dance.punk && dance.dance > dance.roots, "a dance visitor's are mostly electronic", `${dance.dance}/8`);
ok(roots.roots >= 5 && roots.roots > roots.punk && roots.roots > roots.dance, "a roots visitor's are mostly country and folk", `${roots.roots}/8`);
const overlap = punk.top.filter((n) => dance.top.includes(n) || roots.top.includes(n)).length;
ok(overlap <= 2, "three visitors get three different lists", `${overlap} shared names`);
ok([punk, dance, roots].every((x) => x.rails.includes("because")), "each gets a Because you liked rail");

console.log("\n3. Signal weights");
v = await visitor([["ticket", "Dumb"], ["star", "Necking"], ["play", "Bratboy"], ["expand", "Wine Lips"]]);
const w = v.weights;
ok(w["Dumb"] > w["Necking"] && w["Necking"] > w["Bratboy"] && w["Bratboy"] > w["Wine Lips"],
  "ticket > star > play > expand", Object.entries(w).map(([k, x]) => `${k} ${x.toFixed(2)}`).join(", "));
ok(Object.keys(v.venues).length === 2, "only the ticket and the star make a venue somewhere they go");

console.log("\n4. Recent beats old");
v = await visitor([["star", "Yu Su", 120], ["star", "Ishome", 120], ["star", "Peggy Gou", 120], ["play", "Dumb"], ["play", "Necking"], ["play", "Bratboy"]]);
ok(v.punk > v.dance, "three plays this week outrank three stars from four months ago", `punk ${v.punk}/8, electronic ${v.dance}/8`);
v = await visitor([["star", "Yu Su"], ["star", "Ishome"], ["star", "Peggy Gou"], ["play", "Dumb"], ["play", "Necking"], ["play", "Bratboy"]]);
ok(v.dance > v.punk, "with everything recent, the stars win", `electronic ${v.dance}/8, punk ${v.punk}/8`);

console.log("\n5. Audience size");
const small = await visitor([["star", "Dumb"], ["star", "Sightlines"], ["star", "Kimmortal"], ["star", "Devours"]]);
const big = await visitor([["star", "Dua Lipa"], ["star", "Arctic Monkeys"], ["star", "Kendrick Lamar"], ["star", "Sleep Token"]]);
ok(small.tier < 1.5 && big.tier > 3.5, "the profile learns the size of act they go for", `${small.tier.toFixed(1)} vs ${big.tier.toFixed(1)}`);
ok(small.meanTier < big.meanTier, "and their lists lean small and big respectively", `${small.meanTier.toFixed(2)} vs ${big.meanTier.toFixed(2)}`);

console.log("\n6. Venue and shared bill each pull a gig up");
const baseV = await visitor([["play", "Dumb"], ["play", "Necking"], ["play", "Bratboy"]]);
const withRoom = await visitor([["play", "Dumb"], ["play", "Necking"], ["ticket", "Bratboy"]]);
const room = Object.keys(withRoom.venues)[0];
const atRoom = withRoom.cands.filter((c) => c.venue === room);
ok(atRoom.length > 0 && atRoom.every((c) => c.score > baseV.score[c.id] + 0.15), "every other gig in a room they bought for scores higher than before",
  `${atRoom.length} gigs at ${room}`);
ok(withRoom.rails.includes("venues") && !baseV.rails.includes("venues"), "and the venues rail only exists once there is such a room");
const bill = await page.evaluate(() => {
  const g = window.__gigamp, s = g.state;
  // A two-act bill whose support also headlines elsewhere in the window.
  for (const e of s.data.events) {
    if (e.artists.length < 2) continue;
    const mate = e.artists[1].spotify_id;
    const other = g.recommendCandidates().find((c) => c.lead.key === mate && c.e.id !== e.id);
    if (!other) continue;
    g.dropSignals(() => true);
    const filler = s.data.events.filter((x) => x.artists.length === 1 && x.artists[0].spotify_id !== mate && x.venue_id !== other.e.venue_id).slice(0, 2);
    for (const f of filler) g.logSignal("play", f, f.artists[0]);
    g.logSignal("play", e, e.artists[0]);
    const p = s.poolByKey.get(mate);
    const after = g.artistScore(p, other.e), isMate = !!g.profile.billmates[mate];
    // Same profile with only the bill link taken away, so nothing else is being measured.
    delete g.profile.billmates[mate];
    const before = g.artistScore(p, other.e);
    g.recomputeProfile();
    return { before, after, lead: e.artists[0].name, mate: e.artists[1].name, isMate };
  }
  return null;
});
ok(bill && bill.isMate && bill.after > bill.before, "liking a headliner lifts the act that shared its bill",
  bill ? `${bill.mate} (with ${bill.lead}): ${bill.before.toFixed(2)} -> ${bill.after.toFixed(2)}` : "no such bill in fixture");

console.log("\n7. Rails never repeat an act");
for (const [label, x] of [["punk", punk], ["dance", dance], ["roots", roots]]) {
  await visitor(label === "punk" ? [["ticket", "Dumb"], ["star", "Necking"], ["play", "Bratboy"]]
    : label === "dance" ? [["ticket", "Yu Su"], ["star", "Ishome"], ["play", "Peggy Gou"]]
    : [["ticket", "Sierra Ferrell"], ["star", "Sturgill Simpson"], ["play", "Zach Bryan"]]);
  await page.evaluate(() => { for (const b of document.querySelectorAll("#forYou [data-more]")) b.click(); });
  const names = await page.evaluate(() => [...document.querySelectorAll("#forYou .show")].map((c) => c.querySelector(".artist .who a").textContent));
  ok(names.length >= 3 && new Set(names).size === names.length, `${label}: every card across the opened rails is a different act`, `${names.length} cards`);
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (errors.length) { console.log("page errors:\n  " + errors.join("\n  ")); failures += errors.length; }
await browser.close();
server.close();
process.exit(failures ? 1 : 0);
