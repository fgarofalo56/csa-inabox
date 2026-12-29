#!/usr/bin/env bash
# =============================================================================
# azure-signin-refresh.sh - keep an OIDC `az` sign-in working for the whole job.
# =============================================================================
#
# WHY. `az login --federated-token` (which azure/login runs) stores the GitHub
# token it was given and sends that same token to Entra each time `az` needs an
# access token it has not cached. A GitHub token lives about five minutes. After
# that, the first call to a NEW audience fails with AADSTS700024 (Key Vault,
# Graph, storage, Databricks, Synapse...), and about an hour in every call fails.
#
# WHAT. Run once after signing in. It replaces the stored GitHub token with a
# fresh one now, then keeps doing so in the background until the job ends. It
# reads which principals are signed in from az's own store, so it takes no
# arguments and does nothing when no OIDC sign-in is present (for example when
# the sign-in step was skipped).
#
# It also drops az's access-token cache about every ten minutes, so a long
# command such as `az deployment sub create` starts with a nearly new token. One
# single `az` command that runs longer than an access token's life (about an
# hour) can still fail at the end, because it holds its token in memory.
#
# The foreground call fails the step when the first refresh fails. A later
# failure is logged, without the token, to $RUNNER_TEMP/azure-signin-refresh.log
# and retried on the next round.
#
# USAGE  bash scripts/ci/azure-signin-refresh.sh
# Env    SIGNIN_REFRESH_SECONDS (120)
# Exit   0 refreshed, or nothing to refresh / 1 the first refresh failed
# -----------------------------------------------------------------------------
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/_github-oidc.sh
. "$HERE/_github-oidc.sh"

CONFIG_DIR="${AZURE_CONFIG_DIR:-$HOME/.azure}"
STORE="$CONFIG_DIR/service_principal_entries.json"
EVERY="${SIGNIN_REFRESH_SECONDS:-120}"
MAX_SECONDS=21600 # a hosted job cannot outlive six hours
STATE="${RUNNER_TEMP:-/tmp}"
LOG="$STATE/azure-signin-refresh.log"

has_oidc_signin() { [ -s "$STORE" ] && grep -q '"client_assertion"' "$STORE"; }

# Swap every stored assertion for a new one. Written beside the store and moved
# into place, so an `az` that starts meanwhile reads the old file or the new one.
refresh() {
  local text new="" re='^(.*)("client_assertion"[[:space:]]*:[[:space:]]*")[^"]*(".*)$' tmp
  oidc_fetch || return 1
  text="$(cat "$STORE")" || { OIDC_ERROR="could not read az's sign-in store."; return 1; }
  # Bash regexes are greedy, so this walks the entries from the last to the first.
  while [[ "$text" =~ $re ]]; do
    new="${BASH_REMATCH[2]}${OIDC_TOKEN}${BASH_REMATCH[3]}${new}"
    text="${BASH_REMATCH[1]}"
  done
  tmp="$(mktemp "$CONFIG_DIR/.signin.XXXXXX")" || { OIDC_ERROR="could not write beside az's sign-in store."; return 1; }
  printf '%s%s\n' "$text" "$new" >"$tmp" && mv -f "$tmp" "$STORE" \
    || { rm -f "$tmp"; OIDC_ERROR="could not replace az's sign-in store."; return 1; }
}

if [ "${1:-}" = "--loop" ]; then
  round=0
  while [ "$SECONDS" -lt "$MAX_SECONDS" ]; do
    sleep "$EVERY"
    has_oidc_signin || exit 0
    if refresh; then
      round=$((round + 1))
      [ $((round % 5)) -eq 0 ] && rm -f "$CONFIG_DIR/msal_token_cache.json"
    else
      echo "$(date -u +%FT%TZ) refresh failed: $OIDC_ERROR"
    fi
  done
  exit 0
fi

if ! has_oidc_signin; then
  echo "No OIDC sign-in is stored for az in this job, so there is nothing to keep fresh."
  exit 0
fi
if ! refresh; then
  echo "::error::Could not refresh the Azure sign-in: $OIDC_ERROR" >&2
  exit 1
fi
# One loop per az config directory, however many times a job signs in.
PIDFILE="$CONFIG_DIR/.signin-refresh.pid"
if [ -s "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "Azure sign-in refreshed; the background refresh is already running."
  exit 0
fi
nohup bash "$HERE/azure-signin-refresh.sh" --loop </dev/null >>"$LOG" 2>&1 &
echo $! >"$PIDFILE"
echo "Azure sign-in refreshed; it will be renewed every ${EVERY}s until this job ends."
