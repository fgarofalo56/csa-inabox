#!/usr/bin/env bash
# =============================================================================
# approve-pls-private-endpoints.sh - approve the Front Door -> FHIR edge router
#                                    Private Link Service connection (#5495, #5558).
# =============================================================================
#
# WHY. The tenant FHIR base is served through Front Door Premium (afd-fhir.bicep). Its origin is a Private Link Service that AKS
# creates on the FHIR edge router's internal load balancer (edge-router.bicep). Front Door raises a private-endpoint connection on
# that service; it stays Pending until approved and ARM does not approve it (a deploymentScript cannot run where policy forces
# storage shared-key access off, #3203). Same pattern as approve-cae-private-endpoints.sh (the issuer): approving it is the
# DEPLOY's job, never an operator's (auto-bind-by-default.md). This script replaces approve-agw-private-endpoints.sh (the
# stamp App Gateway is network-isolated and cannot be a Private Link target, P0 #5560).
#
# WHAT IT APPROVES (#5558: the previous filter was spoofable). A connection is Front Door's only when ALL hold:
#   1. its private endpoint id has the shape Front Door's managed endpoint has: resource group eafd-<...>, privateEndpoints/<guid>
#      (measured 2026-11-29 on a live Front Door -> Container Apps connection);
#   2. that endpoint is in a subscription OTHER than the Private Link Service's own;
#   3. its description EQUALS --request-message exactly (afd-fhir.bicep output requestMessage: profile, endpoint and a hash of the
#      profile id). Equality, not "contains": the old marker was a fixed prefix anyone could write.
#      APPROVING OVERWRITES THE DESCRIPTION with the approver's --description (measured, deploy-health run 46540354754: the run
#      approved Front Door's connection, re-read it, no longer recognised it, and refused it as a stray). So the approval passes
#      --request-message itself as the description, and an Approved connection keeps matching on every later run. The one
#      exception is LEGACY_APPROVAL below: an Approved connection carrying the note an earlier version of this script wrote.
#      Only the service owner can approve, so an APPROVED connection carrying that exact note was approved by this deploy; a
#      PENDING one carrying it is text a requester chose, and is a stray.
# Conditions 1 and 3 are text an attacker with the service alias could reproduce, so they are not trusted alone:
#   4. exactly ONE connection may match and be Pending, and
#   5. ANY other connection that is Pending or Approved FAILS the run before anything is approved (exit 1, "fail closed"). It is
#      not skipped: an approved stray is a private path around the Front Door WAF, a pending stray is a decision for a human.
#      Reject it with: az network private-endpoint-connection reject --id <id> --description "..."
# A Rejected or Disconnected connection is history and is ignored.
#
# SUBSCRIPTION-RESTRICTED APPROVAL (investigated, #5558). A Private Link Service can restrict who may request a connection by
# subscription (annotation azure-pls-visibility / azure-pls-auto-approval, Learn aks/internal-lb). That cannot identify Front Door:
# its private endpoint is hosted in a subscription Microsoft manages (Learn azure/frontdoor/private-link: opening the endpoint in
# the portal fails "because the private endpoint is hosted within a subscription managed by Azure Front Door"), which Learn does not
# name and which is not stable. So no subscription list is set; edge-router.bicep leaves visibility at its most restrictive default
# (RBAC only) and auto-approval empty, and THIS filter is the control.
#
# HONESTY (deploy-integrity.md R6/R7). Every az exit status is captured and classified. A read that fails is an UNKNOWN that exits
# non-zero, never "nothing pending". The CLI form is Learn's: az network private-endpoint-connection list --name <pls> --resource-group
# <rg> --type Microsoft.Network/privateLinkServices.
#
# USAGE
#   bash scripts/csa-loom/approve-pls-private-endpoints.sh \
#        --pls-id <resource id of the Private Link Service> --request-message "<exact origin request message>" \
#        [--timeout-seconds 600] [--interval-seconds 15] [--require-one]
#
#   --require-one  fail if no Front Door connection ever appeared (Front Door is known to be in play, so zero
#                  connections means the origin never raised its request: a real defect, not a no-op).
#
# Exit codes:
#   0  exactly one Front Door connection exists, is Approved, and no other connection is Pending or Approved
#   1  could not READ or APPROVE; or a connection that is not Front Door's is Pending or Approved; or more than one candidate
#   2  --require-one was set and no Front Door connection ever appeared
#   3  usage
# -----------------------------------------------------------------------------
set -uo pipefail

PLS_ID=""
MESSAGE=""
BUDGET=600
REQUIRE_ONE=0
INTERVAL=15

while [ $# -gt 0 ]; do
  case "$1" in
    --pls-id) PLS_ID="${2:-}"; shift 2 ;;
    --request-message) MESSAGE="${2:-}"; shift 2 ;;
    --timeout-seconds) BUDGET="${2:-600}"; shift 2 ;;
    --interval-seconds) INTERVAL="${2:-15}"; shift 2 ;;
    --require-one) REQUIRE_ONE=1; shift ;;
    -h|--help) sed -n '1,60p' "$0"; exit 0 ;;
    *) echo "approve-pls-private-endpoints: unknown argument '$1'" >&2; exit 3 ;;
  esac
done

if [ -z "$PLS_ID" ] || [ -z "$MESSAGE" ]; then
  echo "::error::approve-pls-private-endpoints: --pls-id <Private Link Service resource id> and --request-message <the origin's exact request message> are both required. Without the message there is no way to tell Front Door's connection from anyone else's, so nothing is approved." >&2
  exit 3
fi

# /subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Network/privateLinkServices/<name>
PLS_SUB="$(printf '%s' "$PLS_ID" | awk -F/ '{print $3}')"
PLS_RG="$(printf '%s' "$PLS_ID" | awk -F/ '{print $5}')"
PLS_NAME="${PLS_ID##*/}"
if [ -z "$PLS_SUB" ] || [ -z "$PLS_RG" ] || [ -z "$PLS_NAME" ] || ! printf '%s' "$PLS_ID" | grep -qi '/providers/Microsoft.Network/privateLinkServices/'; then
  echo "::error::approve-pls-private-endpoints: '${PLS_NAME}' is not a Microsoft.Network/privateLinkServices resource id, so no connection list can be read. Refusing to guess." >&2
  exit 3
fi

DEADLINE=$(( $(date +%s) + BUDGET ))
APPROVED=0
ATTEMPT=0
APPROVE_ROUNDS=0

echo "[pls-pe] approving the Front Door private-endpoint connection on Private Link Service '${PLS_NAME}' (budget ${BUDGET}s)"

while :; do
  ATTEMPT=$(( ATTEMPT + 1 ))

  # The exit status is the verdict: capture it BEFORE any pipe can replace it.
  LIST_RAW="$(az network private-endpoint-connection list --name "$PLS_NAME" --resource-group "$PLS_RG" --subscription "$PLS_SUB" \
    --type Microsoft.Network/privateLinkServices -o json 2>&1)"
  LIST_RC=$?
  LIST_OUT="$(printf '%s' "$LIST_RAW" | grep -v '^WARNING')"
  if [ "$LIST_RC" -ne 0 ] || ! printf '%s' "$LIST_OUT" | jq -e 'type == "array"' >/dev/null 2>&1; then
    echo "::error::approve-pls-private-endpoints: could not READ the private-endpoint connections on '${PLS_NAME}' (az exit ${LIST_RC}): $(printf '%s' "$LIST_OUT" | tr -d '\r' | tr '\n' ' ' | cut -c1-300). This is an UNKNOWN: it does NOT establish that nothing is pending. Check that the deploy identity can read Microsoft.Network/privateLinkServices/privateEndpointConnections (Network Contributor or Contributor on the AKS node resource group) and that the service exists (AKS creates it when the edge router manifest is applied)." >&2
    exit 1
  fi

  # The note an earlier version of this script wrote as the approval description (see condition 3 above). Accepted ONLY on an Approved
  # connection that also passes conditions 1 and 2.
  LEGACY_APPROVAL='Auto-approved by CSA Loom deploy (Front Door Premium -> FHIR edge router Private Link Service)'
  # shellcheck disable=SC2016  # a jq program: its $plssub / $m / $legacy are jq variables, not shell ones
  ISFD='def pe: (.privateEndpoint.id // .properties.privateEndpoint.id // ""); def st: (.privateLinkServiceConnectionState // .properties.privateLinkServiceConnectionState // {}); def live: (st.status == "Pending" or st.status == "Approved"); def isfd: (pe | test("/resourceGroups/eafd-[^/]+/providers/Microsoft.Network/privateEndpoints/[^/]+$"; "i")) and ((pe | split("/")[2]) != $plssub) and (((st.description // "") == $m) or (st.status == "Approved" and (st.description // "") == $legacy));'
  # Anything live (Pending or Approved) that is NOT Front Door's: fail closed BEFORE approving anything.
  STRAY="$(printf '%s' "$LIST_OUT" | jq -r --arg m "$MESSAGE" --arg plssub "$PLS_SUB" --arg legacy "$LEGACY_APPROVAL" "$ISFD"' .[] | select(live and (isfd | not)) | (.name + " [" + st.status + "] (private endpoint: " + (pe | split("/") | .[4:5] | join("")) + ", description: " + ((st.description // "none") | .[0:60]) + ")")')"
  FD_PENDING="$(printf '%s' "$LIST_OUT" | jq -r --arg m "$MESSAGE" --arg plssub "$PLS_SUB" --arg legacy "$LEGACY_APPROVAL" "$ISFD"' .[] | select(st.status=="Pending" and isfd) | .id')"
  FD_APPROVED="$(printf '%s' "$LIST_OUT" | jq --arg m "$MESSAGE" --arg plssub "$PLS_SUB" --arg legacy "$LEGACY_APPROVAL" "$ISFD"' [.[] | select(st.status=="Approved" and isfd)] | length')"
  FD_PENDING_N="$(printf '%s' "$LIST_OUT" | jq --arg m "$MESSAGE" --arg plssub "$PLS_SUB" --arg legacy "$LEGACY_APPROVAL" "$ISFD"' [.[] | select(st.status=="Pending" and isfd)] | length')"

  if [ -n "${STRAY:-}" ]; then
    echo "::error::approve-pls-private-endpoints: REFUSED, nothing approved. A connection that is not Front Door's own is Pending or Approved on '${PLS_NAME}' (a Front Door connection is a private endpoint in an eafd-* resource group of another subscription whose description equals the origin's request message; this service fronts PHI): ${STRAY}. An Approved stray is a private path that skips the Front Door WAF; a Pending one needs a human decision. Reject it (az network private-endpoint-connection reject --id <connection id> --description ...) if it is not expected, then re-run." >&2
    exit 1
  fi
  if [ "$(( ${FD_PENDING_N:-0} + ${FD_APPROVED:-0} ))" -gt 1 ]; then
    echo "::error::approve-pls-private-endpoints: AMBIGUOUS, nothing approved. ${FD_PENDING_N} Pending and ${FD_APPROVED} Approved connections on '${PLS_NAME}' all look like Front Door's; exactly one is expected. Disconnect or reject the extras (a recreated origin leaves its predecessor behind), then re-run." >&2
    exit 1
  fi

  if [ -n "${FD_PENDING:-}" ]; then
    conn="$FD_PENDING"
    echo "[pls-pe] approving Front Door connection '${conn##*/}'"
    # The description IS the request message: approving overwrites it, and condition 3 must still hold on the read-back below and on
    # every later run (run 46540354754 refused its own approval when this wrote a different note).
    APV_OUT="$(az network private-endpoint-connection approve --id "$conn" --description "$MESSAGE" -o none 2>&1)"
    APV_RC=$?
    if [ "$APV_RC" -ne 0 ]; then
      echo "::error::approve-pls-private-endpoints: APPROVE failed for '${conn##*/}' on '${PLS_NAME}' (az exit ${APV_RC}): $(printf '%s' "$APV_OUT" | tr -d '\r' | tr '\n' ' ' | cut -c1-300). Front Door answers 502/504 on the FHIR host until this connection is Approved, so this is not skippable." >&2
      exit 1
    fi
    APPROVED=$(( APPROVED + 1 ))
    # Re-read next loop turn: success is a READ-BACK showing Approved and nothing else live, never the approve call's exit alone.
    # At least a few read-backs after an approval whatever the budget says (the budget may be spent already): the verdict is the
    # read-back, so it must get its chance. Bounded: 6 rounds.
    APPROVE_ROUNDS=$(( APPROVE_ROUNDS + 1 ))
    [ "$APPROVE_ROUNDS" -ge 6 ] && break
    sleep 5
    continue
  fi

  if [ "${FD_APPROVED:-0}" -eq 1 ]; then
    echo "::notice::approve-pls-private-endpoints: the Front Door connection on '${PLS_NAME}' is Approved (approved ${APPROVED} in this run); no other connection is Pending or Approved."
    exit 0
  fi

  NOW=$(date +%s)
  if [ "$NOW" -ge "$DEADLINE" ]; then break; fi
  echo "[pls-pe] attempt ${ATTEMPT}: no Front Door connection on '${PLS_NAME}' yet (Front Door raises it after the origin is created); waiting ${INTERVAL}s"
  SLEEP=$INTERVAL
  REMAIN=$(( DEADLINE - NOW ))
  [ "$REMAIN" -lt "$SLEEP" ] && SLEEP=$REMAIN
  sleep "$SLEEP"
done

if [ "$APPROVED" -gt 0 ]; then
  echo "::error::approve-pls-private-endpoints: approved ${APPROVED} connection(s) on '${PLS_NAME}' but the read-back within ${BUDGET}s never showed exactly one Approved. The approve call succeeded; the state did not change. Not established: why." >&2
  exit 1
fi
if [ "$REQUIRE_ONE" = "1" ]; then
  echo "::error::approve-pls-private-endpoints: NO Front Door private-endpoint connection appeared on '${PLS_NAME}' within ${BUDGET}s (read ${ATTEMPT} times; a connection counts only when its private endpoint id is eafd-* in another subscription and its description equals the origin's request message). Either the origin did not raise its request (its privateLink.id does not name this service, or the service's visibility refuses Front Door: edge-router.bicep plsVisibility), or the request message is not carried in the connection description. The FHIR host answers 502/504 until a Front Door connection exists and is Approved." >&2
  exit 2
fi
echo "::notice::approve-pls-private-endpoints: no Front Door connection on '${PLS_NAME}' within ${BUDGET}s; nothing to approve (Front Door not enabled for this deploy)."
exit 0
