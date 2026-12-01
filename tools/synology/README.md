# EVailability fallback on the Synology

Third in line after the Worker (Cloudflare) and GitHub: every 5 minutes `tools/occ-fallback.py --runner synology`
checks the heartbeats in D1 and only works when the Worker has been silent for 10 minutes **and** GitHub for 20.
Otherwise it says "steps back" and stops (a second or two, a few D1 API calls).

Since Worker 0.23.0 each start also checks road closures and the Germany/Portugal indexes (D1 table `files`):
when the Worker's file is late (closures older than twice the usage page's interval plus an hour, an index older
than 8 days plus an hour, so GitHub goes first) it runs the Python builder for one of them and writes the result to
D1. The Portugal index reads ~180 MB, so such a run can take a few minutes. Test: `--files-force closures`
(or `deindex`, `ptindex`).

## What you need once

1. **A Cloudflare API token** (dash.cloudflare.com → My Profile → API Tokens → Create Token → Custom token):
   permission *Account → D1 → Edit*, account: yours. Copy it once; it is shown only then.
2. **Account id** (Workers & Pages overview, right-hand side) and **database id** (Storage & Databases → D1 →
   `evailability-occ`).
3. On the NAS a folder with `apps-main` from the ZIP (only `tools/` and `data/` are used), e.g.
   `/volume1/docker/evailability/apps-main`.
4. Copy `tools/synology/synology.env.example` to `tools/synology/synology.env` and fill in the three values.

The same three values go into GitHub as repo secrets `CF_ACCOUNT_ID`, `CF_D1_ID`, `CF_D1_TOKEN` (once the flag is lifted).

## Option A: Container Manager (DSM 7.2, models with Docker support)

Container Manager → Project → Create → name `evailability`, path `…/apps-main/tools/synology`, source "Use existing
docker-compose.yml" → Next → Done. It pulls `python:3.12-slim` (~50 MB) and runs the loop. Logs: Container →
evailability-fallback → Log. Stop: Project → Stop.

## Option B: Task Scheduler (no Docker)

Needs Python 3.9 or newer (Package Center → Python 3.9 / 3.11) and the time-zone data (`ls /usr/share/zoneinfo/Europe`
must list Amsterdam). Control Panel → Task Scheduler → Create → Scheduled Task → User-defined script; user: root or
your admin user; Schedule: daily, every 5 minutes from 00:00 to 23:55; Task settings → script:

    cd /volume1/docker/evailability/apps-main && set -a && . tools/synology/synology.env && set +a && python3 -I tools/occ-fallback.py --runner synology >> /volume1/docker/evailability/fallback.log 2>&1

## Test it

`python3 tools/occ-fallback.py --runner synology --check` says whether it would run now (exit 0) or steps back (10).
`--force` runs once whatever the heartbeats say (then the Worker's next run takes over again).
