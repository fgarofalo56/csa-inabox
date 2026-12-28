#!/usr/bin/env bash
# Count the materialized views, sources, sinks, tables and views saved (their names
# go to Log Analytics only, because this repository's Actions logs are public)
# in the live loom-risingwave app. Read only.
#
# The engine has internal ingress only, so this runs psql in a throwaway Container
# App Job in the same environment, with the engine app's own image, identity and
# Key Vault password reference, and reads the result back from Log Analytics. The
# job is deleted on every exit.
#
# env: BOUNDARY (Commercial | GCC-High | IL5)
#      ADMIN_RG  optional; discovered from the console app when empty
#      APP, JOB_NAME, POLLS, POLL_SECONDS, LOG_POLLS, LOG_POLL_SECONDS (optional)
#
# EXIT: 0 listed, or the estate has no such app | 1 the run could not be set up
#       2 UNKNOWN: the engine or its result could not be read. Never "no objects".
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
BOUNDARY="${BOUNDARY:?set BOUNDARY to Commercial, GCC-High or IL5}"
APP="${APP:-loom-risingwave}"
JOB_NAME="${JOB_NAME:-loom-rwlist}"
POLLS="${POLLS:-200}"
POLL_SECONDS="${POLL_SECONDS:-10}"
LOG_POLLS="${LOG_POLLS:-40}"
LOG_POLL_SECONDS="${LOG_POLL_SECONDS:-20}"

case "$BOUNDARY" in
  Commercial) WANT_CLOUD=AzureCloud ;;
  GCC-High | IL5) WANT_CLOUD=AzureUSGovernment ;;
  *) echo "::error::BOUNDARY must be Commercial, GCC-High or IL5."; exit 1 ;;
esac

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

fail() { echo "::error::$1 Nothing was listed: the saved objects are UNKNOWN."; exit 1; }
mask() { [ -n "${1:-}" ] && echo "::add-mask::$1"; return 0; }

cloud="$(az cloud show --query name -o tsv | tr -d '\r')" || fail "Could not read the active cloud."
[ "$cloud" = "$WANT_CLOUD" ] || fail "The active cloud is $cloud; boundary $BOUNDARY needs $WANT_CLOUD."

if [ -z "$ADMIN_RG" ]; then
  ADMIN_RG="$(az containerapp list --query "[?name=='loom-console'].resourceGroup | [0]" -o tsv | tr -d '\r')" || fail "Could not list Container Apps."
  [ -n "$ADMIN_RG" ] || fail "No Container App named loom-console is visible to this identity."
fi

# Absence is claimed only when the listing of that group succeeded and has no such app.
names="$(az containerapp list -g "$ADMIN_RG" --query "[].name" -o tsv | tr -d '\r')" || fail "Could not list the Container Apps of the admin resource group."
printf '%s\n' "$names" | grep -qx 'loom-console' || fail "The admin resource group listing does not show loom-console, so it cannot be trusted to show what is absent."
if ! printf '%s\n' "$names" | grep -qxF "$APP"; then
  echo "NO APP: this estate has no Container App named $APP, so there is no live engine to list."
  exit 0
fi

az containerapp show -n "$APP" -g "$ADMIN_RG" -o json >"$WORK/app.json" || fail "Could not read $APP."
node "$HERE/risingwave-objects-job.mjs" app "$WORK/app.json" >"$WORK/app.env" || fail "Could not take the job settings from $APP."
while IFS='=' read -r key value; do
  value="${value%$'\r'}"
  printf -v "$key" '%s' "$value"
  export "${key?}"
done <"$WORK/app.env"
mask "$RW_HOST"

LOCATION="$(az containerapp env show --ids "$ENVIRONMENT_ID" --query location -o tsv | tr -d '\r')" || fail "Could not read the Container Apps environment."
law="$(az containerapp env show --ids "$ENVIRONMENT_ID" --query properties.appLogsConfiguration.logAnalyticsConfiguration.customerId -o tsv | tr -d '\r')" \
  || fail "Could not read the environment's log settings."
[ -n "$law" ] && [ "$law" != "None" ] || fail "The environment has no Log Analytics workspace, so the result could not be read back."
mask "$law"
az extension add --name log-analytics --upgrade --only-show-errors -o none || fail "Could not install the log-analytics extension."

RUN_ID="$(node -e 'console.log(require("node:crypto").randomBytes(4).toString("hex"))')"
export LOCATION RUN_ID
echo "boundary=$BOUNDARY run=$RUN_ID"

node "$HERE/risingwave-objects-job.mjs" spec "$WORK/job.json" || fail "Could not write the job spec."
spec="$(cygpath -w "$WORK/job.json" 2>/dev/null || echo "$WORK/job.json")"
# From here a job may exist, so the EXIT trap deletes it.
JOB_TOUCHED=1
az containerapp job create -n "$JOB_NAME" -g "$ADMIN_RG" --yaml "$spec" -o none || fail "Could not create job '$JOB_NAME'."
execution="$(az containerapp job start -n "$JOB_NAME" -g "$ADMIN_RG" --query name -o tsv | tr -d '\r')" || execution=""
[ -n "$execution" ] || fail "Job '$JOB_NAME' did not start."

state=""
for _ in $(seq 1 "$POLLS"); do
  state="$(az containerapp job execution show -n "$JOB_NAME" -g "$ADMIN_RG" --job-execution-name "$execution" --query properties.status -o tsv | tr -d '\r')" || state="unreadable"
  case "$state" in Succeeded | Failed | Degraded | Stopped | Cancelled) break ;; esac
  sleep "$POLL_SECONDS"
done
echo "job execution state: ${state:-none} (the verdict comes from the job's own lines, not from this)"

# The replica is gone by now, so the lines are read from Log Analytics, which lags.
query="union isfuzzy=true ContainerAppConsoleLogs_CL, ContainerAppConsoleLogs | extend Line = coalesce(tostring(column_ifexists('Log_s', '')), tostring(column_ifexists('Log', ''))) | where Line startswith 'RWLIST|$RUN_ID|' | project Line"
rc=3
for i in $(seq 1 "$LOG_POLLS"); do
  if az monitor log-analytics query -w "$law" --analytics-query "$query" --query "[].Line" -o tsv >"$WORK/lines" 2>"$WORK/err"; then
    node "$HERE/risingwave-objects-job.mjs" result "$WORK/lines" "$RUN_ID" >"$WORK/report"
    rc=$?
    [ "$rc" != 3 ] && break
  else
    echo "log query not ready ($i/$LOG_POLLS): $(head -c 200 "$WORK/err" | tr '\n' ' ')"
  fi
  sleep "$LOG_POLL_SECONDS"
done

if [ "$rc" = 3 ]; then
  echo "::error::UNKNOWN: no complete result for run $RUN_ID was read back. This is NOT a statement that there are no saved objects."
  exit 2
fi
cat "$WORK/report"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  # An indented block, so a name holding backticks cannot close it.
  { echo "### RisingWave saved objects ($BOUNDARY), exit $rc"; echo; sed 's/^/    /' "$WORK/report"; } >>"$GITHUB_STEP_SUMMARY"
fi
exit "$rc"
