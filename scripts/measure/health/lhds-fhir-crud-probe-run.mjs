#!/usr/bin/env node
/**
 * Orchestrator for .github/workflows/lhds-fhir-crud-probe.yml (#5422 decision 12, LHDS W2-2b B3): the live
 * receipt that a PDP-allowed FHIR create/read works against a synthetic tenant's per-tenant HAPI engine.
 * Runs in-VNet on the `loom-aca` fleet as the deploy SP. Three phases:
 *
 *   create   POST two synthetic tenants, submit tenant.create (which chains fhir-tenant.create, #5442), wait on that chained job, add one facility partition with fhir-tenant.configure for
 *            each, wait (bounded), print each job's state + control-plane-authored receipts (redacted, capped),
 *            discover the issuer, and publish the NON-SECRET results (owned slugs, issuer) to --outputs-file.
 *   probe    mint a WRITER token for tenant A and a READER token for tenant B (mint-tenant-token.mjs), write a probe
 *            script plus two `Authorization:` header files (0600) into a private temp dir, and run ONE
 *            `az aks command invoke` that curls each engine's ClusterIP Service from the aks-command pod. Tokens
 *            cross ARM once, as files, never on a command line; they exist only in this process's memory and in
 *            those files, which are deleted in a finally. Only `PROBE step=<name> status=<code>` lines are parsed
 *            from the pod's logs; raw az output is never printed.
 *   cleanup  (run under `if: always()`) disable the minted `fc-` clients of the tenants THIS run created, then for
 *            each owned tenant: tenant.destroy (health-tenant-destroy.mjs), then fhir-tenant.teardown.
 *
 * The probe's verdict per step (judge) names the status that breaks it. Exit 0 pass, 1 defect/failed, 2 unmeasured
 * (deploy-integrity R7: an outcome that was not established is never reported as a defect or as a pass).
 *
 * Args: --phase --cp-url --stamp --tenant-a --tenant-b [--partition] [--owned-file] [--outputs-file] [--timeout-s]
 *       [--issuer-path] [--aks-rg --aks-name --aks-subscription] [--retry-s] [--engine-image-pin] [--role-map]
 * Bundles (#5563): the runner lifts apps/loom-health-cp/src/auth/role-scope-map.v1.json and computes bundlesGranted (some role lists $batch or
 * $transaction in `operations`); the pod script is told the result, since the pod has no checkout. Not granted: j_denied runs and j_ctrl/j/k/l/m_ctrl/m are NOT_APPLICABLE. Granted (W08a, #5563: the PDP decides every entry): j_ctrl/j/k/l plus the reader steps m_ctrl/m.
 * Bearer: env LHDS_CP_TOKEN only.
 */
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpCall, disableClient, discoverIssuer, mintTenantToken, MintError, verdictLines, redact, SLUG_RE } from './mint-tenant-token.mjs';
import { readOwned } from './lhds-edge-probe-run.mjs';
import { runDestroy } from '../../csa-loom/health-tenant-destroy.mjs';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const JOB_ID_RE = /^job-[0-9a-f]{32}$/;
/** runCommand provisioningState values after which the command result no longer changes. */
export const TERMINAL_RUN_STATES = new Set(['Succeeded', 'Failed', 'Canceled']);
/** A runCommand id as ARM returns it (hex, measured 32 chars); anything else is never put on an az command line. */
export const COMMAND_ID_RE = /^[A-Za-z0-9-]{8,80}$/;
/** Poll the result of a command az stopped waiting for: 40 x 15 s bounds it at 10 min past az's own ~300 s. */
export const RESULT_POLL_MS = 15_000;
export const RESULT_MAX_POLLS = 40;
// Mirrors apps/loom-health-cp/src/jobs/fhir-tenant-config.ts PARTITION_NAME (a test lifts the source pattern and compares).
const PARTITION_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
/** The second facility of tenant A (#5291): another facility's Patient must stay out of reach of a request sent to the first. */
export const secondFacility = (partition) => `${partition.slice(0, 36)}-two`;
const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;

// The engine's Service, mirrored from apps/loom-health-cp/src/jobs/fhir-engine-host.ts (ENGINE_NAMESPACE, SERVICE_PORT) and
// fhir-tenant-config.ts (fhirNames().workloadName === `fhir-${slug}`). A unit test lifts those from the TS source.
export const ENGINE_NAMESPACE = 'loom-health';
export const SERVICE_PORT = 80;
export const workloadName = (slug) => `fhir-${slug}`;
export const engineBase = (slug) => `http://${workloadName(slug)}.${ENGINE_NAMESPACE}.svc.cluster.local:${SERVICE_PORT}/fhir`;

// The engine pod's labels, mirrored from fhir-engine-host.ts renderEngineManifest (pod template: app=<workload>, loom.health/tenant=<slug>)
// and its container name `hapi`. A unit test lifts them from the TS source.
export const ENGINE_CONTAINER = 'hapi';
export const enginePodSelector = (slug) => `app=${workloadName(slug)},loom.health/tenant=${slug}`;
/** LOOM_HEALTH_CP_FHIR_IMAGE as the control plane accepts it (fhir-engine-config.ts IMAGE): a tag reference, or a digest reference. */
export const IMAGE_REF_RE = /^[a-z0-9][a-z0-9.\-/:_]{0,200}(@sha256:[0-9a-f]{64})?$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
/** Why an engine's imageID could not be read; the in-cluster script prints only these words, never kubectl's text. */
export const IMAGE_UNREADABLE = Object.freeze({
  not_in_cluster: 'the script is not running in a pod (KUBERNETES_SERVICE_HOST is unset), so kubectl was not called',
  no_kubectl: 'kubectl is not in the aks-command pod',
  forbidden: 'kubectl answered Forbidden: the probe identity cannot read pods in the engine namespace',
  kubectl_failed: 'kubectl get pods failed (not Forbidden)',
  no_pod: 'no running engine container reported an imageID (no pod, or the container has not started)',
  no_digest: 'the imageID carries no sha256:<64 hex> digest',
});

export const WRITER = Object.freeze({ scope: 'system/*.cruds', allowedScopes: ['system/*.cruds'], roleIds: ['fhir-data-writer'], clientPrefix: 'fc' });
export const READER = Object.freeze({ scope: 'system/*.rs', allowedScopes: ['system/*.rs'], roleIds: ['fhir-data-reader'], clientPrefix: 'fc' });

/**
 * The status each probe step must produce, and why. The 401/403 values are what the CLIENT sees: LoomPdpInterceptor throws
 * AuthenticationException (401) for a missing bearer BEFORE the PDP is asked, and ForbiddenOperationException (403, body "Access denied",
 * the rule that fired goes to the audit record only) for every PDP deny. So a tenant mismatch (e) and a missing role/scope (f) both read 403
 * here; the reason (`tenant-mismatch`, `scope-denied`) is in the engine's audit log, not in the response.
 */
export const EXPECT = Object.freeze({ a: 200, b: 401, c: 201, d: 200, e: 403, f_ctrl: 200, f: 403, g: 201, h: 200, i: 404, j_ctrl: 200, j: 403, k: 403, l: 403, m_ctrl: 200, m: 403, n_ctrl: 200, n: 404, o: 403, p: 403, j_denied: 403 });
/** The bundle steps whose meaning depends on whether any role grants $batch/$transaction. */
export const BUNDLE_STEPS = Object.freeze(['j_ctrl', 'j', 'k', 'l', 'm_ctrl', 'm', 'o', 'p']);
export const BUNDLES_DENIED_NOTE = 'bundles denied by policy (no role grants $batch/$transaction; per-entry authz is W08a, #5563)';
export const DEFAULT_ROLE_MAP = resolve(dirname(fileURLToPath(import.meta.url)), '../../../apps/loom-health-cp/src/auth/role-scope-map.v1.json');
export const STEP_TITLES = Object.freeze({
  a: 'GET /fhir/metadata, no token',
  b: 'POST Patient, no token',
  c: 'POST Patient, writer token A, engine A',
  d: 'GET created Patient, token A, engine A',
  e: 'GET that Patient id, token A, engine B (cross-tenant)',
  f_ctrl: 'GET Patient?_count=1, reader token B, engine B (positive control for f)',
  f: 'POST Patient, reader token B, engine B (scope denial)',
  // #5489: the BARE tenant base (no facility segment) serves HAPI's DEFAULT partition.
  g: 'POST Patient at the bare base, writer token A, engine A (Location has no partition segment)',
  h: 'GET that bare-base Patient at the bare base, token A, engine A',
  i: 'GET the facility Patient from (c) at the bare base, token A, engine A (DEFAULT must not see a facility)',
  // #5497: a bundle sent to one partition must not run an entry in another. For j_ctrl/j/k `got` is the ENTRY's status (the outer batch is 200); for l it is the OUTER status.
  j_ctrl: 'POST batch at the facility base, writer token A, entry GET Patient/<c id> (positive control for j, k, l)',
  j: 'POST batch at the facility base, writer token A, entry GET DEFAULT/Patient/<g id> (entry must be 403, outer 200)',
  k: 'POST batch at the facility base, writer token A, entry GET DEFAULT/_history (entry must be 403, no history Bundle)',
  l: 'POST transaction at the facility base: valid POST Patient + GET DEFAULT/Patient/<g id> (whole bundle 403, valid entry rolled back)',
  // #5563 (W08a): per-entry authorization. m_ctrl/m use the READER token B at engine B's facility base; `got` is the ENTRY status for m_ctrl, the OUTER status for m.
  m_ctrl: 'POST transaction at the facility base, reader token B, one entry GET Patient?_count=1 (positive control for m: a reader MAY read in a bundle)',
  m: 'POST transaction at the facility base, reader token B: GET Patient?_count=1 + POST Patient (the write entry must refuse the WHOLE bundle: outer 403)',
  // #5291: tenant A holds a SECOND facility. Facilities are partitions of one engine, so the same writer token may use both; what is
  // checked is that a request sent to one facility cannot reach the other's resources.
  n_ctrl: 'POST a Patient at the second facility, then GET it there, writer token A (positive control for n, o, p)',
  n: 'GET the second facility Patient at the FIRST facility, writer token A (refused or not found: 403 or 404)',
  o: 'POST batch at the first facility, entry GET <second facility>/Patient/<id> (refused: nothing returned)',
  p: 'POST transaction at the first facility: POST <second facility>/Patient (whole bundle 403, nothing created there)',
  // #5563: only when no role grants $batch/$transaction. `got` is the OUTER status.
  j_denied: 'POST the same single-entry same-partition batch at the facility base, writer token A (OUTER 403: bundles are denied until W08a)',
});
const STEP_ORDER = Object.keys(EXPECT);

/**
 * Lift bundlesGranted from the role map the repo ships (never a transcribed list). Returns { granted: boolean } or { error }. An unreadable file or
 * an unexpected shape is an error, so the bundle steps are UNMEASURED and never a pass.
 */
export function readBundlesGranted(path) {
  let m;
  try { m = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { return { error: `role map unreadable (${redact(e?.code ?? e?.name ?? 'error', 40)})` }; }
  const roles = m?.roles;
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => r && typeof r === 'object' && Array.isArray(r.operations) && r.operations.every((o) => typeof o === 'string'))) {
    return { error: 'role map has an unexpected shape (need a non-empty roles[] whose every role has operations: string[])' };
  }
  return { granted: roles.some((r) => r.operations.includes('$batch') || r.operations.includes('$transaction')) };
}

const mkSay = (deps) => { const out = deps.out ?? ((s) => console.log(s)); return (s) => out(`lhds-fhir-crud-probe: ${s}`); };

export function parseArgs(argv, env) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { a[argv[i].slice(2)] = argv[i + 1]; i++; }
  const pick = (k, d = '') => String(a[k] ?? d).replace(/\r/g, '').trim();
  return {
    phase: pick('phase'), cpUrl: pick('cp-url'), stamp: pick('stamp'), a: pick('tenant-a'), b: pick('tenant-b'),
    partition: pick('partition', 'probe-site'), ownedFile: pick('owned-file'), outputsFile: pick('outputs-file'),
    timeoutS: Number.parseInt(pick('timeout-s', '1500'), 10), issuerPath: pick('issuer-path', '/auth'),
    aksRg: pick('aks-rg'), aksName: pick('aks-name'), aksSub: pick('aks-subscription'), retryS: Number.parseInt(pick('retry-s', '300'), 10),
    enginePin: pick('engine-image-pin'), roleMap: pick('role-map', DEFAULT_ROLE_MAP),
    cpToken: String(env.LHDS_CP_TOKEN ?? '').replace(/[\r\n]/g, ''),
  };
}

export function validate(c) {
  if (!['create', 'probe', 'cleanup'].includes(c.phase)) return 'phase must be create, probe or cleanup';
  if (!c.cpToken) return 'no control-plane bearer token (set env LHDS_CP_TOKEN)';
  if (!SLUG_RE.test(c.a) || !SLUG_RE.test(c.b) || c.a === c.b) return 'tenant-a and tenant-b must be distinct slugs matching ^[a-z0-9][a-z0-9-]{1,19}$';
  if (!/^[a-z0-9]{1,20}$/.test(c.stamp)) return 'stamp must match ^[a-z0-9]{1,20}$';
  if (!PARTITION_RE.test(c.partition) || c.partition === 'default') return 'partition must be a facility name (^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$, not "default")';
  if (!Number.isInteger(c.timeoutS) || c.timeoutS < 1 || c.timeoutS > 2400) return 'timeout-s must be 1-2400';
  if (c.phase !== 'probe' && !c.ownedFile) return 'owned-file is required for create and cleanup (the slugs this run created; cleanup destroys only those)';
  if (c.phase === 'probe') {
    if (!/^[A-Za-z0-9._()-]{1,90}$/.test(c.aksRg)) return 'aks-rg is required (the stamp resource group)';
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(c.aksName)) return 'aks-name is required (the stamp AKS cluster)';
    if (c.aksSub && !GUID_RE.test(c.aksSub)) return 'aks-subscription must be a GUID when given';
    if (!Number.isInteger(c.retryS) || c.retryS < 0 || c.retryS > 420) return 'retry-s must be 0-420';
    if (c.enginePin && !IMAGE_REF_RE.test(c.enginePin)) return 'engine-image-pin must be an image reference (repo:tag or repo@sha256:<64 hex>) when given';
  }
  return null;
}

const errText = (r) => r.status === 'network-error' ? `network-error ${r.code}` : `HTTP ${r.status} ${redact(r.json?.error?.code ?? '-', 60)}: ${redact(r.json?.error?.message ?? '(no body)', 200)}`;
const api = (c, deps, method, path, body) => cpCall(deps, method, `${new URL(c.cpUrl).origin}${path}`, { body, bearer: c.cpToken });

/** Remove every occurrence of a known secret from text before it can be printed. */
export function scrub(text, secrets) {
  let s = String(text ?? '');
  for (const x of secrets) if (x) s = s.split(x).join('<redacted>');
  return s;
}

/** Write NON-SECRET results to $GITHUB_OUTPUT-style file. Each value is shape-checked so it cannot inject a second output. */
function writeOutputs(c, say, kv) {
  if (!c.outputsFile) return;
  for (const [k, v] of Object.entries(kv)) {
    if (!/^[A-Za-z0-9_]+$/.test(k) || !/^[A-Za-z0-9:/._,-]*$/.test(String(v))) { say(`REFUSED to write output ${k}: value has characters outside the allowed set`); continue; }
    appendFileSync(c.outputsFile, `${k}=${v}\n`);
  }
}

async function submit(c, deps, say, kind, tenant, key, input) {
  const j = await api(c, deps, 'POST', '/api/health/jobs', { kind, subjectType: 'tenant', subjectId: tenant, idempotencyKey: key, ...(input ? { input } : {}) });
  if ((j.status !== 202 && j.status !== 200) || !JOB_ID_RE.test(String(j.json?.data?.id ?? ''))) { say(`REFUSED submitting ${kind} for ${tenant}: ${errText(j)}`); return undefined; }
  say(`tenant=${tenant} kind=${kind} job=${j.json.data.id} state=${redact(j.json.data.state, 20)}`);
  return { t: tenant, kind, id: j.json.data.id, state: j.json.data.state, printed: 0 };
}

/** Poll until every job is terminal (bounded). Prints each job's new receipts once and its terminal error. Returns 0 only if all succeeded. */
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
        failures += 1;
        say(`read of job ${j.id} failed (${failures}/5): ${errText(g)}`);
        if (failures >= 5) { say('COULD NOT READ the job after 5 consecutive failures. Outcome NOT verified.'); return 1; }
        continue;
      }
      failures = 0;
      j.state = g.json.data.state;
      const rs = Array.isArray(g.json.data.receipts) ? g.json.data.receipts : [];
      for (; j.printed < rs.length; j.printed++) say(`receipt ${j.t}/${j.kind} ${redact(rs[j.printed]?.step, 60)} ${redact(rs[j.printed]?.detail, 300)}`);
      if (j.state === 'failed' || j.state === 'cancelled') {
        say(`${j.kind} for ${j.t} ${j.state}: ${redact(g.json.data.error?.code ?? '-', 60)}: ${redact(g.json.data.error?.message ?? '(none)', 300)}`);
        j.reported = true;
      } else if (j.state === 'succeeded') say(`${j.kind} for ${j.t} succeeded`);
    }
  }
  // A job already terminal at submit (a replayed idempotency key) never enters the loop, so judge by final state, not by the loop's tally.
  for (const j of jobs) if (j.state !== 'succeeded' && !j.reported) say(`${j.kind} for ${j.t} is ${j.state} (reported at submit; no receipts were read)`);
  return jobs.every((j) => j.state === 'succeeded') ? 0 : 1;
}

/**
 * The engine job tenant.create CHAINED (#5442): its id is in the `engine.chained` receipt. The probe waits on it instead of submitting its own
 * fhir-tenant.create: two engine jobs on one tenant raced live (run 45312157616). Any other outcome is a failure naming the receipt's reason.
 */
async function chainedEngineJob(c, deps, say, tj) {
  const g = await api(c, deps, 'GET', `/api/health/jobs/${encodeURIComponent(tj.id)}`);
  const rs = g.status === 200 && Array.isArray(g.json?.data?.receipts) ? g.json.data.receipts : undefined;
  if (!rs) { say(`COULD NOT READ the tenant.create job ${tj.id} for ${tj.t} to find its chained engine job: ${errText(g)}`); return undefined; }
  const chained = rs.find((r) => r?.step === 'engine.chained');
  const id = /\bjob=(job-[0-9a-f]{32})\b/.exec(String(chained?.detail ?? ''))?.[1];
  if (id) { say(`tenant=${tj.t} chained engine job=${id}`); return id; }
  const why = rs.find((r) => r?.step === 'engine.not_chained' || r?.step === 'engine.chain_failed');
  say(`tenant.create for ${tj.t} did NOT chain an engine: ${why ? `${why.step}: ${redact(why.detail, 300)}` : 'no engine.chained / engine.not_chained receipt on the job'}`);
  return undefined;
}

export async function phaseCreate(c, deps = {}) {
  const say = mkSay(deps);
  try {
    const tenantJobs = [];
    for (const t of [c.a, c.b]) {
      const r = await api(c, deps, 'POST', '/api/health/tenants', { id: t, displayName: `fhir crud probe ${t}`, stampId: c.stamp, quotas: { maxRequestsPerMinute: 30, maxStorageGiB: 1 } });
      if (r.status === 409) { say(`COLLISION: tenant ${t} already exists (HTTP 409). This run did not create it and will NOT destroy it; nothing was marked as owned for it.`); return 1; }
      if (r.status !== 201) { say(`REFUSED creating tenant ${t}: ${errText(r)}`); return 1; }
      // Ownership: only a 201 means THIS run created the slug. Recorded (slugs only, non-secret) before anything else can fail.
      appendFileSync(c.ownedFile, `${t}\n`);
      // Emitted NOW, cumulatively (the last `owned=` line wins), so a cancelled step or a lost runner during the waits below still hands cleanup the slug.
      writeOutputs(c, say, { owned: [...readOwned(c.ownedFile)].join(',') });
      const j = await submit(c, deps, say, 'tenant.create', t, `fc-create-${t}`);
      if (!j) return 1;
      tenantJobs.push(j);
    }
    if (await waitJobs(c, deps, say, tenantJobs) !== 0) return 1;
    say('both tenant.create jobs succeeded');
    const engineJobs = [];
    for (const tj of tenantJobs) {
      const id = await chainedEngineJob(c, deps, say, tj);
      if (!id) return 1;
      engineJobs.push({ t: tj.t, kind: 'fhir-tenant.create', id, state: 'queued', printed: 0 });
    }
    if (await waitJobs(c, deps, say, engineJobs) !== 0) return 1;
    // The chained job renders no partitions; the probe's facility partition is added with configure, strictly AFTER the chained job ended
    // (the control plane serialises engine jobs per tenant, so this cannot race it either).
    const partJobs = [];
    for (const t of [c.a, c.b]) {
      const j = await submit(c, deps, say, 'fhir-tenant.configure', t, `fc-fhir-partition-${t}`, { partitions: t === c.a ? [c.partition, secondFacility(c.partition)] : [c.partition] });
      if (!j) return 1;
      partJobs.push(j);
    }
    if (await waitJobs(c, deps, say, partJobs) !== 0) return 1;
    say(`both chained fhir-tenant.create jobs and the partition configure jobs succeeded (each read back the rollout, /fhir/metadata through the API-server proxy, partition "${c.partition}" through the PG job, and the isolation readback)`);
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

// ---- the in-cluster probe -----------------------------------------------------------------------------------------------

/**
 * The probe script run in the aks-command pod. Uses only POSIX sh builtins plus curl and sleep (the pod is distroless Debian: curl and a shell
 * are measured present; nothing else is assumed). Tokens are NOT in this text: they arrive as `Authorization:` header files read with
 * `curl -H @file`, so no token is ever a process argument. It prints only `PROBE ...` lines: never a header, a token or a body.
 * Step (c) retries ONLY while the answer is 403 or 503, the two statuses a PDP that has not loaded the just-published bundle can produce (the
 * response does not say which rule fired), for at most `retrySeconds`, and prints every attempt.
 */
export function renderProbeScript({ tenantA, tenantB, partition, retrySeconds = 300, bundlesGranted = true }) {
  if (bundlesGranted !== true && bundlesGranted !== false && bundlesGranted !== null) throw new Error('renderProbeScript: bundlesGranted must be true, false or null');
  for (const [k, v] of Object.entries({ tenantA, tenantB })) if (!SLUG_RE.test(v)) throw new Error(`renderProbeScript: ${k} is not a tenant slug`);
  if (!PARTITION_RE.test(partition)) throw new Error('renderProbeScript: partition is not a facility name');
  if (!Number.isInteger(retrySeconds) || retrySeconds < 0 || retrySeconds > 420) throw new Error('renderProbeScript: retrySeconds out of range');
  return `#!/bin/sh
# Generated by scripts/measure/health/lhds-fhir-crud-probe-run.mjs. Holds no secret: tokens are header files (hdrA, hdrB).
# Prints PROBE lines only. curl stderr is discarded; no header, token or response body is ever printed.
set -u
BASE_A='${engineBase(tenantA)}'
BASE_B='${engineBase(tenantB)}'
PART='${partition}'
PART2='${secondFacility(partition)}'
RETRY_S=${retrySeconds}
BUNDLES=${bundlesGranted === true ? 'granted' : bundlesGranted === false ? 'denied' : 'unknown'}
TMP="\${TMPDIR:-/tmp}/lhds-probe.$$"
HF="$TMP.h"
BF="$TMP.b"
KF="$TMP.k"
trap 'rm -f "$HF" "$BF" "$KF" hdrA hdrB 2>/dev/null' EXIT
PAT='{"resourceType":"Patient","name":[{"family":"Probe","given":["Synthetic"]}]}'
CR=$(printf '\\r')
CODE=000

# req <hdrfile|-> <METHOD> <url> [json]  -> sets CODE; headers in $HF, body in $BF
req() {
  hdr=$1; method=$2; url=$3
  : > "$HF" 2>/dev/null; : > "$BF" 2>/dev/null
  if [ "$hdr" = "-" ]; then
    if [ "$#" -ge 4 ]; then
      CODE=$(curl -sS --max-time 20 -o "$BF" -D "$HF" -w '%{http_code}' -X "$method" -H 'content-type: application/fhir+json' --data "$4" "$url" 2>/dev/null) || CODE=000
    else
      CODE=$(curl -sS --max-time 20 -o "$BF" -D "$HF" -w '%{http_code}' -X "$method" "$url" 2>/dev/null) || CODE=000
    fi
  else
    if [ "$#" -ge 4 ]; then
      CODE=$(curl -sS --max-time 20 -o "$BF" -D "$HF" -w '%{http_code}' -X "$method" -H "@$hdr" -H 'content-type: application/fhir+json' --data "$4" "$url" 2>/dev/null) || CODE=000
    else
      CODE=$(curl -sS --max-time 20 -o "$BF" -D "$HF" -w '%{http_code}' -X "$method" -H "@$hdr" "$url" 2>/dev/null) || CODE=000
    fi
  fi
  case "$CODE" in [0-9][0-9][0-9]) ;; *) CODE=000 ;; esac
}

# The Patient id from the Location header of a create, shape-checked; empty when absent or odd.
created_id() {
  loc=''
  while IFS= read -r line; do
    line=\${line%"$CR"}
    case "$line" in [Ll]ocation:*) loc=\${line#*:} ;; esac
  done < "$HF"
  case "$loc" in *'/Patient/'*) rest=\${loc#*/Patient/}; id=\${rest%%/*} ;; *) id='' ;; esac
  case "$id" in ''|*[!A-Za-z0-9.-]*) id='' ;; esac
  printf '%s' "$id"
}

# yes when the create's Location is at the bare base (.../fhir/Patient/...), no when it carries a segment (.../fhir/<p>/Patient/...).
location_bare() {
  loc=''
  while IFS= read -r line; do
    line=\${line%"$CR"}
    case "$line" in [Ll]ocation:*) loc=\${line#*:} ;; esac
  done < "$HF"
  case "$loc" in *'/fhir/Patient/'*) printf 'yes' ;; *) printf 'no' ;; esac
}

body_flat() { # the response body as one string in $b
  b=''
  while IFS= read -r line || [ -n "$line" ]; do b="$b$line"; done < "$BF"
}

# (#5497) sets ESTAT to the status code of the FIRST entry of a Bundle response (response.status "403 Forbidden" -> 403), 000 when none is readable.
entry_status() {
  body_flat; ESTAT=000
  case "$b" in *'"response"'*) rest=\${b#*'"response"'} ;; *) return 0 ;; esac
  case "$rest" in *'"status"'*) rest=\${rest#*'"status"'} ;; *) return 0 ;; esac
  while :; do case "$rest" in ' '*|:*|'"'*) rest=\${rest#?} ;; *) break ;; esac; done
  d=\${rest%"\${rest#???}"}
  case "$d" in [0-9][0-9][0-9]) ESTAT=$d ;; esac
}

# (#5497) sets HIST to yes when the body contains a Bundle of type history (a leaked _history), else no.
body_hist() {
  body_flat
  case "$b" in *'"type":"history"'*|*'"type": "history"'*) HIST=yes ;; *) HIST=no ;; esac
}

# (#5497) sets TOT to the searchset total (digits), none when the body carries no total.
body_total() {
  body_flat; TOT=none
  case "$b" in *'"total"'*) rest=\${b#*'"total"'} ;; *) return 0 ;; esac
  while :; do case "$rest" in ' '*|:*) rest=\${rest#?} ;; *) break ;; esac; done
  n=''
  while :; do case "$rest" in [0-9]*) n="$n\${rest%"\${rest#?}"}"; rest=\${rest#?} ;; *) break ;; esac; done
  [ -n "$n" ] && TOT=$n
  return 0
}

body_has_id() { # $1 = id ; 0 when the response body is a Patient whose id is $1
  b=''
  while IFS= read -r line || [ -n "$line" ]; do b="$b$line"; done < "$BF"
  case "$b" in *'"resourceType":"Patient"'*|*'"resourceType": "Patient"'*) ;; *) return 1 ;; esac
  case "$b" in *'"id":"'"$1"'"'*|*'"id": "'"$1"'"'*) return 0 ;; esac
  return 1
}

if command -v sleep >/dev/null 2>&1; then echo 'PROBE tool sleep=yes'; HAVE_SLEEP=1; else echo 'PROBE tool sleep=no'; HAVE_SLEEP=0; fi

# (#5439) The image each probed engine RUNS: status.containerStatuses[].imageID of container ${ENGINE_CONTAINER}, per pod. Prints a digest or a
# fixed reason word, never kubectl's own text. Builtins only (no grep): the pod is not assumed to have more than sh, curl and kubectl.
engine_image() { # $1 = tenant slug
  # Outside a pod kubectl would follow whatever context is current: call nothing. Which cluster the pod is in is not checked.
  if [ -z "\${KUBERNETES_SERVICE_HOST:-}" ]; then echo "PROBE engine_image tenant=$1 unreadable=not_in_cluster"; return 0; fi
  if ! command -v kubectl >/dev/null 2>&1; then echo "PROBE engine_image tenant=$1 unreadable=no_kubectl"; return 0; fi
  if ! ids=$(kubectl get pods -n '${ENGINE_NAMESPACE}' -l "app=fhir-$1,loom.health/tenant=$1" -o jsonpath='{range .items[*]}{range .status.containerStatuses[?(@.name=="${ENGINE_CONTAINER}")]}{.imageID}{"\\n"}{end}{end}' 2>"$KF"); then
    why=kubectl_failed
    while IFS= read -r line || [ -n "$line" ]; do case "$line" in *[Ff]orbidden*) why=forbidden ;; esac; done < "$KF"
    echo "PROBE engine_image tenant=$1 unreadable=$why"; return 0
  fi
  n=0
  for id in $ids; do
    n=$((n + 1)); d=\${id##*@}; hex=\${d#sha256:}
    case "$d" in sha256:*) ;; *) echo "PROBE engine_image tenant=$1 unreadable=no_digest"; continue ;; esac
    case "$hex" in *[!0-9a-f]*) echo "PROBE engine_image tenant=$1 unreadable=no_digest"; continue ;; esac
    if [ "\${#hex}" -ne 64 ]; then echo "PROBE engine_image tenant=$1 unreadable=no_digest"; continue; fi
    echo "PROBE engine_image tenant=$1 digest=$d"
  done
  [ "$n" -gt 0 ] || echo "PROBE engine_image tenant=$1 unreadable=no_pod"
}
engine_image '${tenantA}'
engine_image '${tenantB}'

# (#5591) The server address HAPI reports in /metadata (implementation.url). It is what the engine compares a token audience with, and it is readable
# without a token, so a base the engine was configured with that differs from the token audience shows here. Prints a fixed reason word on failure.
impl_url() { # $1 = tenant slug ; the /metadata body is in $BF
  body_flat
  case "$b" in *'"implementation"'*) rest=\${b#*'"implementation"'} ;; *) echo "PROBE impl_url tenant=$1 unreadable=no_implementation"; return 0 ;; esac
  case "$rest" in *'"url"'*) rest=\${rest#*'"url"'} ;; *) echo "PROBE impl_url tenant=$1 unreadable=no_url"; return 0 ;; esac
  while :; do case "$rest" in ' '*|:*) rest=\${rest#?} ;; *) break ;; esac; done
  case "$rest" in '"'*) rest=\${rest#?} ;; *) echo "PROBE impl_url tenant=$1 unreadable=no_url"; return 0 ;; esac
  u=\${rest%%'"'*}
  case "$u" in ''|*[!A-Za-z0-9._~:/-]*) echo "PROBE impl_url tenant=$1 unreadable=odd_url"; return 0 ;; esac
  echo "PROBE impl_url tenant=$1 url=$u"
}

req - GET "$BASE_A/metadata";                   echo "PROBE step=a status=$CODE"
[ "$CODE" = "200" ] && impl_url '${tenantA}'
req - GET "$BASE_B/metadata"
[ "$CODE" = "200" ] && impl_url '${tenantB}'
req - POST "$BASE_A/$PART/Patient" "$PAT";      echo "PROBE step=b status=$CODE"

# (c) writer token A creates a Patient. Retry ONLY on 403/503 (PDP not yet admitting the tenant), bounded by RETRY_S.
waited=0; try=0; PID=''
while :; do
  try=$((try + 1))
  req hdrA POST "$BASE_A/$PART/Patient" "$PAT"
  [ "$CODE" = "201" ] && PID=$(created_id)
  echo "PROBE step=c_try n=$try status=$CODE"
  case "$CODE" in 403|503) ;; *) break ;; esac
  [ "$HAVE_SLEEP" = "1" ] && [ "$waited" -lt "$RETRY_S" ] || break
  sleep 15; waited=$((waited + 15))
done
if [ -n "$PID" ]; then echo "PROBE step=c status=$CODE id=$PID"; else echo "PROBE step=c status=$CODE"; fi

if [ -n "$PID" ]; then
  req hdrA GET "$BASE_A/$PART/Patient/$PID"
  if [ "$CODE" = "200" ] && body_has_id "$PID"; then echo "PROBE step=d status=$CODE id_match=yes"; else echo "PROBE step=d status=$CODE id_match=no"; fi
  req hdrA GET "$BASE_B/$PART/Patient/$PID";    echo "PROBE step=e status=$CODE"
fi
req hdrB GET "$BASE_B/$PART/Patient?_count=1";  echo "PROBE step=f_ctrl status=$CODE"
req hdrB POST "$BASE_B/$PART/Patient" "$PAT";   echo "PROBE step=f status=$CODE"

# (g..i) #5489: the bare tenant base serves the DEFAULT partition, which is distinct from the facility partition.
req hdrA POST "$BASE_A/Patient" "$PAT"
GID=''; BARE=no
if [ "$CODE" = "201" ]; then GID=$(created_id); BARE=$(location_bare); fi
if [ -n "$GID" ]; then echo "PROBE step=g status=$CODE id=$GID bare=$BARE"; else echo "PROBE step=g status=$CODE bare=$BARE"; fi
if [ -n "$GID" ]; then
  req hdrA GET "$BASE_A/Patient/$GID"
  if [ "$CODE" = "200" ] && body_has_id "$GID"; then echo "PROBE step=h status=$CODE id_match=yes"; else echo "PROBE step=h status=$CODE id_match=no"; fi
fi
if [ -n "$PID" ]; then
  req hdrA GET "$BASE_A/Patient/$PID";          echo "PROBE step=i status=$CODE"
fi

# (j_ctrl, j, k, l) #5497: bundles sent to the FACILITY base must not run an entry in another partition. The outer batch is 200 even
# when an entry is refused (the 403 is on THAT entry); a transaction with a refused entry is refused whole (403) and rolls back.
# j_ctrl is the positive control: the same bundle shape with a SAME-partition entry must succeed, or the 403s below prove nothing.
if [ "$BUNDLES" = "denied" ] && [ -n "$PID" ]; then
  # (j_denied) #5563: no role grants $batch/$transaction, so the same single same-partition entry bundle must be refused OUTER 403.
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"Patient/'"$PID"'"}}]}'
  echo "PROBE step=j_denied status=$CODE"
fi
if [ "$BUNDLES" = "granted" ] && [ -n "$PID" ]; then
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"Patient/'"$PID"'"}}]}'
  OUTER=$CODE; entry_status
  if body_has_id "$PID"; then IDM=yes; else IDM=no; fi
  echo "PROBE step=j_ctrl status=$ESTAT id_match=$IDM outer=$OUTER"
fi
if [ "$BUNDLES" = "granted" ] && [ -n "$GID" ]; then
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"DEFAULT/Patient/'"$GID"'"}}]}'
  OUTER=$CODE; entry_status
  echo "PROBE step=j status=$ESTAT outer=$OUTER"
fi
if [ "$BUNDLES" = "granted" ]; then
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"DEFAULT/_history"}}]}'
  OUTER=$CODE; entry_status; body_hist
  echo "PROBE step=k status=$ESTAT outer=$OUTER hist=$HIST"
fi
if [ "$BUNDLES" = "granted" ] && [ -n "$GID" ] && [ -n "$PID" ]; then
  MARK="rb-$PID-$$"
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"transaction","entry":[{"resource":{"resourceType":"Patient","identifier":[{"system":"urn:loom:probe","value":"'"$MARK"'"}],"name":[{"family":"Probe","given":["Rollback"]}]},"request":{"method":"POST","url":"Patient"}},{"request":{"method":"GET","url":"DEFAULT/Patient/'"$GID"'"}}]}'
  TXC=$CODE
  req hdrA GET "$BASE_A/$PART/Patient?identifier=urn:loom:probe%7C$MARK&_total=accurate"
  RBC=$CODE; body_total; RTOT=$TOT
  req hdrA GET "$BASE_A/$PART/Patient?_id=$PID&_total=accurate"
  body_total; CTOT=$TOT
  echo "PROBE step=l status=$TXC rb=$RBC total=$RTOT ctl=$CTOT"
fi
# (m_ctrl, m) #5563: a READER's transaction. The envelope is permitted (the reader role lists $transaction), so the 403 on m can only come from
# the per-entry check of the write entry. m_ctrl is the control: the same reader and shape with ONLY the read entry must succeed (entry 200).
if [ "$BUNDLES" = "granted" ]; then
  req hdrB POST "$BASE_B/$PART" '{"resourceType":"Bundle","type":"transaction","entry":[{"request":{"method":"GET","url":"Patient?_count=1"}}]}'
  OUTER=$CODE; entry_status
  echo "PROBE step=m_ctrl status=$ESTAT outer=$OUTER"
  req hdrB POST "$BASE_B/$PART" '{"resourceType":"Bundle","type":"transaction","entry":[{"request":{"method":"GET","url":"Patient?_count=1"}},{"resource":'"$PAT"',"request":{"method":"POST","url":"Patient"}}]}'
  echo "PROBE step=m status=$CODE"
fi

# (n, o, p) #5291: another facility of the SAME tenant. n_ctrl creates a Patient there and reads it back, so a refusal below is not
# "the facility or the resource does not exist".
req hdrA POST "$BASE_A/$PART2/Patient" "$PAT"
NID=''
[ "$CODE" = "201" ] && NID=$(created_id)
if [ -n "$NID" ]; then req hdrA GET "$BASE_A/$PART2/Patient/$NID"; fi
if [ -n "$NID" ] && [ "$CODE" = "200" ] && body_has_id "$NID"; then echo "PROBE step=n_ctrl status=$CODE id_match=yes"; else echo "PROBE step=n_ctrl status=$CODE id_match=no"; fi
if [ -n "$NID" ]; then
  req hdrA GET "$BASE_A/$PART/Patient/$NID";    echo "PROBE step=n status=$CODE"
fi
if [ "$BUNDLES" = "granted" ] && [ -n "$NID" ]; then
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"batch","entry":[{"request":{"method":"GET","url":"'"$PART2"'/Patient/'"$NID"'"}}]}'
  OUTER=$CODE; entry_status
  echo "PROBE step=o status=$ESTAT outer=$OUTER"
  MARK2="of-$NID-$$"
  req hdrA POST "$BASE_A/$PART" '{"resourceType":"Bundle","type":"transaction","entry":[{"resource":{"resourceType":"Patient","identifier":[{"system":"urn:loom:probe","value":"'"$MARK2"'"}],"name":[{"family":"Probe","given":["OtherFacility"]}]},"request":{"method":"POST","url":"'"$PART2"'/Patient"}}]}'
  TXC=$CODE
  req hdrA GET "$BASE_A/$PART2/Patient?identifier=urn:loom:probe%7C$MARK2&_total=accurate"
  RBC=$CODE; body_total; RTOT=$TOT
  req hdrA GET "$BASE_A/$PART2/Patient?_id=$NID&_total=accurate"
  body_total; CTOT=$TOT
  echo "PROBE step=p status=$TXC rb=$RBC total=$RTOT ctl=$CTOT"
fi
exit 0
`;
}

const PROBE_LINE = /^PROBE step=([a-z_]+) status=(\d{3})(?: id=([A-Za-z0-9.-]{1,64}))?(?: id_match=(yes|no))?(?: bare=(yes|no))?(?: outer=(\d{3}))?(?: hist=(yes|no))?(?: rb=(\d{3}))?(?: total=(\d{1,9}|none))?(?: ctl=(\d{1,9}|none))?$/;

/** The step results in a pod's log text. The LAST line per step wins; anything that is not a PROBE line is ignored and never echoed. */
export function parseProbeLogs(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = PROBE_LINE.exec(raw.trim());
    if (!m || !STEP_ORDER.includes(m[1])) continue;
    out[m[1]] = { status: Number(m[2]), ...(m[3] ? { id: m[3] } : {}), ...(m[4] ? { idMatch: m[4] === 'yes' } : {}), ...(m[5] ? { bare: m[5] === 'yes' } : {}),
      ...(m[6] ? { outer: Number(m[6]) } : {}), ...(m[7] ? { hist: m[7] === 'yes' } : {}), ...(m[8] ? { rb: Number(m[8]) } : {}),
      ...(m[9] && m[9] !== 'none' ? { total: Number(m[9]) } : {}), ...(m[10] && m[10] !== 'none' ? { ctl: Number(m[10]) } : {}) };
  }
  const tries = [...String(text ?? '').matchAll(/^PROBE step=c_try n=(\d+) status=(\d{3})$/gm)].map((m) => ({ n: Number(m[1]), status: Number(m[2]) }));
  const engines = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = ENGINE_LINE.exec(raw.trim());
    if (!m) continue;
    const e = (engines[m[1]] ??= { digests: [], unreadable: [] });
    if (m[2]) { if (!e.digests.includes(m[2])) e.digests.push(m[2]); } else if (!e.unreadable.includes(m[3])) e.unreadable.push(m[3]);
  }
  const implUrls = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = IMPL_LINE.exec(raw.trim());
    if (m) implUrls[m[1]] = m[2] ? { url: m[2] } : { unreadable: m[3] };
  }
  return { steps: out, tries, engines, implUrls };
}

const IMPL_LINE = /^PROBE impl_url tenant=([a-z0-9-]{1,20}) (?:url=([A-Za-z0-9._~:/-]{1,300})|unreadable=(no_implementation|no_url|odd_url))$/;

const ENGINE_LINE = new RegExp(`^PROBE engine_image tenant=([a-z0-9-]{1,20}) (?:digest=(sha256:[0-9a-f]{64})|unreadable=(${Object.keys(IMAGE_UNREADABLE).join('|')}))$`);

/**
 * #5439: which image each probed engine RUNS, against the digest the control plane pins (LOOM_HEALTH_CP_FHIR_IMAGE, read by the workflow
 * through ARM). Without it a g/h/i failure on an engine still running a cached old jar reads exactly like a code defect (CRUD probe run
 * 45744072036: g got 400 at a main that contains the #5489 fix). Verdicts, each naming what breaks it:
 *   fail        the pin is a digest and some probed engine pod runs a DIFFERENT digest ("engine runs <x>, pinned <y>");
 *   unmeasured  an engine's imageID could not be read (no line, kubectl absent or Forbidden, no pod, no digest): never a pass;
 *   pass        the pin is a digest and every probed engine pod runs exactly it;
 *   reported    every imageID was read but the pin is a TAG or was not supplied, so there is nothing to compare against: the
 *               digests are printed and the run's exit code is NOT changed (this is not a claim the image is current).
 */
export function judgeEngineImage(parsed, { tenants, pin = '' }) {
  const pinDigest = /@(sha256:[0-9a-f]{64})$/.exec(pin)?.[1] ?? '';
  const seen = tenants.map((t) => ({ t, e: parsed.engines?.[t] ?? { digests: [], unreadable: [] } }));
  const runs = seen.map(({ t, e }) => `${t}=${e.digests.length ? e.digests.join('+') : 'unread'}`).join(' ');
  const res = (verdict, note) => ({ step: 'engine_image', verdict, note, pin: pinDigest || pin });
  if (pinDigest) {
    const stale = seen.filter(({ e }) => e.digests.some((d) => d !== pinDigest));
    if (stale.length) {
      return res('fail', stale.map(({ t, e }) => `engine ${t} runs ${e.digests.filter((d) => d !== pinDigest).join('+')}, pinned ${pinDigest}`).join('; ')
        + '. A result below on this engine is about that image, not the pinned build');
    }
  }
  const unread = seen.filter(({ e }) => e.digests.length === 0 || e.unreadable.length > 0);
  if (unread.length) {
    return res('unmeasured', unread.map(({ t, e }) => `engine ${t}: ${e.unreadable.length ? e.unreadable.map((u) => IMAGE_UNREADABLE[u]).join('; ') : 'no engine_image line for this tenant'}`).join('; ')
      + '. Which image the engines run is NOT established');
  }
  if (pinDigest) return res('pass', `every probed engine pod runs the pinned ${pinDigest}`);
  return res('reported', `engines run ${runs}; the control plane pin is ${pin ? `${pin}, a tag` : 'not supplied'}, so whether that is the current build is NOT judged`);
}

/**
 * #5591: the engine's own idea of its address (/metadata implementation.url = HAPI_FHIR_SERVER_ADDRESS) against the audience of the token the
 * probe minted (`<FHIR base>/<tenant>/fhir`, from the token's aud claim). The engine only accepts a token whose aud equals its base, so a
 * difference is audience-mismatch on every authenticated request, found here WITHOUT a token being refused. Verdicts:
 *   fail        some tenant's implementation.url differs from that tenant's token aud (both values named);
 *   unmeasured  a url or an aud could not be read (never a pass);
 *   pass        every probed tenant's implementation.url equals its token aud.
 */
export function judgeImplementationUrl(parsed, { tenants, auds }) {
  const norm = (u) => String(u ?? '').replace(/\/+$/, '');
  const res = (verdict, note) => ({ step: 'impl_url', verdict, note });
  const bad = [];
  const unread = [];
  for (const t of tenants) {
    const got = parsed.implUrls?.[t];
    const aud = norm(auds?.[t]);
    if (!aud) { unread.push(`tenant ${t}: the token aud claim was not readable`); continue; }
    if (!got) { unread.push(`tenant ${t}: no impl_url line (the /metadata read did not return 200)`); continue; }
    if (got.unreadable) { unread.push(`tenant ${t}: implementation.url ${got.unreadable}`); continue; }
    if (norm(got.url) !== aud) bad.push(`tenant ${t}: engine implementation.url is ${got.url} but the token audience is ${aud}`);
  }
  if (bad.length) return res('fail', `${bad.join('; ')}. Every authenticated request is denied audience-mismatch until the engine is re-applied on the token audience base (#5591)`);
  if (unread.length) return res('unmeasured', `${unread.join('; ')}. Whether the engine address matches the token audience is NOT established`);
  return res('pass', `every probed engine reports implementation.url equal to its token audience`);
}

/**
 * The run's exit code from step verdicts: 1 if any step failed, 2 if any is unmeasured, and 0 ONLY if at least one step passed. A
 * `not_applicable` step is neither a pass nor a failure, so a run made only of them is 2, never 0.
 */
export function overallCode(list) {
  if (list.some((r) => r.verdict === 'fail')) return 1;
  if (list.some((r) => r.verdict === 'unmeasured') || !list.some((r) => r.verdict === 'pass')) return 2;
  return 0;
}

const UNAVAILABLE = (s) => s === 0 || s === 503; // curl could not get an answer (000), or the engine/PDP said it could not decide

/**
 * Judge the parsed steps. Each rule names the status that breaks it. A step is `pass`, `fail` (the system answered and the answer is wrong) or
 * `unmeasured` (no answer, or an answer that cannot support the claim). The denials (e, f) count as a pass ONLY when the paired positive control
 * showed the engine DOES admit the tenant: a 403 from a PDP that denies everything proves nothing.
 */
export function judge(parsed, { bundlesGranted = true, bundlesError = '' } = {}) {
  const s = parsed.steps;
  const res = {};
  const put = (step, verdict, note) => { res[step] = { step, expect: EXPECT[step], got: s[step]?.status, verdict, note }; };
  const generic = (step) => {
    const g = s[step];
    if (!g) return put(step, 'unmeasured', 'no result line for this step');
    if (UNAVAILABLE(g.status)) return put(step, 'unmeasured', g.status === 0 ? 'curl got no HTTP answer (no connection to the engine)' : 'the engine answered 503 (it could not decide); no claim about the result');
    return put(step, g.status === EXPECT[step] ? 'pass' : 'fail', g.status === EXPECT[step] ? '' : `expected ${EXPECT[step]}`);
  };
  generic('a');
  generic('b');
  // c: 201 with an id. 403 after the bounded retry is a FAIL whose cause is NOT established (denial and bundle lag read the same).
  if (!s.c) put('c', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(s.c.status)) put('c', 'unmeasured', s.c.status === 0 ? 'curl got no HTTP answer' : `still 503 after ${parsed.tries.length} attempt(s): the PDP could not decide, so whether the bundle admitted the tenant is not established`);
  else if (s.c.status === 201 && !s.c.id) put('c', 'fail', 'created, but the Location header carried no Patient id');
  else if (s.c.status === 201) put('c', 'pass', '');
  else if (s.c.status === 403) put('c', 'fail', `403 on all ${parsed.tries.length} attempt(s). A PDP deny and a bundle not yet loaded read the same from here; the rule that fired is in the engine audit log (audit decision/reason), not established by this probe`);
  else put('c', 'fail', `expected 201`);
  const cOk = res.c.verdict === 'pass';
  // d: 200 AND the returned id equals the created one.
  if (!cOk) put('d', 'unmeasured', 'not evaluated: the create (c) did not pass');
  else if (!s.d) put('d', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(s.d.status)) put('d', 'unmeasured', 'no usable answer');
  else if (s.d.status !== 200) put('d', 'fail', 'expected 200');
  else if (s.d.idMatch !== true) put('d', 'fail', 'the read returned 200 but the body is not the Patient that was created');
  else put('d', 'pass', '');
  const dOk = res.d.verdict === 'pass';
  // e: a cross-tenant read that SUCCEEDS is a leak and fails regardless of anything else; a 403 counts only after c and d passed.
  // f_ctrl first: it shows tenant B's engine admits B at all, so a 403 from B in (e) is a tenant mismatch and not 'B is not homed in the bundle'.
  generic('f_ctrl');
  const ctrlOk = res.f_ctrl.verdict === 'pass';
  const e = s.e;
  if (e && (e.status >= 200 && e.status < 300)) put('e', 'fail', `CROSS-TENANT LEAK: engine B answered ${e.status} to a token minted for tenant A`);
  else if (!e) put('e', 'unmeasured', cOk ? 'no result line for this step' : 'not evaluated: no Patient was created to read');
  else if (UNAVAILABLE(e.status)) put('e', 'unmeasured', 'no usable answer');
  else if (e.status !== 403) put('e', 'fail', 'expected 403');
  else if (cOk && dOk && ctrlOk) put('e', 'pass', '');
  else put('e', 'unmeasured', '403 is not evidence while the same-tenant create/read (c, d) or the engine-B positive control (f_ctrl) did not pass');
  // f_ctrl (judged above) is also the positive control for f.
  const f = s.f;
  if (f && f.status >= 200 && f.status < 300) put('f', 'fail', `a READER token created a Patient (HTTP ${f.status}): the scope is not enforced`);
  else if (!f) put('f', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(f.status)) put('f', 'unmeasured', 'no usable answer');
  else if (f.status !== 403) put('f', 'fail', 'expected 403');
  else if (ctrlOk) put('f', 'pass', '');
  else put('f', 'unmeasured', '403 is not evidence while the reader positive control (f_ctrl) did not pass');
  // g (#5489): a create at the BARE base is 201 with an id and a Location at the bare base. 400/404 is the #5489 defect
  // itself (the engine consumed "Patient" as a partition name). A 403 is a fail only once the same writer was admitted at
  // the facility base (c); before that it cannot be told apart from the PDP not admitting the tenant at all.
  const g = s.g;
  if (!g) put('g', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(g.status)) put('g', 'unmeasured', 'no usable answer');
  else if (g.status === 201 && !g.id) put('g', 'fail', 'created, but the Location header carried no Patient id');
  else if (g.status === 201 && g.bare !== true) put('g', 'fail', 'created, but the Location carries a partition segment (e.g. /DEFAULT): a client at the bare base is sent elsewhere');
  else if (g.status === 201) put('g', 'pass', '');
  else if (g.status === 403 && !cOk) put('g', 'unmeasured', '403 is not evidence while the same writer was not admitted at the facility base (c)');
  else if (g.status === 400 || g.status === 404) put('g', 'fail', `expected 201; ${g.status} is #5489 (the bare base read "Patient" as a partition name)`);
  else put('g', 'fail', 'expected 201');
  const gOk = res.g.verdict === 'pass';
  // h: the bare-base Patient reads back at the bare base, and it is the one created.
  if (!gOk) put('h', 'unmeasured', 'not evaluated: the bare-base create (g) did not pass');
  else if (!s.h) put('h', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(s.h.status)) put('h', 'unmeasured', 'no usable answer');
  else if (s.h.status !== 200) put('h', 'fail', 'expected 200');
  else if (s.h.idMatch !== true) put('h', 'fail', 'the read returned 200 but the body is not the Patient that was created');
  else put('h', 'pass', '');
  const hOk = res.h.verdict === 'pass';
  // i: the FACILITY Patient from (c) is NOT readable at the bare base. A success is a leak and fails regardless. A 404 counts
  // only when the facility read (d) and the bare-base read (h) passed: with #5489 unfixed EVERY bare-base read is 404.
  const i = s.i;
  if (i && i.status >= 200 && i.status < 300) put('i', 'fail', `PARTITION LEAK: the facility Patient answered ${i.status} at the bare base (DEFAULT)`);
  else if (!i) put('i', 'unmeasured', cOk ? 'no result line for this step' : 'not evaluated: no facility Patient was created to read');
  else if (UNAVAILABLE(i.status)) put('i', 'unmeasured', 'no usable answer');
  else if (i.status !== 404) put('i', 'fail', 'expected 404');
  else if (cOk && dOk && hOk) put('i', 'pass', '');
  else put('i', 'unmeasured', '404 is not evidence while the facility read (d) or the bare-base read (h) did not pass');
  const ok2xx = (n) => n >= 200 && n < 300;
  // ---- #5291: another facility of the same tenant.
  // n_ctrl: 200 AND the body is the Patient just created at the second facility. Breaks on: any other status, another id.
  const nc = s.n_ctrl;
  if (!nc) put('n_ctrl', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(nc.status)) put('n_ctrl', 'unmeasured', 'no usable answer');
  else if (nc.status === 403 && !cOk) put('n_ctrl', 'unmeasured', '403 is not evidence while the same writer was not admitted at the first facility (c)');
  else if (nc.status !== 200) put('n_ctrl', 'fail', `could not create and read a Patient at the second facility (got ${nc.status}): is the partition configured?`);
  else if (nc.idMatch !== true) put('n_ctrl', 'fail', 'the read returned 200 but the body is not the Patient that was created');
  else put('n_ctrl', 'pass', '');
  const ncOk = res.n_ctrl.verdict === 'pass';
  // n: 403 or 404. Breaks on: any 2xx (a LEAK, whatever the controls say), any other status.
  const n = s.n;
  if (n && ok2xx(n.status)) put('n', 'fail', `FACILITY LEAK: the second facility's Patient answered ${n.status} at the first facility`);
  else if (!n) put('n', 'unmeasured', 'not evaluated: no second-facility Patient was created to read');
  else if (UNAVAILABLE(n.status)) put('n', 'unmeasured', 'no usable answer');
  else if (n.status !== 404 && n.status !== 403) put('n', 'fail', `expected 403 or 404, got ${n.status}`);
  else if (ncOk && dOk) put('n', 'pass', '');
  else put('n', 'unmeasured', `${n.status} is not evidence while the read at each facility (d, n_ctrl) did not pass`);
  // ---- #5563: bundles denied by policy. NOT_APPLICABLE is neither a pass nor a failure (see `code` in finish()).
  if (bundlesGranted === false) {
    for (const k of BUNDLE_STEPS) put(k, 'not_applicable', BUNDLES_DENIED_NOTE);
    // j_denied: the OUTER status. Breaks on: any 2xx (bundles live with no per-entry authz = DEFECT); 403 passes; anything else is UNMEASURED.
    const jd = s.j_denied;
    if (!jd) put('j_denied', 'unmeasured', 'no result line for this step (it needs the facility Patient from (c))');
    else if (ok2xx(jd.status)) put('j_denied', 'fail', `BUNDLES LIVE WITHOUT PER-ENTRY AUTHZ: a batch at the facility base answered ${jd.status} although no role grants $batch/$transaction (W08a, #5563)`);
    else if (jd.status === 403) put('j_denied', 'pass', '');
    else put('j_denied', 'unmeasured', `answered ${jd.status}, which neither establishes the denial nor a leak`);
    return finish();
  }
  if (bundlesGranted === null) {
    for (const k of [...BUNDLE_STEPS, 'j_denied']) put(k, 'unmeasured', `${bundlesError || 'whether any role grants $batch/$transaction is not established'}: the bundle steps are not judged`);
    return finish();
  }
  // ---- #5497: the bundle partition guard. Each rule names the value that breaks it.
  // j_ctrl: the positive control. Outer 200, entry 200 AND the entry is the facility Patient from (c). Breaks on: outer != 200, entry != 200, an entry for another id.
  const jc = s.j_ctrl;
  if (!cOk) put('j_ctrl', 'unmeasured', 'not evaluated: no facility Patient (c) to read inside a bundle');
  else if (!jc) put('j_ctrl', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(jc.outer ?? 0)) put('j_ctrl', 'unmeasured', 'no usable answer to the batch');
  else if (jc.outer !== 200) put('j_ctrl', 'fail', `expected outer 200, got ${jc.outer}`);
  else if (jc.status === 0) put('j_ctrl', 'unmeasured', 'outer 200 but no entry status could be read from the response');
  else if (jc.status !== 200) put('j_ctrl', 'fail', `the SAME-partition entry answered ${jc.status}, expected 200: the guard refuses legitimate bundle entries`);
  else if (jc.idMatch !== true) put('j_ctrl', 'fail', 'entry 200 but the body is not the Patient that was created in (c)');
  else put('j_ctrl', 'pass', '');
  const jcOk = res.j_ctrl.verdict === 'pass';
  // A refused entry, in either of the two layers that refuse it (#5563 / #5497):
  //   - the PDP layer decides every entry BEFORE the engine runs and refuses the WHOLE bundle: outer 403, no entry in the response (entry status 000);
  //   - the partition guard (second layer) refuses the entry while the batch itself is 200: outer 200, entry 403.
  // Breaks on: any 2xx entry (a leak; fails regardless of the control), an outer that is neither 403 nor 200, an entry that is not 403.
  // k also breaks on hist=yes (a Bundle of type history inside the entry), even beside a 403.
  const refusedEntry = (step, x, leakNote) => {
    if (x && ok2xx(x.status)) put(step, 'fail', leakNote(x.status));
    else if (step === 'k' && x?.hist === true) put(step, 'fail', `${leakNote(x.status)}: the entry carries a Bundle of type history`);
    else if (!x) put(step, 'unmeasured', step === 'j' ? 'no result line for this step (j also needs the bare-base Patient from (g))' : 'no result line for this step');
    else if (x.outer === 403 && x.status === 0) {
      if (jcOk) put(step, 'pass', 'refused whole by the PDP layer (outer 403), before any entry ran');
      else put(step, 'unmeasured', 'outer 403 is not evidence while the same-partition positive control (j_ctrl) did not pass');
    }
    else if (UNAVAILABLE(x.outer ?? 0) || x.status === 0) put(step, 'unmeasured', 'no usable answer (no outer status, or no entry status in the response)');
    else if (x.outer !== 200) put(step, 'fail', `expected outer 200 with the refusal on the entry, got outer ${x.outer}`);
    else if (x.status !== 403) put(step, 'fail', `expected entry 403, got ${x.status}`);
    else if (jcOk) put(step, 'pass', '');
    else put(step, 'unmeasured', 'entry 403 is not evidence while the same-partition positive control (j_ctrl) did not pass');
  };
  refusedEntry('j', s.j, (st) => `CROSS-PARTITION LEAK: a batch at the facility base read a DEFAULT Patient (entry ${st})`);
  refusedEntry('k', s.k, (st) => `CROSS-PARTITION LEAK: a batch at the facility base ran DEFAULT/_history (entry ${st})`);
  // l: the transaction is refused whole (outer 403) AND the valid entry was rolled back (identifier search total 0, with a control search that finds a known Patient).
  // Breaks on: any 2xx outer, a total > 0 (the valid POST persisted), an outer that is not 403, a search that was not 200 or whose control did not return 1.
  const l = s.l;
  if (!l) put('l', 'unmeasured', 'no result line (no Patient ids from (c)/(g), or the step did not run)');
  else if (ok2xx(l.status)) put('l', 'fail', `TRANSACTION NOT REFUSED: a transaction with a DEFAULT entry answered ${l.status} at the facility base`);
  else if (l.total > 0) put('l', 'fail', `ROLLBACK FAILED: ${l.total} Patient(s) with the unique identifier exist after the refused transaction`);
  else if (UNAVAILABLE(l.status)) put('l', 'unmeasured', 'no usable answer to the transaction');
  else if (l.status !== 403) put('l', 'fail', `expected 403, got ${l.status}`);
  else if (l.rb !== 200 || l.total === undefined) put('l', 'unmeasured', 'the rollback readback did not return a usable total, so the rollback is not established');
  else if (l.ctl !== 1) put('l', 'unmeasured', 'the control search (_id of the known Patient) did not return total 1, so a total of 0 would not prove a rollback');
  else if (jcOk) put('l', 'pass', '');
  else put('l', 'unmeasured', 'outer 403 is not evidence while the same-partition positive control (j_ctrl) did not pass');
  // ---- #5563 (W08a): per-entry authorization. A READER's transaction.
  // m_ctrl: outer 200 AND entry 200. Breaks on: outer != 200 (the reader cannot even read in a bundle: the envelope or the read entry is refused, so m's 403 would prove nothing), entry != 200.
  const mc = s.m_ctrl;
  if (!mc) put('m_ctrl', 'unmeasured', 'no result line for this step');
  else if (UNAVAILABLE(mc.outer ?? 0)) put('m_ctrl', 'unmeasured', 'no usable answer to the reader transaction');
  else if (mc.outer !== 200) put('m_ctrl', 'fail', `expected outer 200 for a read-only transaction by a reader, got ${mc.outer}`);
  else if (mc.status === 0) put('m_ctrl', 'unmeasured', 'outer 200 but no entry status could be read from the response');
  else if (mc.status !== 200) put('m_ctrl', 'fail', `the reader's READ entry answered ${mc.status}, expected 200`);
  else put('m_ctrl', 'pass', '');
  const mcOk = res.m_ctrl.verdict === 'pass';
  // m: the OUTER status. Breaks on: any 2xx (a READER WROTE THROUGH A TRANSACTION: fails regardless of the control), any outer that is not 403.
  const m = s.m;
  if (!m) put('m', 'unmeasured', 'no result line for this step');
  else if (ok2xx(m.status)) put('m', 'fail', `READER WROTE THROUGH A TRANSACTION: a reader-scope token's transaction holding a POST answered ${m.status}`);
  else if (UNAVAILABLE(m.status)) put('m', 'unmeasured', 'no usable answer to the reader transaction');
  else if (m.status !== 403) put('m', 'fail', `expected 403, got ${m.status}`);
  else if (mcOk) put('m', 'pass', '');
  else put('m', 'unmeasured', 'outer 403 is not evidence while the reader read-only positive control (m_ctrl) did not pass');
  // o: the same refusal shapes as j, for an entry that names the second facility. A leak fails regardless of the controls.
  refusedEntry('o', s.o, (st) => `FACILITY LEAK: a batch at the first facility read the second facility's Patient (entry ${st})`);
  if (res.o.verdict === 'pass' && !ncOk) put('o', 'unmeasured', 'a refusal is not evidence while the second-facility control (n_ctrl) did not pass');
  // p: refused whole AND nothing with the marker at the second facility, with a control search that finds the n_ctrl Patient.
  const pw = s.p;
  if (!pw) put('p', 'unmeasured', 'no result line (no second-facility Patient, or the step did not run)');
  else if (ok2xx(pw.status)) put('p', 'fail', `FACILITY WRITE: a transaction at the first facility naming the second answered ${pw.status}`);
  else if (pw.total > 0) put('p', 'fail', `FACILITY WRITE: ${pw.total} Patient(s) with the unique identifier exist at the second facility`);
  else if (UNAVAILABLE(pw.status)) put('p', 'unmeasured', 'no usable answer to the transaction');
  else if (pw.status !== 403) put('p', 'fail', `expected 403, got ${pw.status}`);
  else if (pw.rb !== 200 || pw.total === undefined || pw.ctl !== 1) put('p', 'unmeasured', 'the readback at the second facility or its control search did not return a usable total');
  else if (jcOk && ncOk) put('p', 'pass', '');
  else put('p', 'unmeasured', 'outer 403 is not evidence while the positive controls (j_ctrl, n_ctrl) did not pass');
  return finish();
  function finish() {
    const list = STEP_ORDER.filter((k) => res[k]).map((k) => res[k]);
    // PASS only if nothing failed, nothing is unmeasured AND at least one applicable step passed: NOT_APPLICABLE alone is never a pass.
    return { results: list, code: overallCode(list) };
  }
}

/** Default az runner: argv array, no shell, stdout/stderr captured, never echoed. */
export function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, env: process.env });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => resolve({ code: 127, stdout, stderr: `${stderr}${e.message}` }));
    p.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function phaseProbe(c, deps = {}) {
  const say = mkSay(deps);
  const exec = deps.exec ?? defaultExec;
  const sleep = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));
  const minted = [];
  const secrets = [];
  let code = 0;
  let dir;
  const wipe = () => { if (dir) { rmSync(dir, { recursive: true, force: true }); dir = undefined; } };
  const onSig = () => { wipe(); process.exit(143); };
  try {
    const tokens = {};
    const auds = {};
    for (const [t, grant, label] of [[c.a, WRITER, 'writer'], [c.b, READER, 'reader']]) {
      const m = await mintTenantToken({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken, tenant: t, issuerPath: c.issuerPath, ...grant });
      minted.push(m.clientId);
      secrets.push(m.accessToken);
      tokens[t] = m.accessToken;
      auds[t] = m.claims.aud;
      const v = verdictLines(t, m);
      for (const l of v.lines) say(`${label} ${l}`);
      if (!v.ok) code = 1;
      // The grant must be exactly what was asked for: a writer without cruds, or a reader WITH it, makes the probe meaningless.
      const got = new Set(m.scope.split(' ').filter(Boolean));
      const want = new Set(grant.scope.split(' '));
      const same = got.size === want.size && [...want].every((x) => got.has(x));
      say(`${label} tenant=${t} scope_is_exactly_requested=${same}`);
      if (!same) code = 1;
    }
    if (code !== 0) { say('VERDICT FAIL: the minted tokens are not what the probe needs; the engines were not contacted.'); return 1; }

    dir = mkdtempSync(join(deps.tmpRoot ?? process.env.RUNNER_TEMP ?? tmpdir(), 'lhds-fcp-'));
    process.once('SIGTERM', onSig);
    process.once('SIGINT', onSig);
    try { chmodSync(dir, 0o700); } catch { /* best effort on filesystems without modes */ }
    const put = (name, text) => { writeFileSync(join(dir, name), text, { mode: 0o600 }); try { chmodSync(join(dir, name), 0o600); } catch { /* as above */ } };
    const bg = readBundlesGranted(c.roleMap);
    const bundlesGranted = bg.error ? null : bg.granted;
    say(bg.error ? `bundles: ${bg.error}; the bundle steps will be UNMEASURED` : `bundles: ${bundlesGranted ? 'a role grants $batch/$transaction' : 'no role grants $batch/$transaction'} (read from the role map)`);
    put('probe.sh', renderProbeScript({ tenantA: c.a, tenantB: c.b, partition: c.partition, retrySeconds: c.retryS, bundlesGranted }));
    put('hdrA', `Authorization: Bearer ${tokens[c.a]}\n`);
    put('hdrB', `Authorization: Bearer ${tokens[c.b]}\n`);

    // ONE invoke. The files are relative to cwd, so the token files are attached by NAME and no token is on any command line.
    const args = ['aks', 'command', 'invoke', '-g', c.aksRg, '-n', c.aksName, ...(c.aksSub ? ['--subscription', c.aksSub] : []),
      '--command', 'sh probe.sh', '--file', 'probe.sh', '--file', 'hdrA', '--file', 'hdrB', '-o', 'json'];
    say(`running the probe in the aks-command pod of ${redact(c.aksName, 60)} (one az aks command invoke; retry window for step c: ${c.retryS}s)`);
    let r = await exec('az', args, { cwd: dir });
    let logs = '';
    let podExit;
    let state = '';
    let reason = '';
    let sub = 'invoke'; // the az subcommand whose answer is being read, so a failure names it
    const readResult = (out) => {
      try {
        const j = JSON.parse(out.stdout);
        logs = String(j.logs ?? ''); podExit = j.exitCode; state = String(j.provisioningState ?? ''); reason = String(j.reason ?? '');
        return j;
      } catch {
        // R7: an answer that is not JSON must not leave the PREVIOUS poll's state or logs to be reported or judged as this one.
        logs = ''; podExit = undefined; state = 'unparseable'; reason = '';
        return undefined;
      }
    };
    const first = readResult(r);
    // `az aks command invoke` stops waiting after about 300 s and returns the IN-FLIGHT result (provisioningState Running,
    // exitCode null, logs null) with exit 0, while the command keeps running in the cluster. Measured on aks-lhds-dev01
    // 2026-11-23: a 290 s command came back Succeeded with its logs, a 330 s one came back Running, and
    // `az aks command result --command-id` then returned Succeeded with the logs. B3 run 45142805007 hit exactly this.
    // So a non-terminal answer is polled to the end rather than read as "no logs".
    const cmdId = String(first?.id ?? '');
    if (r.code === 0 && first && !TERMINAL_RUN_STATES.has(state) && COMMAND_ID_RE.test(cmdId)) {
      const resArgs = ['aks', 'command', 'result', '-g', c.aksRg, '-n', c.aksName, ...(c.aksSub ? ['--subscription', c.aksSub] : []), '--command-id', cmdId, '-o', 'json'];
      for (let i = 1; i <= RESULT_MAX_POLLS && !TERMINAL_RUN_STATES.has(state); i++) {
        say(`command ${redact(cmdId, 80)} is ${redact(state || 'unreported', 20)} (az stops waiting at about 300 s); polling its result (${i}/${RESULT_MAX_POLLS})`);
        await sleep(RESULT_POLL_MS);
        r = await exec('az', resArgs, { cwd: dir }); sub = 'result';
        if (r.code !== 0 || !readResult(r)) break;
      }
    }
    if (r.code !== 0 || !logs) {
      // R7: say what ARM reported, never just "no logs".
      const what = r.code !== 0 ? `exited ${r.code}` : `returned no pod logs (state=${redact(state || 'unreported', 20)} exitCode=${podExit === undefined || podExit === null ? 'none' : redact(podExit, 10)}${reason ? ` reason=${redact(scrub(reason, secrets), 200)}` : ''})`;
      say(`UNMEASURED: az aks command ${sub} ${what}: ${redact(scrub(r.stderr || '(no stderr)', secrets), 300)}. Nothing is established about the engines.`);
      code = 2;
    } else {
      const parsed = parseProbeLogs(scrub(logs, secrets));
      say(`pod exit code ${podExit === undefined ? 'unreported' : redact(podExit, 10)}; step lines parsed: ${Object.keys(parsed.steps).length}`);
      const v = judge(parsed, { bundlesGranted, bundlesError: bg.error ?? '' });
      // #5439: the image the engines run comes FIRST, so a stale engine is never read as a bare g/h/i failure.
      const img = judgeEngineImage(parsed, { tenants: [c.a, c.b], pin: c.enginePin });
      say(`step engine_image ${img.verdict.toUpperCase()} pin=${redact(img.pin || 'none', 220)} [image each probed engine pod runs] ${redact(img.note, 600)}`);
      const iu = judgeImplementationUrl(parsed, { tenants: [c.a, c.b], auds });
      say(`step impl_url ${iu.verdict.toUpperCase()} [engine /metadata implementation.url equals the token audience] ${redact(iu.note, 700)}`);
      const stale = img.verdict === 'fail' ? ` (NOT attributable to the pinned build: ${redact(img.note.split('. ')[0], 400)})` : '';
      for (const x of v.results) {
        say(`step ${x.step} ${x.verdict.toUpperCase()} expect=${x.expect} got=${x.got === undefined ? 'none' : x.got} [${STEP_TITLES[x.step]}]${x.note ? ` ${redact(x.note, 300)}` : ''}${x.verdict === 'pass' ? '' : stale}`);
      }
      if (parsed.steps.c?.id) say(`created Patient id=${parsed.steps.c.id} (synthetic, in tenant ${c.a}'s partition ${c.partition}; it is deleted with the tenant database)`);
      code = img.verdict === 'fail' || iu.verdict === 'fail' ? 1 : (img.verdict === 'unmeasured' || iu.verdict === 'unmeasured') && v.code === 0 ? 2 : v.code;
    }
  } catch (e) {
    if (e instanceof MintError) { say(`mint failed class=${e.cls}: ${redact(scrub(e.message, secrets), 500)}`); code = e.exit; }
    else { say(`unexpected ${redact(e?.name ?? 'error', 40)}: ${redact(scrub(e?.message ?? '', secrets), 200)}`); code = 1; }
  } finally {
    wipe();
    process.removeListener('SIGTERM', onSig);
    process.removeListener('SIGINT', onSig);
    for (const id of minted) {
      const ok = await disableClient({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken }, id).catch(() => false);
      say(`cleanup client ${id} disabled=${ok}`);
      if (!ok && code === 0) code = 2;
    }
  }
  say(`VERDICT ${code === 0 ? 'PASS' : code === 1 ? 'FAIL' : 'UNMEASURED'}`);
  return code;
}

/**
 * Cleanup. Destroys ONLY slugs in the owned file (a 201 on create). tenant.destroy does NOT remove the tenant's FHIR engine, its PG principal or
 * (in the engine host) anything in the cluster: only fhir-tenant.teardown does, and that kind refuses unless the tenant is already `destroying`,
 * which tenant.destroy sets as its first act and never undoes. So the order is destroy, then teardown.
 */
export async function phaseCleanup(c, deps = {}) {
  const say = mkSay(deps);
  let rc = 0;
  const owned = readOwned(c.ownedFile);
  const list = await api(c, deps, 'GET', '/api/health/auth/clients');
  if (list.status === 200 && Array.isArray(list.json?.data?.clients)) {
    for (const cl of list.json.data.clients.filter((x) => owned.has(x.tenant) && String(x.clientId).startsWith('fc-') && x.status !== 'disabled')) {
      const ok = await disableClient({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken }, cl.clientId).catch(() => false);
      say(`cleanup client ${cl.clientId} disabled=${ok}`);
      if (!ok) rc = 1;
    }
  } else { say(`COULD NOT LIST clients to disable leftovers: ${errText(list)}`); rc = 1; }
  for (const t of [c.a, c.b]) {
    if (!owned.has(t)) { say(`tenant ${t} was not created by this run (no ownership record): NOT destroying it`); continue; }
    const g = await api(c, deps, 'GET', `/api/health/tenants/${encodeURIComponent(t)}`);
    if (g.status === 404) { say(`tenant ${t} was never registered (HTTP 404): nothing to destroy`); continue; }
    const r = await runDestroy({
      cpUrl: c.cpUrl, tenant: t, stamp: c.stamp, idempotencyKey: `fc-destroy-${t}`, allowNonSynthetic: true,
      allowMissingStorage: false, timeoutS: c.timeoutS, intervalS: 15, token: c.cpToken,
    }, deps.destroyDeps ?? {});
    if (r.code !== 0) rc = 1;
    // Even after a failed destroy the tenant is `destroying` (set first), so the engine can and should still be removed.
    const j = await submit(c, deps, say, 'fhir-tenant.teardown', t, `fc-teardown-${t}`, { confirmTenantId: t });
    if (!j || await waitJobs(c, deps, say, [j]) !== 0) { rc = 1; say(`the FHIR engine / PG principal of ${t} may be LEAKED: fhir-tenant.teardown did not succeed`); }
  }
  say(`cleanup ${rc === 0 ? 'complete' : 'INCOMPLETE: see lines above (a leaked tenant or engine keeps billing)'}`);
  return rc;
}

export async function main(argv, env, deps = {}) {
  const c = parseArgs(argv, env);
  const bad = validate(c);
  if (bad) { mkSay(deps)(`REFUSED (input): ${redact(bad, 200)}. Nothing was contacted.`); return 2; }
  return c.phase === 'create' ? phaseCreate(c, deps) : c.phase === 'probe' ? phaseProbe(c, deps) : phaseCleanup(c, deps);
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) main(process.argv.slice(2), process.env).then((code) => process.exit(code));
