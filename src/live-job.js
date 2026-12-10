// France and Portugal live status, made by the Worker itself (Worker 0.21.0, 28 Nov 2026).
//
// Until 0.20 two GitHub jobs made these snapshots (fr-live.yml with tools/build-fr-status.py, pt-live.yml with
// tools/build-pt-status.py) and force-pushed them to the branches live-fr and live. GitHub flagged the account on
// 28 Nov 2026, so they stopped. Here the same work runs on the Worker's Cron Trigger, with Workers Paid (the files
// are 9.5 MB of CSV and 36-40 MB of XML: far over the free plan's 10 ms of CPU), and the result goes into D1:
// table live, one row per country (cc "FR" / "PT"), body = the same JSON the Python jobs wrote, so the Worker's
// readers (frSummary, ptSummary) and the occupancy job need no change. Without Paid, the fallback runner
// (tools/occ-fallback.py on GitHub or the Synology) runs the Python scripts and writes the same rows through
// Cloudflare's D1 API.
//
// Both files are read as streams: the CSV line by line, the XML tag by tag, so neither sits in memory whole.

import { d1Retry } from "./occ-job.js";

// 0.40.1: D1 calls here go through d1Retry too (10 Dec 05:00 UTC France's snapshot write got "D1_ERROR: internal
// error" and the run counted as failed; sent again after 1 s / 3 s it would have worked).
const d1log = (...a) => console.log("Live", ...a);

export const LIVE_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS live (cc TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT) WITHOUT ROWID",
];
const FR_URL = "https://transport.data.gouv.fr/resources/84098/download";
const PT_URLS = ["https://ev-nap.mobie.pt/integration/nap/evActualStatus", "https://pgm.mobie.pt/integration/nap/evActualStatus"];
const UA = "EVailability live (evailability.remco-dv.workers.dev)";
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
const parseT = (s) => { if (!s) return null; const t = Date.parse(String(s).trim().replace(" ", "T")); return Number.isFinite(t) ? t : null; };
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

export async function liveGet(db, cc) {
  const row = await d1Retry(() => db.prepare("SELECT body FROM live WHERE cc = ?").bind(cc).first("body"), undefined, d1log);
  if (row == null) return null;
  try { return JSON.parse(row); } catch (_) { return null; }
}
const livePut = (db, cc, doc, at) => db.prepare("INSERT INTO live (cc, body, at) VALUES (?, ?, ?) ON CONFLICT(cc) DO UPDATE SET body = excluded.body, at = excluded.at")
  .bind(cc, JSON.stringify(doc), at);

// Lines of a text stream (CSV rows can't span lines in this file; a quoted newline is joined back below).
async function* lines(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const parts = (rest + value).split("\n");
    rest = parts.pop();
    for (const p of parts) yield p;
  }
  if (rest) yield rest;
}
// One CSV record → fields (RFC 4180 quotes). Fast path without quotes.
export function csvFields(line) {
  if (line.indexOf('"') < 0) return line.split(",");
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
const quotesOpen = (s) => { let n = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 34) n++; return n % 2 === 1; };

function frCode(etat, occ) {
  etat = String(etat || "").trim().toLowerCase(); occ = String(occ || "").trim().toLowerCase();
  if (etat === "hors_service") return "O";
  if (occ === "occupe" || occ === "reserve") return "U";
  if (occ === "libre" && etat === "en_service") return "F";
  return "?";
}

// The CSV stream → {rows, hits: {pdcId: [etat, occupation, horodatage]}} for the wanted ids (newest horodatage wins).
export async function frRead(stream, wanted) {
  const rows = new Map();
  let head = null, n = 0, pending = "";
  let ci = 0, ce = 1, co = 2, ch = 3;
  for await (let line of lines(stream)) {
    if (pending) { line = pending + "\n" + line; pending = ""; }
    if (quotesOpen(line)) { pending = line; continue; }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!head) {
      head = csvFields(line.replace(/^﻿/, "")).map((h) => h.trim().toLowerCase());
      const col = (name, d) => (head.includes(name) ? head.indexOf(name) : d);
      ci = col("id_pdc_itinerance", 0); ce = col("etat_pdc", 1); co = col("occupation_pdc", 2); ch = col("horodatage", 3);
      continue;
    }
    if (!line) continue;
    n++;
    // Cheap test before splitting: most rows aren't followed fast points.
    const r = csvFields(line);
    if (r.length <= Math.max(ci, ce, co, ch)) continue;
    const pid = r[ci].trim();
    if (!wanted.has(pid)) continue;
    const prev = rows.get(pid);
    if (!prev || r[ch] > prev[2]) rows.set(pid, [r[ce], r[co], r[ch]]);
  }
  return { rows, n };
}

// Same output as tools/build-fr-status.py: {at, index, url, bytes, secs, rows, codes, source, s: {"<site index>": [codes, ages]}}
export function frDoc(idx, rows, n, at, extra = {}) {
  const s = {};
  let hits = 0;
  idx.sites.forEach((site, i) => {
    const letters = [], ages = [];
    for (const pid of site[5]) {
      const row = rows.get(pid);
      if (!row) { letters.push("-"); ages.push(null); continue; }
      hits++;
      letters.push(frCode(row[0], row[1]));
      const t = parseT(row[2]);
      ages.push(t == null ? null : Math.max(0, Math.round((at - t) / 60000)));
    }
    if (letters.some((c) => c !== "-")) s[String(i)] = [letters.join(""), ages];
  });
  return { doc: { at: iso(at), index: idx.built, ...extra, rows: n,
    codes: "F free, U in use, O out of order, ? unknown, - not in the live file; ages: minutes before at",
    source: "transport.data.gouv.fr", runner: "cloudflare", s }, hits };
}

// ---------------------------------------------------------------- Portugal: DATEX II XML, tag by tag
const PT_CODE = {
  available: "F",
  charging: "U", occupied: "U", reserved: "U", blocked: "U", inuse: "U", busy: "U",
  outoforder: "O", faulted: "O", inoperative: "O", unavailable: "O", closed: "O", removed: "O", outofstock: "O", out_of_order: "O",
  unknown: "?", planned: "?",
};
const localName = (tag) => { const i = tag.indexOf(":"); return i < 0 ? tag : tag.slice(i + 1); };
const attrId = (s) => { const m = /\sid\s*=\s*("([^"]*)"|'([^']*)')/.exec(s); return m ? (m[2] ?? m[3]) : null; };

// The XML stream → calls onPoint(site, pointId, status, lastUpdated) per refillPointStatus, onPub(text) once.
// Mirrors tools/pt_datex.py read_status(): the site is the <reference id> right under
// energyInfrastructureSiteStatus; a point's id is its own <reference id> child (else its own id); its status is
// a direct <status> child (else any <status> inside); lastUpdated a direct child. Namespaces are ignored.
export async function ptRead(stream, onPoint, onPub) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  const stack = [];
  let buf = "", site = null, cur = null, text = null, pubSeen = false;
  const open = (name, raw, selfClose) => {
    const parent = stack[stack.length - 1];
    if (name === "energyInfrastructureSiteStatus") site = null;
    if (name === "reference") {
      if (parent === "energyInfrastructureSiteStatus") site = attrId(raw);
      else if (parent === "refillPointStatus" && cur) cur.ref = attrId(raw);
    }
    if (name === "refillPointStatus") cur = { own: attrId(raw), ref: null, status: null, deep: null, upd: null };
    if (!selfClose) {
      stack.push(name);
      if ((name === "status" && cur) || (name === "lastUpdated" && cur) || (name === "publicationTime" && !pubSeen)) text = "";
    } else if (name === "refillPointStatus") close(name);
  };
  const close = (name) => {
    if (stack[stack.length - 1] === name) stack.pop();
    const parent = stack[stack.length - 1];
    const t = text == null ? null : text.trim();
    if (name === "publicationTime" && !pubSeen && t != null) { pubSeen = true; onPub?.(t); }
    else if (name === "status" && cur && t != null) { if (parent === "refillPointStatus") cur.status = t; else cur.deep ??= t; }
    else if (name === "lastUpdated" && cur && parent === "refillPointStatus" && t != null) cur.upd = t;
    else if (name === "refillPointStatus" && cur) {
      const pid = cur.ref || cur.own;
      if (pid) onPoint(site, pid, cur.status ?? cur.deep ?? "", cur.upd);
      cur = null;
    }
    text = null;
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i = 0;
    for (;;) {
      const lt = buf.indexOf("<", i);
      if (lt < 0) { if (text != null) text += buf.slice(i); i = buf.length; break; }
      if (text != null && lt > i) text += buf.slice(i, lt);
      if (buf.startsWith("<!--", lt)) {
        const e = buf.indexOf("-->", lt + 4);
        if (e < 0) { i = lt; break; }
        i = e + 3; continue;
      }
      if (buf.startsWith("<![CDATA[", lt)) {
        const e = buf.indexOf("]]>", lt + 9);
        if (e < 0) { i = lt; break; }
        if (text != null) text += buf.slice(lt + 9, e);
        i = e + 3; continue;
      }
      const gt = buf.indexOf(">", lt + 1);
      if (gt < 0) { i = lt; break; }
      const raw = buf.slice(lt + 1, gt);
      i = gt + 1;
      const c0 = raw.charCodeAt(0);
      if (c0 === 63 || c0 === 33) continue; // <?xml …?>, <!DOCTYPE …>
      if (c0 === 47) { close(localName(raw.slice(1).trim())); continue; }
      const selfClose = raw.charCodeAt(raw.length - 1) === 47;
      const m = /^[^\s/>]+/.exec(raw);
      if (m) open(localName(m[0]), raw, selfClose);
    }
    buf = buf.slice(i);
  }
}

// Same output as tools/build-pt-status.py: {pub, at, etag, index, url, bytes, secs, codes, source, s: {siteId: [codes, ages]}}
export function ptIndexMaps(idx) {
  const bySite = new Map(), byPoint = new Map();
  for (const [siteId, , , , , , , pids] of idx.sites) {
    bySite.set(siteId, new Map(pids.map((p, i) => [p, i])));
    pids.forEach((p, i) => { if (!byPoint.has(p)) byPoint.set(p, []); byPoint.get(p).push([siteId, i]); });
  }
  return { bySite, byPoint };
}
export async function ptSnapshotFrom(stream, idx) {
  const { bySite, byPoint } = ptIndexMaps(idx);
  const letters = new Map(), times = new Map();
  for (const [sid, m] of bySite) { letters.set(sid, Array(m.size).fill("-")); times.set(sid, Array(m.size).fill(null)); }
  let pub = null, rows = 0, hits = 0;
  const raw = {};
  await ptRead(stream, (site, pid, status, updated) => {
    rows++;
    raw[status] = (raw[status] || 0) + 1;
    let where;
    if (site && bySite.has(site) && bySite.get(site).has(pid)) where = [site, bySite.get(site).get(pid)];
    else {
      const w = byPoint.get(pid) || [];
      if (w.length !== 1) return; // unknown, or a bare id used at several sites
      where = w[0];
    }
    hits++;
    letters.get(where[0])[where[1]] = PT_CODE[String(status).replace(/\s/g, "").toLowerCase()] || "?";
    times.get(where[0])[where[1]] = parseT(updated);
  }, (t) => { pub = t; });
  const pubMs = parseT(pub) ?? Date.now();
  const s = {};
  for (const [sid, l] of letters) {
    if (l.every((c) => c === "-")) continue;
    s[sid] = [l.join(""), times.get(sid).map((t) => (t == null ? null : Math.max(0, Math.round((pubMs - t) / 60000))))];
  }
  return { pubMs, s, rows, hits, raw };
}

// ---------------------------------------------------------------- the tick
// deadline (0.30.0): a moment (ms) after which no new try starts and a running one is cut off (body included).
const PT_BUDGET_MS = 150000;
async function fetchRetry(url, init, tries = 3, deadline = null) {
  let last;
  for (let a = 0; a < tries; a++) {
    if (a) await sleep(5 * a);
    const left = deadline ? deadline - Date.now() : 90000;
    if (left < 5000) { last ||= new Error("no time left for another try"); break; }
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(90000, left)) });
      if (res.status === 304 || res.ok) return res;
      res.body?.cancel();
      last = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) { last = e; }
  }
  throw last;
}

// opts: {fr: bool (setting frLive), frIndex: async () => raw index JSON, ptIndex: async () => raw index JSON, now?}
// → {FR: {...}, PT: {...}} one summary per country, for the run log.
export async function runLive(env, opts) {
  const db = env.DB;
  await d1Retry(() => db.batch(LIVE_SCHEMA.map((q) => db.prepare(q))), undefined, d1log);
  const out = {};
  const jobs = [];
  if (opts.fr) jobs.push((async () => {
    const t0 = Date.now();
    try {
      const idx = await opts.frIndex();
      const wanted = new Set(idx.sites.flatMap((s) => s[5]));
      const res = await fetchRetry(FR_URL, { headers: { "User-Agent": UA } });
      let bytes = 0;
      const counted = res.body.pipeThrough(new TransformStream({ transform(c, ctl) { bytes += c.length; ctl.enqueue(c); } }));
      const { rows, n } = await frRead(counted, wanted);
      const at = Date.now();
      const { doc, hits } = frDoc(idx, rows, n, at, { url: res.url || FR_URL, bytes, secs: Math.round((at - t0) / 100) / 10 });
      if (n < 1000 || !Object.keys(doc.s).length) { out.FR = { ok: 0, error: `only ${n} rows, ${Object.keys(doc.s).length} sites` }; return; }
      await d1Retry(() => livePut(db, "FR", doc, doc.at).run(), undefined, d1log);
      out.FR = { ok: 1, rows: n, hits, sites: Object.keys(doc.s).length, bytes, secs: doc.secs };
    } catch (e) { out.FR = { ok: 0, error: String(e.message || e).slice(0, 80) }; }
  })());
  if (opts.pt !== false) jobs.push((async () => {
    const t0 = Date.now();
    try {
      const prev = await liveGet(db, "PT");
      const idx = await opts.ptIndex();
      let res = null, url = null, lastErr = null;
      for (const u of PT_URLS) {
        // 0.30.0: one budget for the whole download (was up to 2 tries x 2 URLs x 90 s); no new try past it.
        if (Date.now() - t0 > PT_BUDGET_MS - 30000) { lastErr ||= new Error("no time left for another try"); break; }
        try {
          res = await fetchRetry(u, { headers: { "User-Agent": UA, ...(prev?.etag ? { "If-None-Match": prev.etag } : {}) } }, 2, t0 + PT_BUDGET_MS);
          url = u; break;
        } catch (e) { lastErr = e; }
      }
      if (!res) throw lastErr || new Error("not reachable");
      if (res.status === 304) { out.PT = { ok: 1, same: 1, why: "304 not modified" }; return; }
      let bytes = 0;
      const counted = res.body.pipeThrough(new TransformStream({ transform(c, ctl) { bytes += c.length; ctl.enqueue(c); } }));
      const { pubMs, s, rows, hits, raw } = await ptSnapshotFrom(counted, idx);
      const pub = iso(pubMs);
      if (prev?.pub === pub) { out.PT = { ok: 1, same: 1, why: "same publication" }; return; }
      if (!Object.keys(s).length) { out.PT = { ok: 0, error: `${rows} statuses, no indexed site matched` }; return; }
      const at = Date.now();
      const doc = { pub, at: iso(at), etag: res.headers.get("ETag"), index: idx.built, url, bytes, secs: Math.round((at - t0) / 100) / 10,
        codes: "F free, U in use, O out of order, ? unknown, - not in the live file; ages: minutes before pub",
        source: "MOBI.E / NAP Portugal", runner: "cloudflare", s };
      await d1Retry(() => livePut(db, "PT", doc, doc.at).run(), undefined, d1log);
      out.PT = { ok: 1, rows, hits, sites: Object.keys(s).length, bytes, secs: doc.secs, pub,
        unknown: Object.keys(raw).filter((k) => !PT_CODE[k.replace(/\s/g, "").toLowerCase()]).slice(0, 5) };
    } catch (e) { out.PT = { ok: 0, error: String(e.message || e).slice(0, 80) }; }
  })());
  await Promise.all(jobs);
  return out;
}
