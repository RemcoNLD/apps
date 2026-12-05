#!/usr/bin/env python3
"""Fallback runner for the 5-minute jobs (28 Nov 2026, Worker 0.21.0): occupancy, France live, Portugal live and the
nightly fold, when the Worker doesn't run them.

Remco's order (28 Nov 22:20): Cloudflare first, then GitHub, then the Synology. The Worker (with Workers Paid)
writes a heartbeat in D1 after every run (occ_state "hb:cloudflare"); this script, started every 5 minutes on
GitHub (.github/workflows/occupancy.yml) and/or on the Synology (tools/synology/), looks at the heartbeats of the
runners before it and only works when all of them are silent:

    github    runs when hb:cloudflare is older than 10 minutes (Workers Paid ended, the Worker failing, D1 down…)
    synology  runs when hb:cloudflare is older than 10 minutes and hb:github older than 20 (GitHub's 5-minute
              schedule often starts 10-30 minutes late, so it gets more slack)

Once a runner before it writes again, the next start steps back by itself. A run also respects the lock of a run
that started less than 9 minutes ago (occ_state "lock"), so two runners never write the tiles at the same time.

Usage:
    python3 tools/occ-fallback.py --runner github|synology [--force] [--check]
      --force  run whatever the heartbeats say (a test)
      --check  only say whether it would run (exit 0 = would run, 10 = steps back)
    python3 tools/occ-fallback.py --runner github|synology --files-only | --files-force closures|deindex|ptindex

Needs (environment): CF_ACCOUNT_ID, CF_D1_ID (the database id of evailability-occ, Cloudflare dashboard → D1),
CF_D1_TOKEN (an API token with only "D1: Edit" on the account). Optional CF_API_BASE (tests).

What a run does, with the same D1 rows as the Worker (src/occ-job.js, src/live-job.js, src/occ-fold.js):
  1. France: tools/build-fr-status.py → D1 live "FR"; Portugal: tools/build-pt-status.py (with the last snapshot's
     ETag) → D1 live "PT" when there is a new publication.
  2. Occupancy: the tiles, pace, nl-sites, … and today's run log from D1 into a folder, tools/build-occupancy.py over it
     (with the fresh snapshots), then back into D1 (only the new log line).
  3. Once a night the fold (tools/occ-profile.py's rules; D1 tables occ_prof, occ_days), as the Worker does.
  4. hb:<runner> and heartbeat, then the lock is released.
  5. (Worker 0.23.0) Road closures and the Germany/Portugal indexes, whatever the heartbeats say, but only when the
     Worker's file is late: closures older than twice the usage page's interval, an index older than 8 days (the
     Synology an hour later still, so GitHub goes first). One job per run, under its own lock (occ_state
     "files:lock", 20 min): tools/build-closures.py / build-de-index.py / build-pt-index.py unchanged, output into
     D1 table files (the same rows the Worker writes, src/files-job.js). --files-only: only this step;
     --files-force <job>: run that job now (closures, deindex, ptindex).
Standard library only.
"""
import base64
import datetime
import glob
import gzip
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
RANK = ["cloudflare", "github", "synology"]
STALE_MIN = {"cloudflare": 10, "github": 20}
LOCK_MIN = 9
LOG_TZ = "Europe/Amsterdam"
STATE_KEYS = ["pace", "nl-sites", "nl-grid", "ndw-file", "meta", "profile"]
HOLD_DAYS = 30


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_t(s):
    try:
        return datetime.datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None


# ------------------------------------------------------------------ D1 through Cloudflare's API

class D1:
    """POST /accounts/{account}/d1/database/{db}/query with {sql, params} or {batch: [...]}. The API's rate limit is
    1,200 calls per 5 minutes per token; a run makes about 10-20."""

    def __init__(self):
        acct, db = os.environ.get("CF_ACCOUNT_ID"), os.environ.get("CF_D1_ID")
        self.token = os.environ.get("CF_D1_TOKEN") or os.environ.get("CF_API_TOKEN")
        if not (acct and db and self.token):
            sys.exit("Set CF_ACCOUNT_ID, CF_D1_ID and CF_D1_TOKEN (see the top of this file)")
        base = os.environ.get("CF_API_BASE", "https://api.cloudflare.com/client/v4")
        self.url = f"{base}/accounts/{acct}/d1/database/{db}/query"
        self.calls = 0
        self.batch_ok = True

    def _post(self, body):
        data = json.dumps(body).encode()
        for attempt in range(4):
            self.calls += 1
            req = urllib.request.Request(self.url, data=data, method="POST", headers={
                "Authorization": f"Bearer {self.token}", "Content-Type": "application/json", "User-Agent": "EVailability-fallback"})
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    doc = json.load(r)
            except urllib.error.HTTPError as e:
                text = e.read().decode("utf-8", "replace")[:300]
                if e.code in (429, 500, 502, 503) and attempt < 3:
                    time.sleep(int(e.headers.get("Retry-After") or 0) or 2 ** (attempt + 1))
                    continue
                raise RuntimeError(f"D1 API HTTP {e.code}: {text}")
            except (urllib.error.URLError, TimeoutError) as e:
                if attempt < 3:
                    time.sleep(2 ** (attempt + 1))
                    continue
                raise RuntimeError(f"D1 API not reachable: {e}")
            if not doc.get("success", True):
                raise RuntimeError(f"D1 API: {doc.get('errors')}")
            return doc.get("result") or []
        raise RuntimeError("D1 API: no answer")

    def query(self, sql, params=()):
        res = self._post({"sql": sql, "params": list(params)})
        return (res[0] if res else {}).get("results") or []

    def batch(self, stmts, max_bytes=4_000_000, max_n=25):
        """[(sql, params)] in as few calls as fit; one call per statement if the API refuses batches."""
        group, size = [], 0
        def flush():
            nonlocal group, size
            if not group:
                return
            if self.batch_ok and len(group) > 1:
                try:
                    self._post({"batch": [{"sql": s, "params": list(p)} for s, p in group]})
                    group, size = [], 0
                    return
                except RuntimeError as e:
                    if "HTTP 400" not in str(e):
                        raise
                    log("D1 API refused a batch; one call per statement from now on:", str(e)[:120])
                    self.batch_ok = False
            for s, p in group:
                self.query(s, p)
            group, size = [], 0
        for s, p in stmts:
            n = len(s) + sum(len(str(x)) for x in p)
            if group and (size + n > max_bytes or len(group) >= max_n):
                flush()
            group.append((s, p))
            size += n
        flush()

    def state(self, key):
        rows = self.query("SELECT body FROM occ_state WHERE key = ?", [key])
        if not rows:
            return None
        try:
            return json.loads(rows[0]["body"])
        except Exception:
            return None


SCHEMA = [
    "CREATE TABLE IF NOT EXISTS occ_tiles (name TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS occ_state (key TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS occ_log (day TEXT NOT NULL, t TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (day, t)) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS live (cc TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS occ_prof (tile TEXT NOT NULL, wd INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (tile, wd)) WITHOUT ROWID",
    "CREATE TABLE IF NOT EXISTS occ_days (day TEXT PRIMARY KEY, sites TEXT NOT NULL, log TEXT, at TEXT) WITHOUT ROWID",
]
PUT_STATE = "INSERT INTO occ_state (key, body) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body"
PUT_TILE = "INSERT INTO occ_tiles (name, body, at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET body = excluded.body, at = excluded.at"
PUT_LIVE = "INSERT INTO live (cc, body, at) VALUES (?, ?, ?) ON CONFLICT(cc) DO UPDATE SET body = excluded.body, at = excluded.at"
SCHEMA.append("CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, body TEXT NOT NULL, at TEXT, runner TEXT, info TEXT) WITHOUT ROWID")
PUT_FILE = ("INSERT INTO files (name, body, at, runner, info) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET "
            "body = excluded.body, at = excluded.at, runner = excluded.runner, info = excluded.info")


# ------------------------------------------------------------------ whose turn is it

def decide(d1, runner, now):
    """→ (run?, why)."""
    me = RANK.index(runner)
    for other in RANK[:me]:
        hb = d1.state(f"hb:{other}")
        if hb is None and other == "cloudflare":  # Worker 0.20 wrote only "heartbeat"
            old = d1.state("heartbeat") or {}
            hb = old if old.get("runner") == "cloudflare" else None
        t = parse_t((hb or {}).get("at"))
        age = (now - t).total_seconds() / 60 if t else None
        if age is not None and age < STALE_MIN[other]:
            return False, f"{other} ran {age:.0f} min ago (steps back until it's silent for {STALE_MIN[other]} min)"
    lock = d1.state("lock") or {}
    t = parse_t(lock.get("at"))
    if t and (now - t).total_seconds() / 60 < LOCK_MIN:
        return False, f"a run of {lock.get('runner', 'cloudflare')} started at {lock['at']} is still busy"
    return True, "every runner before " + runner + " is silent" if me else "first in line"


# ------------------------------------------------------------------ the fold (as src/occ-fold.js)

def load_profile_module():
    spec = importlib.util.spec_from_file_location("occ_profile", os.path.join(HERE, "occ-profile.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def gz_b64(text):
    return base64.b64encode(gzip.compress(text.encode("utf-8"), mtime=0)).decode("ascii")


def fold_d1(d1, state, now, runner):
    """Finished days into occ_prof / occ_days, today's usual line into the tile files in `state`. Same rules and
    layout as src/occ-fold.js (a profile without store "d1" is rebuilt from the tiles)."""
    P = load_profile_module()
    try:
        profile = json.load(open(os.path.join(state, "profile.json")))
    except Exception:
        profile = {}
    rebuild = profile.get("store") != "d1"
    folded = set() if rebuild else set(profile.get("folded") or [])
    # due_dates() reads profile.json's "folded": hand it the set that counts here
    with open(os.path.join(state, "profile.json"), "w") as f:
        json.dump({"folded": sorted(folded)}, f)
    dates = P.due_dates(state, now)
    if not dates:
        with open(os.path.join(state, "profile.json"), "w") as f:
            json.dump(profile, f)
        return None
    t0 = time.time()
    if rebuild:
        d1.query("DELETE FROM occ_prof")
        log("Fold: profile rebuilt from the tiles (first fold in D1)")
    docs = P.tiles(state)
    prof = {}  # wd -> tile -> {key: row}

    def rows_for(wd):
        if wd not in prof:
            prof[wd] = {}
            for r in d1.query("SELECT tile, body FROM occ_prof WHERE wd = ?", [wd]):
                try:
                    prof[wd][r["tile"]] = json.loads(r["body"])
                except Exception:
                    pass
        return prof[wd]

    dirty, writes, days = set(), [], {}
    for date in dates:
        wd = datetime.date.fromisoformat(date).weekday()
        rows = rows_for(wd)
        day_sites, n_folded = {}, 0
        for tile, doc in docs.items():
            for key, rec in (doc.get("sites") or {}).items():
                day = (rec.get("d") or {}).get(date)
                if not day:
                    continue
                day_sites[key] = {k: rec.get(k) for k in ("b", "cc", "tz", "lat", "lon", "n", "t")} | {"d": day}
                vals = P.bridged(day)
                if not any(v is not None for v in vals):
                    continue
                t = rows.setdefault(tile, {})
                t[key] = P.row_write(P.fold_day(P.row_read(t.get(key, "")), vals))
                dirty.add((wd, tile))
                n_folded += 1
        lines = [r["line"] for r in d1.query("SELECT line FROM occ_log WHERE day = ? ORDER BY t", [date])]
        sites_doc = json.dumps({"v": 1, "date": date, "slotMin": P.SLOT_MIN, "sites": day_sites}, ensure_ascii=False, separators=(",", ":"))
        writes.append(("INSERT INTO occ_days (day, sites, log, at) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET sites = excluded.sites, log = excluded.log, at = excluded.at",
                       [date, gz_b64(sites_doc), gz_b64("\n".join(lines) + "\n") if lines else None, iso(now)]))
        days[date] = {"sites": len(day_sites), "folded": n_folded}
        log(f"Folded {date} (weekday {wd}): {len(day_sites)} sites archived, {n_folded} with readings in the profile")
    for wd, tile in sorted(dirty):
        writes.append(("INSERT INTO occ_prof (tile, wd, body) VALUES (?, ?, ?) ON CONFLICT(tile, wd) DO UPDATE SET body = excluded.body",
                       [tile, wd, json.dumps(prof[wd][tile], separators=(",", ":"))]))
    usual = 0
    for tile, doc in docs.items():
        for key, rec in (doc.get("sites") or {}).items():
            today = now.astimezone(ZoneInfo(rec.get("tz") or "Europe/Amsterdam")).date()
            wd = today.weekday()
            need = [wd] + (list(P.GROUP) if wd in P.GROUP else [])
            for w in need:
                rows_for(w)
            seven = [prof.get(w, {}).get(tile, {}).get(key, "") for w in range(7)]
            u = P.usual_row(seven, wd) if any(seven[w] for w in need) else None
            if u:
                rec["u"] = {"w": today.isoformat(), "a": u[0], "f": u[1]}
                usual += 1
            else:
                rec.pop("u", None)
        with open(os.path.join(state, tile), "w") as f:
            json.dump(doc, f, ensure_ascii=False, separators=(",", ":"))
    keys = {k for by_tile in prof.values() for t in by_tile.values() for k in t}
    nxt = {"v": 2, "store": "d1", "folded": sorted(folded | set(dates)),
           "last": {"at": iso(now), "dates": dates, "days": days, "usual": usual, "profiles": len(keys),
                    "secs": round(time.time() - t0, 1), "runner": runner, **({"rebuilt": True} if rebuild else {})}}
    writes.append((PUT_STATE, ["profile", json.dumps(nxt, separators=(",", ":"))]))
    d1.batch(writes)
    with open(os.path.join(state, "profile.json"), "w") as f:
        json.dump(nxt, f, separators=(",", ":"))
    log("Profiles:", json.dumps(nxt["last"]))
    return nxt


# ------------------------------------------------------------------ one run

def py(*args, env=None):
    r = subprocess.run([sys.executable, *args], cwd=ROOT, capture_output=True, text=True, env={**os.environ, **(env or {})})
    sys.stdout.write(r.stdout[-4000:])
    if r.returncode not in (0, 3):
        sys.stdout.write(r.stderr[-2000:])
    return r.returncode, r.stdout


def run(d1, runner, now):
    t0 = time.time()
    work = tempfile.mkdtemp(prefix="occ-")
    state = os.path.join(work, "occ")
    os.makedirs(state)
    report = {"runner": runner}

    # 1. France and Portugal live
    fr_path, pt_path = os.path.join(work, "fr-status.json"), os.path.join(work, "pt-status.json")
    code, _ = py("tools/build-fr-status.py", fr_path)
    if code == 0 and os.path.exists(fr_path):
        doc = json.load(open(fr_path))
        doc["runner"] = runner
        d1.query(PUT_LIVE, ["FR", json.dumps(doc, ensure_ascii=False, separators=(",", ":")), doc["at"]])
        report["FR"] = "written"
    else:
        report["FR"] = f"failed ({code})"
    prev = (d1.query("SELECT body FROM live WHERE cc = 'PT'") or [{}])[0].get("body")
    prev_path = os.path.join(work, "pt-prev.json")
    with open(prev_path, "w") as f:
        f.write(prev or "{}")
    code, out = py("tools/build-pt-status.py", pt_path, prev_path)
    if "CHANGED=1" in out and os.path.exists(pt_path):
        doc = json.load(open(pt_path))
        doc["runner"] = runner
        d1.query(PUT_LIVE, ["PT", json.dumps(doc, ensure_ascii=False, separators=(",", ":")), doc["at"]])
        report["PT"] = "written"
    else:
        report["PT"] = "unchanged" if code == 0 else f"failed ({code})"
        if prev:
            with open(pt_path, "w") as f:
                f.write(prev)

    # 2. Occupancy: D1 → folder → job → D1
    pulled = {r["name"]: r["body"] for r in d1.query("SELECT name, body FROM occ_tiles")}
    for name, body in pulled.items():
        with open(os.path.join(state, name), "w") as f:
            f.write(body)
    for key in STATE_KEYS:
        v = d1.state(key)
        if v is not None:
            with open(os.path.join(state, f"{key}.json"), "w") as f:
                json.dump(v, f, separators=(",", ":"))
    log_day = now.astimezone(ZoneInfo(LOG_TZ)).date().isoformat()
    have = {r["t"] for r in d1.query("SELECT t FROM occ_log WHERE day = ?", [log_day])}
    # The job only appends, so an empty file of today is enough (its other days stay in D1).
    log(f"Pulled {len(pulled)} tiles, {len(have)} log lines of {log_day}")
    code, _ = py("tools/build-occupancy.py", state, "--fr", fr_path, "--pt", pt_path, env={"OCC_RUNNER": runner})
    report["occupancy"] = {0: "ok", 1: "no readings", 3: "switched off"}.get(code, f"failed ({code})")
    if code in (0, 1):
        # profile.json as the job may have read it is unchanged; the fold works on the files the job wrote.
        try:
            nxt = fold_d1(d1, state, now, runner)
            if nxt:
                report["fold"] = nxt["last"]["dates"]
        except Exception as e:
            log("Fold failed (the days stay in the tiles; next run tries again):", e)
        stmts = []
        names = set()
        for path in glob.glob(os.path.join(state, "t_*.json")):
            name = os.path.basename(path)
            names.add(name)
            body = open(path).read()
            try:
                at = json.loads(body).get("at")
            except Exception:
                continue
            stmts.append((PUT_TILE, [name, body, at]))
        for name in set(pulled) - names:
            stmts.append(("DELETE FROM occ_tiles WHERE name = ?", [name]))
        for key in STATE_KEYS:
            path = os.path.join(state, f"{key}.json")
            if os.path.exists(path):
                stmts.append((PUT_STATE, [key, open(path).read()]))
        for path in glob.glob(os.path.join(state, "log-*.jsonl")):
            day = os.path.basename(path)[4:14]
            for line in open(path):
                line = line.strip()
                if not line:
                    continue
                t = json.loads(line).get("t")
                if t and t not in have:
                    stmts.append(("INSERT OR REPLACE INTO occ_log (day, t, line) VALUES (?, ?, ?)", [day, t, line]))
        # Old log days, as the Worker drops them: archived and older than keepDays, or older than 30 days.
        try:
            prof = json.load(open(os.path.join(state, "profile.json")))
            folded = set(prof.get("folded") or []) if prof.get("store") == "d1" else set()
            keep = int((json.load(open(os.path.join(state, "meta.json"))) or {}).get("keepDays") or 8)
            today = now.astimezone(ZoneInfo(LOG_TZ)).date()
            first = (today - datetime.timedelta(days=keep - 1)).isoformat()
            hold = (today - datetime.timedelta(days=HOLD_DAYS)).isoformat()
            for r in d1.query("SELECT DISTINCT day FROM occ_log WHERE day < ?", [first]):
                if r["day"] in folded or r["day"] < hold:
                    stmts.append(("DELETE FROM occ_log WHERE day = ?", [r["day"]]))
        except Exception as e:
            log("Old log days not checked:", e)
        d1.batch(stmts)
        report["tiles"] = len(names)
    report["secs"] = round(time.time() - t0, 1)
    return report


# ------------------------------------------------------------------ road closures and the indexes (Worker 0.23.0)

WORKER = "https://evailability.remco-dv.workers.dev"
FILE_JOBS = {  # job: (file, late after hours (None: 2 × the closures interval), wait after a failed try, hours)
    "closures": ("data/closures.json", None, 3),
    "deindex": ("data/de-fast-sites.json", 8 * 24, 6),
    "ptindex": ("data/pt-fast-sites.json", 8 * 24, 6),
}
FILES_LOCK_MIN = 20
SYNOLOGY_EXTRA_H = 1


def closures_hours():
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{WORKER}/closures/schedule", headers={"User-Agent": "EVailability-fallback"}), timeout=20) as r:
            h = int(json.load(r).get("hours") or 12)
        return h if h in (6, 12, 24, 48) else 12
    except Exception:
        return 12


def made_at(d1, name):
    """When the file was made: its D1 row, else the repo copy next to this script."""
    rows = d1.query("SELECT at, runner FROM files WHERE name = ?", [name])
    if rows and parse_t(rows[0].get("at")):
        return parse_t(rows[0]["at"]), rows[0].get("runner") or "?"
    try:
        d = json.load(open(os.path.join(ROOT, name)))
        return parse_t(d.get("generatedAt") or d.get("built")), "repo"
    except Exception:
        return None, None


def files_due(d1, runner, now, hours):
    """→ (job or None, why). The first late job, unless it failed lately or a run is busy."""
    lock = d1.state("files:lock") or {}
    t = parse_t(lock.get("at"))
    if t and (now - t).total_seconds() / 60 < FILES_LOCK_MIN:
        return None, f"files: a run of {lock.get('runner')} ({lock.get('job')}) started at {lock['at']} is busy"
    for job, (name, late_h, retry_h) in FILE_JOBS.items():
        late_h = (2 * hours if late_h is None else late_h) + (SYNOLOGY_EXTRA_H if runner == "synology" else 0)
        at, by = made_at(d1, name)
        age_h = (now - at).total_seconds() / 3600 if at else None
        if age_h is not None and age_h < late_h:
            continue
        last = d1.state(f"files:{job}") or {}
        lt = parse_t(last.get("at"))
        if last and not last.get("ok") and lt and (now - lt).total_seconds() / 3600 < retry_h:
            continue
        return job, f"{name} made {at.isoformat() if at else 'never'} by {by}, late after {late_h} h"
    return None, "files: nothing late"


def keep_from(prev, doc, now):
    """A country whose source failed keeps its closures from the last file (still in force), as the Worker does."""
    for key in ("nl", "de"):
        src = doc["sources"].get(key) or {}
        if src.get("ok") or not prev:
            continue
        kept = [c for c in prev.get("closures") or [] if c.get("country") == key.upper()
                and any((parse_t(b) or now) > now for _, b in c.get("periods") or [])]
        if kept:
            doc["closures"] += kept
            src["kept"], src["keptFrom"] = len(kept), prev.get("generatedAt")
    return doc


def run_file_job(d1, job, runner, now, hours):
    name = FILE_JOBS[job][0]
    work = tempfile.mkdtemp(prefix=f"{job}-")
    out = os.path.join(work, os.path.basename(name))
    t0 = time.time()
    if job == "closures":
        r = subprocess.run([sys.executable, os.path.join(HERE, "build-closures.py")], cwd=work, capture_output=True, text=True,
                           env={**os.environ, "FORCE": "true"})
        out = os.path.join(work, "data", "closures.json")
    elif job == "deindex":
        r = subprocess.run([sys.executable, os.path.join(HERE, "build-de-index.py"), out], cwd=work, capture_output=True, text=True)
    else:
        r = subprocess.run([sys.executable, os.path.join(HERE, "build-pt-index.py")], cwd=work, capture_output=True, text=True,
                           env={**os.environ, "PT_INDEX_OUT": out})
    sys.stdout.write(r.stdout[-3000:])
    if r.returncode != 0 or not os.path.exists(out):
        raise RuntimeError(f"{os.path.basename(name)}: builder exit {r.returncode}: {(r.stderr or r.stdout).strip()[-160:]}")
    doc = json.load(open(out))
    if job == "closures":
        src = doc.get("sources") or {}
        if not (src.get("nl") or {}).get("ok") and not (src.get("de") or {}).get("ok"):
            raise RuntimeError(f"NL: {(src.get('nl') or {}).get('error')}; DE: {(src.get('de') or {}).get('error')}")
        prev = None
        rows = d1.query("SELECT body FROM files WHERE name = ?", [name])
        try:
            prev = json.loads(rows[0]["body"]) if rows else json.load(open(os.path.join(ROOT, name)))
        except Exception:
            pass
        doc = keep_from(prev, doc, now)
        info = {"sources": doc["sources"], "closures": len(doc["closures"]), "municipal": (src.get("nl") or {}).get("municipal", 0)}
        part = lambda k: f"{k.upper()} {doc['sources'][k]['count']}" if doc["sources"].get(k, {}).get("ok") else \
            f"{k.upper()} failed" + (f" (kept {doc['sources'][k]['kept']})" if doc["sources"].get(k, {}).get("kept") else "")
        msg = f"{part('nl')}, {part('de')}"
    else:
        if job == "ptindex" and len(doc.get("sites") or []) < 1000:
            raise RuntimeError(f"only {len(doc.get('sites') or [])} fast sites")
        info = {"sites": len(doc.get("sites") or [])}
        msg = f"{len(doc.get('sites') or [])} sites"
    body = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    if len(body) > 1_900_000:
        raise RuntimeError(f"{name} is {len(body) // 1000} kB, more than a D1 row holds")
    secs = round(time.time() - t0, 1)
    info.update({"secs": secs, "kB": len(body) // 1000})
    d1.query(PUT_FILE, [name, body, iso(datetime.datetime.now(datetime.timezone.utc)), runner, json.dumps(info, separators=(",", ":"))])
    return msg, secs


def last_fail(prev, rec):
    """The last failure of a file job, kept across later successes (Worker 0.29.0's rule in src/files-job.js
    runFiles(), so the usage page's Timer card keeps "last failed" whichever runner made the file)."""
    if not rec.get("ok"):
        return {"at": rec["at"], "msg": rec["msg"]}
    if prev and not prev.get("ok", True):
        return {"at": prev.get("at"), "msg": prev.get("msg")}
    return (prev or {}).get("lastFail") or None


def files_step(d1, runner, now, force=None):
    hours = closures_hours()
    job, why = (force, "forced") if force else files_due(d1, runner, now, hours)
    log(why)
    if not job:
        return None
    d1.query(PUT_STATE, ["files:lock", json.dumps({"at": iso(now), "runner": runner, "job": job})])
    t0 = time.time()
    try:
        msg, secs = run_file_job(d1, job, runner, now, hours)
        ok = True
    except Exception as e:
        msg, secs, ok = str(e)[:200], round(time.time() - t0, 1), False
    rec = {"at": iso(now), "runner": runner, "ok": ok, "msg": msg, "secs": secs}
    fail = last_fail(d1.state(f"files:{job}"), rec)
    if fail:
        rec["lastFail"] = fail
    d1.batch([(PUT_STATE, [f"files:{job}", json.dumps(rec)]),
              (PUT_STATE, ["files:lock", json.dumps({"at": "1970-01-01T00:00:00Z", "runner": runner, "job": job})])])
    log(f"files: {job} {'ok' if ok else 'failed'}: {msg} ({secs} s)")
    return {"job": job, "ok": ok, "msg": msg}


def main():
    args = sys.argv[1:]
    if "--runner" not in args:
        sys.exit(__doc__)
    runner = args[args.index("--runner") + 1]
    if runner not in RANK[1:]:
        sys.exit(f"--runner must be one of {RANK[1:]}")
    now = datetime.datetime.now(datetime.timezone.utc)
    if os.environ.get("OCC_FALLBACK_NOW"):  # tests
        now = datetime.datetime.fromisoformat(os.environ["OCC_FALLBACK_NOW"])
    d1 = D1()
    d1.batch([(q, []) for q in SCHEMA])
    if "--files-only" in args or "--files-force" in args:
        force = args[args.index("--files-force") + 1] if "--files-force" in args else None
        if force and force not in FILE_JOBS:
            sys.exit(f"--files-force must be one of {list(FILE_JOBS)}")
        files_step(d1, runner, now, force)
        return
    go, why = decide(d1, runner, now)
    if "--force" in args:
        go, why = True, "forced"
    log(f"{runner}: {'runs' if go else 'steps back'}: {why}")
    if "--check" in args:
        sys.exit(0 if go else 10)
    if not go:
        files_step(d1, runner, now)
        return
    d1.query(PUT_STATE, ["lock", json.dumps({"at": iso(now), "runner": runner})])
    try:
        report = run(d1, runner, now)
        stamp = iso(now)
        d1.batch([(PUT_STATE, [f"hb:{runner}", json.dumps({"at": stamp, **report})]),
                  (PUT_STATE, ["heartbeat", json.dumps({"runner": runner, "at": stamp})])])
        log("Done:", json.dumps(report), f"({d1.calls} D1 API calls)")
    finally:
        d1.query(PUT_STATE, ["lock", json.dumps({"at": "1970-01-01T00:00:00Z", "runner": runner})])
    files_step(d1, runner, now)


if __name__ == "__main__":
    main()
