#!/usr/bin/env bash
# databricks-scim-patch-existing-sp.sh — the 409 branch of "Bootstrap Databricks
# SCIM (Console UAMI as SP)" in csa-loom-post-deploy-bootstrap.yml.
#
# When POST /ServicePrincipals answers 409 (the SP already exists), look the SP
# up by applicationId and PATCH its entitlements to the full list. Idempotent.
#
# Why a script: the inline version piped an UNCHECKED `curl -sS` GET into
# `json.load`, so an empty body (measured live 2026-12-08, run 47976958945)
# crashed with a bare JSONDecodeError and a raw IndexError was one empty
# `Resources` away. deploy-integrity.md R6: classify, retry what is transient
# (bounded, fail CLOSED on exhaustion), emit a concrete remediation. R7: never
# state a cause that was not established.
#
# Env (required): DBX_HOST  TOKEN  CONSOLE_UAMI_CLIENT
# Env (optional): SCIM_MAX_ATTEMPTS (default 3)  SCIM_BACKOFF_SECONDS (default 2;
#                 attempt n sleeps n*BACKOFF)
# Exit: 0 patched; 1 failed (a ::error:: line names status + first 300 chars).

set -uo pipefail

: "${DBX_HOST:?DBX_HOST is required}"
: "${TOKEN:?TOKEN is required}"
: "${CONSOLE_UAMI_CLIENT:?CONSOLE_UAMI_CLIENT is required}"
MAX_ATTEMPTS="${SCIM_MAX_ATTEMPTS:-3}"
BACKOFF="${SCIM_BACKOFF_SECONDS:-2}"
BASE="https://$DBX_HOST/api/2.0/preview/scim/v2/ServicePrincipals"
ENTITLEMENTS='[{"value":"workspace-access"},{"value":"databricks-sql-access"},{"value":"allow-cluster-create"},{"value":"allow-instance-pool-create"}]'
PY=""
for cand in python3 python; do
  if "$cand" -c 'import sys' >/dev/null 2>&1; then PY="$cand"; break; fi
done
if [ -z "$PY" ]; then echo "::error::no working python3/python on PATH to parse the SCIM response"; exit 1; fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

HTTP_STATUS=""
BODY=""
CURL_RC=0

# call METHOD URL [DATA] — one attempt; sets HTTP_STATUS (000 on transport error), BODY, CURL_RC.
call_once() {
  local method="$1" url="$2" data="${3:-}"
  local args=(-sS -w '%{http_code}' -o "$WORK/body" -X "$method" "$url"
              -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/scim+json")
  [ -n "$data" ] && args+=(-d "$data")
  : > "$WORK/body"
  HTTP_STATUS="$(curl "${args[@]}" 2>"$WORK/err")"
  CURL_RC=$?
  [ -z "$HTTP_STATUS" ] && HTTP_STATUS="000"
  BODY="$(cat "$WORK/body" 2>/dev/null || true)"
  if [ "$CURL_RC" -ne 0 ] && [ -z "$BODY" ]; then BODY="curl exit $CURL_RC: $(head -c 200 "$WORK/err")"; fi
}

# transient? transport error, 429, 5xx, or a 2xx with an EMPTY body (a lookup
# needs a body; the PATCH path passes require_body=0).
is_transient() {
  local require_body="$1"
  [ "$CURL_RC" -ne 0 ] && return 0
  case "$HTTP_STATUS" in 000|429|5??) return 0 ;; esac
  if [ "$require_body" = "1" ] && [ -z "${BODY//[[:space:]]/}" ]; then return 0; fi
  return 1
}

classify() {
  if [ "$CURL_RC" -ne 0 ] || [ "$HTTP_STATUS" = "000" ]; then
    echo "transport: the request never got an HTTP answer (DNS/TLS/connection) — retry, or check runner egress to $DBX_HOST"
  elif [ -z "${BODY//[[:space:]]/}" ]; then
    echo "empty body: HTTP $HTTP_STATUS with no payload"
  elif [ "$HTTP_STATUS" = "403" ] && printf '%s' "$BODY" | grep -qiE 'network|ip access list|private link|not allowed to access'; then
    echo "configuration/network: the workspace refuses this runner (IP access list / private-only workspace) — allow the runner egress IP or run from inside the VNet"
  elif [ "$HTTP_STATUS" = "401" ] || [ "$HTTP_STATUS" = "403" ]; then
    echo "permission: the token was rejected — the deploy identity must be a Databricks workspace admin (SCIM ServicePrincipals needs it)"
  elif [ "$HTTP_STATUS" = "429" ] || [[ "$HTTP_STATUS" == 5* ]]; then
    echo "transient: still HTTP $HTTP_STATUS after $MAX_ATTEMPTS attempts"
  else
    echo "other: unexpected HTTP $HTTP_STATUS"
  fi
}

# call_with_retry LABEL REQUIRE_BODY METHOD URL [DATA] — fail closed on exhaustion
# and on any non-transient non-2xx. Returns 0 only for a 2xx (and a body if required).
call_with_retry() {
  local label="$1" require_body="$2"; shift 2
  local n=1
  while :; do
    call_once "$@"
    if [[ "$HTTP_STATUS" == 2* ]] && ! is_transient "$require_body"; then return 0; fi
    if is_transient "$require_body" && [ "$n" -lt "$MAX_ATTEMPTS" ]; then
      echo "::warning::$label attempt $n/$MAX_ATTEMPTS transient (HTTP $HTTP_STATUS, body ${#BODY} bytes) — retrying"
      sleep $((n * BACKOFF))
      n=$((n + 1))
      continue
    fi
    echo "::error::$label failed after $n attempt(s): HTTP $HTTP_STATUS; $(classify); body[0:300]=$(printf '%s' "$BODY" | head -c 300 | tr '\n\r' '  ')"
    return 1
  done
}

echo "SP already exists — looking up id + PATCHing entitlements"
call_with_retry "SCIM SP lookup" 1 GET "$BASE?filter=applicationId%20eq%20%22$CONSOLE_UAMI_CLIENT%22" || exit 1

PARSED="$(printf '%s' "$BODY" | "$PY" -c '
import sys, json
try:
    d = json.load(sys.stdin)
except Exception as e:
    print("BADJSON " + type(e).__name__); sys.exit(0)
r = d.get("Resources") if isinstance(d, dict) else None
if not r:
    print("NONE " + str(d.get("totalResults", "n/a") if isinstance(d, dict) else "n/a"))
else:
    print("ID " + str(r[0].get("id", "")))
')"
case "$PARSED" in
  "ID "?*) SP_ID="${PARSED#ID }" ;;
  NONE*)
    echo "::error::SCIM lookup returned HTTP $HTTP_STATUS with zero ServicePrincipals (totalResults=${PARSED#NONE }) for applicationId $CONSOLE_UAMI_CLIENT, although the POST said it already exists — the SP may exist under a different applicationId or in another workspace; nothing was PATCHed. body[0:300]=$(printf '%s' "$BODY" | head -c 300 | tr '\n\r' '  ')"
    exit 1 ;;
  *)
    echo "::error::SCIM lookup returned HTTP $HTTP_STATUS but the body is not a usable SCIM list (${PARSED}); body[0:300]=$(printf '%s' "$BODY" | head -c 300 | tr '\n\r' '  ')"
    exit 1 ;;
esac
echo "Existing SP id: $SP_ID"

PATCH_BODY="{\"schemas\":[\"urn:ietf:params:scim:api:messages:2.0:PatchOp\"],\"Operations\":[{\"op\":\"replace\",\"path\":\"entitlements\",\"value\":$ENTITLEMENTS}]}"
call_with_retry "SCIM SP PATCH" 0 PATCH "$BASE/$SP_ID" "$PATCH_BODY" || exit 1
echo "SCIM PATCH status: $HTTP_STATUS"
exit 0
