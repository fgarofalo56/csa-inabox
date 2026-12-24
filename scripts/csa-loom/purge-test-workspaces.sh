#!/usr/bin/env bash
# purge-test-workspaces.sh (rel-T09c, reworked for #5611)
#
# Purge throwaway UAT / tutorial workspaces from a CSA Loom tenant, INCLUDING
# the Azure backends their items provisioned.
#
# HOW IT WORKS
#   1. SELECT: reads the Cosmos `workspaces` container cross-partition (UAT
#      creates workspaces under a synthetic automation OID, a partition the
#      owner-scoped UI cannot enumerate) and keeps workspaces whose name matches
#      --pattern AND that are at least --min-age-hours old (selection logic
#      lives in purge_select.py). A matching workspace with no readable
#      createdAt is NOT selected: its age is unknown, so it could belong to a
#      running suite. Each selected workspace is listed with its age and the
#      event hubs / Stream Analytics jobs a cascade would remove
#      (purge-inventory.mjs, read-only).
#   2. DELETE (--apply only): POSTs the selected ids to
#      /api/workspaces/bulk-delete with cascade=true through the console API
#      (purge-bulk-delete.mjs), so each item's Azure backend is torn down. The
#      previous version deleted Cosmos docs only and left the backends behind.
#
# SAFETY
#   - DRY-RUN IS THE DEFAULT. Nothing is deleted without --apply.
#   - Default pattern '^(uat-|tut-|supercharge-)'. Real workspace names do not
#     start with these prefixes; verify with a dry-run before widening.
#   - Default age bound 6h so a running suite's workspaces are never selected.
#   - Refuses to run without explicit Cosmos coordinates.
#
# AUTH
#   Reads: the current az login (needs a Cosmos data-plane READ role and Reader
#   on the subscriptions whose backends are listed). Needs az, node and a
#   python with the standard library only.
#   API delete (--apply): LOOM_URL, SESSION_SECRET and LOOM_AUTOMATION_OID,
#   where the OID is the console's LOOM_TENANT_ADMIN_OID (see
#   scripts/ci/resolve-automation-oid.mjs).
#
# USAGE
#   ./scripts/csa-loom/purge-test-workspaces.sh --account <cosmos-acct> [-g <rg>]   # dry-run
#   LOOM_URL=... SESSION_SECRET=... LOOM_AUTOMATION_OID=... \
#     ./scripts/csa-loom/purge-test-workspaces.sh --account <acct> --apply --yes
#
# ARGS / ENV
#   --cosmos-endpoint <url>   Cosmos endpoint (or LOOM_COSMOS_ENDPOINT).
#   --account <name>          Cosmos account; endpoint resolved via az.
#   --resource-group <rg>     RG for --account (or ADMIN_RG).
#   --subscription <sub>      Subscription for the az lookups.
#   --database <id>           Cosmos database (default 'loom' / LOOM_COSMOS_DATABASE).
#   --pattern <regex>         Name match (default '^(uat-|tut-|supercharge-)' / PURGE_PATTERN).
#   --min-age-hours <n>       Only workspaces at least this old (default 6 / PURGE_MIN_AGE_HOURS).
#   --apply                   Delete (default is dry-run).
#   --yes                     Skip the interactive confirmation on --apply.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COSMOS_ENDPOINT="${LOOM_COSMOS_ENDPOINT:-}"
ACCOUNT=""
RESOURCE_GROUP="${ADMIN_RG:-}"
SUBSCRIPTION=""
DATABASE="${LOOM_COSMOS_DATABASE:-loom}"
PATTERN="${PURGE_PATTERN:-^(uat-|tut-|supercharge-)}"
MIN_AGE_HOURS="${PURGE_MIN_AGE_HOURS:-6}"
APPLY="false"
ASSUME_YES="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cosmos-endpoint) COSMOS_ENDPOINT="$2"; shift 2;;
    --account) ACCOUNT="$2"; shift 2;;
    --resource-group|-g) RESOURCE_GROUP="$2"; shift 2;;
    --subscription) SUBSCRIPTION="$2"; shift 2;;
    --database) DATABASE="$2"; shift 2;;
    --pattern) PATTERN="$2"; shift 2;;
    --min-age-hours) MIN_AGE_HOURS="$2"; shift 2;;
    --apply) APPLY="true"; shift;;
    --yes|-y) ASSUME_YES="true"; shift;;
    -h|--help) sed -n '2,50p' "$0"; exit 0;;
    *) echo "Unknown arg: $1" >&2; exit 2;;
  esac
done

# An empty pattern matches EVERY workspace; an unanchored one matches mid-name.
if [[ -z "${PATTERN//[[:space:]]/}" ]]; then
  echo "ERROR: --pattern is empty or whitespace-only; that would match every workspace. Nothing was selected or deleted." >&2
  exit 2
fi
if [[ "$PATTERN" != ^* ]]; then
  echo "ERROR: --pattern '$PATTERN' is not anchored with '^'; refusing a mid-name match. Nothing was selected or deleted." >&2
  exit 2
fi

if ! [[ "$MIN_AGE_HOURS" =~ ^[0-9]+$ ]]; then
  echo "ERROR: --min-age-hours must be a non-negative integer, got '$MIN_AGE_HOURS'." >&2
  exit 2
fi

SUB_ARGS=()
[[ -n "$SUBSCRIPTION" ]] && SUB_ARGS=(--subscription "$SUBSCRIPTION")
ERR="$(mktemp)"

if [[ -z "$COSMOS_ENDPOINT" ]]; then
  if [[ -z "$ACCOUNT" ]]; then
    echo "ERROR: provide --cosmos-endpoint (or LOOM_COSMOS_ENDPOINT), or --account <cosmos-acct>." >&2
    echo "       Refusing to run without explicit Cosmos coordinates." >&2
    exit 2
  fi
  if [[ -z "$RESOURCE_GROUP" ]]; then
    if ! RESOURCE_GROUP=$(az cosmosdb list "${SUB_ARGS[@]}" \
        --query "[?name=='$ACCOUNT'].resourceGroup | [0]" -o tsv 2>"$ERR"); then
      echo "ERROR: 'az cosmosdb list' failed, so the resource group for '$ACCOUNT' is UNKNOWN. az stderr:" >&2
      cat "$ERR" >&2
      exit 2
    fi
  fi
  if [[ -z "$RESOURCE_GROUP" ]]; then
    echo "ERROR: no resource group was returned for account '$ACCOUNT'. Pass --resource-group <rg> (or set ADMIN_RG)." >&2
    exit 2
  fi
  if ! COSMOS_ENDPOINT=$(az cosmosdb show -n "$ACCOUNT" -g "$RESOURCE_GROUP" "${SUB_ARGS[@]}" \
      --query documentEndpoint -o tsv 2>"$ERR"); then
    echo "ERROR: 'az cosmosdb show' failed for '$ACCOUNT' in '$RESOURCE_GROUP'. az stderr:" >&2
    cat "$ERR" >&2
    exit 2
  fi
  if [[ -z "$COSMOS_ENDPOINT" ]]; then
    echo "ERROR: 'az cosmosdb show' returned no endpoint for '$ACCOUNT'." >&2
    exit 2
  fi
fi

echo "---------------------------------------------------------------------"
echo " CSA Loom - purge test/tutorial workspaces (cascade via console API)"
echo "   Endpoint : $COSMOS_ENDPOINT"
echo "   Database : $DATABASE"
echo "   Pattern  : $PATTERN"
echo "   Min age  : ${MIN_AGE_HOURS}h"
echo "   Mode     : $([[ "$APPLY" == "true" ]] && echo 'APPLY (cascade deletes)' || echo 'DRY-RUN (no deletes)')"
echo "---------------------------------------------------------------------"

if [[ "$APPLY" == "true" ]]; then
  for v in LOOM_URL SESSION_SECRET LOOM_AUTOMATION_OID; do
    if [[ -z "${!v:-}" ]]; then
      echo "ERROR: --apply deletes through the console API and needs $v (not set). Nothing was deleted." >&2
      exit 2
    fi
  done
  if [[ "$ASSUME_YES" != "true" ]]; then
    read -r -p "About to CASCADE-DELETE every workspace matching '$PATTERN' older than ${MIN_AGE_HOURS}h. Type 'purge' to continue: " reply
    if [[ "$reply" != "purge" ]]; then echo "Aborted."; exit 1; fi
  fi
fi

if command -v python3 >/dev/null; then PY=python3; else PY=python; fi
IDS_FILE="$(mktemp)"
WS_FILE="$(mktemp)"
export LOOM_COSMOS_DATABASE="$DATABASE"
node "$HERE/purge-inventory.mjs" snapshot --cosmos-endpoint "$COSMOS_ENDPOINT" --out "$WS_FILE"
export PATTERN MIN_AGE_HOURS IDS_FILE WS_FILE HERE
"$PY" - <<'PY'
import json, os, sys
sys.path.insert(0, os.environ["HERE"])
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
from purge_select import select

with open(os.environ["WS_FILE"], encoding="utf-8") as f:
    all_ws = json.load(f)
matched, young, no_ts = select(all_ws, os.environ["PATTERN"], int(os.environ["MIN_AGE_HOURS"]))
print(f"Workspaces total (all partitions): {len(all_ws)}")
print(f"Selected for purge               : {len(matched)}")
print(f"Matched but younger than the bound: {len(young)} (kept)")
print(f"Matched but no readable createdAt : {len(no_ts)} (kept, age unknown)")
with open(os.environ["IDS_FILE"], "w", encoding="utf-8") as f:
    f.write("".join(w["id"] + "\n" for w in matched))
PY

COUNT=$(wc -l < "$IDS_FILE" | tr -d ' ')
if [[ "$COUNT" == "0" ]]; then echo "Nothing to purge. Done."; exit 0; fi

# The preview is for the reader only: the ids deleted below come from IDS_FILE,
# which it never writes. An incomplete preview fails a dry-run; on --apply it is
# reported and the delete still follows the selection.
PREVIEW_RC=0
node "$HERE/purge-inventory.mjs" preview --cosmos-endpoint "$COSMOS_ENDPOINT" --ids-file "$IDS_FILE" || PREVIEW_RC=$?

if [[ "$APPLY" != "true" ]]; then
  echo "DRY-RUN complete - $COUNT workspace(s) would be cascade-deleted. Re-run with --apply to delete."
  exit "$PREVIEW_RC"
fi

node "$HERE/purge-bulk-delete.mjs" --ids-file "$IDS_FILE"
echo "Done."
