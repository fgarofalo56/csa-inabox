#!/usr/bin/env node
/**
 * orphan-delete-approved.mjs -- the DELETE half of #5615. Deletes EXACTLY the
 * operator-approved `orphan` rows of one classifier run, after re-verifying each
 * against LIVE Cosmos + LIVE ARM, then reads back.
 *
 * HARD LIMITS (code, not inputs)
 *   - ALLOWED_POPULATIONS is a literal list: asa-jobs, uat-logic-apps,
 *     loom-app-containers. `uat-storage-accounts`, `one-off-jobs`, `workspaces`
 *     and every non-orphan row can never be selected.
 *   - `confirm` must equal `DELETE-<classifier_run_id>-<first 12 hex of artifact_sha256>`;
 *     the artifact's sha256 must equal artifact_sha256, and the run must be a
 *     successful main-branch dispatch/schedule of the classifier (validateRunMeta).
 *   - `expected_counts` must name exactly the requested populations and each
 *     artifact orphan count must equal it (the list can neither grow nor shrink).
 *   - A row is deleted only if the live classifier (imported from
 *     orphan-classify.mjs, not re-implemented) still calls the same-named,
 *     same-resourceId resource `orphan`. Anything else is SKIPPED with a reason.
 *   - 0 Cosmos items/workspaces aborts everything (wrong/empty database).
 *
 * Env: CLASSIFIER_RUN_ID, ARTIFACT_SHA256, RUN_META_FILE (the gh api run JSON), POPULATIONS, EXPECTED_COUNTS, CONFIRM, ARTIFACT_DIR
 *      (dir holding orphan-classification.json), LOOM_SUBSCRIPTIONS? (blank = the
 *      artifact's meta.subs; any other set aborts, #5629),
 *      LOOM_COSMOS_ACCOUNT? (blank = resolved from the loom-console app env), LOOM_COSMOS_DATABASE?, MIN_AGE_DAYS?, CONCURRENCY?
 *      (default 8), OUT_DIR (default temp/orphan-delete), GITHUB_STEP_SUMMARY?.
 * Exit: 0 every selected row deleted-or-skipped and read back absent; 1 abort,
 *       any failed row, or any still-present row.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  Abort, collect, classifyAll, assertLiveStateNonEmpty, realAz, realCosmosQuery,
} from './orphan-classify.mjs';

export const ALLOWED_POPULATIONS = ['asa-jobs', 'uat-logic-apps', 'loom-app-containers'];
export const REFUSED_POPULATIONS = ['uat-storage-accounts', 'one-off-jobs', 'workspaces'];

/** resource-type segment each population's resourceId must contain (lowercased compare). */
const TYPE_SEGMENT = {
  'asa-jobs': '/providers/microsoft.streamanalytics/streamingjobs/',
  'uat-logic-apps': '/providers/microsoft.logic/workflows/',
  'loom-app-containers': '/providers/microsoft.app/containerapps/',
};
/** key on collect()'s result holding each population's live ARM listing. */
const LIVE_KEY = { 'asa-jobs': 'asaJobs', 'uat-logic-apps': 'logicApps', 'loom-app-containers': 'apps' };

const TRANSIENT_RE = /\b(429|500|502|503|504)\b|TooManyRequests|throttl|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|temporarily unavailable|ServerBusy|InternalServerError/i;
// ARM's absent codes only. A bare `NotFound` (e.g. inside an AuthorizationFailed message) must NOT match.
const ABSENT_RE = /\b(?:ResourceNotFound|ResourceGroupNotFound)\b|\(404\)|\bHTTP 404\b|\bStatus(?:Code)?[: =]+404\b/i;
export const CLASSIFIER_WORKFLOW_PATH = '.github/workflows/orphan-classify-commercial.yml';
export const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

/** Provenance of the classifier run: the right workflow, succeeded, on main, dispatched or scheduled. */
export function validateRunMeta(meta) {
  if (!meta || typeof meta !== 'object') throw new Abort('classifier run metadata is missing or not an object; provenance unverified, nothing was deleted.');
  const checks = [
    ['path', meta.path === CLASSIFIER_WORKFLOW_PATH, CLASSIFIER_WORKFLOW_PATH],
    ['conclusion', meta.conclusion === 'success', 'success'],
    ['head_branch', meta.head_branch === 'main', 'main'],
    ['event', meta.event === 'workflow_dispatch' || meta.event === 'schedule', 'workflow_dispatch or schedule'],
  ];
  for (const [field, ok, want] of checks) {
    if (!ok) throw new Abort(`classifier run provenance FAILED on field "${field}": got ${JSON.stringify(meta[field] ?? null)}, required ${want}. Nothing was deleted.`);
  }
}
const lc = (s) => String(s ?? '').toLowerCase();

// ---- input validation ------------------------------------------------------

export function parseInputs(env) {
  const runId = (env.CLASSIFIER_RUN_ID || '').trim();
  if (!/^\d+$/.test(runId)) throw new Abort(`classifier_run_id ${JSON.stringify(env.CLASSIFIER_RUN_ID ?? '')} is not a numeric run id.`);
  const sha = (env.ARTIFACT_SHA256 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Abort(`artifact_sha256 ${JSON.stringify(env.ARTIFACT_SHA256 ?? '')} is not 64 hex characters.`);
  const expectedConfirm = `DELETE-${runId}-${sha.slice(0, 12)}`;
  if ((env.CONFIRM ?? '') !== expectedConfirm) throw new Abort(`confirm does not equal "${expectedConfirm}" exactly. Nothing was read or deleted.`);
  const pops = (env.POPULATIONS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (pops.length === 0) throw new Abort('populations is empty: nothing to delete.');
  if (new Set(pops).size !== pops.length) throw new Abort(`populations lists a value twice: ${pops.join(',')}`);
  for (const p of pops) {
    if (!ALLOWED_POPULATIONS.includes(p)) {
      throw new Abort(`population "${p}" is REFUSED${REFUSED_POPULATIONS.includes(p) ? ' (excluded from the operator approval; hard-coded)' : ''}. Allowed: ${ALLOWED_POPULATIONS.join(', ')}.`);
    }
  }
  const expected = {};
  for (const part of (env.EXPECTED_COUNTS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z0-9-]+)=(\d+)$/.exec(part);
    if (!m) throw new Abort(`expected_counts entry ${JSON.stringify(part)} is not <population>=<integer>.`);
    if (m[1] in expected) throw new Abort(`expected_counts names ${m[1]} twice.`);
    expected[m[1]] = Number(m[2]);
  }
  const missing = pops.filter((p) => !(p in expected));
  const extra = Object.keys(expected).filter((p) => !pops.includes(p));
  if (missing.length || extra.length) throw new Abort(`expected_counts must name exactly the requested populations; missing [${missing.join(',')}], not requested [${extra.join(',')}].`);
  const conc = Number(env.CONCURRENCY || 8);
  if (!Number.isInteger(conc) || conc < 1 || conc > 16) throw new Abort(`CONCURRENCY=${JSON.stringify(env.CONCURRENCY)} must be an integer 1..16.`);
  return { runId, sha, pops, expected, concurrency: conc };
}

/** Select orphan rows of the allowed populations; abort unless each count equals the approved one. */
export function selectApproved(artifact, pops, expected) {
  if (!artifact || !Array.isArray(artifact.rows)) throw new Abort('artifact has no rows[] array: not an orphan-classification.json.');
  const selected = artifact.rows.filter((r) => pops.includes(r.population) && r.class === 'orphan');
  for (const p of pops) {
    const n = selected.filter((r) => r.population === p).length;
    if (n !== expected[p]) throw new Abort(`${p}: artifact has ${n} orphan rows but expected_counts says ${expected[p]}. The approved list must neither grow nor shrink; nothing was deleted.`);
  }
  for (const r of selected) {
    if (typeof r.resourceId !== 'string' || !lc(r.resourceId).includes(TYPE_SEGMENT[r.population])) {
      throw new Abort(`${r.population}: row "${r.name}" has resourceId ${JSON.stringify(r.resourceId)} which is not a ${TYPE_SEGMENT[r.population]} id; nothing was deleted.`);
    }
  }
  return selected;
}

/** Live re-verification: the SAME classifier, run against fresh Cosmos + ARM state. */
export function reverify(selected, livePop, now, minAgeDays) {
  const live = classifyAll(livePop, now, minAgeDays);
  const byKey = new Map(live.rows.map((r) => [`${r.population}\u0000${lc(r.name)}`, r]));
  const toDelete = [];
  const skipped = [];
  for (const r of selected) {
    const l = byKey.get(`${r.population}\u0000${lc(r.name)}`);
    if (!l) { skipped.push({ ...r, reason: 'no longer present in the live ARM listing' }); continue; }
    if (lc(l.resourceId) !== lc(r.resourceId)) { skipped.push({ ...r, reason: `resourceId changed (live ${l.resourceId})` }); continue; }
    if (l.class !== 'orphan') { skipped.push({ ...r, reason: `live classification is ${l.class}, not orphan: ${l.evidence}` }); continue; }
    toDelete.push(r);
  }
  return { toDelete, skipped };
}

// ---- deletion --------------------------------------------------------------

export function deleteArgs(row) {
  return row.population === 'loom-app-containers'
    ? ['containerapp', 'delete', '--ids', row.resourceId, '--yes']
    : ['resource', 'delete', '--ids', row.resourceId];
}

export function realAzAsync() {
  return (args) => new Promise((resolve, reject) => {
    execFile(process.env.AZ_BIN || 'az', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || err.message).trim()), { stderr: String(stderr || err.message).trim() }));
      else resolve(stdout);
    });
  });
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Bounded retry on transient errors only; exhaustion FAILS (R6). */
export async function deleteOne(row, azAsync, sleep = realSleep, maxAttempts = 4) {
  let last = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await azAsync(deleteArgs(row));
      return { ...row, result: 'deleted', attempts: attempt };
    } catch (e) {
      last = String(e.stderr || e.message || e).trim();
      if (ABSENT_RE.test(last)) return { ...row, result: 'skipped', reason: `already absent at delete time: ${last.slice(-300)}`, attempts: attempt };
      if (!TRANSIENT_RE.test(last)) return { ...row, result: 'failed', error: last.slice(-600), attempts: attempt };
      if (attempt < maxAttempts) await sleep(Math.min(30_000, 2000 * 2 ** (attempt - 1)));
    }
  }
  return { ...row, result: 'failed', error: `transient error persisted over ${maxAttempts} attempts: ${last.slice(-500)}`, attempts: maxAttempts };
}

export async function deleteAll(rows, azAsync, concurrency, sleep) {
  const out = new Array(rows.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= rows.length) return;
      out[i] = await deleteOne(rows[i], azAsync, sleep);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
  return out;
}

/** Re-list each touched population; every row reported deleted must be gone. */
export async function readBack(deleted, pops, { az, subs, cosmosPick, cachedCosmos }) {
  const pop = await collect({ az, subs, cosmosPick, cosmosQuery: async () => cachedCosmos });
  const present = new Set();
  for (const p of pops) for (const r of pop[LIVE_KEY[p]]) present.add(lc(r.id));
  return deleted.filter((r) => present.has(lc(r.resourceId)));
}

// ---- orchestration ---------------------------------------------------------

export function renderSummary(res) {
  const L = ['# Approved orphan delete (Commercial)', ''];
  L.push(`Classifier run ${res.runId}; populations ${res.populations.join(', ')}.`, '');
  L.push('| selected | deleted | skipped | failed | still present |', '|---:|---:|---:|---:|---:|');
  const c = res.counts;
  L.push(`| ${c.selected} | ${c.deleted} | ${c.skipped} | ${c.failed} | ${c.stillPresent} |`, '');
  for (const [title, rs, f] of [
    ['skipped', res.skipped, (r) => `${r.population} ${r.name}: ${r.reason}`],
    ['failed', res.failed, (r) => `${r.population} ${r.name}: ${r.error}`],
    ['still present after delete (read-back)', res.stillPresent, (r) => `${r.population} ${r.name} (${r.resourceId})`],
  ]) {
    if (rs.length === 0) continue;
    L.push(`## ${title} (${rs.length})`, '');
    for (const r of rs.slice(0, 100)) L.push(`- ${f(r)}`);
    if (rs.length > 100) L.push(`- ... ${rs.length - 100} more in the JSON artifact`);
    L.push('');
  }
  return L.join('\n');
}

const parseSubs = (s) => [...new Set(String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean))];

/**
 * Delete scope must equal classification scope (#5629). Blank explicit input = the
 * classifier artifact's meta.subs. An explicit list that is not the same SET aborts: a
 * narrower one skips approved rows, a wider one re-verifies in a scope nobody classified.
 * Ids are not printed (public Actions log); only the counts and how many differ.
 */
export function resolveDeleteScope(artifact, explicitRaw) {
  const metaSubs = parseSubs(Array.isArray(artifact?.meta?.subs) ? artifact.meta.subs.join(',') : '');
  if (metaSubs.length === 0) throw new Abort('the classifier artifact has no meta.subs, so its classification scope is unknown; nothing was deleted.');
  const explicit = parseSubs(explicitRaw);
  if (explicit.length === 0) return metaSubs;
  const onlyExplicit = explicit.filter((s) => !metaSubs.includes(s)).length;
  const onlyMeta = metaSubs.filter((s) => !explicit.includes(s)).length;
  if (onlyExplicit || onlyMeta) {
    throw new Abort(`the subscriptions input (${explicit.length} subscription(s)) differs from the classifier's meta.subs (${metaSubs.length} subscription(s)): ${onlyExplicit} only in the input, ${onlyMeta} only in meta.subs. Delete scope must equal classification scope. Leave the input blank to use meta.subs. Nothing was deleted.`);
  }
  return metaSubs;
}

export async function run({ env = process.env, az = realAz(), azAsync = realAzAsync(), now = Date.now(), cosmosQuery, sleep } = {}) {
  const inputs = parseInputs(env); // confirm / populations / counts validated BEFORE any read
  const artifactPath = `${env.ARTIFACT_DIR || 'temp/orphan-approved-in'}/orphan-classification.json`;
  let meta;
  const metaPath = env.RUN_META_FILE || 'temp/orphan-approved-in/run-meta.json';
  try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch (e) { throw new Abort(`cannot read the classifier run metadata ${metaPath}: ${e.message}; provenance unverified.`); }
  validateRunMeta(meta);
  let raw;
  try { raw = readFileSync(artifactPath); } catch (e) { throw new Abort(`cannot read ${artifactPath}: ${e.message}`); }
  const actual = sha256Hex(raw);
  if (actual !== inputs.sha) throw new Abort(`orphan-classification.json sha256 is ${actual} but artifact_sha256 says ${inputs.sha}. The artifact is not the one the operator approved; nothing was deleted.`);
  let artifact;
  try { artifact = JSON.parse(raw.toString('utf8')); } catch (e) { throw new Abort(`cannot parse ${artifactPath}: ${e.message}`); }
  const selected = selectApproved(artifact, inputs.pops, inputs.expected);

  const subs = resolveDeleteScope(artifact, env.LOOM_SUBSCRIPTIONS);
  const minAgeDays = Number(env.MIN_AGE_DAYS || 7);
  const db = env.LOOM_COSMOS_DATABASE || 'loom';
  const cosmosPick = env.LOOM_COSMOS_ACCOUNT || '';
  const livePop = await collect({ az, subs, cosmosPick, cosmosQuery: cosmosQuery ?? realCosmosQuery(az, db) });
  assertLiveStateNonEmpty(livePop, db);

  const { toDelete, skipped } = reverify(selected, livePop, now, minAgeDays);
  const results = await deleteAll(toDelete, azAsync, inputs.concurrency, sleep);
  const deleted = results.filter((r) => r.result === 'deleted');
  const failed = results.filter((r) => r.result === 'failed');
  const skippedAll = [...skipped, ...results.filter((r) => r.result === 'skipped')];

  let stillPresent = [];
  if (deleted.length > 0) {
    stillPresent = await readBack(deleted, inputs.pops, { az, subs, cosmosPick, cachedCosmos: { items: livePop.items, workspaces: livePop.workspaces, cosmosAccount: livePop.cosmosAccount } });
  }
  const counts = { selected: selected.length, deleted: deleted.length, skipped: skippedAll.length, failed: failed.length, stillPresent: stillPresent.length };
  if (counts.deleted + counts.skipped + counts.failed !== counts.selected) {
    throw new Abort(`accounting broke: deleted(${counts.deleted}) + skipped(${counts.skipped}) + failed(${counts.failed}) != selected(${counts.selected}).`);
  }
  return { runId: inputs.runId, populations: inputs.pops, counts, deleted, skipped: skippedAll, failed, stillPresent, generatedAt: new Date(now).toISOString() };
}

export async function main(env = process.env, io = {}) {
  const out = env.OUT_DIR || 'temp/orphan-delete';
  try {
    const res = await run({ env, ...io });
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/orphan-delete-result.json`, JSON.stringify(res, null, 2));
    const md = renderSummary(res);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
    console.log(md.split('\n').slice(0, 12).join('\n'));
    if (res.counts.failed > 0 || res.counts.stillPresent > 0) {
      console.error(`::error::orphan delete FAILED: ${res.counts.failed} failed, ${res.counts.stillPresent} still present after delete.`);
      return 1;
    }
    return 0;
  } catch (e) {
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/orphan-delete-result.json`, JSON.stringify({ aborted: true, error: e && e.message ? e.message : String(e) }, null, 2));
    if (e instanceof Abort) { console.error(`::error::orphan delete ABORTED: ${e.message}`); return 1; }
    console.error(`::error::orphan delete crashed: ${e && e.stack ? e.stack : e}`);
    return 1;
  }
}

/** `--validate-run`: provenance check only (used by the workflow BEFORE any artifact is downloaded). */
export function validateRunFile(path) {
  try {
    validateRunMeta(JSON.parse(readFileSync(path, 'utf8')));
    return 0;
  } catch (e) {
    console.error(`::error::orphan delete ABORTED: ${e instanceof Abort ? e.message : `cannot validate run metadata ${path}: ${e.message}`}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(process.argv[2] === '--validate-run' ? validateRunFile(process.argv[3]) : await main());
}
