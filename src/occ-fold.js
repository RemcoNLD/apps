// The nightly fold in the Worker (0.21.0, 28 Nov 2026): tools/occ-profile.py (option D, 28 Nov 14:20) in
// JavaScript, with D1 instead of the branch occ-archive. Read that file's docstring for Remco's rules; in short:
// every finished day goes into a running average per site, weekday and 5-minute slot (a new day weighs
// 1 / (n + 1), n at most 6), the share of days full the same way, and the day itself is kept whole ("gooi geen
// data weg"). Today's usual line goes into each tile ("u"), which /occupancy hands to the app.
//
// D1 (same layout for the Python fallback, tools/occ-fallback.py):
//   occ_prof (tile, wd, body)  one row per tile and weekday (0 = Monday): {siteKey: 288 x 4 characters}
//                              (was prof/p_<tile>.json with 7 rows per site; split per weekday so a row stays
//                              far under D1's 2 MB: the biggest tile, Paris, has 362 sites x 1,152 = 417 kB)
//   occ_days (day, sites, log, at)  the finished day, as read: base64 of gzip of {v, date, slotMin, sites} and of
//                              the run log's JSON lines (was days/<date>.json.gz and logs/log-<date>.jsonl)
//   occ_state "profile"        {v: 2, store: "d1", folded: [dates], last: {...}}: the archived dates the job may
//                              drop from its tiles once they're older than keepDays
// A profile without store "d1" (the one imported from the branch occ on 28 Nov, whose rows sit on GitHub) is
// rebuilt from the tiles: they still hold every day since 24 Nov, the only days that fold ever saw.

export const FOLD_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS occ_prof (tile TEXT NOT NULL, wd INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (tile, wd)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS occ_days (day TEXT PRIMARY KEY, sites TEXT NOT NULL, log TEXT, at TEXT) WITHOUT ROWID",
];
const SLOT_MIN = 5;
const SLOTS = 24 * 60 / SLOT_MIN;
const ALPHA = "0123456789abcdefghijklmnopqrstuvwxyz";
const N_MAX = 6;
const BRIDGE = 30 / SLOT_MIN;
const MIN_N = 2;
const GROUP = [0, 1, 2, 3];
const LAST_TZ = "Atlantic/Madeira";
const DONE_SLACK_MS = 10 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";

const FMT = {};
export function localDay(ms, tz) {
  const f = FMT[tz] ||= new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return f.format(new Date(ms));
}
export const weekdayOf = (day) => (new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7; // Monday 0, as Python

// Python's round(): halves go to the even neighbour (round(2.5) == 2), so the Worker and the Python fallback write
// exactly the same profiles.
const roundEven = (n) => (Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n));
const b36 = (n, width) => {
  n = Math.max(0, Math.min(36 ** width - 1, roundEven(n)));
  let s = "";
  for (let i = 0; i < width; i++) { s = ALPHA[n % 36] + s; n = Math.floor(n / 36); }
  return s;
};
const un36 = (s) => { let n = 0; for (const ch of s) n = n * 36 + ALPHA.indexOf(ch); return n; };

export function bridged(day) {
  const s = String(day || "").padEnd(SLOTS, ".").slice(0, SLOTS);
  const vals = new Array(SLOTS);
  for (let i = 0; i < SLOTS; i++) { const k = ALPHA.indexOf(s[i]); vals[i] = k < 0 ? null : k; }
  let last = -1;
  for (let i = 0; i < SLOTS; i++) {
    if (vals[i] == null) continue;
    if (last >= 0 && i - last > 1 && i - last <= BRIDGE) for (let j = last + 1; j < i; j++) vals[j] = vals[last];
    last = i;
  }
  return vals;
}
export function rowRead(row) {
  const out = new Array(SLOTS);
  for (let i = 0; i < SLOTS; i++) {
    const c = row ? row.slice(i * 4, i * 4 + 4) : "";
    out[i] = c.length < 4 || c[3] === "." || c[3] === "0" ? [0, 0, 0] : [un36(c.slice(0, 2)) / 10, un36(c[2]) / 35, Number(c[3])];
  }
  return out;
}
export const rowWrite = (cells) => cells.map(([a, f, n]) => (n === 0 ? "...." : b36(a * 10, 2) + b36(f * 35, 1) + String(n))).join("");
export function foldDay(cells, vals) {
  return cells.map(([a, f, n], i) => {
    const x = vals[i];
    if (x == null) return [a, f, n];
    const full = x === 0 ? 1 : 0;
    return [(a * n + x) / (n + 1), (f * n + full) / (n + 1), Math.min(N_MAX, n + 1)];
  });
}
// rowsOf(wd) → the site's stored row for that weekday ("" none).
export function usualRow(rowsOf, weekday) {
  const own = rowRead(rowsOf(weekday));
  const group = GROUP.includes(weekday) ? GROUP.map((w) => rowRead(rowsOf(w))) : null;
  const a = [], f = [];
  let have = 0;
  for (let i = 0; i < SLOTS; i++) {
    let [avg, full, n] = own[i];
    if (n < MIN_N && group) {
      const tn = group.reduce((s, g) => s + g[i][2], 0);
      if (tn >= MIN_N) {
        avg = group.reduce((s, g) => s + g[i][0] * g[i][2], 0) / tn;
        full = group.reduce((s, g) => s + g[i][1] * g[i][2], 0) / tn;
        n = tn;
      }
    }
    if (n >= MIN_N) { a.push(b36(avg * 10, 2)); f.push(b36(full * 35, 1)); have++; }
    else { a.push(".."); f.push("."); }
  }
  return have >= Math.floor(SLOTS / 3) ? [a.join(""), f.join("")] : null;
}

// ---------------------------------------------------------------- gzip + base64 (TEXT: the D1 API carries no BLOBs)
export async function gzB64(text) {
  const buf = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
export async function unGzB64(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

// The dates ready to fold: over everywhere (Madeira is the westernmost day the job keeps), not folded yet.
export function dueDates(tiles, now, folded) {
  const lastDone = localDay(now - DONE_SLACK_MS, LAST_TZ);
  const dates = new Set();
  for (const sites of Object.values(tiles)) for (const rec of Object.values(sites)) for (const d of Object.keys(rec.d || {})) dates.add(d);
  return [...dates].filter((d) => d < lastDone && !folded.has(d)).sort();
}

// tiles: {tileName: {siteKey: rec}} as the job holds them in memory (changed in place: "u" per site).
// Returns null when nothing was due, else the new profile state (already written) for prune().
export async function foldTiles(db, tiles, profile, now, log = () => {}) {
  const rebuild = profile?.store !== "d1";
  const folded = new Set(rebuild ? [] : profile.folded || []);
  const dates = dueDates(tiles, now, folded);
  if (!dates.length) return null;
  const t0 = Date.now();
  await db.batch(FOLD_SCHEMA.map((q) => db.prepare(q)));
  if (rebuild) { await db.prepare("DELETE FROM occ_prof").run(); log("Fold: profile rebuilt from the tiles (first fold in D1)"); }
  const prof = {}; // wd → tile → {key: row}
  const dirty = new Set();
  async function rowsFor(wd) {
    if (prof[wd]) return prof[wd];
    const { results } = await db.prepare("SELECT tile, body FROM occ_prof WHERE wd = ?").bind(wd).all();
    prof[wd] = {};
    for (const r of results || []) { try { prof[wd][r.tile] = JSON.parse(r.body); } catch (_) {} }
    return prof[wd];
  }
  const days = {};
  const writes = [];
  for (const date of dates) {
    const wd = weekdayOf(date);
    const rows = await rowsFor(wd);
    const daySites = {};
    let foldedSites = 0;
    for (const [tile, sites] of Object.entries(tiles)) {
      for (const [key, rec] of Object.entries(sites)) {
        const day = (rec.d || {})[date];
        if (!day) continue;
        daySites[key] = { b: rec.b, cc: rec.cc, tz: rec.tz, lat: rec.lat, lon: rec.lon, n: rec.n, t: rec.t, d: day };
        const vals = bridged(day);
        if (!vals.some((v) => v != null)) continue;
        const t = rows[tile] ||= {};
        t[key] = rowWrite(foldDay(rowRead(t[key] || ""), vals));
        dirty.add(`${wd}|${tile}`);
        foldedSites++;
      }
    }
    const { results: logRows } = await db.prepare("SELECT line FROM occ_log WHERE day = ? ORDER BY t").bind(date).all();
    const logText = (logRows || []).map((r) => r.line).join("\n");
    writes.push(db.prepare("INSERT INTO occ_days (day, sites, log, at) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET sites = excluded.sites, log = excluded.log, at = excluded.at")
      .bind(date, await gzB64(JSON.stringify({ v: 1, date, slotMin: SLOT_MIN, sites: daySites })), logText ? await gzB64(logText + "\n") : null, iso(now)));
    days[date] = { sites: Object.keys(daySites).length, folded: foldedSites };
    log(`Folded ${date} (weekday ${wd}): ${Object.keys(daySites).length} sites archived, ${foldedSites} with readings in the profile`);
  }
  for (const k of dirty) {
    const [wd, tile] = k.split("|");
    writes.push(db.prepare("INSERT INTO occ_prof (tile, wd, body) VALUES (?, ?, ?) ON CONFLICT(tile, wd) DO UPDATE SET body = excluded.body")
      .bind(tile, Number(wd), JSON.stringify(prof[wd][tile])));
  }
  // Today's usual line in every tile (each site's own local date).
  let usual = 0;
  for (const [tile, sites] of Object.entries(tiles)) {
    for (const [key, rec] of Object.entries(sites)) {
      const today = localDay(now, rec.tz || "Europe/Amsterdam");
      const wd = weekdayOf(today);
      const need = GROUP.includes(wd) ? [wd, ...GROUP] : [wd];
      for (const w of need) await rowsFor(w);
      const rowsOf = (w) => prof[w]?.[tile]?.[key] || "";
      const u = need.some((w) => rowsOf(w)) ? usualRow(rowsOf, wd) : null;
      if (u) { rec.u = { w: today, a: u[0], f: u[1] }; usual++; } else delete rec.u;
    }
  }
  const next = { v: 2, store: "d1", folded: [...new Set([...folded, ...dates])].sort(),
    last: { at: iso(now), dates, days, usual, profiles: new Set(Object.values(prof).flatMap((byTile) => Object.values(byTile).flatMap((t) => Object.keys(t)))).size,
      secs: Math.round((Date.now() - t0) / 100) / 10, runner: "cloudflare", rebuilt: rebuild || undefined } };
  writes.push(db.prepare("INSERT INTO occ_state (key, body) VALUES ('profile', ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body").bind(JSON.stringify(next)));
  for (let i = 0; i < writes.length; i += 25) await db.batch(writes.slice(i, i + 25));
  log("Profiles:", JSON.stringify(next.last));
  return next;
}
