// Worker 0.41.0: the busiest KV keys (usage tally, timer, watchdog, alerts-log, health, be-last) live in D1, and KV
// puts stop for the day once KV refused one for its daily limit (17 Dec 2026: "KV requests are temporarily blocked").
// Worker in Node with a fake KV (counts puts, can refuse them) and a fake D1 (node:sqlite).
// Usage: node tools/test-kv-store.mjs
import { createRequire } from "module";
import { readFileSync, writeFileSync, unlinkSync } from "fs";
const require = createRequire(import.meta.url);
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };

const realNow = Date.now;
let off = 0;
Date.now = () => realNow() + off;
const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8")
  + "\nexport { kvPut, kvGet, noteRouteHealth, flushUsage, usage };\n";
const tmp = new URL(`../src/.test-kv-store-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W, S;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }
S = await import(new URL("../src/kv-store.js", import.meta.url).href);

function fakeKv() {
  const m = new Map();
  const kv = { m, puts: [], refuse: null,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { if (kv.refuse) throw new Error(kv.refuse); kv.puts.push(k); m.set(k, v); },
    async delete(k) { m.delete(k); }, async list() { return { keys: [], list_complete: true }; } };
  return kv;
}
function fakeD1() {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const d = { db, down: false, queries: 0 };
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { d.queries++; if (d.down) throw new Error("D1_ERROR: internal error"); const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
    all: async () => { d.queries++; if (d.down) throw new Error("D1_ERROR: internal error"); return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) }; },
    first: async (col) => { d.queries++; if (d.down) throw new Error("D1_ERROR: internal error"); const r = db.prepare(sql).get(...args); return r ? (col ? r[col] : { ...r }) : null; },
  });
  d.prepare = (sql) => stmt(sql);
  d.batch = async (list) => { for (const x of list) await x.run(); return []; };
  return d;
}
globalThis.fetch = async () => new Response("{}", { status: 200 });
const today = () => new Date(Date.now()).toISOString().slice(0, 10);
const env = { ADMIN_TOKEN: "pw", ACCESS_SECRET: "s", USAGE: fakeKv(), DB: fakeD1() };
env.USAGE.m.set("settings", JSON.stringify({ paidUntil: "2026-12-16" })); // the Worker acts as Free (17 Dec)
const day0 = today();
env.USAGE.m.set(`usage:${day0}`, JSON.stringify({ day: day0, calls: { "Worker requests": 6000, "KV writes": 990 }, ors: {} }));
const sqlRow = (k) => { const r = env.DB.db.prepare("SELECT body FROM kv_store WHERE key = ?").get(k); return r ? JSON.parse(r.body) : null; };

// 1. A day of GitHub fallback runs: 22 requests a run, every 5 minutes, 12 runs = an hour.
const call = async (path, init = {}) => {
  const waits = [];
  const res = await W.default.fetch(new Request(`https://w.example${path}`, init), env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return res;
};
const putsBefore = env.USAGE.puts.length;
for (let run = 0; run < 12; run++) {
  await call("/closures/schedule");
  await call("/occupancy/config");
  for (let p = 0; p < 19; p++) { off += 5000; await call(`/occupancy/config?part=${p}`); }
  off += 30000; await call("/health");
  off += 300000 - 125000;
}
const kvUsagePuts = env.USAGE.puts.slice(putsBefore).filter((k) => k.startsWith("usage:")).length;
check("an hour of fallback runs writes the tally to D1, never to KV", kvUsagePuts === 0, `KV usage puts ${kvUsagePuts}`);
const rec = sqlRow(`usage:${today()}`);
check("the D1 tally carries on from the KV record of the same day (6000 + this hour's requests)", rec && rec.calls["Worker requests"] >= 6000 + 12 * 20, JSON.stringify(rec?.calls || null));
check("its own saves count as D1 writes, KV writes stay at the KV record's 990", rec && rec.calls["D1 writes"] >= 1 && rec.calls["KV writes"] === 990, JSON.stringify(rec?.calls));
const allKvPuts = env.USAGE.puts.slice(putsBefore);
check("no KV write at all in that hour", allKvPuts.length === 0, allKvPuts.join(", "));

// 2. GET /admin/usage reads today's record from D1.
const u = await (await call("/admin/usage", { headers: { Authorization: "Bearer pw" } })).json();
const t = (u.days || []).find((d) => d.day === today());
check("the usage page gets today's counts from D1", t && t.calls["Worker requests"] >= 6000 + 12 * 20, JSON.stringify(t?.calls || u).slice(0, 200));

// 3. Timer / watchdog / alerts-log / health / be-last go to D1; caches and settings stay in KV.
await W.kvPut(env, "timer", JSON.stringify({ occ: { ok: true } }));
await W.kvPut(env, "alerts-log", JSON.stringify({ open: {} }));
await W.kvPut(env, "pl7:52.1_5.1", JSON.stringify({ name: "x" }), { expirationTtl: 60 });
check("timer and alerts-log are rows in D1", sqlRow("timer")?.occ?.ok === true && !!sqlRow("alerts-log") && !env.USAGE.m.has("timer"));
check("a place-name cache entry stays in KV", env.USAGE.m.has("pl7:52.1_5.1") && !sqlRow("pl7:52.1_5.1"));
check("kvGet reads timer from D1", JSON.parse(await W.kvGet(env, "timer")).occ.ok === true);
env.USAGE.m.set("be-last", JSON.stringify({ since: "old" }));
check("a key not yet in D1 is read from KV (from before 0.41.0)", JSON.parse(await W.kvGet(env, "be-last")).since === "old");

// 4. D1 refuses: the write goes to KV instead.
env.DB.down = true;
await W.kvPut(env, "health", JSON.stringify({ ors: { down: true } }));
check("with D1 down, health is written to KV", JSON.parse(env.USAGE.m.get("health") || "{}").ors?.down === true);
env.DB.down = false;

// 5. KV refuses for its daily limit: marked full, further KV puts skipped (no call), counted.
env.USAGE.refuse = "KV put() limit exceeded for the day.";
let threw = false;
try { await W.kvPut(env, "ocm3:box1", "[]", { expirationTtl: 60 }); } catch (_) { threw = true; }
check("the first refused KV put throws (callers catch it as before) and marks KV full", threw && S.kvFull());
env.USAGE.refuse = null;
const p0 = env.USAGE.puts.length;
threw = false;
try { await W.kvPut(env, "ocm3:box2", "[]", { expirationTtl: 60 }); } catch (_) { threw = true; }
check("after that, a KV put is skipped without calling KV", threw && env.USAGE.puts.length === p0 && (W.usage.pending["KV writes skipped"] || 0) >= 1);
await W.kvPut(env, "timer", JSON.stringify({ occ: { ok: false } }));
check("D1 keys are still written while KV is full", sqlRow("timer")?.occ?.ok === false);

// 6. noteRouteHealth never throws, also with D1 down and KV full (it runs inside /plan).
env.DB.down = true;
let ok = true;
try { await W.noteRouteHealth(env, false); } catch (e) { ok = false; }
check("a refused health write doesn't fail the request", ok);
env.DB.down = false;
off += 86400000; // next UTC day: KV allowed again
check("KV counts as full only for the day it was refused", !S.kvFull());

// 7. Old usage days are pruned after 40 days.
env.DB.db.prepare("INSERT INTO kv_store (key, body, at) VALUES ('usage:2020-01-01', '{}', ''), ('usage:2099-01-01', '{}', '')").run();
const gone = await S.d1Prune(env.DB, 40);
check("the prune drops usage days older than 40 days, keeps the rest", gone === 1 && !sqlRow("usage:2020-01-01") && !!sqlRow("usage:2099-01-01") && !!sqlRow("timer"));

console.log(`\n${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
