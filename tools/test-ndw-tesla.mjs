// Worker 0.34.0: Tesla's Dutch sites in NDW keep an old last_updated while their counts come in a batch about
// every 6 hours. The status must then carry no changedAt (else the app greys the site as "probably not live")
// and a full site must not be guessed offline. Other NDW sites keep last_updated as before.
// Usage: node tools/test-ndw-tesla.mjs
import { readFileSync, writeFileSync, unlinkSync } from "fs";
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };

const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8")
  + "\nexport { liveStatus, extractCounts };\n";
const tmp = new URL(`../src/.test-ndw-tesla-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }

// NDW's answer around Bunnik, 5 Dec 2026 ~08:10 (Dutch time), trimmed.
const tesla = (avail, id = "US-TSL-d986d39f-ba16-4a04-9ac5-c5c628a0ccae") => ({
  type: "Feature", id, geometry: { type: "Point", coordinates: [5.20527, 52.06101] },
  properties: { address: "1, Baan van Fectio", last_updated: "2026-12-03T09:27:44.676Z", cpo_id: "TSL", country: "NLD", operator_name: "Tesla",
    availabilities: [
      { available: avail, total: 24, connector_type: "IEC_62196_T2_COMBO", power_max: 250000, power_type: "DC" },
      { available: 16, total: 16, connector_type: "IEC_62196_T2", power_max: 150000, power_type: "DC" }] } });
const allego = { type: "Feature", id: "NL-ALL-NLLOC000964", geometry: { type: "Point", coordinates: [5.2051, 52.0612] },
  properties: { address: "Baan van Fectio 1", last_updated: "2026-12-05T07:02:26Z", cpo_id: "ALL", operator_name: "Allego",
    availabilities: [{ available: 8, total: 8, connector_type: "IEC_62196_T2_COMBO", power_max: 400000, power_type: "DC" }] } };

let answer = [];
globalThis.fetch = async () => new Response(JSON.stringify({ type: "FeatureCollection", features: answer }), { headers: { "content-type": "application/json" } });
const NOW = Date.parse("2026-12-05T07:10:00Z");
const realNow = Date.now; Date.now = () => NOW;

const station = (id, brand) => ({ id, brand, country: "NL", lat: 52.06101, lon: 5.20527, minKw: 150 });

answer = [tesla(24), allego];
let st = await W.liveStatus(station("t1", "tesla"), {});
check("Tesla NL: counts read (24 of 24 at 150 kW+)", st && st.available === 24 && st.total === 24, JSON.stringify(st));
check("Tesla NL: no changedAt from the old last_updated", st && st.changedAt == null, st && st.changedAt);
check("Tesla NL: state free, no age", st && st.state === "free" && st.ageMin == null);
check("Tesla NL: note says the counts come about every 6 hours", st && /6 hours/.test(st.note || ""), st && st.note);
check("Tesla NL: checkedAt set (the moment the Worker read NDW)", st && !Number.isNaN(Date.parse(st.checkedAt)));

answer = [tesla(0, "US-TSL-full")];
st = await W.liveStatus(station("t2", "tesla"), {});
check("Tesla NL full: full, not guessed offline although last_updated is 2 days old", st && st.state === "full" && st.fullSince == null, st && `${st.state} ${st.fullSince}`);

answer = [allego];
st = await W.liveStatus(station("a1", "allego"), {});
check("Allego (other NDW site): changedAt from last_updated as before", !st || st.changedAt === "2026-12-05T07:02:26Z", st && st.changedAt);
const c = W.extractCounts(allego);
check("extractCounts of a non-Tesla feature keeps lastUpdated", c.lastUpdated === "2026-12-05T07:02:26Z" && !c.batched);

Date.now = realNow;
console.log(`\n${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
