#!/usr/bin/env bash
# Limit the point-to-site VPN to the members of one Entra group.
#
# With the Microsoft audience, every account of the tenant can connect. This
# creates (or reuses) a single-tenant app registration that the Azure VPN Client
# may request a token for, requires assignment, and assigns the group. The app
# has no secret. Deploy with LOOM_VPN_AAD_AUDIENCE=<printed client id>.
#
# Needs: az login as a Cloud Application Administrator (or the app's owner).
# Env:   VPN_GROUP_ID   object id of the group that may connect (required)
#        VPN_APP_NAME   default "Loom VPN"
#        VPN_EXPECTED_TENANT_ID  stop when signed in to another tenant (optional)
# https://learn.microsoft.com/azure/vpn-gateway/point-to-site-entra-register-custom-app
set -euo pipefail

: "${VPN_GROUP_ID:?set VPN_GROUP_ID to the object id of the group that may connect}"
NAME="${VPN_APP_NAME:-Loom VPN}"
# The Microsoft-registered Azure VPN Client, the same id in every cloud.
MS_VPN_APP='c632b3df-fb67-4d84-bdcf-b95ad541b5c8'

clean() { tr -d '\r'; }
TENANT="$(az account show --query tenantId -o tsv | clean)"
if [ -n "${VPN_EXPECTED_TENANT_ID:-}" ] && [ "$TENANT" != "$VPN_EXPECTED_TENANT_ID" ]; then
  echo "ERROR: signed in to tenant $TENANT, expected $VPN_EXPECTED_TENANT_ID." >&2
  exit 1
fi
GRAPH="$(az cloud show --query endpoints.microsoftGraphResourceId -o tsv | clean)"
GRAPH="${GRAPH%/}"
az ad group show --group "$VPN_GROUP_ID" --query displayName -o tsv > /dev/null

APPS="$(az ad app list --filter "displayName eq '$NAME'" --query '[].appId' -o tsv | clean)"
if [ "$(printf '%s' "$APPS" | grep -c .)" -gt 1 ]; then
  echo "ERROR: more than one app registration is named '$NAME'. Set VPN_APP_NAME." >&2
  exit 1
fi
APP_ID="$APPS"
if [ -z "$APP_ID" ]; then
  APP_ID="$(az ad app create --display-name "$NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv | clean)"
  echo "created app registration '$NAME'"
fi
OBJECT_ID="$(az ad app show --id "$APP_ID" --query id -o tsv | clean)"

graph() { # method path [json-body]
  if [ $# -gt 2 ]; then
    MSYS_NO_PATHCONV=1 az rest --method "$1" --url "$GRAPH/v1.0$2" --headers Content-Type=application/json --body "$3" -o json
  else
    MSYS_NO_PATHCONV=1 az rest --method "$1" --url "$GRAPH/v1.0$2" -o json
  fi
}

SCOPE_ID="$(az ad app show --id "$APP_ID" --query "api.oauth2PermissionScopes[?value=='vpn'].id | [0]" -o tsv | clean)"
if [ -z "$SCOPE_ID" ]; then
  SCOPE_ID="$(python -c 'import uuid; print(uuid.uuid4())' | clean)"
  graph PATCH "/applications/$OBJECT_ID" "{\"identifierUris\":[\"api://$APP_ID\"],\"api\":{\"oauth2PermissionScopes\":[{\"id\":\"$SCOPE_ID\",\"value\":\"vpn\",\"type\":\"Admin\",\"isEnabled\":true,\"adminConsentDisplayName\":\"Connect to the Loom VPN\",\"adminConsentDescription\":\"Connect to the Loom point-to-site VPN.\"}]}}" > /dev/null
fi
# A second request: the client can only be authorised for a scope that already exists.
graph PATCH "/applications/$OBJECT_ID" "{\"api\":{\"preAuthorizedApplications\":[{\"appId\":\"$MS_VPN_APP\",\"delegatedPermissionIds\":[\"$SCOPE_ID\"]}]}}" > /dev/null

SP_ID="$(az ad sp list --filter "appId eq '$APP_ID'" --query '[0].id' -o tsv | clean)"
if [ -z "$SP_ID" ]; then
  for _ in 1 2 3 4 5 6; do
    SP_ID="$(az ad sp create --id "$APP_ID" --query id -o tsv | clean)" && [ -n "$SP_ID" ] && break
    sleep 10
  done
fi
[ -n "$SP_ID" ] || { echo "ERROR: the enterprise application was not created." >&2; exit 1; }

graph PATCH "/servicePrincipals/$SP_ID" '{"appRoleAssignmentRequired":true}' > /dev/null
HAS="$(graph GET "/servicePrincipals/$SP_ID/appRoleAssignedTo" | python -c 'import json,sys; print(sum(a["principalId"] == sys.argv[1] for a in json.load(sys.stdin)["value"]))' "$VPN_GROUP_ID" | clean)"
if [ "$HAS" = 0 ]; then
  graph POST "/servicePrincipals/$SP_ID/appRoleAssignedTo" "{\"principalId\":\"$VPN_GROUP_ID\",\"resourceId\":\"$SP_ID\",\"appRoleId\":\"00000000-0000-0000-0000-000000000000\"}" > /dev/null
fi

# Read everything back. A gateway pointed at an app that is still open would look finished.
REQUIRED="$(graph GET "/servicePrincipals/$SP_ID" | python -c 'import json,sys; print(json.load(sys.stdin)["appRoleAssignmentRequired"])' | clean)"
ASSIGNED="$(graph GET "/servicePrincipals/$SP_ID/appRoleAssignedTo" | python -c 'import json,sys; print(",".join(sorted(a["principalId"] for a in json.load(sys.stdin)["value"])))' | clean)"
CREDS="$(az ad app show --id "$APP_ID" --query "[passwordCredentials, keyCredentials][]" -o json | python -c "import json,sys; print(len(json.load(sys.stdin)))" | clean)"
[ "$CREDS" = 0 ] || { echo "ERROR: '$NAME' has $CREDS credential(s). It needs none; remove them." >&2; exit 1; }
[ "$REQUIRED" = True ] || { echo "ERROR: assignment is not required on '$NAME'." >&2; exit 1; }
[ "$ASSIGNED" = "$VPN_GROUP_ID" ] || { echo "ERROR: '$NAME' is assigned to: $ASSIGNED (expected only $VPN_GROUP_ID)." >&2; exit 1; }
echo "assignment required, one group assigned, no credentials"
echo "LOOM_VPN_AAD_AUDIENCE=$APP_ID"
