#!/usr/bin/env python3
"""Pure helpers for the spark-id W00 Gov probe (.github/workflows/spark-id-w00-gov-probe.yml).

Everything with a decision in it lives here so tests/scripts/test_sparkid_w0_helpers.py can
break it. The shell driver (w0-gov-probe.sh) only calls these.

  claims <field>                          read a JWT on stdin, print one claim (no verification: we only
                                          read what Entra issued to us, we never trust it for access)
  condition --container C --roots a,b [--shape final|compact|design] [--no-move]
  roots --count N [--prefix lakehouses/ws-]   deterministic root names, 22 chars at the default prefix
  length                                  stdin -> character count (ARM limit is characters)
  cost --nodes N --vcores V --hours H     worst-case spend estimate; exit 1 above the cap
  rg-guard NAME                           exit 0 only for the literal sandbox RG name
"""

from __future__ import annotations

import argparse
import base64
import json
import sys

SANDBOX_RG = "rg-sparkid-w0-sandbox-usgv"  # the ONLY resource group this probe may create or delete
SANDBOX_PURPOSE_TAG = "spark-id-W00"

# Cost shape (operator decision 2026-12-20: default Gov sub, cap USD 25).
CAP_USD = 25.0
# ASSUMPTION, not a Gov price read: Synapse Spark is billed per vCore-hour; Commercial list is about
# 0.14. 0.30 is roughly double that so a Gov premium cannot make the estimate low. Re-measure from
# Cost Management (it lags about a day) and correct this number if a run shows otherwise.
ASSUMED_USD_PER_VCORE_HOUR = 0.30
FIXED_OTHER_USD = 1.0  # storage, transactions, federated token calls: pennies; 1.0 is headroom
POOL_NODES = 3  # Synapse minimum for a Spark pool
POOL_NODE_SIZE = "Small"
POOL_NODE_VCORES = 4  # "Small"
JOB_HOURS = 2.0  # the probe job timeout-minutes (120); a test ties the two together

ARM_CONDITION_MAX = 8192  # measured on Commercial: ARM error "Condition length cannot exceed '8192'"

_A = "Microsoft.Storage/storageAccounts/blobServices/containers/blobs"
_C = "Microsoft.Storage/storageAccounts/blobServices/containers"


def cost_estimate(nodes: int, vcores: int, hours: float) -> float:
    return round(nodes * vcores * hours * ASSUMED_USD_PER_VCORE_HOUR + FIXED_OTHER_USD, 2)


def jwt_claims(token: str) -> dict:
    parts = token.strip().split(".")
    if len(parts) != 3:
        raise ValueError(f"not a JWT: expected 3 dot-separated parts, got {len(parts)}")
    pad = parts[1] + "=" * (-len(parts[1]) % 4)
    return json.loads(base64.urlsafe_b64decode(pad))


def _path_clause(container: str, roots: list[str], kind: str, attr: str) -> str:
    """Container equals AND (path equals root OR path startswith 'root/'), for @Resource path or @Request prefix."""
    ref = f"@{attr}[{_A}:{'path' if attr == 'Resource' else 'prefix'}]"
    if kind == "compact":
        exact = "{" + ",".join(f"'{r}'" for r in roots) + "}"
        terms = [f"{ref} ForAnyOfAnyValues:StringEquals {exact}"]
        terms += [f"{ref} StringStartsWith '{r}/'" for r in roots]
    else:  # design: two clauses per root
        terms = []
        for r in roots:
            terms.append(f"{ref} StringEquals '{r}'")
            terms.append(f"{ref} StringStartsWith '{r}/'")
    return f"(@Resource[{_C}:name] StringEquals '{container}' AND ({' OR '.join(terms)}))"


def condition(container: str, roots: list[str], shape: str = "final", no_move: bool = False) -> str:
    """The ABAC condition measured on Commercial (spark-identity-w0.md, "The ABAC condition that worked").

    shape 'final'  : design's two-clauses-per-root form with the Blob.List guard (Commercial: 25,766 chars at 50 roots)
    shape 'design' : alias of 'final' (kept so M4 names the shape it measures)
    shape 'compact': list-valued exact match + one StartsWith per root (Commercial: fits 23 roots of 22 chars)
    no_move        : drop the move/action exclusion (the mutation arm of measurement 5)
    """
    if not roots:
        raise ValueError("roots must not be empty")
    kind = "compact" if shape == "compact" else "design"
    excl = [
        f"!(ActionMatches{{'{_A}/read'}} AND !(SubOperationMatches{{'Blob.List'}}))",
        f"!(ActionMatches{{'{_A}/write'}})",
        f"!(ActionMatches{{'{_A}/add/action'}})",
        f"!(ActionMatches{{'{_A}/delete'}})",
    ]
    if not no_move:
        excl.append(f"!(ActionMatches{{'{_A}/move/action'}})")
    first = f"(({' AND '.join(excl)}) OR {_path_clause(container, roots, kind, 'Resource')})"
    second = f"(!(SubOperationMatches{{'Blob.List'}}) OR {_path_clause(container, roots, kind, 'Request')})"
    return f"{first} AND {second}"


def make_roots(count: int, prefix: str = "lakehouses/ws-") -> list[str]:
    # "lakehouses/ws-0001--lh" is 22 characters, the Commercial measurement's root length.
    return [f"{prefix}{i:04d}--lh" for i in range(1, count + 1)]


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("claims")
    c.add_argument("field")
    k = sub.add_parser("condition")
    k.add_argument("--container", required=True)
    k.add_argument("--roots", required=True)
    k.add_argument("--shape", default="final", choices=["final", "design", "compact"])
    k.add_argument("--no-move", action="store_true")
    r = sub.add_parser("roots")
    r.add_argument("--count", type=int, required=True)
    r.add_argument("--prefix", default="lakehouses/ws-")
    sub.add_parser("length")
    t = sub.add_parser("cost")
    t.add_argument("--pinned", action="store_true", help="use POOL_NODES, POOL_NODE_VCORES, JOB_HOURS")
    t.add_argument("--nodes", type=int)
    t.add_argument("--vcores", type=int)
    t.add_argument("--hours", type=float)
    ps = sub.add_parser("pool-shape")
    ps.add_argument("field", choices=["size", "count"])
    g = sub.add_parser("rg-guard")
    g.add_argument("name")
    a = ap.parse_args(argv)

    if a.cmd == "claims":
        try:
            v = jwt_claims(sys.stdin.read()).get(a.field)
        except ValueError as e:
            print(f"claims: {e}", file=sys.stderr)
            return 2
        if v is None:
            print(f"claims: token has no '{a.field}' claim", file=sys.stderr)
            return 2
        print(v)
        return 0
    if a.cmd == "condition":
        print(condition(a.container, a.roots.split(","), a.shape, a.no_move))
        return 0
    if a.cmd == "roots":
        print(",".join(make_roots(a.count, a.prefix)))
        return 0
    if a.cmd == "length":
        print(len(sys.stdin.read().rstrip("\n")))
        return 0
    if a.cmd == "cost":
        if a.pinned:
            est = cost_estimate(POOL_NODES, POOL_NODE_VCORES, JOB_HOURS)
        elif a.nodes is None or a.vcores is None or a.hours is None:
            print("cost: give --pinned or all of --nodes --vcores --hours", file=sys.stderr)
            return 2
        else:
            est = cost_estimate(a.nodes, a.vcores, a.hours)
        print(f"{est:.2f}")
        if est > CAP_USD:
            print(f"cost: estimate USD {est:.2f} exceeds the cap USD {CAP_USD:.2f}", file=sys.stderr)
            return 1
        return 0
    if a.cmd == "pool-shape":
        print(POOL_NODE_SIZE if a.field == "size" else POOL_NODES)
        return 0
    if a.cmd == "rg-guard":
        if a.name != SANDBOX_RG:
            print(f"rg-guard: refusing resource group '{a.name}': only '{SANDBOX_RG}' may be touched", file=sys.stderr)
            return 1
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
