#!/usr/bin/env bash
# LHDS pre-publish gate (#5563): every FHIR engine on the stamp runs the image the control plane pins.
#
# WHY: the PDP role map grants $batch/$transaction (#5569). That is safe only on engines running the image that carries per-entry
# authorization, and the role map reaches the PDP only through the bundle health-pdp-bundle-publish.yml publishes. This gate runs
# BEFORE that publish and covers ALL engines on the stamp (an existing tenant, e.g. a kept demo tenant, included), not only the
# probe's own two tenants.
#
# THE PIN: LOOM_HEALTH_CP_FHIR_IMAGE on the loom-health-cp container app (ARM, core `az resource show`). Unreadable, absent, or not
# a `...@sha256:<64 hex>` digest reference = FAIL CLOSED (unlike the probe step, a missing pin is not a warning here).
#
# THE ENGINES: one `az aks command invoke` on aks-lhds-<stamp>: kubectl get pods in namespace loom-health with selector
# `app,loom.health/tenant` (label EXISTENCE, any value). Lifted from apps/loom-health-cp/src/jobs/fhir-engine-host.ts: engine pods
# carry app=fhir-<slug> and loom.health/tenant=<slug>; the PG-admin Job pods carry the tenant label but NOT `app`, so requiring both
# selects exactly the engines (the script also skips any pod whose app label is not fhir-*). The FHIR container is `hapi`
# (ENGINE_CONTAINER in lhds-fhir-crud-probe-run.mjs).
#
# VERDICT: PASS only if >= 1 engine pod exists and EVERY engine pod's hapi imageID digest equals the pin's digest. A mismatch names
# the pod, tenant, digest and pin. An answer that cannot be read is FAIL and says it does not know (R7). A non-pass is re-read up to
# ENGINES_ATTEMPTS times, ENGINES_INTERVAL_S apart (an old pod still terminating during a rollout is a temporary mismatch).
#
# Env: STAMP_ID, STAMP_RG, STAMP_SUB (required); ENGINES_ATTEMPTS (default 12); ENGINES_INTERVAL_S (default 30);
#      ENGINES_NAMESPACE (default loom-health); ENGINES_CONTAINER (default hapi).
# Exit: 0 pass, 1 fail.
set -uo pipefail

: "${STAMP_ID:?STAMP_ID is required}"
: "${STAMP_RG:?STAMP_RG is required}"
: "${STAMP_SUB:?STAMP_SUB is required}"
ATTEMPTS="${ENGINES_ATTEMPTS:-12}"
INTERVAL="${ENGINES_INTERVAL_S:-30}"
NS="${ENGINES_NAMESPACE:-loom-health}"
CONTAINER="${ENGINES_CONTAINER:-hapi}"
[[ "$ATTEMPTS" =~ ^[0-9]{1,3}$ && "$ATTEMPTS" -ge 1 ]] || { echo "::error::ENGINES_ATTEMPTS must be 1-999"; exit 1; }
[[ "$INTERVAL" =~ ^[0-9]{1,4}$ ]] || { echo "::error::ENGINES_INTERVAL_S must be 0-9999"; exit 1; }

WORK="$(mktemp -d)"
if [ -z "$WORK" ] || [ ! -d "$WORK" ]; then echo "::error::could not create a temp dir; the engines were not checked"; exit 1; fi
trap 'rm -rf "$WORK"' EXIT

fail() { echo "::error::$*"; exit 1; }

# --- the pin -------------------------------------------------------------------------------------------------------------
az resource show -g "$STAMP_RG" -n loom-health-cp --resource-type Microsoft.App/containerApps --subscription "$STAMP_SUB" -o json > "$WORK/cp.json" 2> "$WORK/cp.err"
rc=$?
if [ "$rc" -ne 0 ]; then
  fail "engines NOT established: could not read loom-health-cp in $STAMP_RG (az exit $rc: $(head -c 300 "$WORK/cp.err")). The pin is unknown, so no engine was judged and nothing may be published."
fi
PIN="$(jq -r '[.properties.template.containers[]?.env[]? | select(.name == "LOOM_HEALTH_CP_FHIR_IMAGE") | .value] | first // ""' < "$WORK/cp.json" 2> "$WORK/jq.err")"
rc=$?
if [ "$rc" -ne 0 ]; then
  fail "engines NOT established: loom-health-cp answered but its env could not be parsed (jq exit $rc: $(head -c 200 "$WORK/jq.err")). The pin is unknown."
fi
PIN="${PIN//$'\r'/}"
[ -n "$PIN" ] || fail "engines NOT established: loom-health-cp in $STAMP_RG has no LOOM_HEALTH_CP_FHIR_IMAGE, so there is no pin to compare the engines with."
if ! [[ "$PIN" =~ ^[a-z0-9][a-z0-9./:_-]{0,200}@sha256:[0-9a-f]{64}$ ]]; then
  fail "the control plane pin '${PIN:0:220}' is not an image@sha256:<64 hex> digest reference. A tag can move, so no engine can be judged against it; pin the image by digest."
fi
PIN_DIGEST="sha256:${PIN##*@sha256:}"
echo "control plane FHIR engine pin: $PIN"

# --- the engines ---------------------------------------------------------------------------------------------------------
JP='{range .items[*]}{.metadata.name}{" "}{.metadata.labels.app}{" "}{.metadata.labels.loom\.health/tenant}{" "}{.status.containerStatuses[?(@.name=="'"$CONTAINER"'")].imageID}{"\n"}{end}'
KCMD="kubectl get pods -n '$NS' -l 'app,loom.health/tenant' -o jsonpath='$JP'"

VERDICT=""
DETAIL=""
read_once() { # sets VERDICT (pass|mismatch|unknown) and DETAIL
  VERDICT="unknown"; DETAIL=""
  az aks command invoke -g "$STAMP_RG" -n "aks-lhds-${STAMP_ID}" --subscription "$STAMP_SUB" --command "$KCMD" -o json > "$WORK/inv.json" 2> "$WORK/inv.err"
  local rc=$?
  if [ "$rc" -ne 0 ]; then DETAIL="az aks command invoke exited $rc: $(head -c 300 "$WORK/inv.err")"; return; fi
  local pexit logs
  pexit="$(jq -r '.exitCode // "none"' < "$WORK/inv.json" 2> "$WORK/jq.err")"; rc=$?
  if [ "$rc" -ne 0 ]; then DETAIL="the invoke answer was not JSON (jq exit $rc)"; return; fi
  logs="$(jq -r '.logs // ""' < "$WORK/inv.json" 2> "$WORK/jq.err")"
  # jq.exe on a Windows runner ends lines with CRLF; drop the CR so a digest never carries one.
  logs="${logs//$'\r'/}"; pexit="${pexit//$'\r'/}"
  if [ "$pexit" != "0" ]; then
    case "$logs" in
      *[Ff]orbidden*) DETAIL="kubectl was Forbidden (pod exit $pexit): the engines are not established" ;;
      *) DETAIL="kubectl did not succeed (pod exit $pexit): the engines are not established: $(printf '%s' "$logs" | head -c 300)" ;;
    esac
    return
  fi
  local n=0 bad="" line pod app tenant id d
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    read -r pod app tenant id <<< "$line"
    case "$app" in fhir-*) ;; *) continue ;; esac
    n=$((n + 1))
    d=""
    if [[ "$id" =~ (sha256:[0-9a-f]{64})$ ]]; then d="${BASH_REMATCH[1]}"; fi
    if [ -z "$d" ]; then DETAIL="pod $pod (tenant ${tenant:-?}) reported no sha256 imageID for container $CONTAINER; its image is not established"; return; fi
    if [ "$d" != "$PIN_DIGEST" ]; then bad="${bad}pod $pod (tenant ${tenant:-?}) runs $d, pinned $PIN_DIGEST; "; fi
  done <<< "$logs"
  if [ "$n" -eq 0 ]; then DETAIL="no FHIR engine pod (app=fhir-*, label loom.health/tenant) was listed in namespace $NS: nothing to certify"; return; fi
  if [ -n "$bad" ]; then VERDICT="mismatch"; DETAIL="$bad"; return; fi
  VERDICT="pass"; DETAIL="$n engine pod(s), all on $PIN_DIGEST"
}

i=1
while :; do
  read_once
  echo "read $i/$ATTEMPTS: $VERDICT: $DETAIL"
  [ "$VERDICT" = "pass" ] && break
  [ "$i" -ge "$ATTEMPTS" ] && break
  i=$((i + 1))
  sleep "$INTERVAL"
done

if [ "$VERDICT" = "pass" ]; then echo "engines pinned: $DETAIL"; exit 0; fi
fail "engines are not all on the pinned image after $ATTEMPTS read(s) ($VERDICT): $DETAIL The PDP bundle (which grants \$batch/\$transaction) must not be published."
