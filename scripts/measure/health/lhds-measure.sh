#!/bin/sh
# LHDS measurement driver (ADR-007 A2, plan Q1-Q7). Run by lhds-dicom-probe-run.mjs --mode measure in the `az aks command invoke` pod:
#   sh lhds-measure.sh <action>        (cwd holds env.sh, hdrA, the STOW templates t*.p0..p4, SQL files, pgq.sh, optionally bloblist.sh and hdrS)
# Prints `MEASURE <q> <key>=<value>` lines (and, via bloblist.sh, `PROBE blob ...` lines). Never prints a token, a header file, a connection string
# or a subscription id. Tools assumed in the pod: sh grep head cut cat tr awk kubectl curl date sleep (no sed, no sort: percentiles are computed by the runner).
# NOT yet exercised live: the first dispatch is the receipt. Every request whose endpoint is from the dcm4chee-arc-light documentation, not from this
# repo, records its HTTP status, so a wrong path reads as an UNKNOWN with the status named, never as a verdict.
#
# SCOPE GUARD: every action that writes (STOW, reject, delete, DDL, tier change) refuses unless the tenant is a synthetic `ms-*` tenant created by this run.
# The one action that touches another tenant (q7) runs a single read-only SQL file (BEGIN READ ONLY) and nothing else.
set -u
. ./env.sh
act=${1:-}
TMP="${TMPDIR:-/tmp}/lhds-ms.$$"
APOD=''; PFPID=''; DB=''; PGTENANT=''; PGQ_ERR=''
cleanup_tmp() { [ -z "$PFPID" ] || kill "$PFPID" 2>/dev/null; rm -f "$TMP".* 2>/dev/null; }
trap cleanup_tmp EXIT
emit() { echo "MEASURE $1 $2=$3"; }
need_synth() { case "${T:-}" in ms-[ab]-[0-9]*) return 0 ;; esac; emit run refused not_a_synthetic_ms_tenant; exit 0; }

uid() { printf '%s%s%019d' "$PFX" "$1" "$((BASE + $2))"; }
# mk <template> <study> <series> <sop> <out>: p0 SOP p1 SOP p2 STUDY p3 SERIES p4 (the runner asserted this order when it built the template)
mk() { { cat "$1.p0"; printf '%s' "$4"; cat "$1.p1"; printf '%s' "$4"; cat "$1.p2"; printf '%s' "$2"; cat "$1.p3"; printf '%s' "$3"; cat "$1.p4"; } > "$5"; }
# req <METHOD> <url> <accept> [bodyfile]: CODE, MS, body in $TMP.b, headers in $TMP.h
req() {
  : > "$TMP.b"; : > "$TMP.h"
  if [ -n "${4:-}" ]; then
    o=$(curl -sS --max-time 60 -o "$TMP.b" -D "$TMP.h" -w '%{http_code} %{time_total}' -X "$1" -H '@hdrA' -H "Accept: $3" -H "Content-Type: $CT" --data-binary "@$4" "$2" 2>/dev/null) || o='000 0'
  else
    o=$(curl -sS --max-time 60 -o "$TMP.b" -D "$TMP.h" -w '%{http_code} %{time_total}' -X "$1" -H '@hdrA' -H "Accept: $3" "$2" 2>/dev/null) || o='000 0'
  fi
  CODE=${o%% *}; SECS=${o#* }
  case "$CODE" in [0-9][0-9][0-9]) ;; *) CODE=000 ;; esac
  MS=$(awk -v s="$SECS" 'BEGIN { printf "%d", s * 1000 + 0.5 }')
}
stow() { # <template> <studyK> <seriesK> <sopK>
  S=$(uid 2 "$2"); SE=$(uid 3 "$3"); SO=$(uid 1 "$4")
  mk "$1" "$S" "$SE" "$SO" "$TMP.body"
  req POST "$GW/studies" 'application/dicom+json' "$TMP.body"
}
cnt() { awk -v p="$1" '{ n += gsub(p, "") } END { print n + 0 }' "$TMP.b"; }
# Rows of an instance QIDO answer that are Key Object Selection documents (the class of a rejection note).
kos() { cnt '"1[.]2[.]840[.]10008[.]5[.]1[.]4[.]1[.]1[.]88[.]59"'; }
# flat <file>: one line, a safe charset, at most 3000 chars (evidence only)
flat() { head -c 3000 "$1" | tr '\r\n' '  ' | tr -c 'A-Za-z0-9 _.,:/=+@()|<>{}[]"-' '_'; }

# ---- archive-direct REST (port-forward from the command pod: node-local, no NetworkPolicy change, no port opened) ------------------
pf_start() {
  APOD=$(kubectl get pods -n "$NS" -l "$SEL" -o jsonpath='{.items[0].metadata.name}' 2> "$TMP.e") || APOD=''
  case "$APOD" in ''|*[!a-z0-9.-]*) return 1 ;; esac
  kubectl port-forward -n "$NS" "pod/$APOD" 18080:8080 > "$TMP.pf" 2>&1 &
  PFPID=$!
  i=0
  while [ "$i" -lt 25 ]; do
    if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:18080/dcm4chee-arc/aets/$AET/rs/instances/count"; then return 0; fi
    i=$((i + 1)); sleep 1
  done
  return 1
}
areq() { # <METHOD> <path>
  : > "$TMP.b"
  o=$(curl -sS --max-time 60 -o "$TMP.b" -w '%{http_code} %{time_total}' -X "$1" -H 'Content-Length: 0' "http://127.0.0.1:18080$2" 2>/dev/null) || o='000 0'
  CODE=${o%% *}; SECS=${o#* }
  case "$CODE" in [0-9][0-9][0-9]) ;; *) CODE=000 ;; esac
  MS=$(awk -v s="$SECS" 'BEGIN { printf "%d", s * 1000 + 0.5 }')
}

# ---- one PostgreSQL step as a one-shot Job: pgq <admin|tenant> <db> <name> <sqlfile> ----------------------------------------------
# Output: MEASURE lines pass through; PGQ_ERR is empty or one of apply_failed job_not_complete logs_unreadable token sqlstate_<5 chars> connect.
pgq() {
  who=$1; db=$2; nm="dcm-ms-$3"; sqlf=$4; PGQ_ERR=''
  if [ "$who" = admin ]; then SA='lhds-pg-admin'; PU=$PGADMIN; else SA=$ARC; PU=$PGTENANT; fi
  kubectl delete job "$nm" -n "$NS" --ignore-not-found > /dev/null 2>&1
  if ! { kubectl create configmap "$nm" -n "$NS" --from-file=q.sql="$sqlf" --from-file=pgq.sh=pgq.sh --dry-run=client -o yaml > "$TMP.c" 2> "$TMP.pe" && kubectl apply --server-side --force-conflicts -f "$TMP.c" > /dev/null 2> "$TMP.pe" && kubectl label configmap "$nm" -n "$NS" loom.health/measure=true "loom.health/measure-run=$T" --overwrite > /dev/null 2> "$TMP.pe"; }; then PGQ_ERR=apply_failed; kubectl delete configmap "$nm" -n "$NS" --ignore-not-found > /dev/null 2>&1; return 1; fi
  # (every ConfigMap carries loom.health/measure=true and this run's tenant as loom.health/measure-run: cleanup deletes by that label only, never by name pattern)
  cat > "$TMP.j" <<JOBEOF
apiVersion: batch/v1
kind: Job
metadata: { name: $nm, namespace: $NS, labels: { app: $nm, loom.health/measure: 'true', loom.health/measure-run: $T } }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 240
  ttlSecondsAfterFinished: 900
  template:
    metadata: { labels: { app: $nm, loom.health/tenant: $T, azure.workload.identity/use: 'true' } }
    spec:
      serviceAccountName: $SA
      restartPolicy: Never
      securityContext: { runAsNonRoot: true, runAsUser: 70, seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: psql
          image: $PGIMG
          command: ['/bin/sh', '/tpl/pgq.sh']
          env:
            - { name: PGHOST, value: '$PGHOSTV' }
            - { name: PGPORT, value: '5432' }
            - { name: PGUSER, value: '$PU' }
            - { name: PGDATABASE, value: '$db' }
            - { name: PGSSLMODE, value: 'require' }
            - { name: LOOM_PG_SCOPE_ENC, value: '$PGSCOPE_ENC' }
            - { name: LOOM_ROLE, value: '${PGTENANT:-none}' }
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } }
          resources: { requests: { cpu: 50m, memory: 64Mi }, limits: { cpu: 250m, memory: 128Mi } }
          volumeMounts: [ { name: tpl, mountPath: /tpl }, { name: tmp, mountPath: /tmp } ]
      volumes:
        - { name: tpl, configMap: { name: $nm } }
        - { name: tmp, emptyDir: {} }
JOBEOF
  if ! kubectl apply --server-side --force-conflicts -f "$TMP.j" > /dev/null 2> "$TMP.pe"; then PGQ_ERR=apply_failed; kubectl delete configmap "$nm" -n "$NS" --ignore-not-found > /dev/null 2>&1; return 1; fi
  if ! kubectl wait --for=condition=complete "job/$nm" -n "$NS" --timeout=200s > /dev/null 2> "$TMP.pe"; then PGQ_ERR=job_not_complete; fi
  if kubectl logs "job/$nm" -n "$NS" > "$TMP.pq" 2> "$TMP.pe"; then
    grep '^MEASURE ' "$TMP.pq"
    st=$(awk '/^ERROR:/ { print $2; exit }' "$TMP.pq")
    [ -z "$st" ] || PGQ_ERR="sqlstate_$st"
    if grep -q '^PGQ token=' "$TMP.pq"; then PGQ_ERR=token; fi
    if grep -q 'FATAL' "$TMP.pq"; then PGQ_ERR=connect; fi
  else PGQ_ERR=${PGQ_ERR:-logs_unreadable}; fi
  kubectl delete job "$nm" -n "$NS" --ignore-not-found > /dev/null 2>&1
  kubectl delete configmap "$nm" -n "$NS" --ignore-not-found > /dev/null 2>&1
  return 0
}
pgq_note() { [ -z "$PGQ_ERR" ] || emit "$1" "pgq_err_$2" "$PGQ_ERR"; }
tenant_db() { # DB and the tenant's PG role, read from the archive Deployment (never hard-coded)
  DB=$(kubectl get deploy "$ARC" -n "$NS" -o jsonpath='{.spec.template.spec.containers[?(@.name=="arc")].env[?(@.name=="POSTGRES_DB")].value}' 2> "$TMP.e") || DB=''
  PGTENANT=$(kubectl get deploy "$ARC" -n "$NS" -o jsonpath='{.spec.template.spec.containers[?(@.name=="arc")].env[?(@.name=="POSTGRES_USER")].value}' 2> "$TMP.e") || PGTENANT=''
  case "$DB" in ''|*[!A-Za-z0-9_]*) DB=''; return 1 ;; esac
  case "$PGTENANT" in ''|*[!A-Za-z0-9_-]*) PGTENANT=''; return 1 ;; esac
  return 0
}
set_step() { printf "UPDATE dcm4chee.loom_mq1_state SET step = '%s' WHERE k = 1;\n" "$1" > "$TMP.s.sql"; pgq admin "$DB" "s$2" "$TMP.s.sql"; sleep 1; }
blobs() { if [ -f bloblist.sh ]; then sh ./bloblist.sh; else echo 'PROBE blob error=no_bloblist_script'; fi; }

case "$act" in
  prep)
    for t in curl kubectl awk date sleep tr head cat grep; do if command -v "$t" > /dev/null 2>&1; then emit run "tool_$t" yes; else emit run "tool_$t" no; fi; done
    if kubectl get deploy "$ARC" -n "$NS" -o name > /dev/null 2> "$TMP.e"; then emit run archive_deployment present; else emit run archive_deployment absent; fi
    if tenant_db; then emit run pg_target resolved; else emit run pg_target unresolved; fi
    kubectl get svc "$ARC" -n "$NS" -o jsonpath='{range .spec.ports[*]}{.name}{":"}{.port}{","}{end}' > "$TMP.p" 2> "$TMP.e" && emit run svc_ports "$(cat "$TMP.p")"
    kubectl get networkpolicy "$ARC-ingress" -n "$NS" -o jsonpath='{range .spec.ingress[*].ports[*]}{.port}{","}{end}' > "$TMP.p" 2> "$TMP.e" && emit run np_ingress_ports "$(cat "$TMP.p")"
    ;;

  q1)  # which archive tables and operations fire per operation (counting trigger on EVERY archive table of the synthetic tenant's schema)
    need_synth
    tenant_db || { emit q1 setup pg_target_unresolved; exit 0; }
    pgq admin "$DB" q1setup q1_setup.sql; pgq_note q1 setup
    if ! pf_start; then emit q1 act_archive_rest port_forward_failed; fi
    set_step stow1 1
    stow t1 100 100 100; emit q1 act_stow1 "$CODE"
    set_step stow3 2
    for j in 0 1 2; do stow t1 110 "$((110 + j))" "$((110 + j))"; emit q1 "act_stow3_$j" "$CODE"; done
    set_step softdel 3
    areq POST "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 100)/reject/$CODE_REJECT"; emit q1 act_softdel "$CODE"
    set_step harddel 4
    areq DELETE "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 100)"; emit q1 act_harddel "$CODE"
    set_step exprej 5
    areq POST "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 110)/reject/$CODE_REJECT"; emit q1 act_exprej "$CODE"
    set_step expiry 6
    areq DELETE "/dcm4chee-arc/reject/$CODE_REJECT?rejectedBefore=$TOMORROW"; emit q1 act_expiry "$CODE"
    if [ -n "${CODE_COMPARE:-}" ]; then
      set_step cmpstow 7
      stow t1 120 120 120; emit q1 act_cmpstow "$CODE"
      set_step cmprej 8
      areq POST "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 120)/reject/$CODE_COMPARE"; emit q1 act_cmprej "$CODE"
    fi
    sleep 3
    pgq admin "$DB" q1report q1_report.sql; pgq_note q1 report
    pgq admin "$DB" q1drop q1_drop.sql; pgq_note q1 drop
    ;;

  q2list)
    need_synth
    pf_start || { emit q2 list_status port_forward_failed; exit 0; }
    areq GET /dcm4chee-arc/reject; emit q2 list_status "$CODE"
    [ "$CODE" = 200 ] && emit q2 list_body "$(flat "$TMP.b")"
    ;;

  q2)  # per reject code: STOW, QIDO before, reject, QIDO + WADO after; the blob check is the runner's (bloblist.sh output below)
    need_synth
    pf_start || { emit q2 act_archive_rest port_forward_failed; exit 0; }
    i=0
    for cd in $CODES; do
      i=$((i + 1)); k=$((1000 + i * 10))
      emit q2 "c${i}_code" "$cd"
      stow t1 "$k" "$k" "$k"; emit q2 "c${i}_stow" "$CODE"
      req GET "$GW/studies?StudyInstanceUID=$(uid 2 "$k")" 'application/dicom+json'; emit q2 "c${i}_qido_before" "$(cnt '"0020000D"')"
      areq POST "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 "$k")/reject/$cd"; emit q2 "c${i}_reject" "$CODE"
      req GET "$GW/studies?StudyInstanceUID=$(uid 2 "$k")" 'application/dicom+json'; emit q2 "c${i}_qido_after" "$(cnt '"0020000D"')"
      req GET "$GW/studies/$(uid 2 "$k")/series/$(uid 3 "$k")/instances/$(uid 1 "$k")" 'multipart/related; type="application/dicom"; transfer-syntax=*'; emit q2 "c${i}_wado_after" "$CODE"
    done
    blobs
    ;;

  q3a)  # three studies (2 series, 3 instances each); reject one level in each; QIDO instance, SOP class and KOS counts; blob listing at +0
    need_synth
    pf_start || { emit q3 act_archive_rest port_forward_failed; exit 0; }
    # stow3 <k>: 3 instances in 2 series of one study; OK3=1 only when all three were accepted
    stow3() {
      OK3=1
      stow t1 "$1" "$1" "$1"; [ "${CODE#2}" != "$CODE" ] || OK3=0
      stow t1 "$1" "$1" "$(($1 + 1))"; [ "${CODE#2}" != "$CODE" ] || OK3=0
      stow t1 "$1" "$(($1 + 2))" "$(($1 + 2))"; [ "${CODE#2}" != "$CODE" ] || OK3=0
    }
    # lvlpath <level> <k>
    lvlpath() {
      case "$1" in
        instance) echo "/studies/$(uid 2 "$2")/series/$(uid 3 "$2")/instances/$(uid 1 "$2")" ;;
        series) echo "/studies/$(uid 2 "$2")/series/$(uid 3 "$2")" ;;
        study) echo "/studies/$(uid 2 "$2")" ;;
      esac
    }
    # count3 <key prefix> <k> <before|after>: instance rows, rows that carry a SOP class (the control for the KOS count), KOS rows
    count3() {
      req GET "$GW/studies/$(uid 2 "$2")/instances" 'application/dicom+json'
      emit q3 "$1inst_$3" "$(cnt '"00080018"')"; emit q3 "$1cuid_$3" "$(cnt '"00080016"')"; emit q3 "$1kos_$3" "$(kos)"
    }
    n=0
    for lvl in instance series study; do
      n=$((n + 1)); k=$((2000 + n * 10))
      stow3 "$k"; emit q3 "lvl_${lvl}_stow_ok" "$OK3"
      count3 "lvl_${lvl}_" "$k" before
      areq POST "/dcm4chee-arc/aets/$AET/rs$(lvlpath "$lvl" "$k")/reject/$CODE_REJECT"; emit q3 "lvl_${lvl}_reject" "$CODE"
      count3 "lvl_${lvl}_" "$k" after
      if [ -n "${CODE_COMPARE:-}" ]; then
        c=$((2100 + n * 10))
        stow3 "$c"; emit q3 "cmp_${lvl}_stow_ok" "$OK3"
        count3 "cmp_${lvl}_" "$c" before
        areq POST "/dcm4chee-arc/aets/$AET/rs$(lvlpath "$lvl" "$c")/reject/$CODE_COMPARE"; emit q3 "cmp_${lvl}_reject" "$CODE"
        count3 "cmp_${lvl}_" "$c" after
      fi
    done
    blobs
    ;;

  q3b)  # +5 min listing, then the hard delete of each study through the archive, QIDO again, blob listing after the purge
    need_synth
    blobs
    echo 'PROBE phase=after_wait'
    pf_start || { emit q3 act_archive_rest port_forward_failed; exit 0; }
    n=0
    for lvl in instance series study; do
      n=$((n + 1)); k=$((2000 + n * 10))
      areq DELETE "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 "$k")"; emit q3 "lvl_${lvl}_hard" "$CODE"
      # a refusal: carry the reason the archive gives (the runner scrubs it before anything is written)
      case "$CODE" in 2??) ;; *) emit q3 "lvl_${lvl}_hard_body" "$(head -c 400 "$TMP.b" | tr '\r\n' '  ' | tr -c 'A-Za-z0-9 _.,:/=+@()|<>{}[]"-' '_')" ;; esac
      req GET "$GW/studies/$(uid 2 "$k")/instances" 'application/dicom+json'; emit q3 "lvl_${lvl}_inst_hard" "$(cnt '"00080018"')"
    done
    sleep 5
    blobs
    ;;

  q4a)  # one instance for the archive-tier test, then the listing the runner reads the exact blob name from
    need_synth
    stow t1 3000 3000 3000; emit q4 stow "$CODE"
    blobs
    ;;

  q4b)  # Set Tier Archive on the synthetic account's blob only, WADO it, then rehydrate (Hot, Standard priority). hdrS = the CI identity's storage bearer.
    need_synth
    case "${BLOB:-}" in "$T"/*) ;; *) emit q4 refused blob_not_under_tenant_prefix; exit 0 ;; esac
    EP=$(kubectl get cronjob "$REF" -n "$NS" -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[0].env[?(@.name=="BLOB_ENDPOINT")].value}' 2> "$TMP.e") || EP=''
    case "$EP" in https://*.blob.*) ;; *) emit q4 refused no_blob_endpoint; exit 0 ;; esac
    U="$EP/pixel/$BLOB"
    tier_of() { curl -sS --max-time 30 -I -H '@hdrS' -H 'x-ms-version: 2023-11-03' "$U" > "$TMP.h" 2> /dev/null || true; tr 'A-Z' 'a-z' < "$TMP.h" | tr -d '\r' | awk -F': *' -v k="$1" '$1 == k { print $2; exit }'; }
    emit q4 tier_before "$(tier_of x-ms-access-tier)"
    # Hot-tier baseline: the same WADO BEFORE Set Tier. Without a 2xx here a later 409/5xx proves nothing about the archive tier.
    req GET "$GW/studies/$(uid 2 3000)/series/$(uid 3 3000)/instances/$(uid 1 3000)" 'multipart/related; type="application/dicom"; transfer-syntax=*'
    emit q4 wado_baseline "$CODE"
    o=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X PUT -H '@hdrS' -H 'x-ms-version: 2023-11-03' -H 'x-ms-access-tier: Archive' -H 'Content-Length: 0' "$U?comp=tier" 2> /dev/null) || o=000
    emit q4 tier_set_status "$o"
    emit q4 tier_after "$(tier_of x-ms-access-tier)"
    req GET "$GW/studies/$(uid 2 3000)/series/$(uid 3 3000)/instances/$(uid 1 3000)" 'multipart/related; type="application/dicom"; transfer-syntax=*'
    emit q4 wado_status "$CODE"
    emit q4 wado_headers "$(flat "$TMP.h")"
    emit q4 wado_body "$(head -c 400 "$TMP.b" | tr '\r\n' '  ' | tr -c 'A-Za-z0-9 _.,:/=+@()|<>{}[]"-' '_')"
    o=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X PUT -H '@hdrS' -H 'x-ms-version: 2023-11-03' -H 'x-ms-access-tier: Hot' -H 'x-ms-rehydrate-priority: Standard' -H 'Content-Length: 0' "$U?comp=tier" 2> /dev/null) || o=000
    emit q4 rehydrate_status "$o"
    emit q4 archive_status_after_rehydrate "$(tier_of x-ms-archive-status)"
    ;;

  q5)  # two studies, different Issuer of Patient ID; QIDO filters. Other questions leave studies in this tenant, so each answer says which of the two it holds.
    need_synth
    stow ta 4000 4000 4000; emit q5 stow_a "$CODE"
    stow tb 4010 4010 4010; emit q5 stow_b "$CODE"
    # q5get <key> <query>: study rows, and whether study A / study B is among them
    q5get() {
      req GET "$GW/studies$2" 'application/dicom+json'
      emit q5 "$1" "$(cnt '"0020000D"')"; emit q5 "$1_has_a" "$(cnt "\"$(uid 2 4000)\"")"; emit q5 "$1_has_b" "$(cnt "\"$(uid 2 4010)\"")"; emit q5 "$1_status" "$CODE"
    }
    q5get qido_all '?limit=1000'
    q5get qido_issuer_a "?IssuerOfPatientID=$ISS_A"
    q5get qido_issuer_b "?IssuerOfPatientID=$ISS_B"
    q5get qido_issuer_none '?IssuerOfPatientID=NOSUCHFACILITY'
    q5get qido_cross "?PatientID=$PID_A&IssuerOfPatientID=$ISS_B"
    req GET "$GW/studies?StudyInstanceUID=$(uid 2 4000)" 'application/dicom+json'; emit q5 issuer_echo_a "$(cnt "\"$ISS_A\"")"
    ;;

  q6setup) need_synth; tenant_db || { emit q6 setup pg_target_unresolved; exit 0; }; pgq admin "$DB" q6setup q6_setup.sql; pgq_note q6 setup ;;
  q6role)  # as the tenant's own PG role: may it INSERT into the outbox, and is it refused CREATE TRIGGER?
    need_synth; tenant_db || { emit q6 role pg_target_unresolved; exit 0; }
    pgq tenant "$DB" q6role q6_role.sql; pgq_note q6 role
    pgq tenant "$DB" q6roleddl q6_roleddl.sql; pgq_note q6 roleddl
    ;;
  q6load)  # MODE nt|tr, SIZE (cell label), N instances this chunk, START index within the cell, DEADLINE seconds for the chunk
    need_synth
    end=$(( $(date +%s) + DEADLINE )); i=0; fail=0; ua=0; line=''; c=0
    while [ "$i" -lt "$N" ] && [ "$(date +%s)" -lt "$end" ]; do
      k=$((10000 + OFFSET + START + i))
      stow t1 "$k" "$k" "$k"
      case "$CODE" in 2??) ;; 401) ua=$((ua + 1)); fail=$((fail + 1)) ;; *) fail=$((fail + 1)) ;; esac
      line="$line$MS,"; c=$((c + 1))
      if [ "$c" -ge 150 ]; then emit q6 "times_${MODE}_${SIZE}" "$line"; line=''; c=0; fi
      i=$((i + 1))
    done
    [ -z "$line" ] || emit q6 "times_${MODE}_${SIZE}" "$line"
    emit q6 "done_${MODE}_${SIZE}" "$i"; emit q6 "fail_${MODE}_${SIZE}" "$fail"; emit q6 "unauth_${MODE}_${SIZE}" "$ua"
    ;;
  q6rej)  # MODE nt|tr: reject N one-instance studies the 100 cell stored, keys FIRST..FIRST+N-1; timed per request, archive-direct
    need_synth
    pf_start || { emit q6 "rej_err_${MODE}" port_forward_failed; exit 0; }
    i=0; ok=0; fail=0; line=''
    while [ "$i" -lt "$N" ]; do
      k=$((10000 + FIRST + i))
      areq POST "/dcm4chee-arc/aets/$AET/rs/studies/$(uid 2 "$k")/reject/$CODE_REJECT"
      case "$CODE" in 2??) ok=$((ok + 1)); line="$line$MS," ;; *) fail=$((fail + 1)); emit q6 "rej_status_${MODE}" "$CODE" ;; esac
      i=$((i + 1))
    done
    emit q6 "rejtimes_${MODE}" "$line"; emit q6 "rej_ok_${MODE}" "$ok"; emit q6 "rej_fail_${MODE}" "$fail"
    ;;
  q6conc)  # 20 STOWs at once
    need_synth
    j=0
    while [ "$j" -lt 20 ]; do
      k=$((50000 + j)); S=$(uid 2 "$k"); SE=$(uid 3 "$k"); SO=$(uid 1 "$k")
      mk t1 "$S" "$SE" "$SO" "$TMP.cb$j"
      ( o=$(curl -sS --max-time 90 -o /dev/null -w '%{http_code}' -X POST -H '@hdrA' -H 'Accept: application/dicom+json' -H "Content-Type: $CT" --data-binary "@$TMP.cb$j" "$GW/studies" 2> /dev/null) || o=000; echo "$o" > "$TMP.cr$j" ) &
      j=$((j + 1))
    done
    wait
    ok=0; j=0
    while [ "$j" -lt 20 ]; do r=$(cat "$TMP.cr$j" 2> /dev/null); case "$r" in 2??) ok=$((ok + 1)) ;; esac; j=$((j + 1)); done
    emit q6 conc_n 20; emit q6 conc_ok "$ok"
    ;;
  q6report) need_synth; tenant_db || { emit q6 report pg_target_unresolved; exit 0; }; pgq admin "$DB" q6report q6_report.sql; pgq_note q6 report; blobs ;;
  q6ports)  # read-only: which ports does the archive Service expose, which does its ingress policy admit. NO connection to an HL7 or DIMSE port is made.
    kubectl get svc "$ARC" -n "$NS" -o jsonpath='{range .spec.ports[*]}{.name}{":"}{.port}{","}{end}' > "$TMP.p" 2> "$TMP.e" && emit q6 svc_ports "$(cat "$TMP.p")" || emit q6 svc_ports unreadable
    kubectl get networkpolicy "$ARC-ingress" -n "$NS" -o jsonpath='{range .spec.ingress[*].ports[*]}{.port}{","}{end}' > "$TMP.p" 2> "$TMP.e" && emit q6 np_ingress_ports "$(cat "$TMP.p")" || emit q6 np_ingress_ports unreadable
    ;;

  q7)  # ONE read-only SQL file against the (kept, demo) FHIR tenant database; q7.sql is BEGIN READ ONLY + SELECT only (the runner's tests assert it)
    pgq admin "$DEMO_DB" q7 q7.sql; pgq_note q7 outbox
    ;;

  cleanup)  # best effort, idempotent: scratch triggers/tables of the synthetic tenant, any measurement Job/ConfigMap, the port-forward
    need_synth
    r=ok
    if [ "${NOPG:-0}" = 1 ]; then : # no PostgreSQL target was ever resolved, so no scratch object was ever created
    elif tenant_db; then
      pgq admin "$DB" q1drop q1_drop.sql; [ -z "$PGQ_ERR" ] || r=partial
      pgq admin "$DB" q6drop q6_drop.sql; [ -z "$PGQ_ERR" ] || r=partial
    else r=partial; fi
    # By THIS run's label only: another run's objects and a real tenant whose slug starts ms- are never matched.
    kubectl delete job,configmap -n "$NS" -l "loom.health/measure=true,loom.health/measure-run=$T" --ignore-not-found > /dev/null 2>&1 || true
    emit run cleanup "$r"
    ;;
  *) emit run error unknown_action ;;
esac
exit 0
