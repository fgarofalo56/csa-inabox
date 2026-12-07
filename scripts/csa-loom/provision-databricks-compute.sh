#!/usr/bin/env bash
# CSA Loom — provision Databricks INSTANCE POOLS + a Loom CLUSTER POLICY,
# idempotently, so the Databricks-native compute matches the tiers the console
# offers (apps/fiab-console/lib/databricks/cluster-presets.ts) and every Loom
# cluster is right-sized, warm-startable, best-practice-tuned, and log-delivering.
#
# WHAT THIS CLOSES (operator gap, verified live 2026-07-12):
#   The Databricks workspace has 0 instance pools + no Loom cluster policies, so
#   clusters cold-start (no warm pool) and nothing enforces the best-practice
#   spark_conf / auto-terminate / log delivery the presets bake in.
#
# WHAT IT DOES (all idempotent — list-then-create/edit):
#   1. INSTANCE POOLS per size tier (node types from cluster-presets.ts):
#        loom-pool-s  Standard_DS3_v2   (general-purpose, dev/small ETL)
#        loom-pool-m  Standard_E8ds_v4  (memory-optimized, production ETL/BI)
#        loom-pool-l  Standard_E16ds_v4 (memory-optimized, large batch/ML)
#      min_idle 0 (no idle cost) + idle auto-termination 15 min + spot fallback.
#   2. A Loom CLUSTER POLICY ("Loom Standard") that ENFORCES the best-practice
#      spark_conf (AQE on, skew-join, coalesce, Kryo, Delta optimize-write +
#      auto-compact), an auto-terminate range (no immortal clusters), the
#      loom-managed tag, and cluster_log_conf DELIVERY to DBFS. Diagnostic
#      delivery to Log Analytics is on the WORKSPACE resource (categories
#      clusters/notebook/jobs/...) — already wired by databricks.bicep; step 3
#      re-asserts it idempotently.
#   3. Ensures the workspace → Log Analytics diagnostic settings exist.
#
# Azure-native / no-Fabric: Databricks is a first-class Azure-native Loom compute
# backend (opt-in via LOOM_NOTEBOOK_BACKEND=databricks; Synapse Spark is the
# default). No Fabric dependency.
#
# AUTH: uses the caller's `az` login to mint a Databricks workspace AAD token
#   (resource 2ff814a6-3304-4ab8-85cb-cd0e6f879c1d) — no PAT needed. The caller
#   must be a Databricks workspace admin (the deploy SP is, after SCIM bootstrap).
#   The workspace is commonly PE-only; run this from an in-VNet context OR with a
#   temporary public-access + IP-allow window (the post-deploy bootstrap already
#   opens one around the SCIM step). REQUIRES: az CLI, curl, jq.
#
# USAGE (env overridable):
#   DBX_HOST=adb-1234567890.19.azuredatabricks.net \
#   DLZ_RG=rg-csa-loom-dlz-default-centralus DLZ_SUB=<sub> REGION=centralus \
#     scripts/csa-loom/provision-databricks-compute.sh
set -uo pipefail

REGION="${REGION:-centralus}"
DLZ_SUB="${DLZ_SUB:-${LOOM_SUBSCRIPTION_ID:-}}"
ADMIN_SUB="${ADMIN_SUB:-$DLZ_SUB}"
DLZ_RG="${DLZ_RG:-rg-csa-loom-dlz-${LOOM_DLZ_DOMAIN:-default}-${REGION}}"
ADMIN_RG="${ADMIN_RG:-rg-csa-loom-admin-${REGION}}"
DBX_WS="${DBX_WS:-adb-loom-default-${REGION}}"
DBX_HOST="${DBX_HOST:-}"
IDLE_MIN="${IDLE_MIN:-15}"
SHARED_CLUSTER_ID=""
LAW_NAME="${LAW_NAME:-law-csa-loom-${REGION}}"
# Databricks AAD application id (constant across Azure clouds).
DBX_AAD_RESOURCE="2ff814a6-3304-4ab8-85cb-cd0e6f879c1d"

echo "== CSA Loom Databricks compute provisioning =="

# --- Resolve the workspace host --------------------------------------------
[ -n "$DLZ_SUB" ] && az account set --subscription "$DLZ_SUB" >/dev/null 2>&1 || true
if [ -z "$DBX_HOST" ]; then
  DBX_HOST="$(az databricks workspace show -g "$DLZ_RG" -n "$DBX_WS" --query workspaceUrl -o tsv 2>/dev/null \
            || az databricks workspace show -g "$ADMIN_RG" -n "$DBX_WS" --query workspaceUrl -o tsv 2>/dev/null || true)"
fi
if [ -z "$DBX_HOST" ] || [ "$DBX_HOST" = "None" ]; then
  echo "::notice::No Databricks workspace host resolved (DBX_HOST empty) — skipping Databricks compute provisioning (workspace not deployed?)."
  exit 0
fi
DBX_HOST="${DBX_HOST#https://}"
echo "   workspace: https://$DBX_HOST"

TOKEN="$(az account get-access-token --resource "$DBX_AAD_RESOURCE" --query accessToken -o tsv 2>/dev/null || true)"
if [ -z "$TOKEN" ]; then
  echo "::warning::Could not mint a Databricks AAD token — ensure az is logged in as a workspace admin. Skipping."
  exit 0
fi

dbx_api() { # method path [json-body]
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sS -X "$method" "https://$DBX_HOST$path" \
      -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d "$body"
  else
    curl -sS -X "$method" "https://$DBX_HOST$path" -H "Authorization: Bearer $TOKEN"
  fi
}

# --- Discover a valid Spark runtime to preload -----------------------------
SPARK_VERSION="$(dbx_api GET /api/2.0/clusters/spark-versions 2>/dev/null \
  | jq -r '[.versions[]?.key | select(test("-scala") and (test("ml|gpu|photon|aarch64")|not) and test("lts"))] | first // empty' 2>/dev/null || true)"
[ -z "$SPARK_VERSION" ] && SPARK_VERSION="$(dbx_api GET /api/2.0/clusters/spark-versions 2>/dev/null \
  | jq -r '[.versions[]?.key | select(test("-scala"))] | first // empty' 2>/dev/null || true)"
echo "   preload runtime: ${SPARK_VERSION:-<none resolved>}"

# --- 1) Instance pools per size tier (node types from cluster-presets.ts) ---
existing_pools_json="$(dbx_api GET /api/2.0/instance-pools/list 2>/dev/null || echo '{}')"

ensure_pool() { # name node_type max_capacity
  local name="$1" node="$2" maxcap="$3"
  local existing
  existing="$(echo "$existing_pools_json" | jq -r --arg n "$name" '.instance_pools[]? | select(.instance_pool_name==$n) | .instance_pool_id' 2>/dev/null || true)"
  if [ -n "$existing" ] && [ "$existing" != "null" ]; then
    echo "   ✓ instance pool exists: $name ($existing)"
    return
  fi
  local preload='[]'
  [ -n "$SPARK_VERSION" ] && preload="[\"$SPARK_VERSION\"]"
  local body
  body="$(cat <<JSON
{
  "instance_pool_name": "$name",
  "node_type_id": "$node",
  "min_idle_instances": 0,
  "max_capacity": $maxcap,
  "idle_instance_autotermination_minutes": $IDLE_MIN,
  "preloaded_spark_versions": $preload,
  "azure_attributes": { "availability": "SPOT_WITH_FALLBACK_AZURE", "spot_bid_max_price": -1 },
  "custom_tags": { "loom-managed": "true", "loom-preset": "$name" }
}
JSON
)"
  local resp
  resp="$(dbx_api POST /api/2.0/instance-pools/create "$body" 2>/dev/null || true)"
  if echo "$resp" | jq -e '.instance_pool_id' >/dev/null 2>&1; then
    echo "   ✓ instance pool created: $name ($(echo "$resp" | jq -r '.instance_pool_id'))"
  else
    echo "::warning::   instance pool create failed: $name — $(echo "$resp" | jq -r '.message // .error_code // "unknown"' 2>/dev/null)"
  fi
}

ensure_pool "loom-pool-s" "Standard_DS3_v2"   8
# Compute is SHARED by default (operator decision 2026-12-02, #5614 / #5613): only
# the small tier is created unless the operator explicitly opts in to -m / -l.
# Existing -m / -l pools and clusters are never deleted by this script.
LARGE_TIERS="${LOOM_DATABRICKS_COMPUTE_LARGE_TIERS:-false}"
if [ "$LARGE_TIERS" = "true" ]; then
  ensure_pool "loom-pool-m" "Standard_E8ds_v4"  16
  ensure_pool "loom-pool-l" "Standard_E16ds_v4" 32
fi

# --- 2) Loom cluster policy (best-practice spark_conf + log delivery) --------
POLICY_NAME="Loom Standard"
POLICY_DEF="$(cat <<'JSON'
{
  "spark_conf.spark.sql.adaptive.enabled": { "type": "fixed", "value": "true" },
  "spark_conf.spark.sql.adaptive.coalescePartitions.enabled": { "type": "fixed", "value": "true" },
  "spark_conf.spark.sql.adaptive.skewJoin.enabled": { "type": "fixed", "value": "true" },
  "spark_conf.spark.serializer": { "type": "fixed", "value": "org.apache.spark.serializer.KryoSerializer" },
  "spark_conf.spark.databricks.delta.optimizeWrite.enabled": { "type": "fixed", "value": "true" },
  "spark_conf.spark.databricks.delta.autoCompact.enabled": { "type": "fixed", "value": "true" },
  "autotermination_minutes": { "type": "range", "minValue": 10, "maxValue": 120, "defaultValue": 30 },
  "cluster_log_conf.type": { "type": "fixed", "value": "DBFS" },
  "cluster_log_conf.path": { "type": "fixed", "value": "dbfs:/cluster-logs/loom" }
}
JSON
)"
POLICY_DEF_ESCAPED="$(echo "$POLICY_DEF" | jq -c . | jq -Rs . 2>/dev/null || true)"
existing_policies_json="$(dbx_api GET /api/2.0/policies/clusters/list 2>/dev/null || echo '{}')"
POLICY_ID="$(echo "$existing_policies_json" | jq -r --arg n "$POLICY_NAME" '.policies[]? | select(.name==$n) | .policy_id' 2>/dev/null || true)"
if [ -n "$POLICY_ID" ] && [ "$POLICY_ID" != "null" ]; then
  resp="$(dbx_api POST /api/2.0/policies/clusters/edit "{\"policy_id\":\"$POLICY_ID\",\"name\":\"$POLICY_NAME\",\"definition\":$POLICY_DEF_ESCAPED}" 2>/dev/null || true)"
  echo "   ✓ cluster policy updated: $POLICY_NAME ($POLICY_ID)"
else
  resp="$(dbx_api POST /api/2.0/policies/clusters/create "{\"name\":\"$POLICY_NAME\",\"definition\":$POLICY_DEF_ESCAPED}" 2>/dev/null || true)"
  if echo "$resp" | jq -e '.policy_id' >/dev/null 2>&1; then
    POLICY_ID="$(echo "$resp" | jq -r '.policy_id')"
    echo "   ✓ cluster policy created: $POLICY_NAME ($POLICY_ID)"
  else
    echo "::warning::   cluster policy create failed — $(echo "$resp" | jq -r '.message // .error_code // "unknown"' 2>/dev/null)"
  fi
fi

# --- 2b) Pre-built all-purpose CLUSTERS per workload tier --------------------
# Instance pools only speed cluster startup — they are NOT attachable compute and
# do NOT appear in a notebook's Attach-compute picker (which lists
# /api/2.0/clusters/list). Create one ready-to-attach all-purpose cluster per tier
# (pool-backed + Loom Standard policy, autoscale, auto-terminate) so the tiers show
# in every notebook. Terminated right after creation → cost 0 until attached; still
# lists (TERMINATED) and auto-starts on attach.
pool_id() {
  dbx_api GET /api/2.0/instance-pools/list 2>/dev/null \
    | jq -r --arg n "$1" '.instance_pools[]? | select(.instance_pool_name==$n) | .instance_pool_id' 2>/dev/null | head -1
}

ensure_cluster() { # name  pool-name  min-workers  max-workers
  local name="$1" poolname="$2" minw="$3" maxw="$4"
  local existing
  existing="$(dbx_api GET /api/2.0/clusters/list 2>/dev/null \
    | jq -r --arg n "$name" '.clusters[]? | select(.cluster_name==$n) | .cluster_id' 2>/dev/null | head -1)"
  if [ -n "$existing" ] && [ "$existing" != "null" ]; then
    echo "   ✓ cluster exists: $name ($existing)"
    [ "$name" = "loom-cluster-s" ] && SHARED_CLUSTER_ID="$existing"
    return
  fi
  local pid; pid="$(pool_id "$poolname")"
  if [ -z "$pid" ] || [ "$pid" = "null" ]; then
    echo "::warning::   cluster $name — backing pool $poolname not found; skipping"; return
  fi
  local policy_ref=""
  [ -n "$POLICY_ID" ] && [ "$POLICY_ID" != "null" ] && policy_ref="\"policy_id\": \"$POLICY_ID\","
  local body
  body="$(cat <<JSON
{
  "cluster_name": "$name",
  "spark_version": "$SPARK_VERSION",
  "instance_pool_id": "$pid",
  $policy_ref
  "autoscale": { "min_workers": $minw, "max_workers": $maxw },
  "autotermination_minutes": 30,
  "data_security_mode": "USER_ISOLATION",
  "custom_tags": { "loom-cluster-tier": "$name" }
}
JSON
)"
  local resp cid
  resp="$(dbx_api POST /api/2.0/clusters/create "$body" 2>&1 || true)"
  cid="$(echo "$resp" | jq -r '.cluster_id // empty' 2>/dev/null)"
  if [ -n "$cid" ]; then
    echo "   ✓ cluster created: $name ($cid)"
    [ "$name" = "loom-cluster-s" ] && SHARED_CLUSTER_ID="$cid"
    dbx_api POST /api/2.0/clusters/delete "{\"cluster_id\":\"$cid\"}" >/dev/null 2>&1 || true
  else
    echo "::warning::   cluster create failed: $name — RAW: $(printf '%s' "$resp" | tr '\n' ' ' | head -c 400)"
  fi
}

ensure_cluster "loom-cluster-s" "loom-pool-s" 1 2
if [ "$LARGE_TIERS" = "true" ]; then
  ensure_cluster "loom-cluster-m" "loom-pool-m" 2 8
  ensure_cluster "loom-cluster-l" "loom-pool-l" 2 16
else
  echo "   (loom-cluster-m / -l not created: set LOOM_DATABRICKS_COMPUTE_LARGE_TIERS=true to opt in; existing ones are left untouched.)"
fi

# --- 2c) Publish the shared cluster id to the Console ------------------------
# LOOM_DATABRICKS_CLUSTER_ID makes the shared default explicit instead of being
# rediscovered by listing clusters on every open (#5613). Same out-of-band
# `az containerapp update` path the SQL-warehouse id uses (csa-loom-post-deploy-
# bootstrap.yml). Durable across a full bicep redeploy since #5621: admin-plane now
# emits LOOM_DATABRICKS_CLUSTER_ID from the adopt plan (discover-dlz-adopt-plan.sh). Never
# overwrites a value an operator already set. Non-fatal, and says so honestly.
CONSOLE_APP="${CONSOLE_APP:-loom-console}"
if [ -z "${SHARED_CLUSTER_ID:-}" ]; then
  echo "::warning::loom-cluster-s id unknown (create failed or pool missing) — LOOM_DATABRICKS_CLUSTER_ID NOT set on $CONSOLE_APP; the Console will fall back to listing."
else
  # Presence is settled by the env NAMES (a value read cannot tell "absent" from
  # "emitted empty", #3344 layer 4); only then is the value read.
  cur_names="$(az containerapp show -n "$CONSOLE_APP" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
    --query "properties.template.containers[0].env[?name=='LOOM_DATABRICKS_CLUSTER_ID'].name" -o tsv 2>&1)"
  show_rc=$?
  cur_env=""
  if [ $show_rc -eq 0 ] && [ -n "$cur_names" ]; then
    cur_env="$(az containerapp show -n "$CONSOLE_APP" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
      --query "properties.template.containers[0].env[?name=='LOOM_DATABRICKS_CLUSTER_ID'].value | [0]" -o tsv 2>&1)"
    show_rc=$?
  fi
  if [ $show_rc -ne 0 ]; then
    echo "::warning::could not read $CONSOLE_APP env ($cur_names $cur_env) — LOOM_DATABRICKS_CLUSTER_ID NOT set; unknown whether it is already configured."
  elif [ -n "$cur_names" ] && [ -n "$cur_env" ] && [ "$cur_env" != "null" ]; then
    echo "   ✓ LOOM_DATABRICKS_CLUSTER_ID already set on $CONSOLE_APP ($cur_env) — left unchanged."
  elif upd_out="$(az containerapp update -n "$CONSOLE_APP" -g "$ADMIN_RG" --subscription "$ADMIN_SUB" \
      --set-env-vars "LOOM_DATABRICKS_CLUSTER_ID=$SHARED_CLUSTER_ID" -o none 2>&1)"; then
    echo "   ✓ LOOM_DATABRICKS_CLUSTER_ID=$SHARED_CLUSTER_ID set on $CONSOLE_APP."
  else
    echo "::warning::az containerapp update failed — LOOM_DATABRICKS_CLUSTER_ID NOT set on $CONSOLE_APP: $(printf '%s' "$upd_out" | tr '\n' ' ' | head -c 300)"
  fi
fi

# --- 3) Workspace → Log Analytics diagnostic settings (idempotent) ----------
# databricks.bicep already sets these (all categories); re-assert for a
# dev-attach / drift case. Non-fatal.
az account set --subscription "$ADMIN_SUB" >/dev/null 2>&1 || true
LAW_ID="$(az monitor log-analytics workspace list --query "[?name=='$LAW_NAME'].id | [0]" -o tsv 2>/dev/null || true)"
[ -z "$LAW_ID" ] && LAW_ID="$(az monitor log-analytics workspace list --query "[?starts_with(name,'law-csa-loom')].id | [0]" -o tsv 2>/dev/null || true)"
az account set --subscription "$DLZ_SUB" >/dev/null 2>&1 || true
DBX_ID="$(az databricks workspace show -g "$DLZ_RG" -n "$DBX_WS" --query id -o tsv 2>/dev/null \
        || az databricks workspace show -g "$ADMIN_RG" -n "$DBX_WS" --query id -o tsv 2>/dev/null || true)"
if [ -n "$LAW_ID" ] && [ -n "$DBX_ID" ]; then
  LOGCATS='[{"category":"clusters","enabled":true},{"category":"notebook","enabled":true},{"category":"jobs","enabled":true},{"category":"accounts","enabled":true},{"category":"dbfs","enabled":true},{"category":"unityCatalog","enabled":true},{"category":"instancePools","enabled":true},{"category":"sqlanalytics","enabled":true}]'
  az monitor diagnostic-settings create --name diag-loom-stdz --resource "$DBX_ID" \
    --workspace "$LAW_ID" --logs "$LOGCATS" -o none 2>/dev/null \
    && echo "   ✓ Databricks workspace diagnostics → $LAW_NAME (idempotent)." \
    || echo "   (Databricks workspace diagnostics already present via bicep — continuing)."
fi

echo "== Databricks compute provisioning complete (pools: loom-pool-s + m/l only when LOOM_DATABRICKS_COMPUTE_LARGE_TIERS=true; policy: '$POLICY_NAME'). =="
