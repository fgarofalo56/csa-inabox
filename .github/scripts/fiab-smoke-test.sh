#!/usr/bin/env bash
# CSA Loom smoke test
# Used by .github/workflows/deploy-fiab-*.yml
#
# Validates that a freshly-deployed Loom Admin Plane responds with
# Console URL 200 + can create a workspace via REST + can run a
# sample query.
#
# Inputs (env):
#   CONSOLE_URL   required. The console base URL this runner can reach.
#   RG_NAME       the admin resource group. When set, Tests 4-7 read each
#                 backing app's OWN ingress from ARM (`az containerapp show`)
#                 instead of deriving it from CONSOLE_URL (#5759).
#   MCP_URL / ORCH_URL / SHIM_URL / ACTIVATOR_URL / MIRRORING_URL
#                 explicit per-app base URLs; each wins over RG_NAME.

set -euo pipefail

CONSOLE_URL="${CONSOLE_URL:?CONSOLE_URL must be set}"
BOUNDARY="${BOUNDARY:-Commercial}"
SKIP_DIRECT_LAKE_TEST="${SKIP_DIRECT_LAKE_TEST:-false}"
DEPLOY_PRINCIPAL_TOKEN="${DEPLOY_PRINCIPAL_TOKEN:-}"
RG_NAME="${RG_NAME:-}"

echo "🧪 CSA Loom smoke test"
echo "   Console URL: $CONSOLE_URL"
echo "   Boundary:    $BOUNDARY"
echo "   Admin RG:    ${RG_NAME:-(not set)}"
echo "   Skip Direct Lake test: $SKIP_DIRECT_LAKE_TEST"
echo

TESTS_PASSED=0
TESTS_FAILED=0
TESTS_SKIPPED=0
SMOKE_TMP="$(mktemp -d)"

fail() {
  echo "  ❌ FAIL: $1"
  TESTS_FAILED=$((TESTS_FAILED + 1))
}

pass() {
  echo "  ✅ PASS"
  TESTS_PASSED=$((TESTS_PASSED + 1))
}

skip() {
  echo "  ⏭️  SKIP — $1"
  TESTS_SKIPPED=$((TESTS_SKIPPED + 1))
}

# ---------------------------------------------------------------------------
# http_code — the ONLY way this script reads a status code.
#
# Every probe here used to be:
#     curl -fsS -o … -w "%{http_code}" … || echo "000"
# which is wrong twice over, both measured with real curl:
#
#   connection failure : curl PRINTS 000 and exits non-zero  -> "000000"
#   HTTP 401 with -f   : curl PRINTS 401 and exits 22        -> "401000"
#
# The second one is what made Test 2 unpassable. It asserts that /api/workspaces
# refuses an unauthenticated caller — i.e. a 401 is the SUCCESS case — but `-f`
# makes curl exit non-zero on exactly that response, so the fallback concatenated
# and the comparison against "401" could never match. The test failed when the
# auth gate was working, and also failed when it was broken (200 matches neither
# 401 nor 403). It could not pass. Nobody saw it, because the deploy ran this
# script under `continue-on-error: true` and threw the result away.
#
# NO `-f`: this script is INTERESTED in 4xx/5xx — they are answers, not errors.
# NO `|| echo`: curl already prints the right value in both failure modes; a
# fallback can only concatenate onto it. An EMPTY capture (curl absent, killed)
# is the one case that needs a default.
# ---------------------------------------------------------------------------
http_code() {
  local code
  code="$(curl -sS -w '%{http_code}' "$@" 2>/dev/null)" || true
  [ -n "$code" ] || code="000"
  printf '%s' "$code"
}

# ---------------------------------------------------------------------
# Test 1: Console health endpoint
# ---------------------------------------------------------------------
echo "Test 1: Console /api/health responds 200"
RESPONSE=$(http_code -o /tmp/health-resp --max-time 30 "${CONSOLE_URL}/api/health")
if [[ "$RESPONSE" != "200" ]]; then
  fail "got $RESPONSE expected 200; body: $(cat /tmp/health-resp 2>/dev/null || echo '(empty)')"
else
  pass
fi

# ---------------------------------------------------------------------
# Test 2: Workspaces list responds 200 (with auth) or 401 (without)
# ---------------------------------------------------------------------
echo "Test 2: /api/workspaces enforces auth"
RESPONSE=$(http_code -o /dev/null --max-time 30 "${CONSOLE_URL}/api/workspaces")
if [[ "$RESPONSE" != "401" && "$RESPONSE" != "403" ]]; then
  fail "expected 401/403 (unauth), got $RESPONSE — auth gate may be broken"
else
  pass
fi

# ---------------------------------------------------------------------
# Test 3: Workspaces create via Console REST (requires CI principal token)
# ---------------------------------------------------------------------
echo "Test 3: Workspace creation via Console REST"
if [[ -z "$DEPLOY_PRINCIPAL_TOKEN" ]]; then
  echo "  ⏭️  SKIP — DEPLOY_PRINCIPAL_TOKEN not set; skipping authed create"
else
  WORKSPACE_NAME="ci-smoke-$(date +%s)"
  # Uses http_code() like every other probe here (#3414). It used to be a raw
  # `curl -fsS … -w "%{http_code}" … || echo "000"`, which is BOTH defects the
  # helper above exists to prevent: on any non-2xx `-f` made curl exit non-zero,
  # so `|| echo` concatenated and the reported status was "400000"/"500000"
  # rather than a code — and `-f` also suppressed the body, so the `cat` in the
  # failure message below printed nothing. The test failed correctly and then
  # described the failure with a fabricated code and no evidence.
  RESPONSE=$(http_code -o /tmp/ws-resp --max-time 60 \
    -X POST "${CONSOLE_URL}/api/workspaces" \
    -H "Authorization: Bearer $DEPLOY_PRINCIPAL_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"name\":\"$WORKSPACE_NAME\",\"capacitySku\":\"F2\",\"region\":\"eastus2\",\"domainName\":\"ci\"}")
  if [[ "$RESPONSE" != "201" ]]; then
    fail "expected 201, got $RESPONSE; body: $(cat /tmp/ws-resp 2>/dev/null)"
  else
    pass
    WORKSPACE_ID=$(jq -r .id /tmp/ws-resp 2>/dev/null || echo "")
    echo "  Created workspace ID: $WORKSPACE_ID"
  fi
fi

# ---------------------------------------------------------------------
# Locating the backing apps for Tests 4-7 (#5759)
# ---------------------------------------------------------------------
# These tests used to derive every app URL as ${CONSOLE_URL/loom-console/<app>}.
# That only works when CONSOLE_URL is the managed environment's default FQDN.
# Behind a vanity domain or Front Door the host has no `loom-console` in it, the
# substitution changes nothing, and the probe lands on the CONSOLE. GCC-High run
# 49445134867 reported "MCP server health expected 200, got 404 at
# https://csaloom-gov.limitlessdata.ai": a 404 from the console, reported as a
# fact about loom-mcp. That failure also kept the GCC-High post-deploy bootstrap
# from ever running (it needs this job to succeed).
#
# The app's own ingress is now read from ARM when RG_NAME is set. Every one of
# these apps is declared `external: false` on a managed environment created with
# `internal: true` (admin-plane/main.bicep, setup-orchestrator.bicep,
# container-platform.bicep), so from a GitHub-hosted runner the truthful result
# is a SKIP that says why: not a 404 against the wrong host, and not a pass.
# A stopped app is a SKIP with that reason too (loom-mcp is Stopped in both
# clouds, #5764).
#
# Without RG_NAME or an explicit <APP>_URL, a CONSOLE_URL that does not contain
# `loom-console` cannot locate the app. That is a FAIL that says so. A resolved
# URL on the console's own host is refused the same way, whatever produced it.

# Lower-cased host[:port] of a URL.
host_of() {
  local u="${1#*://}"
  u="${u%%/*}"
  printf '%s' "${u,,}"
}

# Sets APP_VERDICT (probe|skip|fail), APP_URL, APP_REASON from ARM.
resolve_from_arm() {
  local app="$1" err="$SMOKE_TMP/az-$1.err" out rc=0 row fqdn external running env_id internal
  out="$(az containerapp show -n "$app" -g "$RG_NAME" \
    --query "{fqdn:properties.configuration.ingress.fqdn, external:properties.configuration.ingress.external, running:properties.runningStatus, envId:properties.managedEnvironmentId}" \
    -o json 2>"$err")" || rc=$?
  if [[ $rc -ne 0 ]]; then
    # `(ResourceNotFound)` is the app; `ResourceGroupNotFound` is a wrong RG_NAME
    # and must stay a FAIL, so the match is on the parenthesised code only.
    if grep -q '(ResourceNotFound)' "$err"; then
      APP_VERDICT=skip
      APP_REASON="az reports no container app '$app' in $RG_NAME, so there is nothing to probe"
    else
      APP_VERDICT=fail
      APP_REASON="could not read container app '$app' in $RG_NAME (az exit $rc): $(head -c 400 "$err" | tr '\n' ' ')"
    fi
    return
  fi
  if ! row="$(jq -r '[(.fqdn // ""), (.external | tostring), (.running // ""), (.envId // "")] | @tsv' <<<"$out" 2>"$err")"; then
    APP_VERDICT=fail
    APP_REASON="could not parse the ARM answer for '$app': $(head -c 200 "$err" | tr '\n' ' ')"
    return
  fi
  IFS=$'\t' read -r fqdn external running env_id <<<"$row"

  local reasons=""
  [[ "$running" == "Stopped" ]] && reasons="runningStatus is Stopped"
  if [[ -z "$fqdn" ]]; then
    reasons="${reasons:+$reasons; }it has no ingress"
  elif [[ "$external" != "true" ]]; then
    reasons="${reasons:+$reasons; }its ingress is internal-only (external=$external), so $fqdn answers only inside the VNet"
  elif [[ -n "$env_id" ]]; then
    if internal="$(az containerapp env show --ids "$env_id" --query properties.vnetConfiguration.internal -o tsv 2>"$err")"; then
      [[ "$(printf '%s' "$internal" | tr -d '[:space:]')" == "true" ]] &&
        reasons="${reasons:+$reasons; }its managed environment is VNet-internal, so $fqdn answers only inside the VNet"
    else
      echo "  ℹ️  could not read the managed environment of $app ($(head -c 200 "$err" | tr '\n' ' ')); probing $fqdn anyway"
    fi
  fi
  if [[ -n "$reasons" ]]; then
    APP_VERDICT=skip
    APP_REASON="$app is not reachable from this runner: $reasons"
    return
  fi
  APP_VERDICT=probe
  APP_URL="https://$fqdn"
}

# resolve_app_url APP OVERRIDE_VALUE OVERRIDE_NAME
resolve_app_url() {
  local app="$1" override="$2" override_name="$3"
  APP_VERDICT="" APP_URL="" APP_REASON=""
  if [[ -n "$override" ]]; then
    APP_VERDICT=probe
    APP_URL="${override%/}"
  elif [[ -n "$RG_NAME" ]]; then
    resolve_from_arm "$app"
  elif [[ "$(host_of "$CONSOLE_URL")" == *loom-console* ]]; then
    APP_VERDICT=probe
    APP_URL="${CONSOLE_URL/loom-console/$app}"
    APP_URL="${APP_URL%/}"
  else
    APP_VERDICT=fail
    APP_REASON="cannot locate $app: the CONSOLE_URL host '$(host_of "$CONSOLE_URL")' has no 'loom-console' to substitute, and neither $override_name nor RG_NAME is set. Not probing: the derived URL would be the console itself."
  fi
  if [[ "$APP_VERDICT" == "probe" && "$(host_of "$APP_URL")" == "$(host_of "$CONSOLE_URL")" ]]; then
    APP_VERDICT=fail
    APP_REASON="refusing to probe $app at $APP_URL: that is the console's own host, so any answer would describe the console, not $app. Set $override_name or RG_NAME."
  fi
}

# probe_app APP OVERRIDE_VALUE OVERRIDE_NAME HEALTH_PATH LABEL
probe_app() {
  local app="$1" path="$4" label="$5"
  resolve_app_url "$app" "$2" "$3"
  case "$APP_VERDICT" in
    skip) skip "$APP_REASON" ;;
    fail) fail "$APP_REASON" ;;
    probe)
      RESPONSE=$(http_code -o "$SMOKE_TMP/$app.body" --max-time 30 "${APP_URL}${path}")
      if [[ "$RESPONSE" != "200" ]]; then
        fail "$label health expected 200, got $RESPONSE at ${APP_URL}${path}; body: $(head -c 300 "$SMOKE_TMP/$app.body" 2>/dev/null || echo '(empty)')"
      else
        pass
      fi
      ;;
    *) fail "internal error: no verdict for $app" ;;
  esac
}

# App names and health paths are the ones bicep declares (healthPath):
# admin-plane/main.bicep for loom-mcp, loom-activator, loom-mirroring and
# loom-direct-lake-shim; setup-orchestrator.bicep + its FastAPI `/health` for
# loom-setup-orchestrator. The old names (loom-orchestrator,
# loom-activator-engine, loom-mirroring-engine) name no container app.

# ---------------------------------------------------------------------
# Test 4: MCP server health
# ---------------------------------------------------------------------
echo "Test 4: MCP server health endpoint"
# #5764: the Azure MCP Server maps /health (anonymous); /.well-known/health 404s.
probe_app loom-mcp "${MCP_URL:-}" MCP_URL /health "MCP server"

# ---------------------------------------------------------------------
# Test 5: Setup Orchestrator health
# ---------------------------------------------------------------------
echo "Test 5: Setup Orchestrator health endpoint"
probe_app loom-setup-orchestrator "${ORCH_URL:-}" ORCH_URL /health "Setup Orchestrator"

# ---------------------------------------------------------------------
# Test 6: Direct-Lake-Shim refresh latency (skip in GCC)
# ---------------------------------------------------------------------
# #5764: loom-direct-lake-shim is a Service Bus worker with no HTTP listener and
# no ingress (admin-plane/main.bicep), so no URL can answer /health. Reported as a
# counted skip with its reason, never as a 404 against some other host.
echo "Test 6: Direct-Lake-Shim"
skip "loom-direct-lake-shim is a worker with no HTTP endpoint (#5764)"

# ---------------------------------------------------------------------
# Test 7: Activator + Mirroring health
# ---------------------------------------------------------------------
# #5764: loom-activator and loom-mirroring are dormant workers with no ingress.
# The old test probed loom-activator-engine / loom-mirroring-engine, names no
# Container App has ever carried.
echo "Test 7.activator: loom-activator"
skip "loom-activator is a worker with no HTTP endpoint (#5764)"
echo "Test 7.mirroring: loom-mirroring"
skip "loom-mirroring is a worker with no HTTP endpoint (#5764)"

# ---------------------------------------------------------------------
# Test 8: Copilot orchestration tier (GCC-High / IL5 MAF — A-4 / PMF-64)
# ---------------------------------------------------------------------
# The loom-copilot-maf Container App is VNet-internal (never public), so we
# cannot probe its /health directly from the smoke-test runner. Instead we
# verify the Console's orchestration route is wired + auth-gated (the route
# that proxies to MAF when LOOM_MAF_ENDPOINT is set on a Gov boundary, and
# otherwise falls through to Gov AOAI-direct). MAF_ENDPOINT (from the
# deployment's copilotMafEndpoint output) is reported for the receipt.
if [[ "$BOUNDARY" == "GCC-High" || "$BOUNDARY" == "IL5" ]]; then
  echo "Test 8: Copilot orchestrate route enforces auth (MAF tier wiring)"
  # THIS TEST COULD NOT PASS (#3414). It asserts a REFUSAL — 401/403 is the
  # success case — and it was written as `curl -fsS … -w "%{http_code}" … ||
  # echo "000"`, the exact pairing that made Test 2 unpassable and is documented
  # at the top of this file. `-f` makes curl exit non-zero on the very 401 this
  # test wants, so `|| echo` concatenated and RESPONSE was "401000", which
  # matches neither "401" nor "403". A working auth gate read as a failure.
  # It survived because the guard that exists for this shape
  # (scripts/ci/check-curl-httpcode-fallback.mjs) matched physical lines and the
  # `|| echo` sat on a continuation.
  RESPONSE=$(http_code -o /dev/null --max-time 30 \
    -X POST "${CONSOLE_URL}/api/copilot/orchestrate" \
    -H "Content-Type: application/json" -d '{}')
  if [[ "$RESPONSE" != "401" && "$RESPONSE" != "403" ]]; then
    fail "expected 401/403 (unauth) at /api/copilot/orchestrate, got $RESPONSE"
  else
    pass
  fi
  if [[ -n "${MAF_ENDPOINT:-}" ]]; then
    echo "  ℹ️  MAF tier active — copilotMafEndpoint=${MAF_ENDPOINT}"
  else
    echo "  ℹ️  MAF tier inactive on this compute path — Console uses Gov AOAI-direct fallback"
  fi
else
  echo "Test 8: SKIPPED (MAF orchestration tier is GCC-High / IL5 only)"
fi

# ---------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------
echo
echo "── Smoke test summary ──"
echo "  Passed: $TESTS_PASSED"
echo "  Failed: $TESTS_FAILED"
echo "  Skipped (with stated reason): $TESTS_SKIPPED"
echo
rm -rf "$SMOKE_TMP"

if [[ $TESTS_FAILED -gt 0 ]]; then
  echo "❌ Smoke test FAILED — $TESTS_FAILED test(s) did not pass"
  exit 1
fi

echo "🎉 Smoke test passed"
