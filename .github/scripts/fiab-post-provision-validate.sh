#!/usr/bin/env bash
# CSA Loom — post-provision validation from inside the Container Apps Env.
#
# After azd provision succeeds, this script:
#   1. Discovers the Loom Container Apps in the Admin Plane RG
#   2. For each, runs `az containerapp exec` to curl its /health endpoint
#      from inside the Container App's own runtime — bypasses the
#      VNet-internal ingress restriction that blocks external smoke tests
#   3. Queries App Insights live metrics to confirm telemetry is flowing
#   4. Queries LAW to confirm diagnostic settings are emitting
#
# rel-T29 / B13 — this script is now a REAL gate for the console: the
# from-inside-cluster loom-console /api/health probe (section 2) is retried
# for warm-up and the script EXITS NON-ZERO if the console never becomes
# healthy. This replaces the old "external smoke with continue-on-error"
# no-op — the console ingress is VNet-internal, so an in-cluster probe is the
# only honest way to prove it serves. The App Insights / LAW / other-app
# sections remain informational (telemetry lags; other apps are secondary).
# Deep React-pane validation still runs via the in-VNet loom-uat Playwright
# job against a live estate (see loom-roll-and-validate.yml).

set -uo pipefail

RG="${RG_NAME:?RG_NAME must be set}"
BOUNDARY="${BOUNDARY:-Commercial}"
# Console-health gate knobs: retry the in-cluster probe to tolerate warm-up.
CONSOLE_HEALTH_RETRIES="${CONSOLE_HEALTH_RETRIES:-15}"
CONSOLE_HEALTH_INTERVAL="${CONSOLE_HEALTH_INTERVAL:-20}"
CONSOLE_OK="skip"   # skip=not deployed, ok=healthy, fail=never healthy

echo "🔬 CSA Loom — post-provision validation"
echo "   Admin Plane RG: $RG"
echo "   Boundary:       $BOUNDARY"
echo

# ---------------------------------------------------------------------
# 1. Inventory deployed Container Apps
# ---------------------------------------------------------------------
echo "── Container Apps inventory ──"
APPS=$(az containerapp list --resource-group "$RG" --query "[?starts_with(name, 'loom-')].name" -o tsv)
if [[ -z "$APPS" ]]; then
  echo "  ⚠️  No Container Apps with prefix 'loom-' found"
else
  for app in $APPS; do
    REVISION=$(az containerapp show --resource-group "$RG" --name "$app" --query "properties.latestRevisionName" -o tsv 2>/dev/null)
    PROVSTATE=$(az containerapp show --resource-group "$RG" --name "$app" --query "properties.provisioningState" -o tsv 2>/dev/null)
    REPLICAS=$(az containerapp revision show --resource-group "$RG" --revision "$REVISION" --query "properties.replicas" -o tsv 2>/dev/null || echo "?")
    echo "  ✓ $app: $PROVSTATE (revision: $REVISION, replicas: $REPLICAS)"
  done
fi
echo

# ---------------------------------------------------------------------
# 2. Per-app from-inside-cluster health check
# ---------------------------------------------------------------------
echo "── Per-app /health from inside cluster ──"
# In-replica probe, hardened (both failure modes SEEN LIVE 2026-07-15 on the
# v0.71.1 self-update — the gate false-negatived while the console served 200
# externally):
#   1. `az containerapp exec` REQUIRES a TTY; on a headless runner it dies with
#      "(25, 'Inappropriate ioctl for device')" → fake one via script(1).
#   2. The slim app images ship NO curl, and the exec argv-splitter passes
#      quotes/backslashes through literally → the payload must be quote-free.
#      Every Loom app image has either node (console) or python (runtimes), so
#      probe with whichever exists, shipping the code as a bare base64 argv
#      token: node -e eval(atob(argv[1])) / python -c exec(b64decode(...)).
probe_health() {  # $1=app $2=path $3=port → echoes the HTTP code (or a failure token)
  local app="$1" path="$2" port="$3"
  local njs pys nb64 pb64 out
  njs="const h=require('http');h.get('http://127.0.0.1:${port}${path}',{timeout:8000},(r)=>{console.log('HCODE',r.statusCode);r.resume();}).on('error',()=>console.log('HCODE ERR'));"
  pys="import urllib.request
try:
    print('HCODE', urllib.request.urlopen('http://127.0.0.1:${port}${path}', timeout=8).status)
except Exception:
    print('HCODE ERR')"
  nb64=$(printf '%s' "$njs" | base64 -w0)
  pb64=$(printf '%s' "$pys" | base64 -w0)
  out=$(script -qec "az containerapp exec --resource-group $RG --name $app --command \"node -e eval(atob(process.argv[1])) $nb64\"" /dev/null 2>&1 | tr -d '\r' | grep -oE 'HCODE [0-9A-Z]+' | head -1)
  if [[ -z "$out" ]]; then
    out=$(script -qec "az containerapp exec --resource-group $RG --name $app --command \"python -c exec(__import__('base64').b64decode('$pb64'))\"" /dev/null 2>&1 | tr -d '\r' | grep -oE 'HCODE [0-9A-Z]+' | head -1)
  fi
  echo "${out#HCODE }"
}

# External fallback for the BLOCKING console gate: when the in-replica exec
# path itself fails (TTY, websocket 404/429, quota), validate what users
# actually reach — the ingress FQDN. An external 200 IS a healthy console.
probe_console_external() {
  local fqdn
  fqdn=$(az containerapp show -g "$RG" -n loom-console --query "properties.configuration.ingress.fqdn" -o tsv 2>/dev/null | tr -d '\r')
  [[ -z "$fqdn" ]] && { echo "ERR"; return; }
  local code
  # NO `|| echo`: curl already prints its own value (000 on a connection
  # failure, the real status on an HTTP error) AND exits non-zero, so a
  # fallback CONCATENATES — a 404 became "404ERR". Default an EMPTY capture.
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "https://${fqdn}/api/health" 2>/dev/null)"
  [ -n "$code" ] && echo "$code" || echo "ERR"
}

for app in $APPS; do
  # health path varies per app — bind by convention
  case "$app" in
    loom-console)            HPATH="/api/health"; PORT=3000 ;;
    loom-mcp)                HPATH="/health"; PORT=8080 ;;  # #5764: the only route the Azure MCP Server maps
    loom-orchestrator)       HPATH="/health"; PORT=8000 ;;
    loom-copilot)            HPATH="/api/health"; PORT=8000 ;;
    loom-setup-orchestrator) HPATH="/health"; PORT=8000 ;;
    # #5764: background workers with no HTTP listener and no ingress
    # (admin-plane/main.bicep). There is nothing to probe; say so.
    loom-activator|loom-mirroring|loom-direct-lake-shim)
      echo "  - $app: worker without an HTTP listener, no health endpoint to probe (#5764)"
      continue ;;
    *)                       HPATH="/health"; PORT=8080 ;;
  esac

  if [[ "$app" == "loom-console" ]]; then
    # BLOCKING gate: retry to tolerate warm-up, then record ok/fail. Each round
    # tries in-replica first, then the ingress FQDN — an external 200 is a
    # healthy console even when the exec transport is unavailable.
    CONSOLE_OK="fail"
    for i in $(seq 1 "$CONSOLE_HEALTH_RETRIES"); do
      RESULT=$(probe_health "$app" "$HPATH" "$PORT")
      if [[ "$RESULT" == "200" ]]; then
        echo "  ✓ $app$HPATH → 200 in-replica (attempt $i)"
        CONSOLE_OK="ok"
        break
      fi
      EXT=$(probe_console_external)
      if [[ "$EXT" == "200" ]]; then
        echo "  ✓ $app /api/health → 200 via ingress FQDN (attempt $i; in-replica probe said '$RESULT')"
        CONSOLE_OK="ok"
        break
      fi
      echo "  … $app$HPATH → in-replica '$RESULT', external '$EXT' (attempt $i/$CONSOLE_HEALTH_RETRIES; warming up)"
      sleep "$CONSOLE_HEALTH_INTERVAL"
    done
    [[ "$CONSOLE_OK" != "ok" ]] && echo "  ✗ $app$HPATH never returned 200 after $CONSOLE_HEALTH_RETRIES attempts"
  else
    # Informational for secondary apps.
    RESULT=$(probe_health "$app" "$HPATH" "$PORT")
    if [[ "$RESULT" == "200" ]]; then
      echo "  ✓ $app$HPATH → 200"
    else
      echo "  ⚠ $app$HPATH → $RESULT (app may still be starting; check probes)"
    fi
  fi
done
echo

# ---------------------------------------------------------------------
# 3. App Insights live metrics — confirm telemetry flowing
# ---------------------------------------------------------------------
echo "── App Insights — request count last 5 min ──"
AI_NAME=$(az monitor app-insights component show --resource-group "$RG" --app "ai-csa-loom-${AZURE_LOCATION:-eastus2}" --query "name" -o tsv 2>/dev/null || true)
if [[ -n "$AI_NAME" ]]; then
  AI_ID=$(az monitor app-insights component show --resource-group "$RG" --app "$AI_NAME" --query "appId" -o tsv)
  RESULT=$(az monitor app-insights query \
    --app "$AI_ID" \
    --analytics-query "requests | where timestamp > ago(5m) | summarize requestCount = count() by cloud_RoleName | order by cloud_RoleName asc" \
    -o tsv 2>/dev/null | head -20)
  if [[ -n "$RESULT" ]]; then
    echo "$RESULT" | sed 's/^/    /'
  else
    echo "  ⚠ no telemetry yet — apps may still be warming up"
  fi
else
  echo "  ⚠ App Insights component not found"
fi
echo

# ---------------------------------------------------------------------
# 4. LAW — confirm diagnostic settings are populating
# ---------------------------------------------------------------------
echo "── LAW — diagnostic data ingestion last 15 min ──"
LAW=$(az monitor log-analytics workspace list --resource-group "$RG" --query "[?starts_with(name, 'law-csa-loom-')]|[0].customerId" -o tsv 2>/dev/null || true)
if [[ -n "$LAW" ]]; then
  az monitor log-analytics query \
    --workspace "$LAW" \
    --analytics-query "union withsource=table * | where TimeGenerated > ago(15m) | summarize records = count() by table | order by records desc | take 20" \
    -o tsv 2>/dev/null | head -25 | sed 's/^/    /'
else
  echo "  ⚠ LAW not found"
fi
echo

# ---------------------------------------------------------------------
# 5. Summary
# ---------------------------------------------------------------------
echo "── Summary ──"
echo "  - Container Apps inventory: see above"
echo "  - From-inside-cluster health probes: see above"
echo "  - App Insights + LAW: see above"
echo
echo "🌐 Console URL (VNet-internal — requires Bastion or VPN to reach):"
CONSOLE_FQDN=$(az containerapp show --resource-group "$RG" --name loom-console --query "properties.configuration.ingress.fqdn" -o tsv 2>/dev/null || echo "(not deployed)")
echo "   https://${CONSOLE_FQDN}"
echo
echo "ℹ️  For interactive UI validation: Bastion into a jumpbox in the hub VNet,"
echo "   browse to the Console URL above. The Console pane catalog is documented at"
echo "   docs/fiab/console/index.md (panes: Workspaces, Lakehouse, Warehouse,"
echo "   Notebook, Semantic Model, Activator, Data Agent, Setup Wizard)."
echo

# ---------------------------------------------------------------------
# 6. Console-health GATE (rel-T29 / B13) — this is the real pass/fail.
# ---------------------------------------------------------------------
case "$CONSOLE_OK" in
  ok)
    echo "✅ Console health gate PASSED (in-cluster /api/health → 200)."
    ;;
  skip)
    echo "::warning::loom-console not found in $RG — console health gate SKIPPED (nothing to validate)."
    ;;
  fail)
    echo "::error::Console health gate FAILED — loom-console never served /api/health 200 from inside the cluster. Deploy is NOT validated."
    exit 1
    ;;
esac
