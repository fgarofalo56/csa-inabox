#!/usr/bin/env bash
# spark-id W00 Gov probe driver. Called ONLY by .github/workflows/spark-id-w00-gov-probe.yml, one
# subcommand per workflow step. Never run from a workstation: Gov receipts come from Actions.
#
# Subcommands: plan | preflight | setup | m8 | m4 | m6m5 | m1 | m2 | teardown | summarize
#
# State between steps: $W0_STATE (key=value file). Results: $W0_OUT/results.jsonl, one line per
# measurement, also echoed as "SPARKID-W0-RESULT {json}" so the log carries each result delimited.
# Result status values: measured | not-measured | invalid (a control failed: do not use the cell).
#
# deploy-integrity R6/R7: failures are classified from the text az/curl actually returned, retried
# only when classified transient, and the message says "matched <pattern>" not "the cause is".
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY=(python "$HERE/w0_helpers.py")
RG="rg-sparkid-w0-sandbox-usgv"
PURPOSE="spark-id-W00"
LOC="${W0_LOCATION:-usgovarizona}"
OUT="${W0_OUT:-${RUNNER_TEMP:-/tmp}/spark-id-w0-gov}"
STATE="${W0_STATE:-$OUT/state.env}"
WS_POOL="sparkw0"
mkdir -p "$OUT"
touch "$STATE"

say() { echo "[spark-id-w0] $*"; }
redact() { sed -E 's/[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}/<guid>/g'; }
get() { grep -E "^$1=" "$STATE" | tail -n1 | cut -d= -f2-; }
put() { echo "$1=$2" >> "$STATE"; }

emit() { # emit <measurement#> <status> <detail-json-object>
  local line
  line="$(jq -cn --argjson m "$1" --arg s "$2" --argjson d "$3" '{m:$m,cloud:"gcc-high",status:$s,detail:$d}')" || { echo "emit: bad json for m$1" >&2; return 1; }
  echo "$line" >> "$OUT/results.jsonl"
  echo "SPARKID-W0-RESULT $line"
}
nm() { emit "$1" not-measured "$(jq -cn --arg r "$2" '{reason:$r}')"; } # not-measured with a named reason

classify() { # classify <stderr-file> -> prints class
  local f="$1"
  if grep -qiE 'TooManyRequests|429|ServiceUnavailable|503|InternalServerError|timed out|Connection reset|RetryableError|temporar' "$f"; then echo transient
  elif grep -qiE 'RequestDisallowedByPolicy' "$f"; then echo policy
  elif grep -qiE 'QuotaExceeded|SkuNotAvailable|OfferRestricted|NotAvailableForSubscription|LocationNotAvailable' "$f"; then echo quota
  elif grep -qiE 'AuthorizationFailed|Forbidden|does not have authorization|AuthorizationPermissionMismatch' "$f"; then echo permission
  elif grep -qiE 'MissingSubscriptionRegistration|not registered' "$f"; then echo registration
  else echo unclassified; fi
}

# run_az <label> <cmd...>: bounded retry (3 tries, 15/30 s) for transient only; prints classified failure.
run_az() {
  local label="$1"; shift
  local err="$OUT/err.$$.txt" try=1 cls
  while :; do
    if "$@" > "$OUT/last-stdout.txt" 2> "$err"; then cat "$OUT/last-stdout.txt"; rm -f "$err"; return 0; fi
    cls="$(classify "$err")"
    if [[ "$cls" == transient && $try -lt 3 ]]; then
      say "$label: transient failure (stderr matched a transient pattern), retry $try of 2 after $((try*15))s"
      sleep $((try*15)); try=$((try+1)); continue
    fi
    cp "$err" "$OUT/last-err.txt"; LAST_CLASS="$cls"
    echo "::error::$label failed. class=$cls (from pattern match on stderr, not a verified cause). first stderr lines, GUIDs redacted:" >&2
    head -n 8 "$err" | redact >&2
    case "$cls" in
      permission) echo "remediation: the deploy identity lacks a role for this call; the stderr names the action and scope." >&2 ;;
      quota) echo "remediation: pick another sku/region (input location) or request quota; run 'az vm list-skus' / the service list-skus first." >&2 ;;
      registration) echo "remediation: register the resource provider named in stderr on the Gov subscription (az provider register -n <ns>), then dispatch again." >&2 ;;
      policy) echo "remediation: a policy denied the request; the stderr names the assignment. Record it as a finding." >&2 ;;
    esac
    rm -f "$err"; return 1
  done
}

pool_shape() { "${PY[@]}" pool-shape "$1"; }

guard_rg() { "${PY[@]}" rg-guard "$1" || { echo "::error::refusing resource group '$1': only '$RG' may be created or deleted by this probe" >&2; exit 1; }; }

suffix() { az cloud show --query suffixes.storageEndpoint -o tsv; }
acct_dfs() { echo "https://$(get ACCT).dfs.$(get SUFFIX)"; }

# ---- tokens ---------------------------------------------------------------------------------
oidc_token() { # GitHub OIDC token for the Gov federated-credential audience
  [[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" && -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]] || { echo "::error::no ACTIONS_ID_TOKEN_REQUEST_* (job needs permissions: id-token: write)" >&2; return 1; }
  curl -sS --fail-with-body -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=api://AzureADTokenExchangeUS" | jq -r .value
}
# uami_token <uami-name> <resource>: login AS the UAMI (federated credential), print a token for <resource>.
# Retries only the documented-propagation failure of a brand-new federated credential, bounded to 5 min.
uami_token() {
  local name="$1" res="$2" cid dir t i
  cid="$(get "CID_$name")"; dir="$OUT/azcfg-$name"; mkdir -p "$dir"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    AZURE_CONFIG_DIR="$dir" az cloud set --name AzureUSGovernment -o none 2> "$OUT/cloud.err" || { echo "::error::az cloud set failed for the $name config dir: $(head -n 2 "$OUT/cloud.err" | redact | tr '\n' ' ')" >&2; return 1; }
    t="$(oidc_token)" || return 1
    [[ -n "$t"&& "$t" != null ]] && echo "::add-mask::$t"
    if AZURE_CONFIG_DIR="$dir" az login --service-principal -u "$cid" -t "$(get TENANT)" --federated-token "$t" --allow-no-subscriptions -o none 2> "$OUT/login.err"; then
      AZURE_CONFIG_DIR="$dir" az account get-access-token --resource "$res" --query accessToken -o tsv 2> "$OUT/tok.err" && return 0
      echo "::error::token request for $name failed; stderr (redacted): $(head -n 3 "$OUT/tok.err" | redact | tr '\n' ' ')" >&2; return 1
    fi
    if grep -qiE 'AADSTS70021|AADSTS700213|No matching federated identity' "$OUT/login.err"; then
      say "federated credential for $name not visible yet (stderr matched AADSTS70021x), attempt $i of 10, waiting 30s"; sleep 30; continue
    fi
    echo "::error::az login as $name failed; stderr (redacted): $(head -n 4 "$OUT/login.err" | redact | tr '\n' ' ')" >&2; return 1
  done
  echo "::error::federated credential for $name still rejected after 10 attempts / 5 min (last stderr matched the not-yet-visible pattern); whether federated credentials on UAMIs work in this Gov region is not established." >&2
  return 1
}

# http <method> <url> <token> [extra curl args...]: prints the status code; body in $OUT/body.txt. 000 = no HTTP answer.
http() {
  local m="$1" u="$2" t="$3"; shift 3
  local code rc
  code="$(curl -sS -o "$OUT/body.txt" -w '%{http_code}' -X "$m" -H "Authorization: Bearer $t" -H "x-ms-version: 2021-08-06" "$@" "$u" 2> "$OUT/curl.err")"; rc=$?
  if [[ $rc -ne 0 ]]; then
    echo "[spark-id-w0] curl exit $rc for $m (no HTTP answer is reported as 000): $(head -n 1 "$OUT/curl.err")" >&2
    [[ -n "$code" ]] || code=000
  fi
  echo "$code"
}

# wait_code <label> <expected> <timeout-s> <method> <url> <tokenfn-args...>: poll until expected status (RBAC propagation).
wait_code() {
  local label="$1" want="$2" tmo="$3" m="$4" u="$5" uami="$6" res="$7" t="" c="" start=$SECONDS
  while (( SECONDS - start < tmo )); do
    t="$(uami_token "$uami" "$res")" || return 2
    c="$(http "$m" "$u" "$t")"
    [[ "$c" == "$want" ]] && { echo "$c"; return 0; }
    say "$label: got HTTP $c, want $want, waiting 30s for role propagation"; sleep 30
  done
  echo "$c"; return 1
}

SP_STORAGE_RES="https://storage.azure.com/"

# ---- subcommands ----------------------------------------------------------------------------
cmd_plan() {
  local est; est="$("${PY[@]}" cost --pinned)" || { echo "::error::cost shape exceeds the cap" >&2; exit 1; }
  cat <<EOF
PLAN (no Azure call is made by this subcommand)
  sandbox RG        : $RG  (location $LOC, tags delete-by=<+7d> purpose=$PURPOSE)
  create            : 2 UAMIs (uami-ws-a, uami-ws-b + federated credentials), ADLS Gen2 account (containers synapse, lake, m4a, m4b, m4c),
                      Synapse workspace (no managed vnet), Spark pool $WS_POOL (Small x3, auto-pause 5 min, Spark 3.4)
  measure           : M8 dev-endpoint audience, M4 ABAC size/ARM acceptance, M6+M5 ABAC enforced + rename 403 + mutation,
                      M1 Livy session principal, M2 batch principal
  not measured here : M3 (needs storage diagnostic logs / a Log Analytics workspace), M7, M9
  worst-case spend  : USD $est (assumed rate, see w0_helpers.py), cap USD 25.00
  teardown          : az group delete -n $RG, then 'az group exists' must read false or the run fails
EOF
}

cmd_preflight() {
  local rp state
  "${PY[@]}" cost --pinned >/dev/null || { echo "::error::cost estimate above cap; refusing to create anything" >&2; exit 1; }
  for rp in Microsoft.Synapse Microsoft.Storage Microsoft.ManagedIdentity Microsoft.Authorization; do
    state="$(run_az "provider show $rp" az provider show -n "$rp" --query registrationState -o tsv)" || exit 1
    [[ "$state" == Registered ]] || { echo "::error::resource provider $rp is '$state' on the Gov subscription. remediation: az provider register -n $rp (operator or a registration workflow), then dispatch again. Nothing was created." >&2; exit 1; }
  done
  put TENANT "$(az account show --query tenantId -o tsv)"
  put SUFFIX "$(suffix)"
  put SP_OID "$(az account get-access-token --resource https://management.usgovcloudapi.net --query accessToken -o tsv | "${PY[@]}" claims oid)"
  if [[ "$(az group exists -n "$RG")" == true ]]; then
    echo "::error::$RG already exists (a prior run did not tear down, or someone created it). Not adopting it. Dispatch with mode=teardown-only, then run again." >&2; exit 1
  fi
  say "preflight ok"
}

cmd_setup() {
  guard_rg "$RG"
  local delby; delby="$(date -u -d '+7 days' +%F)"
  run_az "group create" az group create -n "$RG" -l "$LOC" --tags "delete-by=$delby" "purpose=$PURPOSE" -o none || exit 1
  put RG_CREATED 1
  local n out
  for n in uami-ws-a uami-ws-b; do
    out="$(run_az "identity create $n" az identity create -g "$RG" -n "$n" -l "$LOC" -o json)" || exit 1
    put "CID_$n" "$(jq -r .clientId <<<"$out")"; put "PID_$n" "$(jq -r .principalId <<<"$out")"
    run_az "federated credential $n" az identity federated-credential create --identity-name "$n" -g "$RG" -n gh-actions \
      --issuer https://token.actions.githubusercontent.com --subject "repo:${GITHUB_REPOSITORY}:environment:gcc-high-deploy" \
      --audiences api://AzureADTokenExchangeUS -o none || { nm 1 "federated identity credential create failed (class printed above); whether Gov supports it for UAMIs is not established by this run"; exit 1; }
  done
  local acct ws
  acct="sparkidw0$(openssl rand -hex 5)"; ws="sparkidw0ws$(openssl rand -hex 4)"
  put ACCT "$acct"; put WS "$ws"
  run_az "storage create" az storage account create -g "$RG" -n "$acct" -l "$LOC" --sku Standard_LRS --kind StorageV2 --hns true \
    --allow-shared-key-access false --min-tls-version TLS1_2 --public-network-access Enabled -o none || exit 1
  local pna; pna="$(az storage account show -g "$RG" -n "$acct" --query publicNetworkAccess -o tsv)"
  put PNA "$pna"; say "storage publicNetworkAccess reads back: $pna"
  local acct_id; acct_id="$(az storage account show -g "$RG" -n "$acct" --query id -o tsv)"; put ACCT_ID "$acct_id"
  run_az "sp blob owner" az role assignment create --assignee-object-id "$(get SP_OID)" --assignee-principal-type ServicePrincipal \
    --role "Storage Blob Data Owner" --scope "$acct_id" -o none || exit 1
  # containers are created with the SP once the grant propagates (retry via wait loop below)
  local c i
  for c in synapse lake m4a m4b m4c; do
    for i in 1 2 3 4 5 6 7 8 9 10; do
      az storage fs create -n "$c" --account-name "$acct" --auth-mode login -o none 2> "$OUT/fs.err" && break
      grep -qiE 'AuthorizationPermissionMismatch|403|Forbidden' "$OUT/fs.err" && { say "container $c: SP grant not effective yet, wait 30s ($i/10)"; sleep 30; continue; }
      echo "::error::container $c create failed: $(head -n 3 "$OUT/fs.err" | redact | tr '\n' ' ')" >&2; exit 1
    done
    az storage fs show -n "$c" --account-name "$acct" --auth-mode login -o none 2> "$OUT/fs.err" || { echo "::error::container $c does not read back as existing after 10 attempts; stderr: $(head -n 2 "$OUT/fs.err" | redact | tr '\n' ' ')" >&2; exit 1; }
  done
  local pw; pw="$(openssl rand -base64 24 | tr -d '/+=' )Aa1!"; echo "::add-mask::$pw"
  run_az "synapse workspace create" az synapse workspace create -g "$RG" -n "$ws" -l "$LOC" --storage-account "$acct" --file-system synapse \
    --sql-admin-login-user sqladminw0 --sql-admin-login-password "$pw" -o none || { nm 1 "synapse workspace could not be created (class printed above)"; exit 1; }
  local msi; msi="$(az synapse workspace show -g "$RG" -n "$ws" --query identity.principalId -o tsv)"; put MSI_OID "$msi"
  put DEV "$(az synapse workspace show -g "$RG" -n "$ws" --query connectivityEndpoints.dev -o tsv)"
  run_az "msi blob contributor" az role assignment create --assignee-object-id "$msi" --assignee-principal-type ServicePrincipal \
    --role "Storage Blob Data Contributor" --scope "$acct_id" -o none || exit 1
  local ip; ip="$(curl -sS --fail https://api.ipify.org)" || { echo "::error::could not read the runner egress IP from api.ipify.org (curl failed); cannot open the workspace firewall for this runner" >&2; exit 1; }
  run_az "synapse firewall" az synapse workspace firewall-rule create -g "$RG" --workspace-name "$ws" -n runner --start-ip-address "$ip" --end-ip-address "$ip" -o none || exit 1
  # Pinned cost shape: Small x3, auto-pause 5 min. Nothing here is tunable by input.
  run_az "spark pool create" az synapse spark pool create --workspace-name "$ws" -n "$WS_POOL" --resource-group "$RG" \
    --node-size "$(pool_shape size)" --node-count "$(pool_shape count)" --enable-auto-pause true --delay 5 --spark-version 3.4 -o none || { nm 1 "spark pool could not be created (Spark 3.4 / Small x3 in $LOC; class printed above)"; exit 1; }
  run_az "synapse compute operator" az synapse role assignment create --workspace-name "$ws" --role "Synapse Compute Operator" \
    --assignee-object-id "$(get PID_uami-ws-a)" --assignee-principal-type ServicePrincipal --scope "workspaces/$ws/bigDataPools/$WS_POOL" -o none || exit 1
  # uami-ws-a: ABAC-conditioned Contributor (root rootA, container lake) + container-scope Contributor on synapse (Commercial finding)
  local cond; cond="$("${PY[@]}" condition --container lake --roots rootA)"
  run_az "abac grant uami-ws-a" az role assignment create --assignee-object-id "$(get PID_uami-ws-a)" --assignee-principal-type ServicePrincipal \
    --role "Storage Blob Data Contributor" --scope "$acct_id" --condition "$cond" --condition-version 2.0 -o none
  local rc=$?; put ABAC_GRANT_RC "$rc"
  if [[ $rc -ne 0 ]]; then
    if grep -qiE "condition|InvalidRoleAssignment|not referenced in role" "$OUT/last-err.txt"; then put ABAC_GRANT_REJECTION condition; else put ABAC_GRANT_REJECTION "other:${LAST_CLASS:-unknown}"; fi
  fi
  run_az "synapse container grant uami-ws-a" az role assignment create --assignee-object-id "$(get PID_uami-ws-a)" --assignee-principal-type ServicePrincipal \
    --role "Storage Blob Data Contributor" --scope "$acct_id/blobServices/default/containers/synapse" -o none || exit 1
  # seed with the SP (Blob Data Owner)
  echo seed > "$OUT/seed.txt"
  for p in rootA/seed.txt rootA/mv.txt rootB/seed.txt; do
    az storage fs file upload -f "$OUT/seed.txt" -p "$p" -s lake --account-name "$acct" --auth-mode login --overwrite -o none || { echo "::error::seed upload $p failed" >&2; exit 1; }
  done
  say "setup ok"
}

cmd_m8() {
  local res t aud rows="[]" c code
  for res in "https://dev.azuresynapse.usgovcloudapi.net" "https://dev.azuresynapse.net"; do
    if t="$(az account get-access-token --resource "$res" --query accessToken -o tsv 2> "$OUT/m8.err")"; then
      aud="$("${PY[@]}" claims aud <<<"$t")"
      code="$(http GET "$(get DEV)/workspace?api-version=2020-12-01" "$t")"
      rows="$(jq -c --arg r "$res" --arg a "$aud" --arg c "$code" '. + [{requested:$r,aud:$a,devEndpointHttp:$c}]' <<<"$rows")"
    else
      rows="$(jq -c --arg r "$res" --arg e "$(head -n 2 "$OUT/m8.err" | redact | tr '\n' ' ')" '. + [{requested:$r,tokenError:$e}]' <<<"$rows")"
    fi
  done
  emit 8 measured "$(jq -cn --argjson rows "$rows" --arg ep "$(get DEV)" '{devEndpointHost:($ep|sub("^https://";"")),candidates:$rows}')"
}

cmd_m4() {
  local acct_id; acct_id="$(get ACCT_ID)"
  local pid; pid="$(get PID_uami-ws-b)"
  local l50; l50="$("${PY[@]}" condition --container lake --roots "$("${PY[@]}" roots --count 50)" --shape design | "${PY[@]}" length)"
  local rows="[]" spec shape n cont cond len err cls
  for spec in "compact 23 m4a" "compact 24 m4b" "design 50 m4c"; do
    read -r shape n cont <<<"$spec"
    cond="$("${PY[@]}" condition --container "$cont" --roots "$("${PY[@]}" roots --count "$n")" --shape "$shape")"
    len="$(printf '%s' "$cond" | "${PY[@]}" length)"
    if az role assignment create --assignee-object-id "$pid" --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" \
        --scope "$acct_id/blobServices/default/containers/$cont" --condition "$cond" --condition-version 2.0 -o none 2> "$OUT/m4.err"; then
      rows="$(jq -c --arg s "$shape" --argjson n "$n" --argjson l "$len" '. + [{shape:$s,roots:$n,chars:$l,arm:"accepted"}]' <<<"$rows")"
    elif grep -qiE 'Condition length cannot exceed' "$OUT/m4.err"; then
      rows="$(jq -c --arg s "$shape" --argjson n "$n" --argjson l "$len" '. + [{shape:$s,roots:$n,chars:$l,arm:"rejected-length"}]' <<<"$rows")"
    else
      err="$(head -n 2 "$OUT/m4.err" | redact | tr '\n' ' ')"
      rows="$(jq -c --arg s "$shape" --argjson n "$n" --argjson l "$len" --arg e "$err" '. + [{shape:$s,roots:$n,chars:$l,arm:"other-error-not-a-length-verdict",stderr:$e}]' <<<"$rows")"
    fi
  done
  emit 4 measured "$(jq -cn --argjson rows "$rows" --argjson l50 "$l50" '{design50Chars:$l50,platformMaxMeasuredOnCommercial:8192,runs:$rows}')"
}

cmd_m6m5() {
  local dfs; dfs="$(acct_dfs)"; local c
  if [[ "$(get PNA)" != Enabled ]]; then
    nm 5 "storage publicNetworkAccess read back '$(get PNA)' after being set to Enabled; data-plane reachability from the runner was not tested"; nm 6 "same: publicNetworkAccess read back '$(get PNA)', data-plane reachability not tested"; return 0
  fi
  if [[ "$(get ABAC_GRANT_RC)" != 0 ]]; then
    if [[ "$(get ABAC_GRANT_REJECTION)" == condition ]]; then emit 6 measured '{"abacAvailable":"n","evidence":"ARM rejected the conditioned role assignment and the stderr matched a condition/role-assignment pattern (see log)"}'
    else nm 6 "conditioned role assignment failed with $(get ABAC_GRANT_REJECTION), not an ABAC rejection pattern; availability not established"; fi
    nm 5 "no conditioned assignment exists"; return 0
  fi
  # positive control: in-root read must become 200 (propagation), else every denial below proves nothing
  c="$(wait_code "control in-root read" 200 420 GET "$dfs/lake/rootA/seed.txt" uami-ws-a "$SP_STORAGE_RES")"; local rc=$?
  if [[ $rc -ne 0 ]]; then
    emit 6 invalid "$(jq -cn --arg c "$c" '{control:"in-root read never reached 200 within 7 min",lastHttp:$c}')"; emit 5 invalid '{"control":"positive control failed"}'; return 0
  fi
  local t; t="$(uami_token uami-ws-a "$SP_STORAGE_RES")" || { nm 5 "token request failed"; return 0; }
  local rdB listA listB mvOut mvIn
  rdB="$(http GET "$dfs/lake/rootB/seed.txt" "$t")"
  listA="$(http GET "$dfs/lake?resource=filesystem&recursive=false&directory=rootA" "$t")"
  listB="$(http GET "$dfs/lake?resource=filesystem&recursive=false&directory=rootB" "$t")"
  mvOut="$(http PUT "$dfs/lake/rootB/mvout.txt" "$t" -H "x-ms-rename-source: /lake/rootA/mv.txt" -H "Content-Length: 0")"
  mvIn="$(http PUT "$dfs/lake/rootA/mvin.txt" "$t" -H "x-ms-rename-source: /lake/rootA/seed.txt" -H "Content-Length: 0")"
  local landed; landed="no"; az storage fs file exists -p rootB/mvout.txt -s lake --account-name "$(get ACCT)" --auth-mode login --query exists -o tsv > "$OUT/landed.txt" 2> "$OUT/landed.err" || landed=unknown; [[ "$(cat "$OUT/landed.txt")" == true ]] && landed=yes
  local enforced=n; [[ "$rdB" == 403 && "$listB" == 403 && "$listA" == 200 ]] && enforced=y
  emit 6 measured "$(jq -cn --arg e "$enforced" --arg rdB "$rdB" --arg lA "$listA" --arg lB "$listB" '{abacAvailable:$e,evidence:{readRootB:$rdB,listRootA:$lA,listRootB:$lB,inRootReadControl:"200"}}')"
  # mutation arm: uami-ws-b gets the same condition WITHOUT the move clause; the same rename should now succeed
  local condm; condm="$("${PY[@]}" condition --container lake --roots rootA --no-move)"
  local mut="not-run"
  if run_az "abac grant uami-ws-b (no move clause)" az role assignment create --assignee-object-id "$(get PID_uami-ws-b)" --assignee-principal-type ServicePrincipal \
      --role "Storage Blob Data Contributor" --scope "$(get ACCT_ID)" --condition "$condm" --condition-version 2.0 -o none; then
    c="$(wait_code "mutation control in-root read" 200 420 GET "$dfs/lake/rootA/seed.txt" uami-ws-b "$SP_STORAGE_RES")"
    if [[ $? -eq 0 ]]; then
      local tb; tb="$(uami_token uami-ws-b "$SP_STORAGE_RES")" || tb=""
      mut="$(http PUT "$dfs/lake/rootB/mvmut.txt" "$tb" -H "x-ms-rename-source: /lake/rootA/mv.txt" -H "Content-Length: 0")"
    else mut="control-failed"; fi
  fi
  local verdict=invalid
  [[ "$mvOut" == 403 && "$mut" == 201 ]] && verdict=measured
  emit 5 "$verdict" "$(jq -cn --arg o "$mvOut" --arg i "$mvIn" --arg m "$mut" --arg landed "$landed" \
    '{renameInToOut:$o,renameInToIn:$i,mutationNoMoveClauseRename:$m,adminReadbackLandedOutside:$landed,expected:"403 with the move clause, 201 without it",runAsSuperUser:"not conditionable on Storage Blob Data Contributor on Commercial; not re-tested here"}')"
}

# poll a Livy resource until its .state is in a target list
livy_wait() { # livy_wait <label> <url> <token-uami> <ok-states-regex> <timeout-s>
  local label="$1" url="$2" tmo="$5" start=$SECONDS st t
  while (( SECONDS - start < tmo )); do
    t="$(uami_token "$3" https://dev.azuresynapse.usgovcloudapi.net)" || return 2
    http GET "$url" "$t" >/dev/null
    st="$(jq -r '.state // .livyInfo.currentState // empty' "$OUT/body.txt" 2> "$OUT/jq.err")"
    [[ "$st" =~ $4 ]] && { echo "$st"; return 0; }
    [[ "$st" =~ ^(dead|error|killed|shutting_down|failed)$ ]] && { echo "$st"; return 1; }
    sleep 20
  done
  echo "timeout(last=$st)"; return 1
}

LIVY="livyApi/versions/2019-11-01-preview/sparkPools/$WS_POOL"

cmd_m1() {
  local dfs_host; dfs_host="$(get ACCT).dfs.$(get SUFFIX)"
  local aud="https://dev.azuresynapse.usgovcloudapi.net"
  local t code
  t="$(uami_token uami-ws-a "$aud")" || { nm 1 "no token for the dev endpoint as uami-ws-a at audience $aud"; return 0; }
  code="$(http POST "$(get DEV)/$LIVY/sessions" "$t" -H 'Content-Type: application/json' \
    -d '{"kind":"pyspark","name":"w0-uami-a","driverMemory":"4g","driverCores":4,"executorMemory":"4g","executorCores":4,"numExecutors":1}')"
  if [[ "$code" != 200 && "$code" != 201 && "$code" != 202 ]]; then
    nm 1 "Livy session create returned HTTP $code with a uami-ws-a token at audience $aud; body: $(head -c 300 "$OUT/body.txt" | redact)"; return 0
  fi
  local sid; sid="$(jq -r .id "$OUT/body.txt")"
  local st; st="$(livy_wait "session" "$(get DEV)/$LIVY/sessions/$sid" uami-ws-a '^idle$' 1200)" || { nm 1 "session $sid never reached idle: $st"; return 0; }
  cat > "$OUT/stmt.py" <<PYEOF
import base64, json
try:
    mssparkutils
except NameError:
    from notebookutils import mssparkutils
t = mssparkutils.credentials.getToken('Storage')
p = t.split('.')[1]; p += '=' * (-len(p) % 4)
print('W0OID=' + json.loads(base64.urlsafe_b64decode(p))['oid'])
base = 'abfss://lake@${dfs_host}/'
spark.range(2).write.mode('overwrite').parquet(base + 'rootA/s_out')
print('W0INROOT_COUNT=' + str(spark.read.parquet(base + 'rootA/s_out').count()))
try:
    spark.range(1).write.mode('overwrite').parquet(base + 'rootB/s_out')
    print('W0OUTROOT_WRITE=allowed')
except Exception as e:
    print('W0OUTROOT_WRITE=' + ('denied403' if '403' in str(e) else 'other:' + type(e).__name__))
PYEOF
  t="$(uami_token uami-ws-a "$aud")" || { nm 1 "token refresh failed"; return 0; }
  code="$(http POST "$(get DEV)/$LIVY/sessions/$sid/statements" "$t" -H 'Content-Type: application/json' -d "$(jq -cn --rawfile c "$OUT/stmt.py" '{code:$c,kind:"pyspark"}')")"
  [[ "$code" == 200 || "$code" == 201 ]] || { nm 1 "statement submit returned HTTP $code"; return 0; }
  local stid; stid="$(jq -r .id "$OUT/body.txt")"
  st="$(livy_wait "statement" "$(get DEV)/$LIVY/sessions/$sid/statements/$stid" uami-ws-a '^available$' 600)" || { nm 1 "statement did not become available: $st"; return 0; }
  local text; text="$(jq -r '.output.data["text/plain"] // .output.evalue // empty' "$OUT/body.txt")"
  t="$(uami_token uami-ws-a "$aud")" && http DELETE "$(get DEV)/$LIVY/sessions/$sid" "$t" >/dev/null
  local oid; oid="$(grep -oE 'W0OID=[0-9a-f-]{36}' <<<"$text" | cut -d= -f2)"
  if [[ -z "$oid" ]]; then nm 1 "statement produced no W0OID line; output (redacted): $(head -c 400 <<<"$text" | redact)"; return 0; fi
  local isa=n isb=n issp=n isa_oid; isa_oid="$(get PID_uami-ws-a)"
  [[ "$oid" == "$isa_oid" ]] && isa=y
  [[ "$oid" == "$(get MSI_OID)" ]] && isb=y
  [[ "$oid" == "$(get SP_OID)" ]] && issp=y
  emit 1 measured "$(jq -cn --arg o "$oid" --arg a "$isa" --arg b "$isb" --arg s "$issp" --arg msi "$(get MSI_OID)" \
     --arg in "$(grep -oE 'W0INROOT_COUNT=[0-9]+' <<<"$text")" --arg out "$(grep -oE 'W0OUTROOT_WRITE=\S+' <<<"$text")" \
     '{sessionStorageOid:$o,equalsUamiWsA:$a,equalsSynapseMsi:$b,equalsDeploySp:$s,synapseMsiOid:$msi,inRoot:$in,outRoot:$out,evidence:"mssparkutils getToken(Storage) oid claim inside the session; no storage diagnostic log in this run",tokenSource:"UAMI via GitHub OIDC federated credential, not IMDS"}')"
}

cmd_m2() {
  local dfs_host; dfs_host="$(get ACCT).dfs.$(get SUFFIX)"
  local aud="https://dev.azuresynapse.usgovcloudapi.net" t code
  cat > "$OUT/batch.py" <<PYEOF
import base64, json
from pyspark.sql import SparkSession
spark = SparkSession.builder.getOrCreate()
try:
    from notebookutils import mssparkutils
except Exception:
    mssparkutils = None
if mssparkutils is None:
    oid = 'NO_MSSPARKUTILS'
else:
    t = mssparkutils.credentials.getToken('Storage')
    p = t.split('.')[1]; p += '=' * (-len(p) % 4)
    oid = json.loads(base64.urlsafe_b64decode(p))['oid']
spark.sparkContext.parallelize([oid], 1).saveAsTextFile('abfss://lake@${dfs_host}/rootA/batch_who')
PYEOF
  az storage fs file upload -f "$OUT/batch.py" -p w0/batch.py -s synapse --account-name "$(get ACCT)" --auth-mode login --overwrite -o none || { nm 2 "batch file upload failed"; return 0; }
  t="$(uami_token uami-ws-a "$aud")" || { nm 2 "no token as uami-ws-a"; return 0; }
  code="$(http POST "$(get DEV)/$LIVY/batches" "$t" -H 'Content-Type: application/json' \
    -d "$(jq -cn --arg f "abfss://synapse@${dfs_host}/w0/batch.py" '{name:"w0-batch-a",file:$f,driverMemory:"4g",driverCores:4,executorMemory:"4g",executorCores:4,numExecutors:1}')")"
  [[ "$code" == 200 || "$code" == 201 || "$code" == 202 ]] || { nm 2 "batch submit returned HTTP $code; body: $(head -c 300 "$OUT/body.txt" | redact)"; return 0; }
  local bid st; bid="$(jq -r .id "$OUT/body.txt")"
  st="$(livy_wait "batch" "$(get DEV)/$LIVY/batches/$bid" uami-ws-a '^(success|dead|error)$' 1200)"
  if [[ "$st" != success ]]; then nm 2 "batch $bid ended in state '$st' (reason not established by this probe; read the Synapse monitoring page of the sandbox before teardown if needed)"; return 0; fi
  rm -rf "$OUT/who"; mkdir -p "$OUT/who"
  az storage fs file download -p rootA/batch_who/part-00000 -s lake --account-name "$(get ACCT)" --auth-mode login -d "$OUT/who/part" --overwrite -o none || { nm 2 "batch succeeded but its output file could not be read back"; return 0; }
  local oid; oid="$(tr -d '[:space:]' < "$OUT/who/part")"
  local isa=n isb=n; [[ "$oid" == "$(get PID_uami-ws-a)" ]] && isa=y; [[ "$oid" == "$(get MSI_OID)" ]] && isb=y
  emit 2 measured "$(jq -cn --arg o "$oid" --arg a "$isa" --arg b "$isb" '{batchStorageOid:$o,equalsUamiWsA:$a,equalsSynapseMsi:$b,scope:"Livy /batches with a uami-ws-a token only; pipeline activities not run"}')"
}

cmd_teardown() {
  guard_rg "$RG"
  local ex i tag
  ex="$(run_az "group exists" az group exists -n "$RG")" || { echo "::error::cannot read 'az group exists' after retries. The sandbox state is UNKNOWN; a run that cannot confirm teardown fails." >&2; exit 1; }
  if [[ "$ex" == false ]]; then say "TEARDOWN-READBACK az group exists = false (nothing to delete)"; echo "SPARKID-W0-TEARDOWN exists=false"; return 0; fi
  tag="$(run_az "group show tags" az group show -n "$RG" --query tags.purpose -o tsv)" || { echo "::error::cannot read the tags of $RG after retries; refusing to delete without the purpose tag" >&2; exit 1; }
  if [[ "$tag" != "$PURPOSE" ]]; then echo "::error::$RG exists but its purpose tag reads '$tag', not '$PURPOSE'. Refusing to delete a group this probe cannot show it created. Operator action needed." >&2; exit 1; fi
  for i in 1 2 3; do
    if az group delete -n "$RG" --yes --no-wait 2> "$OUT/td.err"; then break; fi
    [[ "$(classify "$OUT/td.err")" == transient && $i -lt 3 ]] && { sleep $((i*20)); continue; }
    echo "::error::az group delete failed (class $(classify "$OUT/td.err")): $(head -n 3 "$OUT/td.err" | redact | tr '\n' ' ')" >&2; exit 1
  done
  local start=$SECONDS
  while (( SECONDS - start < 2400 )); do
    ex="$(run_az "group exists (poll)" az group exists -n "$RG")" || ex=unknown
    [[ "$ex" == false ]] && { say "TEARDOWN-READBACK az group exists = false after $((SECONDS-start))s"; echo "SPARKID-W0-TEARDOWN exists=false seconds=$((SECONDS-start))"; return 0; }
    sleep 30
  done
  echo "::error::TEARDOWN FAILED: 'az group exists -n $RG' still reads '$ex' after 40 min. The sandbox is billing until deleted; operator must delete $RG." >&2
  echo "SPARKID-W0-TEARDOWN exists=$ex"; exit 1
}

cmd_summarize() {
  [[ -s "$OUT/results.jsonl" ]] || { echo "::error::no measurement result was recorded; a run that measured nothing is not a pass" >&2; exit 1; }
  { echo "### spark-id W00 GCC-High probe"; echo; echo '| M | status | detail |'; echo '|---|---|---|'
    jq -r '"| \(.m) | \(.status) | `\(.detail|tostring|.[0:300])` |"' "$OUT/results.jsonl"; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  jq -e 'select(.status=="invalid")' "$OUT/results.jsonl" >/dev/null && { echo "::error::at least one measurement is INVALID (a control failed); publish none of its cells" >&2; exit 2; }
  local need; for need in 1 2 4 5 6 8; do
    jq -e --argjson n "$need" 'select(.m==$n)' "$OUT/results.jsonl" >/dev/null || { echo "::error::measurement $need has no result line" >&2; exit 3; }
  done
  say "summarize ok (not-measured cells are findings with a reason, not failures)"
}

case "${1:-}" in
  plan) cmd_plan ;; preflight) cmd_preflight ;; setup) cmd_setup ;; m8) cmd_m8 ;; m4) cmd_m4 ;;
  m6m5) cmd_m6m5 ;; m1) cmd_m1 ;; m2) cmd_m2 ;; teardown) cmd_teardown ;; summarize) cmd_summarize ;;
  *) echo "usage: $0 plan|preflight|setup|m8|m4|m6m5|m1|m2|teardown|summarize" >&2; exit 64 ;;
esac
