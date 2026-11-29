#!/usr/bin/env node
/**
 * resolve-bootstrap-admin-oid.mjs — PRODUCE the sovereign console's bootstrap
 * tenant-admin OID instead of asking a human to type it (refs #5533).
 *
 * WHY THIS EXISTS
 * ---------------
 * apps/fiab-console/lib/auth/feature-gate.ts `isTenantAdmin()` has two arms:
 * the admin GROUP (matched against `session.claims.groups`) and the bootstrap
 * OID (`session.claims.oid === LOOM_TENANT_ADMIN_OID`). The group arm never
 * fires for a minted automation session (no `groups` claim) and, per #3175, not
 * for a real sign-in either. So the OID is the ONLY working arm.
 *
 * deploy-fiab-commercial.yml binds it (`--parameters loomTenantAdminOid=` from
 * the tenant_admin_oid input or the FIAB_TENANT_ADMIN_OID repo variable). The
 * sovereign lanes (deploy-fiab-gcch / -il5 / -gcc) bound ONLY the group, and
 * since #3109 admin-plane/main.bicep binds nothing when a service principal
 * deploys. Every Gov apply therefore re-rendered loom-console with
 * LOOM_TENANT_ADMIN_OID EMPTY — gov-gates and gov-bff-verify were red 48/48
 * from 2026-11-07 on that exact message (#5533). A cloud-parity gap.
 *
 * Commercial's repo variable is a Commercial-tenant user oid; it matches nobody
 * in the Gov tenant, so it cannot simply be reused. This resolver produces a
 * boundary-correct value, in priority order:
 *
 *   1. EXPLICIT   — the lane's tenant_admin_oid dispatch input.
 *   2. REPO VAR   — the boundary's own repo variable (FIAB_GOV_TENANT_ADMIN_OID
 *                   for GCC-High/IL5, FIAB_GCC_TENANT_ADMIN_OID for GCC). Intent
 *                   outranks the estate, exactly as Commercial orders them.
 *   3. CARRIED    — the value the LIVE loom-console already runs with. A
 *                   redeploy must never strip a working binding (the ACA
 *                   template rewrite drops every env var it does not declare).
 *   4. DERIVED    — a USER member of the boundary's admin GROUP, read from
 *                   Microsoft Graph through the ACTIVE cloud's endpoint
 *                   (`az cloud show` -> endpoints.microsoftGraphResourceId, the
 *                   same resolver bootstrap-admin-principal.mjs uses). The group
 *                   is the operator's stated set of admins, so binding one of
 *                   its human members grants nobody anything the group did not
 *                   already intend. Members are sorted and the lowest object id
 *                   is taken, so the choice is DETERMINISTIC and, once bound,
 *                   tier 3 carries it forever after. The count is disclosed.
 *
 * WHAT IT REFUSES TO GUESS (deploy-integrity R6/R7)
 * ------------------------------------------------
 *  - A read that did not complete (denied / transient / unclassified) is
 *    UNKNOWN, never "absent": a failed console read could be hiding a live
 *    binding this apply would overwrite, and a failed Graph read has not
 *    established that the group has no users. Both exit 1 with the remediation.
 *  - An explicit or repo-variable value that is not a single real GUID exits 1.
 *  - It NEVER falls back to the deploy identity's own object id — that is the
 *    #3109 dead binding (a service principal cannot sign in).
 *  - A group with genuinely ZERO user members, or no group at all, yields an
 *    EMPTY value with a ::warning:: — the same group-only state Commercial
 *    accepts — and bootstrap-admin-principal.mjs, which runs next, decides.
 *
 * Usage (CI):
 *   EXPLICIT_OID=… REPO_VAR_OID=… REPO_VAR_NAME=FIAB_GOV_TENANT_ADMIN_OID \
 *   ADMIN_GROUP_ID=… CONSOLE_RG=rg-csa-loom-admin-<region> [CONSOLE_APP=loom-console] \
 *   [CONSOLE_SUBSCRIPTION=…] [DEPLOY_APPS_ENABLED=true|false] \
 *   node scripts/ci/resolve-bootstrap-admin-oid.mjs
 *
 * Writes LOOM_TENANT_ADMIN_OID to $GITHUB_ENV (the bicepparam files also read
 * it with readEnvironmentVariable) and tenant_admin_oid / tenant_admin_oid_source
 * to $GITHUB_OUTPUT.
 *
 * Tests: node --test scripts/ci/__tests__/resolve-bootstrap-admin-oid.test.mjs
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { redact } from './_azure-redact.mjs';
import { graphBase } from './bootstrap-admin-principal.mjs';
import { validateCandidate, classifyAzFailure, pickBinding, idHint, BINDING_VAR } from './resolve-automation-oid.mjs';

/** Graph pages followed before refusing — a cap, so a cyclic nextLink cannot spin. */
export const MAX_GRAPH_PAGES = 20;

const IS_WIN = process.platform === 'win32';
const AZ_BIN = IS_WIN ? 'az.cmd' : 'az';
const quoteWin = (a) => `"${String(a).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Default process runner — same {code, stdout, stderr} shape as bootstrap-admin-principal.mjs. */
function runAz(args) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 };
  try {
    const stdout = IS_WIN
      ? execFileSync(AZ_BIN, args.map(quoteWin), { ...opts, shell: true })
      : execFileSync(AZ_BIN, args, opts);
    return { code: 0, stdout: String(stdout).replace(/\r/g, ''), stderr: '' };
  } catch (e) {
    if (e.code === 'ENOENT') return { code: 127, stdout: '', stderr: 'az: command not found' };
    return { code: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? e.message ?? '') };
  }
}

/** Bounded retry of transient failures only; fails closed on exhaustion (R6). */
function withRetry(exec, args, { attempts = 3, sleep = defaultSleep } = {}) {
  let r = { code: 1, stdout: '', stderr: '' };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    r = exec(args);
    if (r.code === 0 || classifyAzFailure(r.stderr) !== 'transient' || attempt === attempts) return r;
    sleep(attempt);
  }
  /* c8 ignore next */
  return r;
}

function defaultSleep(attempt) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * attempt);
}

/**
 * Read LOOM_TENANT_ADMIN_OID off the live console. Returns pickBinding's
 * statuses (resolved | empty | absent | secretref) or a failure status
 * (app-not-found | denied | transient | unknown).
 */
export function readLiveBinding({ app, rg, sub, exec = runAz, sleep }) {
  const subArgs = sub ? ['--subscription', sub] : [];
  const r = withRetry(
    exec,
    ['containerapp', 'show', '-n', app, '-g', rg, ...subArgs, '--query', 'properties.template.containers[].env', '-o', 'json'],
    { sleep },
  );
  if (r.code !== 0) {
    const status = classifyAzFailure(r.stderr);
    return { status: status === 'notfound' ? 'app-not-found' : status, detail: redact(String(r.stderr)).slice(0, 400) };
  }
  let parsed;
  try {
    parsed = JSON.parse(r.stdout || '[]');
  } catch {
    return { status: 'unknown', detail: 'containerapp show returned a body that is not JSON' };
  }
  return pickBinding(parsed);
}

/**
 * List the USER object ids that are (transitive) members of a group, through
 * the ACTIVE cloud's Graph endpoint. Returns { status:'resolved', ids } or a
 * failure status (notfound | denied | transient | unknown).
 */
export function listGroupUserIds({ groupId, base, exec = runAz, sleep, maxPages = MAX_GRAPH_PAGES }) {
  const ids = [];
  let url = `${base}/v1.0/groups/${groupId}/transitiveMembers/microsoft.graph.user?$select=id&$top=999`;
  for (let page = 0; url; page++) {
    if (page >= maxPages) {
      return { status: 'unknown', detail: `Graph paging did not terminate within ${maxPages} pages` };
    }
    const r = withRetry(exec, ['rest', '--method', 'GET', '--url', url, '-o', 'json'], { sleep });
    if (r.code !== 0) {
      return { status: classifyAzFailure(r.stderr), detail: redact(String(r.stderr)).split('\n').filter(Boolean).slice(-1)[0] || `az exited ${r.code}` };
    }
    let body;
    try {
      body = JSON.parse(r.stdout);
    } catch {
      return { status: 'unknown', detail: 'Graph returned a body that is not JSON' };
    }
    if (!Array.isArray(body?.value)) return { status: 'unknown', detail: 'Graph returned no `value` array' };
    for (const m of body.value) if (m && typeof m.id === 'string') ids.push(m.id.trim());
    url = typeof body['@odata.nextLink'] === 'string' ? body['@odata.nextLink'] : '';
  }
  return { status: 'resolved', ids };
}

/** Deterministic pick: the lowest-sorted valid user object id. */
export function pickGroupMember(ids) {
  const valid = [...new Set((ids || []).map((i) => String(i).toLowerCase()))].filter((i) => validateCandidate(i).ok).sort();
  return valid[0] || '';
}

const UNKNOWN_READ = new Set(['denied', 'transient', 'unknown']);

/**
 * THE DECISION. Pure — every Azure read is done by the caller and handed in.
 *
 * @param {object} a
 * @param {string} [a.explicit]     dispatch input
 * @param {string} [a.repoVar]      the boundary's repo variable
 * @param {string} [a.repoVarName]  its name, for the source/message
 * @param {object} [a.carried]      readLiveBinding() result, or {status:'not-attempted'}
 * @param {object} [a.derived]      { status, ids?, detail? } from listGroupUserIds, or {status:'no-group'}
 * @param {string} [a.groupId]      the admin group id (for messages only)
 * @returns {{ok:boolean, oid:string, source:string, warnings:string[], notices:string[], error?:string}}
 */
export function decideAdminOid({ explicit = '', repoVar = '', repoVarName = 'the repo variable', carried, derived, groupId = '' } = {}) {
  const warnings = [];
  const notices = [];
  const out = (oid, source) => ({ ok: true, oid, source, warnings, notices });
  const refuse = (error) => ({ ok: false, oid: '', source: '', warnings, notices, error });

  for (const [raw, source] of [
    [explicit, 'the tenant_admin_oid dispatch input'],
    [repoVar, `the ${repoVarName} repo variable`],
  ]) {
    if (String(raw ?? '').trim() === '') continue;
    const v = validateCandidate(raw);
    if (!v.ok) {
      return refuse(
        `The bootstrap admin OID supplied by ${source} is unusable: ${v.why}. Supply ONE Entra USER object id from ` +
          'this boundary\'s tenant, or clear it and let the deploy carry/derive the binding.',
      );
    }
    return out(v.value, source);
  }

  const c = carried || { status: 'not-attempted' };
  if (c.status === 'resolved') {
    const v = validateCandidate(c.value);
    if (v.ok) return out(v.value, 'carried from the live loom-console');
    warnings.push(`The live loom-console carries an unusable ${BINDING_VAR} (${v.why}); it is NOT carried forward.`);
  } else if (UNKNOWN_READ.has(c.status)) {
    return refuse(
      `Could not read ${BINDING_VAR} off the live loom-console (${c.status}: ${c.detail || 'no detail'}). That is UNKNOWN, ` +
        'not absent — this apply could overwrite a working binding. Grant the deploy identity Reader on the admin ' +
        'resource group and re-run. Nothing has been submitted to ARM.',
    );
  } else if (c.status === 'secretref') {
    return refuse(
      `${BINDING_VAR} on the live loom-console is a secretRef, and this resolver does not read secrets. The bicep writes ` +
        'it as a plain value; pass tenant_admin_oid explicitly for this run so the binding is known, not guessed.',
    );
  }

  const d = derived || { status: 'no-group' };
  if (d.status === 'no-group') {
    warnings.push('No admin group is bound on this lane, so no OID can be derived. loom-console will render with an EMPTY ' + BINDING_VAR + '.');
    return out('', '');
  }
  if (d.status === 'resolved') {
    const pick = pickGroupMember(d.ids);
    if (!pick) {
      warnings.push(
        `The admin group ${idHint(groupId)} has no USER members, so there is no human to bind as ${BINDING_VAR}. loom-console ` +
          'will render group-only, and no session can pass isTenantAdmin (#3175). Add a user to the admin group, or set ' +
          `the ${repoVarName} repo variable, and re-run.`,
      );
      return out('', '');
    }
    const n = new Set(d.ids.map((i) => String(i).toLowerCase())).size;
    notices.push(
      `Derived ${BINDING_VAR} from the admin group ${idHint(groupId)}: ${n} user member(s); bound the lowest object id ` +
        `(${idHint(pick)}). Later deploys carry it from the live console. Set ${repoVarName} to choose a different admin.`,
    );
    return out(pick, `derived from the admin group's user members (${n})`);
  }
  const remediation =
    d.status === 'denied'
      ? 'Grant the deploy service principal the Microsoft Graph application permission GroupMember.Read.All (or ' +
        'Directory.Read.All / the Directory Readers role) in this tenant, or set the boundary repo variable.'
      : d.status === 'notfound'
        ? 'The admin group id names no group in this tenant. Correct the boundary admin-group secret.'
        : 'Re-run; the Graph read did not complete.';
  return refuse(
    `Could not list the user members of the admin group ${idHint(groupId)} (${d.status}: ${d.detail || 'no detail'}). ` +
      `${d.status === 'notfound' ? '' : 'That is UNKNOWN, not "no users". '}${remediation} Nothing has been submitted to ARM.`,
  );
}

export function main(env = process.env, { exec = runAz, log = console.log, sleep } = {}) {
  const explicit = env.EXPLICIT_OID || '';
  const repoVar = env.REPO_VAR_OID || '';
  const repoVarName = env.REPO_VAR_NAME || 'boundary tenant-admin OID';
  const groupId = String(env.ADMIN_GROUP_ID || '').trim();
  const appsKnownOff = String(env.DEPLOY_APPS_ENABLED ?? '').trim() === 'false';

  let carried = { status: 'not-attempted' };
  let derived = { status: 'no-group' };
  const haveIntent = explicit.trim() !== '' || repoVar.trim() !== '';

  if (!haveIntent && appsKnownOff) {
    log('::notice::[bootstrap-admin-oid] DEPLOY_APPS_ENABLED=false — this run renders no loom-console, so no OID is resolved.');
  } else if (!haveIntent) {
    const rg = String(env.CONSOLE_RG || '').trim();
    if (rg) {
      carried = readLiveBinding({ app: (env.CONSOLE_APP || 'loom-console').trim(), rg, sub: String(env.CONSOLE_SUBSCRIPTION || '').trim(), exec, sleep });
    }
    const carriedOk = carried.status === 'resolved' && validateCandidate(carried.value).ok;
    if (!carriedOk && !UNKNOWN_READ.has(carried.status) && carried.status !== 'secretref' && groupId) {
      const g = graphBase(exec);
      derived = g.ok
        ? listGroupUserIds({ groupId, base: g.base, exec, sleep })
        : { status: 'unknown', detail: `the active cloud's Graph endpoint could not be read (${g.detail})` };
    }
  }

  const verdict = appsKnownOff && !haveIntent ? { ok: true, oid: '', source: '', warnings: [], notices: [] } : decideAdminOid({ explicit, repoVar, repoVarName, carried, derived, groupId });
  for (const n of verdict.notices) log(`::notice::[bootstrap-admin-oid] ${n}`);
  for (const w of verdict.warnings) log(`::warning::[bootstrap-admin-oid] ${w}`);
  if (!verdict.ok) {
    log(`::error title=Bootstrap admin OID (unresolved)::${verdict.error}`);
    return 1;
  }
  if (verdict.oid) log(`::add-mask::${verdict.oid}`);
  if (env.GITHUB_ENV) appendFileSync(env.GITHUB_ENV, `${BINDING_VAR}=${verdict.oid}\n`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `tenant_admin_oid=${verdict.oid}\n`);
    appendFileSync(env.GITHUB_OUTPUT, `tenant_admin_oid_source=${verdict.source}\n`);
  }
  const bound = verdict.oid ? verdict.source + ' (' + idHint(verdict.oid) + ')' : 'EMPTY';
  log(`[bootstrap-admin-oid] ${BINDING_VAR} <- ${bound}`);
  return 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('resolve-bootstrap-admin-oid.mjs');
if (invokedDirectly) process.exit(main());
