// App 0.62.0: the map lookup of road numbers keeps the chunks (100 km each) that worked, so a retry only asks
// for the rest, and a failed chunk gets one more go on the spot. Until 0.61 one bad chunk of a long route threw
// everything away (6 Dec, route to Porto: debug Rx, "A27" up to the Belgian border).
// Usage: node tools/test-map-chunks.mjs
import { createRequire } from "module";
const require = createRequire(import.meta.url);
let n = 0, fails = 0;
const check = (name, ok, detail) => { n++; if (!ok) fails++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const pw = require(process.env.PLAYWRIGHT || "/home/claude/.npm-global/lib/node_modules/@playwright/mcp/node_modules/playwright");
const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome" });
const page = await browser.newPage();
const errs = []; page.on("pageerror", (e) => errs.push(e.message));
await page.goto(new URL("../evailability.html", import.meta.url).href);
const out = await page.evaluate(async () => {
  // A straight 250 km route due north from 51°N 5°E (3 chunks: 0, 100, 200 km). A27 up to km 120, then A16.
  const latOf = (k) => 51 + k / 110.57;
  const coords = [], km = [];
  for (let k = 0; k <= 250; k += 0.5) { coords.push([5, latOf(k)]); km.push(k); }
  const route = { coords, km, distanceKm: 250, durationMin: 150, steps: [], roads: [{ ref: "A27", fromKm: 0, toKm: 250 }] };
  state.route = route; state.stations = []; state.user = { ...(state.user || {}), km: 0 };
  save = render = renderDebug = reportError = () => {};
  const realTimeout = window.setTimeout;
  window.setTimeout = (f, ms) => realTimeout(f, ms === 3000 ? 0 : ms); // the 3 s wait takes no time here
  const way = (ref, k0, k1) => ({ type: "way", tags: { highway: "motorway", ref }, geometry: Array.from({ length: Math.round((k1 - k0) / 0.2) + 1 }, (_, i) => ({ lat: latOf(k0 + i * 0.2), lon: 5 })) });
  const asked = []; let failChunk100 = 2;
  overpass = async (q) => {
    if (/motorway_junction/.test(q)) return { elements: [] }; // landmarks
    const lat = Number(q.match(/\((-?[\d.]+),/)[1]);
    const chunk = Math.round(((lat + 0.0006 - 51) * 110.57) / 100) * 100;
    asked.push(chunk);
    if (chunk === 100 && failChunk100 > 0) { failChunk100--; throw new Error("map servers didn't answer in 20 s"); }
    return { elements: [way("A27", 0, 120), way("A16", 120, 250)] };
  };
  await roadsFromMap();
  const first = { asked: [...asked], tries: route.mapTries, map: !!route.mapRoads };
  asked.length = 0;
  failChunk100 = 1; // second lookup: chunk 100 fails once more, its on-the-spot retry works
  await roadsFromMap();
  return { first, second: { asked: [...asked], tries: route.mapTries, map: !!route.mapRoads, roads: route.roads.map((r) => `${r.ref}:${r.fromKm}-${r.toKm}`) } };
});
check("first lookup: chunk 100 asked twice (retry on the spot), then counted as one failed try", JSON.stringify(out.first.asked) === "[0,100,100]" && out.first.tries === 1 && !out.first.map, JSON.stringify(out.first));
check("second lookup: chunk 0 not asked again", !out.second.asked.includes(0), JSON.stringify(out.second.asked));
check("second lookup: chunk 100 fails once, its retry works, chunk 200 follows", JSON.stringify(out.second.asked) === "[100,100,200]", JSON.stringify(out.second.asked));
check("road numbers from the map: A27 then A16 at ~km 120", out.second.map && out.second.roads[0]?.startsWith("A27:") && out.second.roads[1]?.startsWith("A16:120"), JSON.stringify(out.second.roads));
check("no page errors", !errs.length, errs.join("; "));
await browser.close();
console.log(`\n${n - fails} of ${n} passed`);
process.exit(fails ? 1 : 0);
