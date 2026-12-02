// Road closures and the weekly country indexes, made by the Worker itself (Worker 0.23.0, 28 Nov 2026).
//
// Until 0.22 three GitHub jobs made these files and committed them to main: closures.yml (tools/build-closures.py,
// data/closures.json, every 6-48 h), de-index.yml (tools/build-de-index.py, data/de-fast-sites.json, weekly) and
// pt-index.yml (tools/build-pt-index.py, data/pt-fast-sites.json, weekly). GitHub flagged the account on 28 Nov 2026,
// so they stopped. Remco chose option C (28 Nov 23:26): the same work in the Worker on an hourly Cron Trigger (an
// hourly schedule may use 15 minutes of CPU, the 5-minute one 30 s), and the fallback runner
// (tools/occ-fallback.py, GitHub then the Synology) runs the Python builders when the Worker's file is late.
//
// Output goes into D1, table files: one row per file (name = the asset path, e.g. "data/closures.json"), body = the
// same JSON the Python builder writes. Readers take the D1 row first and the static asset (the repo's copy) when
// D1 has none, so nothing breaks before the first run. The state of the last attempt per job is occ_state
// "files:<job>", the lock "files:lock".
//
// Ports, rule for rule: closures from tools/build-closures.py (NDW DATEX II read tag by tag, 190 MB unzipped,
// never held whole; Autobahn GmbH one call per road), the DE index from tools/build-de-index.py (OCPDB, one call
// per brand), the PT index from tools/build-pt-index.py + tools/pt_datex.py read_sites() (MOBI.E static feed,
// ~180 MB). Numbers are rounded like Python's round() (half to even on the exact value) so both runners write the
// same files.

export const FILES_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT, runner TEXT, info TEXT) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS occ_state (key TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID",
];
const UA = "EVailability files (evailability.remco-dv.workers.dev)";
const HOUR = 3600 * 1000, DAY = 24 * HOUR;
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

// job → file, how often, when the fallback steps in, how long to wait after a failed attempt
export const FILE_JOBS = {
  closures: { name: "data/closures.json", title: "Road closures", retryH: 3 },
  deindex: { name: "data/de-fast-sites.json", title: "Germany index", everyH: 7 * 24, lateH: 8 * 24, retryH: 6 },
  ptindex: { name: "data/pt-fast-sites.json", title: "Portugal index", everyH: 7 * 24, lateH: 8 * 24, retryH: 6 },
};
export const FILES_LOCK_MIN = 20;
// closures: due after the interval set on the usage page (half an hour slack, like the Python job); the fallback
// steps in at twice the interval.
export const jobEveryH = (job, closuresHours) => (job === "closures" ? closuresHours : FILE_JOBS[job].everyH);
export const jobLateH = (job, closuresHours) => (job === "closures" ? 2 * closuresHours : FILE_JOBS[job].lateH);

// ---------------------------------------------------------------- Python-compatible numbers and text
// round(x, nd) as Python: the exact binary value, ties to even.
export function pyRound(x, nd = 0) {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0;
  const s = Math.abs(x).toFixed(Math.min(100, nd + 60)); // exact enough to see a true tie
  const dot = s.indexOf(".");
  const int = s.slice(0, dot), frac = s.slice(dot + 1);
  const keep = int + frac.slice(0, nd), rest = frac.slice(nd);
  let up;
  if (rest[0] > "5") up = true;
  else if (rest[0] < "5") up = false;
  else if (/[1-9]/.test(rest.slice(1))) up = true;
  else up = Number(keep[keep.length - 1]) % 2 === 1; // exact tie: to even
  let digits = keep.split("").map(Number);
  if (up) {
    let i = digits.length - 1;
    while (i >= 0) { if (digits[i] === 9) { digits[i] = 0; i--; } else { digits[i]++; break; } }
    if (i < 0) digits.unshift(1);
  }
  const all = digits.join("");
  const ip = all.slice(0, all.length - nd) || "0", fp = all.slice(all.length - nd);
  const v = Number(nd ? `${ip}.${fp}` : ip);
  return neg && v !== 0 ? -v : v;
}
const cut = (s, n) => { const a = Array.from(String(s ?? "")); return a.length > n ? a.slice(0, n).join("") : String(s ?? ""); };

// ---------------------------------------------------------------- streams
// A body that may be gzipped (by its first two bytes, like the Python job's get()): unzipped as a stream.
export async function maybeGunzip(stream) {
  const reader = stream.getReader();
  const first = await reader.read();
  const head = first.value || new Uint8Array(0);
  const rest = new ReadableStream({
    start(ctl) { if (head.length) ctl.enqueue(head); if (first.done) ctl.close(); },
    async pull(ctl) { const { value, done } = await reader.read(); if (done) ctl.close(); else ctl.enqueue(value); },
    cancel(r) { return reader.cancel(r); },
  });
  return head[0] === 0x1f && head[1] === 0x8b ? rest.pipeThrough(new DecompressionStream("gzip")) : rest;
}
const counter = (stats, key) => new TransformStream({ transform(c, ctl) { stats[key] = (stats[key] || 0) + c.length; ctl.enqueue(c); } });

// ---------------------------------------------------------------- XML, tag by tag
// Elements named in `want` (and everything inside them) are built as small trees {n, a, c, t} (local name,
// attributes by local name, children, the text before the first child: like ElementTree's .text) and handed to
// onElement(node, path) when they close; path = the open ancestors' names. onOpen(name, attrs) sees every other
// opening tag. Namespaces are dropped, entities decoded. Outside the wanted elements nothing is kept.
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const unent = (s) => (s.indexOf("&") < 0 ? s : s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e] ?? m));
const lname = (tag) => { const i = tag.indexOf(":"); return i < 0 ? tag : tag.slice(i + 1); };
function attrsOf(raw) {
  const a = {};
  const re = /([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(raw))) a[lname(m[1])] = unent(m[3] ?? m[4]);
  return a;
}
export async function xmlEach(stream, want, onElement, onOpen) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  const path = [];        // names of the open elements outside a wanted one
  let tree = null;        // stack of open nodes inside a wanted element
  let buf = "";
  const textTo = (s) => { const top = tree[tree.length - 1]; if (!top.c.length) top.t += s; };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i = 0;
    for (;;) {
      const lt = buf.indexOf("<", i);
      if (lt < 0) { if (tree && i < buf.length) textTo(unent(buf.slice(i))); i = buf.length; break; }
      if (tree && lt > i) textTo(unent(buf.slice(i, lt)));
      if (buf.startsWith("<!--", lt)) { const e = buf.indexOf("-->", lt + 4); if (e < 0) { i = lt; break; } i = e + 3; continue; }
      if (buf.startsWith("<![CDATA[", lt)) {
        const e = buf.indexOf("]]>", lt + 9); if (e < 0) { i = lt; break; }
        if (tree) textTo(buf.slice(lt + 9, e));
        i = e + 3; continue;
      }
      const gt = buf.indexOf(">", lt + 1);
      if (gt < 0) { i = lt; break; }
      const raw = buf.slice(lt + 1, gt);
      i = gt + 1;
      const c0 = raw.charCodeAt(0);
      if (c0 === 63 || c0 === 33) continue; // <?xml …?>, <!DOCTYPE …>
      if (c0 === 47) { // closing tag
        if (tree) {
          const node = tree.pop();
          if (!tree.length) { tree = null; onElement(node, path); }
        } else path.pop();
        continue;
      }
      const selfClose = raw.charCodeAt(raw.length - 1) === 47;
      const m = /^[^\s/>]+/.exec(raw);
      if (!m) continue;
      const name = lname(m[0]);
      if (tree || want.has(name)) {
        const node = { n: name, a: attrsOf(raw), c: [], t: "" };
        if (tree) { tree[tree.length - 1].c.push(node); if (!selfClose) tree.push(node); }
        else if (selfClose) onElement(node, path);
        else tree = [node];
      } else {
        onOpen?.(name, raw);
        if (!selfClose) path.push(name);
      }
    }
    buf = buf.slice(i);
  }
}
// ElementTree helpers on those trees
export function* iterTree(node) { // node and every descendant, document order (el.iter())
  const st = [node];
  while (st.length) { const x = st.pop(); yield x; for (let k = x.c.length - 1; k >= 0; k--) st.push(x.c[k]); }
}
const child = (el, name) => (el ? el.c.find((c) => c.n === name) || null : null);
function desc(el, name) { if (!el) return null; for (const d of iterTree(el)) if (d !== el && d.n === name) return d; return null; }
const textOf = (el) => { if (!el) return null; const t = el.t.trim(); return t || null; };
function firstText(el, name) { for (const x of iterTree(el)) if (x.n === name && x.t.trim()) return x.t.trim(); return null; }

// ---------------------------------------------------------------- road closures (tools/build-closures.py)
const NDW_INDEX = "https://opendata.ndw.nu/";
const AUTOBAHN = "https://verkehr.autobahn.de/o/autobahn";
const WINDOW_DAYS = 8;
const NDW_FILES = ["planningsfeed_wegwerkzaamheden_en_evenementen.xml.gz", "tijdelijke_verkeersmaatregelen_afsluitingen.xml.gz"];
const NDW_CLOSED = new Set(["roadClosed", "carriagewayClosures"]);
const NDW_CARRIAGEWAYS = new Set([null, "mainCarriageway", "connectingCarriageway"]);

const isoMin = (ms) => new Date(ms).toISOString().slice(0, 16) + "Z";
function parseIso(t) {
  if (!t) return null;
  let s = String(t).trim();
  if (/^\d{4}-\d\d-\d\d$/.test(s)) s += "T00:00:00Z"; // a bare date: Python reads it as midnight (UTC on the runner)
  else if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(s)) s += "Z"; // no zone: the runner's local time = UTC
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}
// Douglas-Peucker on [lon, lat] (tolerance ~20 m), rounded to 5 decimals.
export function simplify(line, tol = 0.00025) {
  const r5 = (p) => [pyRound(p[0], 5), pyRound(p[1], 5)];
  if (line.length < 3) return line.map(r5);
  const dist = ([x, y], [x1, y1], [x2, y2]) => {
    const dx = x2 - x1, dy = y2 - y1;
    if (dx === 0 && dy === 0) return Math.hypot(x - x1, y - y1);
    const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
    return ((x - x1 - t * dx) ** 2 + (y - y1 - t * dy) ** 2) ** 0.5;
  };
  const keep = new Array(line.length).fill(false);
  keep[0] = keep[line.length - 1] = true;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let best = 0, k = null;
    for (let m = i + 1; m < j; m++) { const d = dist(line[m], line[i], line[j]); if (d > best) { best = d; k = m; } }
    if (k !== null && best > tol) { keep[k] = true; stack.push([i, k], [k, j]); }
  }
  return line.filter((_, n) => keep[n]).map(r5);
}
const inWindow = (periods, now) => periods.filter(([a, b]) => b > now && a < now + WINDOW_DAYS * DAY);
const bump = (stats, k) => { stats[k] = (stats[k] || 0) + 1; };

export function ndwRecord(rec, situationId, stats, now) {
  const kind = rec.a.type || "";
  if (!kind.endsWith("RoadOrCarriagewayOrLaneManagement")) return null;
  const mtype = firstText(rec, "roadOrCarriagewayOrLaneManagementType");
  bump(stats, "type:" + (mtype ?? "None"));
  if (!NDW_CLOSED.has(mtype)) return null;
  const vtypes = new Set();
  let sized = false;
  for (const x of iterTree(rec)) {
    if (x.n === "vehicleType" && x.t) vtypes.add(x.t);
    if (x.n === "heightCharacteristic" || x.n === "weightCharacteristic" || x.n === "lengthCharacteristic") sized = true;
  }
  if ([...vtypes].some((v) => v !== "anyVehicle" && v !== "car") || sized) { bump(stats, "skip:vehicles"); return null; }
  const status = firstText(rec, "operatorActionStatus");
  if (status === "terminated" || status === "rejected") return null;
  const lines = [];
  for (const loc of iterTree(rec)) {
    if (loc.n !== "location") continue;
    const cw = firstText(loc, "carriageway");
    const pos = firstText(loc, "posList");
    if (!pos) continue;
    if (!NDW_CARRIAGEWAYS.has(cw)) continue;
    const v = pos.split(/\s+/).map(Number);
    const pts = [];
    for (let i = 0; i < v.length - 1; i += 2) pts.push([v[i + 1], v[i]]);
    lines.push(simplify(pts));
  }
  if (!lines.length) { bump(stats, "skip:no-main-line"); return null; }
  let periods = [];
  for (const vp of iterTree(rec)) {
    if (vp.n !== "validPeriod") continue;
    const a = parseIso(firstText(vp, "startOfPeriod") || ""), b = parseIso(firstText(vp, "endOfPeriod") || "");
    if (a != null && b != null) periods.push([a, b]);
  }
  if (!periods.length) {
    const a = parseIso(firstText(rec, "overallStartTime") || ""), b = parseIso(firstText(rec, "overallEndTime") || "2099-01-01T00:00:00Z");
    if (a != null && b != null) periods.push([a, b]);
  }
  periods = inWindow(periods, now);
  if (!periods.length) { bump(stats, "skip:time"); return null; }
  const src = firstText(rec, "value") || "";
  let comment = "";
  for (const c of iterTree(rec)) if (c.n === "generalPublicComment") { comment = firstText(c, "value") || ""; break; }
  return {
    id: rec.a.id || situationId, full: mtype === "roadClosed",
    road: firstText(rec, "roadOrJunctionNumber"), src: cut(src, 60), text: cut(comment, 300),
    periods: periods.slice(0, 20).map(([a, b]) => [isoMin(a), isoMin(b)]), lines,
  };
}

// The NDW files, opened one after the other (open(name) → a stream; each read as it arrives, the big one is ~190 MB
// unzipped) → [closures, stats, municipal]. The same closure can come in both files: one per identical line + times
// (over both files, in file order, as the Python job). Municipal streets (src "Gemeente …", ~5,800 of ~6,300 on
// 28 Nov) aren't loaded by the app: only counted here (keepMunicipal: also returned, for tests), so the Worker's
// memory (128 MB) holds only the ~450 the app shows.
const municipal = (r) => String(r.src || "").startsWith("Gemeente");
export async function ndwFrom(open, now, keepMunicipal = false) {
  const keep = [], local = [], stats = {}, seen = new Set();
  let total = 0, dup = 0, nLocal = 0;
  for (const name of NDW_FILES) {
    let sid = "";
    const counted = (await maybeGunzip(await open(name))).pipeThrough(counter(stats, name + ":bytes"));
    await xmlEach(counted, new Set(["situationRecord"]), (node) => {
      const r = ndwRecord(node, sid, stats, now);
      if (!r) return;
      r.file = name.startsWith("planning") ? "planning" : "measures";
      total++;
      const key = JSON.stringify(r.lines) + "|" + JSON.stringify(r.periods);
      if (seen.has(key)) { dup++; return; }
      seen.add(key); // the key alone stays (a few hundred bytes), not the record
      if (municipal(r)) { nLocal++; if (keepMunicipal) local.push(r); } else keep.push(r);
    }, (tag, raw) => { if (tag === "situation") sid = attrsOf(raw).id || ""; });
  }
  stats.kept = total - dup; stats.duplicates = dup;
  return [keep, stats, nLocal, local];
}

// DE: Autobahn GmbH. Times come from the German description text, in local time (Europe/Berlin).
const D = String.raw`(\d\d)\.(\d\d)\.(\d\d)`, T = String.raw`(\d\d):(\d\d)`;
const tzOff = {};
function berlinOffsetMs(ms) {
  const f = (tzOff.f ||= new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Berlin", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
// datetime(2000+y, m, d, tzinfo=Europe/Berlin) + timedelta(hours, minutes), in UTC ms
export function deDt(d, m, y, hh, mm) {
  const day = Date.UTC(2000 + Number(y), Number(m) - 1, Number(d));
  const wall = day + (Number(hh) * 60 + Number(mm)) * 60000; // wall-clock arithmetic, as Python does
  // zoneinfo with fold=0: a doubled hour (end of summer time) is read as the first one, a skipped hour (start of
  // summer time) with the offset from before the change.
  const before = berlinOffsetMs(wall - 3 * HOUR), after = berlinOffsetMs(wall + 3 * HOUR);
  const fits = [before, after].map((o) => wall - o).filter((t) => wall - berlinOffsetMs(t) === t);
  return fits.length ? Math.min(...fits) : wall - before;
}
export function dePeriods(text) {
  const out = [];
  for (const g of text.matchAll(new RegExp(`${D} von ${T} bis ${T}`, "g"))) {
    const a = deDt(g[1], g[2], g[3], g[4], g[5]); const b = deDt(g[1], g[2], g[3], g[6], g[7]);
    out.push([a, b > a ? b : b + DAY]);
  }
  for (const g of text.matchAll(new RegExp(`${D},? ${T} (?:Uhr )?bis zum ${D},? ${T}`, "g"))) out.push([deDt(g[1], g[2], g[3], g[4], g[5]), deDt(g[6], g[7], g[8], g[9], g[10])]);
  for (const g of text.matchAll(new RegExp(String.raw`Beginn: ${D} um ${T} Uhr\s*Ende: ${D} um ${T}`, "g"))) out.push([deDt(g[1], g[2], g[3], g[4], g[5]), deDt(g[6], g[7], g[8], g[9], g[10])]);
  return out;
}
async function getJsonPlain(url, timeoutS) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(timeoutS * 1000) });
  if (!res.ok) { res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
  return res.json();
}
// get: async (url) → JSON (tests pass a mock). gapS: the pause between roads (0.2 s, as the Python job).
export async function autobahn(get, now, gapS = 0.2) {
  const roads = (await get(`${AUTOBAHN}/`)).roads || [];
  const out = [], stats = { roads: roads.length }, unparsed = [];
  for (const road of roads) {
    let data;
    try { data = await get(`${AUTOBAHN}/${encodeURIComponent(road.trim())}/services/closure`); }
    catch (_) { stats.errors = (stats.errors || 0) + 1; continue; }
    for (const c of data.closure || []) {
      const t = c.display_type;
      bump(stats, "type:" + (t ?? "None"));
      if (t !== "CLOSURE") continue;
      const text = (c.description || []).join(" ");
      let periods = dePeriods(text);
      if (!periods.length) {
        const st = parseIso(c.startTimestamp || "");
        const end = new RegExp(`Ende der Gesamtmaßnahme: ${D}`).exec(text);
        if (st != null && end) periods = [[st, deDt(end[1], end[2], end[3], 23, 59)]];
        else if (unparsed.length < 10) unparsed.push(cut(text, 400));
      }
      periods = inWindow(periods, now);
      if (!periods.length) { bump(stats, "skip:time"); continue; }
      const geo = (c.geometry || {}).coordinates || [];
      if (geo.length < 2) continue;
      out.push({
        id: c.identifier ?? null, full: false, road: road.trim(),
        between: (() => { const t = String(c.title || ""), i = t.indexOf("|"); return (i < 0 ? t : t.slice(i + 1)).trim(); })(),
        dir: String(c.subtitle || "").trim(),
        text: cut(text, 300), periods: periods.slice(0, 20).map(([a, b]) => [isoMin(a), isoMin(b)]), lines: [simplify(geo)],
      });
    }
    if (gapS) await sleep(gapS);
  }
  stats.kept = out.length;
  stats.unparsedTimes = unparsed;
  return [out, stats];
}

// Both countries → the closures.json document. parts.nl.items are without municipal streets (parts.nl.municipal
// counts them). prev: the last file, so a country whose source fails keeps its closures from it.
export function closuresDoc(parts, hours, now, prev) {
  const out = { generatedAt: new Date(now).toISOString().slice(0, 19) + "+00:00", hours, sources: {}, closures: [] };
  const stats = {};
  for (const key of ["nl", "de"]) {
    const p = parts[key];
    if (p?.ok) {
      for (const i of p.items) i.country = key.toUpperCase();
      out.closures.push(...p.items);
      out.sources[key] = key === "nl" ? { ok: true, count: p.items.length, municipal: p.municipal || 0 } : { ok: true, count: p.items.length };
      stats[key] = p.stats;
    } else {
      out.sources[key] = { ok: false, count: 0, error: cut(p?.error || "not run", 200) };
      // only those still in force or ahead (their own periods; nothing new is learnt about them meanwhile)
      const kept = (prev?.closures || []).filter((c) => c.country === key.toUpperCase() && (c.periods || []).some(([, b]) => Date.parse(b) > now));
      if (kept.length) { out.closures.push(...kept); out.sources[key].kept = kept.length; out.sources[key].keptFrom = prev.generatedAt; }
    }
  }
  return { doc: out, municipal: parts.nl?.municipal || 0, local: parts.nl?.local || [], stats };
}

async function fetchStream(url, timeoutS, tries = 3) {
  let last;
  for (let a = 0; a < tries; a++) {
    if (a) await sleep(10 * a);
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeoutS * 1000) });
      if (res.ok) return res;
      res.body?.cancel();
      last = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) { last = e; }
  }
  throw last;
}
export async function buildClosures({ hours, now = Date.now(), prev = null, fetchNdw, get, keepMunicipal = false }) {
  // The hourly Cron Trigger has 15 minutes of wall time: 2 tries of at most 4 minutes for the big file.
  fetchNdw ||= async (name) => (await fetchStream(NDW_INDEX + name, 240, 2)).body;
  get ||= (url) => getJsonPlain(url, 30);
  const parts = {};
  try { const [items, stats, n, local] = await ndwFrom(fetchNdw, now, keepMunicipal); parts.nl = { ok: true, items, stats, municipal: n, local }; }
  catch (e) { parts.nl = { ok: false, error: String(e.message || e) }; }
  try { const [items, stats] = await autobahn(get, now); parts.de = { ok: true, items, stats }; }
  catch (e) { parts.de = { ok: false, error: String(e.message || e) }; }
  return closuresDoc(parts, hours, now, prev);
}

// ---------------------------------------------------------------- Germany index (tools/build-de-index.py)
const OCPDB = "https://api.mobidata-bw.de/ocpdb/api/public/v1/locations";
const OCPDB_MAX = 1000;
const DE_OPERATOR = { ionity: "IONITY", fastned: "Fastned", enbw: "EnBW", aral: "Aral", tesla: "Tesla",
  shell: "Shell", total: "Total", allego: "Allego", electra: "Electra", essent: "E.ON", vattenfall: "Vattenfall", eneco: "Eneco" };
const DE_SKIP = new Set(["essent"]);
const FAST_KW = 50;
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
const deCountry = (loc) => { const c = String(loc.country || loc.country_code || "").toUpperCase(); return ISO3[c] || c; };
function deCoords(loc) {
  const c = loc.coordinates || {};
  const lat = parseFloat(c.latitude ?? c.lat), lon = parseFloat(c.longitude ?? c.lon);
  return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null;
}
// brands: [{key, live: RegExp, evse: RegExp}] (every brand of the Worker); get: async (url) → JSON
export async function buildDeIndex({ brands, get, now = Date.now(), gapS = 2, log = () => {} }) {
  get ||= (url) => getJsonPlain(url, 120);
  brands = brands.filter((b) => !DE_SKIP.has(b.key));
  if (brands.length < 5) throw new Error(`only ${brands.length} brands`);
  const locs = new Map();
  let failed = 0;
  const per = {}, notes = [];
  for (let n = 0; n < brands.length; n++) {
    const b = brands[n];
    const term = DE_OPERATOR[b.key] || b.key;
    if (n && gapS) await sleep(gapS);
    let data = null;
    for (let a = 0; a < 3 && data == null; a++) {
      try { data = await get(`${OCPDB}?operator_name=${encodeURIComponent(term)}&limit=${OCPDB_MAX}`); }
      catch (e) { if (a === 2) { log(`${b.key}: OCPDB failed: ${e.message}`); notes.push(`${b.key}: ${e.message}`); } else await sleep(gapS ? 5 * (a + 1) : 0); }
    }
    if (data == null) { failed++; continue; }
    const items = Array.isArray(data) ? data : (data.items || []);
    let mine = 0;
    for (const loc of items) {
      const cc = deCountry(loc);
      if ((cc === "DE" || cc === "AT") && deCoords(loc) && deBrandOf(loc, [b])) {
        if (!locs.has(String(loc.id))) locs.set(String(loc.id), [b.key, loc]);
        mine++;
      }
    }
    log(`${b.key} (operator_name=${term}): ${items.length} locations, ${mine} of the brand${items.length >= OCPDB_MAX ? " (at the page limit)" : ""}`);
  }
  if (failed > Math.floor(brands.length / 2)) throw new Error(`${failed} of ${brands.length} brands failed`);
  const order = [...locs.entries()].sort((x, y) => (/^\d+$/.test(x[0]) ? +x[0] : 0) - (/^\d+$/.test(y[0]) ? +y[0] : 0));
  const sites = [];
  for (const [, [b, loc]] of order) {
    const [lat, lon] = deCoords(loc);
    const s = sites.find((s) => s[0] === b && km(lat, lon, s[1], s[2]) <= 0.08 && !oppositeSides(s[3], loc.name));
    if (s) s[4].push(loc);
    else sites.push([b, lat, lon, loc.name || "", [loc]]);
  }
  const rows = [];
  for (const [b, lat, lon, name, members] of sites) {
    const pts = new Map();
    for (const loc of members) {
      (loc.evses || []).forEach((e, i) => {
        const st = e.status;
        if (st === "REMOVED" || st === "PLANNED") return;
        const kw = Math.max(0, ...(e.connectors || []).map((c) => (c.max_electric_power || 0) / 1000));
        const eid = String(e.evse_id || e.uid || `${loc.id}-${i}`).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        const live = !!st && st !== "STATIC" && st !== "UNKNOWN";
        if (kw >= FAST_KW && (live || !pts.has(eid))) pts.set(eid, [kw, live]);
      });
    }
    const fast = [...pts.values()].filter(([, live]) => live).map(([kw]) => kw);
    if (!fast.length) continue;
    const cc = deCountry(members[0]);
    const label = name || [members[0].address || "", members[0].city || ""].filter(Boolean).join(", ");
    rows.push([b, cc, pyRound(lat, 5), pyRound(lon, 5), pyRound(Math.max(...fast)), cut(label, 80), fast.length]);
    per[`${b} ${cc}`] = (per[`${b} ${cc}`] || 0) + 1;
  }
  rows.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[2] - y[2] || x[3] - y[3]));
  const doc = { built: isoMin(now), source: "MobiData BW OCPDB (api.mobidata-bw.de/ocpdb), AFIR data",
    licence: "see mobidata-bw.de (open data)", fields: ["brand", "cc", "lat", "lon", "maxKw", "name", "n"], sites: rows };
  return { doc, info: { sites: rows.length, failed, per, notes } };
}

// ---------------------------------------------------------------- Portugal index (tools/build-pt-index.py)
const PT_STATIC_URLS = ["https://ev-nap.mobie.pt/integration/nap/evChargingInfra", "https://pgm.mobie.pt/integration/nap/evChargingInfra"];
const PT_BRANDS = [
  ["ionity", /^PT\*?IO[NY]/i, /ionity/i], ["fastned", /^PT\*?FLA/i, /fastned/i], ["tesla", /^PT\*?(TSL|TES)/i, /tesla/i],
  ["enbw", /^PT\*?EBW/i, /\benbw\b/i], ["aral", /^PT\*?(ARL|ARP)/i, /\baral\b/i], ["shell", /^PT\*?(TNM|SHL|SRS)/i, /shell|newmotion/i],
  ["total", /^PT\*?(TCB|TOT)/i, /\btotal\s*(energies|ev\s*charge)?\b/i], ["electra", /^PT\*?ELC/i, /\belectra\b/i],
  ["izivia", /^PT\*?(IZI|CDO)/i, /izivia|corri.?door/i], ["powerdot", /^PT\*?(PWD|PD1)/i, /power ?dot/i], ["allego", /^PT\*?ALL/i, /allego/i],
];
const num = (s) => { if (s == null) return null; const t = String(s).trim(); if (!t) return null; const x = Number(t); return Number.isFinite(x) ? x : null; };
const kwOf = (v) => { const x = num(v); return x == null ? null : x > 1000 ? x / 1000 : x; };
const valueOf = (el) => { if (!el) return null; const v = desc(el, "value"); return v ? textOf(v) : textOf(el); };
export function ptSite(el) {
  const op = child(el, "operator");
  const points = [];
  for (const rp of iterTree(el)) {
    if (rp.n !== "refillPoint") continue;
    const conns = rp.c.filter((c) => c.n === "connector");
    const powers = conns.map((c) => kwOf(textOf(child(c, "maxPowerAtSocket")))).filter((p) => p != null);
    const avail = kwOf(textOf(child(rp, "availableChargingPower")));
    const best = powers.length ? Math.max(...powers) : avail;
    points.push({ id: rp.a.id ?? null, ext: textOf(child(rp, "externalIdentifier")), kw: best != null ? pyRound(best, 1) : null });
  }
  return { id: el.a.id ?? null, name: valueOf(child(el, "name")), operator: op ? valueOf(child(op, "name")) : null,
    operator_id: op ? op.a.id ?? null : null, lat: num(textOf(desc(el, "latitude"))), lon: num(textOf(desc(el, "longitude"))), points };
}
function ptBrandOf(site) {
  const ids = site.points.map((p) => p.ext || p.id || "");
  for (const [k, p] of PT_BRANDS) if (ids.some((i) => p.test(i))) return k;
  const words = [site.operator, site.operator_id, site.name].filter(Boolean).join(" ");
  for (const [k, , n] of PT_BRANDS) if (n.test(words)) return k;
  return null;
}
export async function ptIndexFrom(stream, now = Date.now()) {
  let nSites = 0, nPoints = 0;
  const out = [], perBrand = {};
  await xmlEach(stream, new Set(["energyInfrastructureSite"]), (el) => {
    const s = ptSite(el);
    nSites++; nPoints += s.points.length;
    if (s.lat == null || s.lon == null || !s.points.length) return;
    const fast = s.points.filter((p) => (p.kw || 0) >= FAST_KW);
    if (!fast.length) return;
    const b = ptBrandOf(s);
    perBrand[b || "-"] = (perBrand[b || "-"] || 0) + 1;
    const pts = s.points.filter((p) => p.id);
    out.push([s.id, b, cut(s.operator || "", 40), pyRound(s.lat, 5), pyRound(s.lon, 5), Math.max(...fast.map((p) => p.kw || 0)),
      cut(s.name || "", 60), pts.map((p) => p.id), pts.map((p) => p.kw)]);
  });
  const k = (r) => [r[1] == null ? 1 : 0, r[1] || "", String(r[0])];
  out.sort((x, y) => { const a = k(x), b = k(y); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; });
  const doc = { built: isoMin(now), source: "MOBI.E / NAP Portugal (evChargingInfra, DATEX II)",
    licence: "Open access (Livre acesso); credit MOBI.E / NAP Portugal",
    fields: ["siteId", "brand", "operator", "lat", "lon", "maxKw", "name", "pointIds", "pointKw"], sites: out };
  return { doc, info: { sites: out.length, read: nSites, points: nPoints, perBrand } };
}
export async function buildPtIndex({ now = Date.now(), fetchPt, stats = {} } = {}) {
  fetchPt ||= async () => {
    let last;
    for (const u of PT_STATIC_URLS) { try { return (await fetchStream(u, 360, 1)).body; } catch (e) { last = e; } } // 2 × 6 min at most
    throw last || new Error("not reachable");
  };
  const body = (await maybeGunzip(await fetchPt())).pipeThrough(counter(stats, "bytes"));
  const r = await ptIndexFrom(body, now);
  if (r.doc.sites.length < 1000) throw new Error(`only ${r.doc.sites.length} fast sites (of ${r.info.read} read)`);
  r.info.bytes = stats.bytes;
  return r;
}

// ---------------------------------------------------------------- D1 and the hourly tick
export async function filesSchema(db) { await db.batch(FILES_SCHEMA.map((q) => db.prepare(q))); }
export async function fileGet(db, name) {
  return db.prepare("SELECT body, at, runner, info FROM files WHERE name = ?").bind(name).first();
}
export async function fileHeads(db) { // without the bodies
  const r = await db.prepare("SELECT name, at, runner, info FROM files").all();
  return Object.fromEntries((r.results || []).map((x) => [x.name, x]));
}
const filePut = (db, name, body, at, runner, info) => db.prepare("INSERT INTO files (name, body, at, runner, info) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET body = excluded.body, at = excluded.at, runner = excluded.runner, info = excluded.info")
  .bind(name, body, at, runner, JSON.stringify(info || {}));
async function stateGet(db, key) {
  const r = await db.prepare("SELECT body FROM occ_state WHERE key = ?").bind(key).first();
  try { return r ? JSON.parse(r.body) : null; } catch (_) { return null; }
}
const statePut = (db, key, v) => db.prepare("INSERT INTO occ_state (key, body) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body").bind(key, JSON.stringify(v));
const isoS = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z";
// When a file was made: its D1 row, else the static asset's built / generatedAt (assetAt(name) → ms or null).
export async function filesStatus(db, assetAt, now = Date.now()) {
  let heads = {}, runs = {}, lock = null;
  try {
    heads = await fileHeads(db);
    const r = await db.prepare("SELECT key, body FROM occ_state WHERE key LIKE 'files:%'").all();
    for (const x of r.results || []) {
      let v = null; try { v = JSON.parse(x.body); } catch (_) {}
      if (x.key === "files:lock") lock = v; else runs[x.key.slice(6)] = v;
    }
  } catch (e) { if (!/no such table/.test(e.message)) throw e; }
  const out = {};
  for (const [job, j] of Object.entries(FILE_JOBS)) {
    const h = heads[j.name];
    let at = h ? Date.parse(h.at) : null, from = h ? "d1" : null, info = null;
    if (h) { try { info = JSON.parse(h.info || "{}"); } catch (_) {} }
    if (!Number.isFinite(at)) { at = await assetAt(j.name).catch(() => null); from = at ? "asset" : null; }
    out[job] = { name: j.name, title: j.title, at: at ? isoS(at) : null, ageH: at ? (now - at) / HOUR : null, from, runner: h?.runner || null, info, run: runs[job] || null };
  }
  const busy = lock && now - Date.parse(lock.at) < FILES_LOCK_MIN * 60000 ? lock : null;
  return { jobs: out, busy };
}
// Which job is due now (at most one per tick: each reads a big file). force: a job name to run whatever its age.
export function dueJob(st, closuresHours, now = Date.now(), force = null) {
  if (force) return FILE_JOBS[force] ? force : null;
  for (const job of Object.keys(FILE_JOBS)) {
    const j = st.jobs[job];
    const every = jobEveryH(job, closuresHours);
    if (j.ageH != null && j.ageH < every - 0.5) continue;
    const r = j.run;
    if (r && !r.ok && now - Date.parse(r.at) < FILE_JOBS[job].retryH * HOUR) continue; // failed lately: wait
    return job;
  }
  return null;
}
// One hourly tick. opts: {closuresHours, brands (for the DE index), assetAt, assetJson(name), runner, force, now,
//   build: {closures, deindex, ptindex} (tests)} → {job, ok, msg} or {skipped}
export async function runFiles(env, opts) {
  const db = env.DB, now = opts.now ?? Date.now(), runner = opts.runner || "cloudflare";
  await filesSchema(db);
  const st = await filesStatus(db, opts.assetAt, now);
  if (st.busy && !opts.force) return { skipped: `busy (${st.busy.runner}, ${st.busy.job}, started ${st.busy.at})` };
  const job = dueJob(st, opts.closuresHours, now, opts.force);
  if (!job) return { skipped: "nothing due" };
  await statePut(db, "files:lock", { at: isoS(now), runner, job }).run();
  const t0 = Date.now();
  const name = FILE_JOBS[job].name;
  let result;
  try {
    let doc, info;
    if (job === "closures") {
      const prevRow = await fileGet(db, name);
      const prev = prevRow ? JSON.parse(prevRow.body) : await opts.assetJson(name).catch(() => null);
      const r = await (opts.build?.closures || buildClosures)({ hours: opts.closuresHours, now, prev });
      if (!r.doc.sources.nl.ok && !r.doc.sources.de.ok) throw new Error(`NL: ${r.doc.sources.nl.error}; DE: ${r.doc.sources.de.error}`);
      doc = r.doc;
      info = { sources: doc.sources, closures: doc.closures.length, municipal: r.municipal, stats: r.stats };
    } else if (job === "deindex") {
      const r = await (opts.build?.deindex || buildDeIndex)({ brands: opts.brands, now });
      doc = r.doc; info = r.info;
    } else {
      const r = await (opts.build?.ptindex || buildPtIndex)({ now });
      doc = r.doc; info = r.info;
    }
    const body = JSON.stringify(doc);
    if (body.length > 1900000) throw new Error(`${name} is ${Math.round(body.length / 1000)} kB, more than a D1 row holds`);
    const secs = Math.round((Date.now() - t0) / 100) / 10;
    info = { ...info, secs, kB: Math.round(body.length / 1000) };
    await filePut(db, name, body, isoS(Date.now()), runner, info).run();
    result = { job, ok: true, msg: summary(job, doc, info), secs };
  } catch (e) {
    result = { job, ok: false, msg: String(e.message || e).slice(0, 200), secs: Math.round((Date.now() - t0) / 100) / 10 };
  }
  // 0.29.0: the last failure stays in the record after later successes (the usage page's Timer card).
  const prevRun = st.jobs[job]?.run;
  const lastFail = result.ok ? (prevRun && !prevRun.ok ? { at: prevRun.at, msg: prevRun.msg } : prevRun?.lastFail || null) : { at: isoS(now), msg: result.msg };
  await db.batch([statePut(db, `files:${job}`, { at: isoS(now), runner, ok: result.ok, msg: result.msg, secs: result.secs, ...(lastFail ? { lastFail } : {}) }),
    statePut(db, "files:lock", { at: "1970-01-01T00:00:00Z", runner, job })]);
  return result;
}
export function summary(job, doc, info) {
  if (job === "closures") {
    const s = doc.sources || {};
    const part = (k) => (s[k]?.ok ? `${k.toUpperCase()} ${s[k].count}` : `${k.toUpperCase()} failed${s[k]?.kept ? ` (kept ${s[k].kept})` : ""}`);
    return `${part("nl")}, ${part("de")}`;
  }
  return `${(doc.sites || []).length} sites`;
}
