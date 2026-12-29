#!/usr/bin/env bash
# CSA Loom — grant the Console UAMI the Synapse data-plane roles (Synapse SQL
# Administrator + Synapse Administrator + Synapse Artifact Publisher, and nothing
# else) via an in-VNET Container App Job, so warehouse + serverless-SQL-pool
# provisioning works on a fully PRIVATE (publicNetworkAccess=Disabled) Synapse
# workspace WITHOUT ever enabling public network access.
#
# WHY (Refs #1549, #5614):
#   warehouse + serverless-sql-pool provisioning fails with
#     "Login failed for user '<token-identified principal>'"
#   because the Console UAMI is not a Synapse SQL login. The grant that fixes it
#   (`az synapse role assignment create ...`) targets the Synapse dev endpoint
#   (dev.azuresynapse.net, dev.azuresynapse.usgovcloudapi.net in Gov). On a PE-only
#   workspace that endpoint is private, so a PUBLIC GitHub-hosted runner cannot
#   reach it. This script runs the grant from a Container App Job in the CONSOLE's
#   VNet-integrated environment, which reaches it over hub<->DLZ private DNS +
#   peering. No public toggle, no firewall rule.
#
# WHAT RUNS IN THE JOB: scripts/csa-loom/synapse-rbac-grant-container.sh (read it
#   for the object-id + app-id reasoning and the PRESENT/GRANTED/FAILED contract).
#   It exits non-zero unless all three roles are present, for BOTH ids, when it
#   lists the assignments afterwards.
#
# AUTH model: the job acts as the DEPLOY SP, which is the workspace Synapse AAD
#   admin, through a short-lived access token for the Synapse dev endpoint only,
#   minted here from the runner's own sign-in. The token reaches the job as a
#   container-app SECRET, and this script DELETES the job on every exit (success,
#   failure, timeout) and exits non-zero if it could not.
#   Remaining exposure, stated rather than hidden: `az containerapp job secret set`
#   takes the value as a command-line argument (no az option reads it from a file
#   or stdin), so it is visible in this process's argv on the runner while the
#   command runs. The script never runs with `set -x`.
#
# EXIT: 0 only when the job execution is confirmed Succeeded (or DRY_RUN=1 and
#   everything it read resolved). Non-zero when the environment cannot be resolved,
#   the job cannot be created or started, the execution ends Failed/Degraded, the
#   poll times out, or the job (and its token) could not be removed.
#
# REQUIRES `az` signed in as the deploy SP of THIS cloud, and (caller env):
#   ADMIN_RG / ADMIN_SUB         hub admin RG + sub (holds the CAE + console UAMI)
#   CAE                          console Container App Environment name (VNet-integrated)
#   SYNAPSE_WS                   Synapse workspace name (PE-only)
#   CONSOLE_UAMI_PRINCIPAL       Console UAMI object (principal) id (Studio-visible assignment)
#   CONSOLE_UAMI_APPID           Console UAMI application (client) id (the functional login)
#   AZ_CLOUD (optional)          AzureCloud (default) | AzureUSGovernment
#   DRY_RUN (optional)           1 = resolve and report; create, start and delete nothing
#   LOCATION, JOB_NAME, CLI_IMAGE, POLLS, POLL_SECONDS (optional)
set -uo pipefail

ADMIN_RG="${ADMIN_RG:?set ADMIN_RG to the hub admin resource group}"
ADMIN_SUB="${ADMIN_SUB:?set ADMIN_SUB to the hub admin subscription id}"
CAE="${CAE:?set CAE to the console Container App Environment name (VNet-integrated)}"
SYNAPSE_WS="${SYNAPSE_WS:?set SYNAPSE_WS to the Synapse workspace name}"
CONSOLE_UAMI_PRINCIPAL="${CONSOLE_UAMI_PRINCIPAL:?set CONSOLE_UAMI_PRINCIPAL to the Console UAMI object id (grantee)}"
CONSOLE_UAMI_APPID="${CONSOLE_UAMI_APPID:?set CONSOLE_UAMI_APPID to the Console UAMI application (client) id}"

AZ_CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$AZ_CLOUD" in
  AzureCloud) DEV_RESOURCE="https://dev.azuresynapse.net" ;;
  AzureUSGovernment) DEV_RESOURCE="https://dev.azuresynapse.usgovcloudapi.net" ;;
  *) echo "::error::AZ_CLOUD '$AZ_CLOUD' is not AzureCloud or AzureUSGovernment. Nothing was changed."; exit 2 ;;
esac
DRY_RUN="${DRY_RUN:-0}"
JOB_NAME="${JOB_NAME:-loom-synapse-rbac}"
CLI_IMAGE="${CLI_IMAGE:-mcr.microsoft.com/azure-cli:2.64.0}"
POLLS="${POLLS:-30}"
POLL_SECONDS="${POLL_SECONDS:-10}"
ROLE_LIST="Synapse Administrator, Synapse SQL Administrator, Synapse Artifact Publisher"

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=scripts/csa-loom/_deploy-token.sh
. "$HERE/_deploy-token.sh"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
mkdir -p "$REPO_ROOT/temp"
ERRF="$(mktemp "$REPO_ROOT/temp/synapse-rbac-err.XXXXXX")"
TMP=""
JOB_TOUCHED=0

# shellcheck disable=SC2329  # invoked by the EXIT trap below
cleanup() {
  local rc=$?
  [ -n "$TMP" ] && rm -f "$TMP"
  if [ "$JOB_TOUCHED" = 1 ]; then
    if az containerapp job delete -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yes -o none 2>"$ERRF"; then
      echo "Removed job '$JOB_NAME' (and the access token it held)."
    elif az containerapp job show -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" -o none 2>"$ERRF.show" \
         || ! grep -qiE 'ResourceNotFound|could not be found|not found' "$ERRF.show"; then
      echo "::error::Could not remove job '$JOB_NAME' in $ADMIN_RG: $(head -c 300 "$ERRF"). It still holds a deploy access token, valid for about an hour. Remove it: az containerapp job delete -n $JOB_NAME -g $ADMIN_RG --subscription <admin subscription> --yes"
      [ "$rc" = 0 ] && rc=1
    else
      echo "Job '$JOB_NAME' is already absent; no token remains."
    fi
  fi
  rm -f "$ERRF" "$ERRF.show"
  exit "$rc"
}
trap cleanup EXIT

if ! CAEID="$(az containerapp env show -n "$CAE" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query id -o tsv 2>"$ERRF")" \
   || [ -z "${CAEID//$'\r'/}" ]; then
  echo "::error::Could not resolve Container App Environment '$CAE' in $ADMIN_RG: $(head -c 300 "$ERRF"). The in-VNET Synapse RBAC grant did not run, so the Console identity has no Synapse roles from this run."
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

# The identity that runs users' Spark code (identity.bicep). Without its roles no Spark
# session starts, so a missing identity is said, not skipped in silence.
SPARK_IDS="$(az identity list -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query "[?starts_with(name,'uami-loom-spark-')] | [0].[principalId,clientId]" -o tsv 2>"$ERRF" | tr '\r\n' '  ')" || SPARK_IDS=""
read -r SPARK_UAMI_PRINCIPAL SPARK_UAMI_APPID <<<"$SPARK_IDS" || true
SPARK_UAMI_PRINCIPAL="${SPARK_UAMI_PRINCIPAL:-}"; SPARK_UAMI_APPID="${SPARK_UAMI_APPID:-}"
if [ -z "$SPARK_UAMI_PRINCIPAL" ] || [ -z "$SPARK_UAMI_APPID" ]; then
  SPARK_UAMI_PRINCIPAL=""; SPARK_UAMI_APPID=""
  echo "::warning::No uami-loom-spark identity could be read in $ADMIN_RG ($(head -c 200 "$ERRF")). Notebooks cannot start Spark until it exists and this grant has run again."
fi

if [ "$DRY_RUN" = 1 ]; then
  echo "DRY RUN (nothing created, started or deleted)."
  echo "  cloud:      $AZ_CLOUD"
  echo "  workspace:  $SYNAPSE_WS"
  echo "  roles:      $ROLE_LIST"
  echo "  grantee:    the Console identity, by object id and by app id"
  echo "  runs in:    Container App Environment '$CAE' ($LOCATION), job '$JOB_NAME', deleted afterwards"
  exit 0
fi

GRANT_B64="$(base64 -w0 <"$HERE/synapse-rbac-grant-container.sh" 2>/dev/null || base64 <"$HERE/synapse-rbac-grant-container.sh" | tr -d '\n')"
[ -n "$GRANT_B64" ] || { echo "::error::Could not encode synapse-rbac-grant-container.sh. Nothing was changed."; exit 1; }

if ! mint_deploy_token "$DEV_RESOURCE"; then
  echo "::error::$DEPLOY_TOKEN_ERROR. Nothing was changed."
  exit 1
fi

TMP="$REPO_ROOT/temp/loom-synapse-rbac-job-$$.yaml"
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
      - name: access-token
        value: "PLACEHOLDER"
  template:
    containers:
      - name: grant
        image: ${CLI_IMAGE}
        command: ["/bin/bash", "-c", "eval \"\$(echo \$GRANT_B64 | base64 -d)\""]
        resources: { cpu: 0.5, memory: 1.0Gi }
        env:
          - { name: SYNAPSE_TOKEN, secretRef: access-token }
          - { name: SYNAPSE_WS, value: "${SYNAPSE_WS}" }
          - { name: UAMI, value: "${CONSOLE_UAMI_PRINCIPAL}" }
          - { name: UAMI_APPID, value: "${CONSOLE_UAMI_APPID}" }
          - { name: SPARK_UAMI, value: "${SPARK_UAMI_PRINCIPAL}" }
          - { name: SPARK_UAMI_APPID, value: "${SPARK_UAMI_APPID}" }
          - { name: AZ_CLOUD, value: "${AZ_CLOUD}" }
          - { name: GRANT_B64, value: "${GRANT_B64}" }
YAML

# From here a job may exist, so the EXIT trap deletes it.
JOB_TOUCHED=1
if ! az containerapp job create -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none 2>"$ERRF"; then
  CREATE_ERR="$(head -c 300 "$ERRF")"
  if ! az containerapp job update -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none 2>"$ERRF"; then
    echo "::error::Could not create or update job '$JOB_NAME' (create: $CREATE_ERR; update: $(head -c 300 "$ERRF")). The grant did not run."
    exit 1
  fi
fi
rm -f "$TMP"; TMP=""

# Set the real token (never written to the YAML on disk).
# RETRY WITH CLASSIFICATION (#5872, deploy-integrity R6): a TCP reset mid-call is
# transient (run 50688257721: ConnectionResetError(104) failed the bootstrap).
# Only the connection/throttle classes below are retried (3 attempts, bounded
# backoff); auth/not-found/quota fail on attempt 1; exhaustion fails closed.
# The reason is the SANITISED TAIL of stderr: az's progress spinner
# ("| Running ..") fills the head of the file, so `head -c 300` printed only
# spinner text and cut the real error off (R7).
SECRET_TRANSIENT='ConnectionResetError|Connection aborted|Connection reset|RemoteDisconnected|ConnectionError|ReadTimeout|timed out|TooManyRequests|\(429\)|\(50[234]\)|BadGateway|ServiceUnavailable|GatewayTimeout'
SECRET_OK=0
SECRET_ERR=""
for attempt in 1 2 3; do
  if az containerapp job secret set -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
       --secrets "access-token=$DEPLOY_TOKEN" -o none 2>"$ERRF"; then
    SECRET_OK=1; break
  fi
  SECRET_ERR="$(tr '\r' '\n' <"$ERRF" | sed -E 's/[-/|\\] Running \.*//g' | tr '\n' ' ' | tail -c 400 | sed -E 's/^ +//; s/ +$//')"
  if [ "$attempt" -lt 3 ] && printf '%s' "$SECRET_ERR" | grep -qE "$SECRET_TRANSIENT"; then
    echo "::warning::Setting the access token on job '$JOB_NAME' hit a transient error (attempt $attempt/3), retrying: $SECRET_ERR"
    sleep "$(( attempt * ${SECRET_RETRY_SECONDS:-5} ))"
    continue
  fi
  break
done
if [ "$SECRET_OK" != 1 ]; then
  echo "::error::Could not set the access token on job '$JOB_NAME' after $attempt attempt(s): ${SECRET_ERR:-no stderr captured}. The grant did not run."
  exit 1
fi

echo "Starting in-VNET Synapse RBAC grant job '$JOB_NAME' on workspace $SYNAPSE_WS ($AZ_CLOUD)..."
EXEC="$(az containerapp job start -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query name -o tsv 2>"$ERRF")" || EXEC=""
EXEC="${EXEC//$'\r'/}"
if [ -z "$EXEC" ]; then
  echo "::error::Job '$JOB_NAME' did not start: $(head -c 300 "$ERRF"). The grant did not run."
  exit 1
fi
echo "  started execution: $EXEC"

# Poll to a terminal state. Only Succeeded is success; the container exits
# non-zero unless all three roles read back present for both ids.
STATUS=""
for i in $(seq 1 "$POLLS"); do
  STATUS="$(az containerapp job execution show -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
              --job-execution-name "$EXEC" --query properties.status -o tsv 2>"$ERRF")" || STATUS="unreadable: $(head -c 200 "$ERRF")"
  STATUS="${STATUS//$'\r'/}"
  echo "  [$i/$POLLS] status=$STATUS"
  case "$STATUS" in
    Succeeded)
      echo "Synapse RBAC grant CONFIRMED: all three roles are assigned to the Console identity by object id and app id (read back inside the job)."
      exit 0 ;;
    Failed|Degraded|Stopped|Cancelled)
      echo "::error::Synapse RBAC grant job ended $STATUS. The Console identity is NOT confirmed to hold all three Synapse roles. The container logged PRESENT/GRANTED/FAILED per role in ContainerAppConsoleLogs_CL (ContainerName_s=='grant') of the environment's Log Analytics workspace."
      exit 1 ;;
  esac
  sleep "$POLL_SECONDS"
done
echo "::error::Synapse RBAC grant job did not finish within $POLLS polls (last status: ${STATUS:-none}). The grant is NOT confirmed."
exit 1
