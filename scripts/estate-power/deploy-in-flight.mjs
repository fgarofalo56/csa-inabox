/**
 * deploy-in-flight.mjs - is a deploy, roll or image-build workflow for this boundary
 * queued or running right now? (#5779)
 *
 * Measured 2026-12-16: estate-idle-autopause run 49708347771 paused Commercial at
 * 03:14Z while deploy-fiab-commercial run 49703152891 was in Provision. The idle
 * policy counted console activity and pipeline runs, not a running deploy, and a
 * resume plus a full deploy (~1 h 40 min) outlasts a 1-hour idle window. Provision
 * then failed on the ADX cluster, Weave PostgreSQL and Analysis Services the pause
 * had just stopped.
 *
 * WHICH WORKFLOWS. Derived at run time from .github/workflows/*.yml, not from a
 * hand-kept list, so a new lane is covered the day it merges. A file is a lane
 * for a boundary when its NON-COMMENT text both
 *   - mutates the estate (MUTATION below: az deployment ... create, az containerapp
 *     update/create/up/revision restart/job update, az acr build, az acr task run,
 *     docker push, azure/arm-deploy), directly or in a scripts/**.sh it names, and
 *   - logs in to that boundary: GCC-High = `AzureUSGovernment` or `secrets.AZURE_GOV_*`;
 *     Commercial = `secrets.AZURE_CLIENT_ID`.
 * A file carrying both markers counts for both. GCC lanes (`AZURE_GCC_*`, a separate
 * tenant this lane never pauses) match neither. The IL5 lane logs in with the Gov
 * markers, so it counts for GCC-High: over-matching costs a deferred pause, never a
 * pause under a deploy.
 *
 * FAIL CLOSED. Any read that fails (no token, an HTTP error, a malformed body, more
 * pages than MAX_PAGES, zero lanes derived) is {ok:false, reason}; the idle policy
 * turns that into a skip. A failed read is never "no deploy running".
 *
 * NOT COUNTED: status `waiting` (a run parked on an environment approval). A Gov run
 * can sit there for days (the deploy-fiab-gcch note in estate-idle-autopause.yml);
 * counting it would keep the estate up, billing, until someone noticed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WORKFLOWS_DIR = '.github/workflows';
/** The run statuses that mean "this deploy is, or is about to be, touching the estate". */
export const IN_FLIGHT_STATUSES = Object.freeze(['in_progress', 'queued']);
export const MAX_PAGES = 5;
const PER_PAGE = 100;

export const MUTATION = /\baz\s+deployment\s+(?:sub|group|mg|tenant)\s+create\b|\baz\s+containerapp\s+(?:update|create|up)\b|\baz\s+containerapp\s+revision\s+restart\b|\baz\s+containerapp\s+job\s+(?:update|create)\b|\baz\s+acr\s+build\b|\baz\s+acr\s+task\s+run\b|\bdocker\s+push\b|\bazure\/arm-deploy@/i;
export const BOUNDARY_MARKERS = Object.freeze({
  'GCC-High': /AzureUSGovernment|secrets\.AZURE_GOV_/,
  Commercial: /secrets\.AZURE_CLIENT_ID\b/,
});

const SCRIPT_REF = /scripts\/[\w./-]+\.sh\b/g;
const stripComments = (t) => String(t ?? '').split(/\r?\n/).filter((l) => !l.trimStart().startsWith('#')).join('\n');

/**
 * PURE (given readScript). Which boundaries does this workflow file deploy, roll or
 * build into? Comment lines are ignored. A workflow that delegates the mutation to a
 * `scripts/**.sh` it names (deploy-loom-uat.yml -> deploy-loom-uat-job.sh) counts as
 * mutating when that script's non-comment text matches MUTATION: one level, no deeper.
 * An unreadable referenced script counts as mutating (unknown is never idle).
 */
export function classifyWorkflow(text, readScript = null) {
  const code = stripComments(text);
  const boundaries = Object.entries(BOUNDARY_MARKERS).filter(([, re]) => re.test(code)).map(([b]) => b);
  if (boundaries.length === 0) return [];
  if (MUTATION.test(code)) return boundaries;
  if (!readScript) return [];
  for (const ref of new Set(code.match(SCRIPT_REF) ?? [])) {
    let body;
    try { body = readScript(ref); } catch { return boundaries; }
    if (MUTATION.test(stripComments(body))) return boundaries;
  }
  return [];
}

/**
 * The workflow files (basenames) that are deploy/roll/build lanes for `boundary`.
 * @returns {{ok:true, files:string[]} | {ok:false, reason:string}}
 */
export function deployLanesFor(boundary, { root = REPO_ROOT, readdir = fs.readdirSync, readFile = fs.readFileSync } = {}) {
  if (!Object.hasOwn(BOUNDARY_MARKERS, boundary)) return { ok: false, reason: `unknown boundary '${boundary}'` };
  const dir = path.join(root, WORKFLOWS_DIR);
  let names;
  try {
    names = readdir(dir).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch (e) {
    return { ok: false, reason: `could not list ${WORKFLOWS_DIR}: ${String(e?.message ?? e).slice(0, 200)}` };
  }
  const files = [];
  for (const n of names) {
    let text;
    try {
      text = readFile(path.join(dir, n), 'utf8');
    } catch (e) {
      return { ok: false, reason: `could not read ${WORKFLOWS_DIR}/${n}: ${String(e?.message ?? e).slice(0, 200)}` };
    }
    if (classifyWorkflow(text, (ref) => readFile(path.join(root, ref), 'utf8')).includes(boundary)) files.push(n);
  }
  // Positive control: every supported boundary has deploy lanes in this repo. Zero means
  // the derivation went blind (moved dir, renamed secrets), not that nothing can deploy.
  if (files.length === 0) return { ok: false, reason: `no deploy/roll/build workflow was derived for ${boundary} from ${WORKFLOWS_DIR}; the derivation is blind, not the boundary idle` };
  return { ok: true, files };
}

const laneOf = (run) => path.posix.basename(String(run?.path ?? '').split('@')[0]);

/**
 * Queued or in-progress runs of `lanes` in this repository.
 * @returns {Promise<{ok:true, runs:Array<{id:number, workflow:string, status:string}>} | {ok:false, reason:string}>}
 */
export async function readDeploysInFlight({ lanes, env = process.env, fetchFn = globalThis.fetch }) {
  if (!Array.isArray(lanes) || lanes.length === 0) return { ok: false, reason: 'no deploy lanes were established for this boundary' };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token) return { ok: false, reason: 'GITHUB_TOKEN is not set, so workflow runs cannot be listed' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo ?? ''))) return { ok: false, reason: 'GITHUB_REPOSITORY is not set to owner/repo' };
  const api = String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const wanted = new Set(lanes);
  const runs = [];
  for (const status of IN_FLIGHT_STATUSES) {
    let seen = 0;
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES) return { ok: false, reason: `more than ${MAX_PAGES * PER_PAGE} ${status} workflow runs; refusing to call a partial listing "no deploy running"` };
      const url = `${api}/repos/${repo}/actions/runs?status=${status}&per_page=${PER_PAGE}&page=${page}`;
      let res;
      try {
        res = await fetchFn(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
      } catch (e) {
        return { ok: false, reason: `listing ${status} workflow runs failed before a response: ${String(e?.message ?? e).slice(0, 200)}` };
      }
      if (!res.ok) {
        let body = '';
        try { body = (await res.text()).slice(0, 200); } catch { /* the status is the finding */ }
        return { ok: false, reason: `listing ${status} workflow runs returned HTTP ${res.status}${body ? `: ${body}` : ''}` };
      }
      let json;
      try { json = await res.json(); } catch { return { ok: false, reason: `listing ${status} workflow runs did not return JSON` }; }
      if (!Array.isArray(json?.workflow_runs) || !Number.isFinite(json?.total_count)) {
        return { ok: false, reason: `listing ${status} workflow runs returned no workflow_runs array / total_count` };
      }
      for (const r of json.workflow_runs) {
        if (wanted.has(laneOf(r))) runs.push({ id: r.id, workflow: laneOf(r), status: String(r.status ?? status) });
      }
      seen += json.workflow_runs.length;
      if (json.workflow_runs.length === 0 || seen >= json.total_count) break;
    }
  }
  return { ok: true, runs };
}
