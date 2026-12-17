// Worker 0.41.0 (17 Dec 2026): the busiest KV keys live in D1.
//
// On 17 Dec the account ran on Workers Free for the first day and hit KV's 1,000 writes/day at 15:00 UTC
// (Cloudflare mail "KV requests are temporarily blocked"). D1 on Free allows 100,000 rows written a day and the
// occupancy fallback uses about half of that, so the keys that are written all day long move here. One row per
// key in table kv_store; one query per get or put (D1 allows 50 queries per invocation on Free, KV 1,000, so the
// per-charger caches - hist:, ocm3:, ndwt2:, pl7:, logo: - stay in KV).
//
//   usage:<day>   the usage tally, written by every Worker copy at most every 2 minutes (the main writer: each
//                 GitHub fallback run makes ~22 requests to the Worker, spread over several copies)
//   timer, watchdog, alerts-log, health, be-last   cron and status state, written when something changes
//
// A get that finds nothing in D1 reads KV (the value from before 0.41.0), so the move needs no copy step: the
// first write lands in D1. A put that D1 refuses goes to KV instead.

export const D1_KEYS = /^(usage:\d{4}-\d{2}-\d{2}|timer|watchdog|alerts-log|health|be-last)$/;

const SQL = "CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT) WITHOUT ROWID";
let ready = null;
function ensure(db) {
  if (!ready) ready = db.prepare(SQL).run().catch((e) => { ready = null; throw e; });
  return ready;
}
export const inD1 = (env, key) => !!env?.DB && D1_KEYS.test(key);

export async function d1Get(db, key) {
  await ensure(db);
  const r = await db.prepare("SELECT body FROM kv_store WHERE key = ?").bind(key).first();
  return r ? r.body : null;
}
export async function d1Put(db, key, body) {
  await ensure(db);
  await db.prepare("INSERT INTO kv_store (key, body, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, at = excluded.at")
    .bind(key, body, new Date().toISOString()).run();
}
// Usage days older than `keepDays` (KV kept them 40 days by expirationTtl). Run from the hourly cron.
export async function d1Prune(db, keepDays = 40, now = Date.now()) {
  await ensure(db);
  const cut = new Date(now - keepDays * 86400000).toISOString().slice(0, 10);
  const r = await db.prepare("DELETE FROM kv_store WHERE key LIKE 'usage:%' AND key < ?").bind(`usage:${cut}`).run();
  return r?.meta?.changes || 0;
}

// KV's daily limit: once a put is refused for it, further KV puts are skipped until 00:00 UTC (they would only
// fail, each costing a subrequest). Cloudflare's message: "KV put() limit exceeded for the day."
let kvFullDay = null;
export const kvLimitError = (e) => /limit exceeded|exceeded.*limit|\b429\b|too many/i.test(String(e?.message || e));
export function kvFull(now = Date.now()) { return kvFullDay === new Date(now).toISOString().slice(0, 10); }
export function markKvFull(now = Date.now()) { kvFullDay = new Date(now).toISOString().slice(0, 10); }
export function resetKvFull() { kvFullDay = null; }
