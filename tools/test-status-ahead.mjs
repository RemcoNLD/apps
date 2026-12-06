// App 0.60.0: with Workers Paid each status round also asks the next 15 chargers ahead (PAID_AHEAD).
// Those now follow "Easy to reach": a charger the list hides is not asked; with the filter off they are.
// Usage: node tools/test-status-ahead.mjs
import { createRequire } from "module";
const require = createRequire(import.meta.url);
let n = 0, fails = 0;
const check = (name, ok, detail) => { n++; if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(e.message));
await page.goto(new URL("../evailability.html", import.meta.url).href);
const run = (mySideOnly) => page.evaluate(async (mySideOnly) => {
  // 30 Dutch chargers ahead; every third is off your side (Easy to reach hides it), all detours known.
  const list = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, country: "NL", lat: 52, lon: 5, alongKm: i, detourMin: i % 3 === 2 ? 12 : 2, hiddenSide: i % 3 === 2 }));
  state.route = { coords: [] }; state.paid = true; state.mySideOnly = mySideOnly; state.stations = list;
  document.getElementById("drive").hidden = false;
  upcomingShown = () => list; stationsInView = () => [];
  onMySide = (s) => !s.hiddenSide;
  fetchDetours = fetchPlaces = matchBelgium = beAuto = render = save = () => {};
  let asked = [];
  fetchStatus = async (st) => { asked = st.map((s) => s.id); };
  await refreshStatus(true);
  return asked;
}, mySideOnly);
const on = await run(true);
check("Easy to reach on: 15 asked, none of the hidden ones", on.length === 15 && on.every((id) => +id.slice(1) % 3 !== 2), on.join(","));
check("Easy to reach on: the first 15 shown ones (up to km 21)", on[14] === "s21", on.join(","));
const off = await run(false);
check("Easy to reach off: the next 15, hidden ones included", off.length === 15 && off.includes("s2") && off[14] === "s14", off.join(","));
check("no page errors", !errs.length, errs.join("; "));
await browser.close();
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
