#!/usr/bin/env node
/**
 * GUARDRAIL: runner-timeout-envelope  (deploy-integrity R1 - a CI path that dies silently is P0)
 * ---------------------------------------------------------------------------
 * THE INVARIANT. The `gh-aca-runner` Container Apps Job kills a replica when it
 * has run for `replicaTimeout` seconds. Any job routed to that fleet
 * (`runs-on` includes `loom-aca`) whose GitHub `timeout-minutes` can exceed it
 * is killed by ACA FIRST: GitHub then reports "The self-hosted runner lost
 * communication with the server" after hours, and the log blob is never
 * uploaded. Measured 2026-12-07: the ADR-002 kill-criterion job
 * (lhds-dicom-probe.yml, `timeout-minutes: ${{ ... && 350 || 60 }}`) was killed
 * at the 9600 s default. gh-runner-job.bicep documented the invariant in prose;
 * nothing enforced it.
 *
 * THE RULE. For every job in .github/workflows/*.yml whose `runs-on` includes
 * the label `loom-aca` (scalar, flow-array or block-array form):
 *
 *     maxTimeoutMinutes * 60 < replicaTimeout
 *
 *   - maxTimeoutMinutes is the LARGEST integer literal in `timeout-minutes`, so
 *     `${{ cond && 350 || 60 }}` counts as 350 (either branch can be taken).
 *   - A job with NO integer in `timeout-minutes` (absent, or a pure expression)
 *     gets GitHub's default of 360 and is counted and reported separately.
 *   - replicaTimeout is LIFTED at runtime from the `param replicaTimeout int =`
 *     line of gh-runner-job.bicep, never transcribed here.
 *
 * LIMIT, disclosed: a job routed by an expression that never spells `loom-aca`
 * (e.g. `runs-on: ${{ vars.CI_RUNNER }}`) cannot be resolved statically and is
 * not seen. Only literal `loom-aca` routing is judged.
 *
 * MODES
 *   node scripts/ci/check-runner-timeout-envelope.mjs              # CHECK the repo
 *   node scripts/ci/check-runner-timeout-envelope.mjs --root <dir> # CHECK another tree (sandbox mutations)
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseWorkflow } from './_workflow-yaml.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = join(__dirname, '..', '..');
export const BICEP_REL = 'platform/fiab/bicep/modules/admin-plane/gh-runner-job.bicep';
export const WORKFLOWS_REL = '.github/workflows';
export const FLEET_LABEL = 'loom-aca';
/** GitHub's documented default for a job with no `timeout-minutes`. */
export const GITHUB_DEFAULT_TIMEOUT_MINUTES = 360;

/** Every scalar text under a node (scalar, sequence, or mapping), space-joined. */
function nodeText(node) {
  if (node == null) return '';
  if (Array.isArray(node)) return node.map(nodeText).join(' ');
  if (typeof node === 'object' && 'v' in node && 'line' in node) return String(node.v);
  if (typeof node === 'object') return Object.values(node).map(nodeText).join(' ');
  return String(node);
}

const LABEL_RE = new RegExp(`(?<![\\w.-])${FLEET_LABEL}(?![\\w.-])`);

/** True when a job's `runs-on` names the fleet label as a whole token. */
export function runsOnFleet(job) {
  return LABEL_RE.test(nodeText(job?.['runs-on']));
}

/**
 * The job's worst-case timeout in minutes.
 * @returns {{minutes:number, defaulted:boolean, raw:string}}
 */
export function maxTimeoutMinutes(job) {
  const raw = nodeText(job?.['timeout-minutes']).trim();
  const ints = (raw.match(/\d+/g) ?? []).map(Number);
  if (ints.length === 0) return { minutes: GITHUB_DEFAULT_TIMEOUT_MINUTES, defaulted: true, raw };
  return { minutes: Math.max(...ints), defaulted: false, raw };
}

/** Lift the replicaTimeout default out of the bicep text. Throws unless exactly one line matches. */
export function liftReplicaTimeout(bicepText) {
  const hits = [...bicepText.matchAll(/^param\s+replicaTimeout\s+int\s*=\s*(\d+)\s*(?:\/\/.*)?$/gm)];
  if (hits.length !== 1) {
    throw new Error(`expected exactly one \`param replicaTimeout int = <n>\` line in ${BICEP_REL}, found ${hits.length}`);
  }
  return Number(hits[0][1]);
}

/**
 * Judge a set of workflows against an envelope.
 * @param {{file:string, text:string}[]} workflows
 * @param {number} replicaTimeout seconds
 */
export function evaluate(workflows, replicaTimeout) {
  const fleetJobs = [];
  const violations = [];
  for (const { file, text } of workflows) {
    const doc = parseWorkflow(text);
    for (const [id, job] of Object.entries(doc.jobs ?? {})) {
      if (!runsOnFleet(job)) continue;
      const t = maxTimeoutMinutes(job);
      const row = { file, job: id, ...t };
      fleetJobs.push(row);
      if (t.minutes * 60 >= replicaTimeout) violations.push(row);
    }
  }
  return { fleetJobs, violations, defaulted: fleetJobs.filter((j) => j.defaulted) };
}

export function loadWorkflows(root) {
  const dir = join(root, WORKFLOWS_REL);
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => ({ file: f, text: readFileSync(join(dir, f), 'utf8') }));
}

export function check(root) {
  const replicaTimeout = liftReplicaTimeout(readFileSync(join(root, BICEP_REL), 'utf8'));
  return { replicaTimeout, ...evaluate(loadWorkflows(root), replicaTimeout) };
}

function main(argv) {
  const ri = argv.indexOf('--root');
  const root = ri >= 0 ? resolve(argv[ri + 1]) : DEFAULT_ROOT;
  const r = check(root);
  const envelopeMin = r.replicaTimeout / 60;
  const longest = r.fleetJobs.reduce((a, j) => (j.minutes > a ? j.minutes : a), 0);
  console.log(
    `[runner-timeout-envelope] ${r.fleetJobs.length} loom-aca job(s); longest ${longest} min; ` +
      `replicaTimeout ${r.replicaTimeout}s (${envelopeMin} min); ` +
      `${r.defaulted.length} job(s) with no integer timeout-minutes (GitHub default ${GITHUB_DEFAULT_TIMEOUT_MINUTES})`,
  );
  if (r.violations.length === 0) {
    console.log('[runner-timeout-envelope] OK');
    return 0;
  }
  for (const v of r.violations) {
    console.error(
      `::error file=${WORKFLOWS_REL}/${v.file}::job \`${v.job}\` in ${v.file} can run ${v.minutes} min ` +
        `(timeout-minutes: ${v.raw || '<absent>'}${v.defaulted ? '; GitHub default applies' : ''}) = ${v.minutes * 60}s, ` +
        `but replicaTimeout in ${BICEP_REL} is ${r.replicaTimeout}s (${envelopeMin} min). ` +
        `ACA would kill the replica first and the log would be lost. Raise replicaTimeout above ${v.minutes * 60}s ` +
        `(and REPLICA_TIMEOUT in scripts/csa-loom/provision-gh-runner.sh), or lower this job's timeout-minutes.`,
    );
  }
  console.error(`[runner-timeout-envelope] FAILED: ${r.violations.length} job(s) outside the envelope`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
