#!/usr/bin/env bash
# The grant that grant-synapse-rbac-invnet-job.sh runs INSIDE a Container App Job
# (in the console's VNet, so the PE-only Synapse dev endpoint is reachable). Kept
# as its own file so it can be run against a stub `curl` and read as ordinary shell;
# the caller base64-encodes it into the job's GRANT_B64 env value.
#
# It holds no credential of the deploy SP. The caller mints a short-lived access
# token for the Synapse dev endpoint, and nothing else, and passes it in. That is
# why this script calls the role-assignment REST API with curl: `az` cannot sign in
# with a bare token.
#
# As the deploy SP (the workspace Synapse admin) it makes sure each of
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
#   NOT USED app id only: Synapse answered InvalidPrincipalId. It looked the id up in the directory and
#            wants the object id. That happens when a person, not a service principal, runs this (Gov,
#            2026-12-29). The object-id assignment is then the working one and must still be present.
# and the script then LISTS the assignments and exits non-zero unless all six pairs
# are present in that listing. A create that returned 2xx but left nothing behind is
# therefore caught, and an unreadable listing is a failure, not a pass.
#
# env: SYNAPSE_TOKEN SYNAPSE_WS UAMI UAMI_APPID AZ_CLOUD (AzureCloud | AzureUSGovernment)
#      [SPARK_UAMI SPARK_UAMI_APPID]
set -uo pipefail

ROLES=("Synapse Administrator" "Synapse SQL Administrator" "Synapse Artifact Publisher")
# role|kind|id. The Spark identity starts sessions and reads their output, no more: users
# write the code that runs as it.
PAIRS=()
for ROLE in "${ROLES[@]}"; do PAIRS+=("$ROLE|object|$UAMI" "$ROLE|appid|$UAMI_APPID"); done
if [ -n "${SPARK_UAMI:-}" ]; then
  for ROLE in "Synapse Compute Operator" "Synapse Artifact User"; do PAIRS+=("$ROLE|object|$SPARK_UAMI" "$ROLE|appid|${SPARK_UAMI_APPID:-}"); done
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FAILED=0
PRESENT_N=0
GRANTED_N=0
NOT_USED="|"

result_fail() { echo "LOOM_SYNAPSE_RBAC_RESULT failed: $1"; exit 1; }

CLOUD="${AZ_CLOUD:-AzureCloud}"
case "$CLOUD" in
  AzureUSGovernment) DEV_SUFFIX="dev.azuresynapse.usgovcloudapi.net" ;;
  AzureCloud)        DEV_SUFFIX="dev.azuresynapse.net" ;;
  *) result_fail "AZ_CLOUD '$CLOUD' is not AzureCloud or AzureUSGovernment." ;;
esac
[ -n "${SYNAPSE_TOKEN:-}" ] || result_fail "SYNAPSE_TOKEN is empty; nothing was sent to the workspace."
BASE="https://$SYNAPSE_WS.$DEV_SUFFIX"
# The version the az CLI uses for `az synapse role assignment`.
API="api-version=2020-08-01-preview"

PY=""
for cand in python3 python; do
  if "$cand" -c 'import sys' >/dev/null 2>&1; then PY="$cand"; break; fi
done
[ -n "$PY" ] || result_fail "no python3/python in the job image to read the Synapse responses."

# call METHOD URL [BODY] [CONTINUATION]: 0 on 2xx. The body is left in $WORK/body and
# the reason in ERR. The token goes to curl on stdin, never on its command line.
ERR=""
call() {
  local args=(-sS --max-time 60 --retry 3 --retry-delay 2 --config - -X "$1" -o "$WORK/body" -D "$WORK/head" -w '%{http_code}') status
  [ -n "${3:-}" ] && args+=(-H "Content-Type: application/json" -d "$3")
  [ -n "${4:-}" ] && args+=(-H "x-ms-continuation: $4")
  : >"$WORK/body"; : >"$WORK/head"
  status="$(printf 'header = "Authorization: Bearer %s"\n' "$SYNAPSE_TOKEN" | curl "${args[@]}" "$2" 2>"$WORK/err")"
  case "$status" in 2??) return 0 ;; esac
  ERR="HTTP ${status:-000} $(head -c 400 "$WORK/body" | tr '\r\n' '  ')$(head -c 200 "$WORK/err")"
  return 1
}

call GET "$BASE/roleDefinitions?$API" || result_fail "could not list the Synapse role definitions on $SYNAPSE_WS: $ERR"
cp "$WORK/body" "$WORK/definitions"
role_id() {
  "$PY" -c '
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
d = d if isinstance(d, list) else d.get("value", [])
print(next((r["id"] for r in d if r.get("name") == sys.argv[2]), ""))' "$WORK/definitions" "$1" 2>"$WORK/err" | tr -d '\r'
}

# 0 = assigned, 1 = not assigned, 2 = the listing could not be read.
has_role() {
  local rid next="" n
  rid="$(role_id "$1")"
  [ -n "$rid" ] || { ERR="the workspace has no role definition named '$1'"; return 2; }
  while :; do
    call GET "$BASE/roleAssignments?$API&roleId=$rid" "" "$next" || return 2
    n="$("$PY" -c '
import json, sys
print(sum(1 for a in json.load(open(sys.argv[1], encoding="utf-8"))["value"] if a.get("principalId", "").lower() == sys.argv[2].lower()))' "$WORK/body" "$2" 2>"$WORK/err" | tr -d '\r')"
    case "$n" in '' | *[!0-9]*) ERR="the listing was not readable: $(head -c 200 "$WORK/err")"; return 2 ;; esac
    [ "$n" -gt 0 ] && return 0
    next="$(sed -n 's/^[Xx]-[Mm][Ss]-[Cc]ontinuation:[[:space:]]*//p' "$WORK/head" | tr -d '\r' | tail -n 1)"
    [ -n "$next" ] || return 1
  done
}

create_role() {
  local rid guid
  rid="$(role_id "$1")"
  [ -n "$rid" ] || { ERR="the workspace has no role definition named '$1'"; return 1; }
  guid="$("$PY" -c 'import uuid; print(uuid.uuid4())' | tr -d '\r')"
  call PUT "$BASE/roleAssignments/$guid?$API" \
    "{\"roleId\":\"$rid\",\"principalId\":\"$2\",\"scope\":\"workspaces/$SYNAPSE_WS\",\"principalType\":\"ServicePrincipal\"}"
}

for PAIR in "${PAIRS[@]}"; do
    IFS="|" read -r ROLE KIND ID <<<"$PAIR"
    if [ -z "$ID" ]; then echo "  FAILED ($KIND): $ROLE (empty id)"; FAILED=$((FAILED + 1)); continue; fi
    has_role "$ROLE" "$ID"; RC=$?
    if [ "$RC" = 0 ]; then echo "  PRESENT ($KIND): $ROLE"; PRESENT_N=$((PRESENT_N + 1)); continue; fi
    if [ "$RC" = 2 ]; then echo "  UNREADABLE ($KIND): $ROLE (listing failed: $ERR); attempting the grant anyway"; fi
    if create_role "$ROLE" "$ID"; then
      echo "  GRANTED ($KIND): $ROLE"; GRANTED_N=$((GRANTED_N + 1))
    elif [ "$KIND" = appid ] && [[ "$ERR" == "HTTP 400 "*'"InvalidPrincipalId"'* ]]; then
      echo "  NOT USED ($KIND): $ROLE (Synapse takes the object id here)"; NOT_USED="$NOT_USED$ID|"
    else
      echo "  FAILED ($KIND): $ROLE: $ERR"; FAILED=$((FAILED + 1))
    fi
done

# Read back. This is the verdict, not the create calls above.
MISSING=0
for PAIR in "${PAIRS[@]}"; do
    IFS="|" read -r ROLE KIND ID <<<"$PAIR"
    if [ -z "$ID" ]; then MISSING=$((MISSING + 1)); continue; fi
    [ "$KIND" = appid ] && [[ "$NOT_USED" == *"|$ID|"* ]] && continue
    has_role "$ROLE" "$ID"; RC=$?
    if [ "$RC" != 0 ]; then
      MISSING=$((MISSING + 1))
      if [ "$RC" = 2 ]; then echo "  NOT VERIFIED ($KIND): $ROLE (listing failed: $ERR)"
      else echo "  NOT PRESENT ($KIND): $ROLE"; fi
    fi
done

if [ "$MISSING" = 0 ]; then
  echo "LOOM_SYNAPSE_RBAC_RESULT ok present=$PRESENT_N granted=$GRANTED_N"
  exit 0
fi
echo "LOOM_SYNAPSE_RBAC_RESULT failed missing=$MISSING create_failed=$FAILED present=$PRESENT_N granted=$GRANTED_N"
exit 1
