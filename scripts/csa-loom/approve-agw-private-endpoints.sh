#!/usr/bin/env bash
# =============================================================================
# approve-agw-private-endpoints.sh - approve the Front Door -> stamp Application
#                                    Gateway Private Link connection (#5495).
# =============================================================================
#
# WHY. The tenant FHIR base is served through Front Door Premium (afd-fhir.bicep). Front Door raises a
# private-endpoint connection on the stamp Application Gateway for its origin; it stays Pending until approved
# and ARM does not approve it (a deploymentScript cannot run where policy forces storage shared-key access off,
# #3203). Same pattern as approve-cae-private-endpoints.sh (the issuer): approving it is the DEPLOY's job,
# never an operator's (auto-bind-by-default.md).
#
# WHAT IT APPROVES. Only Pending connections whose PRIVATE ENDPOINT RESOURCE ID is Front Door's managed
# private endpoint (resource group eafd-<...>, in a subscription other than the gateway's) AND whose description
# carries the origin's requestMessage ("Front Door Premium -> stamp Application Gateway ...", afd-fhir.bicep).
# The description alone is attacker-controlled text and is never enough. Every other Pending connection is
# SKIPPED, left Pending, and logged with a warning; it never fails the run and is never approved.
#
# HONESTY (deploy-integrity.md R6/R7). Every az exit status is captured and classified. A read that fails is an
# UNKNOWN that exits non-zero, never "nothing pending". The CLI form is the one Learn documents for this resource
# type (az network private-endpoint-connection list --name --resource-group --type
# Microsoft.Network/applicationgateways, azure/frontdoor/how-to-enable-private-link-application-gateway).
#
# USAGE
#   bash scripts/csa-loom/approve-agw-private-endpoints.sh \
#        --gateway-id <resource id of the Application Gateway> [--timeout-seconds 600] [--require-one]
#
#   --require-one  fail if no Front Door connection ever appeared (Front Door is known to be in play, so zero
#                  connections means the origin never raised its request: a real defect, not a no-op).
#
# Exit codes:
#   0  a Front Door connection exists, is Approved, and nothing else is Pending
#   1  could not READ or APPROVE, or an unrecognised connection is Pending: an UNKNOWN or a refusal, stated as one
#   2  --require-one was set and no Front Door connection ever appeared
#   3  usage
# -----------------------------------------------------------------------------
set -uo pipefail

GW_ID=""
BUDGET=600
REQUIRE_ONE=0
INTERVAL=15
MARKER="Front Door Premium"

while [ $# -gt 0 ]; do
  case "$1" in
    --gateway-id) GW_ID="${2:-}"; shift 2 ;;
    --timeout-seconds) BUDGET="${2:-600}"; shift 2 ;;
    --interval-seconds) INTERVAL="${2:-15}"; shift 2 ;;
    --require-one) REQUIRE_ONE=1; shift ;;
    -h|--help) sed -n '1,40p' "$0"; exit 0 ;;
    *) echo "approve-agw-private-endpoints: unknown argument '$1'" >&2; exit 3 ;;
  esac
done

if [ -z "$GW_ID" ]; then
  echo "::error::approve-agw-private-endpoints: --gateway-id <Application Gateway resource id> is required." >&2
  exit 3
fi

# /subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Network/applicationGateways/<name>
GW_SUB="$(printf '%s' "$GW_ID" | awk -F/ '{print $3}')"
GW_RG="$(printf '%s' "$GW_ID" | awk -F/ '{print $5}')"
GW_NAME="${GW_ID##*/}"
if [ -z "$GW_SUB" ] || [ -z "$GW_RG" ] || [ -z "$GW_NAME" ] || ! printf '%s' "$GW_ID" | grep -qi '/providers/Microsoft.Network/applicationGateways/'; then
  echo "::error::approve-agw-private-endpoints: '${GW_NAME}' is not a Microsoft.Network/applicationGateways resource id, so no connection list can be read. Refusing to guess." >&2
  exit 3
fi

DEADLINE=$(( $(date +%s) + BUDGET ))
APPROVED=0
ATTEMPT=0

echo "[agw-pe] approving the Front Door private-endpoint connection on gateway '${GW_NAME}' (budget ${BUDGET}s)"

while :; do
  ATTEMPT=$(( ATTEMPT + 1 ))

  # The exit status is the verdict: capture it BEFORE any pipe can replace it.
  LIST_RAW="$(az network private-endpoint-connection list --name "$GW_NAME" --resource-group "$GW_RG" --subscription "$GW_SUB" \
    --type Microsoft.Network/applicationgateways -o json 2>&1)"
  LIST_RC=$?
  LIST_OUT="$(printf '%s' "$LIST_RAW" | grep -v '^WARNING')"
  if [ "$LIST_RC" -ne 0 ] || ! printf '%s' "$LIST_OUT" | jq -e 'type == "array"' >/dev/null 2>&1; then
    echo "::error::approve-agw-private-endpoints: could not READ the private-endpoint connections on '${GW_NAME}' (az exit ${LIST_RC}): $(printf '%s' "$LIST_OUT" | tr -d '\r' | tr '\n' ' ' | cut -c1-300). This is an UNKNOWN: it does NOT establish that nothing is pending. Check that the deploy identity can read Microsoft.Network/applicationGateways/privateEndpointConnections (Network Contributor or Contributor on the stamp resource group)." >&2
    exit 1
  fi

  # WHICH CONNECTION IS FRONT DOOR'S. A description is attacker-controlled text (anyone who knows the gateway resource id can request a
  # private endpoint with any message), so it is NOT identity. Identity is the private endpoint resource id: Front Door's managed private
  # endpoint lives in a Microsoft-owned subscription, in a resource group named eafd-<...>, as privateEndpoints/<guid>. Measured
  # 2026-11-29 on a live Front Door -> Container Apps connection: /subscriptions/<ms-sub>/resourceGroups/eafd-Prod-eastus2/providers/
  # Microsoft.Network/privateEndpoints/<guid>, description = the origin's requestMessage. A connection counts only when ALL hold: that
  # id shape, a subscription other than the gateway's own, and the request message marker. Residual: an attacker who builds an
  # "eafd-*" resource group in their own subscription AND copies the message still matches; the id check removes the trivial spoof, not that.
  # shellcheck disable=SC2016  # a jq program: its $gwsub / $m are jq variables, not shell ones
  ISFD='def pe: (.privateEndpoint.id // .properties.privateEndpoint.id // ""); def st: (.privateLinkServiceConnectionState // .properties.privateLinkServiceConnectionState // {}); def isfd: (pe | test("/resourceGroups/eafd-[^/]+/providers/Microsoft.Network/privateEndpoints/[^/]+$"; "i")) and ((pe | split("/")[2]) != $gwsub) and ((st.description // "") | contains($m));'
  FD_PENDING="$(printf '%s' "$LIST_OUT" | jq -r --arg m "$MARKER" --arg gwsub "$GW_SUB" "$ISFD"' .[] | select(st.status=="Pending" and isfd) | .id')"
  SKIPPED_PENDING="$(printf '%s' "$LIST_OUT" | jq -r --arg m "$MARKER" --arg gwsub "$GW_SUB" "$ISFD"' .[] | select(st.status=="Pending" and (isfd | not)) | (.name + " (private endpoint: " + (pe | split("/") | .[4:5] | join("")) + ", description: " + ((st.description // "none") | .[0:60]) + ")")')"
  FD_APPROVED="$(printf '%s' "$LIST_OUT" | jq --arg m "$MARKER" --arg gwsub "$GW_SUB" "$ISFD"' [.[] | select(st.status=="Approved" and isfd)] | length')"

  if [ -n "${SKIPPED_PENDING:-}" ] && [ -z "${SKIP_LOGGED:-}" ]; then
    SKIP_LOGGED=1
    echo "::warning::approve-agw-private-endpoints: SKIPPED, left Pending, not approved (not Front Door's private endpoint by id; this gateway fronts PHI): ${SKIPPED_PENDING}. Reject it if it is not expected." >&2
  fi

  if [ -n "${FD_PENDING:-}" ]; then
    while IFS= read -r conn; do
      [ -z "$conn" ] && continue
      echo "[agw-pe] approving Front Door connection '${conn##*/}'"
      APV_OUT="$(az network private-endpoint-connection approve --id "$conn" \
        --description "Auto-approved by CSA Loom deploy (Front Door Premium -> stamp Application Gateway)" -o none 2>&1)"
      APV_RC=$?
      if [ "$APV_RC" -ne 0 ]; then
        echo "::error::approve-agw-private-endpoints: APPROVE failed for '${conn##*/}' on '${GW_NAME}' (az exit ${APV_RC}): $(printf '%s' "$APV_OUT" | tr -d '\r' | tr '\n' ' ' | cut -c1-300). Front Door answers 502/504 on the FHIR host until this connection is Approved, so this is not skippable." >&2
        exit 1
      fi
      APPROVED=$(( APPROVED + 1 ))
    done <<< "$FD_PENDING"
    # Re-read next loop turn: success is a READ-BACK showing Approved and nothing Pending, never the approve call's exit alone.
    # At least a few read-backs after an approval whatever the budget says (the budget may be spent already): the verdict is the
    # read-back, so it must get its chance. Bounded: 6 rounds.
    APPROVE_ROUNDS=$(( ${APPROVE_ROUNDS:-0} + 1 ))
    [ "$APPROVE_ROUNDS" -ge 6 ] && break
    sleep 5
    continue
  fi

  if [ "${FD_APPROVED:-0}" -gt 0 ]; then
    echo "::notice::approve-agw-private-endpoints: the Front Door connection on '${GW_NAME}' is Approved (approved ${APPROVED} in this run); nothing pending."
    exit 0
  fi

  NOW=$(date +%s)
  if [ "$NOW" -ge "$DEADLINE" ]; then break; fi
  echo "[agw-pe] attempt ${ATTEMPT}: no Front Door connection on '${GW_NAME}' yet (Front Door raises it after the origin is created); waiting ${INTERVAL}s"
  SLEEP=$INTERVAL
  REMAIN=$(( DEADLINE - NOW ))
  [ "$REMAIN" -lt "$SLEEP" ] && SLEEP=$REMAIN
  sleep "$SLEEP"
done

if [ "$APPROVED" -gt 0 ]; then
  echo "::error::approve-agw-private-endpoints: approved ${APPROVED} connection(s) on '${GW_NAME}' but the read-back within ${BUDGET}s never showed one Approved with nothing Pending. The approve call succeeded; the state did not change. Not established: why." >&2
  exit 1
fi
if [ "$REQUIRE_ONE" = "1" ]; then
  echo "::error::approve-agw-private-endpoints: NO Front Door private-endpoint connection appeared on '${GW_NAME}' within ${BUDGET}s (read ${ATTEMPT} times; a connection counts only when its private endpoint id is eafd-* and its description contains '${MARKER}'). Either the origin did not raise its request (its privateLink.id or groupId does not match this gateway and its frontend IP configuration), or the request message is not carried in the connection description. The FHIR host answers 502/504 until a Front Door connection exists and is Approved." >&2
  exit 2
fi
echo "::notice::approve-agw-private-endpoints: no Front Door connection on '${GW_NAME}' within ${BUDGET}s; nothing to approve (Front Door not enabled for this deploy)."
exit 0
