// App 0.61.0: on a row with several brands, the open day chart says which brand it shows:
// the brand's chip is filled (aria-pressed), its logo sits in the chart head, its ring gets a bar.
// Usage: node tools/test-occ-brand.mjs [screenshot.png]
import { createRequire } from "module";
const require = createRequire(import.meta.url);
let n = 0, fails = 0;
const check = (name, ok, detail) => { n++; if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const errs = []; page.on("pageerror", (e) => errs.push(e.message));
await page.goto(new URL("../evailability.html", import.meta.url).href);
// Route geometry is not what this tests: reach, side and the way there are stubbed.
await page.evaluate(() => { reachOf = () => "route"; sideOf = () => null; wayTo = () => ({ km: 56, min: 45 }); });
const run = (brand) => page.evaluate((brand) => {
  const mk = (id, b, free) => ({ id, brand: b, name: "Oosterhout", country: "NL", lat: 51.64, lon: 4.86, alongKm: 5, kw: 350,
    status: { available: free, total: 6, state: free ? "free" : "full" }, statusAt: Date.now() });
  const members = [mk("a", "ionity", 1), mk("b", "tesla", 6), mk("c", "allego", 4)];
  occMembers = (ms) => ms;
  ensureOcc = () => ({ at: Date.now(), data: { ok: true, slotMin: 5, total: 6, tz: "Europe/Amsterdam", at: new Date().toISOString(), days: {} } });
  const site = { members, primary: members[0], quick: members[0], alongKm: 5 };
  const key = members.map((m) => m.id).join(" ");
  occOpen = { k: key, brand };
  const row = stationRow(site, null, null), panel = occPanelRow(site, key);
  const list = document.getElementById("list");
  document.getElementById("drive").hidden = false;
  list.innerHTML = row + panel;
  const q = (s) => [...list.querySelectorAll(s)];
  return {
    on: q(".occ-tabs button.on").map((b) => b.dataset.occB),
    pressed: q(".occ-tabs button[aria-pressed=true]").map((b) => b.dataset.occB),
    // Offline the logo falls back to an initial chip: compare with what logoHtml() gives for the brand.
    headLogo: q(".occ-head .occ-t > :first-child").map((l) => ["ionity", "tesla", "allego"].find((k) => { const d = document.createElement("div"); d.innerHTML = logoHtml(k); return d.firstElementChild.outerHTML === l.outerHTML; }) || l.outerHTML),
    sel: q(".avail.multi .ml").map((el, i) => el.classList.contains("occ-sel") ? i : -1).filter((i) => i >= 0),
    bar: (() => { const el = list.querySelector(".ml.occ-sel"); return el ? getComputedStyle(el, "::after").height : null; })(),
  };
}, brand);
const a = await run("tesla");
check("Tesla open: its chip is the filled one", a.on.join() === "tesla" && a.pressed.join() === "tesla", JSON.stringify(a));
check("Tesla open: Tesla's logo in the chart head", a.headLogo.join() === "tesla", JSON.stringify(a.headLogo));
check("Tesla open: the second ring (Tesla) has the bar", a.sel.join() === "1" && a.bar === "3px", JSON.stringify(a));
if (process.argv[2]) {
  // For a look only: lift the list above the lock screen.
  await page.evaluate(() => { const l = document.getElementById("list"); const d = document.createElement("div"); d.className = "strip"; Object.assign(d.style, { position: "fixed", inset: "0", zIndex: 99999, background: "var(--asphalt)", padding: "20px 12px" }); l.style.overflow = "visible"; l.style.height = "auto"; l.style.flex = "none"; l.style.flexDirection = "column"; d.appendChild(l); document.body.appendChild(d); });
  await page.screenshot({ path: process.argv[2], clip: { x: 0, y: 0, width: 390, height: 640 } });
}
const b = await run("ionity");
check("switch to Ionity: chip, head and ring follow", b.on.join() === "ionity" && b.headLogo.join() === "ionity" && b.sel.join() === "0", JSON.stringify(b));
const single = await page.evaluate(() => {
  const m = { id: "x", brand: "fastned", name: "Galgeveld", country: "NL", lat: 52, lon: 5, alongKm: 3, status: { available: 7, total: 8, state: "free" }, statusAt: Date.now() };
  occOpen = { k: "x", brand: "fastned" };
  const html = stationRow({ members: [m], primary: m, quick: m, alongKm: 3 }, null, null) + occPanelRow({ members: [m], alongKm: 3 }, "x");
  const d = document.createElement("div"); d.innerHTML = html;
  return { tabs: d.querySelectorAll(".occ-tabs").length, headLogo: d.querySelectorAll(".occ-head .logo").length };
});
check("one brand: no chips and no logo in the head (as before)", single.tabs === 0 && single.headLogo === 0, JSON.stringify(single));
check("no page errors", !errs.length, errs.join("; "));
await browser.close();
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
