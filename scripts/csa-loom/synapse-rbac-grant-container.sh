#!/usr/bin/env bash
# The grant that grant-synapse-rbac-invnet-job.sh runs INSIDE a Container App Job
# (in the console's VNet, so the PE-only Synapse dev endpoint is reachable). Kept
# as its own file so it can be run against a stub `az` and read as ordinary shell;
# the caller base64-encodes it into the job's GRANT_B64 env value.
#
# It logs in as the deploy SP (the workspace Synapse admin) and makes sure each of
# exactly three roles is assigned to the Console UAMI by BOTH object id AND app
# (client) id. Both are needed: Synapse cannot fetch the app id from Microsoft
# Graph when one service principal grants a role to another, so an assignment by
# object id alone gives a broken serverless/warehouse login (Refs #1549; MS Learn
# resources-self-help-sql-on-demand#security). Studio shows the object-id one; the
# app-id one is the functional login.
#
# HONESTY (deploy-integrity.md R6/R7). Each (role, id) pair ends as exactly one of
#   PRESENT  already assigned before this run touched it
#   GRANTED  assigned by this run
#   FAILED   the create call failed (its own error text is printed)
# and the script then LISTS the assignments and exits non-zero unless all six pairs
# are present in that listing. A create that returned 0 but left nothing behind is
# therefore caught, and an unreadable listing is a failure, not a pass.
#
# env: SP_CLIENT_ID SP_SECRET SP_TENANT DLZ_SUB SYNAPSE_WS UAMI UAMI_APPID
#      AZ_CLOUD (AzureCloud | AzureUSGovernment) [CONSOLE_SQL_UAMI]
set -uo pipefail

ROLES=("Synapse Administrator" "Synapse SQL Administrator" "Synapse Artifact Publisher")
ERRF="$(mktemp)"
FAILED=0
PRESENT_N=0
GRANTED_N=0

CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$CLOUD" in
  AzureUSGovernment) SQL_SUFFIX="sql.azuresynapse.usgovcloudapi.net"; SQL_RESOURCE="https://database.usgovcloudapi.net/" ;;
  AzureCloud)        SQL_SUFFIX="sql.azuresynapse.net";               SQL_RESOURCE="https://database.windows.net/" ;;
  *) echo "LOOM_SYNAPSE_RBAC_RESULT failed: AZ_CLOUD '$CLOUD' is not AzureCloud or AzureUSGovernment."; exit 1 ;;
esac

az cloud set --name "$CLOUD" -o none 2>"$ERRF" \
  || { echo "LOOM_SYNAPSE_RBAC_RESULT failed: could not select cloud $CLOUD: $(head -c 300 "$ERRF")"; exit 1; }
az login --service-principal -u "$SP_CLIENT_ID" -p "$SP_SECRET" --tenant "$SP_TENANT" -o none 2>"$ERRF" \
  || { echo "LOOM_SYNAPSE_RBAC_RESULT failed: deploy service principal login failed: $(head -c 300 "$ERRF")"; exit 1; }
az account set --subscription "$DLZ_SUB" 2>"$ERRF" \
  || { echo "LOOM_SYNAPSE_RBAC_RESULT failed: could not select the Synapse subscription: $(head -c 300 "$ERRF")"; exit 1; }

# 0 = assigned, 1 = not assigned, 2 = the listing could not be read.
has_role() {
  local n
  n="$(az synapse role assignment list --workspace-name "$SYNAPSE_WS" --role "$1" \
        --query "[?principalId=='$2'] | length(@)" -o tsv 2>"$ERRF")" || return 2
  n="${n//$'\r'/}"
  case "$n" in ''|*[!0-9]*) return 2 ;; esac
  [ "$n" -gt 0 ] && return 0
  return 1
}

for ROLE in "${ROLES[@]}"; do
  for SID in "object:$UAMI" "appid:$UAMI_APPID"; do
    KIND="${SID%%:*}"; ID="${SID#*:}"
    if [ -z "$ID" ]; then echo "  FAILED ($KIND): $ROLE (empty id)"; FAILED=$((FAILED + 1)); continue; fi
    has_role "$ROLE" "$ID"; RC=$?
    if [ "$RC" = 0 ]; then echo "  PRESENT ($KIND): $ROLE"; PRESENT_N=$((PRESENT_N + 1)); continue; fi
    if [ "$RC" = 2 ]; then echo "  UNREADABLE ($KIND): $ROLE (listing failed: $(head -c 300 "$ERRF")); attempting the grant anyway"; fi
    if az synapse role assignment create --workspace-name "$SYNAPSE_WS" --role "$ROLE" \
         --assignee-object-id "$ID" --assignee-principal-type ServicePrincipal -o none 2>"$ERRF"; then
      echo "  GRANTED ($KIND): $ROLE"; GRANTED_N=$((GRANTED_N + 1))
    else
      echo "  FAILED ($KIND): $ROLE: $(head -c 400 "$ERRF")"; FAILED=$((FAILED + 1))
    fi
  done
done

# Read back. This is the verdict, not the create calls above.
MISSING=0
for ROLE in "${ROLES[@]}"; do
  for SID in "object:$UAMI" "appid:$UAMI_APPID"; do
    KIND="${SID%%:*}"; ID="${SID#*:}"
    if [ -z "$ID" ]; then MISSING=$((MISSING + 1)); continue; fi
    has_role "$ROLE" "$ID"; RC=$?
    if [ "$RC" != 0 ]; then
      MISSING=$((MISSING + 1))
      if [ "$RC" = 2 ]; then echo "  NOT VERIFIED ($KIND): $ROLE (listing failed: $(head -c 300 "$ERRF"))"
      else echo "  NOT PRESENT ($KIND): $ROLE"; fi
    fi
  done
done

# OPTIONAL belt-and-suspenders: an explicit serverless login on the on-demand
# endpoint, only when sqlcmd already exists in the image. Never fatal, and the
# endpoint suffix follows the cloud (Gov is not sql.azuresynapse.net).
if command -v sqlcmd >/dev/null 2>&1 && [ -n "${CONSOLE_SQL_UAMI:-}" ]; then
  ONDEMAND="$SYNAPSE_WS-ondemand.$SQL_SUFFIX"
  TOKEN="$(az account get-access-token --resource "$SQL_RESOURCE" --query accessToken -o tsv 2>"$ERRF")" || TOKEN=""
  if [ -n "$TOKEN" ]; then
    sqlcmd -S "$ONDEMAND" -d master -G -P "$TOKEN" -b -Q \
      "IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'$CONSOLE_SQL_UAMI') CREATE LOGIN [$CONSOLE_SQL_UAMI] FROM EXTERNAL PROVIDER;" \
      && echo "  OK: explicit serverless login on $ONDEMAND" \
      || echo "  (explicit serverless login failed; optional, the role assignments above are the grant)"
  else
    echo "  (no SQL token: skipping the optional explicit serverless login)"
  fi
else
  echo "  (optional explicit serverless login skipped: no sqlcmd in the image or no CONSOLE_SQL_UAMI)"
fi

if [ "$MISSING" = 0 ]; then
  echo "LOOM_SYNAPSE_RBAC_RESULT ok present=$PRESENT_N granted=$GRANTED_N"
  exit 0
fi
echo "LOOM_SYNAPSE_RBAC_RESULT failed missing=$MISSING create_failed=$FAILED present=$PRESENT_N granted=$GRANTED_N"
exit 1
