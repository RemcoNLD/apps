// Worker 0.32.0 (3 Dec 2026): OCPDB after a stop. The brands a stopped run didn't read go first in the next run,
// the answers are merged in the brands' own order, the run line carries how many brands answered, and 30 calm
// minutes after a pause bring the source straight back to every 5 min (was 30 min × stops in 6 h per level).
// Plus the usage page's run line: "1,729 sites · 5/6 brands" instead of "1,729/6".
// Worker 0.33.0 (3 Dec evening): at most 3 brands per run, read longest ago first (section 7).
// Run: node tools/test-ocpdb.mjs  (no network; timers are instant; the page part needs Playwright + Chromium)
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
let fails = 0;
const check = (name, ok, info = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${info})`}`); if (!ok) fails++; };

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
globalThis.setTimeout = (f) => realSetTimeout(f, 0); // the job's waits (10 s gaps, retry back-off) take no time here
const { runOccupancy } = await import("../src/occ-job.js");
console.log = ((orig) => (...a) => { if (!String(a[0]).startsWith("Occ")) orig(...a); })(console.log);

const KEYS = ["ionity", "fastned", "enbw", "aral", "tesla"];
const NAME = { ionity: "IONITY", fastned: "Fastned", enbw: "EnBW", aral: "Aral", tesla: "Tesla" };
const brands = KEYS.map((key) => ({ key, live: new RegExp(NAME[key], "i"), evse: /^$/ }));
let refuse = new Set(), order = [];
const fetch0 = globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname.includes("ndw")) return new Response("", { status: 404 });
  const term = u.searchParams.get("operator_name");
  const key = KEYS.find((k) => NAME[k] === term);
  order.push(key);
  if (refuse.has(key)) return new Response("", { status: 429, headers: { "Retry-After": "90" } }); // > 60 s: stops the run
  // One location per brand, plus one shared location (id 99) that both IONITY and Aral list.
  const loc = (id, op, lat) => ({ id, name: `${op} ${id}`, country: "DEU", operator: { name: op }, coordinates: { latitude: String(lat), longitude: "9.0" },
    evses: [{ uid: `E${id}`, status: "AVAILABLE", connectors: [{ max_electric_power: 150000 }] }] });
  const items = [loc(KEYS.indexOf(key) + 1, term, 50 + KEYS.indexOf(key))];
  if (key === "ionity" || key === "aral") items.push(loc(99, "IONITY Aral", 49));
  return new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } });
};

let env = { DB: fakeD1() };
const T = Date.parse("2026-12-03T16:35:00Z");
async function run(min, per = 99) { // 99: every brand each run (the 0.32.0 checks); 0.33.0 default is 3
  order = [];
  const now = T + min * 60000;
  const r = await runOccupancy(env, { brands, now, tick: now, fold: false, ocpdbPerRun: per });
  const pace = JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key = 'pace'").get().body).OCPDB;
  return { line: r.line?.OCPDB, pace, order: [...order] };
}

// 1. EnBW keeps refusing: a stop after IONITY and Fastned answered; Aral and Tesla not tried.
refuse = new Set(["enbw"]);
let r = await run(0);
check("stop: IONITY, Fastned read, EnBW refused (Retry-After 90 s), Aral/Tesla wait", JSON.stringify(r.order) === '["ionity","fastned","enbw"]', r.order.join(","));
check("stop: the line says 2 of 5 brands answered", r.line.brands === 2 && r.line.of === 5 && !!r.line.stop, JSON.stringify(r.line));
check("stop: the brands not read are kept for the next run", JSON.stringify(r.pace.missed) === '["enbw","aral","tesla"]', JSON.stringify(r.pace.missed));
check("stop: paused 10 min, then every 10", r.pace.every === 10 && r.pace.until === "2026-12-03T16:45:00Z", JSON.stringify(r.pace));

// 2. 15 min later EnBW still refuses: the missed brands go first, so EnBW is first and Aral/Tesla wait again.
r = await run(15);
check("next run starts with the brands the stop left (EnBW first)", r.order[0] === "enbw", r.order.join(","));
check("second stop: every 15, nothing else read", r.pace.every === 15 && r.line.brands === 0, JSON.stringify(r.line));
check("second stop: EnBW, Aral, Tesla stay first next time, then IONITY, Fastned", JSON.stringify(r.pace.missed) === '["enbw","aral","tesla","ionity","fastned"]', JSON.stringify(r.pace.missed));

// 3. OCPDB answers again. Pause until 16:35+15+10 = 17:00; a run at 17:05 reads everything, missed first.
refuse = new Set();
r = await run(30);
check("calm run: every brand read, the line says 5/5", r.line.brands === 5 && !r.line.stop, JSON.stringify(r.line));
check("calm run: the missed list is cleared", r.pace.missed === undefined, JSON.stringify(r.pace));
check("calm run: the shared location goes to the same brand as before 0.32.0, whatever the call order", (() => {
  const t = env.DB.db.prepare("SELECT body FROM occ_tiles").all().map((x) => JSON.parse(x.body).sites);
  const s = Object.assign({}, ...t)["de:99"];
  return s && s.b === "aral"; // merged in the brands' own order: Aral (after IONITY) wins, as before 0.32.0
})(), "");
check("calm run 5 min after the pause: still every 15 (30 calm minutes needed)", r.pace.every === 15, JSON.stringify(r.pace));
// 4. 17:30, 30 min after the pause ended: straight back to every 5 (the old rule: 60 min per level with 2 stops).
r = await run(55);
check("30 calm minutes after the pause: back to every 5 at once", r.pace.every === 5, JSON.stringify(r.pace));

// 4b. At every 30: a run 30 calm minutes after the pause is read even though its 30 minutes aren't over.
let p0 = JSON.parse(env.DB.db.prepare("SELECT body FROM occ_state WHERE key = 'pace'").get().body);
p0.OCPDB = { ...p0.OCPDB, every: 30, until: "2026-12-03T17:41:00Z", calmSince: "2026-12-03T17:41:00Z", last: "2026-12-03T17:31:00Z", tick: "2026-12-03T17:31:00Z" };
env.DB.db.prepare("UPDATE occ_state SET body = ? WHERE key = 'pace'").run(JSON.stringify(p0));
refuse = new Set();
r = await run(71); // 17:46: 5 min calm, every 30 → skipped
check("every 30, 5 calm minutes: not due yet", r.line.due === 0, JSON.stringify(r.line));
r = await run(86); // 18:01: 30 min since the last read, only 20 calm: read, still every 30
check("every 30, 20 calm minutes: read by its interval, still every 30", r.line.due === 1 && r.pace.every === 30, JSON.stringify(r.pace));
r = await run(96); // 18:11: 30 calm minutes, 10 min since the last read: due anyway (was: wait until 18:31)
check("every 30, 30 calm minutes: due 10 min after the last read and back to every 5", r.line.due === 1 && r.pace.every === 5, JSON.stringify(r.line));

// 5. A brand that fails 4 times without stopping the run (no Retry-After): the others are read, it goes first next.
refuse = new Set(["tesla"]);
globalThis.fetch = ((f) => async (url) => { const r = await f(url); return r.status === 429 ? new Response("", { status: 429 }) : r; })(globalThis.fetch);
r = await run(101);
check("a brand failing its 4 tries (no stop): 4/5 brands, it goes first next run", r.line.brands === 4 && !r.line.stop && JSON.stringify(r.pace.missed) === '["tesla"]', JSON.stringify([r.line, r.pace.missed]));
refuse = new Set();
r = await run(106);
check("…and is asked first in that next run", r.order[0] === "tesla" && r.line.brands === 5 && r.pace.missed === undefined, r.order.join(","));

// 7. Worker 0.33.0: 3 brands per run, read longest ago first; a refused brand goes first next run.
globalThis.fetch = fetch0;
env = { DB: fakeD1() };
refuse = new Set();
const rot = [];
for (const m of [0, 10, 20]) rot.push(await run(m, null));
check("turns: 3 brands per run, oldest read first (ionity,fastned,enbw | aral,tesla,ionity | fastned,enbw,ionity)",
  rot.map((x) => x.order.join(",")).join(" | ") === "ionity,fastned,enbw | aral,tesla,ionity | fastned,enbw,ionity", rot.map((x) => x.order.join(",")).join(" | "));
check("turns: the line says 3/3 brands of 5 followed", rot[0].line.of === 3 && rot[0].line.brands === 3 && rot[0].line.followed === 5, JSON.stringify(rot[0].line));
check("turns: every brand has a last read time", KEYS.every((k) => rot[2].pace.readAt?.[k]), JSON.stringify(rot[2].pace.readAt));
refuse = new Set(["tesla"]);
r = await run(30, null); // asks aral, tesla (read at 10), ionity (20, first in order); tesla refused with RA 90 → stop
check("turns: a stop leaves the refused brand first for next time", r.order.join(",") === "aral,tesla" && JSON.stringify(r.pace.missed) === '["tesla","ionity"]', JSON.stringify([r.order, r.pace.missed]));
refuse = new Set();
r = await run(60, null);
check("turns: after the pause the missed brands are asked, 3 of them", r.order.join(",") === "tesla,ionity,fastned" && r.line.brands === 3 && r.pace.missed === undefined, r.order.join(","));

// 8. Worker 0.37.0: a followed brand without German sites (config de: false, Powerdot) gets no OCPDB turn.
{
  env = { DB: fakeD1() };
  const withPd = [...brands, { key: "powerdot", live: /power ?dot/i, evse: /^$/, de: false }];
  const asked = [];
  for (const m of [0, 10, 20]) {
    order = [];
    const now = T + m * 60000;
    const r8 = await runOccupancy(env, { brands: withPd, now, tick: now, fold: false });
    asked.push([...order]);
    if (m === 0) check("de: false: the line counts 5 German brands, not 6", r8.line?.OCPDB?.followed === 5 && r8.line?.OCPDB?.of === 3, JSON.stringify(r8.line?.OCPDB));
  }
  check("de: false: Powerdot is never asked in Germany, the 5 others still in turns", asked.every((o) => o.length === 3 && !o.includes(undefined)) &&
    asked.flat().length === 9, JSON.stringify(asked));
  env = { DB: fakeD1() };
  order = [];
  const r9 = await runOccupancy(env, { brands: [{ key: "powerdot", live: /power ?dot/i, evse: /^$/, de: false }], now: T, tick: T, fold: false });
  check("only brands without German sites: no OCPDB call, the line says why", order.length === 0 && r9.line?.OCPDB?.due === 0 &&
    /no followed brand has German sites/.test(r9.line?.OCPDB?.why || ""), JSON.stringify(r9.line?.OCPDB));
}

// 6. The usage page's run line (Playwright), when available.
globalThis.setTimeout = realSetTimeout;
let chromium = null;
try { ({ chromium } = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright")); } catch (_) {}
if (!chromium) console.log("skip: page check (no Playwright)");
else {
  const html = readFileSync(new URL("../admin.html", import.meta.url), "utf8");
  const browser = await chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
  const page = await browser.newPage();
  await page.route("**/*", (rt) => rt.fulfill({ status: 404, body: "" })); // no Worker here
  await page.setContent(html);
  const res = await page.evaluate(() => {
    const t = "2026-12-03T16:35:32Z";
    const nu = { t, OCPDB: { due: 1, calls: 12, ok: { 1: 2, 2: 2, 4: 1 }, refused: 7, stop: "OCPDB: HTTP 429", read: 1402, of: 6, brands: 4 } };
    const old = { t, OCPDB: { due: 1, calls: 6, ok: { 1: 6 }, read: 1729, of: 6 } };
    const turn = { t, OCPDB: { due: 1, calls: 3, ok: { 1: 3 }, read: 820, of: 3, brands: 3, followed: 6 } };
    return { turn: olRunLine(turn, "OCPDB"), resTurn: olRes(turn.OCPDB), nu: olRunLine(nu, "OCPDB"), old: olRunLine(old, "OCPDB"), resNu: olRes(nu.OCPDB), resOk: olRes({ ...nu.OCPDB, stop: undefined, brands: 6, fail: 0 }) };
  });
  check("page: a stopped run reads \"1,402 sites · 4/6 brands\"", /1,402 sites · 4\/6 brands/.test(res.nu), res.nu);
  check("page: an older line reads \"1,729 sites · 6 brands\" (not 1,729/6)", /1,729 sites · 6 brands/.test(res.old) && !/1,729\/6/.test(res.old), res.old);
  check("page: 4 of 6 brands is orange at 67%", res.resNu.c === "o" && Math.abs(res.resNu.f - 4 / 6) < 1e-9, JSON.stringify(res.resNu));
  check("page: a turn reads \"820 sites · 3/3 brands (of 6, in turns)\", green", /820 sites · 3\/3 brands \(of 6, in turns\)/.test(res.turn) && res.resTurn.c === "g", res.turn);
  check("page: 6 of 6 without a stop is green", res.resOk.c === "g" && res.resOk.f === 1, JSON.stringify(res.resOk));
  await browser.close();
}
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
