#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# CSA Loom — provision the scale-to-zero GitHub Actions runner (ACA Job)
# ---------------------------------------------------------------------------
# Builds platform/runners/github-actions/Dockerfile to the Loom ACR, then
# create-or-updates an EVENT-driven Azure Container Apps Job that registers an
# ephemeral self-hosted runner whenever a workflow targeting `loom-aca` is
# queued. Scale-to-zero (minExecutions 0): no cost when CI is idle.
#
# WHY in-VNet:
#   The job runs in the console's VNet-integrated Container Apps environment
#   (peered to the DLZ), so CI build/roll/UAT can reach PE-only resources (lake,
#   Purview, ADF, Synapse, the private ACR/KV) that a cloud GitHub runner can't.
#
#   IT DOES NOT REUSE THE CONSOLE UAMI, and the header used to say it did:
#   "It reuses the CONSOLE UAMI for ACR pull + az login, so CI auth == the same
#   identity the console runs as." That WAS true and it was the vulnerability —
#   see RUNNER_UAMI_ID below. The runner carries uami-loom-ci, which holds
#   AcrPull and nothing else, so `az login --identity` in a job buys almost
#   nothing. A job that genuinely needs a PE-only resource needs an explicit
#   grant to THAT identity, recorded with the reason.
#
# NOTE: This does NOT reduce Anthropic API spend. It only moves GitHub Actions
#   *compute* in-VNet (and to scale-to-zero ACA). LLM usage is unaffected.
#
# Secrets: the GitHub PAT is read from env GITHUB_PAT or from Key Vault
#   (KEYVAULT_NAME + PAT_SECRET_NAME). It is stored ONLY as an ACA Job secret
#   (`github-pat`) and referenced via secretref — never written to the repo,
#   never echoed.
#
# Idempotent: `az containerapp job create` || `az containerapp job update`.
#
# Run (from a shell with Contributor on the admin RG):
#   GITHUB_PAT=github_pat_xxx \
#   ./scripts/csa-loom/provision-gh-runner.sh
# or read the PAT from Key Vault:
#   KEYVAULT_NAME=kv-csa-loom-... PAT_SECRET_NAME=gh-actions-pat \
#   ./scripts/csa-loom/provision-gh-runner.sh
#
# Verify the runner registers (after a workflow targeting loom-aca is queued):
#   gh api repos/fgarofalo56/csa-inabox/actions/runners --jq '.runners[].name'
#   az containerapp job execution list -n gh-aca-runner -g <admin-rg> -o table
# ---------------------------------------------------------------------------
set -euo pipefail
export PYTHONUTF8=1   # Windows az CLI: avoid cp1252 'charmap' crashes on Unicode
# Git Bash / MSYS mangles leading-slash args (e.g. a /subscriptions/... resource
# id becomes C:/Program Files/Git/subscriptions/...), which makes
# --registry-identity / --mi-user-assigned reject the UAMI id. Disable path
# conversion so ARM resource ids pass through verbatim.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'

# ---------------------------------------------------------------------------
# Parameters (override via env)
# ---------------------------------------------------------------------------
SUB="${SUB:-00000000-0000-0000-0000-000000000000}"
ADMIN_RG="${ADMIN_RG:-rg-csa-loom-admin-centralus}"
CAE="${CAE:-cae-csa-loom-centralus}"
LOCATION="${LOCATION:-centralus}"
JOB_NAME="${JOB_NAME:-gh-aca-runner}"

# ACR (login server) + bare name for `az acr` commands.
ACR="${ACR:-acrloomk6mvh5sm6z7do.azurecr.io}"
ACR_NAME="${ACR%%.*}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
# The image REPOSITORY is `gh-actions-runner`, NOT the job name `gh-aca-runner`.
# Measured 2026-09-29 (`az containerapp job show`): the live job `gh-aca-runner`
# ran `gh-actions-runner:ci-2026-09-13b` before #4796's rebuild, and
# `gh-actions-runner:ci-2026-09-29a` after it. This script used to build
# `gh-aca-runner:<tag>`, which is not the repository the job pulls from, so a
# rebuild from main did not reproduce the running image.
IMAGE_REPO="${IMAGE_REPO:-gh-actions-runner}"
RUNNER_IMAGE="${ACR}/${IMAGE_REPO}:${IMAGE_TAG}"

# Console UAMI (reused for ACR pull + az login). Resource id + clientId.
# The runner's OWN least-privilege identity. NOT the console's.
#
# THIS LINE USED TO SAY uami-loom-console-centralus, AND THAT WAS THE
# VULNERABILITY. Container Apps injects IDENTITY_ENDPOINT/IDENTITY_HEADER into
# the job, so whatever identity the job carries can be assumed by ANY job step.
# The console identity holds 53 role assignments (measured 2026-09-13):
# Contributor at SUBSCRIPTION scope, Role Based Access Control Administrator on
# the admin RG, Key Vault Secrets Officer on kv-loom, Reader at the management
# group. Contributor grants Microsoft.App/jobs/listSecrets/action - which hands
# back this job's own github-pat secret - and RBAC Administrator grants exactly
# the roleAssignments/write that Contributor's notActions deny.
#
# TENSE: this used to end "On a PUBLIC repo, where an approved fork PR runs
# arbitrary code here", in the present tense, and that is not true today. The
# repo IS public; what is not true is that PR code reaches this job, because
# vars.CI_RUNNER is unset (measured 2026-09-25: 11 repository variables, none
# named CI_RUNNER) and every converted job routes to ubuntu-latest. The
# exposure is real WHEN that variable is set.
#
# uami-loom-ci holds ONE assignment: AcrPull on the Loom ACR. Add a grant only
# when a specific job PROVES it needs one.
#
# Two independent reviewers found the old arrangement separately. Re-pointing
# this variable at the console identity re-opens it.
RUNNER_UAMI_ID="${RUNNER_UAMI_ID:-/subscriptions/${SUB}/resourceGroups/${ADMIN_RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/uami-loom-ci}"

# REFUSE to provision with the console identity, however it was supplied. A
# comment is not a control: without this, one stale env var or one copy-pasted
# command silently restores subscription Contributor to CI.
case "${RUNNER_UAMI_ID,,}" in
  *uami-loom-console*)
    cat >&2 <<'IDERR'
[provision-gh-runner][FATAL] RUNNER_UAMI_ID names the CONSOLE identity.

  That identity holds Contributor at SUBSCRIPTION scope and RBAC Administrator
  on the admin resource group, and Container Apps lets any job step assume it.
  Giving it to the runner is the exact exposure removed on 2026-09-13.

  Use uami-loom-ci (AcrPull only), or create a new least-privilege identity and
  grant it precisely what the failing job proved it needs.
IDERR
    exit 1
    ;;
esac

# GitHub target (repo scope).
GH_OWNER="${GH_OWNER:-fgarofalo56}"
GH_REPO="${GH_REPO:-csa-inabox}"
RUNNER_LABELS="${RUNNER_LABELS:-loom-aca,linux,x64}"
RUNNER_NAME_PREFIX="${RUNNER_NAME_PREFIX:-loom-aca}"
GITHUB_API_URL="${GITHUB_API_URL:-https://api.github.com}"   # GH Enterprise: set to your API URL

# KEDA github-runner scaler knobs.
#
# THESE DEFAULTS ARE MEASURED, NOT CHOSEN, and the previous ones were the cause
# of a real blocker: at CPU=1.0 / MEMORY=2.0Gi the console `next build` was
# OOM-killed after ~4.5 minutes with no error message (fiab-console-ci.yml sets
# NODE_OPTIONS=--max-old-space-size=6144, which alone exceeds a 2Gi container),
# and at REPLICA_TIMEOUT=1800 ACA killed replicas mid-job so four REQUIRED
# contexts reported CANCELLED - indistinguishable from a human cancel. 40 job
# definitions declare timeout-minutes of 40-150.
#
# Keep these in step with platform/fiab/bicep/modules/admin-plane/gh-runner-job.bicep.
# They diverged once, and a reviewer read the bicep and correctly measured a
# fleet that no longer existed.
SCALE_LABELS="${SCALE_LABELS:-loom-aca}"             # only count runs requesting these labels
TARGET_QUEUE_LEN="${TARGET_QUEUE_LEN:-1}"            # 1 pending run -> 1 execution
MAX_EXECUTIONS="${MAX_EXECUTIONS:-8}"                # operator cap on concurrent executions
MIN_EXECUTIONS="${MIN_EXECUTIONS:-0}"                # scale-to-zero
POLLING_INTERVAL="${POLLING_INTERVAL:-30}"
REPLICA_TIMEOUT="${REPLICA_TIMEOUT:-22200}"          # 370 min > the longest job cap (350, lhds-dicom-probe kill_criterion)
CPU="${CPU:-4.0}"                                    # matches ubuntu-latest
MEMORY="${MEMORY:-16.0Gi}"                           # matches ubuntu-latest

# LOAD-BEARING, and its absence was a real defect: without it `job create` lands
# on the environment's default profile, and the Consumption profile's per-replica
# ceiling is 4 vCPU / 8 GiB (Microsoft Learn, "Workload profiles overview"). The
# 16 GiB above is OUTSIDE that range, so a from-scratch run of this script asked
# for a replica the profile it landed on could not schedule. The bicep has
# declared D8 all along (gh-runner-job.bicep workloadProfileName); this script
# did not, which is exactly the bicep/script divergence the note above warns
# about, committed in the file carrying the warning.
#
# Verified against the installed CLI rather than assumed: --workload-profile-name
# is accepted by BOTH `az containerapp job create` AND `az containerapp job
# update`, so it belongs in TUNABLE_ARGS and a re-run re-asserts it.
WORKLOAD_PROFILE_NAME="${WORKLOAD_PROFILE_NAME:-D8}"

# Runner image build pins. The Dockerfile OWNS the default (ARG RUNNER_VERSION +
# ARG RUNNER_SHA256); these are OVERRIDES only and are passed as --build-args
# only when set. This script used to default RUNNER_VERSION to 2.328.0 and
# always pass it, which would override a bumped Dockerfile version while the
# Dockerfile's SHA256 stayed the new one -- a checksum failure on the very
# rebuild that fixes an out-of-date runner. scripts/ci/check-runner-version-pin.mjs
# fails CI if a disagreeing default comes back.
RUNNER_VERSION="${RUNNER_VERSION:-}"
RUNNER_SHA256="${RUNNER_SHA256:-}"
if [[ -n "$RUNNER_VERSION" && -z "$RUNNER_SHA256" ]]; then
  echo "[provision-gh-runner][FATAL] RUNNER_VERSION=$RUNNER_VERSION is set without RUNNER_SHA256." >&2
  echo "  The Dockerfile's default checksum is for its own pinned version, so the build would fail" >&2
  echo "  its sha256 check. Pass the linux-x64 SHA256 from the release page for that version too." >&2
  exit 1
fi
if [[ -n "$RUNNER_SHA256" && -z "$RUNNER_VERSION" ]]; then
  echo "[provision-gh-runner][FATAL] RUNNER_SHA256 is set without RUNNER_VERSION." >&2
  echo "  An override is only passed to the build when BOTH are set, so this checksum would be silently" >&2
  echo "  ignored and the Dockerfile's pinned version built instead. Set RUNNER_VERSION too, or unset" >&2
  echo "  RUNNER_SHA256 to build the Dockerfile's pin." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
RUNNER_DIR="$REPO_ROOT/platform/runners/github-actions"

echo "[provision-gh-runner] sub        : $SUB"
echo "[provision-gh-runner] admin rg   : $ADMIN_RG"
echo "[provision-gh-runner] env (CAE)  : $CAE"
echo "[provision-gh-runner] job        : $JOB_NAME"
echo "[provision-gh-runner] image      : $RUNNER_IMAGE"
echo "[provision-gh-runner] gh target  : $GH_OWNER/$GH_REPO (labels: $RUNNER_LABELS)"

# ---------------------------------------------------------------------------
# Step 0 — Resolve the GitHub PAT (env OR Key Vault). FAIL LOUDLY if missing.
# ---------------------------------------------------------------------------
if [[ -z "${GITHUB_PAT:-}" ]]; then
  if [[ -n "${KEYVAULT_NAME:-}" ]]; then
    PAT_SECRET_NAME="${PAT_SECRET_NAME:-gh-actions-pat}"
    echo "[provision-gh-runner] reading PAT from Key Vault ${KEYVAULT_NAME}/${PAT_SECRET_NAME}..."
    GITHUB_PAT="$(az keyvault secret show \
        --vault-name "$KEYVAULT_NAME" \
        --name "$PAT_SECRET_NAME" \
        --query value -o tsv | tr -d '\r\n')" \
      || { echo "[provision-gh-runner][FATAL] could not read PAT from Key Vault." >&2; exit 1; }
  fi
fi
if [[ -z "${GITHUB_PAT:-}" ]]; then
  cat >&2 <<'ERR'
[provision-gh-runner][FATAL] GITHUB_PAT is not set and no Key Vault source given.
  Provide a repo-scoped GitHub PAT one of two ways:
    1) export GITHUB_PAT=github_pat_xxx           (fine-grained or classic)
    2) KEYVAULT_NAME=<kv> PAT_SECRET_NAME=<name>  (read from Key Vault)
  Fine-grained PAT on fgarofalo56/csa-inabox needs Repository permissions:
    Administration: Read & Write   (runner registration)
    Actions:        Read           (scaler reads the workflow queue)
    Metadata:       Read           (implicit)
  Classic PAT alternative: `repo` scope. Runner scope = repo.
ERR
  exit 1
fi

# ---------------------------------------------------------------------------
# Step 1 — Build the runner image via ACR Tasks (server-side `az acr build`).
#   The Loom ACR is PE-only / publicNetworkAccess=Disabled, so the registry has
#   to be opened for the build. #2603: that open/restore pair was a shared mutex
#   with no ownership check — this script's restore re-locked the registry no
#   matter who had opened it, killing a concurrent CI build's push. It now takes
#   an ownership lease (ARM tags on the registry) and releases it from an EXIT
#   trap, so it re-locks only when it is still the holder and re-locks
#   unconditionally when nobody is (fail closed).
#   See docs/fiab/acr-firewall-lease.md.
# ---------------------------------------------------------------------------
echo ""
echo "[provision-gh-runner] 1/3 Acquiring the ACR firewall lease (opens the registry)..."
bash "$SCRIPT_DIR/acr-firewall-lease.sh" acquire --acr "$ACR_NAME" --subscription "$SUB"
LEASE_HELD=1

# Temp files the later steps create. Declared HERE, empty, because the single
# EXIT trap installed below is live from this point on and must be able to run
# before they exist.
SHOW_ERR=""
IDENT_ERR=""

# Release the lease if we still hold it. RETURNS a verdict; it does NOT exit.
#
# IT USED TO EXIT, AND THAT IS WHY THIS FUNCTION IS SHAPED THIS WAY. Step 2
# calls it directly, so `exit "$rc"` there terminated the whole script at the
# end of Step 2 — with `$?` taken from the preceding `echo`, i.e. 0. Measured on
# real bash, not reasoned about: Step 3 never ran, so `reconcile_identity` and
# `assert_identity_is_exactly_runner` were unreachable; the EXIT trap then fired
# `release_acr_lease` a SECOND time; and a failed `az acr build` exited 0
# instead of `$build_rc`, which is a deploy path reporting success having
# produced nothing. That is the same "the guard is on a code path the
# provisioner does not take" defect this file's Step 3 comment was written to
# close, committed in the fix for it.
#
# Idempotent via LEASE_HELD, so the eager Step 2 call and the EXIT trap cannot
# double-release.
release_acr_lease() {
  [[ "$LEASE_HELD" -eq 1 ]] || return 0
  # C24 (#3088): NO `|| true`. `release` VERIFIES the registry reads back
  # publicNetworkAccess=Disabled + defaultAction=Deny; discarding that verdict
  # is a script exiting 0 over a publicly reachable registry.
  if ! bash "$SCRIPT_DIR/acr-firewall-lease.sh" release --acr "$ACR_NAME" --subscription "$SUB"; then
    # Do not leave it armed for the trap to retry: one verified-failed re-lock
    # is the verdict, and a retry would report the same failure twice while
    # changing nothing.
    LEASE_HELD=0
    echo "[provision-gh-runner] ERROR: could NOT verify $ACR_NAME re-locked — it may be PUBLICLY REACHABLE. See the remediation above; the scheduled acr-firewall-sweeper will retry." >&2
    return 1
  fi
  LEASE_HELD=0
  return 0
}

# THE SINGLE EXIT TRAP. Traps are not additive: a later `trap ... EXIT` REPLACES
# this one rather than adding to it, which is what a second `trap 'rm -f ...'
# EXIT` further down used to do. Every EXIT-time obligation belongs here.
#
# Preserves the status the script was already exiting with, so a clean re-lock
# never masks a failed build (see deploy-loom-uat-job.sh for the measurement: a
# bare non-zero command in an EXIT trap does NOT set the script's status).
on_exit() {
  local rc=$? f
  # Belt-and-braces: under the current linear flow Step 2 has always released
  # by the time we get here, so this arm is an EQUIVALENT MUTANT on that path —
  # disclosed rather than counted as coverage (assertion-design.md "done" #5).
  # It is live for an exit BEFORE Step 2, which is what a SIGINT during the
  # multi-minute `az acr build` produces.
  if ! release_acr_lease; then rc=1; fi
  for f in "$SHOW_ERR" "$IDENT_ERR"; do
    [[ -n "$f" ]] && rm -f "$f"
  done
  exit "$rc"
}
trap on_exit EXIT

echo "[provision-gh-runner] Building ${IMAGE_REPO}:${IMAGE_TAG} via ACR Tasks..."
BUILD_ARG_FLAGS=()
if [[ -n "$RUNNER_VERSION" ]]; then
  BUILD_ARG_FLAGS+=( --build-arg "RUNNER_VERSION=${RUNNER_VERSION}" --build-arg "RUNNER_SHA256=${RUNNER_SHA256}" )
fi

# Run from inside the runner dir with a relative context (".") + relative
# --file so the Windows `az` CLI gets a path it understands. --no-logs avoids
# the Windows cp1252 log-render crash; az still waits for + reports build status.
build_rc=0
( cd "$RUNNER_DIR" && az acr build \
    --registry "$ACR_NAME" \
    --image "${IMAGE_REPO}:${IMAGE_TAG}" \
    --file "Dockerfile" \
    --subscription "$SUB" \
    --no-logs \
    ${BUILD_ARG_FLAGS[@]+"${BUILD_ARG_FLAGS[@]}"} \
    . ) || build_rc=$?

# ---------------------------------------------------------------------------
# Step 2 — Release the ACR firewall lease (ALWAYS, even on build failure).
#   Released eagerly so the registry isn't held open through Step 3; the EXIT
#   trap makes this idempotent.
#
#   The `if !` matters: release_acr_lease RETURNS its verdict and the decision
#   to stop is taken HERE. When it exited on its own, that exit ended the
#   script at the end of Step 2 and Step 3 never ran.
# ---------------------------------------------------------------------------
echo ""
echo "[provision-gh-runner] 2/3 Releasing the ACR firewall lease..."
if ! release_acr_lease; then
  echo "[provision-gh-runner][FATAL] step 2/3: the ACR firewall lease release could not verify $ACR_NAME re-locked (build rc=$build_rc). Job not deployed." >&2
  exit 1
fi

if [[ $build_rc -ne 0 ]]; then
  echo "[provision-gh-runner][FATAL] step 1/3: az acr build of ${IMAGE_REPO}:${IMAGE_TAG} exited $build_rc. The registry was re-locked; step 3 (create/update job '$JOB_NAME') was NOT run. The build's own log is in ACR Tasks: az acr task list-runs -r $ACR_NAME --subscription $SUB -o table" >&2
  exit "$build_rc"
fi
echo "[provision-gh-runner] Image built: $RUNNER_IMAGE"

# ---------------------------------------------------------------------------
# Step 3 — Create-or-update the event-driven ACA Job (idempotent).
# ---------------------------------------------------------------------------
echo ""
echo "[provision-gh-runner] 3/3 Deploying event-driven job '$JOB_NAME'..."

# Resource-id args common to every sub-command below.
ID_ARGS=(
  --name "$JOB_NAME"
  --resource-group "$ADMIN_RG"
  --subscription "$SUB"
)

# Container + scale-rule knobs. Every flag here is accepted by BOTH
# `az containerapp job create` AND `az containerapp job update`, so the update
# path can re-assert them to correct drift on a re-run. (Grounded against the
# `az containerapp job update` CLI reference — Scale/Container arg groups.)
TUNABLE_ARGS=(
  --image "$RUNNER_IMAGE"
  --cpu "$CPU"
  --memory "$MEMORY"
  --workload-profile-name "$WORKLOAD_PROFILE_NAME"
  --replica-timeout "$REPLICA_TIMEOUT"
  --replica-retry-limit 1
  --replica-completion-count 1
  --parallelism 1
  --min-executions "$MIN_EXECUTIONS"
  --max-executions "$MAX_EXECUTIONS"
  --polling-interval "$POLLING_INTERVAL"
  --scale-rule-name "github-runner"
  --scale-rule-type "github-runner"
  --scale-rule-metadata
      "githubAPIURL=${GITHUB_API_URL}"
      "owner=${GH_OWNER}"
      "runnerScope=repo"
      "repos=${GH_REPO}"
      "labels=${SCALE_LABELS}"
      "targetWorkflowQueueLength=${TARGET_QUEUE_LEN}"
  --scale-rule-auth "personalAccessToken=github-pat"
)

# Runner-container env. The scaler reads the workflow queue via the `github-pat`
# ACA secret (scale-rule-auth above); the container reads the PAT via secretref
# to mint a short-lived runner registration token at startup (entrypoint.sh).
ENV_PAIRS=(
  "GH_OWNER=${GH_OWNER}"
  "GH_REPO=${GH_REPO}"
  "GITHUB_API_URL=${GITHUB_API_URL}"
  "RUNNER_LABELS=${RUNNER_LABELS}"
  "RUNNER_NAME_PREFIX=${RUNNER_NAME_PREFIX}"
  "GITHUB_PAT=secretref:github-pat"
)

# IMPORTANT — create-only vs update-valid flags:
#   `az containerapp job update` does NOT accept the create-only flags
#   --environment, --trigger-type, --registry-server, --registry-identity,
#   --mi-user-assigned, --secrets, or --env-vars (it uses --set-env-vars).
#   So the two paths intentionally diverge — feeding the full create flag set
#   to `update` would fail at runtime with "unrecognized arguments":
#     create -> environment + trigger + registry + identity + secret + env
#     update -> tunables + scale rule + --set-env-vars, with the PAT refreshed
#               first via `job secret set` (handles PAT rotation on a re-run).
#
#   WHAT THAT MEANT, AND WHY THERE IS NOW A RECONCILE STEP. Because `update`
#   takes no identity flag, RUNNER_UAMI_ID was referenced ONLY on the create
#   branch. `gh-aca-runner` already exists, so every real run of this script
#   takes the UPDATE branch, where the variable is never read. The refusal
#   guard near the top therefore inspected a variable while the resource kept
#   whatever identity it already had: a job still carrying the console identity
#   survived every re-run, and the script printed "deployed" and exited 0. A
#   guard that reads an input the resource never consults cannot fail on the
#   condition it exists for.
#
#   `az containerapp job identity assign|remove|show` DOES exist (verified
#   against the installed CLI, not assumed), so the update path can reconcile
#   the identity even though `update` cannot. It is followed by a READ-BACK
#   that fails closed on BOTH paths -- see assert_identity_is_exactly_runner.

# Lowercase an ARM resource id for comparison. Case varies between what a
# caller supplies and what ARM returns (resourceGroups/resourcegroups), so a
# literal string compare produces false mismatches.
_lc() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

# Read back the identities ACTUALLY attached, and refuse to continue unless the
# set is exactly { RUNNER_UAMI_ID }.
#
# WHAT VALUE WOULD MAKE THIS FAIL: any job carrying a second identity, or a
# different one -- the console identity being the case this exists for -- and
# also the empty set, which is what a silently-failed identity assign leaves
# behind. It is NOT satisfiable by the script's own inputs: it compares against
# what ARM returns, not against RUNNER_UAMI_ID's spelling.
assert_identity_is_exactly_runner() {
  local attached rc want got n
  # `|| rc=$?` rather than a bare call + `rc=$?`: under `set -e` the bare form
  # kills the script on failure, so the "could not READ BACK" arm below could
  # never execute — the could-not-fail shape this file keeps finding.
  rc=0
  attached=$(az containerapp job show "${ID_ARGS[@]}" \
    --query "keys(identity.userAssignedIdentities || \`{}\`)" -o tsv 2>"$IDENT_ERR") || rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "[provision-gh-runner][FATAL] could not READ BACK the job's identity (az exit $rc)." >&2
    echo "  This is not 'the identity is wrong' -- it is 'I could not establish what it is'," >&2
    echo "  and the two must not be reported as the same thing. az stderr follows." >&2
    cat "$IDENT_ERR" >&2
    exit 1
  fi

  # awk, not `grep -c`: grep -c exits 1 on a zero count, and under `set -e` that
  # killed the script SILENTLY on an empty readback so the n=0 FATAL below could
  # never print (#5263; deploy-integrity R6/R7). awk always exits 0 and prints 0.
  n=$(printf '%s\n' "$attached" | awk 'NF { c++ } END { print c + 0 }')

  if [[ "$n" -eq 0 ]]; then
    echo "[provision-gh-runner][FATAL] the job carries 0 user-assigned identities; it must carry exactly 1." >&2
    echo "  The readback succeeded (az exit 0) and came back empty, so the identity assign" >&2
    echo "  did not take effect. Required: $RUNNER_UAMI_ID" >&2
    echo "  Fix: az containerapp job identity assign --user-assigned <that id> on the job, then re-run." >&2
    exit 1
  fi
  want=$(_lc "$RUNNER_UAMI_ID")

  if [[ "$n" -ne 1 ]]; then
    echo "[provision-gh-runner][FATAL] the job carries $n user-assigned identities; it must carry exactly 1." >&2
    echo "  Attached:" >&2
    printf '    %s\n' $attached >&2
    echo "  Every attached identity is reachable from arbitrary job code via" >&2
    echo "  IDENTITY_ENDPOINT/IDENTITY_HEADER, so a second one is a second blast radius." >&2
    exit 1
  fi

  got=$(_lc "$attached")
  if [[ "$got" != "$want" ]]; then
    echo "[provision-gh-runner][FATAL] the job carries the WRONG identity." >&2
    echo "  attached: $attached" >&2
    echo "  required: $RUNNER_UAMI_ID" >&2
    case "$got" in
      *uami-loom-console*)
        echo "  That is the CONSOLE identity: Contributor at SUBSCRIPTION scope and RBAC" >&2
        echo "  Administrator on the admin RG, assumable by any job step. This is the exact" >&2
        echo "  exposure removed on 2026-09-13. Do not raise maxExecutions above 0 until it" >&2
        echo "  is detached." >&2
        ;;
    esac
    exit 1
  fi

  echo "[provision-gh-runner] identity verified: exactly one, $attached"
}

# Bring an EXISTING job's identity back to exactly RUNNER_UAMI_ID. Safe to
# re-run: assign is idempotent, and remove is only called for identities that
# are actually attached and are not the one we want.
reconcile_identity() {
  local attached rc id
  # Same `|| rc=$?` shape as the read-back, and for the same reason: `set -e`
  # would otherwise make every error arm in this function unreachable.
  rc=0
  attached=$(az containerapp job show "${ID_ARGS[@]}" \
    --query "keys(identity.userAssignedIdentities || \`{}\`)" -o tsv 2>"$IDENT_ERR") || rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "[provision-gh-runner][FATAL] could not read the job's current identity (az exit $rc)." >&2
    cat "$IDENT_ERR" >&2
    exit 1
  fi

  echo "[provision-gh-runner] reconciling identity to $RUNNER_UAMI_ID"
  rc=0
  az containerapp job identity assign "${ID_ARGS[@]}" \
    --user-assigned "$RUNNER_UAMI_ID" -o none || rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "[provision-gh-runner][FATAL] could not assign $RUNNER_UAMI_ID (az exit $rc)." >&2
    exit 1
  fi

  for id in $attached; do
    if [[ "$(_lc "$id")" != "$(_lc "$RUNNER_UAMI_ID")" ]]; then
      echo "[provision-gh-runner] detaching non-runner identity: $id"
      rc=0
      az containerapp job identity remove "${ID_ARGS[@]}" --user-assigned "$id" -o none || rc=$?
      if [[ $rc -ne 0 ]]; then
        echo "[provision-gh-runner][FATAL] could not detach $id (az exit $rc). Refusing to" >&2
        echo "  report success while a privileged identity is still attached." >&2
        exit 1
      fi
    fi
  done
}

# `job show` is used here as an EXISTENCE test, so its failure mode matters: a
# discarded stderr would turn "I could not reach ARM" into "the job does not
# exist", send the run down the create branch, and report whatever that did.
# Capture instead, and only treat a genuine not-found as not-found (R7).
#
# NO `trap ... EXIT` HERE. These files are cleaned by on_exit, which was
# installed once at Step 1. A second `trap 'rm -f ...' EXIT` at this point
# REPLACED the lease trap rather than adding to it — traps are not additive —
# and once Step 3 became reachable that would have been a live lease leak.
SHOW_ERR="$(mktemp)"
IDENT_ERR="$(mktemp)"

# `|| show_rc=$?` is load-bearing under `set -e`: a bare `az ...` followed by
# `show_rc=$?` would terminate the script on the very failure the branches
# below exist to classify, so the "could not determine" arm could never run.
show_rc=0
az containerapp job show "${ID_ARGS[@]}" -o none 2>"$SHOW_ERR" || show_rc=$?

if [[ $show_rc -eq 0 ]]; then
  job_exists=1
elif grep -qiE 'was not found|ResourceNotFound|could not be found' "$SHOW_ERR"; then
  job_exists=0
else
  echo "[provision-gh-runner][FATAL] could not determine whether '$JOB_NAME' exists (az exit $show_rc)." >&2
  echo "  Not treating this as 'not found': creating over an existing job, or failing to" >&2
  echo "  update one that is really there, are both worse than stopping here." >&2
  cat "$SHOW_ERR" >&2
  exit 1
fi

if [[ $job_exists -eq 1 ]]; then
  echo "[provision-gh-runner] job exists -> update (refresh secret + tunables + identity)"
  az containerapp job secret set "${ID_ARGS[@]}" \
    --secrets "github-pat=${GITHUB_PAT}" -o none
  az containerapp job update "${ID_ARGS[@]}" \
    "${TUNABLE_ARGS[@]}" \
    --set-env-vars "${ENV_PAIRS[@]}" -o none
  reconcile_identity
else
  echo "[provision-gh-runner] job not found -> create"
  az containerapp job create "${ID_ARGS[@]}" \
    --environment "$CAE" \
    --trigger-type Event \
    "${TUNABLE_ARGS[@]}" \
    --secrets "github-pat=${GITHUB_PAT}" \
    --env-vars "${ENV_PAIRS[@]}" \
    --registry-server "$ACR" \
    --registry-identity "$RUNNER_UAMI_ID" \
    --mi-user-assigned "$RUNNER_UAMI_ID" \
    -o none
fi

# BOTH paths, always. The create branch is not exempt: --mi-user-assigned can
# succeed partially, and "the flag was passed" is not "the resource carries it".
assert_identity_is_exactly_runner

unset GITHUB_PAT

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
echo ""
echo "[provision-gh-runner] '$JOB_NAME' deployed (scale-to-zero, ephemeral)."
echo ""
echo "  Target it from a workflow:"
echo "    jobs:"
echo "      build:"
echo "        runs-on: [self-hosted, loom-aca]"
echo ""
echo "  Verify a runner registers when a loom-aca workflow is queued:"
echo "    gh api repos/${GH_OWNER}/${GH_REPO}/actions/runners --jq '.runners[].name'"
echo "    az containerapp job execution list -n $JOB_NAME -g $ADMIN_RG --subscription $SUB \\"
echo "      --query '[].{Status:properties.status,Name:name,Start:properties.startTime}' -o table"
