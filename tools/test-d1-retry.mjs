// Worker 0.38.0 (6 Dec 2026): a D1 call dropped mid-way ("ReadableStream received over RPC disconnected
// prematurely", 6 Dec 12:36 UTC) no longer costs the whole occupancy run: the call is sent again (1 s, then 3 s).
// Real SQL errors still throw at once. Run: node tools/test-d1-retry.mjs  (no network; timers are instant)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let fails = 0;
const check = (name, ok, info = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${info})`}`); if (!ok) fails++; };

const DROP = "D1_ERROR: ReadableStream received over RPC disconnected prematurely.";
const INTERNAL = "D1_ERROR: internal error; reference = e_fPYqxG_1b374bfd3a5a49e898815fe60ae24e4d"; // 10 Dec 05:00:50 UTC
function fakeD1() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const plan = { tileBatchFails: 0, readFails: 0, finFails: 0, batches: 0, lockFails: 0, liveReadFails: 0, schemaFails: 0 };
  const stmt = (sql, args = []) => ({
    sql,
    bind: (...a) => stmt(sql, a),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    all: async () => {
      if (/FROM occ_tiles$/.test(sql) && plan.readFails > 0) { plan.readFails--; throw new Error(DROP); }
      return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) };
    },
    first: async (col) => {
      if (/FROM occ_state WHERE key/.test(sql) && args[0] === "lock" && plan.lockFails > 0) { plan.lockFails--; throw new Error(INTERNAL); }
      if (/FROM live WHERE cc/.test(sql) && plan.liveReadFails > 0) { plan.liveReadFails--; throw new Error(INTERNAL); }
      const r = db.prepare(sql).get(...args); return r ? (col ? r[col] : { ...r }) : null;
    },
  });
  const batch = async (list) => {
    plan.batches++;
    if (list.some((x) => /CREATE TABLE IF NOT EXISTS/.test(x.sql)) && plan.schemaFails > 0) { plan.schemaFails--; throw new Error(INTERNAL); }
    if (list.some((x) => /INSERT INTO occ_tiles/.test(x.sql)) && plan.tileBatchFails > 0) { plan.tileBatchFails--; throw new Error(DROP); }
    if (list.some((x) => /INTO occ_log/.test(x.sql)) && plan.finFails > 0) { plan.finFails--; throw new Error(DROP); }
    for (const x of list) await x.run(); return [];
  };
  return { prepare: (sql) => stmt(sql), batch, db, plan };
}

const realSetTimeout = globalThis.setTimeout;
const waits = [];
globalThis.setTimeout = (f, ms) => { if (ms >= 1000) waits.push(ms); return realSetTimeout(f, 0); };
const { runOccupancy, d1Retry, d1Transient } = await import("../src/occ-job.js");
console.log = ((orig) => (...a) => { if (!String(a[0]).startsWith("Occ")) orig(...a); })(console.log);

// 1. Which errors count as dropped calls.
check("the 6 Dec error counts as dropped", d1Transient(new Error(DROP)));
check("\"Network connection lost\" counts as dropped", d1Transient(new Error("D1_ERROR: Network connection lost.")));
check("a SQL error doesn't", !d1Transient(new Error("D1_ERROR: no such column: rowid at offset 31: SQLITE_ERROR")));
check("a plain error doesn't", !d1Transient(new Error("boom")));

// 2. d1Retry itself.
let n = 0;
let v = await d1Retry(async () => { if (n++ < 2) throw new Error(DROP); return "ok"; });
check("two drops, then it works: answer returned after 3 tries", v === "ok" && n === 3, `n=${n}`);
n = 0; let err = null;
try { await d1Retry(async () => { n++; throw new Error(DROP); }); } catch (e) { err = e; }
check("three drops: gives up and throws the error (3 tries)", err?.message === DROP && n === 3, `n=${n}`);
n = 0; err = null;
try { await d1Retry(async () => { n++; throw new Error("D1_ERROR: syntax error: SQLITE_ERROR"); }); } catch (e) { err = e; }
check("a SQL error throws at once (1 try)", !!err && n === 1, `n=${n}`);

// 3. A whole run with the tile write, the tile read and the final batch each dropped once.
globalThis.fetch = async () => new Response("", { status: 404 }); // NDW file / OCPDB / E-Control unreachable: no readings needed
const env = { DB: fakeD1() };
const T = Date.parse("2026-12-06T12:35:32Z");
const brands = [{ key: "ionity", live: /IONITY/i, evse: /^$/ }];
const live = async () => ({ pt: { snap: null, idx: null }, fr: { snap: null, idx: null } });
await runOccupancy(env, { brands, now: T, tick: T, fold: false, live }); // first run: makes the tables
env.DB.db.prepare("INSERT OR REPLACE INTO occ_tiles (name, body, at) VALUES (?, ?, ?)").run("t_52_5.json",
  JSON.stringify({ v: 1, slotMin: 5, sites: { "nl:x": { b: "ionity", d: { "2026-12-06": "5" } } } }), "2026-12-06T12:35:32Z"); // so the run has a tile to write
const before = env.DB.db.prepare("SELECT COUNT(*) c FROM occ_log").get().c;
Object.assign(env.DB.plan, { tileBatchFails: 1, readFails: 1, finFails: 1 });
waits.length = 0;
let r, thrown = null;
try { r = await runOccupancy(env, { brands, now: T + 300000, tick: T + 300000, fold: false, live }); } catch (e) { thrown = e; }
check("run with three dropped D1 calls doesn't throw", !thrown, thrown?.message);
const after = env.DB.db.prepare("SELECT COUNT(*) c FROM occ_log").get().c;
check("…and writes its log line (the slot isn't lost)", after === before + 1, `${before} → ${after}`);
check("…and its heartbeat", JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key='hb:cloudflare'").get().body).at === "2026-12-06T12:40:32Z");
check("…after a 1 s wait for each drop (tile read, tile write, final batch)", waits.filter((w) => w === 1000).length === 3 && Object.values(env.DB.plan).slice(0, 3).every((x) => x === 0), JSON.stringify({ waits, plan: env.DB.plan }));
check("…and the lock is released", JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key='lock'").get().body).at.startsWith("1970"));

// 4. Worker 0.40.1: the start of the run (schema batch, lock read) and the live job's D1 calls (10 Dec 05:00 UTC).
check("the 10 Dec \"internal error\" counts as dropped", d1Transient(new Error(INTERNAL)));
const before2 = env.DB.db.prepare("SELECT COUNT(*) c FROM occ_log").get().c;
Object.assign(env.DB.plan, { lockFails: 1, schemaFails: 1 });
waits.length = 0; thrown = null;
try { r = await runOccupancy(env, { brands, now: T + 600000, tick: T + 600000, fold: false, live }); } catch (e) { thrown = e; }
check("run whose schema batch and lock read are dropped once doesn't throw", !thrown, thrown?.message);
check("…writes its log line", env.DB.db.prepare("SELECT COUNT(*) c FROM occ_log").get().c === before2 + 1);
check("…after two 1 s waits", waits.filter((w) => w === 1000).length === 2 && env.DB.plan.lockFails === 0 && env.DB.plan.schemaFails === 0, JSON.stringify({ waits, plan: env.DB.plan }));
const { runLive, liveGet } = await import("../src/live-job.js");
console.log = ((orig) => (...a) => { if (!String(a[0]).startsWith("Live")) orig(...a); })(console.log);
Object.assign(env.DB.plan, { schemaFails: 1 }); thrown = null;
try { await runLive(env, { fr: false, pt: false }); } catch (e) { thrown = e; }
check("live job: a dropped schema batch is sent again", !thrown && env.DB.plan.schemaFails === 0, thrown?.message);
env.DB.db.prepare("INSERT OR REPLACE INTO live (cc, body, at) VALUES ('PT', ?, 'x')").run(JSON.stringify({ pub: "p1" }));
Object.assign(env.DB.plan, { liveReadFails: 2 }); thrown = null; let snap = null;
try { snap = await liveGet(env.DB, "PT"); } catch (e) { thrown = e; }
check("live job: snapshot read dropped twice still answers", !thrown && snap?.pub === "p1", thrown?.message);
const src = (await import("node:fs")).readFileSync(new URL("../src/live-job.js", import.meta.url), "utf8");
check("live job: both snapshot writes go through d1Retry", (src.match(/d1Retry\(\(\) => livePut\(db, "(FR|PT)"/g) || []).length === 2);

console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
