# shellcheck shell=bash
# shellcheck disable=SC2034  # the results are read by the script that sources this
# _github-oidc.sh - fetch a GitHub Actions OIDC token for Azure. Source it.
#
#   . scripts/ci/_github-oidc.sh
#   oidc_fetch || { echo "$OIDC_ERROR" >&2; exit 1; }
#   az login --service-principal ... --federated-token "$OIDC_TOKEN"
#
# oidc_fetch sets OIDC_TOKEN, or returns 1 with the reason in OIDC_ERROR. It
# prints nothing itself: the token is a sign-in assertion, so neither it nor the
# response that carries it is ever written to the log. A GitHub token lives about
# five minutes, so call this right before each sign-in and never reuse a token.
#
# The job needs `permissions: id-token: write`; without it GitHub does not set
# the two ACTIONS_ID_TOKEN_REQUEST_* variables.
OIDC_AUDIENCE="${OIDC_AUDIENCE:-api://AzureADTokenExchange}"
OIDC_TOKEN=""
OIDC_ERROR=""

oidc_fetch() {
  local attempts="${OIDC_ATTEMPTS:-4}" backoff="${OIDC_BACKOFF:-3}" i body status aud
  OIDC_TOKEN=""
  OIDC_ERROR=""
  if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
    OIDC_ERROR="GitHub offers this job no OIDC token (ACTIONS_ID_TOKEN_REQUEST_URL is unset). Give the job 'permissions: id-token: write', and grant the same in the job that calls it when it is a reusable workflow."
    return 1
  fi
  aud="${OIDC_AUDIENCE//:/%3A}"
  aud="${aud//\//%2F}"
  for i in $(seq 1 "$attempts"); do
    # The request token goes in through a config on stdin, not on the command line.
    body="$(printf 'header = "Authorization: bearer %s"\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
      | curl -sS --max-time 20 --config - -w '\n%{http_code}' "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${aud}" 2>/dev/null)"
    status="${body##*$'\n'}"
    if [ "$status" = 200 ] && [[ "$body" =~ \"value\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9._-]+)\" ]]; then
      OIDC_TOKEN="${BASH_REMATCH[1]}"
      return 0
    fi
    OIDC_ERROR="GitHub's OIDC endpoint did not return a token after ${i} attempt(s) (HTTP ${status:-no answer})."
    [ "$i" -lt "$attempts" ] && sleep $((backoff * i))
  done
  return 1
}
