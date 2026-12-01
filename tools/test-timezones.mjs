// Build 11 (app 0.57.0, Worker 0.27.0, usage page 0.15.0, 30 Nov 2026): times in the right zone.
//   - the occupancy job writes full UTC times in its log texts (why, until, bad), never bare "HH:MM" in UTC;
//   - the usage page shows them, and older lines with bare UTC times, in Dutch time, whatever the device's zone;
//   - the app's day chart shows hours, "full since", "usually free again around" and the arrival on the phone's clock,
//     also for a site in another zone (Portugal) and across the end of daylight saving.
// Run: node tools/test-timezones.mjs  (Playwright + Chromium as in test-admin-routes.mjs)
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const root = new URL("../", import.meta.url);
let fails = 0;
const check = (name, ok, info = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${info})`}`); if (!ok) fails++; };

// ---------------------------------------------------------------- 1. the job's texts (src/occ-job.js, Pacer)
{
  const dir = mkdtempSync(join(tmpdir(), "occtz-"));
  copyFileSync(new URL("src/occ-fold.js", root), join(dir, "occ-fold.js"));
  writeFileSync(join(dir, "occ-job.mjs"), readFileSync(new URL("src/occ-job.js", root), "utf8").replace("./occ-fold.js", "./occ-fold.mjs") + "\nexport { Pacer, Source };\n");
  copyFileSync(join(dir, "occ-fold.js"), join(dir, "occ-fold.mjs"));
  const job = await import(pathToFileURL(join(dir, "occ-job.mjs")).href);
  const now = Date.parse("2026-11-30T15:05:32Z");
  const p = new job.Pacer({ OCPDB: { every: 10, until: "2026-11-30T15:11:50Z", last: "2026-11-30T15:01:50Z", tick: "2026-11-30T15:00:00Z" } }, now, 5, () => {}, Date.parse("2026-11-30T15:05:00Z"));
  check("Pacer: paused text carries the full UTC time", !p.due("OCPDB") && p.why.OCPDB === "paused until 2026-11-30T15:11:50Z", p.why.OCPDB);
  const q = new job.Pacer({ OCPDB: { every: 10, last: "2026-11-30T15:11:50Z", tick: "2026-11-30T15:10:00Z" } }, Date.parse("2026-11-30T15:15:40Z"), 5, () => {}, Date.parse("2026-11-30T15:15:00Z"));
  check("Pacer: next text carries the full UTC time", !q.due("OCPDB") && q.why.OCPDB === "every 10 min, next 2026-11-30T15:20:00Z", q.why.OCPDB);
  const src = new job.Source("OCPDB", 0, 60, 2);
  let n = 0;
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0); // no real waiting for the retry
  await src.call(async () => { if (n++ === 0) throw new job.RateLimited("OCPDB", 429); return 1; });
  globalThis.setTimeout = realTimeout;
  check("Source: bad stamp is a full UTC time", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 429$/.test(src.summary().bad || ""), src.summary().bad);
  const gap = /const OCPDB_GAP_S = (\d+);/.exec(readFileSync(new URL("src/occ-job.js", root), "utf8"))?.[1];
  check("OCPDB calls 10 s apart (JS)", gap === "10", gap);
  const py = /^OCPDB_GAP_S = (\d+)/m.exec(readFileSync(new URL("tools/build-occupancy.py", root), "utf8"))?.[1];
  check("OCPDB calls 10 s apart (Python fallback)", py === "10", py);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });

// ---------------------------------------------------------------- 2. usage page: Dutch time whatever the device
const admin = readFileSync(new URL("admin.html", root), "utf8");
for (const tz of ["Europe/Amsterdam", "UTC", "America/New_York"]) {
  const ctx = await browser.newContext({ timezoneId: tz, locale: "en-GB" });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (r) => r.fulfill(new URL(r.request().url()).hostname === "admin.test" ? { contentType: "text/html", body: admin } : { status: 404, body: "" }));
  await page.goto("https://admin.test/admin.html");
  const out = await page.evaluate(() => ({
    newPaused: olTimes("paused until 2026-11-30T15:11:50Z", "2026-11-30T15:05:40Z"),
    newNext: olTimes("every 10 min, next 2026-11-30T15:20:00Z", "2026-11-30T15:15:40Z"),
    newBad: olTimes("2026-11-30T15:02:02Z 429 … 2026-11-30T15:02:52Z 429", "2026-11-30T15:01:50Z", true),
    oldPaused: olTimes("paused until 15:11", "2026-11-30T15:05:40Z"),
    oldUntil: olTimes("15:11", "2026-11-30T15:01:50Z"),
    oldBad: olTimes("15:02:02 429 … 15:02:52 429", "2026-11-30T15:01:50Z"),
    oldMidnight: olTimes("every 10 min, next 00:05", "2026-11-30T23:58:10Z"),
    dst: olTimes("paused until 2026-10-25T00:50:00Z", "2026-10-25T00:40:00Z"),
    dstAfter: olTimes("paused until 2026-10-25T01:10:00Z", "2026-10-25T01:00:00Z"),
    plain: olTimes("not needed: the file had everything", "2026-11-30T15:01:50Z"),
    line: olRunLine({ t: "2026-11-30T15:01:50Z", OCPDB: { due: 1, calls: 8, ok: { 1: 2, 3: 1 }, fail: 1, refused: 5, errs: { 429: 5 }, stop: "OCPDB: HTTP 429", read: 609, of: 6, every: 10, until: "2026-11-30T15:11:50Z" } }, "OCPDB"),
    skipped: olRunLine({ t: "2026-11-30T15:05:40Z", OCPDB: { due: 0, why: "paused until 2026-11-30T15:11:50Z", every: 10, until: "2026-11-30T15:11:50Z" } }, "OCPDB"),
    tOnly: tOnly(Date.parse("2026-11-30T15:11:50Z")),
  }));
  check(`usage page (${tz}): new paused text in Dutch time`, out.newPaused === "paused until 16:11", out.newPaused);
  check(`usage page (${tz}): new next text`, out.newNext === "every 10 min, next 16:20", out.newNext);
  check(`usage page (${tz}): bad stamps with seconds`, out.newBad === "16:02:02 429 … 16:02:52 429", out.newBad);
  check(`usage page (${tz}): old line with a bare UTC time shifted`, out.oldPaused === "paused until 16:11" && out.oldUntil === "16:11" && out.oldBad === "16:02:02 429 … 16:02:52 429", JSON.stringify([out.oldPaused, out.oldUntil, out.oldBad]));
  check(`usage page (${tz}): old line across midnight`, out.oldMidnight === "every 10 min, next 01:05", out.oldMidnight);
  check(`usage page (${tz}): end of daylight saving (CEST 02:50, then CET 02:10)`, out.dst === "paused until 02:50" && out.dstAfter === "paused until 02:10", `${out.dst} / ${out.dstAfter}`);
  check(`usage page (${tz}): text without times unchanged`, out.plain === "not needed: the file had everything", out.plain);
  check(`usage page (${tz}): run line 16:01 … paused until 16:11`, out.line.includes(">16:01<") && out.line.includes("paused until 16:11"), out.line);
  check(`usage page (${tz}): skipped line 16:05 paused until 16:11`, out.skipped.includes(">16:05<") && out.skipped.includes("skipped: paused until 16:11"), out.skipped);
  check(`usage page (${tz}): incident times in Dutch time`, out.tOnly === "16:11", out.tOnly);
  check(`usage page (${tz}): no page errors`, !errors.length, errors.join("; "));
  await ctx.close();
}

// ---------------------------------------------------------------- 3. app: the day chart on the phone's clock
const app = readFileSync(new URL("evailability.html", root), "utf8");
const ALPHA = "0123456789abcdefghijklmnopqrstuvwxyz";
// A day string of 288 slots: free 3 everywhere, full (0) from slot `from` up to `to` (exclusive), unread after `upto`.
const dayStr = (from, to, upto = 288) => Array.from({ length: 288 }, (_, i) => (i >= upto ? "." : i >= from && i < to ? "0" : ALPHA[3])).join("");
async function chart(phoneTz, nowIso, data, etaMin) {
  const ctx = await browser.newContext({ timezoneId: phoneTz, locale: "en-GB" });
  const page = await ctx.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => { try { localStorage.setItem("evailability-intro-seen", "1"); localStorage.setItem("evailability-splash-off", "1"); } catch (_) {} });
  await page.clock.setFixedTime(new Date(nowIso));
  await page.route("**/*", (r) => {
    const u = new URL(r.request().url());
    if (u.hostname === "app.test") return r.fulfill({ contentType: "text/html", body: app });
    return r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: "{}" });
  });
  await page.goto("https://app.test/evailability.html");
  const html = await page.evaluate(([data, etaMin]) => occHtml({ status: { available: 0, total: 4 }, statusAt: 0 }, { ok: true, data }, etaMin), [data, etaMin]);
  await ctx.close();
  const ticks = [...html.matchAll(/class="occ-lbl"[^>]*text-anchor="(?:start|middle|end)">(\d\d)</g)].map((m) => m[1]);
  return { html, ticks, errors };
}
const base = { ok: true, slotMin: 5, total: 4, at: "2026-11-30T15:00:00Z" };
{
  // Portugal site (Lisbon = UTC in winter), full since 14:00 Lisbon (slot 168), now 15:02 UTC; phone in the Netherlands.
  const data = { ...base, tz: "Europe/Lisbon", days: { "2026-11-30": dayStr(168, 288, 181) } };
  const nl = await chart("Europe/Amsterdam", "2026-11-30T15:02:00Z", data, 30);
  check("app: PT site, Dutch phone: full since 15:00 (phone clock)", nl.html.includes("All in use since 15:00"), nl.html.match(/All in use[^<]*/)?.[0]);
  check("app: PT site, Dutch phone: hour labels shifted (01 07 13 19 01→24)", nl.ticks.join(" ") === "01 07 13 19 01", nl.ticks.join(" "));
  check("app: PT site, Dutch phone: arrival on the phone's clock (16:32)", nl.html.includes("@16:32"), nl.html.match(/@\d\d:\d\d/)?.[0]);
  check("app: no 'local time at the site' note any more", !nl.html.includes("local time at the site"));
  const pt = await chart("Europe/Lisbon", "2026-11-30T15:02:00Z", data, 30);
  check("app: PT site, Portuguese phone: 14:00, labels 00 … 24", pt.html.includes("All in use since 14:00") && pt.ticks.join(" ") === "00 06 12 18 24", `${pt.html.match(/All in use[^<]*/)?.[0]} / ${pt.ticks.join(" ")}`);
  check("app: no page errors", !nl.errors.length && !pt.errors.length, [...nl.errors, ...pt.errors].join("; "));
}
{
  // Dutch site, phone set to UTC: everything an hour earlier than on the site's clock.
  const data = { ...base, tz: "Europe/Amsterdam", days: { "2026-11-30": dayStr(180, 288, 193) } }; // full since 15:00 NL
  const u = await chart("UTC", "2026-11-30T15:02:00Z", data, null);
  check("app: NL site, phone in UTC: full since 14:00", u.html.includes("All in use since 14:00"), u.html.match(/All in use[^<]*/)?.[0]);
  const a = await chart("Europe/Amsterdam", "2026-11-30T15:02:00Z", data, null);
  check("app: NL site, Dutch phone: unchanged (15:00, 00 … 24)", a.html.includes("All in use since 15:00") && a.ticks.join(" ") === "00 06 12 18 24", `${a.html.match(/All in use[^<]*/)?.[0]} / ${a.ticks.join(" ")}`);
}
{
  // End of daylight saving, Sun 25 Oct 2026, Dutch site and phone. Slot 48 = 04:00 on the site's day count from
  // midnight (wall clock 03:00 CET, because 02:00–03:00 happened twice). occEpoch reads the offset at that moment.
  const data = { ...base, tz: "Europe/Amsterdam", at: "2026-10-25T09:00:00Z", days: { "2026-10-25": dayStr(120, 288, 125) } }; // slot 120 = 10:00 by minutes
  const r = await chart("Europe/Amsterdam", "2026-10-25T09:22:00Z", data, null);
  check("app: end of DST: full since 10:00, the same as the site's own clock", r.html.includes("All in use since 10:00"), r.html.match(/All in use[^<]*/)?.[0]);
}
await browser.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
