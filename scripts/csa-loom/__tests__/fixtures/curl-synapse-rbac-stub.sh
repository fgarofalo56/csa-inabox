#!/usr/bin/env bash
# Stub `curl` for grant-synapse-rbac.test.mjs: the Synapse role-assignment REST API, one
# assignment per page so the reader has to follow x-ms-continuation. State in $STUB_DIR:
# http.log ("METHOD URL BODY"), auth.log (what curl read on stdin), assign.txt ("ROLE|ID").
# Knobs (env): STUB_SEED (newline-separated "ROLE|ID" present at the start)
#   STUB_ASSIGN_CREATE_FAIL_ID (create for this id answers 403)
#   STUB_INVALID_ID (create for this id answers 400 InvalidPrincipalId)
#   STUB_NOPERSIST (create answers 200, stores nothing)  STUB_LIST_FAIL (list answers 500)
method=GET; out=/dev/null; head=/dev/null; url=""; data=""; page=1
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -D) head="$2"; shift 2 ;;
    -d) data="$2"; shift 2 ;;
    -H) case "$2" in "x-ms-continuation: "*) page="${2#x-ms-continuation: }" ;; esac; shift 2 ;;
    -w | --config | --max-time | --retry | --retry-delay) shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
cat >> "$STUB_DIR/auth.log"
echo "$method $url $data" >> "$STUB_DIR/http.log"
[ -f "$STUB_DIR/assign.txt" ] || printf '%s\n' "${STUB_SEED:-}" | sed '/^$/d' > "$STUB_DIR/assign.txt"
answer() { printf '%s' "$2" > "$out"; printf '%s' "$1"; exit 0; }

# id = the role name with its spaces turned into dashes.
case "$method $url" in
  "GET "*/roleDefinitions\?*)
    defs=""
    for r in "Synapse Administrator" "Synapse SQL Administrator" "Synapse Artifact Publisher" "Synapse Compute Operator" "Synapse Artifact User"; do
      defs="$defs,{\"id\":\"${r// /-}\",\"name\":\"$r\"}"
    done
    answer 200 "[${defs#,}]" ;;
  "GET "*/roleAssignments\?*)
    [ -n "${STUB_LIST_FAIL:-}" ] && answer 500 '{"error":"list refused"}'
    role="${url##*roleId=}"; role="${role//-/ }"
    line="$(grep -F "$role|" "$STUB_DIR/assign.txt" | grep "^$role|" | sed -n "${page}p")"
    more="$(grep "^$role|" "$STUB_DIR/assign.txt" | sed -n "$((page + 1))p")"
    [ -n "$more" ] && printf 'HTTP/1.1 200 OK\r\nx-ms-continuation: %s\r\n' "$((page + 1))" > "$head"
    [ -n "$line" ] && answer 200 "{\"value\":[{\"principalId\":\"${line#*|}\"}]}"
    answer 200 '{"value":[]}' ;;
  "PUT "*/roleAssignments/*)
    role="$(sed -E 's/.*"roleId":"([^"]*)".*/\1/' <<<"$data")"; id="$(sed -E 's/.*"principalId":"([^"]*)".*/\1/' <<<"$data")"
    [ -n "${STUB_ASSIGN_CREATE_FAIL_ID:-}" ] && [ "$id" = "$STUB_ASSIGN_CREATE_FAIL_ID" ] && answer 403 '{"error":"Forbidden: caller is not a Synapse admin"}'
    [ -n "${STUB_INVALID_ID:-}" ] && [ "$id" = "$STUB_INVALID_ID" ] && answer 400 "{\"error\":{\"code\":\"InvalidPrincipalId\",\"message\":\"Invalid Principal Id '$id'.\"}}"
    [ -n "${STUB_NOPERSIST:-}" ] || echo "${role//-/ }|$id" >> "$STUB_DIR/assign.txt"
    answer 200 '{}' ;;
esac
answer 404 "{\"error\":\"stub curl: unexpected $method $url\"}"
