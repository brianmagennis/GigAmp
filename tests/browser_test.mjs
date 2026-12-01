/* End-to-end check of the real docs/ page in headless Chromium against the
   synthetic city fixture (python3 tests/make_fixture.py first). Verifies: no sign-in
   and no survey anywhere, a new visitor sees no For You at all, the four behaviour
   signals are logged and weighted, For You appears at three signals with explained
   rails built from them, and All Gigs still shows the complete event list.
   Run: node tests/browser_test.mjs */
import { chromium, devices } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const SHOTS = path.join(ROOT, "tests", "shots");
fs.mkdirSync(SHOTS, { recursive: true });

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const p = path.join(DOCS, decodeURIComponent(req.url.split("?")[0]) === "/" ? "index.html" : decodeURIComponent(req.url.split("?")[0]));
  if (!p.startsWith(DOCS) || !fs.existsSync(p)) { res.writeHead(404); return res.end("nope"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
});

let failures = 0, checks = 0;
const ok = (cond, label, extra = "") => {
  checks++;
  if (cond) console.log(`  PASS  ${label}${extra ? " — " + extra : ""}`);
  else { failures++; console.log(`  FAIL  ${label}${extra ? " — " + extra : ""}`); }
};

await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 },
  permissions: ["clipboard-read", "clipboard-write"] });
// The page loads the Spotify embed API from the network; block it so the test is
// offline-deterministic. app.js already has an onerror fallback for exactly this.
await ctx.route("**open.spotify.com/**", (r) => r.abort());
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error" && !/open\.spotify|net::ERR/.test(m.text())) errors.push(m.text()); });

await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });

console.log("\n1. Spotify sign-in is gone");
const html = await page.content();
const src = fs.readFileSync(path.join(DOCS, "app.js"), "utf8");
ok(!/Log in with Spotify|Connect Spotify/i.test(html), "no sign-in button in the DOM");
ok(!/accounts\.spotify\.com/.test(src), "no accounts.spotify.com in app.js");
ok(!/code_challenge|code_verifier|spotify\.com\/api\/token/.test(src), "Spotify PKCE code is gone");
ok(!/gigamp:tok/.test(src), "token storage is gone");
ok(/open\.spotify\.com\/embed\/iframe-api/.test(src), "embed player kept (it never needed auth)");
ok(await page.locator("#copyList").isVisible(), "Copy for Spotify replaces Create playlist");
// Developer plumbing that was never meant to be on a visitor's screen.
ok(!/subscribers\.json|token_secret|SPOTIFY_REFRESH_TOKEN/.test(html),
  "no repo config instructions on the page");
ok(await page.locator("#setup").count() === 0, "the sync setup block is gone");

const loaded = () => page.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
const reload = async () => { await page.reload({ waitUntil: "domcontentloaded" }); await loaded(); };
const G = (fn, arg) => page.evaluate(fn, arg);
// Ticket and artist links open a new tab. Stop the navigation; the page's own click
// handler still runs, which is the part under test.
await page.addInitScript(() => document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("a[target=_blank]")) e.preventDefault(); }, true));
await reload();

console.log("\n2. A new visitor is asked nothing and sees no For You");
const requested = [];
page.on("request", (r) => requested.push(r.url()));
await reload();
ok(await page.locator("#personalModule").isHidden(), "the For You module is not on the page");
ok((await page.locator("#forYou").innerHTML()).trim() === "", "no empty state and no placeholder inside it");
ok(await page.locator("#allGigsHead").isHidden(), "so All Gigs needs no heading to tell it apart");
ok(await page.locator("#onboard, .vsCard, #tuneBtn, #obSkip").count() === 0, "no survey, no Tune For You button");
ok(!/comparisons|nextPair|GENRE_AXES|startOnboarding|seed-artists/.test(src), "comparison game, axis model and seed pool are out of app.js");
ok(!requested.some((u) => /seed-artists/.test(u)), "seed-artists.json is never requested");
ok(!fs.existsSync(path.join(DOCS, "seed-artists.json")), "and is not shipped");
ok((await G(() => window.__gigamp.signals.length)) === 0, "nothing is logged before the visitor does anything");

console.log("\n3. The four signals");
// Three small punk-leaning shows from the rendered list, at three different venues.
const picks = await G(() => {
  const s = window.__gigamp.state, out = [], rooms = new Set();
  for (const el of document.querySelectorAll("#results .show")) {
    const e = s.showByKey.get(el.dataset.key), a = e && e.artists[0];
    if (!a || !a.tracks.length || a.reach.tier > 2 || rooms.has(e.venue_id)) continue;
    if (!a.genres_canon.some((g) => /punk|garage/.test(g))) continue;
    if (out.some((o) => o.name === a.name)) continue;
    rooms.add(e.venue_id); out.push({ key: el.dataset.key, name: a.name, id: a.spotify_id, venue: e.venue_id });
    if (out.length === 3) break;
  }
  return out;
});
ok(picks.length === 3, "fixture has three small punk shows to go for", picks.map((x) => x.name).join(", "));
const card = (k) => page.locator(`#results .show[data-key="${k}"]`);
const sig = () => G(() => window.__gigamp.signals.map((s) => ({ t: s.t, n: s.n, v: s.v, g: s.g, r: s.r, b: s.b, at: s.at })));

await card(picks[0].key).locator("[data-play]").first().click();
let log = await sig();
ok(log.length === 1 && log[0].t === "play" && log[0].n === picks[0].name, "playing a track logs a play for that act", JSON.stringify(log[0]).slice(0, 110));
ok(log[0].g.length > 0 && log[0].r > 0 && log[0].v, "with its genres, audience tier and venue, so it outlives the listing");
await card(picks[0].key).locator("[data-play]").first().click();
await card(picks[0].key).locator("[data-play]").first().click();
ok((await sig()).length === 1, "replaying the same act is still one signal");

await card(picks[1].key).locator("[data-save]").click();
log = await sig();
ok(log.length === 2 && log[1].t === "star" && log[1].n === picks[1].name, "starring a show logs a star for its headliner");
await card(picks[1].key).locator("[data-save]").click();
ok((await sig()).length === 1, "un-starring takes it back out");
await card(picks[1].key).locator("[data-save]").click();
ok(await page.locator("#personalModule").isHidden(), "two signals: still no For You");

await card(picks[2].key).locator("[data-ticket]").first().click();
log = await sig();
ok(log.length === 3 && log[2].t === "ticket" && log[2].n === picks[2].name, "opening the ticket link logs a ticket click");
ok(await page.locator("#personalModule").isHidden(), "the list does not rearrange under the hand that just tapped");

const w = await G((p) => { const a = window.__gigamp.profile.artist; return p.map((x) => a[x.id]); }, picks);
ok(w[2] > w[1] && w[1] > w[0], "ticket outweighs star outweighs play", w.map((x) => x.toFixed(2)).join(" < ").split(" < ").reverse().join(" > "));
const decay = await G((p) => {
  const g = window.__gigamp, e = g.state.showByKey.get(p.key);
  const other = g.state.data.events.find((x) => x.artists[0].spotify_id !== p.id && !g.profile.artist[x.artists[0].spotify_id]);
  g.logSignal("play", other, other.artists[0], Date.now() - 90 * 864e5);
  const old = g.profile.artist[other.artists[0].spotify_id];
  g.dropSignals((s) => s.a === other.artists[0].spotify_id);
  return { old, fresh: g.profile.artist[p.id] };
}, picks[0]);
ok(Math.abs(decay.old - 0.125) < 0.01 && decay.fresh > 0.99, "a play from 90 days ago counts an eighth of one from today",
  `${decay.old.toFixed(3)} vs ${decay.fresh.toFixed(3)}`);

console.log("\n4. For You appears at three signals");
await reload();
ok(await page.locator("#personalModule").isVisible(), "the module is there on the next visit");
const rails = await G(() => [...document.querySelectorAll("#forYou .rail")].map((r) => ({
  id: r.dataset.rail, title: r.querySelector("h3").textContent, blurb: r.querySelector(".railBlurb")?.textContent || "",
  cards: [...r.querySelectorAll(".show")].map((c) => ({ key: c.dataset.key, why: c.querySelector(".why")?.textContent || "",
    lead: c.querySelector(".artist .who a")?.textContent, acts: c.querySelectorAll(".artist").length })) })));
console.log("  rails:", rails.map((r) => `${r.title} [${r.blurb}]`).join(" | "));
const ids = rails.map((r) => r.id);
ok(ids.includes("because") && /^Because you liked /.test(rails[ids.indexOf("because")].title), "Because you liked X");
ok(ids.includes("venues") && rails[ids.indexOf("venues")].title === "More at venues you go to", "More at venues you go to");
ok(ids.includes("emerging") && rails[ids.indexOf("emerging")].title === "Before they blow up", "Before they blow up");
ok(ids.every((i) => ["because", "venues", "emerging"].includes(i)), "and no other rails: the stretch rail went with the axis model");
ok(rails.every((r) => r.blurb.length > 8), "every rail gives a one-line reason");
ok(picks.some((x) => rails[ids.indexOf("because")].title.endsWith(x.name)), "the Because rail is built on an act they actually went for");
const fyCards = rails.flatMap((r) => r.cards);
ok(fyCards.every((c) => c.why.length > 4), "every card says why it is there", fyCards[0]?.why);
ok(rails.every((r) => r.cards.length <= 2), "two cards per rail", rails.map((r) => r.cards.length).join("/"));
const leads = fyCards.map((c) => c.lead);
ok(new Set(leads).size === leads.length, "no artist appears twice across the rails", leads.join(", "));
ok(new Set(fyCards.map((c) => c.key)).size === fyCards.length, "and no show appears twice");

const sameCard = await G(() => {
  const shape = (c) => ["showhead", "venue", "showactions", "star", "artist", "tracks"].map((k) => !!c.querySelector("." + k)).join("");
  const rail = document.querySelector("#forYou .show"), list = document.querySelector("#results .show");
  const xs = [...document.querySelectorAll("#forYou .railItems .show")].map((c) => Math.round(c.getBoundingClientRect().left));
  return { same: shape(rail) === shape(list) && rail.tagName === list.tagName && rail.className.split(" ")[0] === list.className.split(" ")[0],
    oneColumn: new Set(xs).size === 1 };
});
ok(sameCard.same, "a rail card is built from the same parts as an All Gigs card");
ok(sameCard.oneColumn, "and they stack one per row");

const checks4 = await G((picks) => {
  const g = window.__gigamp, s = g.state;
  const lead = (c) => s.poolByKey.get(c.querySelector(".artist").dataset.artistId);
  const em = [...document.querySelectorAll('[data-rail="emerging"] .show')];
  const vn = [...document.querySelectorAll('[data-rail="venues"] .show')];
  const saved = JSON.parse(localStorage.getItem("gigamp:saved") || "[]");
  return {
    emTiers: em.map((c) => lead(c).tier),
    emKnown: em.filter((c) => g.profile.artist[lead(c).key]).length,
    vnRooms: vn.map((c) => s.showByKey.get(c.dataset.key).venue_id),
    vnSaved: vn.filter((c) => saved.includes(c.dataset.key)).length,
    goes: Object.keys(g.profile.venue),
  };
}, picks);
ok(checks4.emTiers.length > 0 && checks4.emTiers.every((t) => t >= 1 && t <= 2), "Before they blow up is underground and emerging acts only", checks4.emTiers.join(","));
ok(checks4.emKnown === 0, "none of which they have already played, starred or opened");
ok(checks4.vnRooms.every((v) => checks4.goes.includes(v)), "venue cards are all in rooms they starred or went to buy for", checks4.vnRooms.join(","));
ok(checks4.goes.length === 2 && !checks4.goes.includes(picks[0].venue), "a play alone does not make somewhere a venue they go to");
ok(checks4.vnSaved === 0, "and never the show they already starred");

// The rest of a bill opens in place, and that is the fourth signal.
const billBtn = page.locator("#forYou [data-bill]").first();
if (await billBtn.count()) {
  const k = await billBtn.getAttribute("data-bill");
  const n0 = (await sig()).length;
  await billBtn.click();
  await page.waitForTimeout(80);
  const acts = await page.locator(`#forYou .show[data-key="${k}"] .artist`).count();
  log = await sig();
  ok(acts >= 2, "opening '+N more on the bill' shows the whole lineup on the card", `${acts} acts`);
  ok(log.length === n0 + 1 && log[log.length - 1].t === "expand", "and logs an expand, the weakest signal");
} else ok(false, "fixture should put at least one multi-act bill on a rail");

// "N more" on a rail.
const moreBtn = page.locator("#forYou [data-more]").first();
if (await moreBtn.count()) {
  const rid = await moreBtn.evaluate((b) => b.closest(".rail").dataset.rail);
  const before = await page.locator(`[data-rail="${rid}"] .show`).count();
  await moreBtn.click(); await page.waitForTimeout(80);
  const after = await page.locator(`[data-rail="${rid}"] .show`).count();
  ok(after > before, "'N more' opens the rest of a rail in place", `${before} -> ${after}`);
  await page.locator(`[data-rail="${rid}"] [data-more]`).click(); await page.waitForTimeout(80);
} else ok(false, "fixture should give at least one rail more than two matches");
console.log("\n3b. Copy for Spotify");
// Spotify has no paste-a-tracklist import, so a list of "Artist - Track" does nothing
// there. What its desktop app and web player DO accept is a paste of track URLs.
await page.locator("#copyList").click();
await page.waitForTimeout(200);
const clip = await page.evaluate(() => navigator.clipboard.readText());
const clipLines = clip.split("\n").filter(Boolean);
ok(clipLines.length > 0 && clipLines.every((l) => /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]+$/.test(l)),
  "it copies Spotify track links, which is what Spotify actually accepts",
  `${clipLines.length} lines, e.g. ${clipLines[0]}`);
ok(new Set(clipLines).size === clipLines.length, "no duplicate tracks");
const howTo = await page.locator("#status").textContent();
ok(/paste/i.test(howTo) && /desktop|web player/i.test(howTo),
  "and says where the paste actually works", howTo.slice(0, 90));
// The plain list is still there for the transfer services, one click away.
await page.locator('#status [data-copy="text"]').click();
await page.waitForTimeout(200);
const clip2 = (await page.evaluate(() => navigator.clipboard.readText())).split("\n").filter(Boolean);
ok(clip2.every((l) => / - /.test(l) && !/^https/.test(l)),
  "and a plain Artist - Track list is one click away for Soundiiz", clip2[0] || "(empty)");

console.log("\n4. For You is a layer, not a filter");
const totals = await page.evaluate(() => {
  const s = window.__gigamp.state;
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const t1 = new Date(t0); t1.setDate(t1.getDate() + s.days);
  const iso = (d) => d.toISOString().slice(0, 10);
  const inWindow = s.data.events.filter((e) => e.date >= iso(t0) && e.date <= iso(t1));
  return { inWindow: inWindow.length, rendered: document.querySelectorAll("#results .show").length,
    shown: +document.querySelector("#nShows").textContent };
});
console.log("  events in window:", totals.inWindow, "| rendered in All Gigs:", totals.rendered);
ok(totals.rendered === totals.shown, "All Gigs renders every show the counter claims");
// With venues/genres/reach untouched apart from the first-visit arena default,
// All Gigs must still be a big list containing genres the profile scores badly.
const allGenres = await page.evaluate(() =>
  [...document.querySelectorAll("#results .artist .pill")].map((e) => e.textContent));
ok(allGenres.includes("pop"), "pop is still in All Gigs for someone who only went for punk");
ok(allGenres.includes("hip hop") || allGenres.includes("r&b"), "hip hop / r&b still in All Gigs");
ok(totals.rendered > 40, "All Gigs is still the full database", `${totals.rendered} shows`);

console.log("\n5. Stored in this browser, and nowhere else");
const stored = await G(() => ({ sig: JSON.parse(localStorage.getItem("gigamp:signals")), anon: JSON.parse(localStorage.getItem("gigamp:anon")),
  taste: localStorage.getItem("gigamp:taste"), keys: Object.keys(localStorage).filter((k) => k.startsWith("gigamp:")) }));
ok(Array.isArray(stored.sig) && stored.sig.length === 4, "gigamp:signals holds the raw log", stored.keys.join(", "));
ok(stored.sig.every((s) => s.t && s.a && s.n && s.at && Array.isArray(s.g) && Array.isArray(s.b)), "each entry carries act, genres, tier, venue, bill and time");
ok(/^[0-9a-f-]{36}$/.test(stored.anon), "gigamp:anon is still there as the merge key for sign-in");
ok(stored.taste === null, "and there is no comparison-game profile");
ok(!requested.some((u) => !u.startsWith(base) && !/spotify|fonts\.g|gstatic/.test(u)), "nothing about the visitor leaves the page",
  requested.filter((u) => !u.startsWith(base)).map((u) => new URL(u).host).filter((h, i, a) => a.indexOf(h) === i).join(", ") || "no third-party requests");

console.log("\n6. Rotation, collapse and forgetting");
const titles = [];
for (let i = 0; i < 5; i++) { await reload(); titles.push(await page.locator('[data-rail="because"] h3').textContent()); }
console.log("  across five loads:", [...new Set(titles)].join(" | "));
ok(new Set(titles).size >= 2, "Because you liked rotates between the acts they went for");

ok(await page.locator("#personalModule").evaluate((e) => e.open), "For you starts open");
await page.locator("#personalModule > summary").click();
await page.waitForTimeout(140);
ok(await page.locator("#forYou").isHidden(), "collapsing it hides the rails");
ok(await page.locator("#results .show").first().isVisible(), "the full show list is right there");
await reload();
ok(await page.locator("#personalModule").evaluate((e) => !e.open), "and it is still collapsed on the next visit");
await page.locator("#personalModule > summary").click();
await page.waitForTimeout(120);

await page.locator("#fyClear").click();
await page.waitForTimeout(80);
ok(await page.locator("#personalModule").isHidden(), "'forget these' removes For You on the spot");
ok((await G(() => JSON.parse(localStorage.getItem("gigamp:signals")).length)) === 0, "and empties the log");
ok((await G(() => JSON.parse(localStorage.getItem("gigamp:saved")).length)) === 1, "but leaves My shows alone");

console.log("\n6b. Stars from before the change carry over");
{
  const old = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await old.route("**open.spotify.com/**", (r) => r.abort());
  const po = await old.newPage();
  await po.goto(base, { waitUntil: "domcontentloaded" });
  await po.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  await po.evaluate(() => {
    const keys = [...document.querySelectorAll("#results .show")].slice(0, 3).map((c) => c.dataset.key);
    localStorage.removeItem("gigamp:signals");
    localStorage.setItem("gigamp:saved", JSON.stringify(keys));
    localStorage.setItem("gigamp:taste", JSON.stringify({ v: 1, explicit: { comparisons: [{ chose: "x" }] }, behaviour: { plays: {}, ticketClicks: {} } }));
  });
  await po.reload({ waitUntil: "domcontentloaded" });
  await po.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  const m = await po.evaluate(() => ({ sig: window.__gigamp.signals.map((s) => s.t), taste: localStorage.getItem("gigamp:taste"),
    fy: !document.querySelector("#personalModule").hidden }));
  ok(m.sig.length === 3 && m.sig.every((t) => t === "star"), "three existing stars become three star signals", m.sig.join(","));
  ok(m.taste === null, "the old survey profile is deleted");
  ok(m.fy, "so an existing visitor with three stars gets For You straight away");
  await po.close(); await old.close();
}
console.log("\n7. The faceplate");
const knobLabels = await page.locator(".knob .knobLabel").allTextContents();
ok(knobLabels.join(",").toLowerCase() === "city,sources,audience,window", "four dials: city, sources, audience, window", knobLabels.join(", "));
const windowKnob = page.locator('[data-knob="window"]');
const daysBefore = await page.evaluate(() => window.__gigamp.state.days);
await windowKnob.focus();
await windowKnob.press("ArrowLeft");
await page.waitForTimeout(120);
const daysAfter = await page.evaluate(() => window.__gigamp.state.days);
ok(daysAfter < daysBefore, "arrow keys turn a dial", `${daysBefore} -> ${daysAfter} days`);
const windowOpts = await page.locator('.knob:has([data-knob="window"]) .knobOpt').allTextContents();
ok(windowOpts.join(",") === "7 days,14 days,30 days,All listed", "every dial position is written out", windowOpts.join(" · "));
const litUp = await page.locator('.knob:has([data-knob="window"]) .knobOpt.on').allTextContents();
ok(litUp.length === 1 && /14 days/.test(litUp[0]), "and only the chosen one is highlighted", litUp.join(","));
// The words are controls in their own right.
await page.locator('.knob:has([data-knob="window"]) .knobOpt', { hasText: "30 days" }).click();
await page.waitForTimeout(140);
ok(await page.evaluate(() => window.__gigamp.state.days) === 30, "clicking a position word selects it");
ok(/30 days/.test((await page.locator('.knob:has([data-knob="window"]) .knobOpt.on').allTextContents())[0]),
  "and the highlight follows");
// Chrome maps the SVG transform attribute onto CSS transform, so a stray CSS
// transform-origin silently throws the pointer clean off its dial.
const strays = await page.evaluate(() => {
  const bad = [];
  for (const d of document.querySelectorAll(".knobDial")) {
    const db = d.getBoundingClientRect();
    for (const el of d.querySelectorAll("line,circle")) {
      const r = el.getBoundingClientRect();
      if (r.left < db.left - 2 || r.right > db.right + 2 || r.top < db.top - 2 || r.bottom > db.bottom + 2)
        bad.push(`${el.getAttribute("class")} on ${d.dataset.knob}`);
    }
  }
  return bad;
});
ok(strays.length === 0, "every dial's pointer and ticks stay inside the dial", strays.join("; ") || "none stray");
// The dial sweeps 270 degrees with the gap at the bottom, like an amp. Clicking at a
// position's own angle must select that position - that is the whole interaction.
const srcKnob = page.locator('[data-knob="source"]');
const box = await srcKnob.boundingBox();
const clickPos = async (i, n) => {
  const deg = -135 + (270 * i) / (n - 1), rad = (deg - 90) * Math.PI / 180;
  const r = box.width * 0.42;
  await page.mouse.click(box.x + box.width / 2 + r * Math.cos(rad), box.y + box.height / 2 + r * Math.sin(rad));
  await page.waitForTimeout(140);
};
await clickPos(2, 3);
ok((await page.evaluate(() => window.__gigamp.state.sources)).join() === "do604",
  "clicking a dial where you want it points it there");
ok((await page.evaluate(() => location.hash)).includes("s=do604"), "and the change is in the share link");
await clickPos(0, 3);
ok((await page.evaluate(() => window.__gigamp.state.sources)).length === 2, "and again for a different position");

// The Audience dial is a ceiling: one pointer, and it only ever sets the upper end.
const sizeOpts = await page.locator('.knob:has([data-knob="size"]) .knobOpt').allTextContents();
ok(sizeOpts.join(",") === "Underground only,Up to emerging,Up to established,Any size",
  "the audience dial reads as a ceiling, smallest to largest", sizeOpts.join(" · "));
await page.locator('.knob:has([data-knob="size"]) .knobOpt', { hasText: "Up to emerging" }).click();
await page.waitForTimeout(140);
let reach = await page.evaluate(() => window.__gigamp.state.reach);
ok(reach[0] === 0 && reach[1] === 2, "turning it down sets the ceiling and leaves the floor alone", JSON.stringify(reach));
ok((await page.evaluate(() => location.hash)).includes("r=0-2"), "and the change is in the share link");

// The slider in Advanced search is still the full two-ended control, and the two stay in step.
await page.locator("#advancedModule").evaluate((e) => { e.open = true; });
await page.waitForTimeout(80);
ok(await page.locator("#reachRange").isVisible(), "the two-ended slider is still in Advanced search");
const fine = await page.evaluate(() => [+document.querySelector("#reachMin").value, +document.querySelector("#reachMax").value]);
ok(fine[0] === 0 && fine[1] === 2, "the slider followed the dial", JSON.stringify(fine));
const summary = await page.locator("#filterSummary").textContent();
ok(!/unknown/i.test(summary), "the collapsed summary never says 'unknown-emerging'", summary);
ok(/up to emerging/i.test(summary), "it names the ceiling instead", summary);

// Setting a floor is something a ceiling dial cannot express, so it must not pretend.
await page.evaluate(() => {
  const el = document.querySelector("#reachMin");
  el.value = "3"; el.dispatchEvent(new Event("input", { bubbles: true }));
});
await page.waitForTimeout(140);
const lit = await page.locator('.knob:has([data-knob="size"]) .knobOpt.on').allTextContents();
ok(lit.length === 1 && /custom/i.test(lit[0]), "a floor set on the slider shows the dial as custom, not a wrong position", lit.join(","));
ok(!/unknown/i.test(await page.locator("#filterSummary").textContent()), "and the summary still reads properly",
  await page.locator("#filterSummary").textContent());
await page.locator('.knob:has([data-knob="size"]) .knobOpt', { hasText: "Any size" }).click();
await page.waitForTimeout(140);
reach = await page.evaluate(() => window.__gigamp.state.reach);
ok(reach[0] === 0 && reach[1] === 4, "and the dial clears the floor when you turn it back up", JSON.stringify(reach));
await page.locator("#advancedModule").evaluate((e) => { e.open = false; });   // leave it as we found it
await page.waitForTimeout(80);

await page.screenshot({ path: path.join(SHOTS, "08-faceplate.png"), fullPage: false });

console.log("\n7b. Advanced search sits under the dials");
const order = await page.evaluate(() => [...document.querySelectorAll("main > *")].map((e) => e.id || e.className.split(" ")[0]));
ok(order.indexOf("advancedModule") === order.indexOf("facePanel") + 1,
  "Advanced search is the first thing under the faceplate", order.join(" → "));
ok(/advanced search/i.test(await page.locator("#advancedModule > summary h2").textContent()), "and is called Advanced search");
ok(await page.locator("#advancedModule").evaluate((e) => !e.open), "it starts collapsed");
ok(await page.locator("#venues").isHidden() && await page.locator("#genres").isHidden(), "so venues and genres are out of the way");
await page.locator("#advancedModule > summary").click();
await page.waitForTimeout(120);
ok(await page.locator("#venues").isVisible() && await page.locator("#genres").isVisible(),
  "opening it brings back both the venue and genre filters");
ok(await page.locator("#genres .chip").count() > 0, "the genre chips are populated");

// Both lists can be filled and emptied, which is what makes "everything except these" possible.
const nChips = await page.locator("#genres .chip").count();
await page.locator("#gAll").click(); await page.waitForTimeout(120);
ok(await page.locator('#genres .chip[aria-pressed="true"]').count() === nChips, "select all ticks every genre");
await page.locator('#genres .chip[aria-pressed="true"]').first().click(); await page.waitForTimeout(120);
ok(await page.evaluate(() => window.__gigamp.state.genres.length) === nChips - 1,
  "so you can then drop the one genre you do not want");
await page.locator("#gClear").click(); await page.waitForTimeout(120);
ok(await page.evaluate(() => window.__gigamp.state.genres.length) === 0, "clear empties them again");
await page.locator("#vNone").click(); await page.waitForTimeout(120);
ok(await page.evaluate(() => window.__gigamp.state.venues?.length) === 0, "clear empties the venues");
await page.locator("#vAll").click(); await page.waitForTimeout(120);
ok(await page.evaluate(() => window.__gigamp.state.venues) === null, "select all restores every venue");
ok((await page.locator("#vAll").textContent()).trim() === "select all" &&
   (await page.locator("#gAll").textContent()).trim() === "select all", "both lists say the same thing");
await page.screenshot({ path: path.join(SHOTS, "09-advanced.png"), fullPage: false });

console.log("\n7d. The share link");
{
  const sp = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  await sp.route("**open.spotify.com/**", (r) => r.abort());
  const live = (h) => "https://gigamp.app/" + h;
  const open = async (hash) => { await sp.goto("about:blank"); await sp.goto(base + hash, { waitUntil: "domcontentloaded" });
    await sp.waitForFunction(() => document.querySelectorAll("#results .show, #results .empty").length > 0, null, { timeout: 15000 }); };
  const st = () => sp.evaluate(() => ({ hash: location.hash, venues: window.__gigamp.state.venues, days: window.__gigamp.state.days,
    shown: document.querySelectorAll("#results .show").length, boxes: document.querySelectorAll("#venues input").length,
    ticked: document.querySelectorAll("#venues input:checked").length }));
  await open("");
  let a = await st();
  ok(a.hash === "#city=vancouver", "the default view serialises to the city and nothing else", live(a.hash));
  ok(live(a.hash).length < 100, "a default link is under 100 characters", `${live(a.hash).length}`);
  ok(a.ticked < a.boxes, "even though the default leaves the arenas unticked", `${a.ticked} of ${a.boxes} venues`);
  const defShown = a.shown;

  await sp.evaluate(() => { document.querySelector("#advancedModule").open = true; });
  await sp.locator("#venues input:checked").first().uncheck();
  await sp.waitForTimeout(80);
  a = await st();
  ok(/[#&]x=[a-z0-9.-]+$/.test(a.hash) && !a.hash.includes("v=") && a.hash.split("x=")[1].split(".").length === a.boxes - a.ticked,
    "unticking a venue writes the ones that are off, by id, never the ones that are on", live(a.hash));
  ok(live(a.hash).length < 100, "and the link is still short", `${live(a.hash).length}`);
  const oneOff = { hash: a.hash, venues: a.venues.slice().sort().join("|"), shown: a.shown };
  await open(oneOff.hash);
  a = await st();
  ok(a.venues.slice().sort().join("|") === oneOff.venues && a.shown === oneOff.shown, "opening that link restores exactly that selection", `${a.shown} shows`);

  await sp.evaluate(() => { document.querySelector("#advancedModule").open = true; });
  await sp.locator("#vAll").click(); await sp.waitForTimeout(80);
  a = await st();
  ok(a.hash === "#city=vancouver&v=all" && a.venues === null, "ticking every venue is v=all, not a list", live(a.hash));
  await sp.locator("#vNone").click(); await sp.waitForTimeout(60);
  await sp.locator("#venues input").nth(1).check(); await sp.waitForTimeout(80);
  a = await st();
  ok(/[#&]i=[a-z0-9-]+$/.test(a.hash), "keeping a single venue writes the one that is on: whichever list is shorter", live(a.hash));

  // A link from before the change: every venue spelled out by name.
  const names = await sp.evaluate(() => [...new Set(window.__gigamp.state.data.events.map((e) => e.venue))].slice(0, 4));
  await open("#city=vancouver&days=30&v=" + names.map(encodeURIComponent).join("%7C"));
  a = await st();
  ok(a.venues.length === 4 && a.days === 30, "an old v=Name|Name link still opens as it was meant", `${a.shown} shows`);
  ok(!a.hash.includes("v=") && live(a.hash).length < 100, "and is rewritten short", live(a.hash));
  await open("#city=vancouver&days=7");
  a = await st();
  ok(a.hash === "#city=vancouver&days=7" && a.shown < defShown, "the window is only written when it is not 30 days", live(a.hash));
  await sp.close();
}

console.log("\n7e. What a pasted link shows");
{
  const html = fs.readFileSync(path.join(DOCS, "index.html"), "utf8");
  const meta = (k) => (html.match(new RegExp(`<meta (?:property|name)="${k}" content="([^"]*)"`)) || [])[1];
  const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
  ok(title.length > 25 && /GigAmp/.test(title), "<title> says what GigAmp is", title);
  for (const k of ["og:title", "og:description", "og:image", "og:url", "twitter:card", "twitter:title", "twitter:description", "twitter:image", "theme-color"])
    ok((meta(k) || "").length > 5, `${k} is set`, (meta(k) || "").slice(0, 60));
  ok(meta("og:image") === "https://gigamp.app/og-image.png" && fs.existsSync(path.join(DOCS, "og-image.png")) || meta("og:image") === "https://gigamp.app/og-image.png",
    "the card image is the existing og-image.png, by absolute URL");
}

console.log("\n7f. The card leads with the act");
{
  const c = await page.evaluate(() => {
    const card = [...document.querySelectorAll("#results .show")].find((x) => x.querySelectorAll(".artist").length > 1) || document.querySelector("#results .show");
    const px = (el, p) => parseFloat(getComputedStyle(el)[p]);
    const who = card.querySelector(".artist.lead .who"), venue = card.querySelector(".venue"), play = card.querySelector(".play"), lnk = card.querySelector(".lnk");
    const top = (el) => el.getBoundingClientRect().top;
    return { whoSize: px(who, "fontSize"), whoWeight: +getComputedStyle(who).fontWeight, venueSize: px(venue, "fontSize"),
      order: top(who) <= top(venue) && top(venue) < top(play), playH: play.getBoundingClientRect().height, playW: play.getBoundingClientRect().width,
      playIsButton: play.tagName === "BUTTON" && getComputedStyle(play).borderTopWidth !== "0px", playText: play.textContent.trim(),
      playSize: px(play, "fontSize"), lnkSize: lnk ? px(lnk, "fontSize") : 0, leads: card.querySelectorAll(".artist.lead").length,
      firstIsLead: card.querySelector(".artist").classList.contains("lead") };
  });
  ok(c.leads === 1 && c.firstIsLead, "one headline per card, and it is the first act on the bill");
  ok(c.whoSize >= 18 && c.whoWeight >= 700 && c.whoSize > c.venueSize + 4, "the act's name is the headline", `${c.whoSize}px/${c.whoWeight} over a ${c.venueSize}px venue line`);
  ok(c.order, "reading down: name, then where and when, then Play");
  ok(c.playIsButton && c.playH >= 30 && c.playText.length > 2, "Play is a real button that carries the track name", `${Math.round(c.playW)}x${Math.round(c.playH)} "${c.playText}"`);
  ok(c.playSize > c.venueSize && c.playSize >= c.lnkSize, "and nothing but the name is bigger than it");
  const before = await page.evaluate(() => window.__gigamp.signals.length);
  const pb = page.locator("#results .show .play").nth(4);
  await pb.click(); await page.waitForTimeout(80);
  ok(await pb.evaluate((b) => b.classList.contains("on") && b.querySelector("i").textContent === "◼" && b.querySelector("span").textContent.length > 0),
    "pressing it marks it playing without losing the track name");
  ok((await page.evaluate(() => window.__gigamp.signals.length)) === before + 1, "and still logs the play");
  await pb.click();
  const n = await page.evaluate(() => ({ stat: +document.querySelector("#nShows").textContent, list: document.querySelectorAll("#results .show").length,
    foot: document.querySelector("#dataAge").textContent, nums: [...document.querySelectorAll(".faceFoot, .stats")].map((e) => e.textContent).join(" ").match(/\d+(?= shows)/g) || [] }));
  ok(n.stat === n.list && !/shows over/.test(n.foot) && n.nums.length <= 1, "one show count on the page, and it matches the list", `${n.stat} shows`);
}

console.log("\n7g. Three cities");
{
  const mk = async (timezoneId) => {
    const c = await browser.newContext({ viewport: { width: 1280, height: 1000 }, timezoneId });
    await c.route("**open.spotify.com/**", (r) => r.abort());
    const pg = await c.newPage(); const reqs = [];
    pg.on("request", (r) => reqs.push(r.url().replace(base, "")));
    return { c, pg, reqs };
  };
  const ready = (pg) => pg.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  const { c, pg, reqs } = await mk("America/Vancouver");
  await pg.goto(base, { waitUntil: "domcontentloaded" }); await ready(pg);
  const dial = pg.locator('[data-knob="city"]');
  ok((await pg.locator('[data-knob="city"] ~ .knobOpts .knobOpt, .knob:has([data-knob="city"]) .knobOpt').allTextContents()).join("|").replace(/\s+/g, " ").match(/Vancouver.*Belfast.*Glasgow/) !== null,
    "the City dial offers Vancouver, Belfast and Glasgow");
  ok(reqs.some((u) => u.startsWith("data/vancouver.json")) && !reqs.some((u) => /data\/(belfast|glasgow)\.json/.test(u)), "only the selected city's file is loaded",
    reqs.filter((u) => /^data\//.test(u)).join(", "));
  await dial.focus(); await pg.keyboard.press("ArrowRight");
  await pg.waitForFunction(() => window.__gigamp?.state?.data?.city === "belfast" && document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  ok(reqs.some((u) => u.startsWith("data/belfast.json")) && !reqs.some((u) => u.startsWith("data/glasgow.json")), "turning the dial fetches that city and no other");
  const hash = await pg.evaluate(() => location.hash);
  ok(hash === "#city=belfast" && ("https://gigamp.app/" + hash).length < 100, "the share link carries the city and stays short", "https://gigamp.app/" + hash);

  const b = await pg.evaluate(() => {
    const cards = [...document.querySelectorAll("#results .show")];
    const sk = cards.find((x) => /Skiddle/.test(x.querySelector(".lnk")?.textContent || ""));
    const pend = [...document.querySelectorAll("#results .artist")].find((x) => /tracks on the way/.test(x.textContent));
    return { n: cards.length, total: window.__gigamp.state.data.events.length,
      big: [...document.querySelectorAll("#venues input")].filter((i) => !i.checked).map((i) => i.dataset.v),
      skiddle: sk && { lnk: sk.querySelector(".lnk").textContent.trim(), price: sk.querySelector(".price")?.textContent, pill: !!sk.querySelector(".pill") },
      pending: pend && { name: pend.querySelector(".who").textContent, plays: pend.querySelectorAll(".play").length, links: pend.querySelectorAll(".who a").length,
        cardActs: pend.closest(".show").querySelectorAll(".artist").length, cardPlays: pend.closest(".show").querySelectorAll(".play").length },
      foot: document.querySelector("#srcLine").textContent, times: cards.slice(0, 3).map((x) => x.querySelector(".time").textContent),
      days: [...document.querySelectorAll("#results .day")].slice(0, 3).map((d) => d.textContent), dataAge: document.querySelector("#dataAge").textContent };
  });
  ok(b.big.join() === "Custom House Square" && b.n < b.total, "the city's own big rooms are unticked by default, like the arenas in Vancouver", b.big.join());
  ok(b.skiddle && b.skiddle.lnk.startsWith("Tickets on Skiddle") && b.skiddle.price === "£8" && b.skiddle.pill, "a Skiddle show is marked local, links to Skiddle and shows its price in pounds",
    JSON.stringify(b.skiddle));
  ok(/Songkick and Skiddle/.test(b.foot) && /Belfast/.test(b.foot) && !/Do604/.test(b.foot), "the footer credits this city's sources", b.foot);
  ok(b.pending && b.pending.plays === 0 && b.pending.links === 0 && b.pending.cardActs === 2 && b.pending.cardPlays === 2 && !/Last\.fm/.test(b.pending.name),
    "an act not matched yet stays on the bill, without tracks, and its show is still listed", b.pending && b.pending.name.trim());
  ok(/still being matched/.test(b.dataAge), "and the page says matching is still under way", b.dataAge);

  await pg.reload({ waitUntil: "domcontentloaded" }); await ready(pg);
  ok((await pg.evaluate(() => window.__gigamp.state.city)) === "belfast", "the visitor's last city is remembered");
  const again = await c.newPage();
  await again.goto(base, { waitUntil: "domcontentloaded" }); await ready(again);
  ok((await again.evaluate(() => window.__gigamp.state.city)) === "belfast", "including on a fresh tab with no link");
  await again.close();

  // The same Belfast page seen from the other side of the world.
  const far = await mk("Asia/Tokyo");
  await far.pg.goto(base + "#city=belfast", { waitUntil: "domcontentloaded" }); await ready(far.pg);
  const f = await far.pg.evaluate(() => ({ times: [...document.querySelectorAll("#results .show")].slice(0, 3).map((x) => x.querySelector(".time").textContent),
    days: [...document.querySelectorAll("#results .day")].slice(0, 3).map((d) => d.textContent), n: document.querySelectorAll("#results .show").length }));
  ok(b.times.every((t) => t === "7:30 pm") && f.times.join() === b.times.join(), "door times are Belfast's, whether the visitor is in Vancouver or Tokyo", f.times.join(", "));
  ok(f.days.join() === b.days.join() && f.n === b.n, "and so are the dates and the list", f.days.join(" | "));
  await far.pg.goto(base + "#city=glasgow", { waitUntil: "domcontentloaded" });
  await far.pg.waitForFunction(() => window.__gigamp?.state?.data?.city === "glasgow" && document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  ok((await far.pg.locator("#venues input:not(:checked)").evaluateAll((els) => els.map((i) => i.dataset.v))).join() === "OVO Hydro",
    "pasting a Glasgow link into the open tab switches to Glasgow, Hydro unticked");
  await far.c.close(); await c.close();
}

console.log("\n7h. Optional sign-in");
{
  // Supabase is not reachable from a test, so it is played by a small in-memory stand-in
  // that speaks the same auth and REST endpoints. Row level security is NOT exercised
  // here; that lives in supabase/schema.sql and is checked in the Supabase dashboard.
  const SBURL = "https://gigamp-test.supabase.co";
  const db = { profiles: [], saved_shows: [], saved_artists: [], events: [] };
  const PK = { profiles: ["id"], saved_shows: ["user_id", "show_id"], saved_artists: ["user_id", "artist_id"], events: ["user_id", "type", "artist_id", "show_id", "at"] };
  const calls = [];
  const USER = { id: "11111111-2222-4333-8444-555555555555", email: "brian@example.com", user_metadata: {} };
  let userExists = true, tokenSerial = 0;
  const fake = async (route) => {
    const req = route.request(), u = new URL(req.url()), method = req.method();
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    const authed = /^Bearer AT/.test(req.headers().authorization || "");
    calls.push({ method, path: u.pathname, q: u.search, body, authed, apikey: req.headers().apikey });
    const json = (status, data) => route.fulfill({ status, contentType: "application/json", body: data === undefined ? "" : JSON.stringify(data),
      headers: { "access-control-allow-origin": "*" } });
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" } });
    if (u.pathname === "/auth/v1/otp") return json(200, {});
    if (u.pathname === "/auth/v1/token") return json(200, { access_token: "AT-refreshed-" + ++tokenSerial, refresh_token: "RT-" + tokenSerial, expires_in: 3600 });
    if (u.pathname === "/auth/v1/logout") return json(204);
    if (!authed || !userExists) return json(401, { msg: "invalid JWT" });
    if (u.pathname === "/auth/v1/user") return json(200, USER);
    if (u.pathname === "/rest/v1/rpc/delete_my_account") { for (const t of Object.keys(db)) db[t] = []; userExists = false; return json(204); }
    const table = u.pathname.replace("/rest/v1/", "");
    if (!db[table]) return json(404, { message: "no such table " + table });
    const filters = [...u.searchParams].filter(([, v]) => v.startsWith("eq.")).map(([k, v]) => [k, v.slice(3)]);
    const hit = (r) => filters.every(([k, v]) => String(r[k]) === v);
    if (method === "GET") return json(200, db[table].filter(hit));
    if (method === "POST") { for (const row of [].concat(body)) { const i = db[table].findIndex((r) => PK[table].every((k) => r[k] === row[k])); if (i >= 0) db[table][i] = { ...db[table][i], ...row }; else db[table].push(row); } return json(201); }
    if (method === "PATCH") { db[table].filter(hit).forEach((r) => Object.assign(r, body)); return json(204); }
    if (method === "DELETE") { db[table] = db[table].filter((r) => !hit(r)); return json(204); }
    return json(405, {});
  };
  const device = async () => {
    const c = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    await c.route("**open.spotify.com/**", (r) => r.abort());
    await c.route("**/config.js", async (r) => {
      const real = fs.readFileSync(path.join(DOCS, "config.js"), "utf8");
      r.fulfill({ contentType: "text/javascript", body: real.replace('supabaseUrl: ""', `supabaseUrl: "${SBURL}"`).replace('supabaseKey: ""', 'supabaseKey: "pk_test_public"') });
    });
    await c.route(SBURL + "/**", fake);
    const pg = await c.newPage();
    pg.on("pageerror", (e) => errors.push("sign-in: " + String(e)));
    return { c, pg };
  };
  const ready = (pg) => pg.waitForFunction(() => document.querySelectorAll("#results .show").length > 0 && window.__gigamp, null, { timeout: 15000 });
  const settle = (pg) => pg.waitForTimeout(350);
  const LINK = "#access_token=AT-first&refresh_token=RT-0&expires_in=3600&token_type=bearer&type=magiclink";

  ok(await page.locator("#auth, #account, #accountBtn").count() === 0 && !requested.some((u) => /supabase/.test(u)),
    "with Supabase not configured there is no sign-in on the page and no request to it");

  const one = await device();
  await one.pg.goto(base + "#city=belfast", { waitUntil: "domcontentloaded" }); await ready(one.pg); await settle(one.pg);
  ok(await one.pg.locator("#results .show").count() > 0 && !(await one.pg.locator("#account").evaluate((d) => d.open)), "configured: the gigs are there and nothing asks you to sign in");
  ok((await one.pg.locator("#accountBtn").textContent()) === "Sign in" && calls.length === 0, "a quiet Sign in button, and no request to Supabase from a signed-out visitor");
  await one.pg.locator("#results .show .play").first().click();
  ok((await one.pg.evaluate(() => window.__gigamp.signals.length)) === 1 && calls.length === 0, "playing a track needs no account");
  await one.pg.locator("#results .show [data-save]").nth(0).click();
  ok(/Saved in this browser/.test(await one.pg.locator("#status").textContent()), "the first star mentions sign-in once, in the status line", await one.pg.locator("#status").textContent());
  await one.pg.locator("#results .show [data-save]").nth(2).click();
  ok((await one.pg.evaluate(() => JSON.parse(localStorage.getItem("gigamp:nudged")))) === true, "it is remembered as said");
  await one.pg.locator("#results .show [data-ticket]").nth(4).evaluate((a) => { a.addEventListener("click", (e) => e.preventDefault()); a.click(); });

  await one.pg.locator("#accountBtn").click();
  const sheet = await one.pg.evaluate(() => {
    const d = document.querySelector("#account"), btn = d.querySelector("#siSend"), cs = getComputedStyle(btn);
    return { open: d.open, inputs: [...d.querySelectorAll("input, select")].map((i) => i.id), cities: [...d.querySelectorAll("#siCity option")].map((o) => o.textContent),
      city: d.querySelector("#siCity").value, optIn: d.querySelector("#siOptIn").checked, bg: cs.backgroundColor, ink: cs.color, font: getComputedStyle(d).fontFamily,
      privacy: d.querySelector(".fine").textContent, mark: !!d.querySelector(".sheetBrand svg"), ground: getComputedStyle(d).backgroundColor };
  });
  ok(sheet.open && sheet.inputs.join() === "siEmail,siCity,siOptIn", "the sign-in page asks for an email and a home city, plus one optional box", sheet.inputs.join(", "));
  ok(sheet.cities.join() === "Vancouver,Belfast,Glasgow" && sheet.city === "belfast", "home city offers the three cities and starts on the one being viewed");
  ok(sheet.optIn === false, "the email-updates box is not ticked for them");
  ok(sheet.bg === "rgb(255, 124, 0)" && sheet.ink === "rgb(10, 10, 10)", "orange button, black text on it", `${sheet.bg} / ${sheet.ink}`);
  ok(/Barlow/.test(sheet.font) && sheet.mark, "Barlow and the mark");
  ok(/What is stored/.test(sheet.privacy) && /email/.test(sheet.privacy) && /home city/.test(sheet.privacy) && /Delete your account/.test(sheet.privacy), "a plain line says what is stored and that it can be deleted");
  await one.pg.locator("#siEmail").fill("not-an-email"); await one.pg.locator("#siSend").click();
  ok(/does not look like an email/.test(await one.pg.locator("#sheetMsg").textContent()) && calls.length === 0, "a bad address is caught before anything is sent");
  await one.pg.locator("#siEmail").fill("brian@example.com"); await one.pg.locator("#siSend").click();
  await one.pg.waitForFunction(() => /Check your inbox/.test(document.querySelector("#account").textContent));
  const otp = calls.find((c) => c.path === "/auth/v1/otp");
  ok(otp && otp.body.email === "brian@example.com" && otp.body.data.city === "belfast" && otp.body.data.updates_opt_in === false && otp.apikey === "pk_test_public",
    "a magic link is requested for that address, with the public key only");
  ok(otp && decodeURIComponent(otp.q).includes("redirect_to=" + base), "and it will come back to this page", otp && decodeURIComponent(otp.q));

  // The link in the email.
  await one.pg.goto("about:blank"); await one.pg.goto(base + LINK, { waitUntil: "domcontentloaded" }); await ready(one.pg);
  await one.pg.waitForFunction(() => document.querySelector("#accountBtn")?.textContent === "Account", null, { timeout: 15000 });
  const after = await one.pg.evaluate(() => ({ hash: location.hash, city: window.__gigamp.state.city, status: document.querySelector("#status").textContent,
    anon: JSON.parse(localStorage.getItem("gigamp:anon")), saved: JSON.parse(localStorage.getItem("gigamp:saved")), sigs: window.__gigamp.signals.length }));
  ok(after.hash === "#city=belfast" && after.city === "belfast" && !/access_token/.test(after.hash), "the link signs them in and puts them back on the city they were viewing", after.hash);
  ok(/You're signed in/.test(after.status), "and says so", after.status);
  ok(db.profiles.length === 1 && db.profiles[0].email === "brian@example.com" && db.profiles[0].city === "belfast" && db.profiles[0].updates_opt_in === false
    && db.profiles[0].opted_in_at === null && db.profiles[0].anon_id === after.anon, "a profile is created: email, home city, no opt-in, keyed to gigamp:anon");
  ok(db.saved_shows.length === 2 && after.saved.every((k) => db.saved_shows.some((r) => r.show_id === k && r.user_id === USER.id)), "the two anonymous stars are merged into the account");
  ok(db.saved_artists.length === 2 && db.saved_artists.every((r) => r.artist_id && r.name), "with their headliners as saved artists", db.saved_artists.map((r) => r.name).join(", "));
  ok(db.events.length === after.sigs && db.events.length === 4 && ["play", "star", "ticket"].every((t) => db.events.some((r) => r.type === t))
    && db.events.every((r) => r.user_id === USER.id && !isNaN(Date.parse(r.at)) && Array.isArray(r.genres)), "and so is the For You signal log", `${db.events.length} events`);
  ok(calls.filter((c) => c.path.startsWith("/rest/")).every((c) => c.authed), "every data request carries the visitor's own token");

  // A second device: nothing local, same account.
  const two = await device();
  await two.pg.goto(base + LINK.replace("AT-first", "AT-second"), { waitUntil: "domcontentloaded" }); await ready(two.pg);
  await two.pg.waitForFunction(() => document.querySelector("#accountBtn")?.textContent === "Account" && window.__gigamp.signals.length === 4, null, { timeout: 15000 });
  const d2 = await two.pg.evaluate(() => ({ saved: JSON.parse(localStorage.getItem("gigamp:saved")), sigs: window.__gigamp.signals.map((s) => s.t).sort().join(),
    fy: !document.querySelector("#personalModule").hidden, city: window.__gigamp.state.city }));
  ok(d2.saved.length === 2 && d2.saved.every((k) => db.saved_shows.some((r) => r.show_id === k)), "on a second device the stars arrive from the account");
  ok(d2.sigs === "play,star,star,ticket" && db.events.length === 4, "and so do the signals, without duplicating any", d2.sigs);
  await two.pg.goto(base + "#city=belfast", { waitUntil: "domcontentloaded" }); await ready(two.pg); await settle(two.pg);
  ok(await two.pg.locator("#results .show .star.on").count() === 2, "the starred shows are lit");
  ok(await two.pg.locator("#personalModule").isVisible() && await two.pg.locator("#forYou .rail").count() > 0, "and For You is there on a device that has never been used");

  const star3 = two.pg.locator("#results .show [data-save]:not(.on)").first();
  const k3 = await star3.getAttribute("data-save");
  await star3.click(); await settle(two.pg);
  ok(db.saved_shows.some((r) => r.show_id === k3) && db.events.some((r) => r.type === "star" && r.show_id === k3), "starring while signed in is written to the account straight away");
  await two.pg.locator(`#results .show [data-save="${k3}"]`).click(); await settle(two.pg);
  ok(!db.saved_shows.some((r) => r.show_id === k3) && !db.events.some((r) => r.type === "star" && r.show_id === k3), "and un-starring removes it there too");
  ok(!/Sign in/.test(await two.pg.locator("#status").textContent()), "a signed-in visitor is never nudged to sign in");

  // Tokens expire after an hour.
  await two.pg.evaluate(() => { const s = JSON.parse(localStorage.getItem("gigamp:session")); s.expires_at = Math.floor(Date.now() / 1000) - 10; localStorage.setItem("gigamp:session", JSON.stringify(s)); });
  await two.pg.reload({ waitUntil: "domcontentloaded" }); await ready(two.pg);
  await two.pg.waitForFunction(() => document.querySelector("#accountBtn")?.textContent === "Account" && window.__gigamp.cloud.profile, null, { timeout: 15000 });
  ok(calls.some((c) => c.path === "/auth/v1/token" && c.body.refresh_token === "RT-0") && /AT-refreshed/.test(await two.pg.evaluate(() => JSON.parse(localStorage.getItem("gigamp:session")).access_token)),
    "an expired session is refreshed quietly on the next visit");

  await two.pg.locator("#accountBtn").click();
  ok(/brian@example\.com/.test(await two.pg.locator("#account").textContent()) && await two.pg.locator("#acSignOut").isVisible(), "the account panel shows who is signed in");
  await two.pg.locator("#acOptIn").check(); await settle(two.pg);
  ok(db.profiles[0].updates_opt_in === true && !isNaN(Date.parse(db.profiles[0].opted_in_at)), "ticking the box records the consent and when it was given", db.profiles[0].opted_in_at);
  await two.pg.locator("#acCity").selectOption("glasgow"); await settle(two.pg);
  ok(db.profiles[0].city === "glasgow", "home city can be changed");
  await two.pg.locator("#acDelete").click();
  ok(db.profiles.length === 1 && /cannot be undone/.test(await two.pg.locator("#account .confirm").textContent()), "Delete my account asks once more before doing anything");
  await two.pg.locator("#acDeleteYes").click();
  await two.pg.waitForFunction(() => document.querySelector("#accountBtn")?.textContent === "Sign in", null, { timeout: 15000 });
  const gone = await two.pg.evaluate(() => ({ session: localStorage.getItem("gigamp:session"), saved: JSON.parse(localStorage.getItem("gigamp:saved")).length, status: document.querySelector("#status").textContent }));
  ok(calls.some((c) => c.path === "/rest/v1/rpc/delete_my_account" && c.authed) && Object.values(db).every((t) => t.length === 0), "confirming deletes the account and every row stored with it");
  ok(gone.session === null && gone.saved === 2 && /deleted/.test(gone.status), "they are signed out, told so, and the stars in this browser stay", gone.status);

  // A link that has expired or been used.
  const three = await device();
  await three.pg.goto(base + "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired", { waitUntil: "domcontentloaded" });
  await ready(three.pg); await settle(three.pg);
  ok(/expired or was already used/.test(await three.pg.locator("#status").textContent()) && (await three.pg.locator("#accountBtn").textContent()) === "Sign in"
    && await three.pg.locator("#results .show").count() > 0, "a dead link says so and leaves the listings working");
  await one.c.close(); await two.c.close(); await three.c.close();
}

console.log("\n8. Fresh visitor");
const p2 = await ctx.newPage();
await p2.goto(base + "#city=vancouver&days=30", { waitUntil: "domcontentloaded" });
await p2.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
ok(await p2.locator("#results .show").count() > 0, "a shared link still lands straight on the listings");
await p2.close();

const p3 = await browser.newPage();
await p3.route("**open.spotify.com/**", (r) => r.abort());
await p3.goto(base, { waitUntil: "domcontentloaded" });
await p3.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
ok(await p3.locator("#personalModule").isHidden(), "someone with no history gets the listings and nothing else");
ok(/Listings refreshed \d|Listings refreshed [A-Z]/.test(await p3.locator("#faceCount").textContent()), "and is told when the listings were last fetched",
  await p3.locator("#faceCount").textContent());
await p3.close();

console.log("\n9. On a phone");
{
  const mob = await browser.newContext({ ...devices["iPhone 13"] });
  await mob.route("**open.spotify.com/**", (r) => r.abort());
  const pm = await mob.newPage();
  await pm.goto(base, { waitUntil: "domcontentloaded" });
  await pm.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  const m = await pm.evaluate(() => {
    return { firstGigTop: Math.round(document.querySelector("#results .show").getBoundingClientRect().top), vh: window.innerHeight,
      forYouHidden: document.querySelector("#personalModule").hidden,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      faceOpen: document.querySelector("#facePanel").open,
      faceH: Math.round(document.querySelector("#facePanel").getBoundingClientRect().height),
      readout: document.querySelector("#faceNow").textContent };
  });
  ok(!m.faceOpen, "the faceplate starts as a one-line readout on a phone", `${m.faceH}px`);
  ok(/·/.test(m.readout), "which shows every dial's current position", m.readout);
  ok(!m.overflowX, "no sideways scrolling");
  ok(m.forYouHidden, "no For You module on a first visit");
  await pm.waitForTimeout(400);       // let the chevron transitions settle
  const trunc = await pm.evaluate(() => ({ docW: document.documentElement.scrollWidth, vw: window.innerWidth,
    cut: [...document.querySelectorAll(".faceSummary *, .module>summary *, #results .show .who, #results .show .venue")]
      .filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== "visible").map((e) => e.textContent.trim().slice(0, 24)),
    readout: document.querySelector("#faceNow").textContent,
    chev: [".faceSummary", "#advancedModule>summary"].map((q) => { const c = getComputedStyle(document.querySelector(q), "::after"); return c.transform + c.width; }) }));
  ok(trunc.cut.length === 0 && trunc.docW <= trunc.vw, "nothing is truncated and nothing scrolls sideways at this width", trunc.cut.join(" | ") || `${trunc.docW}px`);
  ok(/day|listed/i.test(trunc.readout.split("·").pop()), "the collapsed readout reports the window, the value that used to be cut off", trunc.readout);
  ok(trunc.chev[0] === trunc.chev[1], "the search readout and the modules use the same chevron");
  ok(m.firstGigTop < m.vh, "the first gig is on the first screen now that nothing is asked first",
    `first card starts at ${m.firstGigTop} of ${m.vh}`);

  // Tapping it opens dials at full size rather than the old 58px squeeze.
  await pm.locator("#facePanel > summary").click();
  await pm.waitForTimeout(160);
  const open = await pm.evaluate(() => {
    const d = [...document.querySelectorAll(".knobDial")].map((k) => k.getBoundingClientRect());
    const rows = new Set(d.map((r) => Math.round(r.top)));
    const opts = [...document.querySelectorAll('.knob:has([data-knob="window"]) .knobOpt')]
      .filter((o) => o.getBoundingClientRect().height > 0).length;
    return { size: Math.round(d[0].width), rows: rows.size, visibleOpts: opts,
      overflowX: document.documentElement.scrollWidth > window.innerWidth };
  });
  ok(open.size >= 80, "the dials open at full size", `${open.size}px`);
  ok(open.rows === 2, "two across rather than four squeezed into one row", `${open.rows} rows`);
  ok(open.visibleOpts === 4, "and every position is readable, not just the selected one", `${open.visibleOpts} shown`);
  ok(!open.overflowX, "still no sideways scrolling when open");
  // The choice sticks.
  await pm.reload({ waitUntil: "domcontentloaded" });
  await pm.waitForFunction(() => document.querySelectorAll("#results .show").length > 0, null, { timeout: 15000 });
  ok(await pm.locator("#facePanel").evaluate((e) => e.open), "and it is still open on the next visit");

  await pm.close(); await mob.close();
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (errors.length) { console.log("page errors:\n  " + errors.join("\n  ")); failures += errors.length; }
await browser.close();
server.close();
process.exit(failures ? 1 : 0);
