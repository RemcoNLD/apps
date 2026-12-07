// Worker 0.35.0 / app 0.59.0 (5 Dec 2026): Tesla's Dutch counts reach NDW in a batch about every 6 hours.
// - the occupancy job notes when the batch came (occ_state "ndwbatch:TSL"): first from the tiles, then when the
//   Tesla sites' counts change; written only on a change; Tesla's old last_updated doesn't make the file "stale";
// - the Worker's /status gives a Dutch Tesla number checkedAt = that batch time (batchAt);
// - the app's day chart says when the last update came and drops the made-up full duration.
// Worker 0.40.0 (7 Dec): NDW moves Tesla to a push; the job's row says live/batch, live Tesla is handled like other NDW.
// Run: node tools/test-ndw-batch.mjs  (no network; the chart part needs Playwright + Chromium as in test-turns.mjs)
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { gzipSync } from "node:zlib";
const require = createRequire(import.meta.url);
let fails = 0, n = 0;
const check = (name, ok, info = "") => { n++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${info})`}`); if (!ok) fails++; };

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
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f) => realSetTimeout(f, 0);
const occ = await import("../src/occ-job.js");
console.log = ((orig) => (...a) => { if (!/^(Occ|NDW|Done|DE|Fold)/.test(String(a[0]))) orig(...a); })(console.log);

// ---- 1. The occupancy job
const brands = [{ key: "tesla", live: /tesla/i, evse: /^[A-Z]{2}\*?(TSL|TES)\*?/i }, { key: "fastned", live: /fastned/i, evse: /^NL\*FAS\*/ }];
let teslaFree = 18, fileAt = "";
const feat = (id, cpo, op, lat, free, total, lu) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [5.2, lat] },
  properties: { cpo_id: cpo, operator_name: op, address: id, last_updated: lu,
    availabilities: [{ available: free, total, connector_type: "IEC_62196_T2_COMBO", power_max: 250000, power_type: "DC" }] } });
const jobFetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname.includes("ndw")) {
    const body = { type: "FeatureCollection", features: [
      feat("US-TSL-bunnik", "TSL", "Tesla", 52.061, teslaFree, 24, "2026-12-03T09:27:44.676Z"),
      feat("US-TSL-houten", "TSL", "Tesla", 52.026, 3, 16, "2026-12-01T10:00:00Z"),
      feat("NL-FAS-1", "FAS", "Fastned", 52.05, 2, 4, fileAt)] };
    return new Response(gzipSync(JSON.stringify(body)), { status: 200 });
  }
  return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
};
globalThis.fetch = jobFetch;
const env = { DB: fakeD1() };
for (const sql of occ.OCC_SCHEMA) env.DB.db.exec(sql);
// Seeded tiles (the readings before this build): Bunnik changed at slot 73 today (06:05 Dutch time = 05:05 UTC).
const day = "2026-12-05", slots = 288;
const hist = ("i".repeat(1) + "n".repeat(72) + "o".repeat(25)).padEnd(slots, ".");
const tile = { v: 1, at: "2026-12-05T07:05:00Z", slotMin: 5, sites: { "nl:US-TSL-bunnik": { b: "tesla", cc: "NL", tz: "Europe/Amsterdam", lat: 52.061, lon: 5.2, n: "", t: 24, d: { [day]: hist } } } };
env.DB.db.prepare("INSERT INTO occ_tiles (name, body, at) VALUES (?, ?, ?)").run("t_52_5.json", JSON.stringify(tile), tile.at);
env.DB.db.prepare("INSERT INTO occ_state (key, body) VALUES ('seeded', '{\"at\":\"x\"}')").run();
const batchRow = () => { const r = env.DB.db.prepare("SELECT body FROM occ_state WHERE key = 'ndwbatch:TSL'").get(); return r ? JSON.parse(r.body) : null; };
async function run(iso) {
  const now = Date.parse(iso);
  fileAt = new Date(now - 60000).toISOString();
  globalThis.fetch = jobFetch;
  return occ.runOccupancy(env, { brands, now, tick: now, fold: false });
}
check("tslBatchFromTiles: the slot where Bunnik changed (06:05 Dutch = 05:05 UTC)", occ.tslBatchFromTiles({ x: tile.sites }, Date.parse("2026-12-05T07:20:00Z")) === "2026-12-05T05:05:00Z",
  occ.tslBatchFromTiles({ x: tile.sites }, Date.parse("2026-12-05T07:20:00Z")));
let r = await run("2026-12-05T07:20:00Z");
check("run 1: NL read from the file (Tesla's old last_updated doesn't make it stale)", r.line["NDW file"].read === 3 && !r.line["NDW file"].error, JSON.stringify(r.line["NDW file"]));
let b = batchRow();
check("run 1: batch time taken from the tiles", b && b.at === "2026-12-05T05:05:00Z" && b.from === "tiles" && b.n === 2, JSON.stringify(b));
const sig1 = b?.sig;
r = await run("2026-12-05T07:25:00Z");
b = batchRow();
check("run 2, same counts: batch unchanged", b && b.at === "2026-12-05T05:05:00Z" && b.sig === sig1, JSON.stringify(b));
teslaFree = 22;
r = await run("2026-12-05T11:10:00Z");
b = batchRow();
check("run 3, Tesla counts changed: batch = this run", b && b.at === "2026-12-05T11:10:00Z" && b.before === "2026-12-05T05:05:00Z" && b.sig !== sig1, JSON.stringify(b));

// ---- 2. The Worker's /status for a Dutch Tesla
const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8") + "\nexport { liveStatus };\nexport function _resetTsl() { tslBatchMemo = { at: 0, v: null }; }\n";
const tmp = new URL(`../src/.test-ndw-batch-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }
globalThis.fetch = async () => new Response(JSON.stringify({ features: [feat("US-TSL-bunnik", "TSL", "Tesla", 52.061, 22, 24, "2026-12-03T09:27:44.676Z")] }), { headers: { "content-type": "application/json" } });
const st = await W.liveStatus({ id: "t1", brand: "tesla", country: "NL", lat: 52.061, lon: 5.2, minKw: 150 }, env);
check("Worker: checkedAt = batchAt = the job's batch time", st && st.batchAt === "2026-12-05T11:10:00.000Z" && st.checkedAt === st.batchAt, JSON.stringify(st && { c: st.checkedAt, b: st.batchAt }));
check("Worker: batched, no changedAt, note", st && st.batched && st.changedAt == null && /6 hours/.test(st.note || ""));

// ---- 2b. Worker 0.40.0: NDW switches Tesla to a push (counts change every run) → live; quiet for 6 h → batched again
check("tslMode: a row from before 0.40.0 (at/before 6 h apart) stays batch",
  occ.tslMode({ at: "2026-12-07T11:05:33Z", before: "2026-12-07T05:05:32Z" }, false, Date.parse("2026-12-07T14:35:00Z")).mode === "batch");
check("row after the 11:10 batch: mode batch", batchRow()?.mode === "batch", JSON.stringify(batchRow()));
for (const [t, free] of [["11:15", 21], ["11:20", 20]]) { teslaFree = free; await run(`2026-12-05T${t}:00Z`); }
check("3 changes within 6 h: still batch", batchRow()?.mode === "batch" && batchRow()?.changes?.length === 3, JSON.stringify(batchRow()));
teslaFree = 19; await run("2026-12-05T11:25:00Z");
b = batchRow();
check("4th change within 6 h: mode live", b?.mode === "live" && b.at === "2026-12-05T11:25:00Z", JSON.stringify(b));
const fresh = new Date(Date.now() - 2 * 60000).toISOString();
const statusWith = async (id, lu) => {
  W._resetTsl();
  globalThis.fetch = async () => new Response(JSON.stringify({ features: [feat("US-TSL-bunnik", "TSL", "Tesla", 52.061, 19, 24, lu)] }), { headers: { "content-type": "application/json" } });
  return W.liveStatus({ id, brand: "tesla", country: "NL", lat: 52.061, lon: 5.2, minKw: 150 }, env);
};
let lv = await statusWith("t2", fresh);
check("Worker live: not batched, no note, no batchAt, checkedAt now", lv && !lv.batched && !lv.note && !lv.batchAt && Date.now() - Date.parse(lv.checkedAt) < 60000, JSON.stringify(lv));
check("Worker live: changedAt from a recent last_updated", lv && lv.changedAt === fresh && lv.ndwUpdated === undefined, JSON.stringify(lv && { c: lv.changedAt }));
check("Worker live: nearby entry not batched either", lv?.nearby?.[0] && lv.nearby[0].changedAt === fresh, JSON.stringify(lv?.nearby));
lv = await statusWith("t3", "2026-12-03T09:27:44.676Z");
check("Worker live, last_updated still days old: no changedAt (not greyed with ?), not offline", lv && lv.changedAt == null && lv.state === "free", JSON.stringify(lv && { c: lv.changedAt, s: lv.state }));
await run("2026-12-05T17:30:00Z");
b = batchRow();
check("no change for 6 h: batch again (written without a new batch)", b?.mode === "batch" && b.at === "2026-12-05T11:25:00Z" && b.changes.length === 0, JSON.stringify(b));
lv = await statusWith("t4", fresh);
check("Worker after that: batched again, checkedAt = batch time", lv?.batched && lv.batchAt === "2026-12-05T11:25:00.000Z", JSON.stringify(lv && { b: lv.batched, a: lv.batchAt }));

// ---- 3. The app's chart (headless Chromium)
globalThis.setTimeout = realSetTimeout; // Playwright needs real timers
let pw;
try { pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright"); } catch (_) {}
if (!pw) console.log("skip chart: no Playwright");
else {
  const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
  const page = await browser.newPage({ timezoneId: "Europe/Amsterdam", locale: "en-GB" });
  const errs = []; page.on("pageerror", (e) => errs.push(e.message));
  await page.clock.setFixedTime(new Date("2026-12-05T07:20:00Z"));
  await page.goto(new URL("../evailability.html", import.meta.url).href);
  const out = await page.evaluate(({ hist, day }) => {
    // Yesterday: full in the 12:05 batch (72 slots of 0) like Bunnik's "last full at 12:05 for 360 minutes".
    const y = ("j".repeat(145) + "0".repeat(72) + "i".repeat(71));
    const data = { ok: true, slotMin: 5, tz: "Europe/Amsterdam", total: 24, at: "2026-12-05T07:15:00Z", days: { [day]: hist.slice(0, 100).padEnd(288, "."), "2026-12-04": y } };
    const mk = (status) => { const d = document.createElement("div"); d.className = "occ"; d.innerHTML = occHtml({ status, statusAt: Date.parse(status.checkedAt) }, { data }, 30); return d.innerText; };
    return {
      tesla: mk({ available: 24, total: 24, state: "free", batched: true, batchAt: "2026-12-05T05:05:00Z", checkedAt: "2026-12-05T05:05:00Z" }),
      plain: mk({ available: 24, total: 24, state: "free", checkedAt: "2026-12-05T07:19:00Z" }),
    };
  }, { hist, day });
  check("chart, Tesla NL: head shows the update time, not the tile's", /update 06:05/.test(out.tesla) && !/^Free chargers through the day\s*08:15/m.test(out.tesla), out.tesla);
  check("chart, Tesla NL: last update sentence", /Last update 06:05; NDW gets these numbers about every 6 hours\./.test(out.tesla), out.tesla);
  check("chart, Tesla NL: full at the update, no 360 minutes", /Last full yesterday at the update of 12:05\./.test(out.tesla) && !/minutes/.test(out.tesla), out.tesla);
  check("chart, other source: unchanged (duration, tile time)", /Last full yesterday at 12:05 for 360 minutes\./.test(out.plain) && /08:15/.test(out.plain) && !/NDW gets/.test(out.plain), out.plain);
  check("no page errors", !errs.length, errs.join("; "));
  await browser.close();
}
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
