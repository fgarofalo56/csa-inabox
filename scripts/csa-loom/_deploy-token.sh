# shellcheck shell=bash
# shellcheck disable=SC2034  # the results are read by the script that sources this
# _deploy-token.sh - one short-lived access token of the signed-in deploy SP, for
# one resource. Source it.
#
# The in-VNet launchers hand their Container App Job this token instead of the
# deploy SP's own credential: it opens a single service and expires by itself
# (about an hour), and the launcher deletes the job on exit anyway.
#
#   . "$HERE/_deploy-token.sh"
#   mint_deploy_token "https://dev.azuresynapse.net" || { echo "$DEPLOY_TOKEN_ERROR"; exit 1; }
#
# Mint it immediately before use. `az` must already be signed in as the deploy SP.
DEPLOY_TOKEN=""
DEPLOY_TOKEN_ERROR=""

mint_deploy_token() {
  local out err
  DEPLOY_TOKEN=""
  err="$(mktemp)"
  if out="$(az account get-access-token --resource "$1" --query accessToken -o tsv 2>"$err")" && [ -n "${out//$'\r'/}" ]; then
    DEPLOY_TOKEN="${out//$'\r'/}"
    # Only in Actions: elsewhere this line would print the token instead of hiding it.
    [ "${GITHUB_ACTIONS:-}" = "true" ] && echo "::add-mask::$DEPLOY_TOKEN"
    rm -f "$err"
    return 0
  fi
  DEPLOY_TOKEN_ERROR="could not get an access token for $1 as the signed-in deploy service principal: $(head -c 300 "$err")"
  rm -f "$err"
  return 1
}
