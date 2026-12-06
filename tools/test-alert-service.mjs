// Worker 0.36.0: the built-in service rule alerts only when drivers would notice a failure.
// Cases: the night of 6 Dec 2026 (NDW 5 of 119 and 3 of 60 failed: an iPad waking with an old route),
// 24 Nov (2 of 17), and a real outage with one driver (everything failing for 10-15 min).
// Usage: node tools/test-alert-service.mjs
import { readFileSync, writeFileSync, unlinkSync } from "fs";
let failed = 0, n = 0;
const check = (name, ok, detail) => { n++; if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `\n      ${detail}` : ""}`); };
const src = readFileSync(new URL("../src/evailability-worker.js", import.meta.url), "utf8")
  + "\nexport { evalService, ALERT_DEFAULTS, SLOT_MS };\n";
const tmp = new URL(`../src/.test-alert-service-${process.pid}.mjs`, import.meta.url);
writeFileSync(tmp, src);
let W;
try { W = await import(tmp.href); } finally { try { unlinkSync(tmp); } catch (_) {} }

const rule = { ...W.ALERT_DEFAULTS.service };
const KEY = "svc:NDW";
// slots: list of [calls, failures] from oldest to the current slot.
function at(list, now) {
  const cur = Math.floor(now / W.SLOT_MS), slots = {};
  list.forEach(([c, f], i) => { slots[cur - (list.length - 1 - i)] = { q: { [KEY]: [c, f, c * 200] } }; });
  return W.evalService(KEY, rule, slots, now);
}
const NOW = Date.parse("2026-12-06T00:10:30Z");

check("defaults: no single-failure trigger, 80% over 15 min, at least 20 calls",
  rule.fails === 0 && rule.rate === 80 && rule.rateMin === 15 && rule.minCalls === 20, JSON.stringify(rule));
let r = at([[0, 0], [0, 0], [119, 5], [60, 3]], NOW);
check("6 Dec 01:05-01:10: 8 of 179 failed (iPad waking) → no alert", !r.failing, r.body);
r = at([[0, 0], [0, 0], [10, 1], [7, 1]], NOW);
check("24 Nov: 2 of 17 failed → no alert", !r.failing, r.body);
r = at([[15, 0], [15, 0], [15, 15], [15, 15]], NOW);
check("one driver, NDW down for 10 min (30 of 60 failed) → alert", r.failing && /50% worked/.test(r.body), r.body);
r = at([[0, 0], [0, 0], [12, 12], [12, 12]], NOW);
check("NDW down, 24 calls all failed → alert", r.failing, r.body);
r = at([[0, 0], [0, 0], [0, 0], [8, 8]], NOW);
check("8 calls, all failed (under 20 calls) → not yet", !r.failing, r.body);
r = at([[30, 3], [30, 4], [30, 5], [30, 4]], NOW);
check("steady 13% failing with traffic → no alert (87% worked)", !r.failing, r.body);
r = at([[30, 8], [30, 8], [30, 8], [30, 8]], NOW);
check("27% failing with traffic → alert (73% worked)", r.failing, r.body);
// An own rule with the old single-failure trigger still works.
const old = W.evalService(KEY, { ...rule, fails: 1 }, { [Math.floor(NOW / W.SLOT_MS)]: { q: { [KEY]: [60, 3, 0] } } }, NOW);
check("own rule with fails 1 still alerts on 3 of 60", old.failing && /3 of 60 failed/.test(old.body), old.body);

Date.now = Date.now;
console.log(`\n${n - failed} of ${n} passed`);
process.exit(failed ? 1 : 0);
