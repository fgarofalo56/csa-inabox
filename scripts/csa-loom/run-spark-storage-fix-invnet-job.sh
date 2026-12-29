#!/usr/bin/env bash
# CSA Loom — create the Synapse managed PRIVATE ENDPOINTS (dfs + blob) from the
# Synapse managed VNet to the workspace DEFAULT ADLS Gen2 account, via an
# in-VNET Container App Job, on a fully PRIVATE (publicNetworkAccess=Disabled)
# Synapse workspace WITHOUT ever enabling public network access.
#
# WHY (the gap this closes):
#   On a managed-VNet Synapse workspace with preventDataExfiltration=true, a
#   Spark notebook/job can only reach a storage account it has an APPROVED
#   managed private endpoint to. Reading mirrored data / lakehouse Delta off the
#   DLZ lake therefore HANGS (the ABFS driver retries a blocked egress; the
#   notebook cell shows "running" for many minutes with no error) until that
#   managed PE exists.
#
#   `fix-synapse-spark-storage-access.sh` creates exactly those managed PEs, but
#   the post-deploy bootstrap runs it on the PUBLIC GitHub-hosted runner. On a
#   PE-only workspace the Synapse dev/management endpoint (dev.azuresynapse.net)
#   is private, so the public runner CANNOT reach it and the managed-PE create
#   fails silently (the bootstrap step is `|| ::warning`). Result: no managed PE,
#   and Spark→lake reads hang on the live deployment.
#
#   This launcher runs the create from a Container App Job in the
#   CONSOLE's VNet-integrated environment (hub VNet), which CAN reach the PE-only
#   dev endpoint over the hub<->DLZ private DNS + peering — exactly like
#   grant-synapse-rbac-invnet-job.sh. No public toggle, no firewall rule, no MFA.
#
# AUTH model: the job acts as the DEPLOY SP (the workspace Synapse admin, which can
#   create managed private endpoints) through a short-lived access token for the
#   Synapse dev endpoint only, minted here from the runner's own sign-in and passed
#   as a container-app SECRET. The Azure Resource Manager parts (the MSI role grant
#   and approving the connection on the storage account) run on the runner, which can
#   reach ARM, so the job needs no second token.
#
# REQUIRES `az` signed in as the deploy SP of THIS cloud, and (caller env):
#   ADMIN_RG / ADMIN_SUB   hub admin RG + sub (holds the CAE)
#   CAE                    console Container App Environment name (VNet-integrated)
#   DLZ_SUB                subscription holding the Synapse workspace + default SA
#   SYNAPSE_WS             Synapse workspace name (PE-only)
#   AZ_CLOUD (optional)    AzureCloud (default) | AzureUSGovernment
#   STORAGE_ACCOUNT (optional)  default ADLS account name; auto-resolved from the
#                          workspace's defaultDataLakeStorage when unset
#   LOCATION (optional)    job location; defaults to the CAE location
set -uo pipefail

ADMIN_RG="${ADMIN_RG:?set ADMIN_RG to the hub admin resource group}"
ADMIN_SUB="${ADMIN_SUB:?set ADMIN_SUB to the hub admin subscription id}"
CAE="${CAE:?set CAE to the console Container App Environment name (VNet-integrated)}"
DLZ_SUB="${DLZ_SUB:?set DLZ_SUB to the Synapse workspace subscription id}"
SYNAPSE_WS="${SYNAPSE_WS:?set SYNAPSE_WS to the Synapse workspace name}"
STORAGE_ACCOUNT="${STORAGE_ACCOUNT:-}"

JOB_NAME="${JOB_NAME:-loom-synapse-spark-storage-fix}"
CLI_IMAGE="${CLI_IMAGE:-mcr.microsoft.com/azure-cli:2.64.0}"
AZ_CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$AZ_CLOUD" in
  AzureCloud) DEV_SUFFIX="dev.azuresynapse.net" ;;
  AzureUSGovernment) DEV_SUFFIX="dev.azuresynapse.usgovcloudapi.net" ;;
  *) echo "::error::AZ_CLOUD '$AZ_CLOUD' is not AzureCloud or AzureUSGovernment. Nothing was changed."; exit 2 ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=scripts/csa-loom/_deploy-token.sh
. "$HERE/_deploy-token.sh"

# The job holds a deploy access token, so it never outlives this script.
# shellcheck disable=SC2329  # invoked by the EXIT trap below
cleanup() {
  local rc=$? err
  [ -n "${TMP:-}" ] && rm -f "$TMP"
  if [ "${JOB_TOUCHED:-0}" = 1 ]; then
    if err="$(az containerapp job delete -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yes -o none 2>&1)"; then
      echo "Removed job '$JOB_NAME' (and the access token it held)."
    elif ! grep -qiE 'ResourceNotFound|could not be found|not found' <<<"$err"; then
      echo "::error::Could not remove job '$JOB_NAME' in $ADMIN_RG: ${err:0:300}. It still holds a deploy access token, valid for about an hour. Remove it: az containerapp job delete -n $JOB_NAME -g $ADMIN_RG --subscription <admin subscription> --yes"
      [ "$rc" = 0 ] && rc=1
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT

# --- Resolve the workspace's default storage account (id + MSI) on the runner --
# Use `az --query` projections (no python dependency) and the list form (no RG
# needed — the name is unique per sub).
MSI_OID="$(az synapse workspace list --subscription "$DLZ_SUB" \
  --query "[?name=='$SYNAPSE_WS'].identity.principalId | [0]" -o tsv 2>/dev/null | tr -d '\r' || true)"
if [ -z "$STORAGE_ACCOUNT" ]; then
  DEFAULT_URL="$(az synapse workspace list --subscription "$DLZ_SUB" \
    --query "[?name=='$SYNAPSE_WS'].defaultDataLakeStorage.accountUrl | [0]" -o tsv 2>/dev/null | tr -d '\r' || true)"
  STORAGE_ACCOUNT="$(echo "$DEFAULT_URL" | sed -E 's#^https?://##; s#\.dfs\..*$##')"
fi
[ -z "$STORAGE_ACCOUNT" ] && { echo "ERROR: could not resolve the Synapse default storage account — set STORAGE_ACCOUNT." >&2; exit 1; }
SA_ID="$(az storage account list --subscription "$DLZ_SUB" --query "[?name=='$STORAGE_ACCOUNT'].id | [0]" -o tsv 2>/dev/null || true)"
[ -z "$SA_ID" ] && { echo "ERROR: storage account '$STORAGE_ACCOUNT' not found in $DLZ_SUB." >&2; exit 1; }
echo "Synapse workspace : $SYNAPSE_WS"
echo "Default storage   : $STORAGE_ACCOUNT"
echo "Storage id        : $SA_ID"
echo "Workspace MSI oid : ${MSI_OID:-<unresolved>}"

CAEID="$(az containerapp env show -n "$CAE" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query id -o tsv | tr -d '\r')"
if [ -z "${CAEID:-}" ]; then
  echo "::warning::Could not resolve Container App Environment '$CAE' in $ADMIN_RG — cannot run the in-VNET Synapse Spark storage fix."
  exit 0
fi
LOCATION="${LOCATION:-$(az containerapp env show -n "$CAE" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --query location -o tsv | tr -d '\r')}"

# --- ARM half: a belt-and-suspenders MSI Storage Blob Data Contributor grant ----
if [ -n "${MSI_OID:-}" ]; then
  az role assignment create --assignee-object-id "$MSI_OID" --assignee-principal-type ServicePrincipal \
    --role "Storage Blob Data Contributor" --scope "$SA_ID" >/dev/null 2>&1 \
    && echo "  MSI 'Storage Blob Data Contributor' granted (or already present)." \
    || echo "  (MSI role assignment already present or not permitted; continuing)."
fi

# --- The in-container half: create the managed PEs on the private dev endpoint --
# The REST calls behind `az synapse managed-private-endpoints`; az cannot sign in
# with a bare token. Base64-encoded so it embeds cleanly as a single-line env value
# (see deploy-loom-verify-job.sh).
read -r -d '' FIX_SCRIPT <<'FIX_EOF' || true
set -u
API="api-version=2020-12-01"
call() {
  printf 'header = "Authorization: Bearer %s"\n' "$SYNAPSE_TOKEN" \
    | curl -sS --max-time 60 --retry 3 --retry-delay 2 --config - -o /tmp/body -w '%{http_code}' -X "$1" "$2" "${@:3}"
}
RC=0
echo "Creating Spark->storage managed private endpoints through $BASE (in-VNET, PE-only dev endpoint)..."
for grp in dfs blob; do
  name="loom-default-sa-$grp"
  url="$BASE/managedVirtualNetworks/default/managedPrivateEndpoints/$name?$API"
  status="$(call GET "$url")"
  if [ "$status" = 200 ]; then echo "  MPE exists: $name"; continue; fi
  if [ "$status" != 404 ]; then echo "  MPE lookup FAILED: $name (HTTP $status) $(head -c 300 /tmp/body)"; RC=1; continue; fi
  status="$(call PUT "$url" -H 'Content-Type: application/json' \
    -d "{\"properties\":{\"privateLinkResourceId\":\"$SA_ID\",\"groupId\":\"$grp\"}}")"
  case "$status" in
    2??) echo "  MPE created: $name ($grp)" ;;
    *) echo "  MPE create FAILED: $name (HTTP $status) $(head -c 300 /tmp/body)"; RC=1 ;;
  esac
done
[ "$RC" = 0 ] && echo "LOOM_SPARK_STORAGE_FIX_RESULT done" || echo "LOOM_SPARK_STORAGE_FIX_RESULT failed"
exit "$RC"
FIX_EOF
FIX_B64="$(printf '%s' "$FIX_SCRIPT" | base64 -w0 2>/dev/null || printf '%s' "$FIX_SCRIPT" | base64 | tr -d '\n')"

if ! mint_deploy_token "https://$DEV_SUFFIX"; then
  echo "::error::$DEPLOY_TOKEN_ERROR. The in-VNET storage fix did not run."
  exit 1
fi

mkdir -p "$REPO_ROOT/temp"
TMP="$REPO_ROOT/temp/loom-spark-storage-fix-job-$$.yaml"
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
      - name: sparkfix
        image: ${CLI_IMAGE}
        command: ["/bin/bash", "-c", "eval \"\$(echo \$FIX_B64 | base64 -d)\""]
        resources: { cpu: 0.5, memory: 1.0Gi }
        env:
          - { name: SYNAPSE_TOKEN, secretRef: access-token }
          - { name: BASE, value: "https://${SYNAPSE_WS}.${DEV_SUFFIX}" }
          - { name: SA_ID, value: "${SA_ID}" }
          - { name: FIX_B64, value: "${FIX_B64}" }
YAML

# From here a job may exist, so the EXIT trap deletes it.
JOB_TOUCHED=1
az containerapp job create -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none 2>/dev/null \
  || az containerapp job update -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" --yaml "$TMP_AZ" -o none
rm -f "$TMP"

# Set the real token (never written to the YAML on disk).
az containerapp job secret set -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
  --secrets "access-token=$DEPLOY_TOKEN" -o none

echo "Starting in-VNET Synapse Spark storage-fix job '$JOB_NAME'..."
EXEC=$(az containerapp job start -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
         --query "name" -o tsv 2>/dev/null || true)
echo "  started execution: ${EXEC:-<unknown>}"

if [ -n "${EXEC:-}" ]; then
  for i in $(seq 1 30); do
    STATUS=$(az containerapp job execution show -n "$JOB_NAME" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
               --job-execution-name "$EXEC" --query "properties.status" -o tsv 2>/dev/null || true)
    echo "  [$i/30] status=$STATUS"
    case "$STATUS" in
      Succeeded) echo "  Synapse Spark storage-fix job succeeded."; break ;;
      Failed|Degraded) echo "::warning::Synapse Spark storage-fix job status=$STATUS — check the CAE Log Analytics ContainerAppConsoleLogs_CL (ContainerName_s=='sparkfix')."; break ;;
    esac
    sleep 10
  done
fi

# ARM is reachable from here, so the approval does not need the job. Synapse creates the
# connection on the storage account a little after the managed endpoint, so look a few times.
echo "Approving pending private-endpoint connections on $STORAGE_ACCOUNT..."
for i in $(seq 1 "${APPROVE_POLLS:-4}"); do
  PENDING="$(az network private-endpoint-connection list --id "$SA_ID" \
    --query "[?properties.privateLinkServiceConnectionState.status=='Pending'].id" -o tsv 2>/dev/null | tr -d '\r' || true)"
  [ -n "$PENDING" ] && break
  [ "$i" -lt "${APPROVE_POLLS:-4}" ] && sleep "${APPROVE_SECONDS:-15}"
done
if [ -z "$PENDING" ]; then
  echo "  (no pending connections seen: already approved, or delegated to the SA owner)."
else
  while IFS= read -r pcid; do
    az network private-endpoint-connection approve --id "$pcid" \
      --description "Synapse Spark managed PE to the default lake (CSA Loom)" >/dev/null 2>&1 \
      && echo "  approved: $(basename "$pcid")" \
      || echo "  approve failed: $(basename "$pcid")"
  done <<<"$PENDING"
fi

echo "In-VNET Synapse Spark storage fix complete (no public network access was enabled)."
