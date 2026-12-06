// App 0.63.0: a Belgian pin matched to "another operator on the same spot" is hidden when that operator's
// own pin, shown on the route, has the same live site (Allego + Shell Recharge at Parking Carrefour Burcht,
// both on be1354 with BE*TNM*… stalls; Remco 6 Dec). The row keeps the hidden pin's own name.
// Usage: node tools/test-be-same-site.mjs
import { createRequire } from "module";
const require = createRequire(import.meta.url);
let n = 0, fails = 0;
const check = (name, ok, detail) => { n++; if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errs = []; page.on("pageerror", (e) => errs.push(e.message));
await page.goto(new URL("../evailability.html", import.meta.url).href);
const run = (opts) => page.evaluate((opts) => {
  const LAT = 51.2045, LON = 4.3392;
  const ids = ["BE*TNM*EGL3203003401*1", "BE*TNM*EGL3203003401*2", "BE*TNM*EGL3203003402*1", "BE*TNM*EGL3203003402*2"];
  const site = { id: "be1354", lat: LAT, lon: LON, name: null, be: true, available: 2, total: 4, evseIds: ids };
  const st = (other) => ({ be: true, available: 2, total: 4, evseIds: ids, liveId: "be1354", liveLat: LAT, liveLon: LON, source: "Eco-Movement (BE)",
    ...(other ? { otherOperator: true } : {}), nearby: [site] });
  const allego = { id: "ocm1", brand: "allego", name: "Parking Carrefour Burcht", address: "Zwijndrechtsestraat 151, Burcht", country: "BE",
    lat: LAT, lon: LON, alongKm: 128.5, kw: 150, maxKw: 150, status: st(true), statusAt: Date.now() };
  const shell = { id: "ocm2", brand: "shell", name: "Shell Recharge", address: "Zwijndrechtsestraat, Zwijndrecht", country: "BE",
    lat: LAT, lon: LON + 0.0001, alongKm: 128.5, kw: 150, maxKw: 150, status: st(opts.shellOther), statusAt: Date.now() };
  state.route = state.route || { coords: [[4.3, 51.2], [4.4, 51.21]], km: [128, 135], min: [90, 95] };
  state.stations = [allego, shell];
  state.hidden = new Set(opts.hide || []);
  minKw = () => 150;
  reconcileLive();
  const r1 = { allegoDup: !!allego.liveDup, shellDup: !!shell.liveDup, label: siteLabel([shell]), shown: upcomingShown().map((s) => s.brand) };
  // The Shell pin loses its own match (e.g. the index changed): Allego comes back.
  if (opts.thenDrop) { shell.status = null; reconcileLive(); r1.after = !!allego.liveDup; }
  return r1;
}, opts);
await page.evaluate(() => { upcoming = () => state.stations; });
const a = await run({});
check("same live site: the Allego pin is hidden, Shell Recharge kept", a.allegoDup && !a.shellDup && a.shown.join() === "shell", JSON.stringify(a));
check("the row keeps the hidden pin's own name", a.label === "Parking Carrefour Burcht", JSON.stringify(a));
const b = await run({ hide: ["shell"] });
check("Shell Recharge not shown (brand hidden): Allego stays", !b.allegoDup, JSON.stringify(b));
const c = await run({ shellOther: true });
check("both matched by fallback: nothing hidden", !c.allegoDup && !c.shellDup, JSON.stringify(c));
const d = await run({ thenDrop: true });
check("Shell's match gone: Allego shown again", d.allegoDup && d.after === false, JSON.stringify(d));
check("no page errors", !errs.length, errs.join("; "));
await browser.close();
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
