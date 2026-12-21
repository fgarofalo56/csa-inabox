#!/usr/bin/env python
"""Seed (and validate) the API Gateway Plane model price list.

    python scripts/csa-loom/price-seed.py [--date YYYY-MM-DD] [--cache DIR] [--out PATH]
    python scripts/csa-loom/price-seed.py --check [--file PATH]

Source: the public Azure Retail Prices API (https://prices.azure.com/api/retail/prices,
unauthenticated, documented at
https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices).
Rows are looked up by EXACT meterName (the API has no vendor-neutral model field, and the
free-text meter names are why a curated list is used instead of a crawl). A meter that is not
found is an error (exit 2), never a silently dropped price.

Cloud handling: the seed carries AzureCloud (Commercial) rows only. Government prices differ and
the API's Government coverage is partial (W0 measurement), so Commercial prices are NEVER applied to
a Government endpoint; an admin records a Government price as a priceVersion in the Pricing page.

  --cache DIR  read/write raw API responses there; an existing cache file means no network call
               (offline reproduction, and a shield from the API's 429 rate limit).
  --date D     the "read date": stamped on the file, and only rows effective on or before it are used.
  --check      offline: validate the committed file (every price cites a listed source, numbers sane,
               dates real). Exit 1 on any finding.

Provenance: every row is attributed to the Retail Prices API. The Mosaic price list could not be
read in full when this was written (ADR-010 reading rule), so nothing was ported from it and no
MIT notice is owed for this file.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DEFAULT_FILE = REPO / "apps/fiab-console/lib/api-gateway/pricing/model-prices.json"
API = "https://prices.azure.com/api/retail/prices"
API_VERSION = "2023-01-01-preview"
SERVICE = "Foundry Models"
REGION = "eastus2"
SOURCE_ID = "azure-retail-prices"
CLOUD = "AzureCloud"

# (model, deploymentType, input meter, output meter or None) - prices are per 1K tokens in the API.
TOKEN_ROWS = [
    ("gpt-4o", "GlobalStandard", "gpt-4o-0806-Inp-glbl Tokens", "gpt-4o-0806-Outp-glbl Tokens"),
    ("gpt-4o", "Standard", "gpt-4o-0806-Inp-regnl Tokens", "gpt-4o-0806-Outp-regnl Tokens"),
    ("gpt-4o-mini", "GlobalStandard", "gpt-4o-mini-0718-Inp-glbl Tokens", "gpt-4o-mini-0718-Outp-glbl Tokens"),
    ("gpt-4o-mini", "Standard", "gpt-4o-mini-0718-Inp-regnl Tokens", "gpt-4o-mini-0718-Outp-regnl Tokens"),
    ("text-embedding-3-small", "GlobalStandard", "text-embedding-3-small-glbl Tokens", None),
    ("text-embedding-3-small", "Standard", "text-embedding-3-small-regional Tokens", None),
    ("text-embedding-3-large", "GlobalStandard", "text-embedding-3-large-glbl Tokens", None),
    ("text-embedding-3-large", "Standard", "text-embedding-3-large-regional Tokens", None),
]
# Provisioned throughput: one hourly price per PTU, any model.
PTU_ROWS = [
    ("GlobalProvisionedManaged", "Provisioned Managed Global Unit"),
    ("ProvisionedManaged", "Provisioned Managed Regional Unit"),
    ("DataZoneProvisionedManaged", "Provisioned Managed Data Zone Unit"),
]


def is_date(s: object) -> bool:
    if not isinstance(s, str) or len(s) != 10:
        return False
    try:
        dt.date.fromisoformat(s)
    except ValueError:
        return False
    return True


def fetch(meter: str, cache: Path | None) -> list[dict]:
    flt = (
        f"serviceName eq '{SERVICE}' and armRegionName eq '{REGION}' and priceType eq 'Consumption' "
        f"and meterName eq '{meter}'"
    )
    url = f"{API}?api-version={API_VERSION}&$filter={urllib.parse.quote(flt)}"
    cfile = cache / (hashlib.sha256(url.encode()).hexdigest()[:24] + ".json") if cache else None
    if cfile and cfile.exists():
        return json.loads(cfile.read_text(encoding="utf-8"))["Items"]
    items: list[dict] = []
    nxt: str | None = url
    while nxt:
        page: dict = {}
        for attempt in range(6):
            try:
                if not nxt.startswith("https://prices.azure.com/"):
                    raise SystemExit(f"error: refusing to follow a non-Retail-Prices URL: {nxt!r}")
                with urllib.request.urlopen(nxt, timeout=60) as r:  # nosec B310 - host pinned by the check above
                    page = json.load(r)
                break
            except urllib.error.HTTPError as e:
                if e.code != 429 or attempt == 5:
                    raise
                time.sleep(2**attempt * 2)
        items += page["Items"]
        nxt = page.get("NextPageLink")
    if cfile and cache:
        cache.mkdir(parents=True, exist_ok=True)
        cfile.write_text(json.dumps({"Items": items}), encoding="utf-8")
    time.sleep(0.5)
    return items


def latest(meter: str, read_date: str, cache: Path | None) -> dict:
    rows = [
        i
        for i in fetch(meter, cache)
        if i["meterName"] == meter
        and i["armRegionName"] == REGION
        and i["effectiveStartDate"][:10] <= read_date
        and i["currencyCode"] == "USD"
    ]
    if not rows:
        raise SystemExit(f"error: meter {meter!r} has no USD row in {REGION} effective on or before {read_date}")
    return max(rows, key=lambda i: i["effectiveStartDate"])


def per_1m(row: dict) -> float:
    if row["unitOfMeasure"] != "1K":
        raise SystemExit(
            f"error: meter {row['meterName']!r} is priced per {row['unitOfMeasure']!r}, expected 1K tokens"
        )
    return round(row["retailPrice"] * 1000, 6)


def build(read_date: str, cache: Path | None) -> dict:
    prices = []
    for model, dep, inp, out in TOKEN_ROWS:
        i = latest(inp, read_date, cache)
        o = latest(out, read_date, cache) if out else None
        eff = max(i["effectiveStartDate"][:10], o["effectiveStartDate"][:10]) if o else i["effectiveStartDate"][:10]
        prices.append(
            {
                "id": f"{CLOUD}:{model}:{dep}",
                "cloud": CLOUD,
                "model": model,
                "deploymentType": dep,
                "billing": "token",
                "inputPer1M": per_1m(i),
                "outputPer1M": per_1m(o) if o else None,
                "effectiveFrom": eff,
                "sourceId": SOURCE_ID,
                "meters": [m for m in (inp, out) if m],
            }
        )
    for dep, meter in PTU_ROWS:
        r = latest(meter, read_date, cache)
        if r["unitOfMeasure"] != "1/Hour":
            raise SystemExit(f"error: meter {meter!r} is priced per {r['unitOfMeasure']!r}, expected 1/Hour")
        prices.append(
            {
                "id": f"{CLOUD}:*:{dep}",
                "cloud": CLOUD,
                "model": "*",
                "deploymentType": dep,
                "billing": "ptu",
                "ptuPerHour": r["retailPrice"],
                "effectiveFrom": r["effectiveStartDate"][:10],
                "sourceId": SOURCE_ID,
                "meters": [meter],
            }
        )
    return {
        "$schema": "./model-prices.schema.json",
        "schemaVersion": 1,
        "currency": "USD",
        "readDate": read_date,
        "referenceRegion": REGION,
        "sources": [
            {
                "id": SOURCE_ID,
                "name": "Azure Retail Prices API",
                "url": "https://prices.azure.com/api/retail/prices",
                "docs": "https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices",
                "service": SERVICE,
                "readDate": read_date,
            }
        ],
        "prices": prices,
    }


def check(doc: dict) -> list[str]:
    errs: list[str] = []
    if doc.get("schemaVersion") != 1:
        errs.append("schemaVersion must be 1")
    if doc.get("currency") != "USD":
        errs.append("currency must be USD")
    if not is_date(doc.get("readDate")):
        errs.append("readDate must be YYYY-MM-DD")
    sources = {s.get("id"): s for s in doc.get("sources", [])}
    if not sources:
        errs.append("sources is empty")
    for sid, s in sources.items():
        if not s.get("url") or not is_date(s.get("readDate")):
            errs.append(f"source {sid!r} needs a url and a readDate")
    prices = doc.get("prices", [])
    if not prices:
        errs.append("prices is empty")
    seen: set[str] = set()
    for p in prices:
        pid = p.get("id", "<no id>")
        if pid in seen:
            errs.append(f"{pid}: duplicate id")
        seen.add(pid)
        if p.get("sourceId") not in sources:
            errs.append(f"{pid}: sourceId {p.get('sourceId')!r} is not a listed source")
        if not is_date(p.get("effectiveFrom")):
            errs.append(f"{pid}: effectiveFrom must be YYYY-MM-DD")
        for k in ("cloud", "model", "deploymentType"):
            if not p.get(k):
                errs.append(f"{pid}: {k} is required")
        if p.get("billing") == "token":
            if not isinstance(p.get("inputPer1M"), int | float) or p["inputPer1M"] <= 0:
                errs.append(f"{pid}: token price needs a positive inputPer1M")
            out = p.get("outputPer1M")
            if out is not None and (not isinstance(out, int | float) or out <= 0):
                errs.append(f"{pid}: outputPer1M must be positive or null")
        elif p.get("billing") == "ptu":
            if not isinstance(p.get("ptuPerHour"), int | float) or p["ptuPerHour"] <= 0:
                errs.append(f"{pid}: ptu price needs a positive ptuPerHour")
        else:
            errs.append(f"{pid}: billing must be 'token' or 'ptu'")
    return errs


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--cache", type=Path)
    ap.add_argument("--date", default=dt.datetime.now(dt.timezone.utc).date().isoformat())
    ap.add_argument("--out", "--file", dest="file", type=Path, default=DEFAULT_FILE)
    a = ap.parse_args()
    if not is_date(a.date):
        print("error: --date must be YYYY-MM-DD", file=sys.stderr)
        return 2
    if a.check:
        if not a.file.exists():
            print(f"error: {a.file} does not exist", file=sys.stderr)
            return 1
        errs = check(json.loads(a.file.read_text(encoding="utf-8")))
        for e in errs:
            print(f"price-seed --check: {e}", file=sys.stderr)
        if not errs:
            print(f"price-seed --check: OK ({a.file.name})")
        return 1 if errs else 0
    doc = build(a.date, a.cache)
    errs = check(doc)
    if errs:
        print("\n".join(errs), file=sys.stderr)
        return 1
    a.file.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote {len(doc['prices'])} prices to {a.file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
