#!/usr/bin/env bash
# The SCIM registration that databricks-scim-invnet-job.sh runs INSIDE a Container
# App Job in the console's VNet-integrated environment, where the workspace host
# resolves to its private endpoint (hub privatelink.azuredatabricks.net zone).
# Kept as its own file so it runs against a stub `az`/`curl` and reads as ordinary
# shell; the caller base64-encodes it into the job's SCIM_B64 env value.
#
# WHY IN-VNET (#5748): the Commercial workspace adb-loom-default-centralus is
#   publicNetworkAccess=Disabled + requiredNsgRules=NoAzureDatabricksRules with
#   private endpoints. A GitHub-hosted runner gets HTTP 403 "Unauthorized network
#   access to workspace" even inside the bootstrap's temporary public-access
#   window (runs 47976958945, 49187421503, 49729066422).
#
# WHAT IT DOES (as the deploy SP, a workspace admin):
#   1. POST /ServicePrincipals for the Console UAMI with the four entitlements.
#   2. 409 (already exists) -> databricks-scim-patch-existing-sp.sh (lookup + PATCH),
#      shipped to the container as PATCH_B64 (or PATCH_SCRIPT, a path, in tests).
#   3. READ BACK: list by applicationId, GET the SP by id, and exit 0 only when all
#      four entitlements are present. The POST/PATCH status is not the verdict.
#
# HONESTY (deploy-integrity.md R6/R7): transport errors, 429 and 5xx on the POST
#   are retried (bounded); every other non-2xx/409 POST fails closed with its
#   status, a class, and the first 300 bytes of the body. A network refusal
#   reports the address the host resolved to INSIDE the job rather than guessing.
#
# env: SP_CLIENT_ID SP_SECRET SP_TENANT DBX_HOST CONSOLE_UAMI_CLIENT
#      AZ_CLOUD (AzureCloud | AzureUSGovernment)  [CONSOLE_SQL_UAMI display name]
#      PATCH_B64 or PATCH_SCRIPT  [SCIM_MAX_ATTEMPTS=3] [SCIM_BACKOFF_SECONDS=2]
# Last line is always `LOOM_DBX_SCIM_RESULT ok|failed ...`.
set -uo pipefail

# AzureDatabricks first-party application id: the token audience for the
# workspace REST API (the same id the runner-side step used in every boundary).
DBX_RESOURCE="2ff814a6-3304-4ab8-85cb-cd0e6f879c1d"
WANT=(workspace-access databricks-sql-access allow-cluster-create allow-instance-pool-create)
MAX_ATTEMPTS="${SCIM_MAX_ATTEMPTS:-3}"
BACKOFF="${SCIM_BACKOFF_SECONDS:-2}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

result_fail() { echo "::error::$1"; echo "LOOM_DBX_SCIM_RESULT failed: $1"; exit 1; }

for v in SP_CLIENT_ID SP_SECRET SP_TENANT DBX_HOST CONSOLE_UAMI_CLIENT; do
  [ -n "${!v:-}" ] || result_fail "$v is empty; nothing was sent to the workspace."
done
CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$CLOUD" in
  AzureCloud|AzureUSGovernment) ;;
  *) result_fail "AZ_CLOUD '$CLOUD' is not AzureCloud or AzureUSGovernment." ;;
esac

PY=""
for cand in python3 python; do
  if "$cand" -c 'import sys' >/dev/null 2>&1; then PY="$cand"; break; fi
done
[ -n "$PY" ] || result_fail "no python3/python in the job image to parse SCIM responses."

if [ -z "${PATCH_SCRIPT:-}" ]; then
  [ -n "${PATCH_B64:-}" ] || result_fail "neither PATCH_SCRIPT nor PATCH_B64 is set; the 409 path cannot run."
  PATCH_SCRIPT="$WORK/patch.sh"
  printf '%s' "$PATCH_B64" | base64 -d > "$PATCH_SCRIPT" 2>"$WORK/err" \
    || result_fail "could not decode PATCH_B64: $(head -c 200 "$WORK/err")"
fi

az cloud set --name "$CLOUD" -o none 2>"$WORK/err" \
  || result_fail "could not select cloud $CLOUD: $(head -c 300 "$WORK/err")"
az login --service-principal -u "$SP_CLIENT_ID" -p "$SP_SECRET" --tenant "$SP_TENANT" -o none 2>"$WORK/err" \
  || result_fail "deploy service principal login failed: $(head -c 300 "$WORK/err")"
TOKEN="$(az account get-access-token --resource "$DBX_RESOURCE" --query accessToken -o tsv 2>"$WORK/err")" || TOKEN=""
TOKEN="${TOKEN//$'\r'/}"
[ -n "$TOKEN" ] || result_fail "could not mint a Databricks token for the deploy SP: $(head -c 300 "$WORK/err")"

RESOLVED="$("$PY" -c 'import socket,sys
try: print(socket.gethostbyname(sys.argv[1]))
except Exception as e: print("unresolved (" + type(e).__name__ + ")")' "$DBX_HOST" 2>/dev/null)"
echo "Workspace host $DBX_HOST resolves inside the job to: ${RESOLVED:-unknown}"

BASE="https://$DBX_HOST/api/2.0/preview/scim/v2/ServicePrincipals"
HTTP_STATUS=""; BODY=""; CURL_RC=0
call_once() {
  local method="$1" url="$2" data="${3:-}"
  local args=(-sS -w '%{http_code}' -o "$WORK/body" -X "$method" "$url"
              -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/scim+json")
  [ -n "$data" ] && args+=(-d "$data")
  : > "$WORK/body"
  HTTP_STATUS="$(curl "${args[@]}" 2>"$WORK/curlerr")"
  CURL_RC=$?
  [ -z "$HTTP_STATUS" ] && HTTP_STATUS="000"
  BODY="$(cat "$WORK/body" 2>/dev/null || true)"
  if [ "$CURL_RC" -ne 0 ] && [ -z "$BODY" ]; then BODY="curl exit $CURL_RC: $(head -c 200 "$WORK/curlerr")"; fi
}
snippet() { printf '%s' "$BODY" | head -c 300 | tr '\n\r' '  '; }
classify() {
  if [ "$CURL_RC" -ne 0 ] || [ "$HTTP_STATUS" = "000" ]; then
    echo "transport: no HTTP answer from $DBX_HOST (resolved to ${RESOLVED:-unknown}) after $MAX_ATTEMPTS attempt(s)"
  elif [ "$HTTP_STATUS" = "403" ] && printf '%s' "$BODY" | grep -qiE 'network|ip access list|private link|not allowed to access'; then
    echo "network: the workspace refused this in-VNet job (host resolved to ${RESOLVED:-unknown}); if that is not the workspace private-endpoint address, the CAE VNet is missing the privatelink.azuredatabricks.net record or link"
  elif [ "$HTTP_STATUS" = "401" ] || [ "$HTTP_STATUS" = "403" ]; then
    echo "permission: the deploy SP token was rejected; it must be a workspace admin to call SCIM ServicePrincipals"
  elif [ "$HTTP_STATUS" = "429" ] || [[ "$HTTP_STATUS" == 5* ]]; then
    echo "transient: still HTTP $HTTP_STATUS after $MAX_ATTEMPTS attempt(s)"
  else
    echo "other: unexpected HTTP $HTTP_STATUS"
  fi
}

ENTS="$(printf '{"value":"%s"},' "${WANT[@]}")"
PAYLOAD="{\"schemas\":[\"urn:ietf:params:scim:schemas:core:2.0:ServicePrincipal\"],\"applicationId\":\"$CONSOLE_UAMI_CLIENT\",\"displayName\":\"${CONSOLE_SQL_UAMI:-$CONSOLE_UAMI_CLIENT}\",\"groups\":[],\"entitlements\":[${ENTS%,}]}"

n=1
while :; do
  call_once POST "$BASE" "$PAYLOAD"
  case "$HTTP_STATUS" in
    000|429|5??)
      if [ "$n" -lt "$MAX_ATTEMPTS" ]; then
        echo "SCIM POST attempt $n/$MAX_ATTEMPTS transient (HTTP $HTTP_STATUS) - retrying"
        sleep $((n * BACKOFF)); n=$((n + 1)); continue
      fi ;;
  esac
  break
done
echo "SCIM POST status: $HTTP_STATUS"

if [[ "$HTTP_STATUS" == 2* ]]; then
  echo "Created the Console UAMI service principal with all four entitlements."
elif [ "$HTTP_STATUS" = "409" ] || { [[ "$HTTP_STATUS" == 4* ]] && printf '%s' "$BODY" | grep -qi 'already exists'; }; then
  DBX_HOST="$DBX_HOST" TOKEN="$TOKEN" CONSOLE_UAMI_CLIENT="$CONSOLE_UAMI_CLIENT" \
  SCIM_MAX_ATTEMPTS="$MAX_ATTEMPTS" SCIM_BACKOFF_SECONDS="$BACKOFF" \
    bash "$PATCH_SCRIPT" || result_fail "the service principal exists but the entitlement PATCH did not complete (its ::error:: line above names the status and class)."
else
  result_fail "SCIM POST failed: HTTP $HTTP_STATUS; $(classify); body[0:300]=$(snippet)"
fi

# READ BACK - the verdict.
call_once GET "$BASE?filter=applicationId%20eq%20%22$CONSOLE_UAMI_CLIENT%22"
[ "$HTTP_STATUS" = "200" ] || result_fail "read-back lookup failed: HTTP $HTTP_STATUS; $(classify); body[0:300]=$(snippet)"
SP_ID="$(printf '%s' "$BODY" | "$PY" -c '
import sys, json
try:
    r = json.load(sys.stdin).get("Resources") or []
    print(r[0].get("id", "") if r else "")
except Exception:
    print("")
')"
[ -n "$SP_ID" ] || result_fail "read-back found no service principal with applicationId $CONSOLE_UAMI_CLIENT. body[0:300]=$(snippet)"
call_once GET "$BASE/$SP_ID"
[ "$HTTP_STATUS" = "200" ] || result_fail "read-back GET of SP $SP_ID failed: HTTP $HTTP_STATUS; $(classify); body[0:300]=$(snippet)"
MISSING="$(printf '%s' "$BODY" | "$PY" -c '
import sys, json
want = sys.argv[1:]
try:
    have = {e.get("value") for e in (json.load(sys.stdin).get("entitlements") or [])}
except Exception:
    print("UNPARSEABLE"); sys.exit(0)
print(" ".join(w for w in want if w not in have))
' "${WANT[@]}")"
if [ -n "$MISSING" ]; then
  result_fail "read-back of SP $SP_ID is missing entitlement(s): $MISSING. body[0:300]=$(snippet)"
fi
echo "LOOM_DBX_SCIM_RESULT ok sp=$SP_ID entitlements=$(IFS=,; echo "${WANT[*]}")"
exit 0
