// Worker 0.37.0 (6 Dec 2026): GET /occupancy/config marks a followed brand without German sites (Powerdot)
// with de: false, so the occupancy job (Worker and fallback) doesn't spend an OCPDB turn on it.
// Usage: node tools/test-occ-config.mjs
import { readFileSync, writeFileSync, unlinkSync } from "fs";
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };

const tmp = new URL(`../src/.test-occ-config-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8"));
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }

const kv = new Map([["settings", JSON.stringify({ occupancy: true, occupancyBrands: "ionity, tesla, powerdot" })]]);
const env = { USAGE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => kv.set(k, v), delete: async (k) => kv.delete(k), list: async () => ({ keys: [], list_complete: true }) } };
const ctx = { waitUntil: () => {} };
let indexOk = true;
globalThis.fetch = async (url) => {
  if (String(url).includes("de-fast-sites.json")) {
    if (!indexOk) return new Response("", { status: 503 });
    return new Response(JSON.stringify({ built: "2026-12-05", sites: [["ionity", "DE", 50, 9, 350, "IONITY A", 6], ["tesla", "DE", 51, 9, 250, "Tesla B", 12]] }), { headers: { "content-type": "application/json" } });
  }
  return new Response("", { status: 404 });
};
const get = (path) => W.default.fetch(new Request(`https://evailability.remco-dv.workers.dev${path}`), env, ctx).then((r) => r.json());

let cfg = await get("/occupancy/config");
const by = Object.fromEntries((cfg.brands || []).map((b) => [b.key, b]));
check("config lists the three followed brands", cfg.on && Object.keys(by).join(",") === "ionity,tesla,powerdot", JSON.stringify(cfg));
check("Powerdot (no German sites) has de: false", by.powerdot?.de === false, JSON.stringify(by.powerdot));
check("IONITY and Tesla (German sites) carry no de flag", !("de" in by.ionity) && !("de" in by.tesla), JSON.stringify([by.ionity, by.tesla]));
const all = await get("/occupancy/config?all=1");
check("?all=1 (the DE index builder) never carries de", (all.brands || []).length > 3 && all.brands.every((b) => !("de" in b)), String(all.brands?.length));

console.log(failed ? `${failed} of ${n} failed` : `${n} of ${n} passed`);
process.exit(failed ? 1 : 0);
