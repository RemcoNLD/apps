// Turn instructions at motorway exits: fixtures with the expected target and exit number, run against
// the app's own turn functions in a headless browser (no network: every request is answered locally).
// Usage: node tools/test-turns.mjs [path/to/evailability.html]
// 0.54: also via points, the projection window, the two-line row, angles in town, and the real route of
// 29 Nov (#f7fejw) when tools/fixtures/route-f7fejw.json is there (local only, see .gitignore).
// Needs Playwright; PLAYWRIGHT (module path) and CHROME (executable) can be set, defaults are the
// paths of Claude's sandbox. Add a case for every exit that went wrong on a drive.
import { createRequire } from "module";
import { readFileSync } from "fs";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const html = readFileSync(process.argv[2] || new URL("../evailability.html", import.meta.url), "utf8");

// turns: [km, type, name, exitNo, angle, flags, prevName] as the Worker sends them (turnsOf()).
// roads: the timeline's numbered roads; exits: [km, ref, name] on your side of the motorway.
// Each case: where you are (km), what the row should say (target) and which exit number goes with it.
// [km, type, name, exitNo, angle, flags, prev]: merge onto the A27, exit (slip road named A27), fork, turn.
const NIEUWEGEIN = [[0.5, 1, "Rondweg", 0, 90, "", "De Polder"], [2.0, 12, "A27", 0, -10, "", ""], [4.6, 13, "A27", 0, 15, "", "A27"],
  [5.0, 12, "A27", 0, -10, "", "A27"], [5.4, 13, "", 0, 12, "", "A27"], [7.0, 1, "Jutphaseweg", 0, 90, "", ""]];
const CASES = [
  { name: "Bodegraven: A12 exit to the N11, slip road named A12 (screenshot 28 Nov)", km: 4,
    roads: [["A12", 0, 21.0], ["N11", 22.3, 40], ["N434", 40, 45]],
    exits: [[10.0, "14", "Harmelen"], [20.1, "12", "Bodegraven"]],
    turns: [[20.2, 13, "A12", 0, 18, "", "A12"], [22.1, 5, "N11", 0, 25, "", "A12"]],
    target: "N11", exit: "12" },
  { name: "Bodegraven as on the screenshot: the A12 match ends 0.4 km past the turn", km: 4.2,
    roads: [["A12", 0, 20.6], ["N11", 22.3, 40], ["N434", 40, 45]],
    exits: [[10.0, "14", "Harmelen"], [20.1, "12", "Bodegraven"]],
    turns: [[20.2, 13, "A12", 0, 18, "", "A12"], [22.1, 5, "N11", 0, 25, "", "A12"]],
    target: "N11", exit: "12" },
  { name: "Houten: A27 exit, unnamed ramp, roundabout behind", km: 25,
    roads: [["A27", 0, 30.3]],
    exits: [[29.9, "29", "Houten"]],
    turns: [[30.0, 13, "", 0, 20, "", "A27"], [30.8, 7, "Rondweg", 2, 10, "r", ""]],
    target: "Houten", exit: "29" }, // 0.64.1: the roundabout's street is its own instruction (small line), not the exit's
  { name: "Knooppunt Oudenrijn: A2 to A12 (motorway to motorway, no exit number)", km: 10,
    roads: [["A2", 0, 15.5], ["A12", 15.8, 50]],
    exits: [[15.0, "", "Oudenrijn"]],
    turns: [[15.0, 12, "A12", 0, -15, "", "A2"]],
    target: "A12", exit: "" },
  { name: "Lexmond: A27 exit named A27, roundabout to a village street", km: 30,
    roads: [["A27", 0, 40.8]],
    exits: [[35.0, "26", "Vianen"], [39.9, "27", "Lexmond"]],
    turns: [[40.0, 13, "A27", 0, 16, "", "A27"], [41.0, 7, "Dorpsstraat", 2, 5, "r", "A27"]],
    target: "Lexmond", exit: "27" }, // 0.64.1: as Houten
  { name: "Germany: A3 exit to the B8, ramp named \"A 3\"", km: 50,
    roads: [["A3", 0, 60.9], ["B8", 61.5, 80]],
    exits: [[60.1, "35", "Siegburg"]],
    turns: [[60.2, 13, "A 3", 0, 18, "", "A 3"]],
    target: "B8", exit: "35" },
  { name: "Nothing after the exit known: the exit's name", km: 45,
    roads: [["A12", 0, 50.6]],
    exits: [[49.9, "23", "Veenendaal"]],
    turns: [[50.0, 13, "A12", 0, 15, "", "A12"]],
    target: "Veenendaal", exit: "23" },
  { name: "Staying on the A12 at an exit (keep left): no instruction", km: 5,
    roads: [["A12", 0, 60]],
    exits: [[20.1, "12", "Bodegraven"]],
    turns: [[20.2, 12, "A12", 0, -8, "", "A12"], [59.0, 13, "", 0, 20, "", "A12"]],
    skipTo: 59.0 },
  // Drive Houten → Makadocenter (28 Nov 09:17, app 0.46): 2.5 km of A27 (under the timeline's 3 km),
  // the map lookup had failed at planning (offline). Showed "1.0 km A27" without a number; the fork on
  // the slip road (keep left, keep right) wasn't mentioned.
  { name: "Nieuwegein, no map roads at all: the steps show the exit", km: 3.6,
    roads: [], exits: [],
    turns: NIEUWEGEIN,
    target: "", exit: "", expectKm: 4.6 }, // 0.64.1: Jutphaseweg is 2.4 km and three instructions on: not named here
  { name: "Nieuwegein with the map: short A27 stretch kept for turn by turn, exit number", km: 3.6,
    roads: [], turnRoads: [["A27", 2.1, 4.9]], exits: [[4.55, "28", "Nieuwegein-Zuid"]],
    turns: NIEUWEGEIN,
    target: "Nieuwegein-Zuid", exit: "28", expectKm: 4.6 },
  { name: "Nieuwegein: 50 m past the exit it still shows the exit", km: 4.65,
    roads: [], turnRoads: [["A27", 2.1, 4.9]], exits: [[4.55, "28", "Nieuwegein-Zuid"]],
    turns: NIEUWEGEIN,
    target: "Nieuwegein-Zuid", exit: "28", expectKm: 4.6 },
  { name: "Nieuwegein: on the slip road, keep left is shown, not as A27", km: 4.75,
    roads: [], turnRoads: [["A27", 2.1, 4.9]], exits: [[4.55, "28", "Nieuwegein-Zuid"]],
    turns: NIEUWEGEIN,
    target: "", exit: "", expectKm: 5.0 }, // 0.64.1: a fork on the slip road: icon and distance, no street from further on
  { name: "Nieuwegein: then keep right (no fixes: past the 150 m safety net)", km: 5.2,
    roads: [], turnRoads: [["A27", 2.1, 4.9]], exits: [[4.55, "28", "Nieuwegein-Zuid"]],
    turns: NIEUWEGEIN,
    target: "", exit: "", expectKm: 5.4 },
  { name: "Roundabout: still shown inside it (until its exit), no \"1st exit\" text", km: 10.1,
    roads: [], exits: [],
    turns: [[10.0, 7, "Sluyterlaan", 1, 80, "r", "Laan"], [10.15, 6, "Sluyterlaan", 0, 0, "", "Sluyterlaan"], [12, 0, "Kruyderlaan", 0, -90, "", "Sluyterlaan"]],
    target: "Sluyterlaan", exit: "", expectKm: 10.0, noText: "1st" },
];

const browser = await chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage();
await page.route("**/*", (r) => {
  const u = r.request().url();
  if (u.startsWith("https://app.test/")) return r.fulfill({ contentType: "text/html", body: html });
  return r.fulfill({ status: 200, contentType: "application/json", body: "{}" });
});
await page.goto("https://app.test/evailability.html");
let failed = 0;
for (const c of CASES) {
  const got = await page.evaluate((c) => {
    state.stations = [];
    state.roadOverride = null;
    state.route = { distanceKm: 100, coords: [[5, 52], [5.1, 52.5]], km: [0, 100], min: [0, 60],
      roads: c.roads.map(([ref, fromKm, toKm]) => ({ ref, country: /^B\d/.test(ref) ? "DE" : "NL", fromKm, toKm })),
      exits: c.exits, turns: c.turns, borders: [],
      turnRoads: c.turnRoads ? c.turnRoads.map(([ref, fromKm, toKm]) => ({ ref, country: "NL", fromKm, toKm })) : undefined };
    state.user = { km: c.km, min: 0, offKm: 0, acc: 10, at: Date.now() };
    const t = nextTurn();
    if (!t) return { none: true };
    const box = document.createElement("div");
    box.innerHTML = turnRow();
    const sign = box.querySelector(".turn .exit-sign b");
    const target = box.querySelector(".turn .turn-txt, .turn .road, .turn [class*=badge], .turn .tl-badge");
    const turn = box.querySelector(".turn");
    return { km: t.km, exit: sign ? sign.textContent : "", text: turn ? turn.textContent : "", targetHtml: turnTarget(t) };
  }, c);
  let ok;
  if (c.skipTo != null) ok = got.km === c.skipTo;
  else {
    const tgt = got.targetHtml.replace(/<[^>]+>/g, "").replace(/\s+/g, "");
    ok = tgt.includes(c.target.replace(/\s+/g, "")) && !/^A\d/.test(c.target) === !/^A\d/.test(tgt) && got.exit === c.exit;
    if (ok && c.roads[0] && c.target !== c.roads[0][0] && tgt.includes(c.roads[0][0])) ok = false; // never the motorway you leave
    if (ok && c.turnRoads && tgt.includes(c.turnRoads[0][0])) ok = false;
    if (ok && c.expectKm != null && got.km !== c.expectKm) ok = false;
    if (ok && c.noText && got.text.includes(c.noText)) ok = false;
  }
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${c.name}\n      row: ${JSON.stringify(got.text)} exit ${JSON.stringify(got.exit)} turn at ${got.km}`);
}
// Passing from movement (0.48.1): a route north 1 km, then a right turn east 1 km. Fixes every 10 m
// (~1 s at 36 km/h) with the heading of travel; the turn at km 1.0 must stop being shown within
// 30 m after the corner, not only after the 150 m safety net. And an exit at a slight angle (keep
// right, 15°) by moving away from its point.
for (const m of [
  { name: "Movement: right turn passed by turning", turn: [1.0, 1, "Oost", 0, 90, "", "Noord"], within: 0.03 },
  { name: "Movement: keep right (15°) passed by moving away", turn: [1.0, 13, "", 0, 15, "", "A27"], within: 0.04 },
]) {
  const got = await page.evaluate((m) => {
    const lat0 = 52, lon0 = 5, dLat = 1 / 111.2, dLon = 1 / (111.2 * Math.cos(52 * Math.PI / 180));
    state.stations = []; state.roadOverride = null;
    state.route = { distanceKm: 2, coords: [[lon0, lat0], [lon0, lat0 + dLat], [lon0 + dLon, lat0 + dLat]], km: [0, 1, 2], min: [0, 1, 2],
      roads: [], exits: [], borders: [], turns: [m.turn, [2, 10, "", 0, 0, "", ""]] };
    state.user = { km: 0, min: 0, offKm: 0, acc: 5, at: Date.now() };
    let gone = null;
    for (let k = 0.5; k <= 1.3; k += 0.01) {
      const p = pointAtKm(k);
      state.user = { ...state.user, km: k, at: Date.now(), lonlat: p };
      state.heading = k < 1.0 ? 0 : 90;
      trackTurnPassing(p, 5);
      const t = nextTurn();
      if (gone == null && (!t || t.km !== 1.0)) gone = k;
    }
    return gone;
  }, m);
  const ok = got != null && got - 1.0 <= m.within + 1e-9 && got > 1.0 - 1e-9;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${m.name}\n      next instruction from km ${got?.toFixed(2)}`);
}
// ---- 0.54 (test drive 29 Nov): via points, the projection window, the two-line row, angles in town.
let extra = 0;
const check = (name, ok, detail) => { extra++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
// Points along a line [[lon, lat], ...] every `stepM` metres, `sideM` to the right of it, with the heading of travel.
const R_KM = 6371, toR = (d) => d * Math.PI / 180;
const hav = ([a, b], [c, d]) => 2 * R_KM * Math.asin(Math.sqrt(Math.sin(toR(d - b) / 2) ** 2 + Math.cos(toR(b)) * Math.cos(toR(d)) * Math.sin(toR(c - a) / 2) ** 2));
const brg = ([a, b], [c, d]) => (Math.atan2(Math.sin(toR(c - a)) * Math.cos(toR(d)), Math.cos(toR(b)) * Math.sin(toR(d)) - Math.sin(toR(b)) * Math.cos(toR(d)) * Math.cos(toR(c - a))) * 180 / Math.PI + 360) % 360;
function alongLine(line, fromKm, toKm, stepM, sideM = 2) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + hav(line[i - 1], line[i]));
  const out = [];
  for (let k = fromKm; k <= toKm + 1e-9; k += stepM / 1000) {
    let i = cum.findIndex((c) => c >= k); if (i <= 0) i = 1; if (i < 0) i = line.length - 1;
    const t = (k - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1), a = line[i - 1], b = line[i];
    const h = brg(a, b), lon = a[0] + t * (b[0] - a[0]), lat = a[1] + t * (b[1] - a[1]);
    const r = toR(h + 90), dLat = (sideM / 1000) * Math.cos(r) / 111.2, dLon = (sideM / 1000) * Math.sin(r) / (111.2 * Math.cos(toR(lat)));
    out.push({ p: [lon + dLon, lat + dLat], h, k });
  }
  return out;
}
// In the page: feed fixes through onPosition() on a fake clock (1 s apart unless dt is given) and record what
// the driver would see. Reroutes are counted, not made.
await page.evaluate(() => {
  window.__drive = (fixes) => {
    const real = Date.now;
    let t = window.__t || 1.8e12;
    Date.now = () => t;
    window.__reroutes = window.__reroutes || 0;
    const out = [];
    try {
      for (const f of fixes) {
        t += (f.dt ?? 1) * 1000;
        onPosition(f.p, f.acc ?? 5, f.h ?? null, f.v ?? null);
        const nt = nextTurn();
        const box = document.createElement("div"); box.innerHTML = turnRow();
        out.push({ km: +state.user.km.toFixed(3), off: +(state.user.offKm * 1000).toFixed(0), vias: (state.vias || []).length,
          viaRow: viasAhead().length, arrived: !!state.arrived, turnKm: nt?.km ?? null, turnType: nt?.type ?? null, via: !!nt?.via,
          flag: !!box.querySelector(".turn-marker path[d^='M7 4h11']"), viaIcon: !!box.querySelector(".turn-marker circle"),
          text: box.querySelector(".turn")?.textContent || "", small: box.querySelector(".then")?.textContent || "", offCount: state.offCount });
      }
    } finally { window.__t = t; Date.now = real; }
    return out;
  };
  window.__setup = (route, extra) => {
    window.__t = 1.8e12; window.__reroutes = 0;
    reroute = async () => { window.__reroutes++; state.lastRerouteAt = Date.now(); };
    celebrateArrival = () => { state.arrived = true; };
    updateLocation = () => {};
    Object.assign(state, { stations: [], roadOverride: null, arrived: false, arrivalDone: false, wasAway: false, offCount: 0, lastRerouteAt: 0, plannedAt: 0, stillSince: null, heading: null },
      { route: JSON.parse(JSON.stringify(route)), user: { km: 0, min: 0, offKm: 0, acc: null, at: null } }, extra || {});
  };
});

const soft = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, `error: ${String(e.message || e).split("\n")[0]}`); } };
await soft("Out and back", async () => {
// 1. Out and back to a via along two carriageways 30 m apart (start = destination): the km stays on the leg
//    you drive, the via stays until you're there, the via's arrive step shows as the via, no arrival at it.
{
  const lat0 = 52.0, lon0 = 5.0, dLon = 1 / (111.2 * Math.cos(toR(lat0))), off = 0.03 / 111.2;
  const coords = [[lon0, lat0], [lon0 + 2 * dLon, lat0], [lon0 + 2 * dLon, lat0 + off], [lon0, lat0 + off]];
  const km = [0, 2, 2.03, 4.03], min = [0, 2, 2.05, 4.1];
  const route = { distanceKm: 4.03, coords, km, min, roads: [], exits: [], borders: [], viaKms: [2.0], viaKm: 2.0,
    turns: [[1.0, 6, "Heenweg", 0, 0, "", "Heenweg"], [2.0, 10, "", 0, -180, "", "Heenweg"], [2.03, 1, "Terugweg", 0, 90, "", "Heenweg"], [4.03, 10, "", 0, null, "", "Terugweg"]] };
  const via = { label: "Keerpunt, Ergens", lon: lon0 + 2 * dLon, lat: lat0 + off / 2 };
  await page.evaluate(([r, v]) => __setup(r, { vias: [v], to: { label: "Thuis, Ergens", lon: r.coords[0][0], lat: r.coords[0][1] + 0.00001 } }), [route, via]);
  const out = await page.evaluate((f) => __drive(f), alongLine(coords.slice(0, 2), 0.05, 1.90, 14, 3).map((x) => ({ p: x.p, h: x.h, v: 14 })));
  const maxKm = Math.max(...out.map((o) => o.km));
  if (process.env.DEBUG) console.log(JSON.stringify(out.map((o) => [o.km, o.off, o.vias])));
  check("Out and back: km stays on the outbound leg (30 m from the return leg)", out.every((o, i) => i === 0 || o.km >= out[i - 1].km - 0.01) && maxKm < 1.92,
    `km ${out[0].km} → ${out.at(-1).km}, max ${maxKm}`);
  check("Out and back: via row stays, no reroute, no arrival on the way there", out.every((o) => o.vias === 1 && o.viaRow === 1 && !o.arrived && o.offCount === 0)
    && await page.evaluate(() => __reroutes) === 0);
  const last = out.at(-1);
  check("Out and back: the via's arrive step shows as the via (icon, name), not the flag", last.turnKm === 2.0 && last.via && last.viaIcon && !last.flag && /Keerpunt/.test(last.text), JSON.stringify(last));
  // At the via and back: reached, then km continues on the return leg, arrival only at the end.
  const there = [...alongLine(coords.slice(0, 2), 1.91, 2.0, 5, 3), ...alongLine(coords.slice(1, 4), 0, 0.03, 5, 0)].map((x) => ({ p: x.p, h: x.h, v: 4 }));
  const back = alongLine(coords.slice(2), 0.01, 1.95, 14, 3).map((x) => ({ p: x.p, h: x.h, v: 14 }));
  const out2 = await page.evaluate((f) => __drive(f), [...there, ...back]);
  check("Out and back: via reached at the far end, km on the return leg after it", out2.at(-1).vias === 0 && out2.at(-1).km > 3.5 && !out2.some((o) => o.arrived),
    `km ${out2.at(-1).km}, vias ${out2.at(-1).vias}`);
  const out3 = await page.evaluate((f) => __drive(f), alongLine(coords.slice(2), 1.96, 2.0, 5, 0).map((x) => ({ p: x.p, h: x.h, v: 3 })));
  check("Out and back: arrival at the end (= the start)", out3.at(-1).arrived, JSON.stringify(out3.at(-1)));
}
});
await soft("Round trip", async () => {
// 2. Round trip with two vias, standing still at a via: no arrival there; and at the start no arrival either.
{
  const lat0 = 52.0, lon0 = 5.0, dLon = 1 / (111.2 * Math.cos(toR(lat0))), dLat = 1 / 111.2;
  const coords = [[lon0, lat0], [lon0 + dLon, lat0], [lon0 + dLon, lat0 + dLat], [lon0, lat0 + dLat], [lon0, lat0 + 0.0002]];
  const route = { distanceKm: 3.98, coords, km: [0, 1, 2, 3, 3.98], min: [0, 1, 2, 3, 4], roads: [], exits: [], borders: [], viaKms: [1, 2], viaKm: 1,
    turns: [[1, 10, "", 0, -90, "", "A-straat"], [1, 0, "B-straat", 0, -90, "", "A-straat"], [2, 10, "", 0, -90, "", "B-straat"], [2, 0, "C-straat", 0, -90, "", "B-straat"], [3, 0, "D-straat", 0, -90, "", "C-straat"], [3.98, 10, "", 0, null, "", "D-straat"]] };
  const vias = [{ label: "Een, Plaats", lon: coords[1][0], lat: coords[1][1] }, { label: "Twee, Plaats", lon: coords[2][0], lat: coords[2][1] }];
  await page.evaluate(([r, v]) => __setup(r, { vias: v, to: { label: "Thuis, Plaats", lon: r.coords[0][0], lat: r.coords[0][1] } }), [route, vias]);
  const start = await page.evaluate((p) => __drive([{ p, v: 0 }, { p, v: 0, dt: 25 }]), coords[0]);
  check("Round trip: no arrival at the start (= destination)", !start.at(-1).arrived && start.at(-1).km < 0.05, JSON.stringify(start.at(-1)));
  const toVia = alongLine(coords.slice(0, 2), 0.02, 0.985, 14, 2).map((x) => ({ p: x.p, h: x.h, v: 14 }));
  const still = Array.from({ length: 30 }, () => ({ p: [coords[1][0] - 0.0001, coords[1][1]], v: 0, h: null }));
  const o = await page.evaluate((f) => __drive(f), [...toVia, ...still]);
  check("Round trip: standing still at a via is no arrival, the via counts as reached", !o.some((x) => x.arrived) && o.at(-1).vias === 1, JSON.stringify(o.at(-1)));
}
});
await soft("Town", async () => {
// 3. A right-angle turn in town at 30 km/h, a fix every second, no heading from the phone: passed within
//    ~20 m after the corner (the third rule: on the road after the step, heading along it).
{
  const lat0 = 52, lon0 = 5, dLat = 1 / 111.2, dLon = 1 / (111.2 * Math.cos(toR(52)));
  const coords = [[lon0, lat0], [lon0, lat0 + 0.4 * dLat], [lon0 + 0.4 * dLon, lat0 + 0.4 * dLat]];
  for (const [name, angle] of [["angle from the route (90)", 90], ["angle wrong in an old route (-29)", -29], ["angle missing (null)", null]]) {
    const route = { distanceKm: 0.8, coords, km: [0, 0.4, 0.8], min: [0, 1, 2], roads: [], exits: [], borders: [],
      turns: [[0.4, 1, "Oost", 0, angle, "", "Noord"], [0.8, 10, "", 0, null, "", "Oost"]] };
    await page.evaluate((r) => __setup(r, { vias: [], to: { label: "Eind", lon: r.coords[2][0], lat: r.coords[2][1] } }), route);
    // As iOS gives them between buildings: accuracy 65 m, a few metres off the line, no heading.
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2;
    const fixes = [...alongLine(coords.slice(0, 2), 0.25, 0.4, 8.3, 1.5), ...alongLine(coords.slice(1), 0.0083, 0.1, 8.3, 1.5)]
      .map((x) => ({ p: [x.p[0] + rnd() * 3 / 68000, x.p[1] + rnd() * 3 / 111200], h: null, v: null, acc: 65 }));
    const out = await page.evaluate((f) => __drive(f), fixes);
    const i = out.findIndex((o) => o.turnKm !== 0.4);
    const pastM = i < 0 ? null : (out[i].km - 0.4) * 1000;
    check(`Town: right-angle turn at 30 km/h without phone heading, ${name}: passed within 20 m`, pastM != null && pastM <= 20 && pastM >= 0, `passed ${pastM?.toFixed(0)} m after the corner`);
  }
  const fixed = await page.evaluate(() => [stepAngle(1, -29), stepAngle(1, null), stepAngle(0, -85), stepAngle(5, -3), stepAngle(13, -81)]);
  check("Angle fallback for old routes: right −29 → 90, null → 90, left −85 kept, slight right −3 → 30, keep stays", JSON.stringify(fixed) === "[90,90,-85,30,-81]", JSON.stringify(fixed));
}
});
await soft("Row", async () => {
// 4. The two-line row: on an N road no exit box; a following step within 1 km on the small line; a knooppunt
//    without a number; nothing overlaps at 320 px.
{
  const base = { distanceKm: 100, coords: [[5, 52], [5.1, 52.5]], km: [0, 100], min: [0, 60], borders: [] };
  const rows = await page.evaluate((base) => {
    const res = {};
    const row = (r, km) => {
      Object.assign(state, { stations: [], roadOverride: null, route: { ...base, ...r }, user: { km, min: 0, offKm: 0, acc: 10, at: Date.now() } });
      const box = document.createElement("div"); box.innerHTML = turnRow();
      return { text: box.querySelector(".turn")?.textContent || "", small: box.querySelector(".then")?.textContent || "", exit: box.querySelector(".turn .exit-sign b")?.textContent || "" };
    };
    res.nroad = row({ roads: [{ ref: "N237", country: "NL", fromKm: 0, toKm: 20 }, { ref: "A28", country: "NL", fromKm: 21, toKm: 60 }],
      exits: [[16, "18", "Utrecht-Lunetten"]], turns: [[4, 0, "Universiteitsweg, N412", 0, -80, "", "Amersfoortseweg, N237"]] }, 0.2);
    res.then = row({ roads: [], exits: [], turns: [[10, 1, "De Polder", 0, 80, "", "Rondweg"], [10.3, 0, "Plantagepolder", 0, -85, "", "De Polder"]] }, 9.5);
    res.motorway = row({ roads: [{ ref: "A27", country: "NL", fromKm: 0, toKm: 40 }], exits: [[12, "18", "Utrecht-Lunetten"], [30, "17", "Utrecht-Zuid"]],
      turns: [[30.1, 13, "A27", 0, 15, "", "A27"], [32, 1, "Waterlinieweg", 0, 80, "", ""]] }, 10);
    // 13 Dec 10:06 (app 0.63.0, route to Lodewijk van Deysselhove as #f7fejw): A12 westbound, exit 17 (Utrecht-Zuid /
    // Kanaleneiland, Europalaan) to the A.C. Verhoefweg; the row read "1.7 km 17 A.C. Verhoef… / daarna 250 m A.C. Verhoefweg".
    res.verhoef = row({ roads: [{ ref: "A12", country: "NL", fromKm: 14.1, toKm: 16.2 }], exits: [[15.1, "18", "Utrecht-Lunetten"], [16.12, "17", "Utrecht-Kanaleneiland"]],
      turns: [[14.06, 13, "A12", 0, 1, "", "A27"], [16.15, 13, "A12", 0, 10, "", "A12"], [16.4, 12, "A.C. Verhoefweg", 0, -20, "", "A12"], [16.9, 7, "Herman Heijermanshove", 3, -89, "r", "Galecopperlaan"]] }, 14.45);
    // The same as the routing service names it: the slip road and Europalaan/Taludweg all "A12", A.C. Verhoefweg only
    // ~2 km on (Remco: "eerst onder andere over de Taludweg voordat je bij de A.C. Verhoefweg bent").
    res.verhoefReal = row({ roads: [{ ref: "A12", country: "NL", fromKm: 14.1, toKm: 16.2 }], exits: [[15.1, "18", "Utrecht-Lunetten"], [16.12, "17", "Utrecht-Kanaleneiland"]],
      turns: [[14.06, 13, "A12", 0, 1, "", "A27"], [16.15, 13, "A12", 0, 10, "", "A12"], [16.4, 12, "A12", 0, -20, "", "A12"], [18.3, 13, "A.C. Verhoefweg", 0, 10, "", "A12"], [18.6, 7, "Herman Heijermanshove", 3, -89, "r", "Galecopperlaan"]] }, 14.45);
    res.verhoefFar = row({ roads: [{ ref: "A12", country: "NL", fromKm: 14.1, toKm: 16.2 }], exits: [[15.1, "18", "Utrecht-Lunetten"], [16.12, "17", "Utrecht-Kanaleneiland"]],
      turns: [[14.06, 13, "A12", 0, 1, "", "A27"], [16.15, 13, "A12", 0, 10, "", "A12"], [17.6, 0, "A.C. Verhoefweg", 0, -80, "", "A12"]] }, 14.45);
    res.rijnsweerd = row({ roads: [{ ref: "A27", country: "NL", fromKm: 0, toKm: 10.7 }, { ref: "A28", country: "NL", fromKm: 10.7, toKm: 40 }],
      exits: [[10.2, "", "Rijnsweerd"], [10.5, "18", "Utrecht-Lunetten"]], turns: [[10.63, 13, "A28", 0, 9, "", "A27"]] }, 9.2);
    return res;
  }, base);
  check("Row on an N road: no exit box, no exit line", !/18|Utrecht/.test(rows.nroad.text + rows.nroad.small), JSON.stringify(rows.nroad));
  check("Row: the step after it within 1 km goes on the small line", /then/.test(rows.then.small) && /Plantagepolder/.test(rows.then.small) && /300 m/.test(rows.then.small), JSON.stringify(rows.then));
  check("Row on a motorway (0.64): no small line for the next exit you pass", rows.motorway.small === "", JSON.stringify(rows.motorway));
  check("Exit 17 (13 Dec): big line \"17 Utrecht-Kanaleneiland\", not the street", rows.verhoef.exit === "17" && /Kanaleneiland/.test(rows.verhoef.text) && !/Verhoef/.test(rows.verhoef.text), JSON.stringify(rows.verhoef));
  check("Exit 17 (13 Dec): the fork 250 m on goes on the small line with the street", /then/.test(rows.verhoef.small) && /250 m/.test(rows.verhoef.small) && /Verhoefweg/.test(rows.verhoef.small), JSON.stringify(rows.verhoef));
  check("Exit 17 as routed (13 Dec): the fork 250 m on has no street from 2 km further", /then/.test(rows.verhoefReal.small) && /250 m/.test(rows.verhoefReal.small) && !/Verhoef/.test(rows.verhoefReal.small + rows.verhoefReal.text) && /Kanaleneiland/.test(rows.verhoefReal.text), JSON.stringify(rows.verhoefReal));
  check("Exit 17, next step 1.45 km on: no small line at all", rows.verhoefFar.small === "" && /Kanaleneiland/.test(rows.verhoefFar.text), JSON.stringify(rows.verhoefFar));
  check("Knooppunt Rijnsweerd A27 → A28: target A28, no exit number", /A28/.test(rows.rijnsweerd.text) && rows.rijnsweerd.exit === "", JSON.stringify(rows.rijnsweerd));
  // Layout at 320 px: the big line's target isn't cut, the small line fits, the row is no taller than before.
  await page.setViewportSize({ width: 320, height: 640 });
  const lay = await page.evaluate((base) => {
    $("start").hidden = true; $("drive").hidden = false;
    Object.assign(state, { stations: [], roadOverride: null, route: { ...base, roads: [{ ref: "A2", country: "NL", fromKm: 0, toKm: 50 }, { ref: "N201", country: "NL", fromKm: 50.6, toKm: 70 }],
      exits: [[50.4, "4", "Vinkeveen"]], turns: [[50.5, 13, "A2", 0, 15, "", "A2"], [50.9, 7, "Herenweg", 2, 10, "r", "N201"]] },
      user: { km: 49.2, min: 0, offKm: 0, acc: 10, at: Date.now() } });
    const el = $("youRow"); el.innerHTML = turnRow();
    const r = el.getBoundingClientRect(), big = el.querySelector(".turn"), badge = big.querySelector(".rb") || big.lastElementChild, small = el.querySelector(".then");
    return { w: r.width, h: r.height, bigOver: big.scrollWidth > big.clientWidth + 1, badgeRight: badge.getBoundingClientRect().right, rowRight: r.right,
      small: small?.textContent || "", smallOver: small ? small.getBoundingClientRect().right > r.right + 1 : false };
  }, base);
  check("Layout at 320 px: target badge not cut, small line inside the row, height within the 54 px marker", !lay.bigOver && lay.badgeRight <= lay.rowRight + 1 && !lay.smallOver && lay.h <= 66, JSON.stringify(lay));
}
  // A reroute (a new plan from where you are) keeps every via not yet reached, and drops a reached one.
  const bodies = await page.evaluate(() => {
    const sent = [];
    const realApi = api;
    api = async (path, body) => { if (path === "/plan") { sent.push(body); return { route: { distanceKm: 5, coords: [[5, 52], [5.05, 52]], km: [0, 5], min: [0, 5], viaKms: body.via ? [2] : [], turns: [], roads: [], borders: [] }, stations: [], brands: ["ionity"] }; } return {}; };
    const restore = { addNdwSites, addExtraSites, roadsFromMap }; addNdwSites = addExtraSites = roadsFromMap = () => {};
    return (async () => {
      try {
        state.to = { label: "Eind", lon: 5.05, lat: 52 }; state.vias = [{ label: "Tussen, Plaats", lon: 5.02, lat: 52 }];
        await plan([5, 52]);
        state.vias = [];
        await plan([5.03, 52]);
        return sent.map((b) => (b.via || []).length);
      } finally { api = realApi; Object.assign(window, restore); addNdwSites = restore.addNdwSites; addExtraSites = restore.addExtraSites; roadsFromMap = restore.roadsFromMap; }
    })();
  });
  check("Reroute: an unreached via goes with the new plan, a reached one not", JSON.stringify(bodies) === "[1,0]", JSON.stringify(bodies));
});
await soft("f7fejw", async () => {
// 5. The real route of 29 Nov (#f7fejw, Houten → Nieuwegein via → Houten; not in the repo: tools/fixtures/ is
//    local only). The fixes of 11:03-11:07, then on over the via street and back.
const fxPath = new URL("./fixtures/route-f7fejw.json", import.meta.url);
let fx = null;
try { fx = JSON.parse(readFileSync(fxPath, "utf8")); } catch (_) { console.log("skip The real route f7fejw: tools/fixtures/route-f7fejw.json not found"); }
if (fx) {
  // The Worker's angles (0.24.0) on the real geometry against the table of the test drive doc.
  const { writeFileSync, unlinkSync } = await import("fs");
  const wsrc = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8").replace(/export default \{/, "const __def = {") + "\nexport { turnsOf, cumulativeProfile };\n";
  const wtmp = new URL(`../src/.test-turns-${process.pid}.mjs`, import.meta.url);
  writeFileSync(wtmp, wsrc);
  try {
    const W = await import(wtmp.href);
    const { km, min } = W.cumulativeProfile(fx.geometry, fx.segments);
    const turns = W.turnsOf({ coords: fx.geometry, km, min, steps: fx.segments.flatMap((s) => s.steps) });
    const real = { "17.11": 89, "28.82": 76, "28.70": -85, "27.90": 85, "26.35": 88, "29.20": 88, "5.37": -77, "16.15": 1, "14.32": -25, "0.25": 89, "4.35": -84, "16.61": -89 };
    const off = Object.entries(real).filter(([k, r]) => { const t = turns.find((x) => x[0].toFixed(2) === k); return !t || t[4] == null || Math.abs(((t[4] - r + 540) % 360) - 180) > 15; });
    check("Worker turnsOf on #f7fejw: every angle within 15° of the full-geometry table", !off.length, off.length ? `off: ${off.map(([k]) => k).join(", ")}` : "");
    const viaStep = turns.find((x) => x[1] === 10 && x[0] < 29);
    check("Worker turnsOf on #f7fejw: the via's arrive step has flag v, the last one not", viaStep && viaStep[5].includes("v") && !turns.at(-1)[5].includes("v"));
  } finally { try { unlinkSync(wtmp); } catch (_) {} }
  const appRoute = fx.route; // as the app stored it with Worker 0.23.0 (old angles, no flag v, no viaList)
  const vias = [{ label: "Lodewijk van Deysselhove, Nieuwegein", lon: fx.request.via[0][0], lat: fx.request.via[0][1] }];
  const to = { label: "Plantagepolder 10, Houten", lon: fx.request.to[0], lat: fx.request.to[1] };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(([r, v, t]) => { __setup(r, { vias: v, to: t }); state.user = { km: 14.2, min: 17, offKm: 0, acc: 5, at: 1.8e12, lonlat: [5.1083, 52.06004] }; window.__t = 1.8e12; }, [appRoute, vias, to]);
  // The screenshot fixes (11:03 → 11:07), a minute apart (no km jump allowed: at most speed × time on).
  const shots = [[5.10830, 52.06004, 200], [5.10636, 52.05720, 161], [5.09685, 52.05159, 250], [5.09086, 52.05411, 300], [5.08939, 52.05355, 120]];
  // Between 11:03 and 11:04 one fix sat nearer to the return leg than to the thinned outbound line: made here
  // where the two thinned A12 legs come closest (they cross near km 14.46), just on the return leg's side.
  // 0.53.2 jumps to km 19.7 there and stays (as on the screenshot of 11:04: 9.5 km left instead of 15).
  const bulge = await page.evaluate(() => {
    // Where the outbound A12 and the return leg come closest between km 14.2 and 14.7.
    let best = null;
    for (let ka = 14.2; ka < 14.7; ka += 0.01) {
      const a = pointAtKm(ka);
      for (let k = 18; k < 22; k += 0.01) { const b = pointAtKm(k), d = haversine(a, b); if (!best || d < best.d) best = { a, b, d, k, ka }; }
    }
    const f = 0.5 + 0.01 / best.d;
    return { p: [best.a[0] + f * (best.b[0] - best.a[0]), best.a[1] + f * (best.b[1] - best.a[1])], gap: Math.round(best.d * 1000), ka: best.ka, k: best.k };
  });
  const fixes = shots.map(([lon, lat, h], i) => ({ p: [lon, lat], h, v: 8, dt: i ? 60 : 1 }));
  fixes.splice(1, 0, { p: bulge.p, h: 255, v: 25, dt: 8 });
  const all = await page.evaluate((f) => __drive(f), fixes);
  const o = all.filter((_, i) => i !== 1);
  check(`#f7fejw: a fix nearer to the return leg where the thinned legs meet (${bulge.gap} m apart, km ${bulge.ka.toFixed(2)}): no jump`, all[1].km < 15.5 && o[1].km < 15.5, `km ${all.slice(0, 3).map((x) => x.km).join(" → ")}`);
  check("#f7fejw 11:04: km on the outbound leg (14.74), not on the return leg (19.8)", Math.abs(o[1].km - 14.74) < 0.15, `km ${o.map((x) => x.km).join(" → ")}`);
  check("#f7fejw 11:03-11:07: the via row stays, no reroute, no arrival", o.every((x) => x.viaRow === 1 && !x.arrived) && await page.evaluate(() => __reroutes) === 0,
    JSON.stringify(o.map((x) => [x.km, x.viaRow, x.off])));
  check("#f7fejw 11:07: 200 m before the via the row shows the via (icon and name), not the destination's flag",
    o.at(-1).via && o.at(-1).viaIcon && !o.at(-1).flag && /Lodewijk/.test(o.at(-1).text) && !/Plantagepolder/.test(o.at(-1).text), JSON.stringify(o.at(-1)));
  // On over the via street to the turning point and back (the real geometry, 3 m to the right, 5 m/s), heading from the phone.
  const g = fx.geometry;
  const toVia = alongLine(g.slice(273, 281), 0.0, 0.249, 5, 2).map((x) => ({ p: x.p, h: x.h, v: 5 }));
  const away = alongLine(g.slice(280, 300), 0.005, 0.62, 5, 2).map((x) => ({ p: x.p, h: x.h, v: 5 }));
  const o2 = await page.evaluate((f) => __drive(f), [...toVia, ...away]);
  const atVia = o2.findIndex((x) => x.vias === 0);
  check("#f7fejw via street: km stays on the outbound leg up to the via, the via is then reached", atVia > 0 && o2.slice(0, atVia).every((x) => x.km <= 16.9),
    `reached at fix ${atVia}, km ${o2[Math.max(0, atVia - 1)]?.km}`);
  check("#f7fejw after the via: km continues on the return leg, no confetti, no reroute", o2.at(-1).km > 17.3 && !o2.some((x) => x.arrived) && await page.evaluate(() => __reroutes) === 0,
    `km at the end ${o2.at(-1).km}`);
  // Back towards the A12 after the via: the turn onto the A12 (18.33) names the A12 (the timeline has one A12
  // stretch for both ways, 14.1-24.5; 0.53 took it for the slip road of the exit before the via and showed nothing).
  const a12 = await page.evaluate(() => { const t = turnAt(state.route.turns.findIndex((x) => x[0] === 18.33)); return turnTarget(t).replace(/<[^>]+>/g, ""); });
  check("#f7fejw: after the via, the turn onto the A12 (18.33) shows A12", a12 === "A12", JSON.stringify(a12));
  const hh = o2.findIndex((x) => x.turnKm !== null && x.turnKm > 17.11);
  const hhKm = hh < 0 ? null : o2[hh].km;
  check("#f7fejw: the turn right onto Herman Heijermanshove (17.11) passes as you turn (within 25 m)", hhKm != null && hhKm - 17.11 <= 0.025, `next instruction from km ${hhKm}`);
}
});

// 6. "Easy to reach" behind an exit (0.55). Route #8hpxnv (29 Nov 12:40) drove the A12 westbound past
//    Fastned Ravensewetering (NL-FAS-50102, 52.04992, 5.12219): ~200 m south of the A12 at exit 18, a
//    business park reachable from both directions via the exit. 0.54 called it the other side (left,
//    within 500 m) → "+8 min omrijden (keren)". Now "the other side" only counts within 80 m of the line;
//    further out it's via the exit and only the detour (8 > 6 min) decides whether Easy to reach shows it.
await soft("easy to reach", async () => {
  const r = await page.evaluate(() => {
    // An A12-like line: straight west along lat 52.0518 from lon 5.16 to 5.08 (≈ 5.5 km), driven westbound.
    const coords = [], km = [], min = [];
    for (let i = 0; i <= 40; i++) { coords.push([5.16 - i * 0.002, 52.0518]); km.push(i * 0.137); min.push(i * 0.137 * 0.6); }
    state.route = { distanceKm: km.at(-1), coords, km, min, roads: [], borders: [], turns: [] };
    state.user = { km: 0, min: 0, offKm: 0, acc: 10, at: Date.now() };
    const st = (id, lat, lon, detourMin, extra = {}) => ({ id, brand: "fastned", country: "NL", lat, lon, alongKm: 2.6, alongMin: 1.6,
      offRouteKm: Math.round(haversine([lon, lat], [lon, 52.0518]) * 100) / 100, detourMin, toKm: 3.2, toMin: 4, status: {}, ...extra });
    const one = (s) => ({ side: sideOf(s), exit: s._exitSide, reach: reachOf(s), easy: onMySide(s), dm: detourOf(s), off: s.offRouteKm,
      row: (() => { const b = document.createElement("div"); b.innerHTML = stationRow({ primary: s, members: [s] }); const d = b.querySelector(".dmin"); return d ? d.className : ""; })() });
    return {
      raven8: one(st("NL-FAS-50102", 52.04992, 5.12219, 8)),
      raven5: one(st("NL-FAS-50102b", 52.04992, 5.12219, 5)),
      close8: one(st("other-carriageway", 52.0514, 5.12219, 8)),     // 44 m south: by the other carriageway
      close4: one(st("other-carriageway-4", 52.0514, 5.12219, 4)),   // the same with a short detour (exit both ways)
      dietm9: one(st("dietmannsried-like", 52.0158, 5.12219, 9)),    // 4 km off: since 0.56.1 off your route (> 1 km)
      exit09: one(st("business-park-0.9km", 52.0437, 5.12219, 9)),   // 0.9 km off behind an exit, no extraKm
      dietmTown: one(st("dietmannsried-town", 52.0158, 5.12219, 9, { mwKm: null })), // 4 km off, no motorway within 400 m (0.56.2)
      mine3: one(st("own-service-area", 52.0530, 5.12219, 3)),       // 133 m north: your own side, pull-in taken off
    };
  });
  const R = r.raven8;
  check("Easy to reach: Ravensewetering (≈210 m left of the A12, +8 min) is via an exit, not \"keren\"", R.side === "left" && R.reach === "exit" && !/round/.test(R.row), JSON.stringify(R));
  check("Easy to reach: Ravensewetering at +8 min is hidden by the 6-minute limit", R.easy === false && R.dm === 8, JSON.stringify(R));
  check("Easy to reach: Ravensewetering at +5 min is shown, via an exit", r.raven5.easy && r.raven5.reach === "exit", JSON.stringify(r.raven5));
  check("Easy to reach: 44 m left (the other carriageway), +8 min stays \"keren\" (red)", r.close8.reach === "roundtrip" && !r.close8.easy && /round/.test(r.close8.row), JSON.stringify(r.close8));
  check("Easy to reach: 44 m left with +4 min is an exit usable both ways, shown", r.close4.reach === "exit" && r.close4.easy, JSON.stringify(r.close4));
  check("Easy to reach: 4 km off with +9 min is off your route since 0.56.1 (\"turn around\", red), hidden", r.dietm9.reach === "roundtrip" && !r.dietm9.easy && /round/.test(r.dietm9.row), JSON.stringify(r.dietm9));
  check("Easy to reach: 4 km off in a village (no motorway within 400 m, Dietmannsried) is via an exit, not red (0.56.2)", r.dietmTown.reach === "exit" && !/round/.test(r.dietmTown.row), JSON.stringify(r.dietmTown));
  check("Easy to reach: 0.9 km off with +9 min (behind an exit) is via an exit, hidden, not red", r.exit09.reach === "exit" && !r.exit09.easy && !/round/.test(r.exit09.row), JSON.stringify(r.exit09));
  check("Easy to reach: own side 133 m off, +3 min → straight in (pull-in taken off), shown", r.mine3.reach === "route" && r.mine3.easy && r.mine3.dm === 1, JSON.stringify(r.mine3));
});

// 7. Off your route along another road (0.56). Route #33tvum (29 Nov 13:37, Houten → Lodewijk van Deysselhove
//    over the A27 north and the A12 west; tools/fixtures/route-33tvum.json, local only): 0.55 called every
//    charger "via an exit". Jutphaas (A2) lies past the destination, De Forten on the A12 east of Lunetten,
//    De Knoest / De Kroon on the A27 south of where the route joins it: you drive off along a road the route
//    doesn't take → "turn around" (red) again. Ravensewetering (behind exit 18 of the A12, which the route
//    drives) stays "via an exit". extraKm (A→S + S→B − A→B) is estimated from the screenshot's distances (A→S)
//    and the map (S→B), so these cases also pin the thresholds until real values come from Worker 0.25.
await soft("off along another road", async () => {
  let fx = null;
  try { fx = JSON.parse(readFileSync(new URL("./fixtures/route-33tvum.json", import.meta.url), "utf8")); } catch (_) {}
  const r = await page.evaluate((fx) => {
    const out = {};
    const one = (s) => ({ reach: reachOf(s), easy: onMySide(s), off: s.offRouteKm, along: s.alongKm, side: sideOf(s), exit: s._exitSide,
      row: (() => { const b = document.createElement("div"); b.innerHTML = stationRow({ primary: s, members: [s] }); const d = b.querySelector(".dmin"); return d ? d.className : ""; })() });
    const mk = (id, lat, lon, detourMin, extraKm, more = {}) => {
      const pr = projectPoint(lat, lon);
      return { id, brand: "fastned", country: "NL", lat, lon, alongKm: Math.round(pr.km * 10) / 10, alongMin: Math.round(pr.min),
        offRouteKm: Math.round(pr.d * 100) / 100, detourMin, extraKm, toKm: 3, toMin: 4, status: {}, ...more };
    };
    if (fx) {
      const a = fx.app.route;
      state.route = { ...a, turns: a.turns || [] };
      state.user = { km: 0, min: 0, offKm: 0, acc: 10, at: Date.now() };
      out.jutphaas = one(mk("jutphaas", 52.01765, 5.06824, 13, null));       // past the destination: no extraKm needed
      out.jutphaasX = one(mk("jutphaas-x", 52.01765, 5.06824, 13, 16.3));
      out.forten = one(mk("de-forten", 52.06115, 5.17853, 7, 11));
      out.kroon = one(mk("de-kroon", 52.01428, 5.11923, 12, 8.6));
      out.knoest = one(mk("de-knoest", 52.01427, 5.12238, 11, 10.5));
      out.raven = one(mk("ravensewetering", 52.04992, 5.12219, 8, 1.0));
      out.ravenNull = one(mk("ravensewetering-old", 52.04992, 5.12219, 8, null)); // a Worker before 0.25: as 0.55
      out.forten5 = one(mk("de-forten-short", 52.06115, 5.17853, 5, 11));    // ≤ 6 min stays an exit (Easy to reach)
      // #9ugu3r (13:57, the same trip): the real extraKm from the debug card
      out.forten9 = one(mk("de-forten-9ugu3r", 52.06115, 5.17853, 7, 6.8));
      out.bunnik9 = one(mk("bunnik-9ugu3r", 52.061035, 5.205139, 10, 11));
      out.ravenExtra = one(mk("ravensewetering-3km", 52.04992, 5.12219, 8, 3.5)); // even 3.5 km extra stays an exit
      // 0.56.2: by a motorway (from /motorways) → turn around; not by one → only the extra distance decides
      out.bunnikMw = one(mk("bunnik-mw", 52.061035, 5.205139, 10, 11, { mwKm: 0.15 }));
      out.fortenMw = one(mk("de-forten-mw", 52.06115, 5.17853, 7, 6.8, { mwKm: 0.03 }));
      out.jutMw = one(mk("jutphaas-mw", 52.01765, 5.06824, 13, 16.3, { mwKm: 0.05 }));
      out.townNoMw = one(mk("town-4km", 52.061035, 5.205139, 10, 11, { mwKm: null }));      // the same spot without a motorway
      out.townLoop = one(mk("town-loop", 52.061035, 5.205139, 10, 16, { mwKm: null }));     // no motorway, but a loop: 16 > 14
    }
    // Synthetic: 0.8 km off behind an exit you pass, local road ~1.3× straight there and back (extra 2.4 km).
    const coords = [], km = [], min = [];
    for (let i = 0; i <= 40; i++) { coords.push([5.16 - i * 0.002, 52.0518]); km.push(i * 0.137); min.push(i * 0.137 * 0.6); }
    state.route = { distanceKm: km.at(-1), coords, km, min, roads: [], borders: [], turns: [] };
    out.dietm = one(mk("exit-0.8km", 52.0446, 5.12219, 9, 2.4));
    return out;
  }, fx);
  if (fx) {
    check("#33tvum: Jutphaas (A2, past the destination) is \"turn around\", red", r.jutphaas.reach === "roundtrip" && /round/.test(r.jutphaas.row), JSON.stringify(r.jutphaas));
    check("#33tvum: Jutphaas with its extra distance is \"turn around\" too", r.jutphaasX.reach === "roundtrip", JSON.stringify(r.jutphaasX));
    check("#33tvum: De Forten (A12 east of Lunetten) is \"turn around\"", r.forten.reach === "roundtrip" && /round/.test(r.forten.row), JSON.stringify(r.forten));
    check("#33tvum: De Kroon (A27 south) is \"turn around\"", r.kroon.reach === "roundtrip", JSON.stringify(r.kroon));
    check("#33tvum: De Knoest (A27 south) is \"turn around\"", r.knoest.reach === "roundtrip", JSON.stringify(r.knoest));
    check("#33tvum: Ravensewetering (behind exit 18 of the A12) stays \"via an exit\", not red", r.raven.reach === "exit" && !/round/.test(r.raven.row), JSON.stringify(r.raven));
    check("#33tvum: without extraKm (older Worker) Ravensewetering is as in 0.55", r.ravenNull.reach === "exit", JSON.stringify(r.ravenNull));
    check("#9ugu3r: De Forten (2.19 km off, 6.8 km extra) is \"turn around\"", r.forten9.reach === "roundtrip" && /round/.test(r.forten9.row), JSON.stringify(r.forten9));
    check("#9ugu3r: Bunnik Supercharger (4.0 km off, 11 km extra) is \"turn around\"", r.bunnik9.reach === "roundtrip" && /round/.test(r.bunnik9.row), JSON.stringify(r.bunnik9));
    check("0.56.2: Bunnik by the A12 (motorway 0.15 km) is \"turn around\"", r.bunnikMw.reach === "roundtrip", JSON.stringify(r.bunnikMw));
    check("0.56.2: De Forten by the A12 is \"turn around\"", r.fortenMw.reach === "roundtrip", JSON.stringify(r.fortenMw));
    check("0.56.2: Jutphaas by the A2 is \"turn around\"", r.jutMw.reach === "roundtrip", JSON.stringify(r.jutMw));
    check("0.56.2: 4 km off with no motorway within 400 m (a village behind the exit) is \"via an exit\"", r.townNoMw.reach === "exit" && !/round/.test(r.townNoMw.row), JSON.stringify(r.townNoMw));
    check("0.56.2: no motorway, but 16 km extra at 4 km off (more than a straight there and back) is \"turn around\"", r.townLoop.reach === "roundtrip", JSON.stringify(r.townLoop));
    check("#9ugu3r: Ravensewetering (0.74 km off) with 3.5 km extra stays \"via an exit\"", r.ravenExtra.reach === "exit", JSON.stringify(r.ravenExtra));
    check("#33tvum: De Forten with a short detour (5 min) stays an exit and Easy to reach shows it", r.forten5.reach === "exit" && r.forten5.easy, JSON.stringify(r.forten5));
  } else console.log("  (skipped the #33tvum cases: tools/fixtures/route-33tvum.json not there)");
  check("Off route: 0.8 km off behind an exit you pass (extra 2.4 km) stays \"via an exit\"", r.dietm.reach === "exit", JSON.stringify(r.dietm));
});

// 8. The motorway lookup (0.56.2): only chargers over 1 km off with a detour over 6 min are asked, once.
await soft("motorway lookup", async () => {
  const r = await page.evaluate(async () => {
    const calls = [];
    const realApi = api;
    api = async (path, body) => { calls.push({ path, ids: body.points.map((p) => p.id) }); return { near: Object.fromEntries(body.points.map((p) => [p.id, p.id === "far-mw" ? 0.12 : null])), failed: 0 }; };
    try {
      const list = [
        { id: "far-mw", lat: 52.06, lon: 5.2, offRouteKm: 4, detourMin: 10 },
        { id: "far-town", lat: 52.0, lon: 5.2, offRouteKm: 3, detourMin: 9 },
        { id: "close", lat: 52.05, lon: 5.12, offRouteKm: 0.7, detourMin: 8 },
        { id: "short", lat: 52.05, lon: 5.3, offRouteKm: 3, detourMin: 5 },
      ];
      const n1 = await fetchMotorways(list);
      const n2 = await fetchMotorways(list); // already known: no second call
      return { calls, n1, n2, mw: list.map((s) => [s.id, s.mwKm === undefined ? "unasked" : s.mwKm]) };
    } finally { api = realApi; }
  });
  check("Motorways: only far chargers with a detour over 6 min are asked, once", r.calls.length === 1 && JSON.stringify(r.calls[0].ids) === '["far-mw","far-town"]' && r.n2 === 0, JSON.stringify(r));
  check("Motorways: the answer is kept per charger (km or null)", JSON.stringify(r.mw) === '[["far-mw",0.12],["far-town",null],["close","unasked"],["short","unasked"]]', JSON.stringify(r.mw));
});

// 9. Roundabouts (0.58, Remco 1 Dec, De Rede in Houten: the next instruction came only far past it). The route runs
//    east; a roundabout from km 0.50 to its exit at km 0.54, the next instruction at km 1.20. The "continue" step at
//    the exit isn't in route.turns, so until 0.57 the roundabout was held to min(next step, entry + 0.5) = km 1.00.
await soft("roundabout", async () => {
  const lat0 = 52.02, lon0 = 5.14, dLon = 1 / (111.2 * Math.cos(toR(lat0)));
  const coords = [[lon0, lat0], [lon0 + 1.5 * dLon, lat0]];
  const base = { distanceKm: 1.5, coords, km: [0, 1.5], min: [0, 2], roads: [], exits: [], borders: [] };
  const turns = [[0.5, 7, "De Rede", 2, 5, "", "De Rede"], [1.2, 0, "De Staart", 0, -90, "", "De Rede"], [1.5, 10, "", 0, null, "", "De Staart"]];
  const fixes = alongLine(coords, 0.3, 1.1, 10, 2).map((x) => ({ p: x.p, h: x.h, v: 10 }));
  const goneAt = (out) => out.find((o) => o.turnKm !== 0.5)?.km ?? null;
  for (const [label, route] of [
    ["exit from the step names (stored routes)", { ...base, turns, stepNames: [[0, "De Rede"], [0.5, "De Rede"], [0.54, "De Rede"], [1.2, "De Staart"]] }],
    ["exit from the Worker (0.28: turns[i][7])", { ...base, turns: [[...turns[0], 0.542], ...turns.slice(1)] }],
    ["no exit known: at most 150 m past the entry", { ...base, turns }],
  ]) {
    await page.evaluate(([r]) => __setup(r, { vias: [], to: { label: "Ergens", lon: r.coords[1][0], lat: r.coords[1][1] } }), [route]);
    const out = await page.evaluate((f) => __drive(f), fixes);
    const g = goneAt(out), max = /150 m/.test(label) ? 0.69 : 0.6;
    check(`Roundabout: ${label}: the next instruction comes right after the exit`, g != null && g > 0.5 && g <= max, `from km ${g}`);
  }
});

// 10. Towns as via (0.58): the centre goes along on every plan (also a reroute); reached in the town too.
await soft("town via", async () => {
  const r = await page.evaluate(async () => {
    const bodies = [];
    const realApi = api;
    api = async (path, body) => { bodies.push(JSON.parse(JSON.stringify(body))); throw new Error("stop"); };
    const zeist = { label: "Zeist, Utrecht, Nederland", exact: false, lat: 52.0574, lon: 5.2381, cLat: 52.0893, cLon: 5.2330, r: 4.5, snapped: true, pass: true };
    const fresh = { label: "Doorn, Utrecht, Nederland", exact: false, lat: 52.033, lon: 5.346, r: 3 };
    const old = { label: "Bunnik, Utrecht, Nederland", exact: false, lat: 52.06, lon: 5.19, snapped: true };
    const street = { label: "Lodewijk van Deysselhove 1, Nieuwegein", exact: true, lat: 52.0528, lon: 5.0914 };
    Object.assign(state, { to: { label: "Wageningen", lat: 51.97, lon: 5.66 }, vias: [street, zeist, fresh, old] });
    try { await plan([5.19, 52.06], ["ionity"]); } catch (_) {}
    api = realApi;
    // Reached in the town: 1.5 km from the centre (the snapped point on the A12 is 3.6 km away).
    const lonlat = [5.2330, 52.0893 - 1.5 / 111.2];
    state.route = { distanceKm: 50, coords: [[5.19, 52.06], [5.66, 51.97]], km: [0, 50], min: [0, 50], viaKms: [10], turns: [] };
    state.vias = [{ ...zeist }];
    checkViaReached(lonlat, { km: 2 });
    const inTown = state.vias.length === 0;
    state.vias = [{ ...zeist }];
    checkViaReached([5.2330, 52.0893 - 2.5 / 111.2], { km: 2 });
    const outside = state.vias.length === 1;
    return { body: bodies[0], inTown, outside };
  });
  const b = r.body || {};
  check("Town via: the centre is sent, not the point snapped last time", JSON.stringify(b.via?.[1]) === "[5.233,52.0893]" && JSON.stringify(b.via?.[2]) === "[5.346,52.033]", JSON.stringify(b.via));
  check("Town via: snapped on every plan, a street and an old snapped via (no centre) not", JSON.stringify(b.viaSnap) === "[false,true,true,false]", JSON.stringify(b.viaSnap));
  check("Town via: the town's size goes along", JSON.stringify(b.viaR) === "[null,4.5,3,null]", JSON.stringify(b.viaR));
  check("Town via: reached within 2 km of the centre, not at 2.5 km", r.inTown && r.outside, JSON.stringify(r));
});

// 11. Exits on the stored routes of 1 Dec (0.58), with the routing service's own road list (the map lookup had
//     failed at 08:17, debug line R… / Rr2). Local fixtures only (they hold a home address).
await soft("exits 1 Dec", async () => {
  const load = (id) => { try { return JSON.parse(readFileSync(new URL(`./fixtures/route-${id}.json`, import.meta.url), "utf8")).app.route; } catch (_) { return null; } };
  const r2 = load("2d56u9"), r8 = load("h8mvg8");
  if (!r2 || !r8) { console.log("  (skipped the 1 Dec exit cases: tools/fixtures/route-2d56u9.json / route-h8mvg8.json not there)"); return; }
  const rows = await page.evaluate(([r2, r8]) => {
    const at = (route, k) => {
      Object.assign(state, { route: JSON.parse(JSON.stringify(route)), stations: [], roadOverride: null, vias: [], to: { label: "Wageningen", lat: 51.97, lon: 5.66 } });
      state.user = { km: k, min: 0, offKm: 0, acc: 5, at: Date.now(), lonlat: pointAtKm(k) };
      const t = nextTurn(); const box = document.createElement("div"); box.innerHTML = turnRow();
      return { km: t?.km, left: t ? motorwayLeft(t) : null, text: box.querySelector(".turn")?.textContent.replace(/\s+/g, " ").trim() };
    };
    return { papendorp: at(r2, 0.1), rijnsweerd: at(r2, 14.2), lunetten: at(r2, 11.2), ede: at(r2, 50.5), verhoef: at(r8, 11.0), stay: at(r8, 9.6) };
  }, [r2, r8]);
  check("#2d56u9: the A12 exit to Papendorp at km 0.47 is shown (0.57: \"700 m Papendorpseweg\", the fork after it)", rows.papendorp.km === 0.47 && rows.papendorp.left === "A12" && /Papendorpseweg/.test(rows.papendorp.text), JSON.stringify(rows.papendorp));
  check("#2d56u9: knooppunt Rijnsweerd shows A28 (0.57: N412)", rows.rijnsweerd.km === 14.38 && /A28/.test(rows.rijnsweerd.text) && !/N412/.test(rows.rijnsweerd.text), JSON.stringify(rows.rijnsweerd));
  check("#2d56u9: knooppunt Lunetten A12 → A27 and the Ede exit to the N781 as before", /A27/.test(rows.lunetten.text) && rows.ede.left === "A12" && /N781/.test(rows.ede.text), JSON.stringify([rows.lunetten, rows.ede]));
  check("#h8mvg8: the A12 exit to the A.C. Verhoefweg is an exit; the keep left before it stays on the A12", rows.verhoef.left === "A12" && /Verhoefweg/.test(rows.verhoef.text) && rows.stay.km !== 9.72, JSON.stringify([rows.verhoef, rows.stay]));
});

// 12. Roundabouts and street names (0.65, Remco 13 Dec). De Rede in Houten, northbound as #f7fejw's return leg: the
//     routing service says "keep left onto De Rede" 17.5 m before "enter the roundabout, 1st exit"; with the Worker's
//     angle of the full geometry (over 20°) the app showed "keep left", then "0 m" the roundabout.
await soft("roundabout approach", async () => {
  const r = await page.evaluate(() => {
    const lat0 = 52.02, lon0 = 5.14, dLon = 1 / (111.2 * Math.cos(52.02 * Math.PI / 180));
    const base = { distanceKm: 2, coords: [[lon0, lat0], [lon0 + 2 * dLon, lat0]], km: [0, 2], min: [0, 3], roads: [], exits: [], borders: [] };
    const row = (turns, km) => {
      Object.assign(state, { stations: [], roadOverride: null, vias: [], route: { ...base, turns }, user: { km, min: 0, offKm: 0, acc: 10, at: Date.now() } });
      const t = nextTurn(); const box = document.createElement("div"); box.innerHTML = turnRow();
      return { km: t?.km, round: !!t?.round, text: box.querySelector(".turn")?.textContent || "", small: box.querySelector(".then")?.textContent || "", smallRound: !!box.querySelector(".then circle") };
    };
    const rede = [[0.3, 1, "De Rede", 0, 49, "", "De Staart"], [0.8, 12, "De Rede", 0, -24, "", "De Rede"], [0.818, 7, "De Rede", 1, 1, "r", "De Rede"], [1.6, 1, "Rondweg", 0, 56, "", "De Rede"]];
    return {
      before: row(rede, 0.5),
      then: row(rede, 0.2),
      // A keep that isn't followed by a roundabout stays an instruction.
      fork: row([[0.8, 12, "De Rede", 0, -24, "", "De Rede"], [1.2, 1, "Rondweg", 0, 80, "", "De Rede"]], 0.4),
    };
  });
  check("De Rede (13 Dec): the keep left 18 m before the roundabout isn't an instruction; the roundabout is next", r.before.km === 0.818 && r.before.round, JSON.stringify(r.before));
  check("De Rede: after the right turn the small line shows the roundabout, not keep left", r.then.km === 0.3 && r.then.smallRound, JSON.stringify(r.then));
  check("A keep left without a roundabout right after it is still shown", r.fork.km === 0.8, JSON.stringify(r.fork));
});
// Exit 17 of the A12 westbound with street names from the map (stubbed Overpass): the slip road (unnamed link), the
// Europalaan, the Taludweg; a crossing street and a street 60 m beside the route must not count.
await soft("street names", async () => {
  const r = await page.evaluate(async () => {
    const lat0 = 52.06, lon0 = 5.1, dLon = 1 / (111.32 * Math.cos(lat0 * Math.PI / 180)), dLat = 1 / 110.57;
    const P = (km, offM = 0) => ({ lon: lon0 + km * dLon, lat: lat0 + offM / 1000 * dLat });
    const route = { distanceKm: 4, coords: [[lon0, lat0], [lon0 + 4 * dLon, lat0]], km: [0, 4], min: [0, 4], borders: [],
      roads: [{ ref: "A12", country: "NL", fromKm: 0, toKm: 1.05 }], exits: [[0.98, "17", "Utrecht-Kanaleneiland"]],
      turns: [[1.0, 13, "A12", 0, 15, "", "A12"], [1.25, 12, "A12", 0, -20, "", "A12"], [3.0, 13, "A.C. Verhoefweg", 0, 10, "", "A12"], [3.4, 0, "Herman Heijermanshove", 0, -80, "", "Galecopperlaan"]] };
    const way = (id, name, hw, pts) => ({ type: "way", id, tags: { name, highway: hw }, geometry: pts });
    const asked = [];
    const real = overpass;
    overpass = async (q) => { asked.push(q); return { elements: [
      way(1, "Dwarsweg", "residential", [P(1.4, -300), P(1.4, 300)]),
      way(2, "Parallelweg", "residential", [P(1.2, 60), P(2.2, 60)]),
      way(3, "Europalaan", "secondary", [P(1.55), P(2.4)]),
      way(4, "Taludweg", "secondary", [P(2.4), P(3.05)]),
      way(5, "A.C. Verhoefweg", "secondary", [P(3.0), P(3.4)]),
    ] }; };
    try {
      Object.assign(state, { stations: [], roadOverride: null, vias: [], to: { label: "Nieuwegein", lon: lon0 + 4 * dLon, lat: lat0 }, route });
      await streetsFromMap(route);
    } finally { overpass = real; }
    state.user = { km: 0.4, min: 0, offKm: 0, acc: 10, at: Date.now() };
    const box = document.createElement("div"); box.innerHTML = turnRow();
    return { streets: route.stepStreets, asked: asked.length, text: box.querySelector(".turn")?.textContent || "", small: box.querySelector(".then")?.textContent || "" };
  });
  check("Streets from the map: the fork on the slip road leads onto the Europalaan (not the crossing or the street beside)", r.streets?.[1] === "Europalaan", JSON.stringify(r.streets));
  check("Streets from the map: one query for a short route", r.asked === 1, String(r.asked));
  check("Exit 17 with the map's streets: \"17 Utrecht-Kanaleneiland\", then 250 m Europalaan", /17/.test(r.text) && /Kanaleneiland/.test(r.text) && /250 m/.test(r.small) && /Europalaan/.test(r.small) && !/Verhoef/.test(r.text + r.small), JSON.stringify(r));
});

// 13. Roundabout exits counted on the map (0.66, Remco 13 Dec 11:15/11:17): a turbo roundabout mapped with a way per
//     lane; the routing service drove the inner lane and said "1st exit" for straight on, where a driver counts the road
//     to the right first. Stubbed Overpass: outer ring and inner lane (both junction=roundabout), a lane link, a footway,
//     an entry-only one-way road and a dual carriageway (in and out 8 m apart) must not add exits.
await soft("roundabout exits", async () => {
  const r = await page.evaluate(async () => {
    const lat0 = 52.02, lon0 = 5.15, dLon = 1 / (111.32 * Math.cos(lat0 * Math.PI / 180)), dLat = 1 / 110.57;
    const C = [lon0 + 1 * dLon, lat0]; // middle of the roundabout, 1 km east of the start
    const at = (deg, m) => ({ lon: C[0] + Math.cos(deg * Math.PI / 180) * m / 1000 * dLon, lat: C[1] + Math.sin(deg * Math.PI / 180) * m / 1000 * dLat });
    let id = 100;
    const nodes = new Map();
    const node = (deg, m) => { const k = `${deg}/${m}`; if (!nodes.has(k)) nodes.set(k, { id: id++, g: at(deg, m) }); return nodes.get(k); };
    const way = (wid, tags, list) => ({ type: "way", id: wid, tags, nodes: list.map((n) => n.id), geometry: list.map((n) => n.g) });
    const outer = [], inner = [];
    for (let d = 0; d <= 360; d += 30) outer.push(node(d % 360, 22));
    for (let d = 90; d <= 270; d += 30) inner.push(node(d, 15)); // inner lane: west half only, anticlockwise
    const elements = [
      way(1, { highway: "primary", junction: "roundabout" }, outer),
      way(2, { highway: "primary", junction: "roundabout" }, inner),
      way(3, { highway: "primary", oneway: "yes" }, [node(270, 15), node(300, 22)]), // lane link inner -> outer
      way(10, { highway: "primary", name: "De Rede" }, [node(180, 22), node(180, 300)]), // west: in
      way(11, { highway: "secondary", oneway: "yes" }, [node(270, 22), node(270, 300)]), // south: out only
      way(12, { highway: "secondary", oneway: "yes" }, [node(240, 300), node(240, 22)]), // south-west: in only
      way(13, { highway: "footway" }, [node(330, 22), node(330, 200)]),
      way(14, { highway: "primary", oneway: "yes" }, [node(0, 22), node(0, 300)]), // east: out
      way(15, { highway: "primary", oneway: "yes" }, [node(30, 300), node(30, 22)]), // east, other carriageway: in
      way(16, { highway: "residential" }, [node(90, 22), node(90, 300)]), // north
    ];
    const route = (endDeg) => {
      const pts = [[lon0, lat0], [at(180, 22).lon, at(180, 22).lat], [at(endDeg, 22).lon, at(endDeg, 22).lat], [at(endDeg, 300).lon, at(endDeg, 300).lat]];
      const km = [0]; for (let j = 1; j < pts.length; j++) km.push(km[j - 1] + Math.hypot((pts[j][0] - pts[j - 1][0]) / dLon, (pts[j][1] - pts[j - 1][1]) / dLat));
      const k0 = km[1], k1 = km[2];
      return { distanceKm: km[3], coords: pts, km, min: km.map((x) => x), roads: [], exits: [], borders: [], stepStreets: {},
        turns: [[k0, 7, "", 1, 0, "r", "De Rede", k1], [km[3], 10, "", 0, 0, "", ""]] };
    };
    const real = overpass, asked = [];
    overpass = async (q) => { asked.push(q); return { elements }; };
    const res = {};
    try {
      for (const [name, deg] of [["straight", 0], ["left", 90], ["right", 270]]) {
        const rt = route(deg);
        Object.assign(state, { stations: [], roadOverride: null, vias: [], route: rt, user: { km: 0.5, min: 0, offKm: 0, acc: 10, at: Date.now() } });
        await roundExitsFromMap(rt);
        res[name] = { n: rt.roundExits?.[0], shown: turnAt(0).exitNo };
      }
    } finally { overpass = real; }
    return { ...res, asked: asked.length, q: asked[0] };
  });
  check("Turbo roundabout: straight on is the 2nd exit (the road to the right first), not the routing service's 1st", r.straight?.n === 2 && r.straight?.shown === 2, JSON.stringify(r));
  check("Turbo roundabout: left is the 3rd exit, right the 1st (footway, entry-only road, lane link and the other carriageway not counted)", r.left?.n === 3 && r.right?.n === 1, JSON.stringify(r));
  check("Roundabout exits: one query per route, roundabouts and their attached roads", r.asked === 3 && /junction~/.test(r.q) && /way\(bn\.n\)/.test(r.q), String(r.asked));
});

await browser.close();
const total = CASES.length + 2 + extra;
console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
process.exit(failed ? 1 : 0);
