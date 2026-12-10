// Occupancy through the day, run by the Worker itself (Worker 0.20.0, 28 Nov 2026).
//
// Why here: on 28 Nov 2026 GitHub flagged the account, which stopped GitHub Actions (and hid the repo, its raw
// files and Pages). The job tools/build-occupancy.py ran on Actions; this is the same job in JavaScript, on the
// Worker's own Cron Trigger, with its data in D1 instead of the branch "occ". It needs Workers Paid: a run uses
// well over the free plan's 10 ms of CPU (NDW's file alone is 37 MB of JSON once unzipped; read as a stream here,
// so it never sits in the 128 MB of memory whole). Without Paid the timer leaves it to the GitHub job.
//
// Same behaviour as the Python job (read its docstring for the history and Remco's rules), with these
// differences:
//   NL  only NDW's whole-country file. The box calls (the fallback when the file fails or is stale, and the
//       6-hourly check) stay in the Python job; here a failed file means no Dutch readings in that run.
//   FR, PT  since 0.21.0 from the live snapshots in D1 (table live, made by src/live-job.js on the same tick, or by
//       the fallback runner), with data/fr-fast-sites.json and data/pt-fast-sites.json, as the Python job did.
//   AT  E-Control straight through the Worker's own code (no HTTP call to itself).
// Files become rows: occ_tiles (one row per tile, the JSON the Python job wrote), occ_state (pace, nl-sites,
// meta, profile, heartbeat, hb:<runner>), occ_log (one row per run). Since 0.21.0 the nightly fold runs inside the
// run (src/occ-fold.js: occ_prof, occ_days), so it never races the tiles. Tables are WITHOUT ROWID, so an upsert writes one row
// (D1 counts index rows too): ~180 tiles x 288 runs ~ 52,000 rows a day.

const NDW_FILE = "https://opendata.ndw.nu/charging_point_locations.geojson.gz";
const OCPDB = "https://api.mobidata-bw.de/ocpdb/api/public/v1/locations";
const OCPDB_MAX = 1000;
const DE_COUNTRIES = new Set(["DE", "AT"]);
const DE_OPERATOR = { ionity: "IONITY", fastned: "Fastned", enbw: "EnBW", aral: "Aral", tesla: "Tesla",
  shell: "Shell", total: "Total", allego: "Allego", electra: "Electra", essent: "E.ON", vattenfall: "Vattenfall", eneco: "Eneco" };
const SLOT_MIN = 5;
const SLOTS = 24 * 60 / SLOT_MIN;
const PACE_LEVELS = [5, 10, 15, 30];
const PAUSE_MIN = 10;
const PACE_V = 4;
const PAUSE_SLACK_S = 60;
// 0.32.0 (3 Dec): after a pause, 30 calm minutes bring a source straight back to the fastest level. On 3 Dec
// OCPDB refused ~30% of calls all day whatever the pace (13 of 30 calls at every 30 min, 16–17 UTC), so the old
// ladder (one level faster per 30 min × stops in the last 6 h, at most 2 h; 4 stops → 2 h per level) only left hours at every 15–30 min without fewer refusals.
const CALM_BACK_MIN = 30;
const RECENT_H = 6;
const TRIES = 4;
const LONG_RA_S = 60;
const RETRY = { "NDW file": [3, 30], OCPDB: [5, 60], "E-Control": [2, 20] }; // first wait (s, doubles), budget per run
// 0.27.0 (30 Nov): 10 s instead of 2. OCPDB refused 176 calls in 77 of 173 runs on 30 Nov, mostly one call that
// worked after a ~5 s wait (a short burst window at MobiData BW, likely per address, and Cloudflare's outgoing
// addresses are shared); 5 runs then ran out of tries and the pause + slower pace left hours at every 10 min.
// Six calls 10 s apart add ~40 s to a run (lock 9 min, cron wall time 15 min).
const OCPDB_GAP_S = 10;
// 0.33.0 (3 Dec): at most this many brands per run, the ones read longest ago first (missed brands before
// those). On 3 Dec evening OCPDB refused ~50% of calls (02 Dec daytime 15–20%) and the share rose as runs got
// fewer, so the refusals are MobiData BW's, not our pace; six calls a run nearly always met a refusal streak
// and a stop. Three calls a run: with 6 brands each brand every 10 min (the app bridges gaps up to 30 min).
const OCPDB_PER_RUN = 3;
const NDW_FILE_FRESH_MIN = 15;
const LOG_TZ = "Europe/Amsterdam";
const FAIL_SHARE = 0.2;
const ALPHA = "0123456789abcdefghijklmnopqrstuvwxyz";
const FAST_KW = 50;
const TZ = { PT: "Europe/Lisbon", DE: "Europe/Berlin", AT: "Europe/Vienna" };
const HOLD_DAYS = 30;
const LOCK_MIN = 9; // a run that started less than this long ago still holds the job
export const OCC_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS occ_tiles (name TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS occ_state (key TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS occ_log (day TEXT NOT NULL, t TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (day, t)) WITHOUT ROWID",
];

import { foldTiles } from "./occ-fold.js";

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const iso = (d) => new Date(d).toISOString().slice(0, 19) + "Z";
const parseT = (s) => { const t = Date.parse(String(s || "")); return Number.isFinite(t) ? t : null; };

// ---------------------------------------------------------------- dates per time zone
const FMT = {};
function localOf(ms, tz) {
  const f = FMT[tz] ||= new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, h: +p.hour % 24, m: +p.minute };
}
function addDays(day, n) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const tzOf = (cc) => TZ[cc] || "Europe/Amsterdam";

// ---------------------------------------------------------------- calls with retries (Source)
export class RateLimited extends Error {
  constructor(source, status, retryAfter = 0) {
    super(`${source}: HTTP ${status}` + (retryAfter ? `, Retry-After ${retryAfter} s` : ""));
    this.source = source; this.status = status; this.retryAfter = retryAfter;
  }
}
class HttpFail extends Error { constructor(status, msg) { super(msg || `HTTP ${status}`); this.status = status; } }
const retryAfterS = (res) => { const v = Math.floor(Number(res.headers.get("Retry-After") || 0)); return v > 0 ? v : 0; };
function shortErr(e) {
  if (e instanceof RateLimited) return `${e.status}` + (e.retryAfter ? ` RA ${e.retryAfter}` : "");
  if (e instanceof HttpFail) return `HTTP ${e.status}`;
  const t = String(e?.message || e).toLowerCase();
  return t.includes("timed out") || t.includes("timeout") || e?.name === "TimeoutError" ? "timeout" : (e?.name && e.name !== "TypeError" ? e.name : "network").slice(0, 24);
}
async function getJson(url, source, timeoutS = 60) {
  const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "EVailability-occupancy" }, signal: AbortSignal.timeout(timeoutS * 1000) });
  if (res.status === 429 || res.status === 503) { res.body?.cancel(); throw new RateLimited(source, res.status, retryAfterS(res)); }
  if (!res.ok) { res.body?.cancel(); throw new HttpFail(res.status); }
  return res.json();
}

class Source {
  constructor(name, firstWait = 1, budget = 40, tries = TRIES) {
    Object.assign(this, { name, firstWait, budget, tries });
    this.calls = this.failed = this.refused = this.skipped = 0;
    this.ok = {}; this.errs = {}; this.waited = 0; this.stopped = null; this.firstBad = this.lastBad = null;
  }
  bad(e) {
    const k = shortErr(e);
    this.errs[k] = (this.errs[k] || 0) + 1;
    const stamp = `${iso(Date.now())} ${k}`; // 0.27.0: a full UTC time, the usage page shows it in local time
    this.firstBad ||= stamp;
    this.lastBad = stamp;
  }
  stop(e) { this.stopped ||= e; return this.stopped; }
  async call(fn, onRefused) {
    for (let attempt = 1; attempt <= this.tries; attempt++) {
      if (this.stopped) { this.skipped++; throw this.stopped; }
      this.calls++;
      try {
        const r = await fn();
        this.ok[attempt] = (this.ok[attempt] || 0) + 1;
        return r;
      } catch (e) {
        if (e instanceof RateLimited) {
          this.refused++;
          this.bad(e);
          const wait = Math.max(e.retryAfter + 1, this.firstWait * 2 ** (attempt - 1)) * (1 + 0.3 * Math.random());
          const last = attempt === this.tries;
          if (e.retryAfter > LONG_RA_S || (e.status === 503 && (this.errs["503"] || 0) > 1) || (!last && this.waited + wait > this.budget)) {
            this.stopped ||= e; this.failed++; throw e;
          }
          if (last) { this.failed++; throw e; }
          this.waited += wait;
          onRefused?.(e, wait);
          await sleep(wait);
          continue;
        }
        this.bad(e);
        if (e instanceof HttpFail && e.status < 500) { this.failed++; throw e; } // 4xx: no use trying again
        if (attempt === this.tries) { this.failed++; throw e; }
        await sleep(2 * attempt);
      }
    }
  }
  summary() {
    const out = { calls: this.calls };
    if (Object.keys(this.ok).length) out.ok = Object.fromEntries(Object.entries(this.ok).sort());
    for (const [k, v] of [["fail", this.failed], ["refused", this.refused], ["skipped", this.skipped], ["wait", Math.round(this.waited * 10) / 10]]) if (v) out[k] = v;
    if (Object.keys(this.errs).length) out.errs = this.errs;
    if (this.stopped) out.stop = String(this.stopped.message || this.stopped);
    if (this.firstBad) out.bad = this.firstBad === this.lastBad ? this.firstBad : `${this.firstBad} … ${this.lastBad}`;
    return out;
  }
}

// ---------------------------------------------------------------- pace per source (pace.json)
class Pacer {
  // tick (0.24.1): the Cron's scheduled time of this run. The live job runs first and can take minutes (PT's
  // 37 MB file, up to ~170 s on 29 Nov), so a run could start at :17:53 for the :15 tick and the :20 tick, at
  // :20:45, found the last read only 2.9 min old: below every − 2 = 3 min, so NL/DE/AT were skipped and a slot
  // stayed empty (29 Nov 05:20 and 05:30). "Due" now compares the scheduled ticks, which are always 5 min apart.
  constructor(state, now, fastest = PACE_LEVELS[0], log, tick = null) {
    this.now = now; this.log = log; this.tick = Number.isFinite(tick) ? tick : null;
    this.levels = PACE_LEVELS.filter((m) => m >= fastest);
    if (!this.levels.length) this.levels = PACE_LEVELS.slice(-1);
    this.why = {};
    this.state = state && typeof state === "object" ? state : {};
    this.state.v = PACE_V;
    for (const r of Object.values(this.state)) {
      if (!r || typeof r !== "object") continue;
      if (!this.levels.includes(r.every)) r.every = this.levels.find((m) => m >= (r.every || 0)) ?? this.levels.at(-1);
    }
  }
  rec(src) { return this.state[src] ||= { every: this.levels[0] }; }
  lighter(src, why) {
    const r = this.rec(src), lvl = this.levels.indexOf(r.every);
    if (lvl > 0) { r.every = this.levels[lvl - 1]; r.calmSince = iso(this.now); this.log(`${src}: ${why}, speeding up: every ${r.every} min`); }
  }
  due(src) {
    const r = this.rec(src), until = parseT(r.until);
    // By ticks when this run and the last read both have one (a fallback runner writes only last), else by clock.
    const byTick = this.tick != null && parseT(r.tick) != null;
    const last = byTick ? parseT(r.tick) : parseT(r.last), ref = byTick ? this.tick : this.now;
    if (until && (until - this.now) / 1000 > PAUSE_SLACK_S) {
      this.log(`${src}: paused until ${r.until} (rate limited), every ${r.every} min`);
      this.why[src] = `paused until ${r.until}`; // 0.27.0: full UTC times in log texts, formatted by the page
      return false;
    }
    // 0.32.0: 30 calm minutes after a pause count also when the slower interval isn't over yet (every 30 would
    // otherwise only notice at its next read).
    const calm = parseT(r.calmSince);
    if (r.every !== this.levels[0] && calm && (this.now - calm) / 1000 >= CALM_BACK_MIN * 60) {
      r.every = this.levels[0]; r.calmSince = iso(this.now);
      this.log(`${src}: calm for ${CALM_BACK_MIN} min, back to every ${r.every} min`);
    }
    if (last && (ref - last) / 1000 < (r.every - 2) * 60) {
      const nxt = iso(last + r.every * 60000);
      this.log(`${src}: read every ${r.every} min for now, next after ${nxt}`);
      this.why[src] = `every ${r.every} min, next ${nxt}`;
      return false;
    }
    return true;
  }
  done(src, s) {
    const r = this.rec(src);
    r.last = iso(this.now);
    if (this.tick != null) r.tick = iso(this.tick); else delete r.tick;
    const cut = this.now - RECENT_H * 3600 * 1000;
    const recent = (r.recent || []).filter((x) => (parseT(x) ?? cut) > cut);
    let overload = s.stopped;
    if (!overload && s.calls >= 3 && s.failed >= FAIL_SHARE * s.calls) overload = { message: `${s.failed} of ${s.calls} calls failed` };
    const lvl = Math.max(0, this.levels.indexOf(r.every));
    if (overload) {
      const wait = Math.max(PAUSE_MIN * 60, overload.retryAfter || 0);
      const until = this.now + wait * 1000;
      recent.push(iso(this.now));
      Object.assign(r, { every: this.levels[Math.min(lvl + 1, this.levels.length - 1)], until: iso(until), calmSince: iso(until),
        lastHit: iso(this.now), why: String(overload.message || overload), hits: (r.hits | 0) + 1, recent, streak: recent.length });
      this.log(`${src}: slowing down (${r.why}): paused until ${r.until}, then every ${r.every} min`);
      return;
    }
    r.recent = recent; r.streak = recent.length;
    const calm = parseT(r.calmSince);
    if (lvl > 0 && calm && (this.now - calm) / 1000 >= CALM_BACK_MIN * 60) {
      r.every = this.levels[0]; r.calmSince = iso(this.now);
      this.log(`${src}: calm for ${CALM_BACK_MIN} min, back to every ${r.every} min`);
    }
  }
}

// ---------------------------------------------------------------- NL: NDW's whole-country file, as a stream
export function brandOfNdw(f, brands) {
  const p = f.properties || {};
  const names = `${p.operator_name || ""} ${p.owner_name || ""} ${p.suboperator_name || ""}`;
  const evse1 = `${p.country_code || "XX"}*${p.cpo_id || ""}*`;
  const evse2 = String(f.id ?? "").replace(/^([A-Z]{2})-([A-Z0-9]{3})-.*/, "$1*$2*");
  for (const b of brands) if (b.live.test(names) || b.evse.test(evse1) || b.evse.test(evse2)) return b.key;
  return null;
}
export function ndwCounts(f) {
  const av = ((f.properties || {}).availabilities || []).filter((e) => typeof e.total === "number" && typeof e.available === "number");
  const dc = av.filter((e) => String(e.power_type || "").toUpperCase() === "DC");
  const ccs = dc.filter((e) => /COMBO|CCS/i.test(String(e.connector_type || "")));
  const use = (ccs.length ? ccs : dc).filter((e) => (e.power_max || 0) / 1000 >= FAST_KW);
  if (!use.length) return null;
  const total = Math.trunc(use.reduce((a, e) => a + e.total, 0));
  return total ? [Math.trunc(use.reduce((a, e) => a + e.available, 0)), total] : null;
}

// Calls onFeature(object) for every element of the GeoJSON's "features" (or of a top-level array), without
// ever holding the whole text: brace depth is tracked over the decoded chunks, strings and escapes included.
export async function eachFeature(stream, onFeature) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let depth = 0, inStr = false, esc = false, featDepth = 0, capturing = false, parts = null, n = 0;
  for (;;) {
    const { value: s, done } = await reader.read();
    if (done) break;
    let start = capturing ? 0 : -1;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) { inStr = true; continue; }
      if (c === 123 || c === 91) {
        if (!featDepth) featDepth = c === 91 ? 2 : 3; // root [ : features at depth 2; root { : inside "features": [ at 3
        depth++;
        if (c === 123 && depth === featDepth && !capturing) { capturing = true; start = i; parts = []; }
      } else if (c === 125 || c === 93) {
        if (c === 125 && depth === featDepth && capturing) {
          parts.push(s.slice(start, i + 1));
          const text = parts.length === 1 ? parts[0] : parts.join("");
          capturing = false; parts = null; start = -1;
          onFeature(JSON.parse(text));
          n++;
        }
        depth--;
      }
    }
    if (capturing) parts.push(s.slice(start));
  }
  return n;
}

async function ndwFileStream(fetchImpl = fetch) {
  // 0.21.1: always fresh. On 28 Nov 21:35-21:55 UTC every run got a copy whose newest update was 22-47 minutes old,
  // jumping up and down (an old copy from a cache between us and NDW, not NDW itself: the GitHub job always saw 1-2
  // minutes). A query string unique per run and no-store keep any cache out of the way.
  const url = `${NDW_FILE}?t=${Date.now()}`, init = { headers: { "User-Agent": "EVailability-occupancy", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(90000) };
  let res;
  try { res = await fetchImpl(url, { ...init, cache: "no-store" }); }
  catch (e) { if (!/cache/i.test(String(e?.message))) throw e; res = await fetchImpl(url, init); } // a runtime without the cache option
  if (res.status === 429 || res.status === 503) { res.body?.cancel(); throw new RateLimited("NDW file", res.status, retryAfterS(res)); }
  if (!res.ok) { res.body?.cancel(); throw new HttpFail(res.status); }
  const reader = res.body.getReader();
  const first = await reader.read();
  const head = first.value;
  const gz = head && head[0] === 0x1f && head[1] === 0x8b; // a .gz served as a file (no Content-Encoding)
  let bytes = head ? head.length : 0;
  const raw = new ReadableStream({
    start(c) { if (head) c.enqueue(head); if (first.done) c.close(); },
    async pull(c) { const r = await reader.read(); if (r.done) c.close(); else { bytes += r.value.length; c.enqueue(r.value); } },
    cancel() { reader.cancel(); },
  });
  return { stream: gz ? raw.pipeThrough(new DecompressionStream("gzip")) : raw, bytes: () => bytes,
    lastMod: res.headers.get("Last-Modified"), cacheStatus: res.headers.get("CF-Cache-Status"), age: res.headers.get("Age") };
}

// NDW features that come in 6-hourly batches (Tesla, cpo_id TSL / ids US-TSL-…; seen 28 Nov – 5 Dec 2026).
export const ndwBatched = (f) => String(f?.properties?.cpo_id || "").toUpperCase() === "TSL" || /^US-TSL-/i.test(String(f?.id || ""));
const ndwAvail = (f) => ((f.properties || {}).availabilities || []).map((e) => [e.available, e.total]);
function fnv(str) { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
// Live or batched (0.40.0): the Tesla signature's change times of the last TSL_WINDOW_H hours. Batched (every 6 h)
// gives 1–2 in that window, live (NDW's push) many. "live" from TSL_LIVE_MIN changes, "batch" again at ≤ TSL_BATCH_MAX;
// in between the previous mode stays (so a quiet night hour doesn't flip it). Rows from before 0.40.0 have no
// changes list: their at/before count.
export const TSL_WINDOW_H = 6, TSL_LIVE_MIN = 4, TSL_BATCH_MAX = 2;
export function tslMode(prev, changed, now) {
  const cut = now - TSL_WINDOW_H * 3600000;
  const list = (prev?.changes || [prev?.before, prev?.at].filter(Boolean))
    .filter((t) => Date.parse(t) > cut);
  if (changed) list.push(iso(now));
  const changes = [...new Set(list)].slice(-20);
  const was = prev?.mode || "batch";
  const mode = changes.length >= TSL_LIVE_MIN ? "live" : changes.length <= TSL_BATCH_MAX ? "batch" : was;
  return { mode, changes };
}
// When the last Tesla batch came, from the readings already in the tiles: the newest slot of the last two days
// where any Dutch Tesla site's count changed (start of that slot, UTC ISO). Used once, before the job has seen a batch.
export function tslBatchFromTiles(tiles, now) {
  let best = null;
  for (const sites of Object.values(tiles)) for (const [key, rec] of Object.entries(sites)) {
    if (!/^nl:US-TSL-/i.test(key)) continue;
    for (const [day, d] of Object.entries(rec.d || {})) {
      for (let i = d.length - 1; i > 0; i--) {
        if (d[i] === "." || d[i - 1] === "." || d[i] === d[i - 1]) continue;
        const t = slotStart(day, i, "Europe/Amsterdam");
        if (t != null && t <= now && (best == null || t > best)) best = t;
        break;
      }
    }
  }
  return best == null ? null : iso(best);
}
// The UTC time of a local day's slot start (the zone's offset at that moment).
function slotStart(day, i, tz) {
  const guess = Date.parse(`${day}T00:00:00Z`) + i * SLOT_MIN * 60000;
  if (!Number.isFinite(guess)) return null;
  let t = guess;
  for (let k = 0; k < 2; k++) { const l = localOf(t, tz); const lt = Date.parse(`${l.day}T00:00:00Z`) + (l.h * 60 + l.m) * 60000; t += guess - lt; }
  return t;
}

async function nlFromFile(brands, now, src, log) {
  const info = {};
  let found = {}, feats = 0, newest = "", tslSig = 0, tslN = 0;
  try {
    await src.call(async () => {
      found = {}; feats = 0; newest = ""; tslSig = 0; tslN = 0;
      const { stream, bytes, lastMod, cacheStatus, age } = await ndwFileStream();
      Object.assign(info, { lastMod: lastMod || undefined, cache: cacheStatus || undefined, cacheAge: age || undefined });
      feats = await eachFeature(stream, (f) => {
        const lu = String((f.properties || {}).last_updated || "");
        // Tesla (cpo TSL): counts come in a batch about every 6 h and last_updated stays old, so it neither counts
        // for the file's freshness nor tells when the batch came; a signature over all its sites does (0.35.0).
        if (ndwBatched(f)) { tslSig = (tslSig ^ fnv(`${f.id}|${JSON.stringify(ndwAvail(f))}`)) >>> 0; tslN++; }
        else if (lu > newest) newest = lu;
        const c = ndwCounts(f);
        if (!c) return;
        const b = brandOfNdw(f, brands);
        if (!b) return;
        const [lon, lat] = (f.geometry || {}).coordinates || [];
        if (lat == null || lon == null) return;
        found[String(f.id)] = [[b, Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5, (f.properties || {}).address || ""], c];
      });
      info.bytes = bytes();
    });
  } catch (e) {
    info.error = shortErr(e) === "SyntaxError" ? `unreadable: ${String(e.message).slice(0, 60)}` : shortErr(e);
    log("NDW file failed:", e.message || e);
    return [null, info];
  }
  info.features = feats;
  info.newest = newest;
  if (tslN) info.tsl = { sig: tslSig.toString(16), n: tslN };
  const t = parseT(newest);
  const age = t ? (now - t) / 60000 : 1e9;
  info.ageMin = Math.round(age * 10) / 10;
  if (age > NDW_FILE_FRESH_MIN) {
    info.error = `newest update ${Math.round(age)} min old`;
    log(`NDW file: newest update ${newest} (${Math.round(age)} min old): no Dutch readings this run`);
    return [null, info];
  }
  log(`NDW file: ${feats} charge points, newest update ${newest}, ${Object.keys(found).length} fast sites of the followed brands`);
  return [found, info];
}

// ---------------------------------------------------------------- DE: OCPDB
const SIDE_WORDS = /\b(nord|north|süd|sued|south|ost|east|west|richtung\s+\S+)\b/gi;
function oppositeSides(a, b) {
  const w = (s) => (String(s || "").match(SIDE_WORDS) || []).map((x) => x.toLowerCase()).sort().join("|");
  const wa = w(a), wb = w(b);
  return wa !== wb && (wa || wb) !== "";
}
function km(lat1, lon1, lat2, lon2) {
  const p = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * p / 2) ** 2 + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin((lon2 - lon1) * p / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}
function deBrandOf(loc, brands) {
  let names = ["operator", "owner", "suboperator"].map((k) => String((loc[k] || {}).name || "")).join(" ");
  names += " " + String(loc.name || "");
  const evses = (loc.evses || []).map((e) => String(e.evse_id || e.uid || "").replace(/\s/g, ""));
  for (const b of brands) if (b.live.test(names) || evses.some((x) => b.evse.test(x))) return b.key;
  return null;
}
const ISO3 = { DEU: "DE", AUT: "AT", CHE: "CH", NLD: "NL", BEL: "BE", FRA: "FR", LUX: "LU", DNK: "DK", POL: "PL", CZE: "CZ", ITA: "IT", LIE: "LI" };
function deCountry(loc) {
  const c = String(loc.country || loc.country_code || "").toUpperCase();
  return ISO3[c] || (c.length === 2 ? c : c);
}
function deCoords(loc) {
  const c = loc.coordinates || {};
  const lat = parseFloat(c.latitude ?? c.lat), lon = parseFloat(c.longitude ?? c.lon);
  return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null;
}
// first (0.32.0): brand keys a stopped run didn't read go first, so a stop never leaves the same brands stale
// twice. The answers are merged in the brands' own order, so the result doesn't depend on the call order.
// readAt (0.33.0): {brand key: ISO time of its last answer}; per: brands asked this run (oldest read first).
export function deAskOrder(brands, first = [], readAt = {}, per = OCPDB_PER_RUN) {
  const byKey = new Map(brands.map((b) => [b.key, b]));
  const lead = [...new Set(first)].filter((k) => byKey.has(k)).map((k) => byKey.get(k));
  const at = (b) => parseT(readAt[b.key]) || 0;
  const rest = brands.map((b, i) => [b, i]).filter(([b]) => !lead.includes(b))
    .sort((x, y) => at(x[0]) - at(y[0]) || x[1] - y[1]).map(([b]) => b);
  return [...lead, ...rest].slice(0, Math.max(1, per || brands.length));
}
async function deSites(brands, src, log, first = [], readAt = {}, per = OCPDB_PER_RUN) {
  const locs = new Map(), got = new Map();
  let calls = 0;
  const ask = deAskOrder(brands, first, readAt, per);
  for (let n = 0; n < ask.length; n++) {
    const b = ask[n];
    const term = DE_OPERATOR[b.key] || b.key;
    const url = `${OCPDB}?operator_name=${encodeURIComponent(term)}&limit=${OCPDB_MAX}`;
    if (n) await sleep(OCPDB_GAP_S);
    let data;
    try {
      calls++;
      data = await src.call(() => getJson(url, "OCPDB", 120), (e, w) => log(`DE ${b.key}: OCPDB ${e.message}: waiting ${Math.round(w)} s, then once more`));
    } catch (e) {
      if (src.stopped) { log(`DE ${b.key}: OCPDB still refusing, the other brands wait (first next run):`, e.message); break; }
      log(`DE ${b.key}: OCPDB failed:`, e.message);
      continue;
    }
    got.set(b.key, Array.isArray(data) ? data : (data.items || []));
  }
  for (const b of brands) {
    const items = got.get(b.key);
    if (!items) continue;
    const term = DE_OPERATOR[b.key] || b.key;
    if (items.length >= OCPDB_MAX) log(`DE ${b.key}: ${items.length} locations, at the page limit: some may be missing`);
    let mine = 0;
    for (const loc of items) {
      if (deBrandOf(loc, [b]) && deCoords(loc) && DE_COUNTRIES.has(deCountry(loc))) { locs.set(String(loc.id), [b.key, loc]); mine++; }
    }
    log(`DE ${b.key} (operator_name=${term}): ${items.length} locations, ${mine} of the brand`);
  }
  const missed = ask.map((b) => b.key).filter((k) => !got.has(k)); // in call order, so the priority holds
  const liveCount = (loc) => (loc.evses || []).filter((e) => e.status && e.status !== "STATIC" && e.status !== "UNKNOWN").length;
  const order = [...locs.entries()].sort((x, y) => (liveCount(y[1][1]) - liveCount(x[1][1])) ||
    ((/^\d+$/.test(x[0]) ? +x[0] : 0) - (/^\d+$/.test(y[0]) ? +y[0] : 0)));
  const sites = []; // [brand, lat, lon, name, members]
  for (const [lid, [b, loc]] of order) {
    const [lat, lon] = deCoords(loc);
    const s = sites.find((s) => s[0] === b && km(lat, lon, s[1], s[2]) <= 0.08 && !oppositeSides(s[3], loc.name));
    if (s) s[4].push([lid, loc]);
    else sites.push([b, lat, lon, loc.name || "", [[lid, loc]]]);
  }
  const out = {};
  for (const [b, lat, lon, name, members] of sites) {
    const byId = {};
    for (const [lid, loc] of members) {
      (loc.evses || []).forEach((e, i) => {
        const st = e.status;
        if (st === "REMOVED" || st === "PLANNED") return;
        const eid = String(e.evse_id || e.uid || `${lid}-${i}`).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        const live = !!st && st !== "STATIC" && st !== "UNKNOWN";
        if (byId[eid]?.live) return;
        const kw = Math.max(0, ...(e.connectors || []).map((c) => (c.max_electric_power || 0) / 1000));
        byId[eid] = { st, live, kw };
      });
    }
    const pts = Object.values(byId).filter((p) => p.kw >= FAST_KW && p.live);
    const known = pts.filter((p) => ["AVAILABLE", "OUTOFORDER", "INOPERATIVE", "CHARGING", "BLOCKED", "RESERVED"].includes(p.st));
    if (!known.length) continue;
    const free = pts.filter((p) => p.st === "AVAILABLE").length;
    const key = "de:" + members.map(([lid]) => lid).sort((a, c) => a.length - c.length || (a < c ? -1 : a > c ? 1 : 0))[0];
    out[key] = [{ b, cc: deCountry(members[0][1]), lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5, n: name }, [free, pts.length]];
  }
  return [out, calls, missed, ask.length, [...got.keys()]];
}

// ---------------------------------------------------------------- AT: E-Control through the Worker's own code
async function atSites(atPart, src, log) {
  const out = {};
  let calls = 0, part = 0, parts = 1;
  while (part < parts && part < 40) {
    let data;
    try {
      calls++;
      data = await src.call(() => atPart(part));
    } catch (e) {
      if (src.stopped) { log(`AT part ${part}: rate limited, the other parts wait:`, e.message); break; }
      log(`AT part ${part} failed:`, e.message);
      part++;
      continue;
    }
    if (!data?.ok) { log("AT skipped:", data?.reason); break; }
    parts = Math.trunc(data.parts || 0);
    for (const x of data.sites || []) {
      out[`at:${x.id}`] = [{ b: x.b, cc: "AT", lat: Math.round(x.lat * 1e5) / 1e5, lon: Math.round(x.lon * 1e5) / 1e5, n: x.n || "" }, [Math.trunc(x.free), Math.trunc(x.total)]];
    }
    part++;
    if (data.limited) { log(`AT part ${part - 1}: E-Control rate limited the Worker, the other parts wait`); src.stop(new RateLimited("E-Control", 429)); break; }
  }
  log(`AT: ${Object.keys(out).length} readings from ${calls} calls (${parts} parts)`);
  return [out, calls];
}

// ---------------------------------------------------------------- FR, PT from the live snapshots (as fr_sites / pt_sites in Python)
const SNAP_MAX_MIN = 30;
function lettersCount(codes, ages) {
  const known = [...codes].filter((c) => c === "F" || c === "U" || c === "O");
  if (!known.length) return null;
  const seen = [...codes].map((c, i) => (c !== "-" ? ages?.[i] : null)).filter((a) => a != null);
  if (seen.length && Math.min(...seen) > 24 * 60) return null; // nothing changed for a day: frozen
  return [[...codes].filter((c) => c === "F").length, known.length];
}
export function frReadings(snap, idx, followed, now, notes) {
  const out = {};
  if (!snap || !idx) { notes.FR = "no snapshot"; return out; }
  const age = (now - (parseT(snap.at) ?? 0)) / 60000;
  if (age > SNAP_MAX_MIN) { notes.FR = `snapshot ${Math.round(age)} min old`; return out; }
  if (snap.index && snap.index !== idx.built) { notes.FR = "other index version"; return out; }
  idx.sites.forEach((s, i) => {
    if (!followed.has(s[0])) return;
    const v = snap.s?.[String(i)];
    const c = v ? lettersCount(v[0], v[1]) : null;
    if (c) out[`fr:${(s[5] && s[5].length ? s[5][s[5].length - 1] : String(i))}`] = [{ b: s[0], cc: "FR", lat: s[1], lon: s[2], n: s[4] }, c];
  });
  return out;
}
export function ptReadings(snap, idx, followed, now, notes) {
  const out = {};
  if (!snap || !idx) { notes.PT = "no snapshot"; return out; }
  const age = (now - (parseT(snap.pub) ?? 0)) / 60000;
  if (age > SNAP_MAX_MIN) { notes.PT = `snapshot ${Math.round(age)} min old`; return out; }
  for (const s of idx.sites) {
    if (!followed.has(s[1])) continue;
    const v = snap.s?.[s[0]];
    const c = v ? lettersCount(v[0], v[1]) : null;
    if (c) out[`pt:${s[0]}`] = [{ b: s[1], cc: "PT", lat: s[3], lon: s[4], n: s[6] }, c];
  }
  return out;
}

// ---------------------------------------------------------------- store
function stretch(days) {
  const out = {};
  for (const [d, v] of Object.entries(days || {})) {
    out[d] = v && v.length < SLOTS && SLOTS % v.length === 0 ? [...v].map((ch) => ch.repeat(SLOTS / v.length)).join("") : v;
  }
  return out;
}
const tileOf = (lat, lon) => `t_${Math.floor(lat)}_${Math.floor(lon)}.json`;
function put(tiles, key, info, c, now) {
  const tz = tzOf(info.cc);
  const local = localOf(now, tz);
  const slot = Math.floor((local.h * 60 + local.m) / SLOT_MIN);
  const tile = tiles[tileOf(info.lat, info.lon)] ||= {};
  const rec = tile[key] || { d: {} };
  Object.assign(rec, { b: info.b, cc: info.cc, tz, lat: info.lat, lon: info.lon, n: info.n || rec.n || "", t: c[1] });
  const s = (rec.d[local.day] || "").padEnd(SLOTS, ".").split("");
  s[slot] = ALPHA[Math.max(0, Math.min(ALPHA.length - 1, c[0]))];
  rec.d[local.day] = s.join("");
  tile[key] = rec;
}
function prune(tiles, now, keepDays, folded) {
  const today = {};
  for (const [name, sites] of Object.entries(tiles)) {
    for (const [key, rec] of Object.entries(sites)) {
      const tz = rec.tz || "Europe/Amsterdam";
      const t = today[tz] ||= localOf(now, tz).day;
      const first = addDays(t, -(keepDays - 1)), hold = addDays(t, -HOLD_DAYS);
      rec.d = Object.fromEntries(Object.entries(rec.d || {}).filter(([d]) => d >= first || (!folded.has(d) && d >= hold)));
      if (!Object.keys(rec.d).length) delete sites[key];
    }
    if (!Object.keys(sites).length) delete tiles[name];
  }
}

// ---------------------------------------------------------------- D1
// 0.40.1: the schema batch and every state read go through d1Retry as well (10 Dec 05:00:50 UTC the lock read at
// the very start of the run got "D1_ERROR: internal error" and the slot was lost; 0.38.0 only covered later calls).
async function ensureSchema(db, log) { await d1Retry(() => db.batch(OCC_SCHEMA.map((q) => db.prepare(q))), undefined, log); }
async function stateGet(db, key, log) {
  const body = await d1Retry(() => db.prepare("SELECT body FROM occ_state WHERE key = ?").bind(key).first("body"), undefined, log);
  if (body == null) return null;
  try { return JSON.parse(body); } catch (_) { return null; }
}
const statePut = (db, key, value) => db.prepare("INSERT INTO occ_state (key, body) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body").bind(key, JSON.stringify(value));
const tilePut = (db, name, body, at) => db.prepare("INSERT INTO occ_tiles (name, body, at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET body = excluded.body, at = excluded.at").bind(name, body, at);
// 0.38.0: D1 sometimes drops a call mid-way ("ReadableStream received over RPC disconnected prematurely",
// "Network connection lost", "internal error"; 6 Dec 12:36 UTC it cost a whole run). The writes here are upserts
// and the reads have no side effects, so a dropped call is simply sent again (up to 2 more times, 1 s then 3 s).
export const D1_RETRY_MS = [1000, 3000];
export function d1Transient(e) {
  const m = String(e?.message || e || "");
  return /disconnected prematurely|network connection lost|internal error|storage caused object to be reset|object to be reset|reset because its code was updated|D1_ERROR: .*(timed? ?out|overloaded|try again)/i.test(m)
    && !/SQLITE_(ERROR|CONSTRAINT|TOOBIG)|no such (table|column)|syntax error/i.test(m);
}
export async function d1Retry(fn, waits = D1_RETRY_MS, log) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i >= waits.length || !d1Transient(e)) throw e;
      if (log) log("D1 call dropped, trying again:", String(e.message || e).slice(0, 120));
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}
async function batched(db, stmts, size = 25, log) { for (let i = 0; i < stmts.length; i += size) { const part = stmts.slice(i, i + size); await d1Retry(() => db.batch(part), undefined, log); } }

// First run on D1: the branch "occ" as it was on 28 Nov 2026 19:05 (seed/occ/ in the static assets, with an
// index.json listing its files), so the stored days carry on. Once imported, a later deploy can drop seed/.
async function importSeed(env, log) {
  if (await stateGet(env.DB, "seeded")) return false;
  // 0.21.0: never over data that's already there (e.g. written by the fallback runner first).
  if (await env.DB.prepare("SELECT name FROM occ_tiles LIMIT 1").first("name")) {
    await statePut(env.DB, "seeded", { at: iso(Date.now()), skipped: "tiles already in D1" }).run();
    return false;
  }
  let list = null;
  try {
    const res = await env.ASSETS.fetch(new Request("https://assets.local/seed/occ/index.json"));
    if (res.ok) list = (await res.json()).files || [];
  } catch (e) { log("Seed index unreadable:", e.message); }
  let tiles = 0, lines = 0;
  for (const name of list || []) {
    const res = await env.ASSETS.fetch(new Request(`https://assets.local/seed/occ/${name}`));
    if (!res.ok) continue;
    const text = await res.text();
    if (/^t_-?\d+_-?\d+\.json$/.test(name)) {
      let at = null;
      try { at = JSON.parse(text).at || null; } catch (_) { continue; }
      await tilePut(env.DB, name, text, at).run();
      tiles++;
    } else if (/^log-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) {
      const day = name.slice(4, 14);
      const stmts = text.split("\n").filter(Boolean).map((l) => { try { return [JSON.parse(l).t, l]; } catch (_) { return null; } }).filter(Boolean)
        .map(([t, l]) => env.DB.prepare("INSERT OR IGNORE INTO occ_log (day, t, line) VALUES (?, ?, ?)").bind(day, t, l));
      await batched(env.DB, stmts, 50);
      lines += stmts.length;
    } else if (/^(pace|nl-sites|meta|profile)\.json$/.test(name)) {
      try { await statePut(env.DB, name.replace(/\.json$/, ""), JSON.parse(text)).run(); } catch (_) {}
    }
  }
  await statePut(env.DB, "seeded", { at: iso(Date.now()), tiles, lines, files: (list || []).length }).run();
  log(`Seed: ${tiles} tiles and ${lines} log lines from the branch occ`);
  return true;
}

// ---------------------------------------------------------------- the run
// opts: { brands: [{key, live: RegExp, evse: RegExp, de?: false}], keepDays, everyMin, atPart: async (part) => answer of
// /occupancy/at, now? }. Returns {skipped} or {line, meta}.
export async function runOccupancy(env, opts) {
  const logs = [];
  const log = (...a) => { const s = a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" "); logs.push(s); console.log("Occ", s); };
  const db = env.DB;
  if (!db) return { skipped: "no D1 binding" };
  const t0 = Date.now();
  const now = opts.now ?? Date.now();
  await ensureSchema(db, log);
  const lock = await stateGet(db, "lock", log);
  if (lock && now - (parseT(lock.at) || 0) < LOCK_MIN * 60000 && !opts.force) return { skipped: `a run started at ${lock.at} is still busy` };
  await d1Retry(() => statePut(db, "lock", { at: iso(now) }).run(), undefined, log);
  try {
    await importSeed(env, log);
    const brands = opts.brands || [];
    if (!brands.length) return { skipped: "off" };
    const keepDays = opts.keepDays || 8;
    const followed = new Set(brands.map((b) => b.key));
    const brandSig = [...followed].sort().join(",");
    const SRC = Object.fromEntries(Object.entries(RETRY).map(([k, v]) => [k, new Source(k, ...v)]));

    // What's stored so far
    const tiles = {};
    const { results } = await d1Retry(() => db.prepare("SELECT name, body FROM occ_tiles").all(), undefined, log);
    for (const r of results || []) {
      try {
        const doc = JSON.parse(r.body);
        const sites = doc.sites || {};
        if ((doc.slotMin || 15) !== SLOT_MIN) for (const rec of Object.values(sites)) rec.d = stretch(rec.d);
        tiles[r.name] = sites;
      } catch (e) { log("Unreadable", r.name, e.message); }
    }
    const before = new Set(Object.keys(tiles));
    let nl = (await stateGet(db, "nl-sites", log)) || { at: null, brands: "", sites: {} };
    const pacer = new Pacer(await stateGet(db, "pace", log), now, Number(opts.everyMin) || PACE_LEVELS[0], log, opts.tick);
    const prevBrands = new Set(String(pacer.state.brands || "").split(",").filter(Boolean));
    if (prevBrands.size && [...followed].every((k) => prevBrands.has(k)) && followed.size < prevBrands.size) {
      pacer.lighter("OCPDB", `${prevBrands.size} → ${followed.size} brands`);
    }
    pacer.state.brands = brandSig;
    const readings = {};

    // NL: the whole-country file
    let fileInfo = null, nlMode = null;
    const fileDue = pacer.due("NDW file");
    if (fileDue) {
      const [found, info] = await nlFromFile(brands, now, SRC["NDW file"], log);
      fileInfo = info;
      pacer.done("NDW file", SRC["NDW file"]);
      if (found) {
        nlMode = "file";
        nl = { at: iso(now), brands: brandSig, scanCalls: nl.scanCalls || 288, sites: Object.fromEntries(Object.entries(found).map(([id, [site]]) => [id, site])),
          source: "file", checkedAt: nl.checkedAt || null };
        for (const [id, [, c]] of Object.entries(found)) {
          const [b, lat, lon, name] = nl.sites[id];
          if (followed.has(b)) readings[`nl:${id}`] = [{ b, cc: "NL", lat, lon, n: name }, c];
        }
      }
    }
    // Tesla's batch time (0.35.0): the Worker's /status gives a Dutch Tesla number this age. Written only on a change.
    // 0.40.0: also whether Tesla is still batched. NDW (7 Dec 2026): Tesla's push connection is on NDW's staging only,
    // production pulls every 6 h; once the push is live the counts change many times an hour. So the row keeps the
    // change times of the last 6 h and mode "live" / "batch" (tslMode()); the Worker treats Tesla as live in "live".
    let tslPut = null;
    if (fileInfo?.tsl) {
      const prevB = await stateGet(db, "ndwbatch:TSL", log);
      if (!prevB) {
        const at = tslBatchFromTiles(tiles, now);
        tslPut = { sig: fileInfo.tsl.sig, at, n: fileInfo.tsl.n, from: "tiles", mode: "batch", changes: at ? [at] : [] };
      } else {
        const changed = prevB.sig !== fileInfo.tsl.sig;
        const m = tslMode(prevB, changed, now);
        if (changed) tslPut = { sig: fileInfo.tsl.sig, at: iso(now), n: fileInfo.tsl.n, before: prevB.at || null, ...m };
        else if (m.mode !== (prevB.mode || "batch")) tslPut = { ...prevB, ...m };
        if (tslPut && tslPut.mode !== (prevB.mode || "batch")) log(`NDW Tesla now ${tslPut.mode === "live" ? "live (pushed)" : "batched again"}: ${tslPut.changes.length} changes in ${TSL_WINDOW_H} h`);
      }
      if (tslPut && (tslPut.from || tslPut.at === iso(now))) log(`NDW Tesla batch: ${tslPut.at} (${tslPut.n} sites${tslPut.from ? ", from the tiles" : ""})`);
    }
    const nlCount = Object.keys(readings).length;
    pacer.why.NDW = nlMode === "file" ? "not needed: the file had everything" : "boxes: only in the GitHub job";

    // DE
    let de = {}, deCalls = 0, deMissed = null, deAsked = 0, deGot = [];
    // 0.37.0: brands without German sites (config de: false, e.g. Powerdot) get no OCPDB turn
    const deBrands = brands.filter((b) => b.de !== false);
    const ocDue = deBrands.length > 0 && pacer.due("OCPDB");
    if (!deBrands.length) pacer.why.OCPDB = "no followed brand has German sites";
    if (ocDue) {
      const ocRec = pacer.rec("OCPDB");
      const readAt = ocRec.readAt && typeof ocRec.readAt === "object" ? ocRec.readAt : {};
      const per = opts.ocpdbPerRun ?? OCPDB_PER_RUN;
      try { [de, deCalls, deMissed, deAsked, deGot] = await deSites(deBrands, SRC.OCPDB, log, ocRec.missed || [], readAt, per); }
      catch (e) { log("DE failed:", e.message); SRC.OCPDB.failed++; SRC.OCPDB.bad(e); }
      if (deMissed?.length) ocRec.missed = deMissed; else if (deMissed) delete ocRec.missed;
      for (const k of deGot) readAt[k] = iso(now);
      for (const k of Object.keys(readAt)) if (!deBrands.some((b) => b.key === k)) delete readAt[k];
      ocRec.readAt = readAt;
      pacer.done("OCPDB", SRC.OCPDB);
    }
    Object.assign(readings, de);
    // AT
    let at = {}, atCalls = 0;
    const atDue = pacer.due("E-Control") && !!opts.atPart;
    if (atDue) {
      try { [at, atCalls] = await atSites(opts.atPart, SRC["E-Control"], log); }
      catch (e) { log("AT failed:", e.message); SRC["E-Control"].failed++; SRC["E-Control"].bad(e); }
      pacer.done("E-Control", SRC["E-Control"]);
    }
    Object.assign(readings, at);
    // FR, PT: the snapshots made on this tick (opts.live: {fr: {snap, idx}, pt: {snap, idx}})
    const notes = {};
    let fr = {}, pt = {};
    if (opts.live) {
      try {
        const lv = await opts.live();
        fr = frReadings(lv.fr?.snap, lv.fr?.idx, followed, now, notes);
        pt = ptReadings(lv.pt?.snap, lv.pt?.idx, followed, now, notes);
        if (lv.frOff) notes.FR = "France live is off";
      } catch (e) { notes.FR = notes.PT = `failed: ${String(e.message).slice(0, 60)}`; }
    } else { notes.FR = notes.PT = "no snapshots"; }
    Object.assign(readings, fr, pt);

    for (const [key, [info, c]] of Object.entries(readings)) put(tiles, key, info, c, now);
    let profile = (await stateGet(db, "profile", log)) || {};
    // The nightly fold (0.21.0): finished days into the weekday profiles and occ_days, today's usual line into the
    // tiles. Inside the run, under its lock, so nothing writes the tiles in between.
    if (opts.fold !== false) {
      try { const next = await foldTiles(db, tiles, profile, now, log); if (next) profile = next; }
      catch (e) { log("Fold failed (the days stay in the tiles; next run tries again):", e.message); }
    }
    const folded = new Set(profile.store === "d1" ? profile.folded || [] : []);
    prune(tiles, now, keepDays, folded);

    // Write
    const stamp = iso(now);
    const stmts = Object.entries(tiles).map(([name, sites]) => tilePut(db, name, JSON.stringify({ v: 1, at: stamp, slotMin: SLOT_MIN, sites }), stamp));
    for (const name of before) if (!tiles[name]) stmts.push(db.prepare("DELETE FROM occ_tiles WHERE name = ?").bind(name));
    await batched(db, stmts, 25, log);

    const secs = Math.round((Date.now() - t0) / 100) / 10;
    const entry = (name, due, src, read, of, extra = {}) => {
      const r = pacer.state[name] && typeof pacer.state[name] === "object" ? pacer.state[name] : {};
      const e = due ? { due: 1 } : { due: 0, why: pacer.why[name] || "" };
      if (due && src) Object.assign(e, src.summary());
      if (read != null && due) e.read = read;
      if (of != null && due) e.of = of;
      if (r.every) e.every = r.every;
      if (r.until && parseT(r.until) > now) e.until = r.until;
      for (const [k, v] of Object.entries(extra)) if (v != null) e[k] = v;
      return e;
    };
    const nlOf = Object.values(nl.sites || {}).filter((v) => followed.has(v[0])).length;
    const deRead = Object.values(de).filter(([i]) => i.cc === "DE").length;
    const line = { t: stamp, secs, runner: "cloudflare",
      "NDW file": entry("NDW file", fileDue, SRC["NDW file"], nlMode === "file" ? nlCount : 0, nlMode === "file" ? nlOf : null,
        fileInfo ? { bytes: fileInfo.bytes, features: fileInfo.features, ageMin: fileInfo.ageMin, error: fileInfo.error,
          lastMod: fileInfo.lastMod, cache: fileInfo.cache, cacheAge: fileInfo.cacheAge } : {}),
      NDW: { due: 0, why: pacer.why.NDW, mode: nlMode || undefined },
      // of = brands asked; brands = how many answered (0.32.0; the page showed "1,729/6", sites over brands);
      // 0.33.0: asked = this run's turn (at most OCPDB_PER_RUN), followed = all brands
      OCPDB: entry("OCPDB", ocDue, SRC.OCPDB, deRead, deAsked || deBrands.length,
        deMissed ? { brands: deGot.length, followed: deBrands.length } : {}),
      "E-Control": entry("E-Control", atDue, SRC["E-Control"], Object.keys(at).length),
      FR: { due: 1, read: Object.keys(fr).length, ...(notes.FR ? { why: notes.FR } : {}) },
      PT: { due: 1, read: Object.keys(pt).length, ...(notes.PT ? { why: notes.PT } : {}) } };
    const li = typeof opts.liveInfo === "function" ? opts.liveInfo() : opts.liveInfo; // 0.30.0: a getter (the live job runs beside)
    if (li) line.live = li;
    const meta = { at: stamp, secs, runner: "cloudflare", brands: brandSig, keepDays,
      readings: { NL: nlCount, FR: Object.keys(fr).length, PT: Object.keys(pt).length, DE: deRead, AT: Object.keys(at).length + Object.values(de).filter(([i]) => i.cc === "AT").length },
      ndwCalls: 0, ocpdbCalls: deCalls, workerAtCalls: atCalls, nlSites: Object.keys(nl.sites || {}).length,
      tiles: Object.keys(tiles).length, sites: Object.values(tiles).reduce((a, s) => a + Object.keys(s).length, 0),
      pace: Object.fromEntries(Object.entries(pacer.state).filter(([, r]) => r && typeof r === "object")
        .map(([k, r]) => [k, Object.fromEntries(Object.entries(r).filter(([x]) => ["every", "until", "lastHit", "why", "streak"].includes(x)))])),
      fastest: pacer.levels[0] };
    const logDay = localOf(now, LOG_TZ).day;
    const firstLog = addDays(logDay, -(keepDays - 1)), holdLog = addDays(logDay, -HOLD_DAYS);
    const oldDays = (await d1Retry(() => db.prepare("SELECT DISTINCT day FROM occ_log WHERE day < ?").bind(firstLog).all(), undefined, log)).results?.map((r) => r.day) || [];
    const fin = [
      db.prepare("INSERT OR REPLACE INTO occ_log (day, t, line) VALUES (?, ?, ?)").bind(logDay, stamp, JSON.stringify(line)),
      statePut(db, "nl-sites", nl), statePut(db, "pace", pacer.state), statePut(db, "meta", meta),
      statePut(db, "heartbeat", { runner: "cloudflare", at: stamp, readings: Object.keys(readings).length }),
      statePut(db, "hb:cloudflare", { at: stamp, readings: Object.keys(readings).length }),
      ...(tslPut ? [statePut(db, "ndwbatch:TSL", tslPut)] : []),
      ...oldDays.filter((d) => folded.has(d) || d < holdLog).map((d) => db.prepare("DELETE FROM occ_log WHERE day = ?").bind(d)),
    ];
    await d1Retry(() => db.batch(fin), undefined, log);
    log("Done:", JSON.stringify(meta.readings), `${secs} s`);
    return { line, meta, logs };
  } finally {
    await statePut(db, "lock", { at: "1970-01-01T00:00:00Z" }).run().catch(() => {});
  }
}

// For the Worker's GET /occupancy: one tile's JSON (or null).
export async function occTileFromDb(db, name) {
  const body = await db.prepare("SELECT body FROM occ_tiles WHERE name = ?").bind(name).first("body");
  return body == null ? null : JSON.parse(body);
}
// For the usage page's "Occupancy job" section: the day's runs as JSON lines (like log-<date>.jsonl was).
export async function occLogText(db, day) {
  const { results } = await db.prepare("SELECT line FROM occ_log WHERE day = ? ORDER BY t").bind(day).all();
  return (results || []).map((r) => r.line).join("\n") + ((results || []).length ? "\n" : "");
}

// For the usage page and the timer's alerts (Worker 0.22.0): who runs the job, the heartbeats and the last fold.
// One D1 read. runners: {cloudflare, github, synology: {at, readings, ...} | null}; newest: the runner of the
// newest heartbeat; fold: the profile's "last" (from the Worker or the fallback runner) plus how many dates are folded.
export const OCC_RUNNERS = ["cloudflare", "github", "synology"];
export async function occStatus(db, now = Date.now()) {
  const keys = ["heartbeat", "lock", "profile", ...OCC_RUNNERS.map((r) => `hb:${r}`)];
  let rows = [];
  try { rows = (await db.prepare(`SELECT key, body FROM occ_state WHERE key IN (${keys.map(() => "?").join(", ")})`).bind(...keys).all()).results || []; }
  catch (e) { if (/no such table/.test(e.message)) rows = []; else throw e; }
  const st = {};
  for (const r of rows) { try { st[r.key] = JSON.parse(r.body); } catch (_) {} }
  const runners = Object.fromEntries(OCC_RUNNERS.map((r) => [r, st[`hb:${r}`] || null]));
  // Worker 0.20 wrote only "heartbeat" (runner cloudflare): count it for its runner when that has no own key yet.
  const hb = st.heartbeat;
  if (hb?.runner && runners[hb.runner] == null && OCC_RUNNERS.includes(hb.runner)) runners[hb.runner] = { at: hb.at, readings: hb.readings };
  let newest = null, newestAt = 0;
  for (const [r, v] of Object.entries(runners)) { const t = parseT(v?.at); if (t && t > newestAt) { newestAt = t; newest = r; } }
  const prof = st.profile || null;
  const lockAt = parseT(st.lock?.at);
  return {
    now: iso(now), runners, newest, newestAt: newestAt ? iso(newestAt) : null,
    silentMin: newestAt ? Math.round((now - newestAt) / 60000) : null,
    busy: lockAt && now - lockAt < LOCK_MIN * 60000 ? { at: st.lock.at, runner: st.lock.runner || null } : null,
    fold: prof ? { store: prof.store || "github", folded: (prof.folded || []).length, lastDate: (prof.folded || []).at(-1) || null, last: prof.last || null } : null,
  };
}
