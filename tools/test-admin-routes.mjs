// Worker 0.24.0 / usage page 0.14.0: the latest stored debug routes (GET /admin/routes, KV metadata on /plan's
// stored route), and /status without a 500. Worker in Node with a fake KV; the usage page in headless Chromium.
// Usage: node tools/test-admin-routes.mjs   (PLAYWRIGHT / CHROME as in test-turns.mjs)
import { createRequire } from "module";
import { readFileSync, writeFileSync, unlinkSync } from "fs";
const require = createRequire(import.meta.url);
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };

// ---- The Worker, as a module with a few functions exported (and a switch to make statusForMany throw).
const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8")
  .replace("async function statusForMany(stations, env) {", "async function statusForMany(stations, env) {\n  if (globalThis.__boom) throw new TypeError(\"boom\");")
  .replace("async function handleNearby(request, env) {", "async function handleNearby(request, env) {\n  if (globalThis.__boom2) throw new Error();")
  + "\nexport { debugRouteMeta, handleRoutesList, detourItems, handleMotorways, placeTownVias, townKm, nearestOnLine, turnsOf };\n";
const tmp = new URL(`../src/.test-admin-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }

// A fake KV: get/put/list with metadata and expiration; list() pages 3 keys at a time, in name order like KV.
function fakeKv() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? m.get(k).v : null; },
    async put(k, v, o = {}) { m.set(k, { v, meta: o.metadata, exp: o.expirationTtl ? Math.floor(Date.now() / 1000) + o.expirationTtl : undefined }); },
    async delete(k) { m.delete(k); },
    async list({ prefix = "", cursor } = {}) {
      const all = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = cursor ? Number(cursor) : 0, page = all.slice(from, from + 3);
      const keys = page.map((k) => ({ name: k, ...(m.get(k).exp ? { expiration: m.get(k).exp } : {}), ...(m.get(k).meta ? { metadata: m.get(k).meta } : {}) }));
      const done = from + 3 >= all.length;
      return { keys, list_complete: done, cursor: done ? undefined : String(from + 3) };
    },
  };
}
// A fake D1 on node:sqlite (prepare/bind/run/all/first/batch), enough for err_log.
function fakeD1() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    first: async () => { const r = db.prepare(sql).get(...args); return r ? { ...r } : null; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (list) => { for (const x of list) await x.run(); return []; }, db };
}
const env = { ADMIN_TOKEN: "pw", ACCESS_SECRET: "test-secret", USAGE: fakeKv(), DB: fakeD1() };
const ctx = { waitUntil: () => {} };
const day = 86400;
const now = Date.now();
// Three with metadata (stored by 0.24.0), two without (older), out of name order on purpose.
const put = (id, at, meta) => env.USAGE.m.set(`debugroute:${id}`, { v: JSON.stringify({ id, at, worker: meta ? "0.24.0" : "0.23.0", request: { from: [5.2, 52.1], to: [5.16, 52.01], fromLabel: meta?.from, toLabel: meta?.to }, app: { route: { distanceKm: 29.3 } } }),
  meta: meta ? { at, ...meta } : undefined, exp: Math.floor(Date.parse(at) / 1000) + 30 * day });
put("aaaaaa", new Date(now - 3 * 3600e3).toISOString(), { from: "Panbos", to: "Plantagepolder 10", km: 29.3, vias: 1, via: "Lodewijk van Deysselhove", worker: "0.24.0", user: "Remco" });
put("zzzzzz", new Date(now - 1 * 3600e3).toISOString(), { from: "Houten", to: "Sautens", km: 912, vias: 0, worker: "0.24.0", user: "Remco" });
put("mmmmmm", new Date(now - 2 * 3600e3).toISOString(), { from: "", to: "52.0149, 5.1677", km: 13.4, vias: 1, worker: "0.24.0", user: "Remco" });
put("bbbbbb", new Date(now - 26 * 3600e3).toISOString(), null);
put("f7fejw", new Date(now - 2.5 * 3600e3).toISOString(), null);
env.USAGE.m.set("settings", { v: "{}" });

const get = (path, headers = {}) => W.default.fetch(new Request(`https://evailability.remco-dv.workers.dev${path}`, { headers }), env, ctx);
let res = await get("/admin/routes");
check("GET /admin/routes without the password: 401", res.status === 401);
res = await get("/admin/routes", { Authorization: "Bearer pw" });
const d = await res.json();
check("GET /admin/routes: all 5, newest first (by time, not by name), over 2 list pages", res.status === 200 && d.total === 5 && d.routes.map((r) => r.id).join() === "zzzzzz,mmmmmm,f7fejw,aaaaaa,bbbbbb",
  d.routes?.map((r) => `${r.id}@${r.at?.slice(11, 16)}`).join(" "));
const a = d.routes.find((r) => r.id === "aaaaaa"), f = d.routes.find((r) => r.id === "f7fejw");
check("A route stored by 0.24.0 carries its names, km, vias, via name, key name", a.meta && a.from === "Panbos" && a.to === "Plantagepolder 10" && a.km === 29.3 && a.vias === 1 && a.via === "Lodewijk van Deysselhove" && a.user === "Remco");
check("An older route (no metadata): its id and when it was stored (expiry − 30 days)", !f.meta && f.from === null && Math.abs(Date.parse(f.at) - (now - 2.5 * 3600e3)) < 2000, JSON.stringify(f));
// The metadata /plan stores: names cut, at most ~1000 bytes, coordinates when the app sends no names.
const long = "Lodewijk van Deysselhove 123, 3437 AB Nieuwegein, Utrecht, Nederland, Europa ".repeat(4);
const meta = W.debugRouteMeta({ from: [5.235, 52.1125], to: [5.1677, 52.0149], via: [[5.09, 52.05], [5.1, 52.06]], fromLabel: long, toLabel: long, viaLabels: [long, long] },
  { generatedAt: "2026-11-29T09:19:24.095Z", route: { distanceKm: 29.3 } }, { name: "Remco de Vijlder with a very long name indeed" });
check("KV metadata: under 1024 bytes, labels cut, 2 vias", JSON.stringify(meta).length <= 1000 && meta.vias === 2 && meta.from.length <= 40 && meta.from.endsWith("…") && meta.user.length <= 24, `${JSON.stringify(meta).length} bytes: ${JSON.stringify(meta)}`);
const meta2 = W.debugRouteMeta({ from: [5.235, 52.1125], to: [5.1677, 52.0149], via: [5.09, 52.05] }, { generatedAt: "x", route: { distanceKm: 1 } }, null);
check("KV metadata without names: coordinates; one via given as a point counts 1", meta2.from === "52.1125, 5.2350" && meta2.vias === 1, JSON.stringify(meta2));

// ---- /status: an unexpected error inside answers "failed" per charger, not a 500.
const post = (path, body) => W.default.fetch(new Request(`https://evailability.remco-dv.workers.dev${path}`, { method: "POST", headers: { "X-Access": "pw", "Content-Type": "application/json" }, body: JSON.stringify(body) }), env, ctx);
globalThis.__boom = true;
res = await post("/status", { stations: [{ id: "ocm-1", country: "NL", lat: 52, lon: 5, brand: "ionity" }, { id: "ocm-2", country: "DE", lat: 50, lon: 8, brand: "ionity" }] });
const st = await res.json();
globalThis.__boom = false;
check("/status with an unexpected error inside: 200, each charger failed with a note", res.status === 200 && st.status?.["ocm-1"]?.failed && st.status?.["ocm-2"]?.failed && /boom/.test(st.status["ocm-1"].note), `${res.status} ${JSON.stringify(st).slice(0, 160)}`);
res = await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/plan", { method: "POST", headers: { "X-Access": "pw" }, body: "{}" }), env, ctx);
const pe = await res.json();
check("An error answer always carries a message", res.status === 400 && typeof pe.error === "string" && pe.error.length > 0, JSON.stringify(pe));

// ---- The error log: every 5xx and the /status catch go to D1 err_log (and one JSON log line), with the ray.
const waits = [];
const ctx2 = { waitUntil: (p) => waits.push(p) };
const req = (path, init = {}) => new Request(`https://evailability.remco-dv.workers.dev${path}`, { ...init, headers: { "cf-ray": "8f3a1b2c3d4e5f60-AMS", "X-Access": "pw", "Content-Type": "application/json", ...(init.headers || {}) } });
globalThis.__boom2 = true;
res = await W.default.fetch(req("/nearby?d=abc123&v=0.54.0", { method: "POST", body: JSON.stringify({ at: [5, 52] }) }), env, ctx2);
const nb = await res.json();
globalThis.__boom2 = false;
await Promise.all(waits);
check("A thrown error without a message: 500 with a message and the ray", res.status === 500 && nb.error === "Error" && nb.ray === "8f3a1b2c3d4e5f60-AMS", JSON.stringify(nb));
let rows = env.DB.db.prepare("SELECT * FROM err_log ORDER BY at").all();
check("…and a row in err_log: ray, path, status, app version, device, the stack", rows.length >= 1 && rows.at(-1).ray === "8f3a1b2c3d4e5f60-AMS" && rows.at(-1).path === "/nearby" && rows.at(-1).status === 500 && rows.at(-1).app === "0.54.0" && rows.at(-1).dev === "abc123" && /handleNearby/.test(rows.at(-1).detail), JSON.stringify({ ...rows.at(-1), detail: rows.at(-1)?.detail?.slice(0, 60) }));
check("The /status catch also leaves a row (kind status)", env.DB.db.prepare("SELECT count(*) n FROM err_log WHERE kind = 'status'").get().n === 1);
env.DB.db.prepare("INSERT INTO err_log (at, ray, kind, path, status, msg) VALUES (?, 'old', 'request', '/x', 500, 'old one')").run(new Date(Date.now() - 15 * 86400000).toISOString());
await W.default.fetch(req("/nearby", { method: "POST", body: "{}", headers: { "cf-ray": "1111-AMS" } }), env, ctx2).then(() => {}); // a 400: not logged
globalThis.__boom2 = true; await W.default.fetch(req("/nearby", { method: "POST", body: JSON.stringify({ at: [5, 52] }), headers: { "cf-ray": "2222-AMS" } }), env, ctx2); globalThis.__boom2 = false;
await Promise.all(waits);
rows = env.DB.db.prepare("SELECT ray FROM err_log").all().map((r) => r.ray);
check("A 400 isn't logged; rows older than 14 days are dropped", !rows.includes("1111-AMS") && !rows.includes("old") && rows.includes("2222-AMS"), rows.join(", "));
res = await get("/admin/errors");
check("GET /admin/errors without the password: 401", res.status === 401);
res = await get("/admin/errors?hours=24", { Authorization: "Bearer pw" });
const ed = await res.json();
check("GET /admin/errors: newest first", res.status === 200 && ed.errors.length === 3 && ed.errors[0].ray === "2222-AMS", ed.errors.map((e) => `${e.ray}/${e.kind}`).join(", "));

// ---- The usage page: Settings → Debug routes shows the list; View opens one; Download saves its JSON.
const { chromium } = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const html = readFileSync(new URL("../admin.html", import.meta.url), "utf8");
const browser = await chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
for (const scheme of ["dark", "light"]) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: scheme, acceptDownloads: true });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  let lists = 0;
  await page.route("**/*", async (r) => {
    const u = new URL(r.request().url());
    if (u.hostname === "admin.test") return r.fulfill({ contentType: "text/html", body: html });
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
    if (u.pathname === "/admin/routes") { lists++; const x = await get("/admin/routes", { Authorization: r.request().headers().authorization || "" }); return r.fulfill({ status: x.status, headers: cors, contentType: "application/json", body: await x.text() }); }
    if (u.pathname.startsWith("/debug/route/")) { const id = u.pathname.slice(13); const v = env.USAGE.m.get(`debugroute:${id}`); return r.fulfill({ status: v ? 200 : 404, headers: cors, contentType: "application/json", body: v ? v.v : JSON.stringify({ error: "No routing result" }) }); }
    if (u.pathname === "/admin/errors") { const x = await get(u.pathname + u.search, { Authorization: r.request().headers().authorization || "" }); return r.fulfill({ status: x.status, headers: cors, contentType: "application/json", body: await x.text() }); }
    if (u.pathname === "/admin/usage") return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ days: [], today: { calls: {}, ors: {}, qos: {} }, unsaved: { calls: {}, ors: {}, qos: {} }, stored: true, limits: {}, plan: { paid: true } }) });
    if (u.pathname === "/admin/settings") return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ settings: [], values: {} }) });
    return r.fulfill({ headers: cors, contentType: "application/json", body: "{}" });
  });
  await page.addInitScript(() => { localStorage.setItem("evailability-admin-tab", "settings"); localStorage.setItem("evailability-admin-token", "pw"); });
  await page.goto("https://admin.test/admin.html");
  // Log in (the token may be stored under another key name; type it like a user would).
  if (await page.locator("#pw").isVisible()) { await page.fill("#pw", "pw"); await page.press("#pw", "Enter"); }
  await page.waitForSelector("#routeList .rl", { timeout: 5000 }).catch(() => {});
  // The Status tab: Worker errors, a row opens to the stack.
  await page.click('#tabs [data-tab="status"]');
  await page.waitForSelector("#errList details", { timeout: 3000 }).catch(() => {});
  const errRows = await page.$$eval("#errList summary", (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()));
  await page.click("#errList details summary");
  const pre = await page.textContent("#errList details pre").catch(() => "");
  check(`Usage page (${scheme}): Status → Worker errors lists 3, newest first, a row opens to the ray and stack`, errRows.length === 3 && /500 \/nearby · Error/.test(errRows[0]) && /handleNearby/.test(pre)
    && /ray 2222-AMS/.test(await page.textContent("#errList details .em")), errRows.join(" | "));
  if (scheme === "dark") await page.screenshot({ path: "/tmp/admin-errors.png", fullPage: true });
  await page.click('#tabs [data-tab="settings"]');
  await page.waitForTimeout(200);
  const rows = await page.$$eval("#routeList .rl", (els) => els.map((e) => e.querySelector(".rl-t").textContent.replace(/\s+/g, " ").trim()));
  check(`Usage page (${scheme}): Settings lists the 5 stored routes, newest first, with names`, rows.length === 5 && /#zzzzzz · Houten → Sautens/.test(rows[0]) && /#aaaaaa · Panbos → Plantagepolder 10/.test(rows[3]) && /no names yet/.test(rows[2]), rows.join(" | "));
  await page.click('[data-rview="aaaaaa"]');
  await page.waitForSelector("#routeView h2", { timeout: 3000 }).catch(() => {});
  const h2 = await page.textContent("#routeView h2").catch(() => "");
  check(`Usage page (${scheme}): View opens the route below`, /#aaaaaa/.test(h2), h2);
  await page.click('[data-rview="f7fejw"]');
  await page.waitForTimeout(300);
  const filled = await page.textContent('[data-rid="f7fejw"] .rl-t');
  check(`Usage page (${scheme}): an older row gets its names once viewed`, /52\.1000, 5\.2000 → 52\.0100, 5\.1600/.test(filled), filled.replace(/\s+/g, " "));
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 3000 }).catch(() => null), page.click('[data-rdown="zzzzzz"]')]);
  check(`Usage page (${scheme}): Download saves evailability-route-<id>.json`, dl && dl.suggestedFilename() === "evailability-route-zzzzzz.json", dl?.suggestedFilename());
  // Layout: nothing wider than the screen.
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  check(`Usage page (${scheme}): fits 390 px, one list call, no page errors`, wide <= 390 && lists === 1 && !errors.length, `width ${wide}, lists ${lists}, errors ${errors.join("; ")}`);
  if (scheme === "dark") await page.screenshot({ path: "/tmp/admin-routes.png", fullPage: false });
  await page.close();
}
// ---- The app: a server error shows its ray; every request carries the app version.
{
  const app = readFileSync(new URL("../evailability.html", import.meta.url), "utf8");
  const page = await browser.newPage();
  const urls = [];
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith("https://app.test/")) return r.fulfill({ contentType: "text/html", body: app });
    urls.push(u);
    if (/\/status\?/.test(u)) return r.fulfill({ status: 500, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ error: "boom", ray: "8f3a1b2c3d4e5f60-AMS" }) });
    return r.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  await page.goto("https://app.test/evailability.html");
  const msg = await page.evaluate(() => apiNow("/status", { stations: [] }).then(() => "no error", (e) => e.message));
  const tries = urls.filter((u) => /\/status\?/.test(u));
  check("App: a 500 is asked once more, then shows the ray; the URL carries v=<app version>", msg === "boom (ray 8f3a1b2c3d4e5f60)" && tries.length === 2 && new RegExp(`[?&]v=${(app.match(/name="app-version" content="([^"]+)"/) || [])[1]}(&|$)`).test(tries[0]), `${msg} · ${tries.length} tries · ${tries[0]}`);
  await page.close();
}

// ---- Worker 0.25.0: the detour lookup also returns extraKm = A→S + S→B − A→B in km (the app's "off your route").
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("/matrix/")) return realFetch(url, init);
    // rows A, S; columns S, B: durations in s, distances in m (A→S 13.3 km, S→B 6 km, A→B 3 km: Jutphaas-like)
    return new Response(JSON.stringify({ durations: [[1380, 400], [0, 480]], distances: [[13300, 3000], [0, 6000]] }), { headers: { "content-type": "application/json" } });
  };
  try {
    const res = await W.detourItems({ ORS_KEY: "k" }, [{ id: "jut-0.25", lat: 52.0177, lon: 5.0682, a: [5.11, 52.059], b: [5.0904, 52.053] }]);
    const d = res.get("jut-0.25");
    check("Worker 0.25: detour has extraKm = A→S + S→B − A→B (13.3 + 6 − 3 = 16.3 km), minutes as before", d && d.extraKm === 16.3 && d.min === 24 && d.toKm === 13.3, JSON.stringify(d));
  } finally { globalThis.fetch = realFetch; }
}

// ---- Worker 0.26.0: POST /motorways (Overpass, mocked): km to the nearest motorway within 400 m, else null; kept in KV.
{
  const realFetch = globalThis.fetch;
  let overpassCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("interpreter")) return realFetch(url, init);
    overpassCalls++;
    // An A12-like motorway along lat 52.0627 (Bunnik Supercharger 52.061035, 5.205139 is ~185 m south of it).
    return new Response(JSON.stringify({ elements: [{ type: "way", tags: { highway: "motorway", ref: "A12" },
      geometry: [{ lat: 52.0627, lon: 5.15 }, { lat: 52.0627, lon: 5.25 }] }] }), { headers: { "content-type": "application/json" } });
  };
  try {
    const call = async (points) => {
      const req = new Request("https://evailability.remco-dv.workers.dev/motorways", { method: "POST", headers: { Origin: "https://evailability.remco-dv.workers.dev", "content-type": "application/json" }, body: JSON.stringify({ points }) });
      return (await W.handleMotorways(req, env)).json();
    };
    const pts = [{ id: "bunnik", lat: 52.061035, lon: 5.205139 }, { id: "village", lat: 52.03, lon: 5.2 }];
    const a = await call(pts);
    check("Worker 0.26: /motorways gives the km to a motorway within 400 m (Bunnik ≈ 0.19) and null for none (village)", a.near.bunnik > 0.15 && a.near.bunnik < 0.22 && a.near.village === null && a.failed === 0, JSON.stringify(a));
    const kvKeys = [...env.USAGE.m.keys()].filter((k) => k.startsWith("mw1:"));
    const b = await call(pts);
    check("Worker 0.26: /motorways answers again from the cache (one Overpass round for both points, 2 KV keys)", overpassCalls > 0 && kvKeys.length === 2 && JSON.stringify(b.near) === JSON.stringify(a.near), `overpass calls ${overpassCalls}, keys ${kvKeys}`);
  } finally { globalThis.fetch = realFetch; }
}
// ---- Worker 0.28.0: a town via is put on the route that passes it (Zeist from Bunnik: the A12), else as before
//      on the main road nearest to its centre; a roundabout step carries its exit km.
{
  const realFetch = globalThis.fetch;
  const calls = [];
  // Bunnik → Wageningen along an A12-like line (lat 52.063 → 52.045 at Driebergen, then on); through Zeist's
  // centre: north on the N237 into Zeist and back.
  const A12 = [[5.19, 52.063], [5.233, 52.0571], [5.30, 52.045], [5.66, 51.97]];
  const VIA_ZEIST = [[5.19, 52.063], [5.20, 52.075], [5.225, 52.088], [5.233, 52.0893], [5.25, 52.08], [5.30, 52.045], [5.66, 51.97]];
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("/directions/")) return realFetch(url, init);
    const body = JSON.parse(init.body);
    calls.push(body);
    const line = body.coordinates.length === 2 ? A12 : VIA_ZEIST;
    const steps = body.coordinates.length === 2 ? [{ name: "A12", way_points: [0, 3], distance: 40000 }]
      : [{ name: "A27", way_points: [0, 1], distance: 2000 }, { name: "Amersfoortseweg, N237", way_points: [1, 2], distance: 3000 }, { name: "Hoofdstraat", way_points: [2, 4], distance: 1000 }, { name: "A12", way_points: [4, 6], distance: 30000 }];
    return new Response(JSON.stringify({ features: [{ geometry: { coordinates: line }, properties: { segments: [{ steps }], summary: { distance: 40000, duration: 1800 } } }] }), { headers: { "content-type": "application/json" } });
  };
  try {
    const zeist = [5.233, 52.0893], from = [5.19, 52.063], to = [5.66, 51.97];
    const v1 = [[...zeist]];
    const a = await W.placeTownVias({}, from, to, v1, [true], [4.5]);
    const dA = W.nearestOnLine(A12, zeist).d;
    check("Worker 0.28: Zeist from Bunnik is passed on the A12 (the via goes on that route, not into town)", a.viaPass[0] && a.tight[0] && Math.abs(v1[0][1] - 52.0571) < 0.002 && calls.length === 1 && calls[0].geometry_simplify === false,
      `via ${JSON.stringify(v1[0])}, ${dA.toFixed(2)} km from the centre, calls ${calls.length}`);
    calls.length = 0;
    const v2 = [[...zeist]];
    const b = await W.placeTownVias({}, from, to, v2, [true], [2]);
    check("Worker 0.28: a small town the route doesn't pass: as before, on the main road nearest the centre (N237)", !b.viaPass[0] && JSON.stringify(v2[0]) === "[5.225,52.088]" && calls.length === 2, JSON.stringify(v2[0]));
    calls.length = 0;
    const v3 = [[5.0914, 52.0528], [...zeist]];
    await W.placeTownVias({}, from, to, v3, [false, true], [null, 4.5]);
    check("Worker 0.28: a town after another via is judged from that via, a street via stays as it is", JSON.stringify(calls[0].coordinates[0]) === "[5.0914,52.0528]" && JSON.stringify(v3[0]) === "[5.0914,52.0528]", JSON.stringify(calls[0].coordinates));
    check("Worker 0.28: a town's size from its box (half the larger side + 1 km, 2-10 km)", W.townKm(52.09, 5.18, 52.06, 5.30, 52.12) === 5.1 && W.townKm(52.0, 5.0, 52.0, 5.01, 52.005) === 2 && W.townKm(52, 4, 51, 7, 53) === 10,
      `${W.townKm(52.09, 5.18, 52.06, 5.30, 52.12)} ${W.townKm(52.0, 5.0, 52.0, 5.01, 52.005)} ${W.townKm(52, 4, 51, 7, 53)}`);
    const route = { coords: [[5, 52], [5.001, 52], [5.0015, 52.0003], [5.003, 52.0003], [5.006, 52.0003]], km: [0, 0.0686, 0.1066, 0.2095, 0.4153],
      steps: [{ type: 11, way_points: [0, 1], name: "De Rede" }, { type: 7, way_points: [1, 3], name: "De Rede", exit_number: 2 }, { type: 6, way_points: [3, 4], name: "De Rede" }, { type: 10, way_points: [4, 4], name: "-" }] };
    const t = W.turnsOf(route).find((x) => x[1] === 7);
    check("Worker 0.28: a roundabout step carries the km of its exit (turns[i][7])", t && t[7] === 0.21 && t[0] === 0.07, JSON.stringify(t));
  } finally { globalThis.fetch = realFetch; }
}
await browser.close();
console.log(failed ? `${failed} of ${n} failed` : `all ${n} passed`);
process.exit(failed ? 1 : 0);
