#!/usr/bin/env bash
# Run scripts/ci/probe-warehouse-areas.mjs in a throwaway Container App Job in the
# console's environment (the dedicated SQL endpoint is private), as the console's
# managed identity, using the console's own image.
#
# It starts only when the dedicated SQL pool reads Online, and it never resumes,
# pauses or resizes the pool. The job is deleted on every exit.
#
# env: BOUNDARY (Commercial | GCC-High)
#      ADMIN_RG          optional; discovered from the console app when empty
#      SECOND_IDENTITY_PREFIX  an existing identity used for the second-identity rows
#      CLEANUP_RUN_ID    optional; only remove the objects of that earlier run
#      JOB_NAME, POLLS, POLL_SECONDS, LOG_POLLS, LOG_POLL_SECONDS (optional)
#
# EXIT: 0 every check passed | 1 a check failed, objects were left, or the run
#       could not be set up | 2 something is unmeasured | 3 the pool is not Online
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BOUNDARY="${BOUNDARY:?set BOUNDARY to Commercial or GCC-High}"
APP="${APP:-loom-console}"
JOB_NAME="${JOB_NAME:-loom-whprobe}"
SECOND_IDENTITY_PREFIX="${SECOND_IDENTITY_PREFIX:-uami-loom-orchestrator-}"
CLEANUP_RUN_ID="${CLEANUP_RUN_ID:-}"
POLLS="${POLLS:-200}"
POLL_SECONDS="${POLL_SECONDS:-10}"
LOG_POLLS="${LOG_POLLS:-40}"
LOG_POLL_SECONDS="${LOG_POLL_SECONDS:-20}"

case "$BOUNDARY" in
  Commercial) WANT_CLOUD=AzureCloud ;;
  GCC-High) WANT_CLOUD=AzureUSGovernment ;;
  *) echo "::error::BOUNDARY must be Commercial or GCC-High."; exit 1 ;;
esac
if [ -n "$CLEANUP_RUN_ID" ] && ! printf '%s' "$CLEANUP_RUN_ID" | grep -qE '^[0-9a-f]{8}$'; then
  echo "::error::CLEANUP_RUN_ID must be 8 hex characters."; exit 1
fi

WORK="$(mktemp -d)"
JOB_TOUCHED=0
ADMIN_RG="${ADMIN_RG:-}"

# shellcheck disable=SC2329  # invoked by the EXIT trap below
cleanup() {
  local rc=$?
  if [ "$JOB_TOUCHED" = 1 ]; then
    if ! az containerapp job delete -n "$JOB_NAME" -g "$ADMIN_RG" --yes -o none 2>"$WORK/err"; then
      echo "::error::Could not delete job '$JOB_NAME': $(head -c 300 "$WORK/err")"
      [ "$rc" = 0 ] && rc=1
    fi
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

fail() { echo "::error::$1 Nothing was created."; exit 1; }
mask() { [ -n "${1:-}" ] && echo "::add-mask::$1"; return 0; }

cloud="$(az cloud show --query name -o tsv | tr -d '\r')" || fail "Could not read the active cloud."
[ "$cloud" = "$WANT_CLOUD" ] || fail "The active cloud is $cloud; boundary $BOUNDARY needs $WANT_CLOUD."

if [ -z "$ADMIN_RG" ]; then
  ADMIN_RG="$(az containerapp list --query "[?name=='$APP'].resourceGroup | [0]" -o tsv | tr -d '\r')" || fail "Could not list Container Apps."
  [ -n "$ADMIN_RG" ] || fail "No Container App named $APP is visible to this identity."
fi

az containerapp show -n "$APP" -g "$ADMIN_RG" -o json >"$WORK/app.json" || fail "Could not read $APP."
node "$HERE/warehouse-area-job.mjs" console "$WORK/app.json" >"$WORK/app.env" || fail "Could not take the job settings from $APP."
while IFS='=' read -r key value; do
  value="${value%$'\r'}"
  printf -v "$key" '%s' "$value"
  export "${key?}"
done <"$WORK/app.env"
mask "$CLIENT_ID"

# ── the pool must be Online. This script never changes its state. ──
az extension add --name resource-graph --upgrade --only-show-errors -o none || fail "Could not install the resource-graph extension."
ids="$(az graph query -q "resources | where type =~ 'microsoft.synapse/workspaces' and name =~ '$SYNAPSE_WORKSPACE' | project id" --query "data[].id" -o tsv | tr -d '\r')" \
  || fail "Could not query for the Synapse workspace."
[ "$(printf '%s\n' "$ids" | grep -c .)" = 1 ] || fail "Expected exactly one Synapse workspace with the console's workspace name."
mask "$(printf '%s' "$ids" | cut -d/ -f3)"
status="$(az rest --method get --url "$ids/sqlPools/$SYNAPSE_POOL?api-version=2021-06-01" --query properties.status -o tsv | tr -d '\r')" \
  || fail "Could not read the dedicated SQL pool state, so it is not known to be Online."
if [ "$status" != "Online" ]; then
  echo "::error::Not started: the dedicated SQL pool reads '${status:-<empty>}', not Online. This probe never resumes it. Resume the pool (or the estate), wait for Online, then run again. Nothing was created."
  exit 3
fi

LOCATION="$(az containerapp env show --ids "$ENVIRONMENT_ID" --query location -o tsv | tr -d '\r')" || fail "Could not read the Container Apps environment."
law="$(az containerapp env show --ids "$ENVIRONMENT_ID" --query properties.appLogsConfiguration.logAnalyticsConfiguration.customerId -o tsv | tr -d '\r')" \
  || fail "Could not read the environment's log settings."
[ -n "$law" ] && [ "$law" != "None" ] || fail "The environment has no Log Analytics workspace, so the result could not be read back."
mask "$law"
az extension add --name log-analytics --upgrade --only-show-errors -o none || fail "Could not install the log-analytics extension."

# An identity that already exists. None is created; without one the rows are UNMEASURED.
SECOND_IDENTITY_ID=""
SECOND_CLIENT_ID=""
if second="$(az identity list -g "$ADMIN_RG" --query "[?starts_with(name,'$SECOND_IDENTITY_PREFIX')].[id,clientId] | [0]" -o tsv)"; then
  second="$(printf '%s' "$second" | tr -d '\r' | tr '\n' '\t')"
  SECOND_IDENTITY_ID="$(printf '%s' "$second" | cut -f1)"
  SECOND_CLIENT_ID="$(printf '%s' "$second" | cut -f2)"
  mask "$SECOND_CLIENT_ID"
else
  echo "::warning::Could not list identities; the second-identity rows will be UNMEASURED."
fi

if [ -n "$CLEANUP_RUN_ID" ]; then
  PROBE_RUN_ID="$CLEANUP_RUN_ID"; PROBE_MODE=cleanup
else
  PROBE_RUN_ID="$(node -e 'console.log(require("node:crypto").randomBytes(4).toString("hex"))')"; PROBE_MODE=probe
fi
export BOUNDARY LOCATION SECOND_IDENTITY_ID SECOND_CLIENT_ID PROBE_RUN_ID PROBE_MODE
echo "boundary=$BOUNDARY run=$PROBE_RUN_ID mode=$PROBE_MODE pool=Online"
echo "If this run is cut short, remove its objects with cleanup_run_id=$PROBE_RUN_ID."

node "$HERE/warehouse-area-job.mjs" spec "$WORK/job.json" || fail "Could not write the job spec."
spec="$(cygpath -w "$WORK/job.json" 2>/dev/null || echo "$WORK/job.json")"
# From here a job may exist, so the EXIT trap deletes it.
JOB_TOUCHED=1
az containerapp job create -n "$JOB_NAME" -g "$ADMIN_RG" --yaml "$spec" -o none || { echo "::error::Could not create job '$JOB_NAME'."; exit 1; }
execution="$(az containerapp job start -n "$JOB_NAME" -g "$ADMIN_RG" --query name -o tsv | tr -d '\r')" || execution=""
[ -n "$execution" ] || { echo "::error::Job '$JOB_NAME' did not start."; exit 1; }

state=""
for i in $(seq 1 "$POLLS"); do
  state="$(az containerapp job execution show -n "$JOB_NAME" -g "$ADMIN_RG" --job-execution-name "$execution" --query properties.status -o tsv | tr -d '\r')" || state="unreadable"
  case "$state" in Succeeded | Failed | Degraded | Stopped | Cancelled) break ;; esac
  sleep "$POLL_SECONDS"
done
echo "job execution state: ${state:-none} (the verdict comes from the probe's own lines, not from this)"

# The replica is gone by now, so the lines are read from Log Analytics, which lags.
query="union isfuzzy=true ContainerAppConsoleLogs_CL, ContainerAppConsoleLogs | extend Line = coalesce(tostring(column_ifexists('Log_s', '')), tostring(column_ifexists('Log', ''))) | where Line startswith 'LOOMPROBE|$PROBE_RUN_ID|' | project Line"
rc=3
for i in $(seq 1 "$LOG_POLLS"); do
  if az monitor log-analytics query -w "$law" --analytics-query "$query" --query "[].Line" -o tsv >"$WORK/lines" 2>"$WORK/err"; then
    node "$HERE/warehouse-area-job.mjs" result "$WORK/lines" "$PROBE_RUN_ID" >"$WORK/report"
    rc=$?
    [ "$rc" != 3 ] && break
  else
    echo "log query not ready ($i/$LOG_POLLS): $(head -c 200 "$WORK/err" | tr '\n' ' ')"
  fi
  sleep "$LOG_POLL_SECONDS"
done

if [ "$rc" = 3 ]; then
  echo "::error::UNMEASURED: no complete result for run $PROBE_RUN_ID was read back. Objects may remain in the pool; run again with cleanup_run_id=$PROBE_RUN_ID."
  grep -c . "$WORK/lines" 2>/dev/null | sed 's/^/lines read: /'
  exit 2
fi
cat "$WORK/report"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  { echo "### Warehouse area probe ($BOUNDARY), exit $rc"; echo; echo '```'; cat "$WORK/report"; echo '```'; } >>"$GITHUB_STEP_SUMMARY"
fi
exit "$rc"
