// Usage page 0.14.1: Jobs → "Occupancy job", the hour in progress. A slot counts once it is 7 min old
// (OL_GRACE_MIN) or has a run, so a healthy source isn't orange while its next run is on its way.
// Run: node tools/test-admin-occlog.mjs  (Playwright + Chromium as in test-admin-routes.mjs)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const html = readFileSync(new URL("../admin.html", import.meta.url), "utf8");
let fails = 0;
const check = (name, ok, info = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (${info})`}`); if (!ok) fails++; };

// Sun 29 Nov 2026 as it happened: a run every 5 min from 00:00 Dutch time (23:00 UTC), some a few minutes late;
// at 05:20 and 05:30 Dutch time NDW/OCPDB/E-Control were skipped (the job's old due rule), FR/PT read.
const read = { "NDW file": { due: 1, calls: 1, ok: { 1: 1 }, read: 660, of: 660, bytes: 4.5e6, ageMin: 2 }, NDW: { due: 0, why: "not needed: the file had everything", mode: "file" },
  OCPDB: { due: 1, calls: 6, ok: { 1: 6 }, read: 1722, of: 6 }, "E-Control": { due: 1, calls: 19, ok: { 1: 19 }, read: 68 }, FR: { due: 1, read: 867 }, PT: { due: 1, read: 38 } };
const skip = (why) => ({ "NDW file": { due: 0, why }, NDW: { due: 0, why: "boxes: only in the GitHub job" }, OCPDB: { due: 0, why }, "E-Control": { due: 0, why }, FR: { due: 1, read: 867 }, PT: { due: 1, read: 38 } });
function day(untilUtc) {
  const lines = [];
  for (let t = Date.parse("2026-11-28T23:00:00Z"); t <= Date.parse(untilUtc); t += 300000) {
    const d = new Date(t), hm = d.toISOString().slice(11, 16);
    const late = { "04:15": 173, "04:25": 200, "12:05": 120, "12:15": 68 }[hm] || 45; // seconds after the tick
    const iso = new Date(t + late * 1000).toISOString().replace(/\.\d+Z$/, "Z");
    lines.push({ t: iso, secs: 50, runner: "cloudflare", ...(hm === "04:20" || hm === "04:30" ? skip(`every 5 min, next ${hm}`) : read) });
  }
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
async function cells(nowUtc, lastRunUtc) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.setFixedTime(new Date(nowUtc));
  const body = day(lastRunUtc);
  await page.route("**/*", (r) => {
    const u = new URL(r.request().url());
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (u.hostname === "admin.test") return r.fulfill({ contentType: "text/html", body: html });
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
    if (u.pathname === "/occupancy/log") return r.fulfill({ headers: cors, contentType: "application/x-ndjson", body: u.searchParams.get("date") === "2026-11-29" ? body : "" });
    if (u.pathname === "/admin/usage") return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ days: [], today: { calls: {}, ors: {}, qos: {} }, unsaved: { calls: {}, ors: {}, qos: {} }, stored: true, limits: {}, plan: { paid: true } }) });
    if (u.pathname === "/admin/settings") return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ settings: [], values: {} }) });
    return r.fulfill({ headers: cors, contentType: "application/json", body: "{}" });
  });
  await page.addInitScript(() => { localStorage.setItem("evailability-admin-tab", "jobs"); localStorage.setItem("evailability-admin-token", "pw"); });
  await page.goto("https://admin.test/admin.html");
  if (await page.locator("#pw").isVisible()) { await page.fill("#pw", "pw"); await page.press("#pw", "Enter"); }
  await page.click('#tabs [data-tab="jobs"]').catch(() => {});
  await page.waitForSelector("#occlog .ol-hours b", { timeout: 5000 }).catch(() => {});
  const out = await page.$$eval("#occlog .ol", (els) => els.map((e) => ({ name: e.querySelector(".name").textContent.trim(), pct: e.querySelector(".qos-ok .p").textContent, c: [...e.querySelectorAll(".ol-hours b")].map((b) => b.className.split(" ")[0]) })));
  await page.close();
  return { out, errors };
}

// 13:24 Dutch time, last run 13:16 (the screenshot): the 13:20 slot is 4 min old and has no run yet.
let { out, errors } = await cells("2026-11-29T12:24:00Z", "2026-11-29T12:15:00Z");
const nl = out.find((r) => /NDW/.test(r.name)), fr = out.find((r) => /France/.test(r.name));
check("13:24, last run 13:16: the 13 hour is green for every source (was orange, 4 of 5)", out.length === 5 && out.every((r) => r.c[13] === "g"), out.map((r) => r.c[13]).join(","));
check("13:24: the 05 hour stays orange for NDW (two runs really skipped it), green for France", nl.c[5] === "o" && fr.c[5] === "g", `${nl.c[5]} ${fr.c[5]}`);
check("13:24: day share counts 13:20 not yet (France 100%)", fr.pct === "100%", fr.pct);
check("13:24: no page errors", !errors.length, errors.join("; "));
// 13:28, still no 13:20 run: that slot is now 8 min old, so it counts and the hour turns orange (a real gap).
({ out } = await cells("2026-11-29T12:28:00Z", "2026-11-29T12:15:00Z"));
check("13:28 without the 13:20 run: the 13 hour turns orange (4 of 5)", out.every((r) => r.c[13] === "o"), out.map((r) => r.c[13]).join(","));
// 13:22 with the 13:20 run already in (it came at 13:20:45): it counts at once, green.
({ out } = await cells("2026-11-29T12:22:00Z", "2026-11-29T12:20:00Z"));
check("13:22 with the 13:20 run in: green, 5 of 5", out.every((r) => r.c[13] === "g"), out.map((r) => r.c[13]).join(","));
// 14:03, no run yet this hour: the new hour stays empty (not red), as before.
({ out } = await cells("2026-11-29T13:03:00Z", "2026-11-29T12:55:00Z"));
check("14:03 before the first run of the hour: the 14 cell is empty, 13 green", out.every((r) => r.c[14] === "n" && r.c[13] === "g"), out.map((r) => r.c[14] + r.c[13]).join(","));
await browser.close();
console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
