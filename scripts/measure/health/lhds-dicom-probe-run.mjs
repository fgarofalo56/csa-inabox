#!/usr/bin/env node
/**
 * Orchestrator for .github/workflows/lhds-dicom-probe.yml (#5555, LHDS W3-4): the live receipt for the per-tenant DICOM engine, and the
 * ADR-002 kill-criterion run. Modelled on lhds-fhir-crud-probe-run.mjs (same deploy SP, same loom-aca runner, same token minting).
 * NOT yet exercised live: the first dispatch is the receipt.
 *
 *   create   two SYNTHETIC tenants dc-a-/dc-b-<yyyymmddhhmm>; tenant.create CHAINS dicom-tenant.ensure-engine (the `dicom.chained` receipt names it);
 *            wait on that job. Publishes owned slugs, the engine job ids and the issuer (non-secret) to --outputs-file.
 *   probe    --mode receipt         one `az aks command invoke` into the stamp: STOW/WADO/QIDO through tenant A's gateway Service, cross-tenant denials,
 *                                   the archive's datasource evidence; then the runner (in-VNet, Entra login) lists the pixel container.
 *            --mode kill_criterion  an in-cluster Job STOWs continuously for >= 200 min (ADR-002 W3 kill criterion); this process refreshes the
 *                                   Job's bearer token, then collects attempts/failures, archive restarts and refresher evidence.
 *            --mode measure        the LHDS measurement session (plan Q1-Q7, ADR-007 A2): hands over to lhds-measure-run.mjs (synthetic ms- tenants only;
 *                                  see docs/fiab/health/lhds-measurement-session.md). Exit 0 all ANSWERED, 2 some UNKNOWN/PARTIAL, 1 runner or cleanup failed.
 *   cleanup  delegates to the CRUD probe's phaseCleanup (disable clients, tenant.destroy, then the engines' teardown).
 *
 * Exit 0 pass, 1 defect, 2 unmeasured (deploy-integrity R7: a claim is made only for what was established).
 * Bearer: env LHDS_CP_TOKEN only. Tokens reach the cluster as files (0600), never on a command line.
 *
 * CONTRACT built against (other lanes build it): archive Service dcm-<t>:8080 (gateway pods only); gateway Service dcm-<t>-gw:8080 serving
 * /<t>/dicomweb/v1/... ; its NetworkPolicy admits namespace `aks-command`; blob layout <t>/<yyyy>/<study>/<series>/<sop> in container `pixel` (ADR-004).
 */
import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cpCall, discoverIssuer, mintTenantToken, MintError, verdictLines, redact, SLUG_RE, disableClient } from './mint-tenant-token.mjs';
import { readOwned } from './lhds-edge-probe-run.mjs';
import { phaseCleanup as crudCleanup, WRITER, TERMINAL_RUN_STATES, COMMAND_ID_RE, RESULT_POLL_MS, RESULT_MAX_POLLS, defaultExec, scrub } from './lhds-fhir-crud-probe-run.mjs';

export const NAMESPACE = 'loom-health';
export const GATEWAY_PORT = 8080;
export const COMMAND_NS = 'aks-command';
export const ENSURE_ENGINE_KIND = 'dicom-tenant.ensure-engine';
export const PIXEL_CONTAINER = 'pixel';
/** ADR-002: the storage bearer token lives ~89 minutes; the kill criterion needs >= 2 expiries crossed under load. */
export const TOKEN_LIFE_S = 89 * 60;
export const REQUIRED_EXPIRIES = 2;
export const MIN_DURATION_MIN = 200;
export const MAX_DURATION_MIN = 300;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const JOB_ID_RE = /^job-[0-9a-f]{32}$/;
const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
const ACCOUNT_RE = /^[a-z0-9]{3,24}$/;

export const archiveName = (t) => `dcm-${t}`;
export const gatewayName = (t) => `dcm-${t}-gw`;
export const refresherName = (t) => `dcm-${t}-ref`;
export const gatewayBase = (t) => `http://${gatewayName(t)}.${NAMESPACE}.svc.cluster.local:${GATEWAY_PORT}/${t}/dicomweb/v1`;
export const archivePodSelector = (t) => `app=${archiveName(t)},loom.health/tenant=${t}`;

export const mkSay = (deps) => { const out = deps.out ?? ((s) => console.log(s)); return (s) => out(`lhds-dicom-probe: ${s}`); };
const errText = (r) => r.status === 'network-error' ? `network-error ${r.code}` : `HTTP ${r.status} ${redact(r.json?.error?.code ?? '-', 60)}: ${redact(r.json?.error?.message ?? '(no body)', 200)}`;
export const api = (c, deps, method, path, body) => cpCall(deps, method, `${new URL(c.cpUrl).origin}${path}`, { body, bearer: c.cpToken });

export function parseArgs(argv, env) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { a[argv[i].slice(2)] = argv[i + 1]; i++; }
  const pick = (k, d = '') => String(a[k] ?? d).replace(/\r/g, '').trim();
  return {
    phase: pick('phase'), mode: pick('mode', 'receipt'), cpUrl: pick('cp-url'), stamp: pick('stamp'), a: pick('tenant-a'), b: pick('tenant-b'),
    cpAudience: pick('cp-audience'), publicBase: pick('public-base'), blobGrantNote: pick('blob-grant-note'), ownedFile: pick('owned-file'), outputsFile: pick('outputs-file'), timeoutS: Number.parseInt(pick('timeout-s', '1500'), 10), issuerPath: pick('issuer-path', '/auth'),
    aksRg: pick('aks-rg'), aksName: pick('aks-name'), aksSub: pick('aks-subscription'), engineJobA: pick('engine-job-a'), engineJobB: pick('engine-job-b'),
    durationMin: Number.parseInt(pick('duration-min', String(MIN_DURATION_MIN)), 10), retryS: Number.parseInt(pick('retry-s', '300'), 10),
    measureBudgetMin: Number.parseInt(pick('measure-budget-min', '45'), 10), questions: pick('questions', 'q1,q2,q3,q4,q5,q6,q7'), demoTenant: pick('demo-tenant', 'demo-loom-hea-ab3844'), resultsDir: pick('results-dir'),
    partition: 'probe-site',
    cpToken: String(env.LHDS_CP_TOKEN ?? '').replace(/[\r\n]/g, ''),
  };
}

export function validate(c) {
  if (!['create', 'probe', 'cleanup'].includes(c.phase)) return 'phase must be create, probe or cleanup';
  if (!['receipt', 'kill_criterion', 'measure'].includes(c.mode)) return 'mode must be receipt, kill_criterion or measure';
  // measure writes (triggers, blob tier, rejects, deletes): only on synthetic ms-* tenants this run creates, never on a name that could be a real tenant.
  if (c.mode === 'measure' && !(/^ms-a-\d{12}$/.test(c.a) && /^ms-b-\d{12}$/.test(c.b))) return 'mode measure needs synthetic tenants named ms-a-<yyyymmddhhmm> and ms-b-<yyyymmddhhmm>';
  if (!c.cpToken) return 'no control-plane bearer token (set env LHDS_CP_TOKEN)';
  if (!SLUG_RE.test(c.a) || !SLUG_RE.test(c.b) || c.a === c.b) return 'tenant-a and tenant-b must be distinct slugs matching ^[a-z0-9][a-z0-9-]{1,19}$';
  if (!/^[a-z0-9]{1,20}$/.test(c.stamp)) return 'stamp must match ^[a-z0-9]{1,20}$';
  if (!Number.isInteger(c.timeoutS) || c.timeoutS < 1 || c.timeoutS > 2400) return 'timeout-s must be 1-2400';
  if (c.phase !== 'probe' && !c.ownedFile) return 'owned-file is required for create and cleanup';
  if (c.phase === 'probe') {
    if (!/^[A-Za-z0-9._()-]{1,90}$/.test(c.aksRg)) return 'aks-rg is required (the stamp resource group)';
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(c.aksName)) return 'aks-name is required (the stamp AKS cluster)';
    if (c.aksSub && !GUID_RE.test(c.aksSub)) return 'aks-subscription must be a GUID when given';
    if (!JOB_ID_RE.test(c.engineJobA)) return 'engine-job-a must be the dicom-tenant.ensure-engine job id from the create phase';
    if (c.mode === 'measure') {
      if (!Number.isInteger(c.measureBudgetMin) || c.measureBudgetMin < 5 || c.measureBudgetMin > 120) return 'measure-budget-min must be 5-120';
      if (!/^q[1-7](,q[1-7])*$/.test(c.questions)) return 'questions must be a comma list of q1..q7';
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(c.demoTenant)) return 'demo-tenant must be a tenant slug';
    }
    if (c.mode === 'kill_criterion' && (!Number.isInteger(c.durationMin) || c.durationMin < MIN_DURATION_MIN || c.durationMin > MAX_DURATION_MIN)) {
      return `duration-min must be ${MIN_DURATION_MIN}-${MAX_DURATION_MIN} (two ${TOKEN_LIFE_S / 60}-minute expiries need at least ${REQUIRED_EXPIRIES * TOKEN_LIFE_S / 60} minutes of load)`;
    }
  }
  return null;
}

function writeOutputs(c, say, kv) {
  if (!c.outputsFile) return;
  for (const [k, v] of Object.entries(kv)) {
    if (!/^[A-Za-z0-9_]+$/.test(k) || !/^[A-Za-z0-9:/._,-]*$/.test(String(v))) { say(`REFUSED to write output ${k}: value has characters outside the allowed set`); continue; }
    appendFileSync(c.outputsFile, `${k}=${v}\n`);
  }
}

// ---- synthetic DICOM (no PHI) ------------------------------------------------------------------------------------------

export const SOP_PREFIX = '1.2.826.0.1.3680043.10.5555.'; // 28 chars; + 20 digits = 48 chars, even, < 64
export const SOP_UID_LEN = 48;
/**
 * The probe's SOP Instance UID: prefix + a 20-digit last component. A DICOM UID component never has a leading zero, and the gateway's route grammar rejects
 * one (404 not-found on the WADO path), so the component starts with '1' and the zero-padded clock fills the rest: 28 + 1 + 19 = 48 characters.
 */
export const sopUid = (nowMs) => `${SOP_PREFIX}1${String(nowMs).padStart(19, '0')}`;
const evenPad = (buf, pad) => (buf.length % 2 === 0 ? buf : Buffer.concat([buf, Buffer.from([pad])]));
export function el(group, elem, vr, value) {
  const v = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'latin1');
  const val = evenPad(v, vr === 'UI' ? 0x00 : vr === 'OB' ? 0x00 : 0x20);
  const tag = Buffer.alloc(4); tag.writeUInt16LE(group, 0); tag.writeUInt16LE(elem, 2);
  if (vr === 'OB') { const h = Buffer.alloc(8); h.write('OB', 0, 'latin1'); h.writeUInt32LE(val.length, 4); return Buffer.concat([tag, h.subarray(0, 2), Buffer.alloc(2), h.subarray(4), val]); }
  const len = Buffer.alloc(2); len.writeUInt16LE(val.length, 0);
  return Buffer.concat([tag, Buffer.from(vr, 'latin1'), len, val]);
}
export const us = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; };
export const SOP_CLASS = '1.2.840.10008.5.1.4.1.1.7'; // Secondary Capture Image Storage

/** A tiny valid Part-10 instance (explicit VR little endian, 2x2 8-bit). UIDs are inserted verbatim; all are ASCII with no PHI. */
export function buildDicom({ study, series, sop, date }) {
  const meta = Buffer.concat([
    el(0x0002, 0x0001, 'OB', Buffer.from([0, 1])), el(0x0002, 0x0002, 'UI', SOP_CLASS), el(0x0002, 0x0003, 'UI', sop),
    el(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'), el(0x0002, 0x0012, 'UI', '1.2.826.0.1.3680043.10.5555.1'),
  ]);
  const gl = Buffer.alloc(4); gl.writeUInt32LE(meta.length, 0);
  const data = Buffer.concat([
    el(0x0008, 0x0016, 'UI', SOP_CLASS), el(0x0008, 0x0018, 'UI', sop), el(0x0008, 0x0020, 'DA', date), el(0x0008, 0x0060, 'CS', 'OT'),
    el(0x0010, 0x0010, 'PN', 'PROBE^SYNTHETIC'), el(0x0010, 0x0020, 'LO', 'SYN-PROBE'),
    el(0x0020, 0x000d, 'UI', study), el(0x0020, 0x000e, 'UI', series),
    el(0x0028, 0x0002, 'US', us(1)), el(0x0028, 0x0004, 'CS', 'MONOCHROME2'), el(0x0028, 0x0010, 'US', us(2)), el(0x0028, 0x0011, 'US', us(2)),
    el(0x0028, 0x0100, 'US', us(8)), el(0x0028, 0x0101, 'US', us(8)), el(0x0028, 0x0102, 'US', us(7)), el(0x0028, 0x0103, 'US', us(0)),
    el(0x7fe0, 0x0010, 'OB', Buffer.from([0, 64, 128, 255])),
  ]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM', 'latin1'), el(0x0002, 0x0000, 'UL', gl), meta, data]);
}
export const BOUNDARY = 'loomdcmprobeb0undary7c1e';
export const STOW_CONTENT_TYPE = `multipart/related; type="application/dicom"; boundary=${BOUNDARY}`;
export const stowBody = (dcm) => Buffer.concat([Buffer.from(`--${BOUNDARY}\r\nContent-Type: application/dicom\r\n\r\n`), dcm, Buffer.from(`\r\n--${BOUNDARY}--\r\n`)]);
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The multipart STOW body split around the two SOP UID occurrences (file meta + dataset), so a shell can splice a fresh fixed-length UID in. */
export function stowTemplate({ study, series, date }) {
  if (SOP_PREFIX.length + 20 !== SOP_UID_LEN) throw new Error('SOP prefix length drifted');
  const sop = `${SOP_PREFIX}${'0'.repeat(20)}`;
  const body = stowBody(buildDicom({ study, series, sop, date }));
  const needle = Buffer.from(sop, 'latin1');
  const first = body.indexOf(needle);
  const second = body.indexOf(needle, first + needle.length);
  if (first < 0 || second < 0 || body.indexOf(needle, second + needle.length) !== -1) throw new Error('expected exactly two SOP UID occurrences in the STOW body');
  return { p0: body.subarray(0, first), p1: body.subarray(first + needle.length, second), p2: body.subarray(second + needle.length), prefix: SOP_PREFIX };
}

// ---- in-cluster receipt script ------------------------------------------------------------------------------------------

const UID_RE = /^[0-9.]{1,64}$/;
/**
 * The script run in the aks-command pod (sh + curl + coreutils + kubectl, measured for kubectl/curl on the CRUD probe; sha256sum/head/tail/wc are
 * REPORTED by a `tool` line and their absence makes the hash step unmeasured, never a pass). Holds no secret: tokens are header files hdrA/hdrB.
 */
export function renderReceiptScript({ tenantA, instBytes, study, series, sop, retrySeconds = 300 }) {
  if (!Number.isInteger(retrySeconds) || retrySeconds < 0 || retrySeconds > 420) throw new Error('renderReceiptScript: retrySeconds out of range');
  if (!SLUG_RE.test(tenantA)) throw new Error('renderReceiptScript: tenantA is not a tenant slug');
  if (!Number.isInteger(instBytes) || instBytes < 1) throw new Error('renderReceiptScript: instBytes must be a positive integer');
  for (const [k, v] of Object.entries({ study, series, sop })) if (!UID_RE.test(v)) throw new Error(`renderReceiptScript: ${k} is not a UID`);
  return `#!/bin/sh
set -u
GW='${gatewayBase(tenantA)}'
NS='${NAMESPACE}'
L=${instBytes}
RETRY_S=${retrySeconds}
CR=$(printf '\\r')
STUDY='${study}'
SERIES='${series}'
SOP='${sop}'
CT='${STOW_CONTENT_TYPE}'
TMP="\${TMPDIR:-/tmp}/lhds-dcm.$$"
trap 'rm -f "$TMP".* hdrA hdrB 2>/dev/null' EXIT
CODE=000
for t in sha256sum head tail wc kubectl base64 od; do if command -v $t >/dev/null 2>&1; then echo "PROBE tool $t=yes"; else echo "PROBE tool $t=no"; fi; done

# req <hdrfile|-> <METHOD> <url> [accept] [datafile] -> CODE; body in $TMP.b, headers in $TMP.h
req() {
  hdr=$1; method=$2; url=$3; acc=\${4:-application/dicom+json}
  : > "$TMP.b"; : > "$TMP.h"
  if [ "$hdr" = "-" ]; then
    CODE=$(curl -sS --max-time 60 -o "$TMP.b" -D "$TMP.h" -w '%{http_code}' -X "$method" -H "Accept: $acc" "$url" 2>/dev/null) || CODE=000
  elif [ "$#" -ge 5 ]; then
    CODE=$(curl -sS --max-time 60 -o "$TMP.b" -D "$TMP.h" -w '%{http_code}' -X "$method" -H "@$hdr" -H "Accept: $acc" -H "Content-Type: $CT" --data-binary "@$5" "$url" 2>/dev/null) || CODE=000
  else
    CODE=$(curl -sS --max-time 60 -o "$TMP.b" -D "$TMP.h" -w '%{http_code}' -X "$method" -H "@$hdr" -H "Accept: $acc" "$url" 2>/dev/null) || CODE=000
  fi
  case "$CODE" in [0-9][0-9][0-9]) ;; *) CODE=000 ;; esac
}
body_flat() { b=''; while IFS= read -r line || [ -n "$line" ]; do b="$b$line"; done < "$TMP.b"; }
# evid <label> [h]: the first 1 KB of the last response body (or its headers, with h) as ONE line of a safe charset; never a token, never raw bytes
evid() {
  f="$TMP.b"; [ "\${2:-}" = "h" ] && f="$TMP.h"
  if command -v head >/dev/null 2>&1 && command -v tr >/dev/null 2>&1; then
    d=$(head -c 1024 "$f" | tr '\\r\\n' '||' | tr -c 'A-Za-z0-9 .,:_/={}|"[-' '_')
    echo "PROBE evid $1=$d"
  else echo "PROBE evid $1=(no head or tr in the pod)"; fi
}
# occurrences of $1 in the flattened body -> N
count_occ() { body_flat; N=0; rest=$b; while :; do case "$rest" in *"$1"*) N=$((N + 1)); rest=\${rest#*"$1"} ;; *) break ;; esac; done; }

# 1) token exchange: the archive answers through the gateway only if its PostgreSQL datasource authenticated as the tenant workload identity.
waited=0; try=0
while :; do
  try=$((try + 1)); req hdrA GET "$GW/studies?limit=1"
  echo "PROBE step=ds_try n=$try status=$CODE"
  case "$CODE" in 000|502|503|404|403) ;; *) break ;; esac
  [ "$waited" -lt "$RETRY_S" ] || break
  sleep 15; waited=$((waited + 15))
done
echo "PROBE step=ds_count status=$CODE"
if command -v kubectl >/dev/null 2>&1; then
  if kubectl logs -n "$NS" -l '${archivePodSelector(tenantA)}' --all-containers=true --max-log-requests=6 --tail=3000 > "$TMP.l" 2> "$TMP.le"; then
    m=0; while IFS= read -r line || [ -n "$line" ]; do case "$line" in *[Dd]ata[Ss]ource*|*Hikari*|*[Pp]ostgres*) m=$((m + 1)) ;; esac; done < "$TMP.l"
    echo "PROBE dslog matched=$m"
  else
    why=failed; while IFS= read -r line || [ -n "$line" ]; do case "$line" in *[Ff]orbidden*) why=forbidden ;; esac; done < "$TMP.le"
    echo "PROBE dslog unreadable=$why"
  fi
else echo 'PROBE dslog unreadable=no_kubectl'; fi

# 2) STOW then WADO through tenant A's gateway; the WADO payload is hashed in the pod (the response is multipart: payload = the L bytes before the closing delimiter).
req hdrA POST "$GW/studies" 'application/dicom+json' stow.bin; echo "PROBE step=stow status=$CODE"
evid stow_body
# The archive states where it put the instance (RetrieveURL, rewritten by the gateway to its public path): WADO that, else the URL built from the sent UIDs.
body_flat; RU=$(printf '%s' "$b" | sed -n 's/.*"\\(https\\{0,1\\}:[^"]*\\/studies\\/[0-9.]*\\/series\\/[0-9.]*\\/instances\\/[0-9.]*\\)".*/\\1/p')
WP="studies/$STUDY/series/$SERIES/instances/$SOP"; WSRC=constructed
if [ -n "$RU" ]; then case "\${RU#*/studies/}" in *[!0-9.a-z/]*) ;; *) WP="studies/\${RU#*/studies/}"; WSRC=retrieve_url ;; esac; fi
if [ "$WP" = "studies/$STUDY/series/$SERIES/instances/$SOP" ]; then WSAME=yes; else WSAME=no; fi
echo "PROBE wado_target src=$WSRC same_as_sent=$WSAME path=$WP"
req hdrA GET "$GW/$WP" 'multipart/related; type="application/dicom"; transfer-syntax=*'
WS=$CODE; T=none; SG=none; SN=none; SW=none
if [ "$WS" = "200" ] && command -v sha256sum >/dev/null 2>&1 && command -v head >/dev/null 2>&1 && command -v tail >/dev/null 2>&1 && command -v wc >/dev/null 2>&1; then
  T=$(wc -c < "$TMP.b"); T=$(printf '%s' "$T")
  bnd=''
  while IFS= read -r line || [ -n "$line" ]; do
    line=\${line%"$CR"}
    case "$line" in [Cc]ontent-[Tt]ype:*boundary=*) bnd=\${line#*boundary=}; bnd=\${bnd%%;*}; bnd=\${bnd#\\"}; bnd=\${bnd%\\"} ;; esac
  done < "$TMP.h"
  if [ -n "$bnd" ]; then
    blen=\${#bnd}
    if [ $((T - blen - 8 - L)) -ge 0 ]; then h=$(head -c $((T - blen - 8)) "$TMP.b" | tail -c "$L" | sha256sum); SG=\${h%% *}; fi
    if [ $((T - blen - 6 - L)) -ge 0 ]; then h=$(head -c $((T - blen - 6)) "$TMP.b" | tail -c "$L" | sha256sum); SN=\${h%% *}; fi
  else
    h=$(sha256sum < "$TMP.b"); SW=\${h%% *}
  fi
fi
echo "PROBE step=wado status=$WS bytes=$T sha_crlf=$SG sha_nocrlf=$SN sha_whole=$SW"
# The whole WADO response (<= 64 KiB) is brought back so the RUNNER can parse the DICOM and diff it element by element (this pod has no python).
# Only the bytes of the synthetic probe instance; the runner prints tags, lengths and digests, never a value.
if [ "$WS" = "200" ]; then
  if ! command -v wc >/dev/null 2>&1; then echo 'PROBE wado_dump skipped=no_wc'
  else
    DB=$(wc -c < "$TMP.b"); DB=$(printf '%s' "$DB")
    if [ "$DB" -gt 65536 ]; then echo "PROBE wado_dump skipped=too_large bytes=$DB"
    elif command -v base64 >/dev/null 2>&1; then
      echo "PROBE wado_dump format=b64 bytes=$DB"
      base64 < "$TMP.b" | while IFS= read -r l; do echo "PROBE wado_b64 $l"; done
    elif command -v od >/dev/null 2>&1; then
      echo "PROBE wado_dump format=hex bytes=$DB"
      od -An -v -tx1 < "$TMP.b" | while read -r l; do echo "PROBE wado_hex $l"; done
    else echo 'PROBE wado_dump skipped=no_base64_or_od'; fi
  fi
fi
if [ "$WS" != "200" ]; then
  evid wado_body; evid wado_hdr h
  req hdrA GET "$GW/studies/$STUDY/instances?SOPInstanceUID=$SOP"; count_occ '"00080018"'; echo "PROBE step=wado_qido status=$CODE rows=$N"
fi

# 3) QIDO: the positive control (tenant A sees its study), then tenant B's token on tenant A's gateway, then a direct study fetch, then no token.
req hdrA GET "$GW/studies?StudyInstanceUID=$STUDY"; count_occ '"0020000D"'; echo "PROBE step=qido_a status=$CODE rows=$N"
req hdrB GET "$GW/studies"; count_occ '"0020000D"'; echo "PROBE step=x_qido status=$CODE rows=$N"
req hdrB GET "$GW/studies/$STUDY" 'multipart/related; type="application/dicom"'; echo "PROBE step=x_study status=$CODE"
req - GET "$GW/studies"; echo "PROBE step=notok status=$CODE"

# 4) blob layout, listed FROM INSIDE THE CLUSTER (bloblist.sh): the CI runner cannot resolve the storage privatelink zone, and the account has no public access.
if [ -f bloblist.sh ]; then sh bloblist.sh; else echo 'PROBE blob error=no_bloblist_script'; fi
exit 0
`;
}

const BLOB_JOB = (t) => `dcm-${t}-bl`;
const BLOB_CM = (t) => `dcm-${t}-bl-tpl`;
export const BLOB_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;

/**
 * Run in the aks-command pod after the receipt. Creates a one-shot Job from the refresher CronJob's own image and BLOB_ENDPOINT, running as the tenant's
 * ServiceAccount with the refresher's pod labels (the workload-identity webhook injects the federated token; the namespace NetworkPolicies are ingress-only).
 * The pod lists container pixel with the tenant's own Entra identity: no shared key, no public endpoint, nothing on the CI runner. Prints strict
 * `PROBE blob` lines only.
 */
export function renderBlobListScript({ tenantA, sop, tries, pause, meta, prefix }) {
  if (!SLUG_RE.test(tenantA)) throw new Error('renderBlobListScript: tenantA is not a tenant slug');
  if (!UID_RE.test(sop)) throw new Error('renderBlobListScript: sop is not a UID');
  // Measurement-session options (lhds-measure-run.mjs). All undefined = the receipt's script, byte for byte in the Job spec.
  if (tries !== undefined && (!Number.isInteger(tries) || tries < 1 || tries > 20)) throw new Error('renderBlobListScript: tries must be 1-20');
  if (pause !== undefined && (!Number.isInteger(pause) || pause < 0 || pause > 60)) throw new Error('renderBlobListScript: pause must be 0-60');
  if (prefix !== undefined && !BLOB_NAME_RE.test(prefix)) throw new Error('renderBlobListScript: prefix has characters outside the blob name set');
  const extraEnv = `${tries === undefined ? '' : `            - { name: LIST_TRIES, value: '${tries}' }\n`}${pause === undefined ? '' : `            - { name: LIST_PAUSE, value: '${pause}' }\n`}${meta ? "            - { name: LIST_META, value: '1' }\n" : ''}`;
  return `#!/bin/sh
set -u
NS='${NAMESPACE}'
T='${tenantA}'
REF='${refresherName(tenantA)}'
SA='${archiveName(tenantA)}'
JOB='${BLOB_JOB(tenantA)}'
CM='${BLOB_CM(tenantA)}'
SOP='${sop}'
TMP="\${TMPDIR:-/tmp}/lhds-bl.$$"
trap 'rm -f "$TMP".* 2>/dev/null; kubectl delete job "$JOB" -n "$NS" --ignore-not-found > "$TMP.d1" 2>&1; kubectl delete configmap "$CM" -n "$NS" --ignore-not-found > "$TMP.d2" 2>&1; rm -f "$TMP".d1 "$TMP".d2' EXIT
fail() { echo "PROBE blob error=$1"; exit 0; }
command -v kubectl > "$TMP.k" 2>&1 || fail no_kubectl
IMG=$(kubectl get cronjob "$REF" -n "$NS" -o jsonpath='{.spec.jobTemplate.spec.template.spec.initContainers[0].image}' 2> "$TMP.e1") || fail no_refresher_cronjob
EP=$(kubectl get cronjob "$REF" -n "$NS" -o jsonpath='{.spec.jobTemplate.spec.template.spec.containers[0].env[?(@.name=="BLOB_ENDPOINT")].value}' 2> "$TMP.e2") || fail no_refresher_cronjob
case "$IMG" in ''|*[!A-Za-z0-9./:@_-]*) fail no_refresher_image ;; esac
case "$EP" in https://*.blob.*) ;; *) fail no_blob_endpoint ;; esac
case "$EP" in *[!A-Za-z0-9./:_-]*) fail no_blob_endpoint ;; esac
cat > "$TMP.sh" <<'LISTEOF'
${blobListJobShell()}
LISTEOF
kubectl delete job "$JOB" -n "$NS" --ignore-not-found > "$TMP.e3" 2>&1
kubectl create configmap "$CM" -n "$NS" --from-file=bl.sh="$TMP.sh" --dry-run=client -o yaml > "$TMP.c" 2> "$TMP.e4" || fail apply_failed
kubectl apply --server-side --force-conflicts -f "$TMP.c" > "$TMP.e5" 2>&1 || fail apply_failed
cat > "$TMP.job" <<JOBEOF
apiVersion: batch/v1
kind: Job
metadata: { name: $JOB, namespace: $NS, labels: { app: $JOB } }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 420
  ttlSecondsAfterFinished: 600
  template:
    metadata: { labels: { app: $REF, loom.health/tenant: $T, azure.workload.identity/use: 'true' } }
    spec:
      serviceAccountName: $SA
      restartPolicy: Never
      securityContext: { runAsNonRoot: true, runAsUser: 70, seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: list
          image: $IMG
          command: ['/bin/sh', '/tpl/bl.sh']
          env:
            - { name: LOOM_STORAGE_SCOPE_ENC, value: '${encodeURIComponent('https://storage.azure.com/.default')}' }
            - { name: ENDPOINT, value: '$EP' }
            - { name: CONTAINER, value: '${PIXEL_CONTAINER}' }
            - { name: PREFIX, value: '${prefix ?? '$T/'}' }
            - { name: SOP, value: '$SOP' }
${extraEnv}          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] }, readOnlyRootFilesystem: true }
          resources: { requests: { cpu: 20m, memory: 32Mi }, limits: { memory: 64Mi } }
          volumeMounts: [ { name: tpl, mountPath: /tpl }, { name: tmp, mountPath: /tmp } ]
      volumes:
        - { name: tpl, configMap: { name: $CM } }
        - { name: tmp, emptyDir: {} }
JOBEOF
kubectl apply --server-side --force-conflicts -f "$TMP.job" > "$TMP.e6" 2>&1 || fail apply_failed
if ! kubectl wait --for=condition=complete "job/$JOB" -n "$NS" --timeout=400s > "$TMP.e7" 2>&1; then echo 'PROBE blob note=job_not_complete'; fi
kubectl logs "job/$JOB" -n "$NS" > "$TMP.l" 2> "$TMP.e8" || fail logs_unreadable
n=0
while IFS= read -r line || [ -n "$line" ]; do
  # The Job prints \`BLOB k=v\`; the receipt's grammar is the LOWER-case \`PROBE blob k=v\`. (#5555: relaying it as \`PROBE BLOB\` made every listing line
  # unparseable and the runner reported "no blob line" for a listing that had run.)
  case "$line" in "BLOB "*) n=$((n + 1)); if [ "$n" -le 300 ]; then echo "PROBE blob \${line#BLOB }"; fi ;; esac
done < "$TMP.l"
[ "$n" -gt 0 ] || echo 'PROBE blob error=job_printed_nothing'
exit 0
`;
}

/**
 * The shell the listing Job runs: the token initContainer's request (workload identity -> storage scope), then List Blobs with the bearer, retried while the
 * instance's blob is not there yet. The token is never printed. busybox wget/sed/tr only.
 */
export function blobListJobShell() {
  return `set -u
AUTH="\${AZURE_AUTHORITY_HOST%/}"
RESP=$(wget -q -O - --post-data "client_id=\${AZURE_CLIENT_ID}&grant_type=client_credentials&scope=\${LOOM_STORAGE_SCOPE_ENC}&client_assertion_type=urn%3Aietf%3Aparams%3Aoauth%3Aclient-assertion-type%3Ajwt-bearer&client_assertion=$(cat "$AZURE_FEDERATED_TOKEN_FILE")" "$AUTH/$AZURE_TENANT_ID/oauth2/v2.0/token") || { echo "BLOB error=token_request_failed"; exit 0; }
TOKEN=$(printf '%s' "$RESP" | sed -n 's/.*"access_token":"\\([^"]*\\)".*/\\1/p')
[ -n "$TOKEN" ] || { echo "BLOB error=no_access_token"; exit 0; }
TRIES=\${LIST_TRIES:-8}; PAUSE=\${LIST_PAUSE:-20}; W=\${LIST_DIR:-/tmp}
i=0
while [ "$i" -lt "$TRIES" ]; do
  i=$((i + 1))
  : > "$W/list.xml"
  # -S puts the response status line on stderr; it is read in BOTH outcomes, so an empty listing and a refused one are told apart by the status, not by silence.
  if wget -S -q -O "$W/list.xml" --header "Authorization: Bearer $TOKEN" --header "x-ms-version: 2023-11-03" "$ENDPOINT/$CONTAINER?restype=container&comp=list&prefix=$PREFIX&maxresults=5000" 2> "$W/list.err"; then ok=1; else ok=0; fi
  code=$(sed -n 's/.*HTTP\\/[0-9.]* \\([0-9][0-9][0-9]\\).*/\\1/p' "$W/list.err" | tail -n 1)
  echo "BLOB attempt=$i http=\${code:-none}"
  if [ "$ok" -eq 1 ]; then
    tr '<' '\\n' < "$W/list.xml" | sed -n 's/^Name>//p' > "$W/names"
    if grep -q "$SOP" "$W/names" || [ "$i" -ge "$TRIES" ]; then
      while IFS= read -r nm || [ -n "$nm" ]; do echo "BLOB name=$nm"; done < "$W/names"
      echo "BLOB listed=$(wc -l < "$W/names" | tr -d ' ')"
      # Measurement session only (LIST_META=1): each blob's Creation-Time, so the runner can order the blob write against the archive's row timestamp.
      if [ "\${LIST_META:-0}" = 1 ]; then tr '<' '\\n' < "$W/list.xml" | while IFS= read -r l; do case "$l" in Name\\>*) cur=\${l#Name>} ;; Creation-Time\\>*) echo "BLOB meta=$cur|\${l#Creation-Time>}" ;; esac; done | head -n 300; fi
      # Evidence for a non-match: the first 300 bytes of the List Blobs response (names, never a token) reduced to a safe charset on one line.
      if ! grep -q "$SOP" "$W/names"; then echo "BLOB resp=$(head -c 300 "$W/list.xml" | tr '\\r\\n' '||' | tr -c 'A-Za-z0-9 .,:_/={}|"<>[-' '_')"; fi
      exit 0
    fi
  elif [ "$i" -ge "$TRIES" ]; then
    echo "BLOB resp=$(head -c 300 "$W/list.err" | tr '\\r\\n' '||' | tr -c 'A-Za-z0-9 .,:_/={}|"<>[-' '_')"
    echo "BLOB error=list_failed_http_\${code:-none}"; exit 0
  fi
  sleep "$PAUSE"
done`;
}

const RECEIPT_LINE = /^PROBE step=(ds_count|stow|qido_a|x_qido|x_study|notok|wado_qido) status=(\d{3})(?: count=(\d{1,12}|none))?(?: rows=(\d{1,9}))?$/;
const WADO_LINE = /^PROBE step=wado status=(\d{3}) bytes=(\d{1,12}|none) sha_crlf=([0-9a-f]{64}|none) sha_nocrlf=([0-9a-f]{64}|none) sha_whole=([0-9a-f]{64}|none)$/;
const TARGET_LINE = /^PROBE wado_target src=(retrieve_url|constructed) same_as_sent=(yes|no) path=(studies\/[0-9.]{1,64}\/series\/[0-9.]{1,64}\/instances\/[0-9.]{1,64})$/;
const EVID_LINE = /^PROBE evid (stow_body|wado_body|wado_hdr)=([A-Za-z0-9 .,:_/={}|"[-]{0,1100})$/;
const BLOB_LINE = /^PROBE blob (?:name=([A-Za-z0-9._/-]{1,200})|listed=(\d{1,6})|error=([a-z0-9_]{1,60})|note=([a-z0-9_]{1,60})|attempt=\d{1,2} http=(\d{3}|none)|resp=([A-Za-z0-9 .,:_/={}|"<>[-]{0,320})|meta=([A-Za-z0-9._/-]{1,200})\|([A-Za-z0-9 ,:]{1,40}))$/;
const TOOL_LINE = /^PROBE tool (sha256sum|head|tail|wc|kubectl|base64|od)=(yes|no)$/;
const DUMP_LINE = /^PROBE wado_dump (?:format=(b64|hex) bytes=(\d{1,7})|skipped=([a-z_]{1,24})(?: bytes=(\d{1,12}))?)$/;
const B64_LINE = /^PROBE wado_b64 ([A-Za-z0-9+/=]{1,200})$/;
const HEX_LINE = /^PROBE wado_hex ((?:[0-9a-f]{2} ?){1,64})$/;
const DSLOG_LINE = /^PROBE dslog (?:matched=(\d{1,9})|unreadable=(no_kubectl|forbidden|failed))$/;

/** Step results from a pod's log text. The LAST line per step wins; nothing that is not a PROBE line is read or echoed. */
export function parseReceiptLogs(text) {
  const steps = {}; const tools = {}; let dslog; let tries = 0; let target; const evid = {}; const blob = { names: [], unparsed: [], meta: [] };
  let dump; const dumpParts = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    let m;
    // A line that mentions the blob listing but fits no grammar is KEPT (sanitised, first 3): "no blob line" must never hide output that was printed.
    if (/^PROBE\s+blob/i.test(line) && !BLOB_LINE.test(line)) { if (blob.unparsed.length < 3) blob.unparsed.push(line.replace(/[^A-Za-z0-9 .,:_/={}|"<>[-]/g, '_').slice(0, 160)); continue; }
    if ((m = DUMP_LINE.exec(line))) dump = m[1] ? { format: m[1], bytes: Number(m[2]) } : { skipped: m[3], ...(m[4] ? { bytes: Number(m[4]) } : {}) };
    else if ((m = B64_LINE.exec(line))) dumpParts.push(Buffer.from(m[1], 'base64'));
    else if ((m = HEX_LINE.exec(line))) dumpParts.push(Buffer.from(m[1].replace(/ /g, ''), 'hex'));
    else if ((m = RECEIPT_LINE.exec(line))) {
      steps[m[1]] = { status: Number(m[2]), ...(m[3] !== undefined && m[3] !== 'none' ? { count: Number(m[3]) } : {}), ...(m[4] !== undefined ? { rows: Number(m[4]) } : {}) };
    } else if ((m = WADO_LINE.exec(line))) {
      steps.wado = { status: Number(m[1]), bytes: m[2] === 'none' ? undefined : Number(m[2]), shas: [m[3], m[4], m[5]].filter((x) => x !== 'none') };
    } else if ((m = TARGET_LINE.exec(line))) target = { src: m[1], sameAsSent: m[2] === 'yes', path: m[3] };
    else if ((m = EVID_LINE.exec(line))) evid[m[1]] = m[2];
    else if ((m = BLOB_LINE.exec(line))) {
      if (m[1] !== undefined) blob.names.push(m[1]); else if (m[2] !== undefined) blob.listed = Number(m[2]); else if (m[3] !== undefined) blob.error = m[3]; else if (m[4] !== undefined) blob.note = m[4];
      else if (m[5] !== undefined) blob.http = m[5];
      else if (m[6] !== undefined) blob.resp = m[6];
      else if (m[7] !== undefined) blob.meta.push({ name: m[7], created: m[8] });
    } else if ((m = TOOL_LINE.exec(line))) tools[m[1]] = m[2] === 'yes';
    else if ((m = DSLOG_LINE.exec(line))) dslog = m[1] !== undefined ? { matched: Number(m[1]) } : { unreadable: m[2] };
    else if (/^PROBE step=ds_try n=\d+ status=\d{3}$/.test(line)) tries += 1;
  }
  const wadoDump = dump ? { ...dump, ...(dump.format ? { buf: Buffer.concat(dumpParts), complete: Buffer.concat(dumpParts).length === dump.bytes } : {}) } : undefined;
  return { steps, tools, dslog, tries, target, evid, blob, wadoDump };
}

// ---- WADO byte comparison (#5555) -------------------------------------------------------------------------------------------
//
// WHY the whole-file sha256 of the first live run (probe 47577604538) could not hold: dcm4chee-arc-light 5.35.2 does not hand back the stored file.
// WADO-RS application/dicom is written by DicomObjectOutput.write (dcm4chee-arc-retrieve/.../retrieve/stream/DicomObjectOutput.java:68-93): it opens a
// dcm4che Transcoder over the stored blob (RetrieveServiceImpl.openTranscoder, :722-737, setIncludeFileMetaInformation(true)), so the DICOM file meta
// (group 0002: group length, Implementation Class UID, Implementation Version Name, ...) is REGENERATED by the Transcoder, and the dataset is
// re-encoded; then getAttributesCoercion (RetrieveServiceImpl.java:911-919) merges the archive's own instance attributes back in
// (MergeAttributesCoercion over inst.getAttributes()). Source: github.com/dcm4che/dcm4chee-arc-light tag 5.35.2, read 2026-12-06. The CITED code proves the
// file CAN differ; WHICH elements differ is measured by the next live run (the element diff this runner prints), not asserted here.
//
// The strict invariant implemented in place of whole-file equality: every dataset element the probe SENT comes back with the same VR, length and value
// bytes (Pixel Data (7FE0,0010) included, checked by name), and nothing comes back that was not sent unless it is in WADO_MAY_ADD. Excluded: all of group 0002.
// The breaking value is ANY OTHER difference.
export const WADO_EXCLUDED_GROUPS = Object.freeze([0x0002]);
/** Java String.hashCode over UTF-16 code units, as 8 upper-case hex digits: dcm4che TagUtils.toHexString(s.hashCode()) (dcm4che-core 5.35.2 util/TagUtils.java:79-90, HEX_DIGITS upper-case). */
export function javaHashHex(str) { let h = 0; for (let i = 0; i < str.length; i += 1) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0; return (h >>> 0).toString(16).toUpperCase().padStart(8, '0'); }
const trimPad = (b) => b.toString('latin1').replace(/[\0 ]+$/, '');
/**
 * The Issuer of Patient ID (0010,0021) dcm4chee-arc-light 5.35.2 supplies on a patient that arrives without one. SOURCE: the shipped default archive config
 * (dcm4chee-arc-conf-test ArchiveDeviceFactory.java:1569-1576, also assembly ldap/sample-config.ldif:5200-5207) defines on AE DCM4CHEE the coercion
 * "SupplementIssuerOfPatientID" (merge-attrs:, condition IssuerOfPatientID!=.+) with dcmMergeAttribute
 * IssuerOfPatientID=DCM4CHEE.{PatientName,hash}.{PatientBirthDate,hash}. AttributesFormat (dcm4che-core 5.35.2 util/AttributesFormat.java:334-340) renders
 * {tag,hash} as TagUtils.toHexString(value.hashCode()) or null when the attribute is absent, and java.text.MessageFormat prints a null argument as the text
 * "null". This repo's ldap/ and chart/ ship no override of it (no Issuer string anywhere under apps/loom-health-dicom). The probe sends a PatientName and no
 * PatientBirthDate, so the value is DCM4CHEE.<8 hex>.null = 22 characters, which matches the 22 B observed live (probe 47712403922: returned=22B). The value is
 * DERIVED from the sent dataset by the same formula, never "anything"; a returned value that differs from it FAILs.
 */
export function expectedIssuerOfPatientId(sentEls) {
  const str = (tag) => { const e = sentEls.find((x) => x.tag === tag); return e ? trimPad(e.val) : null; };
  const pn = str(0x00100010); const bd = str(0x00100030);
  return `DCM4CHEE.${pn === null ? 'null' : javaHashHex(pn)}.${bd === null ? 'null' : javaHashHex(bd)}`;
}
/** Elements dcm4chee may ADD to a retrieved dataset (never change one that was sent), each with the VR and the function that computes its ONLY acceptable value. Retrieve AE Title (0008,0054) and Instance Availability (0008,0056) were predicted from RetrieveServiceImpl.java:656-657 but did NOT appear live (probe 47712403922) and are not allowed. */
export const WADO_MAY_ADD = Object.freeze([{ tag: 0x00100021, vr: 'LO', expected: expectedIssuerOfPatientId }]);
const PIXEL_DATA = 0x7fe00010;
const LONG_VR = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
const tagStr = (t) => `(${(t >>> 16).toString(16).padStart(4, '0').toUpperCase()},${(t & 0xffff).toString(16).padStart(4, '0').toUpperCase()})`;

/** Minimal Part-10 reader: explicit VR little endian, defined lengths only. Throws a plain Error naming what is unsupported. */
export function parsePart10(buf) {
  if (buf.length < 132 || buf.subarray(128, 132).toString('latin1') !== 'DICM') throw new Error('no DICM magic at byte 128');
  const els = []; let pos = 132;
  while (pos < buf.length) {
    if (pos + 8 > buf.length) throw new Error(`truncated element header at byte ${pos}`);
    const tag = ((buf.readUInt16LE(pos) << 16) | buf.readUInt16LE(pos + 2)) >>> 0;
    const vr = buf.toString('latin1', pos + 4, pos + 6);
    if (!/^[A-Z]{2}$/.test(vr)) throw new Error(`${tagStr(tag)} at byte ${pos} has no explicit VR (implicit-VR or malformed)`);
    let len; let hdr;
    if (LONG_VR.has(vr)) { len = buf.readUInt32LE(pos + 8); hdr = 12; } else { len = buf.readUInt16LE(pos + 6); hdr = 8; }
    if (len === 0xffffffff) throw new Error(`${tagStr(tag)} has undefined length (unsupported by this minimal reader)`);
    if (pos + hdr + len > buf.length) throw new Error(`${tagStr(tag)} length ${len} runs past the end of the file`);
    els.push({ tag, vr, len, val: buf.subarray(pos + hdr, pos + hdr + len) });
    pos += hdr + len;
  }
  const ts = els.find((e) => e.tag === 0x00020010);
  const tsuid = ts ? ts.val.toString('latin1').replace(/[\0 ]+$/, '') : '';
  if (tsuid !== '1.2.840.10008.1.2.1') throw new Error(`transfer syntax ${tsuid || '(none)'} is not Explicit VR Little Endian; the element diff does not read it`);
  return { els, tsuid };
}

/** The first body part of a multipart/related response and its boundary; the body must open with --boundary. */
export function firstMultipartPart(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString('latin1');
  const m = /^--([!-~]{1,70}?)\r\n/.exec(head);
  if (!m) return { error: 'the WADO body does not open with a multipart delimiter (--boundary CRLF)' };
  const bnd = m[1];
  const start = buf.indexOf('\r\n\r\n', 0, 'latin1');
  if (start < 0) return { error: 'no blank line ends the first part headers' };
  const close = buf.lastIndexOf(`\r\n--${bnd}`, undefined, 'latin1');
  if (close < start + 4) return { error: 'no closing delimiter after the first part' };
  return { part: buf.subarray(start + 4, close), boundary: bnd };
}

const dig = (v) => sha256(v).slice(0, 12);
/** One diff line: tag, VR, lengths and a value digest. Patient-group (0010) values get a length only, never a digest. */
function diffLine(kind, tag, vr, sent, got) {
  const g = tag >>> 16; const d = (e) => (e ? `${e.len}B${g === 0x0010 ? '' : ` sha=${dig(e.val)}`}` : '-');
  return `${kind} ${tagStr(tag)} ${vr} sent=${d(sent)} returned=${d(got)}`;
}

/**
 * Compare what was SENT with what WADO RETURNED. `equal` is true only when every non-excluded sent element is present and byte-identical and the
 * returned dataset adds nothing outside WADO_MAY_ADD, and each such addition carries exactly its expected value. `exact` is whole-file equality of the returned part. Never throws on a parse failure: it says so.
 */
export function compareWado(sent, returnedBody) {
  const out = { exact: false, equal: false, lines: [], excluded: [], added: [], sentBytes: sent.length };
  const p = firstMultipartPart(returnedBody);
  if (p.error) return { ...out, error: p.error };
  const got = p.part; out.returnedBytes = got.length; out.sentSha = sha256(sent); out.returnedSha = sha256(got);
  if (out.sentSha === out.returnedSha) return { ...out, exact: true, equal: true };
  let a; let b;
  try { a = parsePart10(sent); } catch (e) { return { ...out, error: `the SENT file does not parse (probe defect): ${e.message}` }; }
  try { b = parsePart10(got); } catch (e) { return { ...out, error: `the returned file does not parse: ${e.message}` }; }
  const excl = (e) => WADO_EXCLUDED_GROUPS.includes(e.tag >>> 16);
  const sd = a.els.filter((e) => !excl(e)); const gd = b.els.filter((e) => !excl(e));
  for (const e of a.els.filter(excl)) { const o = b.els.find((x) => x.tag === e.tag); out.excluded.push(diffLine(o && o.val.equals(e.val) ? 'same ' : 'EXCLUDED-DIFF', e.tag, e.vr, e, o)); }
  for (const e of b.els.filter(excl)) if (!a.els.some((x) => x.tag === e.tag)) out.excluded.push(diffLine('EXCLUDED-ADDED', e.tag, e.vr, undefined, e));
  if (!sd.some((e) => e.tag === PIXEL_DATA)) return { ...out, error: 'the SENT dataset has no Pixel Data (7FE0,0010): the probe cannot establish pixel integrity (probe defect)' };
  const diffs = [];
  for (const e of sd) {
    const o = gd.find((x) => x.tag === e.tag);
    if (!o) diffs.push(diffLine('MISSING', e.tag, e.vr, e, undefined));
    else if (o.vr !== e.vr || o.len !== e.len || !o.val.equals(e.val)) diffs.push(diffLine('CHANGED', e.tag, e.vr, e, o));
  }
  for (const o of gd) {
    if (sd.some((e) => e.tag === o.tag)) continue;
    const rule = WADO_MAY_ADD.find((w) => w.tag === o.tag && w.vr === o.vr);
    const wrong = rule && trimPad(o.val) !== rule.expected(a.els);
    const kind = !rule ? 'ADDED-UNEXPECTED' : wrong ? 'ADDED-WRONG-VALUE' : 'ADDED-ALLOWED';
    (kind === 'ADDED-ALLOWED' ? out.added : diffs).push(diffLine(kind, o.tag, o.vr, undefined, o));
  }
  const px = gd.find((x) => x.tag === PIXEL_DATA); const sx = sd.find((x) => x.tag === PIXEL_DATA);
  out.pixelEqual = !!(px && sx && px.val.equals(sx.val)); out.pixelBytes = sx.len;
  out.lines = diffs; out.equal = diffs.length === 0 && out.pixelEqual;
  return out;
}

/** The wado_hash verdict when the pod brought the whole response back. */
export function judgeWadoBytes(cmp) {
  if (cmp.error) return { verdict: 'fail', note: `WADO returned 200 but the bytes cannot be compared: ${cmp.error}`, detail: [] };
  if (cmp.exact) return { verdict: 'pass', note: `sha256 ${cmp.sentSha} (the returned file is byte-identical to the sent file)`, detail: [] };
  const sizes = `sent ${cmp.sentBytes} B sha256 ${cmp.sentSha}; returned ${cmp.returnedBytes} B sha256 ${cmp.returnedSha}`;
  const detail = [...cmp.excluded.map((l) => `file meta (excluded, group 0002): ${l}`), ...cmp.added.map((l) => `allowed addition: ${l}`), ...cmp.lines];
  if (!cmp.equal) return { verdict: 'fail', note: `WADO returned different content: ${sizes}; ${cmp.lines.length} dataset difference(s) outside the excluded group 0002${cmp.pixelEqual ? '' : ', Pixel Data (7FE0,0010) NOT identical'}`, detail };
  return { verdict: 'pass', note: `whole-file sha256 DIFFERS (${sizes}) but every sent dataset element is byte-identical outside group 0002 (file meta), Pixel Data (7FE0,0010) identical (${cmp.pixelBytes} B)${cmp.added.length ? `; archive additions, each equal to its pinned expected value: ${cmp.added.map((l) => l.split(' ').slice(1, 2).join('')).join(', ')}` : '; no additions'}; W3-2 whole-file acceptance is NOT met, the dataset-equivalence invariant is (operator decision, #5555)`, detail };
}

export const RECEIPT_STEPS = ['ds_count', 'stow', 'wado_hash', 'blob_layout', 'qido_a', 'x_qido', 'x_study', 'notok', 'tokens'];
const noAnswer = (s) => s === 0 || s === 503;

/**
 * Judge the receipt steps; each verdict names the value that breaks it. `expectedSha` is the sha256 of the bytes the probe STOWed (computed here, not in the pod).
 * A denial (x_qido, x_study) counts only when its positive control passed: a gateway that denies everything proves nothing.
 */
export function judgeReceipt(parsed, { expectedSha, sentDicom }) {
  const s = parsed.steps; const out = {};
  const put = (step, verdict, note, detail) => { out[step] = { step, verdict, note, ...(detail?.length ? { detail } : {}) }; };
  const gone = (step) => (!s[step] ? 'no result line for this step' : s[step].status === 0 ? 'curl got no HTTP answer (no connection to the gateway)' : '');
  // ds_count: the archive answered through the gateway => its datasource authenticated with the workload identity (no password).
  const dl = parsed.dslog ? (parsed.dslog.matched !== undefined ? `archive log lines mentioning the datasource: ${parsed.dslog.matched} (reported, not judged)` : `archive logs unreadable: ${parsed.dslog.unreadable}`) : 'archive logs: no dslog line';
  if (gone('ds_count')) put('ds_count', 'unmeasured', gone('ds_count'));
  else if (s.ds_count.status === 503) put('ds_count', 'unmeasured', `the gateway answered 503 after ${parsed.tries} attempt(s); whether the archive datasource connected is not established. ${dl}`);
  else if (s.ds_count.status !== 200 && s.ds_count.status !== 204) put('ds_count', 'fail', `expected 200 or 204 from QIDO GET /studies?limit=1 through the gateway, got ${s.ds_count.status} after ${parsed.tries} attempt(s). ${dl}`);
  else put('ds_count', 'pass', `QIDO /studies?limit=1 answered ${s.ds_count.status} through the gateway (the archive's PostgreSQL datasource answered). ${dl}`);
  // stow
  if (gone('stow')) put('stow', 'unmeasured', gone('stow'));
  else if (noAnswer(s.stow.status)) put('stow', 'unmeasured', 'the gateway answered 503');
  else if (s.stow.status === 200 || s.stow.status === 202) put('stow', 'pass', '');
  else put('stow', 'fail', `expected 200 or 202, got ${s.stow.status}`);
  // wado_hash
  const w = s.wado;
  if (out.stow.verdict !== 'pass') put('wado_hash', 'unmeasured', 'not evaluated: the STOW did not pass');
  else if (!w || w.status === 0) put('wado_hash', 'unmeasured', 'no WADO answer');
  else if (w.status !== 200) put('wado_hash', 'fail', wadoFailNote(parsed, w.status));
  else if (sentDicom && parsed.wadoDump?.buf && parsed.wadoDump.complete) { const j = judgeWadoBytes(compareWado(sentDicom, parsed.wadoDump.buf)); put('wado_hash', j.verdict, j.note, j.detail); }
  else if (sentDicom && parsed.wadoDump?.buf) put('wado_hash', 'unmeasured', `the WADO response came back truncated through the pod output (${parsed.wadoDump.buf.length} of ${parsed.wadoDump.bytes} bytes); pod hashes: ${w.shas.join(' / ') || 'none'}`);
  else if (w.shas.length === 0) put('wado_hash', 'unmeasured', `the pod could not hash the response (tools: ${Object.entries(parsed.tools).map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`).join(' ') || 'unreported'})`);
  else if (w.shas.includes(expectedSha)) put('wado_hash', 'pass', `sha256 ${expectedSha}`);
  else put('wado_hash', 'fail', `sha256 sent ${expectedSha} but WADO returned ${w.shas.join(' / ')} (${w.bytes ?? '?'} response bytes)`);
  // qido_a: the positive control. Exactly one study row for the study just stored.
  const q = s.qido_a;
  if (gone('qido_a')) put('qido_a', 'unmeasured', gone('qido_a'));
  else if (q.status !== 200) put('qido_a', 'fail', `tenant A's own QIDO expected 200, got ${q.status}`);
  else if (q.rows !== 1) put('qido_a', 'fail', `tenant A's QIDO for its own study expected 1 row, got ${q.rows}`);
  else put('qido_a', 'pass', '');
  const ctrl = out.qido_a.verdict === 'pass';
  const xq = s.x_qido;
  if (gone('x_qido')) put('x_qido', 'unmeasured', gone('x_qido'));
  else if (xq.rows > 0) put('x_qido', 'fail', `CROSS-TENANT LEAK: tenant B's token saw ${xq.rows} study row(s) on tenant A's gateway (status ${xq.status})`);
  else if (xq.status !== 403 && xq.status !== 200 && xq.status !== 204) put('x_qido', 'fail', `expected 403, or 200/204 with 0 rows, got ${xq.status}`);
  else if (!ctrl) put('x_qido', 'unmeasured', 'not evidence while the positive control (qido_a) did not pass');
  else put('x_qido', 'pass', `status ${xq.status}, 0 rows`);
  const xs = s.x_study;
  if (gone('x_study')) put('x_study', 'unmeasured', gone('x_study'));
  else if (xs.status >= 200 && xs.status < 300) put('x_study', 'fail', `CROSS-TENANT LEAK: tenant B's token fetched tenant A's study (${xs.status})`);
  else if (xs.status !== 403) put('x_study', 'fail', `expected 403, got ${xs.status}`);
  else if (out.wado_hash.verdict !== 'pass') put('x_study', 'unmeasured', 'not evidence while the positive control (WADO of the same study by tenant A) did not pass');
  else put('x_study', 'pass', '');
  const nt = s.notok;
  if (gone('notok')) put('notok', 'unmeasured', gone('notok'));
  else if (nt.status === 401 || nt.status === 403) put('notok', 'pass', `status ${nt.status}`);
  else if (nt.status >= 200 && nt.status < 300) put('notok', 'fail', `a request WITHOUT a token was admitted (${nt.status})`);
  else put('notok', 'fail', `expected 401 or 403 without a token, got ${nt.status}`);
  // tokens: no authenticated tenant-A request may be 401/403.
  const authed = ['ds_count', 'stow', 'qido_a'].map((k) => [k, s[k]?.status]).concat([['wado', s.wado?.status]]).filter(([, st]) => st !== undefined && st !== 0);
  const bad = authed.filter(([, st]) => st === 401 || st === 403);
  if (bad.length) put('tokens', 'fail', `token refused: ${bad.map(([k, st]) => `${k}=${st}`).join(' ')}`);
  else if (authed.length === 0) put('tokens', 'unmeasured', 'no authenticated request got an answer');
  else put('tokens', 'pass', `${authed.length} authenticated request(s), none 401/403`);
  return RECEIPT_STEPS.filter((k) => out[k]).map((k) => out[k]);
}

/**
 * A non-200 WADO must carry its own evidence: the exact URL path asked (and where it came from), the archive-direct QIDO for the same SOP, the response
 * headers and the first 1 KB of the body. A bare status is the defect this replaces (#5555: "WADO expected 200, got 404" named nothing).
 * The gateway answers its own unrouted paths with exactly {"error":"not-found"}; anything else on a 404 is the archive's.
 */
export function wadoFailNote(parsed, status) {
  const t = parsed.target; const e = parsed.evid ?? {}; const q = parsed.steps.wado_qido;
  const body = e.wado_body ?? '(no body captured)';
  const layer = /^\{"error":"not-found"\}$/.test(body.replace(/\|/g, '').trim()) ? 'the GATEWAY route grammar (the path did not classify, so it never reached the archive)' : status === 404 ? 'the ARCHIVE (the gateway forwarded it)' : 'undetermined';
  return `WADO expected 200, got ${status}. url=${t ? `${t.path} (from ${t.src}${t.sameAsSent ? '' : ', DIFFERS from the sent UIDs'})` : '(no wado_target line)'}; 404 layer: ${layer}; `
    + `archive QIDO for the same SOP: ${q ? `status ${q.status} rows ${q.rows ?? '?'}` : 'not run'}; headers: ${e.wado_hdr ?? '(none)'}; body[0..1KB]: ${body}; STOW body[0..1KB]: ${e.stow_body ?? '(none)'}`;
}

/** The blob layout (ADR-004): <tenant>/<yyyy>/<study>/<series>/<sop> in container pixel. `names` is the in-VNet listing; `error` means it could not be read. */
export function judgeBlobs({ names, error, tenant, study, series, sop, http, resp }) {
  const ev = `${http ? `last list HTTP ${http}` : 'no list HTTP status reported'}${resp ? `; list response[0..300]: ${resp}` : ''}`;
  if (!error && names.length === 0) return { step: 'blob_layout', verdict: 'fail', note: `0 blobs under ${tenant}/ in container ${PIXEL_CONTAINER}: the listing ran and the container holds nothing for this tenant (${ev})` };
  if (error) return { step: 'blob_layout', verdict: 'unmeasured', note: `the in-VNet listing could not be read: ${error}. The blob layout is NOT established` };
  // Exact segment compare, no pattern built from input: <tenant>/<yyyy>/<study>/<series>/<sop>.
  const matches = (n) => { const p = String(n).split('/'); return p.length === 5 && p[0] === tenant && /^[0-9]{4}$/.test(p[1]) && p[2] === study && p[3] === series && p[4] === sop; };
  const hits = names.filter(matches);
  if (hits.length > 0) return { step: 'blob_layout', verdict: 'pass', note: hits[0] };
  const near = names.filter((n) => n.includes(sop));
  const shown = (near.length ? near : names).slice(0, 5);
  return { step: 'blob_layout', verdict: 'fail', note: `no blob matches ${tenant}/<yyyy>/${study}/${series}/${sop}; ${names.length} blob(s) under ${tenant}/; actual path(s): ${shown.length ? shown.join(', ') : '(none)'} (${ev})` };
}

export function overallCode(list) {
  if (list.some((r) => r.verdict === 'fail')) return 1;
  if (list.some((r) => r.verdict === 'unmeasured') || !list.some((r) => r.verdict === 'pass')) return 2;
  return 0;
}

// ---- kill criterion: the in-cluster STOW load + collectors ---------------------------------------------------------------

const LOAD_JOB = 'dcm-kill-load';
const KILL_SECRET = 'dcm-kill-token';
const KILL_CM = 'dcm-kill-tpl';

/**
 * Fail-fast: a load still at ok=0 after this many attempts ends early. The kill criterion needs 0 failures, so once the first attempt failed the verdict
 * is already FAIL, and a run with zero successes cannot evidence a token-expiry crossing either. 50 attempts (about 4-5 min at one STOW per ~5 s) is
 * past any gateway/archive cold start. The count does not depend on the refresh cadence: with the health AS's 300 s token the runner refreshes every
 * 100 s (killRefreshCadence), so it sees done=1 at the first refresh after the abort, i.e. within ~100 s of it, instead of holding the stamp and a
 * runner for the full 200 minutes (run 47982744625: 2384 attempts, 0 ok). A STOW that failed only on 401 before the first refreshed token reached the
 * pod still counts; 50 attempts span 2-3 refreshes, so a fresh token has had its chance before the abort.
 */
export const LOAD_ABORT_AT = 50;
/** How many 000 attempts print a `KILL noanswer` line with curl's exit code. The causes of the first few are what explains a no-answer run. */
export const LOAD_NOANSWER_SHOWN = 5;
/** curl exit codes (curl(1) EXIT CODES) a 000 commonly carries, in words. Any other code is printed as its number only. */
export const CURL_RC_WORDS = Object.freeze({ 6: 'could not resolve host', 7: 'connection refused', 28: 'timeout', 35: 'TLS handshake failed', 52: 'empty reply', 56: 'receive failure' });

/**
 * The shell the Job pod runs, in the `az aks command invoke` runtime image (kill.sh setup reads it from its own pod and checks curl/date/sleep/cat).
 * The body is sent with `curl --data-binary @file`, which is binary-safe. Kill run 48228606096 (abort at 50, 500=50) used busybox wget --post-file,
 * which reads the file and sends strlen() of it: the body stopped at the first NUL of the 128-byte DICOM preamble, so the gateway only ever got the
 * multipart part header. The token goes to curl as a header FILE (-H @/tok/hdr), never as an argument.
 * The SOP UID last component is '1' + the 19-digit zero-padded `now*100000+n` (the shell twin of sopUid): 20 characters, no leading zero, strictly
 * increasing per attempt. now*100000+n stays at 15 digits until a clock of 1e10 s (year 2286), far inside 19 digits, and 64-bit shell arithmetic only wraps
 * past 9.2e18 (a clock of 9.2e13 s). The pre-#5555 `printf '%020d'` produced a component with five leading zeros, which the gateway UID grammar rejects.
 * The status is curl's %{http_code}; 000 means no HTTP answer (connect/timeout), kept distinct from every HTTP status. 2xx is ok. Failures are counted
 * per status and every status flip is logged, capped at 20 lines.
 * A 000 explains itself (deploy-integrity R7, #5675): curl's exit code is captured, and the first LOAD_NOANSWER_SHOWN 000s each print
 * `KILL noanswer n=<n> rc=<curl exit>`. Only the number is printed; curl's stderr goes to a file under $TMPDIR that is never echoed, and the words for
 * each code are mapped in JS (CURL_RC_WORDS), never in shell.
 */
export function renderLoadScript() {
  return `#!/bin/sh
# Generated by lhds-dicom-probe-run.mjs. STOWs a fresh synthetic instance every few seconds until END; prints KILL lines only.
set -u
END=$(( $(date +%s) + DUR ))
BODY="\${TMPDIR:-/tmp}/lhds-load.$$.body"
CERR="\${TMPDIR:-/tmp}/lhds-load.$$.err"
trap 'rm -f "$BODY" "$CERR"' EXIT
ABORT_AT=${LOAD_ABORT_AT}
NA_SHOWN=${LOAD_NOANSWER_SHOWN}
n=0; ok=0; fail=0; first=0; last=0; lst=none; shown=0; stc=''; prev=''; chg=0; na=0
counts() {
  seen=' '; line=''
  for s in $stc; do
    case "$seen" in *" $s "*) continue ;; esac
    seen="$seen$s "; c=0
    for x in $stc; do [ "$x" = "$s" ] && c=$((c + 1)); done
    line="$line $s=$c"
  done
  [ -z "$line" ] || echo "KILL loadstatus$line"
}
while [ "$(date +%s)" -lt "$END" ]; do
  n=$((n + 1)); now=$(date +%s)
  uid="\${PFX}1$(printf '%019d' $((now * 100000 + n)))"
  { cat /tpl/p0; printf '%s' "$uid"; cat /tpl/p1; printf '%s' "$uid"; cat /tpl/p2; } > "$BODY"
  rc=0
  st=$(curl -sS --max-time 60 -o /dev/null -w '%{http_code}' -X POST -H "@/tok/hdr" -H "Content-Type: $CT" -H 'Accept: application/dicom+json' --data-binary "@$BODY" "$GW/studies" 2> "$CERR") || rc=$?
  case "$st" in [0-9][0-9][0-9]) ;; *) st=000 ;; esac
  if [ "$st" = 000 ] && [ "$na" -lt "$NA_SHOWN" ]; then na=$((na + 1)); echo "KILL noanswer n=$n rc=$rc"; fi
  case "$st" in
  2[0-9][0-9])
    ok=$((ok + 1)); [ "$first" -ne 0 ] || first=$now; last=$now; cur=ok ;;
  *)
    fail=$((fail + 1))
    lst=$st; cur=$st; stc="$stc $st"
    if [ "$shown" -lt 20 ]; then shown=$((shown + 1)); echo "KILL fail n=$n t=$now status=$st"; fi ;;
  esac
  if [ "$cur" != "$prev" ] && [ "$chg" -lt 20 ]; then chg=$((chg + 1)); echo "KILL statuschange n=$n t=$now from=\${prev:-start} to=$cur"; fi
  prev=$cur
  if [ "$ok" -eq 0 ] && [ "$n" -ge "$ABORT_AT" ]; then echo "KILL abort reason=zero_ok attempts=$n"; break; fi
  if [ $((n % 50)) -eq 0 ]; then counts; echo "KILL load attempts=$n ok=$ok fail=$fail first_ok=$first last_ok=$last last_status=$lst done=0"; fi
  sleep 5
done
counts
echo "KILL load attempts=$n ok=$ok fail=$fail first_ok=$first last_ok=$last last_status=$lst done=1"
`;
}

/** kill.sh <setup|refresh|sample|final|cleanup>, run in the aks-command pod through `az aks command invoke`. Prints KILL lines only. */
export function renderKillScript({ tenant, durationS }) {
  if (!SLUG_RE.test(tenant)) throw new Error('renderKillScript: tenant is not a slug');
  if (!Number.isInteger(durationS) || durationS < 60) throw new Error('renderKillScript: durationS must be an integer >= 60');
  return `#!/bin/sh
set -u
PNS='${NAMESPACE}'; NS='${COMMAND_NS}'; JOB='${LOAD_JOB}'; REF='${refresherName(tenant)}'
SEL='${archivePodSelector(tenant)}'
TMP="\${TMPDIR:-/tmp}/lhds-kill.$$"
trap 'rm -f "$TMP".* hdrA 2>/dev/null' EXIT
act=\${1:-}

sample() {
  if kubectl get pods -n "$PNS" -l "$SEL" -o jsonpath='{range .items[*]}{.metadata.uid}{"|"}{.spec.nodeName}{"|"}{range .status.containerStatuses[*]}{.restartCount}{","}{.lastState.terminated.reason}{","}{.lastState.terminated.exitCode}{" "}{end}{"\\n"}{end}' > "$TMP.p" 2> "$TMP.pe"; then
    n=0
    while IFS='|' read -r uid node rest; do
      [ -n "$uid" ] || continue
      s=0; term=''; ex=''
      for r in $rest; do c=\${r%%,*}; t=\${r#*,}; rs=\${t%%,*}; x=\${t#*,}; s=$((s + c)); if [ -n "$rs" ]; then term=$rs; ex=$x; fi; done
      line="KILL pod uid=$uid restarts=$s"
      [ -z "$node" ] || line="$line node=$node"
      [ -z "$term" ] || line="$line term=$term"
      [ -z "$ex" ] || line="$line exit=$ex"
      echo "$line"; n=$((n + 1))
    done < "$TMP.p"
    [ "$n" -gt 0 ] || echo 'KILL pod unreadable=no_pod'
  else echo 'KILL pod unreadable=kubectl_failed'; fi
  if kubectl get events -A --field-selector involvedObject.kind=Node -o jsonpath='{range .items[*]}{.reason}{" "}{.involvedObject.name}{" "}{.lastTimestamp}{"\\n"}{end}' > "$TMP.n" 2> "$TMP.ne"; then
    en=0
    while read -r rs nd lt; do
      case "$rs" in Rebooted|NodeNotReady|Drain|Draining|NodeShutdown|Shutdown|Cordoned) ;; *) continue ;; esac
      [ "$en" -lt 30 ] || break
      en=$((en + 1)); echo "KILL nodeevent node=$nd reason=$rs t=\${lt:-unknown}"
    done < "$TMP.n"
  fi
  lpn=$(kubectl get pods -n "$NS" -l "app=$JOB" -o jsonpath='{.items[0].spec.nodeName}' 2> "$TMP.lpe") || lpn=''
  [ -z "$lpn" ] || echo "KILL loadpod node=$lpn"
  ls=$(kubectl get cronjob "$REF" -n "$PNS" -o jsonpath='{.status.lastSuccessfulTime}' 2> "$TMP.ce") || ls=''
  echo "KILL cron last_success=\${ls:-none}"
  S=0; F=0
  if kubectl get jobs -n "$PNS" -l "app=$REF" -o jsonpath='{range .items[*]}{.status.succeeded}{","}{.status.failed}{"\\n"}{end}' > "$TMP.j" 2> "$TMP.je"; then
    while IFS=, read -r a b; do [ -n "$a$b" ] || continue; S=$((S + \${a:-0})); F=$((F + \${b:-0})); done < "$TMP.j"
    echo "KILL refjobs succeeded=$S failed=$F"
  fi
  for p in $(kubectl get pods -n "$PNS" -l "app=$REF" -o jsonpath='{.items[*].metadata.name}' 2> "$TMP.re"); do
    rv=none
    if kubectl logs -n "$PNS" "$p" --all-containers=true --tail=200 > "$TMP.r" 2> "$TMP.re"; then
      while IFS= read -r line || [ -n "$line" ]; do case "$line" in *LOOM_RELOAD=done*) rv=done ;; esac; done < "$TMP.r"
    else rv=unreadable; fi
    echo "KILL reload pod=$p value=$rv"
  done
  js=$(kubectl get job "$JOB" -n "$NS" -o jsonpath='{.status.succeeded}' 2> "$TMP.je") || js=''
  jf=$(kubectl get job "$JOB" -n "$NS" -o jsonpath='{.status.failed}' 2> "$TMP.je") || jf=''
  echo "KILL job succeeded=\${js:-0} failed=\${jf:-0}"
  if kubectl logs -n "$NS" "job/$JOB" --tail=400 > "$TMP.o" 2> "$TMP.oe"; then
    last=''; shown=0; lsl=''; abl=''; sc=0; nas=0
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        'KILL load '*) last=$line ;;
        'KILL fail '*) if [ "$shown" -lt 20 ]; then shown=$((shown + 1)); echo "$line"; fi ;;
        'KILL loadstatus '*) lsl=$line ;;
        'KILL abort '*) abl=$line ;;
        'KILL statuschange '*) if [ "$sc" -lt 20 ]; then sc=$((sc + 1)); echo "$line"; fi ;;
        'KILL noanswer '*) if [ "$nas" -lt ${LOAD_NOANSWER_SHOWN} ]; then nas=$((nas + 1)); echo "$line"; fi ;;
      esac
    done < "$TMP.o"
    [ -z "$abl" ] || echo "$abl"
    [ -z "$lsl" ] || echo "$lsl"
    [ -z "$last" ] || echo "$last"
  fi
}
apply_token() {
  if kubectl create secret generic '${KILL_SECRET}' -n "$NS" --from-file=hdr=hdrA --dry-run=client -o yaml > "$TMP.s" 2> "$TMP.se" && kubectl apply --server-side --force-conflicts -f "$TMP.s" > /dev/null 2> "$TMP.se"; then return 0; fi
  return 1
}

case "$act" in
  setup)
    if ! kubectl get ns "$NS" -o name > /dev/null 2> "$TMP.ne"; then echo 'KILL setup error=no_namespace'; exit 0; fi
    # The load runs in THIS pod's image (the az aks command invoke runtime): it has curl, which the receipt proves sends a binary body intact. The
    # refresher's busybox image is NOT a fallback: busybox wget --post-file strlen()s the body and cuts it at the DICOM preamble's first NUL (#5555).
    for t in curl date sleep cat; do command -v "$t" > /dev/null 2>&1 || { echo "KILL setup error=no_tool_$t"; exit 0; }; done
    SELF=\${HOSTNAME:-}
    [ -n "$SELF" ] || { [ -r /etc/hostname ] && read -r SELF < /etc/hostname; } || SELF=''
    case "$SELF" in ''|*[!a-z0-9.-]*) echo 'KILL setup error=no_command_image'; exit 0 ;; esac
    IMG=$(kubectl get pod "$SELF" -n "$NS" -o jsonpath='{.spec.containers[0].image}' 2> "$TMP.ie") || IMG=''
    case "$IMG" in ''|*[!A-Za-z0-9./:@_-]*) echo 'KILL setup error=no_command_image'; exit 0 ;; esac
    kubectl delete job "$JOB" -n "$NS" --ignore-not-found > /dev/null 2>&1
    if ! apply_token; then echo 'KILL setup error=apply_failed'; exit 0; fi
    if ! { kubectl create configmap '${KILL_CM}' -n "$NS" --from-file=p0=p0 --from-file=p1=p1 --from-file=p2=p2 --from-file=load.sh=load.sh --dry-run=client -o yaml > "$TMP.c" 2> "$TMP.ce" && kubectl apply --server-side --force-conflicts -f "$TMP.c" > /dev/null 2> "$TMP.ce"; }; then echo 'KILL setup error=apply_failed'; exit 0; fi
    cat > "$TMP.job" <<JOBEOF
apiVersion: batch/v1
kind: Job
metadata: { name: $JOB, namespace: $NS, labels: { app: $JOB } }
spec:
  backoffLimit: 0
  activeDeadlineSeconds: $(( ${durationS} + 900 ))
  ttlSecondsAfterFinished: 7200
  template:
    metadata: { labels: { app: $JOB } }
    spec:
      restartPolicy: Never
      securityContext: { runAsNonRoot: true, runAsUser: 70, seccompProfile: { type: RuntimeDefault } }
      containers:
        - name: load
          image: $IMG
          command: ['sh', '/tpl/load.sh']
          env:
            - { name: GW, value: '${gatewayBase(tenant)}' }
            - { name: DUR, value: '${durationS}' }
            - { name: PFX, value: '${SOP_PREFIX}' }
            - { name: CT, value: '${STOW_CONTENT_TYPE}' }
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } }
          resources: { requests: { cpu: 20m, memory: 32Mi }, limits: { memory: 128Mi } }
          volumeMounts:
            - { name: tpl, mountPath: /tpl }
            - { name: tok, mountPath: /tok }
            - { name: tmp, mountPath: /tmp }
      volumes:
        - { name: tpl, configMap: { name: '${KILL_CM}' } }
        - { name: tok, secret: { secretName: '${KILL_SECRET}' } }
        - { name: tmp, emptyDir: {} }
JOBEOF
    if kubectl apply --server-side --force-conflicts -f "$TMP.job" > /dev/null 2> "$TMP.je"; then echo "KILL setup ok image=$IMG"; else echo 'KILL setup error=apply_failed'; fi
    sample ;;
  refresh)
    if apply_token; then echo 'KILL refresh ok'; else echo 'KILL refresh error=apply_failed'; fi
    sample ;;
  sample) sample ;;
  final)
    if kubectl wait --for=condition=complete "job/$JOB" -n "$NS" --timeout=420s > /dev/null 2> "$TMP.we"; then echo 'KILL final complete=yes'; else echo 'KILL final complete=no'; fi
    sample ;;
  cleanup)
    r=ok
    kubectl delete job "$JOB" -n "$NS" --ignore-not-found > /dev/null 2> "$TMP.de" || r=error
    kubectl delete secret '${KILL_SECRET}' -n "$NS" --ignore-not-found > /dev/null 2> "$TMP.de" || r=error
    kubectl delete configmap '${KILL_CM}' -n "$NS" --ignore-not-found > /dev/null 2> "$TMP.de" || r=error
    echo "KILL cleanup $r" ;;
  *) echo 'KILL error=unknown_action' ;;
esac
exit 0
`;
}

const K = {
  pod: /^KILL pod uid=([0-9a-f-]{36}) restarts=(\d{1,6})(?: node=([a-z0-9.-]{1,80}))?(?: term=([A-Za-z0-9_]{1,40}))?(?: exit=(\d{1,3}))?$/,
  nodeEvent: /^KILL nodeevent node=([a-z0-9.-]{1,80}) reason=(Rebooted|NodeNotReady|Drain|Draining|NodeShutdown|Shutdown|Cordoned) t=([0-9TZ:+-]{1,40}|unknown)$/,
  loadPod: /^KILL loadpod node=([a-z0-9.-]{1,80})$/,
  podBad: /^KILL pod unreadable=(kubectl_failed|no_pod)$/,
  cron: /^KILL cron last_success=([0-9TZ:+-]{1,40}|none)$/,
  refjobs: /^KILL refjobs succeeded=(\d{1,6}) failed=(\d{1,6})$/,
  job: /^KILL job succeeded=(\d{1,6}) failed=(\d{1,6})$/,
  load: /^KILL load attempts=(\d+) ok=(\d+) fail=(\d+) first_ok=(\d+) last_ok=(\d+) last_status=(\d{3}|none) done=([01])$/,
  reload: /^KILL reload pod=([a-z0-9.-]{1,80}) value=(done|none|unreadable)$/,
  fail: /^KILL fail n=(\d+) t=(\d+) status=(\d{3}|none)$/,
  loadStatus: /^KILL loadstatus((?: (?:\d{3}|none)=\d{1,7}){1,20})$/,
  abort: /^KILL abort reason=(zero_ok) attempts=(\d{1,7})$/,
  statusChange: /^KILL statuschange n=(\d{1,7}) t=(\d{1,12}) from=(\d{3}|none|ok|start) to=(\d{3}|none|ok)$/,
  noAnswer: /^KILL noanswer n=(\d{1,7}) rc=(\d{1,3})$/,
  setup: /^KILL setup (?:ok image=([A-Za-z0-9./:@_-]{1,300})|error=(no_namespace|no_image|no_command_image|no_tool_(?:curl|date|sleep|cat)|apply_failed))$/,
  refresh: /^KILL refresh (?:ok|error=(apply_failed))$/,
  final: /^KILL final complete=(yes|no)$/,
  cleanup: /^KILL cleanup (ok|error)$/,
};

/** One kill.sh invocation's log text -> structured evidence. Anything that is not an exact KILL line is ignored and never echoed. */
export function parseKillLogs(text) {
  const r = { pods: [], failLines: [], reloads: [], nodeEvents: [], statusChanges: [], noAnswer: [] };
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    let m;
    if ((m = K.pod.exec(line))) r.pods.push({ uid: m[1], restarts: Number(m[2]), ...(m[3] ? { node: m[3] } : {}), ...(m[4] ? { term: m[4] } : {}), ...(m[5] ? { exit: Number(m[5]) } : {}) });
    else if ((m = K.nodeEvent.exec(line))) r.nodeEvents.push({ node: m[1], reason: m[2], t: m[3] });
    else if ((m = K.loadPod.exec(line))) r.loadNode = m[1];
    else if ((m = K.podBad.exec(line))) r.podUnreadable = m[1];
    else if ((m = K.cron.exec(line))) r.lastSuccess = m[1];
    else if ((m = K.refjobs.exec(line))) r.refjobs = { succeeded: Number(m[1]), failed: Number(m[2]) };
    else if ((m = K.job.exec(line))) r.job = { succeeded: Number(m[1]), failed: Number(m[2]) };
    else if ((m = K.load.exec(line))) r.load = { attempts: Number(m[1]), ok: Number(m[2]), fail: Number(m[3]), firstOk: Number(m[4]), lastOk: Number(m[5]), lastStatus: m[6], done: m[7] === '1' };
    else if ((m = K.reload.exec(line))) r.reloads.push({ pod: m[1], value: m[2] });
    else if ((m = K.fail.exec(line))) r.failLines.push({ n: Number(m[1]), t: Number(m[2]), status: m[3] });
    else if ((m = K.loadStatus.exec(line))) r.loadStatus = m[1].trim().split(' ').map((kv) => { const [s, c] = kv.split('='); return { status: s, count: Number(c) }; });
    else if ((m = K.abort.exec(line))) r.abort = { reason: m[1], attempts: Number(m[2]) };
    else if ((m = K.statusChange.exec(line))) r.statusChanges.push({ n: Number(m[1]), t: Number(m[2]), from: m[3], to: m[4] });
    else if ((m = K.noAnswer.exec(line))) r.noAnswer.push({ n: Number(m[1]), rc: Number(m[2]) });
    else if ((m = K.setup.exec(line))) r.setup = m[1] ? { ok: true, image: m[1] } : { ok: false, error: m[2] };
    else if ((m = K.refresh.exec(line))) r.refresh = m[1] ? { ok: false, error: m[1] } : { ok: true };
    else if ((m = K.final.exec(line))) r.complete = m[1] === 'yes';
    else if ((m = K.cleanup.exec(line))) r.cleanup = m[1];
  }
  return r;
}

/**
 * What the 000s were, from the `KILL noanswer` lines: `000 causes: rc=7 x3 (connection refused), rc=28 x2 (timeout)`, in order of first appearance,
 * plus ` (first N logged of M)` when more 000s were counted than logged. '' when no 000 was counted and none logged; `000 causes: not reported` when
 * 000s were counted but no noanswer line was read (an older load.sh, or the lines fell outside the sampled log tail).
 */
export function noAnswerCauses(fin) {
  const na = fin?.noAnswer ?? [];
  const total = (fin?.loadStatus ?? []).find((x) => x.status === '000')?.count;
  if (!na.length) return total ? '000 causes: not reported' : '';
  const by = new Map();
  for (const x of na) by.set(x.rc, (by.get(x.rc) ?? 0) + 1);
  const list = [...by].map(([rc, k]) => `rc=${rc} x${k}${CURL_RC_WORDS[rc] ? ` (${CURL_RC_WORDS[rc]})` : ''}`).join(', ');
  return `000 causes: ${list}${total && total > na.length ? ` (first ${na.length} logged of ${total})` : ''}`;
}

/**
 * The ADR-002 kill criterion. Inputs: `fin` (the final parsed collector), `before` (first parsed sample: archive pods), `crons` (distinct refresher lastSuccessfulTime
 * values seen across samples = observed credential rewrites). Expiries crossed = floor((last_ok - first_ok) / 89 min), counted from the load pod's own clock; the
 * refresher does not log the token exp, so the 89-minute life is the ADR's figure, not a measured one (disclosed in each note).
 * Every verdict names the value that failed it. PASS needs: failures == 0, restarts == 0, >= 2 expiries crossed, and a rewrite observed per expiry.
 */
export function judgeKill({ fin, before, crons, reloads = [], nodeEvents = [], lastSeen = {}, windowStartMs, loadNode }) {
  const out = [];
  const put = (step, verdict, note) => out.push({ step, verdict, note });
  const l = fin?.load;
  // Node maintenance (drain/reboot/NotReady) seen inside the run window. An event older than the window start is another night's maintenance and explains nothing.
  const inWin = (nodeEvents ?? []).filter((e) => { const ms = Date.parse(e.t); return !Number.isFinite(windowStartMs) || !Number.isFinite(ms) || ms >= windowStartMs; });
  const explain = (node) => (node ? inWin.filter((e) => e.node === node) : inWin);
  const fmtEv = (e) => `${e.node} ${e.reason} ${e.t}`;
  const loadEv = explain(loadNode);
  if (!l && loadEv.length) put('load', 'unmeasured', `no \`KILL load\` summary line was readable and the load pod's node had maintenance in the run window (${fmtEv(loadEv[0])}); the load pod was probably disrupted, so its result is not established`);
  else if (!l) { put('load', 'unmeasured', 'no `KILL load` summary line was readable: the load pod\'s result is not established'); }
  else if (fin.abort && l.ok < 1) put('load', 'fail', `aborted early: 0 of ${fin.abort.attempts} succeeded (the load stops at ${LOAD_ABORT_AT} attempts with zero successes; summary attempts=${l.attempts} done=${l.done ? 1 : 0}): no STOW load was applied`);
  else if (!l.done || fin.complete === false) put('load', 'unmeasured', `the load pod had not finished (done=${l.done ? 1 : 0}, job complete=${fin.complete === undefined ? 'unreported' : fin.complete}); counters are partial`);
  else if (l.attempts < 1 || l.ok < 1) put('load', 'fail', `the load made ${l.attempts} attempt(s) and ${l.ok} succeeded: no STOW load was applied`);
  else put('load', 'pass', `attempts=${l.attempts} ok=${l.ok}`);
  if (!l) put('stow_failures', 'unmeasured', 'no load summary');
  else if (l.fail > 0) {
    // Counts first: the runner prints this note through redact(.., 600), so the most informative evidence leads.
    const byStatus = fin.loadStatus?.length ? fin.loadStatus.map((x) => `${x.status}=${x.count}`).join(' ') : 'not reported';
    const changes = fin.statusChanges?.length ? fin.statusChanges.slice(0, 10).map((x) => `n=${x.n} ${x.from}->${x.to}`).join(', ') : 'not reported';
    const causes = noAnswerCauses(fin);
    put('stow_failures', 'fail', `${l.fail} failed STOW(s) of ${l.attempts} attempts (failures by status: ${byStatus}${causes ? `; ${causes}` : ''}; status changes: ${changes}; last status ${l.lastStatus}; first failures: ${(fin.failLines ?? []).slice(0, 5).map((f) => `n=${f.n} status=${f.status}`).join(', ') || 'none captured'}). Kill criterion needs 0`);
  }
  else put('stow_failures', 'pass', `0 failed of ${l.attempts}`);
  // restarts: same archive pod uid, restartCount unchanged.
  if (!before?.pods?.length || !fin?.pods?.length) put('archive_restarts', 'unmeasured', `archive pod state not readable (before: ${before?.podUnreadable ?? (before?.pods?.length ? 'ok' : 'no pod line')}; after: ${fin?.podUnreadable ?? (fin?.pods?.length ? 'ok' : 'no pod line')})`);
  else {
    const bad = []; const maint = [];
    for (const b of before.pods) {
      const a = fin.pods.find((p) => p.uid === b.uid);
      if (a && a.restarts === b.restarts) continue;
      const seen = lastSeen?.[b.uid] ?? b;
      const term = a?.term ?? seen.term; const ex = a?.exit ?? seen.exit;
      const why = term ? `last-terminated reason ${term}${Number.isFinite(ex) ? ` (exit ${ex})` : ''}` : 'last-terminated reason not readable';
      const what = a ? `pod ${b.uid} restartCount ${b.restarts} -> ${a.restarts}` : `pod ${b.uid} is gone (replaced)`;
      const ev = explain(a?.node ?? seen.node ?? b.node);
      if (term !== 'OOMKilled' && ev.length) maint.push(`${what}; replaced by node maintenance (${fmtEv(ev[0])})`);
      else bad.push(`${what}; no node maintenance event explains it; ${why}`);
    }
    if (bad.length) put('archive_restarts', 'fail', `${bad.join('; ')}. Kill criterion allows no restart (or a bounded reload, which is not a restart)`);
    else if (maint.length) put('archive_restarts', 'unmeasured', `${maint.join('; ')}; the kill criterion is not evidenced either way`);
    else put('archive_restarts', 'pass', `${before.pods.length} archive pod(s) unchanged, restarts=${before.pods.map((p) => p.restarts).join('+')}`);
  }
  const crossed = l && l.firstOk > 0 && l.lastOk >= l.firstOk ? Math.floor((l.lastOk - l.firstOk) / TOKEN_LIFE_S) : undefined;
  if (crossed === undefined) put('expiries_crossed', 'unmeasured', 'no successful STOW time span');
  else if (crossed < REQUIRED_EXPIRIES) put('expiries_crossed', 'fail', `the STOW load spanned ${l.lastOk - l.firstOk} s = ${crossed} expiry(ies) of the ${TOKEN_LIFE_S / 60}-minute storage token (ADR figure); need >= ${REQUIRED_EXPIRIES} (>= ${REQUIRED_EXPIRIES * TOKEN_LIFE_S} s)`);
  else put('expiries_crossed', 'pass', `${crossed} expiries crossed over ${l.lastOk - l.firstOk} s`);
  const rewrites = [...new Set((crons ?? []).filter((x) => x && x !== 'none'))];
  if (crossed === undefined) put('credential_rewrites', 'unmeasured', 'no span to compare against');
  else if ((crons ?? []).every((x) => x === 'none')) put('credential_rewrites', 'unmeasured', 'the refresher CronJob reported no lastSuccessfulTime in any sample, so no credential rewrite was observed');
  else if (rewrites.length < Math.max(crossed, 1)) put('credential_rewrites', 'fail', `observed ${rewrites.length} distinct refresher success time(s) [${rewrites.join(', ')}] but ${crossed} expiry(ies) were crossed`);
  else put('credential_rewrites', 'pass', `${rewrites.length} rewrites observed: ${rewrites.join(', ')}`);
  // #5607 descriptor-sync.sh prints LOOM_RELOAD=done after a refresh. Distinct refresher pods whose log shows it, seen in samples AFTER the load started.
  const done = [...new Set(reloads.filter((x) => x.value === 'done').map((x) => x.pod))];
  if (reloads.length === 0) put('reload_evidence', 'unmeasured', 'no refresher pod was listed in any sample after the load started (pods are kept only briefly by the CronJob history), so no LOOM_RELOAD line was read');
  else if (reloads.every((x) => x.value === 'unreadable')) put('reload_evidence', 'unmeasured', 'every refresher pod log was unreadable');
  else if (done.length < 2) put('reload_evidence', 'fail', `only ${done.length} distinct refresher pod(s) logged LOOM_RELOAD=done inside the load window (${reloads.length} pod observation(s)); need >= 2`);
  else put('reload_evidence', 'pass', `${done.length} refresher pods logged LOOM_RELOAD=done: ${done.join(', ')}`);
  return out;
}

// ---- az aks command invoke ----------------------------------------------------------------------------------------------

/**
 * One `az aks command invoke` with `files` attached by name (cwd = dir). Follows a non-terminal answer with `az aks command result` (az stops
 * waiting at about 300 s). Returns { ok, logs, podExit, note }: never raw az output.
 */
export async function aksRun(c, deps, dir, command, files, secrets) {
  const exec = deps.exec ?? defaultExec;
  const sleep = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));
  const base = ['-g', c.aksRg, '-n', c.aksName, ...(c.aksSub ? ['--subscription', c.aksSub] : [])];
  const args = ['aks', 'command', 'invoke', ...base, '--command', command, ...files.flatMap((f) => ['--file', f]), '-o', 'json'];
  let r = await exec('az', args, { cwd: dir });
  let logs = ''; let podExit; let state = '';
  const read = (out) => { try { const j = JSON.parse(out.stdout); logs = String(j.logs ?? ''); podExit = j.exitCode; state = String(j.provisioningState ?? ''); return j; } catch { logs = ''; podExit = undefined; state = 'unparseable'; return undefined; } };
  const first = read(r);
  const cmdId = String(first?.id ?? '');
  if (r.code === 0 && first && !TERMINAL_RUN_STATES.has(state) && COMMAND_ID_RE.test(cmdId)) {
    for (let i = 1; i <= RESULT_MAX_POLLS && !TERMINAL_RUN_STATES.has(state); i++) {
      await sleep(RESULT_POLL_MS);
      r = await exec('az', ['aks', 'command', 'result', ...base, '--command-id', cmdId, '-o', 'json'], { cwd: dir });
      if (r.code !== 0 || !read(r)) break;
    }
  }
  if (r.code !== 0 || !logs) {
    const what = r.code !== 0 ? `exited ${r.code}` : `returned no pod logs (state=${redact(state || 'unreported', 20)})`;
    return { ok: false, logs: '', podExit, note: `az aks command ${what}: ${redact(scrub(r.stderr || '(no stderr)', secrets), 300)}` };
  }
  return { ok: true, logs: scrub(logs, secrets), podExit, note: '' };
}

// ---- phases -------------------------------------------------------------------------------------------------------------

async function waitJobs(c, deps, say, jobs) {
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const deadline = now() + c.timeoutS * 1000;
  let failures = 0;
  while (jobs.some((j) => !TERMINAL.has(j.state))) {
    if (now() >= deadline) { say(`TIMEOUT after ${c.timeoutS}s: ${jobs.filter((j) => !TERMINAL.has(j.state)).map((j) => `${j.t}/${j.kind}=${j.state}`).join(' ')}. Outcome NOT verified.`); return 1; }
    await sleep(15_000);
    for (const j of jobs.filter((x) => !TERMINAL.has(x.state))) {
      const g = await api(c, deps, 'GET', `/api/health/jobs/${encodeURIComponent(j.id)}`);
      if (g.status !== 200 || !g.json?.data) {
        failures += 1; say(`read of job ${j.id} failed (${failures}/5): ${errText(g)}`);
        if (failures >= 5) { say('COULD NOT READ the job after 5 consecutive failures. Outcome NOT verified.'); return 1; }
        continue;
      }
      failures = 0; j.state = g.json.data.state;
      const rs = Array.isArray(g.json.data.receipts) ? g.json.data.receipts : [];
      for (; j.printed < rs.length; j.printed++) say(`receipt ${j.t}/${j.kind} ${redact(rs[j.printed]?.step, 60)} ${redact(rs[j.printed]?.detail, 300)}`);
      if (j.state === 'failed' || j.state === 'cancelled') say(`${j.kind} for ${j.t} ${j.state}: ${redact(g.json.data.error?.code ?? '-', 60)}: ${redact(g.json.data.error?.message ?? '(none)', 300)}`);
      else if (j.state === 'succeeded') say(`${j.kind} for ${j.t} succeeded`);
    }
  }
  return jobs.every((j) => j.state === 'succeeded') ? 0 : 1;
}

/** The engine job tenant.create CHAINED: the `dicom.chained` receipt `<kind> job=<id> created=<bool>`. Only ensure-engine is acceptable here (ensure-storage alone has no archive). */
async function chainedDicomJob(c, deps, say, tj) {
  const g = await api(c, deps, 'GET', `/api/health/jobs/${encodeURIComponent(tj.id)}`);
  const rs = g.status === 200 && Array.isArray(g.json?.data?.receipts) ? g.json.data.receipts : undefined;
  if (!rs) { say(`COULD NOT READ the tenant.create job ${tj.id} for ${tj.t}: ${errText(g)}`); return undefined; }
  const chained = rs.find((r) => r?.step === 'dicom.chained');
  const m = /^(\S+) job=(job-[0-9a-f]{32})\b/.exec(String(chained?.detail ?? ''));
  if (m && m[1] === ENSURE_ENGINE_KIND) { say(`tenant=${tj.t} chained ${ENSURE_ENGINE_KIND} job=${m[2]}`); return m[2]; }
  if (m) { say(`tenant.create for ${tj.t} chained ${redact(m[1], 60)}, not ${ENSURE_ENGINE_KIND}: this control plane has no DICOM engine host, so there is nothing to probe`); return undefined; }
  const why = rs.find((r) => r?.step === 'dicom.not_chained' || r?.step === 'dicom.chain_failed');
  say(`tenant.create for ${tj.t} did NOT chain a DICOM job: ${why ? `${why.step}: ${redact(why.detail, 300)}` : 'no dicom.chained / dicom.not_chained receipt on the job'}`);
  return undefined;
}

export const BLOB_READER_ROLE = 'Storage Blob Data Reader';
/** mode=measure only: Q4 sets the blob tier of ONE synthetic blob, a data-plane write. Scoped to the synthetic account, deleted with it at tenant.destroy. */
export const BLOB_CONTRIBUTOR_ROLE = 'Storage Blob Data Contributor';

/** `az role assignment create` for the signed-in service principal (app id in `--assignee`; `--assignee-principal-type` is valid ONLY beside `--assignee-object-id`, and pairing it with `--assignee` was the usage error of run 47909696490) on one storage account. Never ok on a failure: { ok:false, note:<az error> }. */
export async function grantBlobReader(c, deps, account, role = BLOB_READER_ROLE) {
  const exec = deps.exec ?? defaultExec;
  const sub = c.aksSub ? ['--subscription', c.aksSub] : [];
  const who = await exec('az', ['account', 'show', '--query', 'user.name', '-o', 'tsv'], {});
  const appId = String(who.stdout ?? '').trim();
  if (who.code !== 0 || !GUID_RE.test(appId)) return { ok: false, note: `could not read the signed-in service principal (az account show exit ${who.code}, user.name ${GUID_RE.test(appId) ? 'ok' : 'is not a GUID'})` };
  const found = await exec('az', ['resource', 'list', ...sub, '--name', account, '--resource-type', 'Microsoft.Storage/storageAccounts', '--query', '[0].id', '-o', 'tsv'], {});
  const scope = String(found.stdout ?? '').trim();
  if (found.code !== 0 || !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Storage\/storageAccounts\/[a-z0-9]{3,24}$/i.test(scope)) {
    return { ok: false, note: `could not resolve the resource id of ${account} (az exit ${found.code}): ${redact(found.stderr || 'no matching account', 300)}` };
  }
  const r = await exec('az', ['role', 'assignment', 'create', '--assignee', appId, '--role', role, '--scope', scope, '-o', 'none'], {});
  if (r.code !== 0) return { ok: false, note: `az role assignment create exited ${r.code}: ${redact(r.stderr || '(no stderr)', 400)}` };
  return { ok: true, note: '' };
}

export async function phaseCreate(c, deps = {}) {
  const say = mkSay(deps);
  try {
    const tenantJobs = [];
    for (const t of [c.a, c.b]) {
      const r = await api(c, deps, 'POST', '/api/health/tenants', { id: t, displayName: `dicom probe ${t}`, stampId: c.stamp, quotas: { maxRequestsPerMinute: 30, maxStorageGiB: 1 } });
      if (r.status === 409) { say(`COLLISION: tenant ${t} already exists (HTTP 409). This run did not create it and will NOT destroy it.`); return 1; }
      if (r.status !== 201) { say(`REFUSED creating tenant ${t}: ${errText(r)}`); return 1; }
      appendFileSync(c.ownedFile, `${t}\n`);
      writeOutputs(c, say, { owned: [...readOwned(c.ownedFile)].join(',') });
      const j = await api(c, deps, 'POST', '/api/health/jobs', { kind: 'tenant.create', subjectType: 'tenant', subjectId: t, idempotencyKey: `dp-create-${t}` });
      if ((j.status !== 202 && j.status !== 200) || !JOB_ID_RE.test(String(j.json?.data?.id ?? ''))) { say(`REFUSED submitting tenant.create for ${t}: ${errText(j)}`); return 1; }
      say(`tenant=${t} kind=tenant.create job=${j.json.data.id} state=${redact(j.json.data.state, 20)}`);
      tenantJobs.push({ t, kind: 'tenant.create', id: j.json.data.id, state: j.json.data.state, printed: 0 });
    }
    if (await waitJobs(c, deps, say, tenantJobs) !== 0) return 1;
    const engines = [];
    for (const tj of tenantJobs) {
      const id = await chainedDicomJob(c, deps, say, tj);
      if (!id) return 1;
      engines.push({ t: tj.t, kind: ENSURE_ENGINE_KIND, id, state: 'queued', printed: 0 });
    }
    writeOutputs(c, say, { engine_job_a: engines[0].id, engine_job_b: engines[1].id });
    if (await waitJobs(c, deps, say, engines) !== 0) return 1;
    say(`both ${ENSURE_ENGINE_KIND} jobs succeeded`);
    // The probe lists tenant A's pixel container as the CI deploy identity. Grant it Storage Blob Data Reader on THAT synthetic account only, now, so the
    // assignment propagates while the PDP publish waits for approval. The assignment is scoped to the account, so it is deleted with the account at tenant.destroy.
    const acct = await pixelAccountFromJob(c, deps, engines[0].id);
    const role = c.mode === 'measure' ? BLOB_CONTRIBUTOR_ROLE : BLOB_READER_ROLE;
    const grant = acct.error ? { ok: false, note: acct.error } : await grantBlobReader(c, deps, acct.account, role);
    say(grant.ok ? `${role} granted to the CI identity on ${acct.account} only` : `BLOB READ GRANT FAILED (the blob layout step will be UNMEASURED): ${redact(grant.note, 400)}`);
    writeOutputs(c, say, grant.ok ? { blob_grant: 'ok' } : { blob_grant: 'failed', blob_grant_note: String(grant.note).replace(/[^A-Za-z0-9:/._,-]/g, '_').slice(0, 200) });
    let disc;
    try { disc = await discoverIssuer({ ...deps, cpUrl: c.cpUrl, issuerPath: c.issuerPath }); } catch (e) {
      say(`COULD NOT DISCOVER the issuer: ${redact(e?.message ?? '', 300)}. The publish step needs it; nothing was published.`);
      return e instanceof MintError ? e.exit : 1;
    }
    writeOutputs(c, say, { issuer_url: disc.issuer });
    say(`issuer discovered: ${redact(disc.issuer, 200)}`);
    return 0;
  } finally {
    writeOutputs(c, say, { owned: [...readOwned(c.ownedFile)].join(',') });
  }
}

/** A fresh control-plane bearer from the az login (the one in env lives about an hour; the kill run lasts hours). No audience = keep the one we have. */
export async function refreshCpToken(c, deps, secrets) {
  if (!c.cpAudience) return true;
  const r = await (deps.exec ?? defaultExec)('az', ['account', 'get-access-token', '--resource', c.cpAudience, '--query', 'accessToken', '-o', 'tsv'], {});
  const tok = String(r.stdout ?? '').replace(/[\r\n]/g, '');
  if (r.code !== 0 || !tok) return false;
  c.cpToken = tok; secrets.push(tok);
  return true;
}

const defaultHex =() => randomBytes(16).toString('hex');
const rndUid = (deps) => `2.25.${BigInt(`0x${(deps.randomHex ?? defaultHex)().slice(0, 30)}`)}`;

/** DICOM is role-only in the PDP: STOW needs `dicom-data-owner`. The client asks for an RFC 8707 resource indicator so the CP mints aud = the DICOM base. */
export const DICOM_ROLE_IDS = Object.freeze(['dicom-data-owner']);
export const dicomResource = (publicBase, tenant) => `${String(publicBase).replace(/\/+$/, '')}/${tenant}/dicomweb`;

/** The stamp public base: --public-base if given, else the aud of a default (FHIR) token for tenant A minus `/<A>/fhir`. */
export async function resolvePublicBase(c, deps, say, minted, secrets) {
  if (c.publicBase) return c.publicBase.replace(/\/+$/, '');
  const m = await (deps.mintToken ?? mintTenantToken)({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken, tenant: c.a, issuerPath: c.issuerPath });
  minted.push(m.clientId); secrets.push(m.accessToken);
  const aud = String(m.claims?.aud ?? '');
  const suffix = `/${c.a}/fhir`;
  if (!aud.endsWith(suffix)) throw new MintError('config', `cannot derive the stamp public base: the FHIR token audience does not end in ${suffix}; pass --public-base`);
  const base = aud.slice(0, -suffix.length);
  say(`stamp public base (from the FHIR token audience): ${redact(base, 200)}`);
  return base;
}

export async function mintBoth(c, deps, say, minted, secrets, grants, publicBase) {
  const tokens = {}; const claims = {}; const ttls = {}; let ok = true;
  for (const [t, label] of grants) {
    const grant = { ...WRITER, roleIds: [...DICOM_ROLE_IDS], resource: dicomResource(publicBase, t) };
    const m = await (deps.mintToken ?? mintTenantToken)({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken, tenant: t, issuerPath: c.issuerPath, ...grant });
    minted.push(m.clientId); secrets.push(m.accessToken); tokens[t] = m.accessToken; claims[t] = m.claims; ttls[t] = m.expiresIn;
    const v = verdictLines(t, m);
    for (const l of v.lines) say(`${label} ${l}`);
    if (!v.ok) ok = false;
  }
  return { tokens, claims, ttls, ok };
}

/** The pixel account the tenant's ensure-engine job read back (`manifest.readback account=<name> container=pixel ...`). */
export async function pixelAccountFromJob(c, deps, jobId) {
  const g = await api(c, deps, 'GET', `/api/health/jobs/${encodeURIComponent(jobId)}`);
  const rs = g.status === 200 && Array.isArray(g.json?.data?.receipts) ? g.json.data.receipts : undefined;
  if (!rs) return { error: `job ${jobId} unreadable: ${errText(g)}` };
  const m = /\baccount=([a-z0-9]{3,24})\b/.exec(String(rs.find((r) => r?.step === 'manifest.readback')?.detail ?? ''));
  return m && ACCOUNT_RE.test(m[1]) ? { account: m[1] } : { error: `job ${jobId} has no manifest.readback receipt naming the pixel account` };
}

export async function phaseReceipt(c, deps = {}) {
  const say = mkSay(deps);
  const minted = []; const secrets = [];
  let code = 0; let dir;
  const wipe = () => { if (dir) { rmSync(dir, { recursive: true, force: true }); dir = undefined; } };
  try {
    const base = await resolvePublicBase(c, deps, say, minted, secrets);
    const t = await mintBoth(c, deps, say, minted, secrets, [[c.a, 'tenant-A'], [c.b, 'tenant-B']], base);
    if (!t.ok) { say('VERDICT FAIL: the minted tokens are not what the probe needs; the gateways were not contacted.'); return 1; }
    const study = rndUid(deps); const series = rndUid(deps);
    const sop = sopUid(Date.now());
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const dcm = buildDicom({ study, series, sop, date });
    const expectedSha = sha256(dcm);
    say(`synthetic instance: ${dcm.length} bytes sha256=${expectedSha} study=${study} series=${series} sop=${sop}`);
    dir = mkdtempSync(join(deps.tmpRoot ?? process.env.RUNNER_TEMP ?? tmpdir(), 'lhds-dcp-'));
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    const put = (name, data) => { writeFileSync(join(dir, name), data, { mode: 0o600 }); };
    put('probe.sh', renderReceiptScript({ tenantA: c.a, instBytes: dcm.length, study, series, sop, retrySeconds: c.retryS }));
    put('hdrA', `Authorization: Bearer ${t.tokens[c.a]}\n`);
    put('hdrB', `Authorization: Bearer ${t.tokens[c.b]}\n`);
    put('stow.bin', stowBody(dcm));
    put('bloblist.sh', renderBlobListScript({ tenantA: c.a, sop }));
    say(`running the receipt in the aks-command pod of ${redact(c.aksName, 60)} (one az aks command invoke; gateway ${gatewayBase(c.a)})`);
    const run = await aksRun(c, deps, dir, 'sh probe.sh', ['probe.sh', 'hdrA', 'hdrB', 'stow.bin', 'bloblist.sh'], secrets);
    wipe();
    if (!run.ok) { say(`UNMEASURED: ${run.note}. Nothing is established about the gateway.`); code = 2; } else {
      const parsed = parseReceiptLogs(run.logs);
      say(`pod exit code ${run.podExit === undefined ? 'unreported' : redact(run.podExit, 10)}; step lines parsed: ${Object.keys(parsed.steps).length}`);
      const list = judgeReceipt(parsed, { expectedSha, sentDicom: dcm });
      if (parsed.wadoDump) say(`wado dump: ${redact(JSON.stringify({ ...parsed.wadoDump, buf: undefined, got: parsed.wadoDump.buf?.length }), 200)}`);
      // The blob listing ran INSIDE the cluster (bloblist.sh, as the tenant's workload identity): the runner cannot resolve the storage privatelink zone.
      const bl = parsed.blob;
      const blob = judgeBlobs(bl.error || (bl.names.length === 0 && bl.listed === undefined)
        ? { error: `in-cluster listing: ${bl.error ?? `no \`PROBE blob\` line in the pod output${bl.unparsed.length ? `; ${bl.unparsed.length} unrecognised blob line(s): ${bl.unparsed.join(' // ')}` : ' (and no unrecognised ones either: the listing never ran)'}`}${bl.note ? ` (${bl.note})` : ''}${bl.http ? ` (last list HTTP ${bl.http})` : ''}${bl.resp ? ` (list response[0..300]: ${bl.resp})` : ''}` }
        : { names: bl.names, tenant: c.a, study, series, sop, http: bl.http, resp: bl.resp });
      const all = [...list.slice(0, 3), blob, ...list.slice(3)];
      for (const x of all) {
        say(`step ${x.step} ${x.verdict.toUpperCase()} ${redact(x.note, 900)}`);
        for (const d of x.detail ?? []) say(`  ${x.step} diff: ${redact(d, 260)}`);
      }
      code = overallCode(all);
    }
  } catch (e) {
    if (e instanceof MintError) { say(`mint failed class=${e.cls}: ${redact(scrub(e.message, secrets), 500)}`); code = e.exit; }
    else { say(`unexpected ${redact(e?.name ?? 'error', 40)}: ${redact(scrub(e?.message ?? '', secrets), 200)}`); code = 1; }
  } finally {
    wipe();
    for (const id of minted) {
      const ok = await disableClient({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken }, id).catch(() => false);
      say(`cleanup client ${id} disabled=${ok}`);
      if (!ok && code === 0) code = 2;
    }
  }
  say(`VERDICT ${code === 0 ? 'PASS' : code === 1 ? 'FAIL' : 'UNMEASURED'}`);
  return code;
}

export const PREFLIGHT_MARGIN_MIN = 45;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MS_DAY = 86400000;
const utcOffsetMs = (o) => { const m = /^([+-])(\d{2}):(\d{2})$/.exec(String(o ?? '+00:00')); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000 : undefined; };

/**
 * Windows of one `az aks maintenanceconfiguration` object that touch [fromMs, toMs]. Weekly, daily and absoluteMonthly schedules are read; intervals greater
 * than 1 are treated as every period (conservative: a false overlap refuses, a missed one lets a drain through). Anything else (relativeMonthly, timeInWeek)
 * comes back as `unsupported`, never as "no overlap".
 */
export function windowsTouching(cfg, fromMs, toMs) {
  const w = cfg?.maintenanceWindow ?? cfg?.properties?.maintenanceWindow;
  const name = String(cfg?.name ?? 'unnamed');
  if (!w) return { name, hits: [], unsupported: `${name}: no maintenanceWindow (timeInWeek/legacy schedule)` };
  const sch = w.schedule ?? {}; const off = utcOffsetMs(w.utcOffset); const tm = /^(\d{1,2}):(\d{2})$/.exec(String(w.startTime ?? ''));
  const dur = Number(w.durationHours);
  if (off === undefined || !tm || !Number.isFinite(dur) || dur <= 0) return { name, hits: [], unsupported: `${name}: unreadable startTime/utcOffset/durationHours` };
  const kind = ['daily', 'weekly', 'absoluteMonthly'].find((k) => sch[k]);
  if (!kind) return { name, hits: [], unsupported: `${name}: schedule ${Object.keys(sch).join(',') || 'none'} is not daily/weekly/absoluteMonthly` };
  const hits = [];
  const day0 = Math.floor(fromMs / MS_DAY) - 2;
  const days = Math.ceil((toMs - fromMs) / MS_DAY) + 5;
  for (let d = day0; d < day0 + days; d++) {
    const dt = new Date(d * MS_DAY);
    const match = kind === 'daily' || (kind === 'weekly' && DAYS[dt.getUTCDay()] === String(sch.weekly.dayOfWeek).toLowerCase()) || (kind === 'absoluteMonthly' && dt.getUTCDate() === Number(sch.absoluteMonthly.dayOfMonth));
    if (!match) continue;
    const start = d * MS_DAY + (Number(tm[1]) * 60 + Number(tm[2])) * 60000 - off;
    const end = start + dur * 3600000;
    if (start < toMs && end > fromMs) hits.push({ startMs: start, endMs: end });
  }
  return { name, hits };
}

/** Kill-criterion preflight. Refuses (ok:false) only when a configured window overlaps the planned run; a cluster with none, or an unreadable list, proceeds with a disclosure. */
export async function preflightMaintenance(c, deps, nowMs) {
  const exec = deps.exec ?? defaultExec;
  const sub = c.aksSub ? ['--subscription', c.aksSub] : [];
  const r = await exec('az', ['aks', 'maintenanceconfiguration', 'list', '-g', c.aksRg, '--cluster-name', c.aksName, ...sub, '-o', 'json'], {});
  if (r.code !== 0) return { ok: true, note: `could not read the maintenance configurations (az exit ${r.code}: ${redact(r.stderr || '(no stderr)', 200)}); a node-maintenance overlap is NOT ruled out` };
  let list; try { list = JSON.parse(r.stdout); } catch { list = undefined; }
  if (!Array.isArray(list)) return { ok: true, note: 'the maintenance configuration list was not JSON; a node-maintenance overlap is NOT ruled out' };
  if (list.length === 0) return { ok: true, note: 'the cluster has no maintenance configuration, so node image / auto upgrades are not window-limited; a node-maintenance overlap is NOT ruled out' };
  const toMs = nowMs + (c.durationMin + PREFLIGHT_MARGIN_MIN) * 60000;
  const unsupported = []; const clash = [];
  for (const cfg of list) {
    const x = windowsTouching(cfg, nowMs, toMs);
    if (x.unsupported) unsupported.push(x.unsupported);
    for (const h of x.hits) clash.push(`${x.name} ${new Date(h.startMs).toISOString()} .. ${new Date(h.endMs).toISOString()}`);
  }
  if (clash.length) return { ok: false, note: `the planned run (${c.durationMin} min load + ${PREFLIGHT_MARGIN_MIN} min setup/teardown, from ${new Date(nowMs).toISOString()}) overlaps the AKS maintenance window ${clash[0]}; node maintenance would replace the archive pod and the run could not evidence the kill criterion. Re-dispatch outside the window` };
  if (unsupported.length) return { ok: false, note: `cannot establish that the planned run avoids node maintenance: ${unsupported.join('; ')}` };
  return { ok: true, note: `${list.length} maintenance configuration(s); none overlaps the next ${c.durationMin + PREFLIGHT_MARGIN_MIN} min` };
}

/**
 * The load token's lifetime in seconds: the SHORTER of the `exp`-derived life and the token endpoint's `expires_in` when both are reported (absorbs
 * issuer/runner clock skew: a runner clock behind the issuer makes exp - now look longer than the token really lives), else whichever one is reported,
 * else undefined. There is NO default: run 47982744625 assumed 1200 s while the health AS mints 300 s tokens
 * (apps/loom-health-cp/src/auth/tokens.ts ACCESS_TOKEN_TTL_S), refreshed every 600 s, and the load ended on 401s.
 */
export function killTokenTtl({ claims, expiresIn, nowS }) {
  const fromExp = Number.isFinite(claims?.exp) ? claims.exp - nowS : undefined;
  const e = Number(expiresIn);
  const fromIn = expiresIn !== undefined && expiresIn !== null && expiresIn !== '' && Number.isFinite(e) && e > 0 ? e : undefined;
  if (fromExp !== undefined && fromIn !== undefined) return Math.min(fromExp, fromIn);
  return fromExp ?? fromIn;
}

/** Kubelet Secret-volume propagation: the sync period (default 60 s) plus the Secret cache TTL; a rewritten Secret can reach the pod this late. */
export const SECRET_PROPAGATION_S = 120;
/** Below this TTL no cadence keeps the pod's token valid across SECRET_PROPAGATION_S plus a refresh interval, so the run is refused, not attempted. */
export const MIN_KILL_TTL_S = 200;
/**
 * Refresh cadence for the load Job's token. The pod reads a token minted up to (refreshS + mint/invoke time) ago and delivered up to
 * SECRET_PROPAGATION_S late, so the bound that matters is refreshS + SECRET_PROPAGATION_S < ttl, not refreshS < ttl. refreshS = min(900, ttl - 150,
 * ttl/3), floored at 30: ttl - 150 leaves the 120 s propagation lag plus ~30 s for the mint + `az aks command invoke` (measured ~13 s per refresh in
 * run 47982744625); ttl/3 is the tighter bound for short tokens so a single slow refresh does not expire the pod's copy. At ttl 300: min(900, 150, 100)
 * = 100 s, so the worst token age at use is ~100 + 13 + 120 = 233 s < 300. The old ttl/2 off a 1200 s default gave 600 s, older than the token itself.
 */
export function killRefreshCadence(ttl) {
  if (!Number.isFinite(ttl)) return { ok: false, note: 'token lifetime unknown: neither an exp claim nor expires_in was reported, so no refresh cadence can be shown to keep the load token valid' };
  if (ttl < MIN_KILL_TTL_S) return { ok: false, note: `token lifetime ${ttl} s is below ${MIN_KILL_TTL_S} s: no refresh cadence keeps the pod's token valid across the ${SECRET_PROPAGATION_S} s Secret propagation lag` };
  return { ok: true, refreshS: Math.max(30, Math.min(900, ttl - 150, Math.floor(ttl / 3))) };
}

class KillRefused extends Error {}

export async function phaseKill(c, deps = {}) {
  const say = mkSay(deps);
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const minted = []; const secrets = [];
  let code = 0; let dir; let started = false; let publicBase;
  const wipe = () => { if (dir) { rmSync(dir, { recursive: true, force: true }); dir = undefined; } };
  const durationS = c.durationMin * 60;
  const pf = await preflightMaintenance(c, deps, now());
  say(`preflight maintenance window: ${pf.ok ? 'OK' : 'REFUSED'}: ${pf.note}`);
  if (!pf.ok) { say('VERDICT UNMEASURED'); return 2; }
  try {
    dir = mkdtempSync(join(deps.tmpRoot ?? process.env.RUNNER_TEMP ?? tmpdir(), 'lhds-dck-'));
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    const put = (name, data) => { writeFileSync(join(dir, name), data, { mode: 0o600 }); };
    const tpl = stowTemplate({ study: rndUid(deps), series: rndUid(deps), date: new Date().toISOString().slice(0, 10).replace(/-/g, '') });
    put('kill.sh', renderKillScript({ tenant: c.a, durationS })); put('load.sh', renderLoadScript());
    put('p0', tpl.p0); put('p1', tpl.p1); put('p2', tpl.p2);
    const mint = async () => {
      if (!await refreshCpToken(c, deps, secrets)) throw new Error('could not re-acquire a control-plane token from the az login');
      publicBase ??= await resolvePublicBase(c, deps, say, minted, secrets);
      const t = await mintBoth(c, deps, say, minted, secrets, [[c.a, 'load']], publicBase);
      if (!t.ok) throw new Error('the minted token is not what the load needs');
      put('hdrA', `Authorization: Bearer ${t.tokens[c.a]}\n`);
      return { ...t.claims[c.a], expiresIn: t.ttls?.[c.a] };
    };
    let claims = await mint();
    const ttl = killTokenTtl({ claims, expiresIn: claims.expiresIn, nowS: Math.floor(now() / 1000) });
    const cad = killRefreshCadence(ttl);
    if (!cad.ok) throw new KillRefused(`UNMEASURED: ${cad.note}. The load was NOT started`);
    let refreshS = cad.refreshS;
    const unproven = [];
    say(`token life ${ttl} s (exp ${claims?.exp ?? 'unreported'}, expires_in ${claims?.expiresIn ?? 'unreported'}); the Job's token is refreshed every ${refreshS} s through a Kubernetes Secret (worst age at use ~${refreshS + SECRET_PROPAGATION_S} s + mint time); load duration ${c.durationMin} min`);
    const samples = [];
    const rec = (parsed) => { samples.push(parsed); };
    const invoke = async (action, files) => {
      const r = await aksRun(c, deps, dir, `sh kill.sh ${action}`, ['kill.sh', ...files], secrets);
      if (!r.ok) { say(`UNMEASURED: kill.sh ${action}: ${r.note}`); return undefined; }
      return parseKillLogs(r.logs);
    };
    started = true;
    const setup = await invoke('setup', ['kill.sh', 'load.sh', 'p0', 'p1', 'p2', 'hdrA']);
    if (!setup?.setup?.ok) { say(`UNMEASURED: the load Job was not started (${setup ? `setup error=${setup.setup?.error ?? 'no setup line'}` : 'invoke failed'}). Nothing is established.`); code = 2; } else {
      say(`load Job started in namespace ${COMMAND_NS} with image ${redact(setup.setup.image, 200)}`);
      rec(setup);
      const startMs = now();
      const endMs = startMs + durationS * 1000;
      const before = setup;
      let loadEnded = false;
      while (now() + refreshS * 1000 < endMs) {
        await sleep(refreshS * 1000);
        claims = await mint();
        // #5675 note 4: every re-mint re-derives the cadence from ITS lifetime, so a shorter expires_in shortens the next interval.
        const at = Math.round((now() - startMs) / 1000);
        const ttlN = killTokenTtl({ claims, expiresIn: claims.expiresIn, nowS: Math.floor(now() / 1000) });
        const cadN = killRefreshCadence(ttlN);
        if (cadN.ok) {
          if (cadN.refreshS !== refreshS) say(`re-mint at +${at} s: token life ${ttlN} s; refresh cadence ${refreshS} s -> ${cadN.refreshS} s`);
          refreshS = cadN.refreshS;
        } else {
          // An unusable lifetime mid-run. Before any STOW has succeeded, stop exactly as the first mint does (UNMEASURED, cleanup in finally): there is
          // nothing to keep, and a load whose token validity cannot be shown would only produce 401s nobody can attribute. Once STOWs have succeeded,
          // stopping would throw away a run that may still be evidence, and it cannot turn into a false PASS: every STOW authenticates, so a token the
          // cadence failed to keep valid shows up as 401 failures and stow_failures FAILs. So the run continues at the last proven cadence, the new
          // token is still pushed (it is the freshest one), and the gap is disclosed now AND beside the verdict, never silently ignored.
          const okSoFar = [...samples].reverse().find((x) => x.load)?.load?.ok ?? 0;
          if (okSoFar < 1) throw new KillRefused(`UNMEASURED: re-mint at +${at} s: ${cadN.note}. No STOW had succeeded yet, so the load was stopped (same as an unusable first mint); nothing is established`);
          unproven.push(`+${at} s (${ttlN === undefined ? 'lifetime unknown' : `${ttlN} s`})`);
          say(`re-mint at +${at} s: ${cadN.note}. ${okSoFar} STOW(s) had already succeeded, so the load continues at the last proven cadence ${refreshS} s; any token this leaves expired fails STOWs with 401 (stow_failures FAILs), so a PASS stays real`);
        }
        const r = await invoke('refresh', ['kill.sh', 'hdrA']);
        if (r) { rec(r); say(`refresh at +${Math.round((now() - startMs) / 1000)} s: ${r.refresh?.ok ? 'token rewritten' : `FAILED ${r.refresh?.error ?? 'no refresh line'}`}; token exp ${claims?.exp ?? 'unreported'}; load ${r.load ? `attempts=${r.load.attempts} ok=${r.load.ok} fail=${r.load.fail}` : 'no line'}${r.loadStatus?.length ? ` by status ${r.loadStatus.map((x) => `${x.status}=${x.count}`).join(' ')}` : ''}`); }
        // The load script ended itself (fail-fast at zero successes): nothing more can be evidenced, so collect now instead of holding the stamp to endMs.
        if (r?.load?.done) { loadEnded = true; say(`the load Job finished at +${Math.round((now() - startMs) / 1000)} s${r.abort ? ` (aborted: 0 of ${r.abort.attempts} succeeded)` : ''}; collecting the final sample now`); break; }
      }
      const rest = endMs - now();
      if (rest > 0 && !loadEnded) await sleep(rest);
      const fin = await invoke('final', ['kill.sh']);
      if (!fin) { code = 2; } else {
        rec(fin);
        const crons = samples.map((s) => s.lastSuccess).filter(Boolean);
        const reloads = samples.slice(1).flatMap((x) => x.reloads ?? []);
        const lastSeen = {};
        for (const x of samples) for (const p of x.pods ?? []) lastSeen[p.uid] = p;
        const nodeEvents = samples.flatMap((x) => x.nodeEvents ?? []);
        const loadNode = [...samples].reverse().map((x) => x.loadNode).find(Boolean);
        const list = judgeKill({ fin, before, crons, reloads, nodeEvents, lastSeen, windowStartMs: startMs, loadNode });
        for (const x of list) say(`step ${x.step} ${x.verdict.toUpperCase()} ${redact(x.note, 600)}`);
        if (unproven.length) say(`disclosure: ${unproven.length} re-mint(s) had no usable token lifetime (${unproven.join(', ')}); the cadence stayed at ${refreshS} s, unproven for those tokens; a 401 in stow_failures may be the probe's, not the stamp's`);
        if (fin.refjobs) say(`refresher Jobs still on record: succeeded=${fin.refjobs.succeeded} failed=${fin.refjobs.failed} (history is limited by the CronJob, so this is not a full count)`);
        say(`observed credential rewrite times (CronJob lastSuccessfulTime): ${[...new Set(crons.filter((x) => x !== 'none'))].join(', ') || 'none'}`);
        code = overallCode(list);
      }
    }
  } catch (e) {
    if (e instanceof MintError) { say(`mint failed class=${e.cls}: ${redact(scrub(e.message, secrets), 500)}`); code = e.exit; }
    else if (e instanceof KillRefused) { say(e.message); code = 2; }
    else { say(`unexpected ${redact(e?.name ?? 'error', 40)}: ${redact(scrub(e?.message ?? '', secrets), 200)}`); code = code || 1; }
  } finally {
    if (started && dir) {
      try {
        const r = await aksRun(c, deps, dir, 'sh kill.sh cleanup', ['kill.sh'], secrets);
        const p = r.ok ? parseKillLogs(r.logs) : undefined;
        say(`cleanup of the load Job, Secret and ConfigMap: ${p?.cleanup ?? `UNKNOWN (${redact(r.note, 200)}); they may remain in namespace ${COMMAND_NS}`}`);
        if (p?.cleanup !== 'ok' && code === 0) code = 2;
      } catch (e) { say(`cleanup of the load Job threw ${redact(e?.name ?? 'error', 40)}; objects may remain in namespace ${COMMAND_NS}`); if (code === 0) code = 2; }
    }
    wipe();
    if (!await refreshCpToken(c, deps, secrets)) say('COULD NOT re-acquire a control-plane token; disabling the minted clients may fail (the cleanup job also disables fc- clients of owned tenants)');
    for (const id of minted) {
      const ok = await disableClient({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken }, id).catch(() => false);
      say(`cleanup client ${id} disabled=${ok}`);
      if (!ok && code === 0) code = 2;
    }
  }
  say(`VERDICT ${code === 0 ? 'PASS' : code === 1 ? 'FAIL' : 'UNMEASURED'}`);
  return code;
}

export async function main(argv, env, deps = {}) {
  const c = parseArgs(argv, env);
  const bad = validate(c);
  if (bad) { mkSay(deps)(`REFUSED (input): ${redact(bad, 200)}. Nothing was contacted.`); return 2; }
  if (c.phase === 'create') return phaseCreate(c, deps);
  if (c.phase === 'cleanup') return crudCleanup({ ...c, partition: c.partition }, deps);
  if (c.mode === 'measure') return (await import('./lhds-measure-run.mjs')).phaseMeasure(c, deps);
  return c.mode === 'kill_criterion' ? phaseKill(c, deps) : phaseReceipt(c, deps);
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) main(process.argv.slice(2), process.env).then((code) => process.exit(code));
