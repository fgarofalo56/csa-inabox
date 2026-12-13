#!/usr/bin/env bash
# shared-by-default-inventory.sh — READ-ONLY inventory of the per-item Azure
# objects that the shared-by-default model (#5614, docs/fiab/adr/0013) replaces.
#
# WHY
# ---
# Three provisioners met auto-bind-by-default.md by creating one Azure object per
# Loom item: an Event Hub per eventstream (a Standard namespace holds at most 10
# hubs), an ADX database per KQL database (LD-10 locks one database per DLZ), and
# a rewrite of the shared Synapse Spark pool spec per Spark environment publish.
# Before the migration this script measures how far each estate has drifted:
# which hubs / databases are per-item, which namespaces are near the hub cap, and
# which Spark pools carry pool-level libraries or Spark properties.
#
# WHAT IT REPORTS (for one subscription)
#   1. Event Hubs: per namespace the hub count (CAP BREACH at >= 9 hubs on a
#      Basic/Standard namespace, which allows 10), per hub the consumer-group
#      count (includes $Default), and each hub classified:
#        platform        loom-telemetry (landing-zone/eventhubs.bicep
#                        telemetryHubName default; admin-plane/main.bicep
#                        loomEventHubBusinessHub default)
#        platform-lhds   lhds-outbox, lhds-changefeed (health/eventing.bicep
#                        eventHubs default)
#        lhds-tenant     eh-t-<slug> (health/tenant.bicep, one per LHDS tenant)
#        workspace       loom-ws-* (the future shared per-workspace hub, ADR 0013)
#        per-item        anything else, including *-out destination hubs
#        non-loom        any hub in a namespace Loom does not name
#                        (evhns-loom-* from landing-zone/eventhubs.bicep,
#                        evh-lhds-* from health/eventing.bicep). A hub there
#                        was not made by a Loom item, so calling it per-item
#                        would be a claim this script cannot back.
#   2. ADX: per cluster the state (Running/Stopped/...) and database count; each
#      database classified shared (loomdb_default, loomdb-default,
#      loomdb_workspace_monitor, ^loomdb_[a-z0-9_]+$ per-DLZ) or per-item.
#      Databases are listed through ARM. MEASURED 2026-12-10: ARM REFUSES the
#      database list on a Stopped cluster ("Cannot fetch databases while
#      resource is in state 'Stopped'"), so on a paused estate the count is
#      reported UNREAD with that reason. A full read needs the cluster running;
#      this script will not start it.
#   3. Synapse: per workspace, per Spark pool, whether libraryRequirements,
#      sparkConfigProperties and customLibraries are present, and
#      sessionLevelPackagesEnabled.
#   4. A SUMMARY with totals and a UTC timestamp.
#   5. With --report-legacy, a LEGACY section: the per-item eventstream hubs
#      (transport, and `-out` sink hubs) and the per-item ADX databases that
#      match the pre-#5614 naming, listed as DELETION CANDIDATES with counts,
#      the subscription and a timestamp. This is a LIST, not an action: the
#      script never removes anything, and a removal needs an operator-approved
#      list (docs/fiab/shared-by-default-migration.md, "Deletion mechanism").
#      Candidates are matched on NAME SHAPE only (this script reads ARM, not the
#      item receipts), so each one must be checked against its item before it is
#      approved. A Stopped ADX cluster's databases are reported "unread", never
#      as zero.
#      ADX candidates are listed only for Loom clusters (name adx-csa-loom-*, the
#      admin-plane/adx-cluster.bicep default; add an explicitly named one with
#      --loom-adx-cluster <name>). Other clusters are counted as "not Loom,
#      skipped" and their databases are never listed (brownfield safety).
#      A per-item name can be a legacy item OR a post-#5614 Dedicated opt-in;
#      both have the same shape, so the section is titled accordingly.
#      If the subscription-level namespace or cluster list fails, the matching
#      counts are UNREAD (null), never 0.
#      ADX databases named loomws_* are the SHARED workspace databases (#5614)
#      and are classed "workspace", never listed as candidates.
#
# READ-ONLY SELF-CHECK
# --------------------
# Every Azure call goes through `az account show`, `az cloud show`, or
# `az rest --method get`. Prove it with:
#
#   grep -nE "\b(create|update|delete|set|start|stop|purge|add|remove)\b|--method +(put|patch|post|delete)" \
#     scripts/csa-loom/shared-by-default-inventory.sh
#
# The only hits must be comments/help text and the shell's own `set -euo
# pipefail` builtin — never an az verb. And:
#
#   grep -nE "az +[a-z]" scripts/csa-loom/shared-by-default-inventory.sh | grep -vE "az (account|cloud) show|az rest --method get"
#
# must print only comment lines, the `for bin in az jq` presence check, and the
# "az exited non-zero" message string — no az invocation.
#
# TRUE ERRORS (deploy-integrity.md R7)
# ------------------------------------
# A read that fails prints "could not read <thing>: <reason>" and the script
# continues. A count it failed to read is reported as UNREAD, never as 0, and the
# summary says how many reads failed. stderr is captured to a file and quoted,
# never discarded.
#
# The script never changes the az default subscription: every call is scoped by
# URL (`az rest`) or by `--subscription`.
#
# Usage:
#   shared-by-default-inventory.sh --subscription "Limitlessdata - DMLZ"
#   shared-by-default-inventory.sh --subscription <sub-id> --json > inventory.json
#   shared-by-default-inventory.sh --subscription <sub-id> --report-legacy
#   shared-by-default-inventory.sh --subscription <sub-id> --report-legacy --loom-adx-cluster <explicit-name>
#
# Exit: 0 every read succeeded · 2 usage · 1 the subscription itself could not be
#       read · 4 the report is complete but at least one read failed (each one is
#       named in the output).
set -euo pipefail

SUBSCRIPTION=""
JSON=0
REPORT_LEGACY=0
LOOM_ADX_EXTRA=""

usage() {
  sed -n '2,/^set -euo pipefail/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --subscription) SUBSCRIPTION="${2:-}"; shift 2 ;;
    --json)         JSON=1; shift ;;
    --report-legacy) REPORT_LEGACY=1; shift ;;
    --loom-adx-cluster) LOOM_ADX_EXTRA="${LOOM_ADX_EXTRA:+$LOOM_ADX_EXTRA,}${2:-}"; shift 2 ;;
    -h|--help)      usage; exit 0 ;;
    *) echo "unknown arg: $1 (see --help)" >&2; exit 2 ;;
  esac
done

if [ -z "$SUBSCRIPTION" ]; then
  echo "error: --subscription <name-or-id> is required (see --help)" >&2
  exit 2
fi

for bin in az jq; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "error: $bin is not installed; this inventory cannot run without it" >&2
    exit 1
  fi
done

TMPD="$(mktemp -d)"
trap 'rm -rf "$TMPD"' EXIT
ERRF="$TMPD/stderr"

# First three non-blank stderr lines of the last failed az call, on one line.
reason() {
  local r
  r="$(tr -d '\r' <"$ERRF" | grep -v '^[[:space:]]*$' | head -n 3 | tr '\n' ' ' || true)"
  printf '%s' "${r:-az exited non-zero with no stderr}"
}

READ_FAILURES=0
# Failures are written to stderr immediately (so a human sees them as they
# happen) and recorded in the report.
fail_read() { # fail_read <thing> <reason>
  READ_FAILURES=$((READ_FAILURES + 1))
  echo "could not read $1: $2" >&2
}

# ── Subscription + ARM endpoint (both read-only `show`) ─────────────────────
if ! SUB_JSON="$(az account show --subscription "$SUBSCRIPTION" --only-show-errors -o json 2>"$ERRF")"; then
  echo "could not read subscription '$SUBSCRIPTION': $(reason)" >&2
  exit 1
fi
SUB_ID="$(jq -r '.id' <<<"$SUB_JSON" | tr -d '\r')"
SUB_NAME="$(jq -r '.name' <<<"$SUB_JSON" | tr -d '\r')"
# Taken from the active cloud, so the same script reads Gov ARM in a Gov shell.
if ! ARM="$(az cloud show --query endpoints.resourceManager --only-show-errors -o json 2>"$ERRF")"; then
  echo "could not read the active cloud's ARM endpoint: $(reason)" >&2
  exit 1
fi
ARM="$(jq -r '.' <<<"$ARM" | tr -d '\r')"
ARM="${ARM%/}"

# GET every page of an ARM collection; prints one JSON array of .value items.
# A failed page fails the whole read — a partial list is never passed off as the
# full one.
arm_list() { # arm_list <path-with-api-version>
  local url="$ARM$1" acc='[]' page
  while [ -n "$url" ]; do
    # </dev/null: az must never consume the stdin of a calling `while read` loop.
    page="$(az rest --method get --url "$url" --only-show-errors -o json 2>"$ERRF" </dev/null)" || return 1
    # arm_list runs inside `if` conditions, where `set -e` is off: a non-JSON
    # body must fail the read (UNREAD), never fold into an empty list (a false 0).
    acc="$(jq -c --argjson a "$acc" '$a + (.value // [])' <<<"$page" 2>>"$ERRF")" || { echo "response was not JSON" >>"$ERRF"; return 1; }
    url="$(jq -r '.nextLink // empty' <<<"$page" 2>>"$ERRF")" || { echo "response was not JSON" >>"$ERRF"; return 1; }
    url="$(tr -d '\r' <<<"$url")"
  done
  printf '%s' "$acc"
}

# Resource group from an ARM id.
rg_of() { sed -E 's#.*/resourceGroups/([^/]+)/.*#\1#I' <<<"$1"; }

EH_API="api-version=2024-01-01"
KUSTO_API="api-version=2023-08-15"
SYN_API="api-version=2021-06-01"

# ── 1. Event Hubs ────────────────────────────────────────────────────────────
EH_OUT="$TMPD/eh.jsonl"; : >"$EH_OUT"
EH_ERR=""
if NS_LIST="$(arm_list "/subscriptions/$SUB_ID/providers/Microsoft.EventHub/namespaces?$EH_API")"; then
  while IFS=$'\t' read -r ns_id ns_name ns_sku; do
    [ -n "$ns_id" ] || continue
    ns_rg="$(rg_of "$ns_id")"
    hubs_file="$TMPD/hubs.jsonl"; : >"$hubs_file"
    hub_err=null
    if HUB_LIST="$(arm_list "$ns_id/eventhubs?$EH_API")"; then
      while IFS= read -r hub; do
        [ -n "$hub" ] || continue
        if CG_LIST="$(arm_list "$ns_id/eventhubs/$hub/consumergroups?$EH_API")"; then
          jq -cn --arg h "$hub" --argjson cg "$CG_LIST" \
            '{name: $h, consumerGroups: ($cg | length), consumerGroupError: null}' >>"$hubs_file"
        else
          r="$(reason)"
          fail_read "consumer groups of hub $ns_name/$hub" "$r"
          jq -cn --arg h "$hub" --arg r "$r" \
            '{name: $h, consumerGroups: null, consumerGroupError: $r}' >>"$hubs_file"
        fi
      done < <(jq -r '.[].name' <<<"$HUB_LIST" | tr -d '\r')
    else
      r="$(reason)"
      fail_read "event hubs of namespace $ns_name" "$r"
      hub_err="$(jq -cn --arg r "$r" '$r')"
    fi
    jq -cs --arg n "$ns_name" --arg rg "$ns_rg" --arg sku "$ns_sku" --argjson herr "$hub_err" '
      def hubclass:
        if . == "loom-telemetry" then "platform"
        elif . == "lhds-outbox" or . == "lhds-changefeed" then "platform-lhds"
        elif startswith("eh-t-") then "lhds-tenant"
        elif startswith("loom-ws-") then "workspace"
        else "per-item" end;
      ($n | startswith("evhns-loom-") or startswith("evh-lhds-")) as $loomns |
      {name: $n, resourceGroup: $rg, sku: $sku,
       hubError: $herr,
       hubCount: (if $herr == null then length else null end),
       hubCap: (if ($sku == "Basic" or $sku == "Standard") then 10 else null end),
       capBreach: ($herr == null and ($sku == "Basic" or $sku == "Standard") and length >= 9),
       hubs: map(. + {class: (if $loomns then (.name | hubclass) else "non-loom" end)})}' "$hubs_file" >>"$EH_OUT"
  done < <(jq -r '.[] | [.id, .name, (.sku.tier // .sku.name // "unknown")] | @tsv' <<<"$NS_LIST" | tr -d '\r')
else
  EH_ERR="$(reason)"
  fail_read "Event Hubs namespaces in subscription $SUB_NAME" "$EH_ERR"
fi

# ── 2. ADX ───────────────────────────────────────────────────────────────────
ADX_OUT="$TMPD/adx.jsonl"; : >"$ADX_OUT"
ADX_ERR=""
if CL_LIST="$(arm_list "/subscriptions/$SUB_ID/providers/Microsoft.Kusto/clusters?$KUSTO_API")"; then
  while IFS=$'\t' read -r cl_id cl_name cl_state; do
    [ -n "$cl_id" ] || continue
    if DB_LIST="$(arm_list "$cl_id/databases?$KUSTO_API")"; then
      db_err=null
    else
      r="$(reason)"
      fail_read "databases of ADX cluster $cl_name" "$r"
      db_err="$(jq -cn --arg r "$r" '$r')"
      DB_LIST='[]'
    fi
    jq -cn --arg n "$cl_name" --arg rg "$(rg_of "$cl_id")" --arg st "$cl_state" \
      --arg extra "$LOOM_ADX_EXTRA" --argjson dberr "$db_err" --argjson dbs "$DB_LIST" '
      def dbclass:
        if test("^(loomdb_default|loomdb-default|loomdb_workspace_monitor)$")
           or test("^loomdb_[a-z0-9_]+$") then "shared"
        elif test("^loomws_") then "workspace"
        else "per-item" end;
      {name: $n, resourceGroup: $rg, state: $st, databaseError: $dberr,
       loom: (($n | startswith("adx-csa-loom-")) or (($extra | split(",")) | index($n) != null)),
       databaseCount: (if $dberr == null then ($dbs | length) else null end),
       databases: [$dbs[] | (.name | split("/") | last) as $d | {name: $d, class: ($d | dbclass)}]}' >>"$ADX_OUT"
  done < <(jq -r '.[] | [.id, .name, (.properties.state // "unknown")] | @tsv' <<<"$CL_LIST" | tr -d '\r')
else
  ADX_ERR="$(reason)"
  fail_read "ADX clusters in subscription $SUB_NAME" "$ADX_ERR"
fi

# ── 3. Synapse Spark pools ───────────────────────────────────────────────────
SYN_OUT="$TMPD/syn.jsonl"; : >"$SYN_OUT"
SYN_ERR=""
if WS_LIST="$(arm_list "/subscriptions/$SUB_ID/providers/Microsoft.Synapse/workspaces?$SYN_API")"; then
  while IFS=$'\t' read -r ws_id ws_name; do
    [ -n "$ws_id" ] || continue
    if POOL_LIST="$(arm_list "$ws_id/bigDataPools?$SYN_API")"; then
      pool_err=null
    else
      r="$(reason)"
      fail_read "Spark pools of Synapse workspace $ws_name" "$r"
      pool_err="$(jq -cn --arg r "$r" '$r')"
      POOL_LIST='[]'
    fi
    # "present" means the property is non-null AND carries content; a property
    # that exists with an empty body is reported as "empty", not as present.
    jq -cn --arg n "$ws_name" --arg rg "$(rg_of "$ws_id")" \
      --argjson perr "$pool_err" --argjson pools "$POOL_LIST" '
      def presence:
        if . == null then "absent"
        elif ((.content // "") | length) > 0 then "present"
        else "empty" end;
      {name: $n, resourceGroup: $rg, poolError: $perr,
       poolCount: (if $perr == null then ($pools | length) else null end),
       pools: [$pools[] | .properties as $p | {
         name: .name,
         libraryRequirements: ($p.libraryRequirements | presence),
         libraryRequirementsFile: ($p.libraryRequirements.filename // null),
         sparkConfigProperties: ($p.sparkConfigProperties | presence),
         customLibraries: (($p.customLibraries // []) | length),
         sessionLevelPackagesEnabled: ($p.sessionLevelPackagesEnabled // false)}]}' >>"$SYN_OUT"
  done < <(jq -r '.[] | [.id, .name] | @tsv' <<<"$WS_LIST" | tr -d '\r')
else
  SYN_ERR="$(reason)"
  fail_read "Synapse workspaces in subscription $SUB_NAME" "$SYN_ERR"
fi

# ── Assemble ─────────────────────────────────────────────────────────────────
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
REPORT="$(jq -n \
  --arg sub "$SUB_NAME" --arg ts "$TS" --argjson fails "$READ_FAILURES" \
  --argjson legacyOn "$REPORT_LEGACY" \
  --arg eherr "$EH_ERR" --arg adxerr "$ADX_ERR" --arg synerr "$SYN_ERR" \
  --slurpfile eh "$EH_OUT" --slurpfile adx "$ADX_OUT" --slurpfile syn "$SYN_OUT" '
  def nz: if . == "" then null else . end;
  def total(f): reduce (.[] | f // 0) as $x (0; . + $x);
  {subscription: $sub, timestampUtc: $ts, readFailures: $fails,
   eventHubs: {error: ($eherr | nz), namespaces: $eh},
   adx: {error: ($adxerr | nz), clusters: $adx},
   synapse: {error: ($synerr | nz), workspaces: $syn}}
  | .summary = {
      eventHubNamespaces: (if .eventHubs.error then null else (.eventHubs.namespaces | length) end),
      eventHubs: (.eventHubs.namespaces | total(.hubCount)),
      eventHubNamespacesUnread: ([.eventHubs.namespaces[] | select(.hubCount == null)] | length),
      perItemEventHubs: ([.eventHubs.namespaces[].hubs[] | select(.class == "per-item")] | length),
      capBreaches: [.eventHubs.namespaces[] | select(.capBreach) | .name],
      adxClusters: (if .adx.error then null else (.adx.clusters | length) end),
      adxClustersRunning: ([.adx.clusters[] | select(.state == "Running")] | length),
      adxClustersStopped: ([.adx.clusters[] | select(.state == "Stopped")] | length),
      adxDatabases: (.adx.clusters | total(.databaseCount)),
      adxClustersUnread: ([.adx.clusters[] | select(.databaseCount == null)] | length),
      sharedAdxDatabases: ([.adx.clusters[].databases[] | select(.class == "shared")] | length),
      workspaceAdxDatabases: ([.adx.clusters[].databases[] | select(.class == "workspace")] | length),
      perItemAdxDatabases: ([.adx.clusters[].databases[] | select(.class == "per-item")] | length),
      synapseWorkspaces: (if .synapse.error then null else (.synapse.workspaces | length) end),
      sparkPools: (.synapse.workspaces | total(.poolCount)),
      synapseWorkspacesUnread: ([.synapse.workspaces[] | select(.poolCount == null)] | length),
      sparkPoolsWithPoolLevelLibsOrConfig: ([.synapse.workspaces[].pools[]
        | select(.libraryRequirements == "present" or .sparkConfigProperties == "present" or .customLibraries > 0)] | length)
    }
  | if $legacyOn == 1 then .legacy = {
      note: "Deletion CANDIDATES by name shape only. Nothing here was changed, and none is approved: a removal needs an operator-approved list (docs/fiab/shared-by-default-migration.md).",
      eventstreamHubs: [.eventHubs.namespaces[] as $ns | $ns.hubs[]
        | select(.class == "per-item")
        | {namespace: $ns.name, hub: .name, kind: (if (.name | endswith("-out")) then "sink (-out)" else "transport" end), consumerGroups: .consumerGroups}],
      eventstreamNamespacesUnread: [.eventHubs.namespaces[] | select(.hubCount == null) | {namespace: .name, reason: .hubError}],
      eventHubsError: .eventHubs.error,
      adxError: .adx.error,
      adxDatabases: [.adx.clusters[] | select(.loom) as $c | $c.databases[]
        | select(.class == "per-item")
        | {cluster: $c.name, database: .name}],
      adxClustersUnread: [.adx.clusters[] | select(.loom and .databaseCount == null)
        | {cluster: .name, state: .state, reason: .databaseError}],
      adxClustersNotLoomSkipped: ([.adx.clusters[] | select(.loom | not)] | length)
    } | .legacy.counts = {
      eventstreamHubs: (if .legacy.eventHubsError then null else (.legacy.eventstreamHubs | length) end),
      eventstreamTransportHubs: (if .legacy.eventHubsError then null else ([.legacy.eventstreamHubs[] | select(.kind == "transport")] | length) end),
      eventstreamSinkHubs: (if .legacy.eventHubsError then null else ([.legacy.eventstreamHubs[] | select(.kind != "transport")] | length) end),
      adxDatabases: (if .legacy.adxError then null else (.legacy.adxDatabases | length) end),
      namespacesUnread: (if .legacy.eventHubsError then null else (.legacy.eventstreamNamespacesUnread | length) end),
      adxClustersUnread: (if .legacy.adxError then null else (.legacy.adxClustersUnread | length) end),
      adxClustersNotLoomSkipped: (if .legacy.adxError then null else .legacy.adxClustersNotLoomSkipped end)
    } else . end')"

if [ "$JSON" -eq 1 ]; then
  printf '%s\n' "$REPORT"
else
  jq -r '
    def n: if . == null then "UNREAD" else tostring end;
    def partial(k; what): if k > 0 then " + UNREAD in \(k) \(what)" else "" end;
    "shared-by-default inventory — subscription: \(.subscription)",
    "",
    "== Event Hubs namespaces",
    (if .eventHubs.error then "  could not read Event Hubs namespaces: \(.eventHubs.error)"
     elif (.eventHubs.namespaces | length) == 0 then "  (none in this subscription)"
     else empty end),
    (.eventHubs.namespaces[] |
      "  \(.name) [rg \(.resourceGroup), sku \(.sku)] hubs: \(.hubCount | n)\(if .hubCap then "/\(.hubCap)" else "" end)\(if .capBreach then "  CAP BREACH" else "" end)",
      (if .hubError then "    could not read event hubs: \(.hubError)" else empty end),
      (.hubs[] | "    - \(.name)  [\(.class)]  consumer groups: \(.consumerGroups | n)\(if .consumerGroupError then "  (could not read consumer groups: \(.consumerGroupError))" else "" end)")),
    "",
    "== ADX clusters",
    (if .adx.error then "  could not read ADX clusters: \(.adx.error)"
     elif (.adx.clusters | length) == 0 then "  (none in this subscription)"
     else empty end),
    (.adx.clusters[] |
      "  \(.name) [rg \(.resourceGroup)] state: \(.state)  databases: \(.databaseCount | n)",
      (if .databaseError then "    could not read databases: \(.databaseError)" else empty end),
      (.databases[] | "    - \(.name)  [\(.class)]")),
    "",
    "== Synapse Spark pools",
    (if .synapse.error then "  could not read Synapse workspaces: \(.synapse.error)"
     elif (.synapse.workspaces | length) == 0 then "  (none in this subscription)"
     else empty end),
    (.synapse.workspaces[] |
      "  \(.name) [rg \(.resourceGroup)] spark pools: \(.poolCount | n)",
      (if .poolError then "    could not read Spark pools: \(.poolError)" else empty end),
      (.pools[] | "    - \(.name)  libraryRequirements: \(.libraryRequirements)\(if .libraryRequirementsFile then " (\(.libraryRequirementsFile))" else "" end)  sparkConfigProperties: \(.sparkConfigProperties)  customLibraries: \(.customLibraries)  sessionLevelPackagesEnabled: \(.sessionLevelPackagesEnabled)")),
    "",
    "== SUMMARY",
    (.summary as $s |
      "  Event Hubs: namespaces \($s.eventHubNamespaces | n), hubs \($s.eventHubs)\(partial($s.eventHubNamespacesUnread; "namespace(s)")) (\($s.perItemEventHubs) per-item), cap breaches: \(if ($s.capBreaches | length) == 0 then "none" else ($s.capBreaches | join(", ")) end)",
      "  ADX: clusters \($s.adxClusters | n) (\($s.adxClustersRunning) Running, \($s.adxClustersStopped) Stopped), databases \($s.adxDatabases)\(partial($s.adxClustersUnread; "cluster(s)")) (\($s.sharedAdxDatabases) shared, \($s.workspaceAdxDatabases) workspace, \($s.perItemAdxDatabases) per-item)",
      "  Synapse: workspaces \($s.synapseWorkspaces | n), Spark pools \($s.sparkPools)\(partial($s.synapseWorkspacesUnread; "workspace(s)")) (\($s.sparkPoolsWithPoolLevelLibsOrConfig) with pool-level libraries/config)"),
    "  reads failed: \(.readFailures)\(if .readFailures > 0 then " — totals above count only what was read; each failure is named above" else "" end)",
    "  timestamp (UTC): \(.timestampUtc)",
    (if .legacy then
      "",
      "== PER-ITEM backing (legacy or dedicated opt-in) — DELETION CANDIDATES require an operator-approved list (#5614) — subscription: \(.subscription), \(.timestampUtc)",
      "  This is a list. Nothing was changed and nothing is approved: a removal needs an operator-approved list.",
      "  Candidates are matched on name shape only. A post-#5614 Dedicated opt-in has the same name shape as a legacy item, so check each against its item receipt before approving it.",
      (if .legacy.eventHubsError then "  eventstream hubs: UNREAD (\(.legacy.eventHubsError)); the subscription-level namespace list could not be read, so there is no count" else empty end),
      (if .legacy.adxError then "  ADX databases: UNREAD (\(.legacy.adxError)); the subscription-level cluster list could not be read, so there is no count" else empty end),
      (.legacy.eventstreamHubs[] | "  eventstream hub  \(.namespace)/\(.hub)  [\(.kind)]  consumer groups: \(.consumerGroups | n)"),
      (.legacy.adxDatabases[] | "  ADX database     \(.cluster)/\(.database)"),
      (.legacy.eventstreamNamespacesUnread[] | "  eventstream hubs in namespace \(.namespace): unread (\(.reason))"),
      (.legacy.adxClustersUnread[] | "  ADX databases on cluster \(.cluster) (state \(.state)): unread (\(.reason)); a Stopped cluster cannot list databases, so this is not a zero"),
      (.legacy.counts as $c | "  counts: \(if $c.eventstreamHubs == null then "eventstream hubs UNREAD" else "\($c.eventstreamHubs) eventstream hubs (\($c.eventstreamTransportHubs) transport, \($c.eventstreamSinkHubs) -out)" end), \(if $c.adxDatabases == null then "ADX databases UNREAD" else "\($c.adxDatabases) ADX databases" end); unread: \($c.namespacesUnread | n) namespace(s), \($c.adxClustersUnread | n) ADX cluster(s); \($c.adxClustersNotLoomSkipped | n) ADX cluster(s) not Loom, skipped")
    else empty end)
  ' <<<"$REPORT" | tr -d '\r'
fi

if [ "$READ_FAILURES" -gt 0 ]; then
  exit 4
fi
exit 0
