// App 0.62.1: the debug line has no spaces and the route id always shows whole (Remco 6 Dec: "#pszat…").
// Usage: node tools/test-debug-line.mjs [screenshot.png]
import { createRequire } from "module";
const require = createRequire(import.meta.url);
let n = 0, fails = 0;
const check = (name, ok, detail) => { n++; if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errs = []; page.on("pageerror", (e) => errs.push(e.message));
await page.goto(new URL("../evailability.html", import.meta.url).href);
const r = await page.evaluate(() => {
  localStorage.setItem(DEBUG_KEY, "1"); localStorage.setItem(DEBUG_ALLOWED_KEY, "1");
  document.getElementById("drive").hidden = false;
  latestApp = APP_VERSION; state.paid = true;
  workerInfo = { version: "0.39.0", deployedAt: "2026-12-06T13:58:00Z", deployId: "c0840000" };
  state.route = { debugId: "pszat8", roads: [{ ref: "A27", toKm: 100 }, ...Array(11).fill({ ref: "E19", toKm: 2000 })], mapTries: 6, plannedAt: "2026-12-06T13:39:00Z" };
  state.user = { ...(state.user || {}), km: 0 };
  renderDebug();
  const el = document.getElementById("debugLine"), id = el.querySelector(".dl-id"), main = el.querySelector(".dl-main");
  const box = el.getBoundingClientRect(), ib = id.getBoundingClientRect();
  return { app: APP_VERSION, text: el.textContent, id: id.textContent, idW: ib.width, idScroll: id.scrollWidth, idRight: ib.right, lineRight: box.right, mainCut: main.scrollWidth > main.clientWidth };
});
check("no spaces in the line", !/\s/.test(r.text), r.text);
const av = r.app.replace(/^0\./, ""); // the app's own version without "0." (0.63: no longer fixed at 62.1)
check(`starts A${av}✓W39.0$@`, new RegExp(`^A${av.replace(/\./g, "\\.")}✓W39\\.0\\$@\\d{4}\\.c084Rx12:A27P\\d{4}V`).test(r.text), r.text);
check("route id whole and inside the line", r.id === "#pszat8" && r.idScroll <= Math.ceil(r.idW) && r.idRight <= r.lineRight + 0.5, JSON.stringify(r));
check("no page errors", !errs.length, errs.join("; "));
if (process.argv[2]) await page.locator("#debugLine").screenshot({ path: process.argv[2] });
await browser.close();
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
