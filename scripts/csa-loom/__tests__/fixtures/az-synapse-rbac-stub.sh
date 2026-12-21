#!/usr/bin/env bash
# Stub `az` for grant-synapse-rbac.test.mjs. A stub of AZURE, not of the scripts under
# test. State lives in $STUB_DIR: calls.log (every call), assign.txt ("ROLE|ID" lines),
# secret (exists while the job holds the deploy credential), job (exists while the job does).
# Knobs (env): STUB_ENV_FAIL STUB_CREATE_FAIL STUB_START_FAIL STUB_STATUS STUB_DELETE_FAIL
#   STUB_ASSIGN_CREATE_FAIL_ID (create for this id exits 1)  STUB_NOPERSIST (create exits 0, stores nothing)
#   STUB_LIST_FAIL (list exits 1)
echo "$*" >> "$STUB_DIR/calls.log"
args=" $* "
case "$1 $2 $3" in
  "containerapp env show")
    if [ -n "${STUB_ENV_FAIL:-}" ]; then echo "ERROR: (AuthorizationFailed) no access" >&2; exit 1; fi
    case "$args" in *" location "*) echo "usgovvirginia" ;; *) echo "/subscriptions/s/resourceGroups/r/providers/Microsoft.App/managedEnvironments/cae" ;; esac
    exit 0 ;;
  "containerapp job create")
    if [ -n "${STUB_CREATE_FAIL:-}" ]; then echo "ERROR: create refused" >&2; exit 1; fi
    : > "$STUB_DIR/job"; exit 0 ;;
  "containerapp job update") : > "$STUB_DIR/job"; exit 0 ;;
  "containerapp job secret")
    # STUB_SECRET_FAIL_N: the first N calls exit 1 with STUB_SECRET_FAIL_MSG after az's spinner
    # text (no newline), reproducing run 50688257721's stderr shape.
    if [ -n "${STUB_SECRET_FAIL_N:-}" ]; then
      n=$(cat "$STUB_DIR/secret_calls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$STUB_DIR/secret_calls"
      if [ "$n" -le "$STUB_SECRET_FAIL_N" ]; then
        printf '/ Running ..\r| Running ..%s\n' "${STUB_SECRET_FAIL_MSG:-ERROR: ('Connection aborted.', ConnectionResetError(104, 'Connection reset by peer'))}" >&2
        exit 1
      fi
    fi
    : > "$STUB_DIR/secret"; exit 0 ;;
  "containerapp job start")
    if [ -n "${STUB_START_FAIL:-}" ]; then echo "ERROR: start refused" >&2; exit 1; fi
    echo "exec1"; exit 0 ;;
  "containerapp job execution") echo "${STUB_STATUS:-Succeeded}"; exit 0 ;;
  "containerapp job delete")
    if [ -n "${STUB_DELETE_FAIL:-}" ]; then echo "ERROR: delete refused" >&2; exit 1; fi
    rm -f "$STUB_DIR/job" "$STUB_DIR/secret"; exit 0 ;;
  "containerapp job show")
    if [ -f "$STUB_DIR/job" ]; then exit 0; fi
    echo "ERROR: (ResourceNotFound) The Resource was not found" >&2; exit 1 ;;
esac
case "$1 $2" in
  "cloud set"|"login "*|"account set") exit 0 ;;
esac
if [ "$1 $2 $3" = "synapse role assignment" ]; then
  role=""; id=""; prev=""
  for a in "$@"; do
    case "$prev" in --role) role="$a" ;; --assignee-object-id) id="$a" ;; --query) id="$(echo "$a" | sed -n "s/.*principalId=='\([^']*\)'.*/\1/p")" ;; esac
    prev="$a"
  done
  # STUB_SEED: newline-separated "ROLE|ID" assignments present at the start.
  if [ ! -f "$STUB_DIR/assign.txt" ]; then printf '%s\n' "${STUB_SEED:-}" | sed '/^$/d' > "$STUB_DIR/assign.txt"; fi
  case "$4" in
    list)
      if [ -n "${STUB_LIST_FAIL:-}" ]; then echo "ERROR: list refused" >&2; exit 1; fi
      grep -cxF "$role|$id" "$STUB_DIR/assign.txt" || true; exit 0 ;;
    create)
      if [ -n "${STUB_ASSIGN_CREATE_FAIL_ID:-}" ] && [ "$id" = "$STUB_ASSIGN_CREATE_FAIL_ID" ]; then echo "ERROR: (Forbidden) caller is not a Synapse admin" >&2; exit 1; fi
      [ -n "${STUB_NOPERSIST:-}" ] || echo "$role|$id" >> "$STUB_DIR/assign.txt"
      exit 0 ;;
  esac
fi
echo "stub az: unexpected call: $*" >&2
exit 99
