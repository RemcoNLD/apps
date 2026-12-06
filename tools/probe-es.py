#!/usr/bin/env python3
"""Temporary probe (6 Dec 2026): does Spain's National Access Point (nap.dgt.es) publish live charger status?

Run by .github/workflows/probe-es.yml (workflow_dispatch only); prints one JSON report and writes it to the
job summary. Standard library only. Remove the workflow and this file once Spain is decided
(project doc "EVailability plan history PT and ES.md", step 3).

What it does:
1. Lists the NAP's datasets about charging through its CKAN API (package_search) and every resource URL.
2. Downloads each XML/DATEX resource as a stream (up to MAX_MB), timing it, with the response headers that matter
   (ETag, Last-Modified, Content-Encoding, Content-Length), and counts element names, the publication type, status
   values, and how many sites mention Tesla, IONITY, Fastned, Powerdot.
3. Tries a few guessed status addresses next to the known static file.
4. Fetches any resource that looks dynamic a second time ~70 s later to see whether it changed.
"""
import gzip, io, json, os, re, sys, time, urllib.parse, urllib.request, urllib.error, xml.etree.ElementTree as ET
from collections import Counter

NAP = "https://nap.dgt.es"
MAX_MB = 600
UA = {"User-Agent": "EVailability probe (github.com/RemcoNLD/apps)", "Accept-Encoding": "gzip"}
BRANDS = {"tesla": re.compile(r"tesla", re.I), "ionity": re.compile(r"ionity", re.I),
          "fastned": re.compile(r"fastned", re.I), "powerdot": re.compile(r"power ?dot", re.I)}
STATIC = "/datex2/v3/miterd/EnergyInfrastructureTablePublication/electrolineras.xml"
GUESSES = [
    "/datex2/", "/datex2/v3/", "/datex2/v3/miterd/EnergyInfrastructureTablePublication/",
    "/datex2/v3/miterd/EnergyInfrastructureStatusPublication/electrolineras.xml",
    "/datex2/v3/miterd/EnergyInfrastructureStatusPublication/estado.xml",
    "/datex2/v3/miterd/EnergyInfrastructureStatusPublication/",
    "/datex2/v3/miterd/",
]


def get(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    return urllib.request.urlopen(req, timeout=timeout)


def ckan():
    out = []
    for q in ("recarga", "electrolineras", "puntos de recarga", "estado recarga", "dinamico"):
        try:
            with get(f"{NAP}/api/3/action/package_search?rows=50&q={urllib.parse.quote(q)}") as r:
                data = json.load(r)
        except Exception as e:
            out.append({"q": q, "error": str(e)[:200]})
            continue
        for p in data.get("result", {}).get("results", []):
            out.append({"q": q, "name": p.get("name"), "title": p.get("title"), "modified": p.get("metadata_modified"),
                        "notes": (p.get("notes") or "")[:300],
                        "extras": {e.get("key"): str(e.get("value"))[:200] for e in p.get("extras", [])},
                        "resources": [{"name": x.get("name"), "url": x.get("url"), "format": x.get("format"),
                                       "description": (x.get("description") or "")[:300]} for x in p.get("resources", [])]})
    seen, uniq = set(), []
    for d in out:
        k = d.get("name") or d.get("q")
        if k in seen:
            continue
        seen.add(k)
        uniq.append(d)
    return uniq


class Counting(io.RawIOBase):
    def __init__(self, f):
        self.f, self.n = f, 0

    def readable(self):
        return True

    def readinto(self, b):
        if self.n > MAX_MB * 1e6:
            return 0
        chunk = self.f.read(len(b))
        self.n += len(chunk)
        b[:len(chunk)] = chunk
        return len(chunk)


def local(tag):
    return tag.rsplit("}", 1)[-1]


def scan(url):
    rep = {"url": url}
    t0 = time.time()
    try:
        r = get(url, timeout=120)
    except urllib.error.HTTPError as e:
        rep.update(status=e.code, error=str(e)[:200])
        return rep
    except Exception as e:
        rep.update(error=str(e)[:200])
        return rep
    rep["status"] = r.status
    rep["headers"] = {k: r.headers.get(k) for k in ("Content-Type", "Content-Length", "Content-Encoding", "ETag", "Last-Modified", "Cache-Control")}
    rep["firstByteS"] = round(time.time() - t0, 1)
    raw = Counting(r)
    stream = io.BufferedReader(raw, 1 << 20)
    head = stream.peek(2)[:2]
    if head == b"\x1f\x8b":
        stream = gzip.GzipFile(fileobj=stream)
    ctype = (rep["headers"].get("Content-Type") or "").lower()
    if "html" in ctype:  # a folder listing: keep its links
        body = stream.read(200000).decode("utf-8", "replace")
        rep["links"] = sorted(set(re.findall(r'href="([^"#?]+)"', body)))[:200]
        rep["sample"] = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", body))[:1500]
        rep["bytes"] = raw.n
        return rep
    if "xml" not in ctype and not url.endswith(".xml") and head not in (b"<?", b"\x1f\x8b") and not head.startswith(b"<"):
        body = stream.read(4000)
        rep["sample"] = body[:1500].decode("utf-8", "replace")
        rep["bytes"] = raw.n
        return rep
    tags, status, pubs, brand_sites, ops = Counter(), Counter(), Counter(), Counter(), Counter()
    pub_time, sites = None, 0
    try:
        for ev, el in ET.iterparse(stream, events=("start", "end")):
            name = local(el.tag)
            if ev == "start":
                tags[name] += 1
                if name in ("payloadPublication", "publication"):
                    for k, v in el.attrib.items():
                        if local(k) == "type":
                            pubs[v] += 1
                continue
            if name == "publicationTime" and el.text and not pub_time:
                pub_time = el.text
            if name in ("status", "refillPointStatus", "openingStatus", "operationalStatus") and el.text:
                status[f"{name}={el.text.strip()}"] += 1
            if name in ("energyInfrastructureSite", "energyInfrastructureSiteStatus"):
                sites += 1
                text = " ".join(t.strip() for t in el.itertext() if t and t.strip())[:4000]
                for b, rx in BRANDS.items():
                    if rx.search(text):
                        brand_sites[b] += 1
                el.clear()
            if name in ("operator", "operatorName") and el.text:
                ops[el.text.strip()[:60]] += 1
    except ET.ParseError as e:
        rep["parseError"] = str(e)[:200]
    rep.update(bytes=raw.n, secs=round(time.time() - t0, 1), publicationTime=pub_time, sites=sites,
               publicationTypes=dict(pubs), topTags=dict(tags.most_common(40)), statusValues=dict(status.most_common(20)),
               brandSites=dict(brand_sites), topOperators=dict(ops.most_common(25)), cutAtMaxMb=raw.n > MAX_MB * 1e6)
    return rep


def main():
    report = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    report["datasets"] = ckan()
    urls = []
    for d in report["datasets"]:
        for x in d.get("resources", []):
            u = x.get("url") or ""
            if u.startswith("http") and u not in urls:
                urls.append(u)
    for g in [STATIC] + GUESSES:
        u = NAP + g
        if u not in urls:
            urls.append(u)
    report["scans"] = [scan(u) for u in urls[:14]]
    more = []
    for sc in report["scans"]:
        for l in sc.get("links") or []:
            u = urllib.parse.urljoin(sc["url"], l)
            if u.startswith(NAP + "/datex2/") and u not in urls and u not in more and u.rstrip("/") != sc["url"].rstrip("/"):
                more.append(u)
    report["followed"] = more[:30]
    report["scans"] += [scan(u) for u in more[:30]]
    dyn = [s for s in report["scans"] if s.get("statusValues") or any("Status" in t for t in (s.get("publicationTypes") or {}))]
    if dyn:
        time.sleep(70)
        report["again"] = []
        for s in dyn[:2]:
            s2 = scan(s["url"])
            report["again"].append({"url": s["url"], "publicationTime": [s.get("publicationTime"), s2.get("publicationTime")],
                                    "etag": [s.get("headers", {}).get("ETag"), s2.get("headers", {}).get("ETag")],
                                    "bytes": [s.get("bytes"), s2.get("bytes")]})
    text = json.dumps(report, indent=1, ensure_ascii=False)
    print(text)
    summ = os.environ.get("GITHUB_STEP_SUMMARY")
    if summ:
        with open(summ, "a") as f:
            f.write("```json\n" + text[:900000] + "\n```\n")


if __name__ == "__main__":
    main()
