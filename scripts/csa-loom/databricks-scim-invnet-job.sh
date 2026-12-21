#!/usr/bin/env bash
# CSA Loom - register the Console UAMI as a Databricks workspace service principal
# (SCIM, four entitlements) from a Container App Job in the console's
# VNet-integrated environment, so the call reaches a PRIVATE workspace
# (publicNetworkAccess=Disabled, private endpoints) without a public window.
#
# WHY (#5748): the GitHub-hosted runner is refused with HTTP 403 "Unauthorized
#   network access to workspace" by adb-loom-default-centralus, which ARM reports
#   as publicNetworkAccess=Disabled, requiredNsgRules=NoAzureDatabricksRules, 3
#   private endpoints. The refusal predates the failure: run 47976958945
#   (2026-12-08) got the same 403 on the SCIM POST and went green because the old
#   inline step never checked the POST status. #5671 made the 409 branch fail
#   closed, so runs 49187421503 and 49729066422 went red. Same pattern as
#   grant-synapse-rbac-invnet-job.sh (#5614), which runs in the same environment.
#
# WHAT RUNS IN THE JOB: scripts/csa-loom/databricks-scim-container.sh, carrying
#   scripts/csa-loom/databricks-scim-patch-existing-sp.sh for the 409 path. The
#   container exits non-zero unless it READS BACK all four entitlements.
#
# AUTH: the job logs in as the DEPLOY SP (a workspace admin). Its secret reaches
#   the job as a container-app secret, and this script DELETES the job on every
#   exit and exits non-zero if it could not. `az containerapp job secret set`
#   takes the value on its command line (no file/stdin option), so it is visible
#   in this process's argv on the runner while that command runs; it is never
#   echoed and the script never runs with `set -x`.
#
# EXIT: 0 only when the execution is confirmed Succeeded (or DRY_RUN=1 and the
#   environment resolved). Non-zero on: unresolvable environment, create/start
#   failure, Failed/Degraded/Stopped execution, poll timeout, or a job (and its
#   secret) that could not be removed.
#
# REQUIRES (caller env):
#   ADMIN_RG / ADMIN_SUB     hub admin RG + subscription (holds the CAE)
#   CAE                      console Container App Environment name (VNet-integrated)
#   DBX_HOST                 workspace host (adb-<id>.<n>.azuredatabricks.net or the Gov host)
#   CONSOLE_UAMI_CLIENT      Console UAMI application (client) id - the SCIM applicationId
#   DEPLOY_SP_CLIENT_ID / DEPLOY_SP_SECRET / DEPLOY_SP_TENANT  deploy SP for THIS cloud
#   CONSOLE_SQL_UAMI (opt)   display name for the SP
#   AZ_CLOUD (opt)           AzureCloud (default) | AzureUSGovernment
#   DRY_RUN (opt)            1 = resolve and report; create, start and delete nothing
#   LOCATION, JOB_NAME, CLI_IMAGE, POLLS, POLL_SECONDS (opt)
set -uo pipefail

ADMIN_RG="${ADMIN_RG:?set ADMIN_RG to the hub admin resource group}"
ADMIN_SUB="${ADMIN_SUB:?set ADMIN_SUB to the hub admin subscription id}"
CAE="${CAE:?set CAE to the console Container App Environment name (VNet-integrated)}"
DBX_HOST="${DBX_HOST:?set DBX_HOST to the Databricks workspace host}"
CONSOLE_UAMI_CLIENT="${CONSOLE_UAMI_CLIENT:?set CONSOLE_UAMI_CLIENT to the Console UAMI client id}"
DEPLOY_SP_CLIENT_ID="${DEPLOY_SP_CLIENT_ID:?set DEPLOY_SP_CLIENT_ID (deploy SP app id, workspace admin)}"
DEPLOY_SP_SECRET="${DEPLOY_SP_SECRET:?set DEPLOY_SP_SECRET (deploy SP client secret)}"
DEPLOY_SP_TENANT="${DEPLOY_SP_TENANT:?set DEPLOY_SP_TENANT (AAD tenant id)}"

AZ_CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$AZ_CLOUD" in
  AzureCloud|AzureUSGovernment) ;;
  *) echo "::error::AZ_CLOUD '$AZ_CLOUD' is not AzureCloud or AzureUSGovernment. Nothing was changed."; exit 2 ;;
esac
DRY_RUN="${DRY_RUN:-0}"
JOB_NAME="${JOB_NAME:-loom-dbx-scim}"
CLI_IMAGE="${CLI_IMAGE:-mcr.microsoft.com/azure-cli:2.64.0}"
POLLS="${POLLS:-40}"
POLL_SECONDS="${POLL_SECONDS:-10}"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
mkdir -p "$REPO_ROOT/temp"
ERRF="$(mktemp "$REPO_ROOT/temp/dbx-scim-err.XXXXXX")"
TMP=""
JOB_TOUCHED=0

# shellcheck disable=SC2329  # invoked by the EXIT trap below
cleanup() {
  local rc=$?
  [ -n "$TMP" ] && rm -f "$TMP"
  if [ "$JOB_TOUCHED" = 1 ]; then
    if az containerapp job delete -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yes -o none 2>"$ERRF"; then
      echo "Removed job '$JOB_NAME' (and the deploy SP secret it held)."
    elif az containerapp job show -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" -o none 2>"$ERRF.show" \
         || ! grep -qiE 'ResourceNotFound|could not be found|not found' "$ERRF.show"; then
      echo "::error::Could not remove job '$JOB_NAME' in $ADMIN_RG: $(head -c 300 "$ERRF"). It still holds the deploy service principal secret. Remove it: az containerapp job delete -n $JOB_NAME -g $ADMIN_RG --subscription <admin subscription> --yes"
      [ "$rc" = 0 ] && rc=1
    else
      echo "Job '$JOB_NAME' is already absent; no secret remains."
    fi
  fi
  rm -f "$ERRF" "$ERRF.show"
  exit "$rc"
}
trap cleanup EXIT

if ! CAEID="$(az containerapp env show -n "$CAE" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query id -o tsv 2>"$ERRF")" \
   || [ -z "${CAEID//$'\r'/}" ]; then
  echo "::error::Could not resolve Container App Environment '$CAE' in $ADMIN_RG: $(head -c 300 "$ERRF"). The in-VNet Databricks SCIM registration did not run."
  exit 1
fi
CAEID="${CAEID//$'\r'/}"
if [ -z "${LOCATION:-}" ]; then
  if ! LOCATION="$(az containerapp env show -n "$CAE" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query location -o tsv 2>"$ERRF")" \
     || [ -z "${LOCATION//$'\r'/}" ]; then
    echo "::error::Could not read the location of Container App Environment '$CAE': $(head -c 300 "$ERRF"). Nothing was changed."
    exit 1
  fi
  LOCATION="${LOCATION//$'\r'/}"
fi

if [ "$DRY_RUN" = 1 ]; then
  echo "DRY RUN (nothing created, started or deleted)."
  echo "  cloud:      $AZ_CLOUD"
  echo "  workspace:  $DBX_HOST"
  echo "  grantee:    Console UAMI applicationId $CONSOLE_UAMI_CLIENT"
  echo "  entitles:   workspace-access, databricks-sql-access, allow-cluster-create, allow-instance-pool-create"
  echo "  runs in:    Container App Environment '$CAE' ($LOCATION), job '$JOB_NAME', deleted afterwards"
  exit 0
fi

b64() { base64 -w0 <"$1" 2>/dev/null || base64 <"$1" | tr -d '\n'; }
SCIM_B64="$(b64 "$HERE/databricks-scim-container.sh")"
PATCH_B64="$(b64 "$HERE/databricks-scim-patch-existing-sp.sh")"
if [ -z "$SCIM_B64" ] || [ -z "$PATCH_B64" ]; then
  echo "::error::Could not encode the SCIM container scripts. Nothing was changed."; exit 1
fi

TMP="$REPO_ROOT/temp/loom-dbx-scim-job-$$.yaml"
TMP_AZ="$(cygpath -w "$TMP" 2>/dev/null || echo "$TMP")"
cat > "$TMP" <<YAML
location: ${LOCATION}
properties:
  environmentId: ${CAEID}
  configuration:
    triggerType: Manual
    replicaTimeout: 600
    replicaRetryLimit: 1
    manualTriggerConfig:
      parallelism: 1
      replicaCompletionCount: 1
    secrets:
      - name: sp-secret
        value: "PLACEHOLDER"
  template:
    containers:
      - name: scim
        image: ${CLI_IMAGE}
        command: ["/bin/bash", "-c", "echo \"\$SCIM_B64\" | base64 -d > /tmp/scim.sh && bash /tmp/scim.sh"]
        resources: { cpu: 0.5, memory: 1.0Gi }
        env:
          - { name: SP_CLIENT_ID, value: "${DEPLOY_SP_CLIENT_ID}" }
          - { name: SP_TENANT, value: "${DEPLOY_SP_TENANT}" }
          - { name: SP_SECRET, secretRef: sp-secret }
          - { name: DBX_HOST, value: "${DBX_HOST}" }
          - { name: CONSOLE_UAMI_CLIENT, value: "${CONSOLE_UAMI_CLIENT}" }
          - { name: CONSOLE_SQL_UAMI, value: "${CONSOLE_SQL_UAMI:-}" }
          - { name: AZ_CLOUD, value: "${AZ_CLOUD}" }
          - { name: SCIM_B64, value: "${SCIM_B64}" }
          - { name: PATCH_B64, value: "${PATCH_B64}" }
YAML

# From here a job may exist, so the EXIT trap deletes it.
JOB_TOUCHED=1
if ! az containerapp job create -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none 2>"$ERRF"; then
  CREATE_ERR="$(head -c 300 "$ERRF")"
  if ! az containerapp job update -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none 2>"$ERRF"; then
    echo "::error::Could not create or update job '$JOB_NAME' (create: $CREATE_ERR; update: $(head -c 300 "$ERRF")). The SCIM registration did not run."
    exit 1
  fi
fi
rm -f "$TMP"; TMP=""

# RETRY WITH CLASSIFICATION (#5872, deploy-integrity R6): same transient-reset
# class as grant-synapse-rbac-invnet-job.sh; the reason is the sanitised TAIL of
# stderr because az's spinner fills the head (R7).
SECRET_TRANSIENT='ConnectionResetError|Connection aborted|Connection reset|RemoteDisconnected|ConnectionError|ReadTimeout|timed out|TooManyRequests|\(429\)|\(50[234]\)|BadGateway|ServiceUnavailable|GatewayTimeout'
SECRET_OK=0
SECRET_ERR=""
for attempt in 1 2 3; do
  if az containerapp job secret set -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
       --secrets "sp-secret=$DEPLOY_SP_SECRET" -o none 2>"$ERRF"; then
    SECRET_OK=1; break
  fi
  SECRET_ERR="$(tr '\r' '\n' <"$ERRF" | sed -E 's/[-/|\\] Running \.*//g' | tr '\n' ' ' | tail -c 400 | sed -E 's/^ +//; s/ +$//')"
  if [ "$attempt" -lt 3 ] && printf '%s' "$SECRET_ERR" | grep -qE "$SECRET_TRANSIENT"; then
    echo "::warning::Setting the deploy credential on job '$JOB_NAME' hit a transient error (attempt $attempt/3), retrying: $SECRET_ERR"
    sleep "$(( attempt * ${SECRET_RETRY_SECONDS:-5} ))"
    continue
  fi
  break
done
if [ "$SECRET_OK" != 1 ]; then
  echo "::error::Could not set the deploy credential on job '$JOB_NAME' after $attempt attempt(s): ${SECRET_ERR:-no stderr captured}. The SCIM registration did not run."
  exit 1
fi

echo "Starting in-VNet Databricks SCIM job '$JOB_NAME' against $DBX_HOST ($AZ_CLOUD)..."
EXEC="$(az containerapp job start -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query name -o tsv 2>"$ERRF")" || EXEC=""
EXEC="${EXEC//$'\r'/}"
if [ -z "$EXEC" ]; then
  echo "::error::Job '$JOB_NAME' did not start: $(head -c 300 "$ERRF"). The SCIM registration did not run."
  exit 1
fi
echo "  started execution: $EXEC"

LOGS_HINT="The container's LOOM_DBX_SCIM_RESULT line (status, class, body) is in ContainerAppConsoleLogs_CL (ContainerJobName_s=='$JOB_NAME', ContainerName_s=='scim') of the environment's Log Analytics workspace."
STATUS=""
for i in $(seq 1 "$POLLS"); do
  STATUS="$(az containerapp job execution show -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
              --job-execution-name "$EXEC" --query properties.status -o tsv 2>"$ERRF")" || STATUS="unreadable: $(head -c 200 "$ERRF")"
  STATUS="${STATUS//$'\r'/}"
  echo "  [$i/$POLLS] status=$STATUS"
  case "$STATUS" in
    Succeeded)
      echo "Databricks SCIM CONFIRMED: the Console UAMI ($CONSOLE_UAMI_CLIENT) is a workspace service principal holding all four entitlements (read back inside the job)."
      exit 0 ;;
    Failed|Degraded|Stopped|Cancelled)
      echo "::error::Databricks SCIM job ended $STATUS. The Console UAMI is NOT confirmed as a workspace service principal with all four entitlements. $LOGS_HINT"
      exit 1 ;;
  esac
  sleep "$POLL_SECONDS"
done
echo "::error::Databricks SCIM job did not finish within $POLLS polls (last status: ${STATUS:-none}). The registration is NOT confirmed. $LOGS_HINT"
exit 1
