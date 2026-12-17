// Worker 0.29.0 / usage page 0.16.0: the Timer card per job (GET /admin/timer "rows"): schedule, last success by
// whom (normal = the Worker, fallback = GitHub / Synology), last failure kept after recovery.
// Worker in Node with a fake KV and a fake D1 (node:sqlite), GitHub's API mocked; the card in headless Chromium.
// Usage: node tools/test-admin-timer.mjs [--shot out.png]   (PLAYWRIGHT / CHROME as in test-turns.mjs)
import { createRequire } from "module";
import { readFileSync, writeFileSync, unlinkSync } from "fs";
const require = createRequire(import.meta.url);
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };

const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8")
  .replace("async function installToken(env) {", "async function installToken(env) {\n  if (globalThis.__tok) return globalThis.__tok;")
  .replace("liveInfo = await runLive(", "liveInfo = await (globalThis.__runLive || runLive)(")
  .replace("const r = await runOccupancy(env, {", "const r = await (globalThis.__runOcc || runOccupancy)(env, {")
  .replace("const LIVE_WAIT_MS = 20000;", "const LIVE_WAIT_MS = globalThis.__liveWait || 20000;")
  .replace('let c = fresh ? undefined : memoGet("alerts");', 'let c = fresh || globalThis.__noMemo ? undefined : memoGet("alerts");')
  .replace("let watchLast = 0;", "let watchLast = 0; globalThis.__resetWatch = () => { watchLast = 0; };")
  .replace("async function notifyAdmin(env, msg, onlyEndpoint) {", "async function notifyAdmin(env, msg, onlyEndpoint) {\n  if (globalThis.__pushes) { globalThis.__pushes.push(msg); return [{ ok: true }]; }")
  + "\nexport { noteJob, timerRows, wakeFallback, occTick, watchdog };\n";
globalThis.__liveWait = 150; // read when the module loads
const tmp = new URL(`../src/.test-admin-timer-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }
const F = await import(new URL("../src/files-job.js", import.meta.url).href);

function fakeKv() {
  const m = new Map();
  return { m, async get(k) { return m.has(k) ? m.get(k) : null; }, async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
}
function fakeD1() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    all: async () => ({ results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    first: async (col) => { const r = db.prepare(sql).get(...args); return r ? (col ? r[col] : { ...r }) : null; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (list) => { for (const x of list) await x.run(); return []; }, db };
}
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
const min = 60000, h = 60 * min, h_ = h;
const env = { ADMIN_TOKEN: "pw", ACCESS_SECRET: "s", USAGE: fakeKv(), DB: fakeD1(), GH_APP_ID: "5812399" };
env.USAGE.m.set("settings", JSON.stringify({ paidUntil: "2026-12-31" }));
const sql = (q, ...a) => env.DB.db.prepare(q).run(...a);
// Worker 0.41.0: watchdog / timer / alerts-log live in D1 (kv_store) once written; read there first, then KV.
const store = { get(k) { try { const r = env.DB.db.prepare("SELECT body FROM kv_store WHERE key = ?").get(k); if (r) return r.body; } catch (_) {} return env.USAGE.m.has(k) ? env.USAGE.m.get(k) : undefined; },
  has(k) { return store.get(k) !== undefined; }, delete(k) { try { env.DB.db.prepare("DELETE FROM kv_store WHERE key = ?").run(k); } catch (_) {} env.USAGE.m.delete(k); } };
for (const q of ["CREATE TABLE occ_state (key TEXT PRIMARY KEY, body TEXT NOT NULL)", "CREATE TABLE live (cc TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT)",
  "CREATE TABLE files (name TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT, runner TEXT, info TEXT)", "CREATE TABLE occ_log (day TEXT NOT NULL, t TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (day, t))",
  "CREATE TABLE err_log (at TEXT NOT NULL, ray TEXT NOT NULL, kind TEXT, path TEXT, status INTEGER, msg TEXT, detail TEXT, app TEXT, dev TEXT, user TEXT, PRIMARY KEY (at, ray))"]) sql(q);
const st = (k, v) => sql("INSERT OR REPLACE INTO occ_state (key, body) VALUES (?, ?)", k, JSON.stringify(v));
st("hb:cloudflare", { at: iso(now - 3 * min), readings: 3356 });
st("hb:github", { at: iso(now - 50 * h), readings: 3000 });
st("profile", { v: 2, store: "d1", folded: ["2026-12-01"], last: { at: iso(now - 9 * h), dates: ["2026-12-01"], runner: "cloudflare" } });
st("files:closures", { at: iso(now - 2 * h), runner: "cloudflare", ok: true, msg: "NL 450, DE 47", secs: 34.8, lastFail: { at: iso(now - 20 * h), msg: "NL: HTTP 503; DE: timeout" } });
st("files:deindex", { at: iso(now - 4 * h), runner: "cloudflare", ok: false, msg: "OCPDB: 429" });
st("fail:fr", { at: iso(now - 30 * min), msg: "FR live: HTTP 502" });
sql("INSERT INTO live VALUES ('PT', ?, ?)", JSON.stringify({ at: iso(now - 4 * min), runner: "cloudflare" }), iso(now - 4 * min));
sql("INSERT INTO live VALUES ('FR', ?, ?)", JSON.stringify({ at: iso(now - 2 * min), runner: "github" }), iso(now - 2 * min));
sql("INSERT INTO files VALUES ('data/closures.json', '{}', ?, 'cloudflare', '{}')", iso(now - 2 * h));
sql("INSERT INTO files VALUES ('data/de-fast-sites.json', '{}', ?, 'cloudflare', '{}')", iso(now - 3.5 * 24 * h));
sql("INSERT INTO files VALUES ('data/pt-fast-sites.json', '{}', ?, 'github', '{}')", iso(now - 3.5 * 24 * h));
sql("INSERT INTO err_log (at, ray, kind, path, msg) VALUES (?, 'x1', 'cron', 'occupancy', 'D1_ERROR: too many terms')", new Date(now - 5 * h).toISOString());
const today = new Date(now).toLocaleDateString("en-CA", { timeZone: "Europe/Amsterdam" });
for (let i = 0; i < 7; i++) sql("INSERT INTO occ_log VALUES (?, ?, '{}')", today, `t${i}`);

// The timer state as runTimer leaves it: noteJob keeps the failure when a row turns red, and after it recovers.
const state = {};
W.noteJob(state, "pt", true, "in the Worker, every 5 minutes");
W.noteJob(state, "runners", false, "every runner silent since 1 Dec, 03:00");
const lf = state.runners.lastFail;
W.noteJob(state, "runners", true, "the Worker runs the job");
check("noteJob keeps a failure after the job recovers", state.runners.ok && state.runners.lastFail === lf && /silent/.test(lf.msg), JSON.stringify(state.runners));
W.noteJob(state, "pt", true, "in the Worker, every 5 minutes");
check("noteJob: an unchanged OK row isn't a change (no KV write per tick)", W.noteJob(state, "pt", true, "in the Worker, every 5 minutes") === false && !state.pt.lastFail);
for (const j of ["fr", "closures", "deindex", "ptindex", "occ", "fold"]) W.noteJob(state, j, true, "x");
env.USAGE.m.set("timer", JSON.stringify(state));

// GitHub's runs of occupancy.yml: only manual runs, the newest 21 h ago.
const realFetch = globalThis.fetch;
globalThis.__tok = "tok";
globalThis.fetch = async (url, init) => {
  if (String(url).includes("api.github.com") && String(url).includes("occupancy.yml/runs"))
    return new Response(JSON.stringify({ workflow_runs: [{ created_at: iso(now - 21 * h), conclusion: "success", event: "workflow_dispatch" }] }), { headers: { "content-type": "application/json" } });
  return realFetch(url, init);
};
const res = await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/admin/timer", { headers: { Authorization: "Bearer pw" } }), env, { waitUntil: () => {} });
const d = await res.json();
const R = Object.fromEntries((d.rows || []).map((r) => [r.key, r]));
check("GET /admin/timer answers rows", res.status === 200 && Array.isArray(d.rows), JSON.stringify(d).slice(0, 300));
check("Portugal live: every 5 min, last OK 4 min ago by the Worker (normal), no failure", R.pt?.every === "every 5 min" && Math.abs(Date.parse(R.pt.lastOk.at) - (now - 4 * min)) < 2000 && R.pt.lastOk.mode === "normal" && !R.pt.lastFail, JSON.stringify(R.pt));
check("France live: last snapshot by GitHub = fallback; its failure 30 min ago from occ_state fail:fr", R.fr?.lastOk.mode === "fallback" && R.fr.lastOk.by === "github" && /HTTP 502/.test(R.fr.lastFail?.msg), JSON.stringify(R.fr));
check("Occupancy: last OK = the newest heartbeat (the Worker), today's runs counted", R.occ?.lastOk.by === "cloudflare" && /today 7 of \d+ runs/.test(R.occ.note || "") && R.occ.alert === "runners", JSON.stringify(R.occ));
check("Occupancy: last failure = the newest of the runners' red row (just now) and the cron error 5 h ago", R.occ.lastFail && /silent/.test(R.occ.lastFail.msg), JSON.stringify(R.occ.lastFail));
{ const s2 = JSON.parse(env.USAGE.m.get("timer")); delete s2.runners.lastFail; env.USAGE.m.set("timer", JSON.stringify(s2));
  const r2 = await (await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/admin/timer", { headers: { Authorization: "Bearer pw" } }), env, { waitUntil: () => {} })).json();
  const o = r2.rows.find((x) => x.key === "occ");
  check("Occupancy without a red row: the cron error 5 h ago from err_log", /threw: D1_ERROR/.test(o.lastFail?.msg || ""), JSON.stringify(o.lastFail)); }
check("Road closures: every 12 h, last OK 2 h ago (normal), the failure 20 h ago kept from files:closures", R.closures?.every === "every 12 h" && R.closures.lastOk.mode === "normal" && /503/.test(R.closures.lastFail?.msg), JSON.stringify(R.closures));
check("Germany index: weekly; the failed attempt 4 h ago is its last failure", R.deindex?.every === "weekly" && /429/.test(R.deindex.lastFail?.msg), JSON.stringify(R.deindex));
check("Portugal index made by GitHub: fallback", R.ptindex?.lastOk.mode === "fallback", JSON.stringify(R.ptindex));
check("Nightly fold: last OK 9 h ago by the Worker", R.fold?.lastOk.by === "cloudflare" && R.fold.every.startsWith("nightly"), JSON.stringify(R.fold));
check("GitHub fallback (0.30): ready when the App reaches the workflow, even with no scheduled run for 21 h; Synology not set up", R.ghfallback?.ok === true && /ready/.test(R.ghfallback.note) && /10 min late/.test(R.ghfallback.every) && R.ghfallback.synology === null, JSON.stringify(R.ghfallback));

// 0.30.0: the timer wakes the GitHub fallback when the Worker's heartbeat is over 10 min old.
{
  const starts = [];
  const f0 = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/dispatches")) { starts.push(String(url)); return new Response(null, { status: 204 }); }
    return f0(url, init);
  };
  const s1 = {};
  const fresh = { runners: { cloudflare: { at: iso(now - 3 * min) }, github: null, synology: null } };
  const late = { runners: { cloudflare: { at: iso(now - 14 * min) }, github: null, synology: null } };
  const lateGhRuns = { runners: { cloudflare: { at: iso(now - 14 * min) }, github: { at: iso(now - 2 * min) }, synology: null } };
  check("wakeFallback: Worker heartbeat 3 min old → no start", (await W.wakeFallback(env, s1, fresh, now)) === false && !starts.length);
  check("wakeFallback: 14 min old → occupancy.yml started, ghWake ok", (await W.wakeFallback(env, s1, late, now)) === true && starts.length === 1 && /occupancy\.yml\/dispatches/.test(starts[0]) && s1.ghWake?.ok && /14 min/.test(s1.ghWake.msg), JSON.stringify(s1));
  check("wakeFallback: GitHub already ran it 2 min ago → no second start", (await W.wakeFallback(env, s1, lateGhRuns, now)) === false && starts.length === 1);
  globalThis.fetch = async (url, init) => (String(url).includes("/dispatches") ? new Response(JSON.stringify({ message: "nope" }), { status: 403 }) : f0(url, init));
  const s2 = {};
  await W.wakeFallback(env, s2, late, now);
  check("wakeFallback: a refused start is kept as ghWake not ok", s2.ghWake && !s2.ghWake.ok && /Actions/.test(s2.ghWake.msg), JSON.stringify(s2));
  globalThis.fetch = f0;
}

// 0.30.0: occupancy no longer waits for the live job (slow Portugal file); a PT download still busy isn't started twice.
{
  const ev = [];
  const t0 = Date.now();
  globalThis.__runLive = async (e, o) => { ev.push(["live start", Date.now() - t0, o.pt]); await new Promise((r) => setTimeout(r, 600)); ev.push(["live end", Date.now() - t0]); return { FR: { ok: 1 }, PT: { ok: 1, secs: 0.6 } }; };
  let info1, info2, waited;
  globalThis.__runOcc = async (e, o) => {
    ev.push(["occ start", Date.now() - t0]);
    info1 = o.liveInfo();
    const w0 = Date.now(); await o.live(); waited = Date.now() - w0;
    await new Promise((r) => setTimeout(r, 700));
    info2 = o.liveInfo();
    return {};
  };
  const tickAt = Date.UTC(2026, 11, 2, 9, 0, 0);
  const p1 = W.occTick(env, tickAt);
  await new Promise((r) => setTimeout(r, 100));
  const busyLock = JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key = 'livelock:PT'").get()?.body || "null");
  // a second tick while the first PT download is still busy (same minute: the 4.5-min lock holds)
  const p2 = W.occTick(env, tickAt + 60000);
  await Promise.all([p1, p2]);
  const occStart = ev.find((x) => x[0] === "occ start")[1], liveEnd = ev.find((x) => x[0] === "live end")[1];
  check("occTick: occupancy starts before the live job ends (no waiting for Portugal)", occStart < liveEnd, JSON.stringify(ev));
  check("occTick: live() waits at most LIVE_WAIT_MS for this tick's snapshots", waited < 400, `waited ${waited} ms`);
  check("occTick: the log's live summary says busy while running, the real one once done", /still running/.test(info1?.busy || "") && info2?.PT?.ok === 1, JSON.stringify([info1, info2]));
  const lives = ev.filter((x) => x[0] === "live start");
  check("occTick: PT lock set during the download; the overlapping tick runs live without PT", busyLock && Date.parse(busyLock.at) === tickAt && lives.length === 2 && lives[0][2] === true && lives[1][2] === false, JSON.stringify(lives));
  const after = JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key = 'livelock:PT'").get().body);
  check("occTick: the PT lock is released after the download", after.at.startsWith("1970"), JSON.stringify(after));
  delete globalThis.__runLive; delete globalThis.__runOcc;
}

// 0.31.0: the watchdog (pushes when the scheduled jobs stop; requests, the hourly cron and /health run it).
{
  globalThis.__pushes = []; globalThis.__noMemo = true;
  const P = globalThis.__pushes;
  const hbAt = (m) => st("hb:cloudflare", { at: iso(now - m * min), readings: 3356 });
  env.USAGE.m.set("alerts", JSON.stringify({ defaults: { general: { quietOn: false } } }));
  hbAt(3);
  let h = await W.watchdog(env, "test", now);
  check("watchdog: heartbeat 3 min old → healthy, no push, nothing written", h.ok && !P.length && !store.has("watchdog"), JSON.stringify(h));
  hbAt(35);
  h = await W.watchdog(env, "a request (/status)", now);
  const w1 = JSON.parse(store.get("watchdog") || "null");
  check("watchdog: 35 min old → push 'scheduled jobs stopped' naming who saw it; KV watchdog written", !h.ok && P.length === 1 && /stopped/.test(P[0].title) && /a request \(\/status\)/.test(P[0].body) && /Open Claude/.test(P[0].body) && w1?.sentAt, JSON.stringify(P[0]));
  await W.watchdog(env, "test", now + 30 * min);
  check("watchdog: no second push within 2 h", P.length === 1);
  await W.watchdog(env, "the hourly cron", now + 2.1 * h_);
  check("watchdog: a reminder after 2 h ('still stopped')", P.length === 2 && /still stopped/.test(P[1].title), JSON.stringify(P[1]));
  hbAt(1);
  await W.watchdog(env, "test", now);
  check("watchdog: back → push 'running again', KV cleared", P.length === 3 && /running again/.test(P[2].title) && store.get("watchdog") === "null", JSON.stringify(P[2]));
  // quiet hours hold it back
  env.USAGE.m.set("alerts", JSON.stringify({ defaults: { general: { quietOn: true, quietFrom: 0, quietTo: 23 } } }));
  store.delete("watchdog");
  hbAt(40);
  const quietAt = Date.UTC(2026, 11, 2, 11, 0); // 12:00 Dutch time, inside 00-23
  st("hb:cloudflare", { at: iso(quietAt - 40 * min), readings: 1 });
  await W.watchdog(env, "test", quietAt);
  check("watchdog: quiet hours → no push", P.length === 3);
  env.USAGE.m.set("alerts", JSON.stringify({ defaults: { general: { quietOn: false } } }));
  // /health: public, 503 when stopped, 200 when fine
  hbAt(40);
  let r = await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/health"), env, { waitUntil: () => {} });
  let b = await r.json();
  check("GET /health (public): 503 with the age when stopped; it pushes too", r.status === 503 && b.ok === false && b.ageMin >= 39 && b.by === "cloudflare" && P.length === 4 && /health check/.test(P[3].body), JSON.stringify(b));
  hbAt(2);
  r = await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/health"), env, { waitUntil: () => {} });
  b = await r.json();
  check("GET /health: 200 when the Worker ran 2 min ago (and the all-clear push)", r.status === 200 && b.ok && P.length === 5 && /running again/.test(P[4].title), JSON.stringify(b));
  const errs = env.DB.db.prepare("SELECT COUNT(*) AS n FROM err_log WHERE msg LIKE 'answered 503%'").get().n;
  check("a 503 from /health isn't logged as a Worker error", errs === 0);
  // a request runs the watchdog, at most once per 5 min per Worker copy
  hbAt(50);
  const waits = [];
  globalThis.__resetWatch(); // earlier requests in this test already ran it (once per 5 min)
  const ctx2 = { waitUntil: (p) => waits.push(p) };
  await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/admin/timer", { headers: { Authorization: "Bearer pw" } }), env, ctx2);
  await Promise.all(waits);
  const n1 = P.length;
  await W.default.fetch(new Request("https://evailability.remco-dv.workers.dev/admin/timer", { headers: { Authorization: "Bearer pw" } }), env, ctx2);
  await Promise.all(waits);
  check("a request runs the watchdog (push), the next request within 5 min doesn't run it again", n1 === 6 && /a request \(\/admin\/timer\)/.test(P[5].body) && P.length === 6, JSON.stringify(P.slice(5)));
  // the GitHub fallback woken → one push, not again within the hour
  const f0 = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes("/dispatches") ? new Response(null, { status: 204 }) : f0(url, init));
  const sw = {};
  const lateOs = { runners: { cloudflare: { at: iso(now - 14 * min) }, github: null, synology: null } };
  await W.wakeFallback(env, sw, lateOs, now);
  await W.wakeFallback(env, sw, lateOs, now + 5 * min);
  globalThis.fetch = f0;
  const gw = P.filter((x) => x.tag === "ghwake");
  check("wakeFallback: one push 'GitHub fallback started', none on the next start within the hour", gw.length === 1 && /GitHub fallback started/.test(gw[0].title), JSON.stringify(gw));
  hbAt(3);
  store.delete("watchdog");
  delete globalThis.__pushes;
}

// files-job.js keeps a failure across a later success.
const fdb = fakeD1();
const fenv = { DB: fdb };
let r = await F.runFiles(fenv, { closuresHours: 12, assetAt: async () => null, assetJson: async () => null, now: now - 5 * h, force: "deindex", build: { deindex: async () => { throw new Error("OCPDB: 429"); } } });
r = await F.runFiles(fenv, { closuresHours: 12, assetAt: async () => null, assetJson: async () => null, now, force: "deindex", build: { deindex: async () => ({ doc: { sites: new Array(2900).fill({}) }, info: {} }) } });
const rec = JSON.parse(fdb.db.prepare("SELECT body FROM occ_state WHERE key = 'files:deindex'").get().body);
check("files:<job> after fail → success: ok, with lastFail of the failed attempt", r.ok && rec.ok && /429/.test(rec.lastFail?.msg) && rec.lastFail.at === iso(now - 5 * h), JSON.stringify(rec));

// The card in the usage page.
const PW = process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright";
let chromium;
try { ({ chromium } = require(PW)); } catch (_) { try { ({ chromium } = require("playwright")); } catch (_) {} }
if (!chromium) console.log("skip: no Playwright for the page check");
else {
  const exe = process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome";
  const browser = await chromium.launch({ executablePath: exe }).catch(() => chromium.launch());
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: scheme, timezoneId: "Europe/Amsterdam" });
    const errs = []; page.on("pageerror", (e) => errs.push(e.message));
    await page.route("https://fake.local/admin.html", (rt) => rt.fulfill({ body: readFileSync(new URL("../admin.html", import.meta.url), "utf8"), contentType: "text/html" }));
    await page.route(/workers\.dev/, (rt) => rt.fulfill({ status: 401, body: "{}", contentType: "application/json", headers: { "access-control-allow-origin": "*" } }));
    await page.goto("https://fake.local/admin.html");
    const out = await page.evaluate((d) => {
      document.body.innerHTML = `<div class="card small" id="timerInfo" style="margin:12px"></div><span id="tbJobs"></span>`;
      timerRowsPaint(document.getElementById("timerInfo"), d, false);
      const t = document.getElementById("timerInfo");
      return { text: t.innerText, blocks: t.querySelectorAll(".tj").length, failing: t.querySelectorAll(".tj b.st.error").length, wide: t.scrollWidth <= t.clientWidth + 1 };
    }, d);
    check(`Card (${scheme}): one block per job, schedule + last OK + by + last failed, fits 390 px, no page errors`,
      out.blocks === d.rows.length && /every 5 min · last OK/.test(out.text) && /ready: the App/.test(out.text) && /by the Worker \(normal\)/.test(out.text) && /fallback/.test(out.text) && /last failed/.test(out.text) && /no failure recorded/.test(out.text) && out.wide && !errs.length,
      `${out.blocks} blocks, ${out.failing} failing, ${errs.join("; ")}\n${out.text.split("\n").slice(0, 8).join(" | ")}`);
    const shot = process.argv.indexOf("--shot");
    if (shot > 0) await page.screenshot({ path: process.argv[shot + 1].replace(".png", `-${scheme}.png`), fullPage: true });
    await page.close();
  }
  await browser.close();
}
globalThis.fetch = realFetch;
console.log(`\n${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
