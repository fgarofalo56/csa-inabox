/**
 * hourly-compute.mjs - the hourly-billed compute the console's estate pause does not
 * keep down (#5691). Runs on the Actions runner as the deploy service principal,
 * AFTER the console has verified its own pause or resume.
 *
 * MEASURED 2026-12-10 (the reason this exists):
 *   1. Synapse dedicated SQL pool `loompool`. The console pause DOES pause it (it is
 *      in the deploy manifest, pause-orchestrator.ts) and it did: pause 2026-11-29
 *      18:31Z. An operator identity resumed it out of band at 2026-12-01 19:28Z, the
 *      estate stayed PAUSED, and nothing re-paused it until 2026-12-08 05:04Z: the
 *      idle lane skips a PAUSED boundary and pause-reassert.ts re-stops only
 *      PostgreSQL/MySQL. ~$43/day for six days.
 *   2. LHDS stamp AKS (`rg-csa-loom-health-<stamp>-<region>`). Never in the pause
 *      set: stamp resources carry `lhds-stamp`, not `loom-estate-id`, so the
 *      console's tag discovery (pause-tag-discovery.ts) cannot see them.
 *   3. `loom-airflow`. On the console's NEVER_PAUSE_CONTAINER_APPS list
 *      (pause-guards.ts) because nothing woke it; this module is what wakes it.
 *
 * WHAT IT DOES, per action:
 *   pause   SQL pool(s) the console names -> Paused; every stamp AKS -> Stopped, THEN its Application Gateway and PostgreSQL;
 *           loom-airflow minReplicas -> 0, VERIFIED by live replicas (a failed revision keeps them up in single mode:
 *           then a native stop, tagged first, #5348; Stopped is a paused state). Also the idle lane's RE-ASSERT under an
 *           already-PAUSED estate (a pool resumed out of band is re-paused).
 *   resume  SQL pool(s) -> Online; the stamp gateway + PostgreSQL -> up (verified) BEFORE every stamp AKS -> Running, then its FHIR Private
 *           Link Service's Front Door connection is VERIFIED Approved (approved if
 *           Pending) through scripts/csa-loom/approve-pls-private-endpoints.sh, the
 *           same script deploy-health runs; loom-airflow minReplicas -> its bicep value.
 *
 * HONESTY (deploy-integrity R6/R7). Every az call's exit status is captured and its
 * stderr classified (transient / permission / not-found / quota / config / defect).
 * Reads retry transient failures, bounded. A mutation is retried only when the
 * service said it did not process it (429/503). Every target state is READ BACK; a
 * budget that runs out is "not verified", never success. A discovery that is
 * truncated or unreadable fails the run; it is never read as "nothing to do".
 * `guard()` re-reads the console state before every mutation, so a resume that
 * starts while the idle lane is re-asserting is not undone.
 *
 * PUBLICATION-SINKS: 1
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIELD } from './contract.mjs';
import { defaultSpawn, sanitizeLine } from './token.mjs';

export const SQL_POOL_TYPE = 'microsoft.synapse/workspaces/sqlpools';
export const STAMP_RG_PREFIX = 'rg-csa-loom-health-';
export const STAMP_TAG = 'lhds-stamp';
export const APPGW_TYPE = 'microsoft.network/applicationgateways';
export const PG_TYPE = 'microsoft.dbforpostgresql/flexibleservers';
export const AIRFLOW_APP = 'loom-airflow';
/** platform/fiab/bicep/modules/admin-plane/airflow.bicep `scale.minReplicas` (pinned by test against the source). */
export const AIRFLOW_BICEP_MIN_REPLICAS = 1;
/** afd-fhir.bicep: origin group and origin names of the FHIR Private Link origin. */
export const FHIR_ORIGIN_PATH = 'originGroups/lhds-fhir-pls/origins/lhds-pls-origin';
export const PLS_NAME_PREFIX = 'pls-lhds-';

export const API = Object.freeze({
  sqlPool: '2021-06-01',
  aks: '2024-02-01',
  containerApp: '2024-03-01',
  network: '2023-09-01',
  appGateway: '2024-05-01',
  postgres: '2024-08-01',
  cdn: '2024-02-01',
  graph: '2022-10-01',
});

export const BUDGET = Object.freeze({
  readAttempts: 3,
  mutateAttempts: 3,
  backoffMs: 5000,
  intervalMs: 30000,
  sqlPoolMs: 15 * 60000,
  aksStopMs: 20 * 60000,
  aksStartMs: 25 * 60000,
  appGatewayMs: 15 * 60000,
  pgStopMs: 15 * 60000,
  pgStartMs: 20 * 60000,
  airflowMs: 10 * 60000,
  plsMs: 8 * 60000,
  approveSeconds: 600,
});

const APPROVE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'csa-loom', 'approve-pls-private-endpoints.sh');

// ── power hold ──────────────────────────────────────────────────────────────

/**
 * A bounded POWER HOLD: tag `loom-power-hold=<ISO-8601 UTC expiry>` on a resource
 * keeps this module from pausing / stopping / scaling it in until the expiry. Set by
 * the LHDS lanes that need the stamp up while the admin plane is PAUSED (probes run
 * ~3.5 h), and by an operator for a work session (power-hold.mjs).
 */
export const HOLD_TAG = 'loom-power-hold';
/** A hold may reach at most this far ahead: a forgotten hold cannot keep a cluster up for a week. */
export const HOLD_MAX_MS = 12 * 3600e3;
const HOLD_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?Z$/;

/**
 * PURE. Read a hold tag value at `nowMs`. FAILS TOWARD SAVING MONEY: an absent,
 * unparseable, expired, or over-cap value is NOT a hold (the last two with a reason,
 * the garbage and over-cap ones with a warning).
 * @returns {{held:boolean, until?:string, warning?:string, expired?:boolean}}
 */
export function parseHold(value, nowMs) {
  const v = String(value ?? '').trim();
  if (v === '') return { held: false };
  const m = HOLD_RE.exec(v);
  const t = m ? Date.parse(v) : NaN;
  if (!m || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 16) !== `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`) {
    return { held: false, warning: `${HOLD_TAG}=${JSON.stringify(v.slice(0, 40))} is not an ISO-8601 UTC time (YYYY-MM-DDTHH:MM[:SS]Z); treated as NO hold.` };
  }
  if (t <= nowMs) return { held: false, expired: true };
  if (t - nowMs > HOLD_MAX_MS) {
    return { held: false, warning: `${HOLD_TAG}=${v} is more than ${HOLD_MAX_MS / 3600e3} h ahead (the cap); treated as NO hold. Set holds with scripts/estate-power/power-hold.mjs, which clamps them.` };
  }
  return { held: true, until: new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z') };
}

/** PURE. The expiry a hold of `minutes` gets, clamped to the cap. */
export function holdUntil(minutes, nowMs) {
  const want = Number(minutes);
  if (!Number.isFinite(want) || want <= 0) throw new Error('--minutes must be a positive number');
  const ms = Math.min(want * 60000, HOLD_MAX_MS);
  return { until: new Date(nowMs + ms).toISOString().replace(/\.\d{3}Z$/, 'Z'), clamped: want * 60000 > HOLD_MAX_MS };
}

// ── pure helpers ────────────────────────────────────────────────────────────

/**
 * Classify a failed az call from its stderr. Order matters: a 429 inside a longer
 * message is transient even if the message also says "Bad Request".
 * @returns {'transient'|'permission'|'notfound'|'quota'|'config'|'defect'}
 */
export function classifyAzFailure(stderr) {
  const m = String(stderr ?? '');
  if (/Too Many Requests|\b429\b|Service Unavailable|\b503\b|Bad Gateway|\b502\b|Gateway Time-?out|\b504\b|Internal Server Error|\b500\b|timed out|ECONNRESET|Connection aborted|temporarily unavailable/i.test(m)) return 'transient';
  if (/AuthorizationFailed|Forbidden|\b403\b|Unauthorized|\b401\b|LinkedAuthorizationFailed/i.test(m)) return 'permission';
  if (/ResourceNotFound|ResourceGroupNotFound|Not Found|\b404\b|could not be found|was not found/i.test(m)) return 'notfound';
  if (/QuotaExceeded|SkuNotAvailable|quota/i.test(m)) return 'quota';
  if (/Conflict|\b409\b|OperationNotAllowed|AnotherOperationInProgress|Bad Request|\b400\b|InvalidParameter|InvalidRequest/i.test(m)) return 'config';
  return 'defect';
}

/** A mutation is re-sent only when the service said it did not process it. */
export function mutationRetryable(stderr) {
  return /Too Many Requests|\b429\b|Service Unavailable|\b503\b/i.test(String(stderr ?? ''));
}

export function remediation(kind, what) {
  switch (kind) {
    case 'permission': return `the deploy service principal was refused on ${what}. Grant it Contributor (or the service's operator role) on that resource's resource group, then re-run.`;
    case 'notfound': return `${what} was not found where it was expected. If it was deleted or renamed, redeploy it; nothing was assumed.`;
    case 'quota': return `Azure reported a quota/capacity condition on ${what}. No retry resolves it; free capacity or change the SKU, then re-run.`;
    case 'config': return `Azure rejected the request on ${what} for its current state (another operation may be in flight). Read the message, wait for it to settle, then re-run.`;
    case 'transient': return `${what} did not answer after bounded retries. Re-run; read its activity log if it persists.`;
    default: return `the failure on ${what} is unclassified. Read the message above; nothing was assumed about the cause.`;
  }
}

/** ARM id -> {sub, rg, name}. Null when it is not a resource id. */
export function parseArmId(id) {
  const m = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/.+\/([^/]+)$/i.exec(String(id ?? ''));
  return m ? { sub: m[1], rg: m[2], name: m[3] } : null;
}

/**
 * PURE. The dedicated SQL pool ids the console names in any of the bodies it
 * returns (preview rows, snapshot resources, progress rows). Nothing is
 * hard-coded: if the console's manifest names no pool there is none to act on.
 */
export function sqlPoolIdsFromState(...bodies) {
  const ids = new Map();
  for (const data of bodies) {
    const prev = data?.[FIELD.preview];
    const lists = [prev?.[FIELD.wouldPause], prev?.[FIELD.wouldLeaveRunning], data?.[FIELD.resources], data?.[FIELD.progress]];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const r of list) {
        const id = String(r?.[FIELD.rowResourceId] ?? '');
        if (String(r?.[FIELD.rowType] ?? '').toLowerCase() === SQL_POOL_TYPE && parseArmId(id)) ids.set(id.toLowerCase(), id);
      }
    }
  }
  return [...ids.values()];
}

const tagValue = (tags, key) => {
  if (!tags || typeof tags !== 'object') return '';
  for (const [k, v] of Object.entries(tags)) if (k.toLowerCase() === key) return String(v ?? '').trim();
  return '';
};

/**
 * PURE. Classify Resource Graph rows into the stamp AKS clusters this module acts
 * on and those it deliberately leaves alone. The query already filters; every row
 * is RE-CHECKED so a wrong query cannot widen the set.
 */
export function classifyStampClusters(rows) {
  const act = [];
  const held = [];
  for (const r of rows) {
    const rg = String(r?.resourceGroup ?? '').toLowerCase();
    if (String(r?.type ?? '').toLowerCase() !== 'microsoft.containerservice/managedclusters') continue;
    if (!rg.startsWith(STAMP_RG_PREFIX) || tagValue(r?.tags, STAMP_TAG) === '' || !parseArmId(r?.id)) continue;
    if (tagValue(r.tags, 'loom-estate-pause').toLowerCase() === 'exempt') {
      held.push({ id: r.id, name: r.name, reason: `${r.name} is tagged loom-estate-pause=exempt. Left as is.` });
    } else if (tagValue(r.tags, 'loom-health-tier').toLowerCase() === 'production') {
      held.push({ id: r.id, name: r.name, reason: `${r.name} belongs to a production health stamp (loom-health-tier=production), excluded from estate power (LHDS D18). Left as is.` });
    } else {
      act.push({ id: r.id, name: r.name });
    }
  }
  return { act, held };
}

/**
 * PURE. Classify the stamp's Application Gateways and PostgreSQL flexible servers (the
 * resources that stop and start WITH the stamp AKS). Same stamp re-check as the clusters;
 * `loom-estate-pause=exempt` and a production stamp leave a resource alone. The stamp-level
 * HOLD is not decided here: it lives on the AKS and is read by `runStamp`.
 */
export function classifyStampDependents(rows) {
  const act = [];
  const held = [];
  for (const r of rows) {
    const rg = String(r?.resourceGroup ?? '').toLowerCase();
    const type = String(r?.type ?? '').toLowerCase();
    const kind = type === APPGW_TYPE ? 'appgw' : type === PG_TYPE ? 'postgres' : '';
    if (!kind || !rg.startsWith(STAMP_RG_PREFIX) || tagValue(r?.tags, STAMP_TAG) === '' || !parseArmId(r?.id)) continue;
    const role = String(r?.replicationRole ?? '').toLowerCase();
    const row = { id: r.id, name: r.name, kind, rg, replica: kind === 'postgres' && /replica/.test(role) };
    if (tagValue(r.tags, 'loom-estate-pause').toLowerCase() === 'exempt') {
      held.push({ ...row, reason: `${r.name} is tagged loom-estate-pause=exempt. Left as is.` });
    } else if (tagValue(r.tags, 'loom-health-tier').toLowerCase() === 'production') {
      held.push({ ...row, reason: `${r.name} belongs to a production health stamp (loom-health-tier=production), excluded from estate power (LHDS D18). Left as is.` });
    } else {
      act.push(row);
    }
  }
  return { act, held };
}

export function stampDependentsQuery(rg) {
  return `resources | where type in~ ('${APPGW_TYPE}', '${PG_TYPE}') `
    + `| where resourceGroup startswith '${STAMP_RG_PREFIX}' | where isnotempty(tostring(tags['${STAMP_TAG}'])) `
    + `${rg ? `| where resourceGroup =~ '${rg}' ` : ''}`
    + '| project id, name, type, resourceGroup, subscriptionId, tags, replicationRole = tostring(properties.replicationRole)';
}

export function stampQuery() {
  return "resources | where type =~ 'microsoft.containerservice/managedclusters' "
    + `| where resourceGroup startswith '${STAMP_RG_PREFIX}' | where isnotempty(tostring(tags['${STAMP_TAG}'])) `
    + '| project id, name, type, resourceGroup, subscriptionId, tags';
}

const ESTATE_ID_RE = /^[A-Za-z0-9:._-]{1,200}$/;
export function airflowQuery(estateId) {
  return "resources | where type =~ 'microsoft.app/containerapps' "
    + `| where name =~ '${AIRFLOW_APP}' | where tostring(tags['loom-estate-id']) == '${estateId}' | project id, name, tags`;
}

// ── az transport ────────────────────────────────────────────────────────────

/** One az call, bounded retry. Returns {ok, json} or {ok:false, kind, message}. */
async function azCall(ctx, args, { mutating = false, what }) {
  const max = mutating ? BUDGET.mutateAttempts : BUDGET.readAttempts;
  for (let attempt = 1; ; attempt += 1) {
    const r = ctx.spawn('az', [...args, '--only-show-errors', '--output', 'json']);
    if (!r.error && r.status === 0) {
      const raw = String(r.stdout ?? '').trim();
      if (raw === '') return { ok: true, json: null };
      try { return { ok: true, json: JSON.parse(raw) }; } catch {
        return { ok: false, kind: 'defect', message: `az ${args[0]} on ${what} exited 0 but did not return JSON` };
      }
    }
    const stderr = String(r.stderr ?? r.error ?? '').trim();
    const kind = r.error ? 'defect' : classifyAzFailure(stderr);
    const retry = kind === 'transient' && attempt < max && (!mutating || mutationRetryable(stderr));
    if (retry) { await ctx.sleep(BUDGET.backoffMs * 2 ** (attempt - 1)); continue; }
    return { ok: false, kind, message: `az ${args[0]} on ${what} failed [${kind}] after ${attempt} attempt(s) (exit ${r.status ?? 'none'}): ${stderr.slice(0, 300) || 'no stderr'}` };
  }
}

const restGet = (ctx, url, what) => azCall(ctx, ['rest', '--method', 'get', '--url', url], { what });
const restSend = (ctx, method, url, what, body) => azCall(ctx, ['rest', '--method', method, '--url', url, ...(body ? ['--body', JSON.stringify(body)] : [])], { mutating: true, what });

/** Resource Graph through az rest (no extension needed). Truncation is a failure. */
async function graphQuery(ctx, query, what) {
  const r = await azCall(ctx, ['rest', '--method', 'post', '--url', `/providers/Microsoft.ResourceGraph/resources?api-version=${API.graph}`,
    '--body', JSON.stringify({ query, options: { $top: 1000, resultFormat: 'objectArray' } })], { what });
  if (!r.ok) return r;
  const data = r.json?.data;
  if (!Array.isArray(data)) return { ok: false, kind: 'defect', message: `Resource Graph answered ${what} without a data array, so the set is not established` };
  if (r.json.$skipToken || (Number.isFinite(r.json.totalRecords) && r.json.totalRecords > data.length)) {
    return { ok: false, kind: 'defect', message: `Resource Graph truncated ${what} (${data.length} of ${r.json.totalRecords ?? 'unknown'} rows), so the set is not established` };
  }
  return { ok: true, rows: data };
}

// ── converge: read -> act once -> poll to the target, bounded ───────────────

/**
 * @param {object} p
 *   read(): Promise<{ok, state?, message?, kind?}>  state is a string
 *   target / trigger: states. `transitional`: states worth waiting through.
 *   act(): the mutation, sent at most once when the read shows `trigger`.
 *   alt: an optional SECOND mutation {trigger, verb, verbPast, act} for a state the first cannot fix
 *        (a Container App whose scale-to-zero cannot drain: the native stop). Sent at most once; if the
 *        state persists the budget runs out as "NOT verified", never success.
 *   r.note: replaces the default sentence when a read is already at target (e.g. operator-stopped).
 */
async function converge(ctx, p) {
  const deadline = ctx.now() + p.budgetMs;
  let sent = false;
  let altSent = false;
  let last = '';
  for (;;) {
    const r = await p.read();
    if (!r.ok) return { outcome: 'failed', detail: `${r.message}. REMEDIATION: ${remediation(r.kind, p.label)}` };
    last = r.state;
    if (r.state === p.target) {
      if (r.warn && r.note) ctx.warn(`${p.label}: ${r.note}`);
      return { outcome: sent || altSent ? 'done' : 'already', detail: sent || altSent ? `${p.label} read back ${p.target} after ${[sent && p.verb, altSent && p.alt.verb].filter(Boolean).join(" then ")}.` : (r.note ?? `${p.label} already reads ${p.target}; nothing sent.`) };
    }
    // A power hold only blocks the DOWN direction (pause/stop/scale-in). It is read on
    // EVERY pass, so a hold set while this run waits through Starting is honoured.
    if (p.holdBlocks && !sent && !altSent) {
      const h = parseHold(r.holdTag, ctx.now());
      if (h.warning) ctx.warn(`${p.label}: ${h.warning}`);
      if (h.held) return { outcome: 'held', detail: `${p.label} reads ${r.state}: HOLD until ${h.until} (${HOLD_TAG} tag); not ${p.verbPast}.` };
    }
    if (p.alt && r.state === p.alt.trigger) {
      if (!altSent) {
        if (ctx.dryRun) return { outcome: 'would', detail: `${p.label} reads ${r.state}; would ${p.alt.verb} it (dry run, nothing sent).` };
        const g = await ctx.guard();
        if (!g.ok) return { outcome: g.failed ? 'failed' : 'held', detail: `${p.label} reads ${r.state} and was NOT ${p.alt.verbPast}: ${g.reason}` };
        const a = await p.alt.act();
        if (!a.ok) return { outcome: 'failed', detail: `${a.message}. REMEDIATION: ${remediation(a.kind, p.label)}` };
        altSent = true;
      }
    } else if (r.state === p.trigger && !sent) {
      if (ctx.dryRun) return { outcome: 'would', detail: `${p.label} reads ${r.state}; would ${p.verb} it (dry run, nothing sent).` };
      const g = await ctx.guard();
      if (!g.ok) return { outcome: g.failed ? 'failed' : 'held', detail: `${p.label} reads ${r.state} and was NOT ${p.verbPast}: ${g.reason}` };
      const a = await p.act();
      if (!a.ok) return { outcome: 'failed', detail: `${a.message}. REMEDIATION: ${remediation(a.kind, p.label)}` };
      sent = true;
    } else if (r.state !== p.trigger && !p.transitional.includes(r.state)) {
      return { outcome: 'failed', detail: `${p.label} reads '${r.state}', which is neither ${p.target} nor a state this run waits through; not acted on. Read its activity log.` };
    } else if (ctx.dryRun) {
      return { outcome: 'would', detail: `${p.label} reads ${r.state}; would wait for it to settle (dry run).` };
    }
    if (ctx.now() >= deadline) {
      return { outcome: 'failed', detail: `${p.label} is NOT verified ${p.target} within ${Math.round(p.budgetMs / 60000)} min (last read '${last}'${sent || altSent ? `, ${[sent && p.verb, altSent && p.alt.verb].filter(Boolean).join(" then ")} was accepted` : ''}). REMEDIATION: re-run once it settles; read its activity log if it stays.` };
    }
    await ctx.sleep(BUDGET.intervalMs);
  }
}

// ── per-resource actions ────────────────────────────────────────────────────

function sqlPool(ctx, id, action) {
  const name = parseArmId(id).name;
  const label = `dedicated SQL pool ${name}`;
  const pause = action === 'pause';
  return converge(ctx, {
    label,
    target: pause ? 'Paused' : 'Online',
    trigger: pause ? 'Online' : 'Paused',
    transitional: ['Pausing', 'Resuming', 'Scaling'],
    verb: pause ? 'pause' : 'resume',
    verbPast: pause ? 'paused' : 'resumed',
    budgetMs: BUDGET.sqlPoolMs,
    holdBlocks: pause,
    read: async () => {
      const r = await restGet(ctx, `${id}?api-version=${API.sqlPool}`, label);
      return r.ok ? { ok: true, state: String(r.json?.properties?.status ?? 'Unknown'), holdTag: tagValue(r.json?.tags, HOLD_TAG) } : r;
    },
    act: () => restSend(ctx, 'post', `${id}/${pause ? 'pause' : 'resume'}?api-version=${API.sqlPool}`, label),
  });
}

async function readAks(ctx, id, label) {
  const r = await restGet(ctx, `${id}?api-version=${API.aks}`, label);
  if (!r.ok) return r;
  const prov = String(r.json?.properties?.provisioningState ?? '');
  const power = String(r.json?.properties?.powerState?.code ?? '');
  return { ok: true, state: prov === 'Succeeded' ? power || 'Unknown' : (prov || 'Unknown'), nodeResourceGroup: String(r.json?.properties?.nodeResourceGroup ?? ''), holdTag: tagValue(r.json?.tags, HOLD_TAG) };
}

function aks(ctx, id, action) {
  const name = parseArmId(id).name;
  const label = `AKS cluster ${name}`;
  const stop = action === 'pause';
  return converge(ctx, {
    label,
    target: stop ? 'Stopped' : 'Running',
    trigger: stop ? 'Running' : 'Stopped',
    transitional: ['Stopping', 'Starting', 'Updating', 'Upgrading', 'Scaling', 'Creating'],
    verb: stop ? 'stop' : 'start',
    verbPast: stop ? 'stopped' : 'started',
    budgetMs: stop ? BUDGET.aksStopMs : BUDGET.aksStartMs,
    holdBlocks: stop,
    read: () => readAks(ctx, id, label),
    act: () => restSend(ctx, 'post', `${id}/${stop ? 'stop' : 'start'}?api-version=${API.aks}`, label),
  });
}

/**
 * A stamp Application Gateway or PostgreSQL flexible server, stopped/started WITH the
 * stamp AKS. Target state is read back from ARM, never inferred from the 2xx on the verb.
 *   gateway   properties.operationalState Running|Stopped (provisioningState must be Succeeded)
 *   postgres  properties.state            Ready|Stopped   (Starting/Stopping/Updating are waited through)
 * Neither is ever written to except by stop/start: Learn documents that ANY PUT on a stopped
 * gateway (a tag, a probe) starts it, so no tag is written here.
 */
function stampDependent(ctx, dep, action) {
  const stop = action === 'pause';
  const gw = dep.kind === 'appgw';
  const label = `${gw ? 'Application Gateway' : 'PostgreSQL flexible server'} ${dep.name}`;
  const api = gw ? API.appGateway : API.postgres;
  const up = gw ? 'Running' : 'Ready';
  return converge(ctx, {
    label,
    target: stop ? 'Stopped' : up,
    trigger: stop ? up : 'Stopped',
    transitional: ['Starting', 'Stopping', 'Updating'],
    verb: stop ? 'stop' : 'start',
    verbPast: stop ? 'stopped' : 'started',
    budgetMs: gw ? BUDGET.appGatewayMs : (stop ? BUDGET.pgStopMs : BUDGET.pgStartMs),
    holdBlocks: stop,
    read: async () => {
      const r = await restGet(ctx, `${dep.id}?api-version=${api}`, label);
      if (!r.ok) return r;
      const holdTag = tagValue(r.json?.tags, HOLD_TAG);
      if (gw) {
        const prov = String(r.json?.properties?.provisioningState ?? '');
        return { ok: true, state: prov === 'Succeeded' ? String(r.json?.properties?.operationalState ?? 'Unknown') : (prov || 'Unknown'), holdTag };
      }
      return { ok: true, state: String(r.json?.properties?.state ?? 'Unknown'), holdTag };
    },
    act: () => restSend(ctx, 'post', `${dep.id}/${stop ? 'stop' : 'start'}?api-version=${api}`, label),
  });
}

/** Pause order: gateway, then primaries, then replicas. Resume order: gateway, then replicas, then primaries (Learn: replicas start before the primary). */
export function dependentOrder(act, action) {
  const rank = (d) => (d.kind === 'appgw' ? 0 : (d.replica === (action === 'resume') ? 1 : 2));
  return [...act].sort((a, b) => rank(a) - rank(b));
}

const okOutcome = (o) => o === 'done' || o === 'already' || o === 'would';

/**
 * One stamp (one rg-csa-loom-health-* group): its AKS clusters, gateways and PostgreSQL servers.
 *   pause   AKS first; then gateway and PostgreSQL ONLY when every AKS reads Stopped (or is
 *           already so) and no hold sits on the stamp AKS. A hold on the AKS holds the whole stamp.
 *   resume  PostgreSQL and gateway first, each read back up; then the AKS (and its FHIR Private
 *           Link check). A dependency that is not verified up keeps the AKS from being started.
 * Returns the items in the order they ran.
 */
async function runStamp(ctx, action, stamp) {
  const items = [];
  const push = (kind, name, r) => { items.push({ kind, name, ...r }); return r; };
  const heldAks = stamp.heldAks;
  const deps = dependentOrder(stamp.deps.act, action);
  const skipAll = (reason, outcome) => { for (const d of deps) push(d.kind, d.name, { outcome, detail: `${d.name}: ${reason}` }); };
  for (const d of stamp.deps.held) push(d.kind, d.name, { outcome: 'held', detail: d.reason });

  if (heldAks.length > 0) {
    for (const h of heldAks) push('aks', h.name, { outcome: 'held', detail: h.reason });
    skipAll(`the stamp AKS ${heldAks.map((h) => h.name).join(', ')} is exempt/production and left as is, so the stamp's gateway and PostgreSQL are too.`, 'held');
    return items;
  }

  const runDeps = async () => {
    const results = [];
    for (const d of deps) results.push(push(d.kind, d.name, await stampDependent(ctx, d, action)));
    return results;
  };

  if (action === 'pause') {
    if (stamp.aks.length === 0) {
      // No AKS row: there is no hold to read and no proof the stamp is not mid-deploy. Leave them running.
      skipAll('no stamp AKS was found in this resource group, so there is no hold to read (a greenfield deploy may be in progress); the gateway and PostgreSQL were left running.', 'held');
      return items;
    }
    let blocked = '';
    let blockedOutcome = 'failed';
    for (const c of stamp.aks) {
      const r = push('aks', c.name, await aks(ctx, c.id, action));
      if (r.outcome === 'held') { blocked = `the stamp AKS ${c.name} is held (${HOLD_TAG}); the hold holds the whole stamp.`; blockedOutcome = 'held'; }
      else if (!okOutcome(r.outcome)) { blocked = `the stamp AKS ${c.name} is NOT verified stopped (${r.outcome}), so nothing under it was stopped.`; }
      else if (r.outcome === 'already') {
        const a = await readAks(ctx, c.id, `AKS cluster ${c.name}`);
        if (!a.ok) { blocked = `the hold on ${c.name} could not be read (${a.message}), so the stamp's gateway and PostgreSQL were not stopped.`; }
        else {
          const h = parseHold(a.holdTag, ctx.now());
          if (h.warning) ctx.warn(`${c.name}: ${h.warning}`);
          if (h.held) { blocked = `the stamp AKS ${c.name} carries a hold until ${h.until} (${HOLD_TAG}); the hold holds the whole stamp.`; blockedOutcome = 'held'; }
        }
      }
    }
    if (blocked) skipAll(blocked, blockedOutcome);
    else await runDeps();
    return items;
  }

  const results = await runDeps();
  const failedDep = stamp.depsUnreadable
    ? { detail: 'the stamp gateway and PostgreSQL could not be discovered, so they are not verified up' }
    : results.find((r) => !okOutcome(r.outcome));
  for (const c of stamp.aks) {
    if (failedDep) {
      push('aks', c.name, { outcome: 'failed', detail: `${c.name} was NOT started: a stamp dependency is not verified up (${failedDep.detail}). Starting the cluster against a down database or gateway would only fail its probes later.` });
      continue;
    }
    const r = push('aks', c.name, await aks(ctx, c.id, action));
    if (r.outcome === 'done' || r.outcome === 'already' || (ctx.dryRun && r.outcome === 'would')) {
      push('pls', c.name, await fhirPrivateLink(ctx, c.id));
    }
  }
  return items;
}

/**
 * Bring a whole stamp up (power-hold.mjs --ensure-running): PostgreSQL and gateway first,
 * each read back up, then the AKS. Returns {ok, lines}. A dependency query that fails or a
 * dependency not verified up fails the call: a probe on a half-started stamp would fail late.
 */
export async function bringStampUp(ctx, aksId) {
  const lines = [];
  const rg = parseArmId(aksId)?.rg ?? '';
  let deps = { act: [], held: [] };
  if (rg.toLowerCase().startsWith(STAMP_RG_PREFIX) && /^[A-Za-z0-9._()-]{1,90}$/.test(rg)) {
    const q = await graphQuery(ctx, stampDependentsQuery(rg.toLowerCase()), `the gateway and PostgreSQL of ${rg}`);
    if (!q.ok) { lines.push(`ERROR: ${q.message}. The stamp's gateway and PostgreSQL are NOT verified up; the cluster was not started.`); return { ok: false, lines }; }
    deps = classifyStampDependents(q.rows);
    if (deps.act.length + deps.held.length === 0) lines.push(`0 stamp dependents found in ${rg} (Resource Graph read, not assumed): no gateway or PostgreSQL server to bring up before the cluster.`);
  }
  for (const d of dependentOrder(deps.act, 'resume')) {
    const r = await stampDependent(ctx, d, 'resume');
    lines.push(`${r.outcome.toUpperCase()} - ${r.detail}`);
    if (!okOutcome(r.outcome)) return { ok: false, lines };
  }
  const s = await aks(ctx, aksId, 'resume');
  lines.push(`${s.outcome.toUpperCase()} - ${s.detail}`);
  return { ok: s.outcome === 'done' || s.outcome === 'already', lines };
}

/**
 * After a stamp AKS is Running: its FHIR Private Link Service must carry an
 * Approved Front Door connection. The request message (the only identity the
 * approval binds to) is read from the Front Door origin that targets the service.
 */
async function fhirPrivateLink(ctx, clusterId) {
  const cname = parseArmId(clusterId).name;
  const label = `FHIR Private Link Service of ${cname}`;
  const a = await readAks(ctx, clusterId, `AKS cluster ${cname}`);
  if (!a.ok) return { outcome: 'failed', detail: `${a.message}. REMEDIATION: ${remediation(a.kind, label)}` };
  if (!a.nodeResourceGroup) return { outcome: 'failed', detail: `${cname} reports no nodeResourceGroup, so its Private Link Service cannot be located. Not verified.` };
  const { sub } = parseArmId(clusterId);
  const nodeRg = a.nodeResourceGroup;

  const profiles = await graphQuery(ctx, "resources | where type =~ 'microsoft.cdn/profiles' | where sku.name =~ 'Premium_AzureFrontDoor' | project id, name", 'the Front Door Premium profiles');
  if (!profiles.ok) return { outcome: 'failed', detail: `${profiles.message}. Not verified.` };
  const bindings = [];
  for (const p of profiles.rows) {
    const o = await restGet(ctx, `${p.id}/${FHIR_ORIGIN_PATH}?api-version=${API.cdn}`, `Front Door origin on ${p.name}`);
    if (!o.ok && o.kind === 'notfound') continue;
    if (!o.ok) return { outcome: 'failed', detail: `${o.message}. The Front Door origin that names the request message could not be read, so the connection cannot be verified. REMEDIATION: ${remediation(o.kind, `profile ${p.name}`)}` };
    const spl = o.json?.properties?.sharedPrivateLinkResource;
    const plsId = String(spl?.privateLink?.id ?? '');
    const pid = parseArmId(plsId);
    if (pid && pid.rg.toLowerCase() === nodeRg.toLowerCase()) bindings.push({ plsId, message: String(spl?.requestMessage ?? ''), profile: p.name });
  }

  const deadline = ctx.now() + BUDGET.plsMs;
  let plsList;
  for (;;) {
    const l = await restGet(ctx, `/subscriptions/${sub}/resourceGroups/${nodeRg}/providers/Microsoft.Network/privateLinkServices?api-version=${API.network}`, `Private Link Services in ${nodeRg}`);
    if (!l.ok) return { outcome: 'failed', detail: `${l.message}. Not verified. REMEDIATION: ${remediation(l.kind, nodeRg)}` };
    plsList = (Array.isArray(l.json?.value) ? l.json.value : []).filter((x) => String(x?.name ?? '').toLowerCase().startsWith(PLS_NAME_PREFIX));
    const missing = bindings.filter((b) => !plsList.some((x) => String(x.id).toLowerCase() === b.plsId.toLowerCase() && x?.properties?.provisioningState === 'Succeeded'));
    if (missing.length === 0 || ctx.dryRun) break;
    if (ctx.now() >= deadline) {
      return { outcome: 'failed', detail: `the Front Door origin targets ${missing.map((b) => b.plsId.split('/').pop()).join(', ')}, which is not present and Succeeded in ${nodeRg} within ${Math.round(BUDGET.plsMs / 60000)} min of the start. The AKS cloud provider recreates it from the edge router Service; read that Service's events. Front Door answers 502/504 on the FHIR host until it is back. Not verified.` };
    }
    await ctx.sleep(BUDGET.intervalMs);
  }

  if (bindings.length === 0 && plsList.length === 0) {
    return { outcome: 'not-applicable', detail: `${nodeRg} holds no ${PLS_NAME_PREFIX}* Private Link Service and none of the ${profiles.rows.length} Front Door Premium profile(s) has an FHIR origin targeting it (read, not assumed): this stamp serves FHIR without the Front Door path.` };
  }
  const orphan = plsList.filter((x) => !bindings.some((b) => b.plsId.toLowerCase() === String(x.id).toLowerCase()));
  if (orphan.length > 0) {
    return { outcome: 'failed', detail: `${orphan.map((x) => x.name).join(', ')} in ${nodeRg} has no Front Door origin targeting it, so there is no request message to verify its connection against. Re-run deploy-health (fhir_via_front_door) to recreate the origin. Not verified.` };
  }
  const results = [];
  for (const b of bindings) {
    const pname = b.plsId.split('/').pop();
    if (!b.message) { results.push({ ok: false, text: `the Front Door origin on ${b.profile} carries no request message for ${pname}, so its connection cannot be told from anyone else's. Not verified.` }); continue; }
    if (ctx.dryRun) { results.push({ ok: true, would: true, text: `would verify the Front Door connection on ${pname} is Approved (approve if Pending) - dry run.` }); continue; }
    const g = await ctx.guard();
    if (!g.ok) { results.push({ ok: false, held: !g.failed, text: `${pname} was NOT verified: ${g.reason}` }); continue; }
    const r = ctx.spawn('bash', [ctx.approveScript, '--pls-id', b.plsId, '--request-message', b.message, '--require-one', '--timeout-seconds', String(BUDGET.approveSeconds)]);
    const tail = `${String(r.stderr ?? '')}`.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
    if (!r.error && r.status === 0) results.push({ ok: true, text: `${pname}: the Front Door connection is Approved and no other connection is live (approve-pls-private-endpoints.sh exit 0).` });
    else results.push({ ok: false, text: `${pname}: approve-pls-private-endpoints.sh exit ${r.status ?? 'none'}${r.error ? ` (${r.error})` : ''}: ${tail || 'no stderr'}. The FHIR host through Front Door is NOT verified.` });
  }
  const text = results.map((x) => x.text).join(' ');
  if (results.every((x) => x.would)) return { outcome: 'would', detail: text };
  if (results.some((x) => !x.ok && !x.held)) return { outcome: 'failed', detail: text };
  if (results.some((x) => x.held)) return { outcome: 'held', detail: text };
  return { outcome: 'done', detail: text };
}

/** Tag recording that THIS lane stopped an app (written before the verb; read by resume). Lower-case for tagValue. */
export const STOPPED_TAG = 'loom-estate-stopped-at';
const REVISION_FAILED = new Set(['failed', 'activationfailed']);
/** A failed revision must be at least this old before the native stop is warranted. */
export const STUCK_MIN_AGE_MS = 10 * 60000;

/**
 * PURE. What one read of an app + its revisions says, in the words `converge` waits on.
 * pause (desired 0):
 *   min=0     Stopped with 0 replicas (whatever min says), or min 0 / Succeeded with 0 replicas
 *   stuck     min 0, replicas live, >=1 active revision and EVERY active revision Failed/ActivationFailed
 *   draining  min 0 (or Stopped) with replicas still live and a revision that is NOT failed: waited for, never stopped
 *   other     min above 0 (or not Succeeded): the scale-in PATCH is due
 * resume (desired n):
 *   loom-stopped  reads Stopped and carries the tag Loom wrote when it stopped it: start it
 *   min=n         reads Stopped WITHOUT the tag (an operator stopped it): left stopped, no failure; or range restored
 *   other         range not restored yet
 */
export function classifyAirflow(app, revisions, desired, nowMs = Date.now()) {
  const p = app?.properties ?? {};
  const prov = String(p.provisioningState ?? '');
  if (prov === 'InProgress') return { state: 'InProgress' };
  const min = Number(p.template?.scale?.minReplicas ?? 0);
  const isStopped = String(p.runningStatus ?? '').toLowerCase() === 'stopped';
  const revs = Array.isArray(revisions) ? revisions : [];
  const active = revs.filter((r) => r?.properties?.active === true);
  const live = revs.reduce((n, r) => n + (Number.isFinite(r?.properties?.replicas) ? r.properties.replicas : 0), 0);
  // A revision that reports runningState Running is NOT failed, whatever its provisioningState says.
  const failed = active.filter((r) => String(r?.properties?.runningState ?? '').toLowerCase() !== 'running'
    && (REVISION_FAILED.has(String(r?.properties?.runningState ?? '').toLowerCase()) || String(r?.properties?.provisioningState ?? '').toLowerCase() === 'failed'));
  // ...and the failure must have LASTED: the oldest failed revision is at least STUCK_MIN_AGE_MS old, else it may still be starting.
  const oldest = Math.min(...failed.map((r) => Date.parse(String(r?.properties?.createdTime ?? ''))).filter((t) => Number.isFinite(t)));
  const stuck = active.length > 0 && failed.length === active.length && Number.isFinite(oldest) && nowMs - oldest >= STUCK_MIN_AGE_MS;
  const tagged = tagValue(app?.tags, STOPPED_TAG) !== '';
  if (desired === 0) {
    if (isStopped) return live === 0 ? { state: 'min=0', note: `reads Stopped with 0 replicas${tagged ? ' (stopped by this lane)' : ' (not stopped by this lane)'}; nothing sent.` } : { state: 'draining' };
    if (min === 0 && prov === 'Succeeded') return live === 0 ? { state: 'min=0' } : { state: stuck ? 'stuck' : 'draining' };
    return { state: 'other' };
  }
  if (isStopped) {
    if (tagged) return { state: 'loom-stopped' };
    // No tag: an operator stopped it, OR an infra deploy rewrote the tags after this lane stopped it. Either way it is NOT started
    // here, but the range Loom scaled away is restored, and the run says so loudly instead of reporting a clean success.
    if (min !== desired) return { state: 'other' };
    return { state: `min=${desired}`, warn: true, note: `WARNING: ${AIRFLOW_APP} reads Stopped and has no loom-estate-stopped-at tag, so it is left Stopped (an operator stopped it, or a deploy removed the tag after this lane stopped it). If Airflow should be running: az containerapp start -n ${AIRFLOW_APP} -g <its resource group>. Nothing was started.` };
  }
  return { state: min === desired && prov === 'Succeeded' ? `min=${desired}` : 'other' };
}

async function airflow(ctx, estateId, action) {
  const desired = action === 'pause' ? 0 : AIRFLOW_BICEP_MIN_REPLICAS;
  if (typeof estateId !== 'string' || !ESTATE_ID_RE.test(estateId)) {
    return [{ kind: 'airflow', name: AIRFLOW_APP, outcome: 'failed', detail: `the console state carried no usable estateId (${JSON.stringify(estateId ?? null)}), so ${AIRFLOW_APP} cannot be tied to this estate. Not acted on.` }];
  }
  const q = await graphQuery(ctx, airflowQuery(estateId), `the ${AIRFLOW_APP} Container App of this estate`);
  if (!q.ok) return [{ kind: 'airflow', name: AIRFLOW_APP, outcome: 'failed', detail: `${q.message}. Not acted on.` }];
  const rows = q.rows.filter((r) => String(r?.name ?? '').toLowerCase() === AIRFLOW_APP && tagValue(r?.tags, 'loom-estate-id') === estateId && parseArmId(r?.id));
  if (rows.length === 0) {
    return [{ kind: 'airflow', name: AIRFLOW_APP, outcome: 'not-applicable', detail: `no ${AIRFLOW_APP} Container App carries loom-estate-id=${estateId} (Resource Graph read, not assumed): Airflow is not deployed in this estate.` }];
  }
  const out = [];
  for (const row of rows) {
    const label = `Container App ${row.name} (${parseArmId(row.id).rg})`;
    const url = `${row.id}?api-version=${API.containerApp}`;
    const revUrl = `${row.id}/revisions?api-version=${API.containerApp}`;
    let hadStoppedTag = false;
    const r = await converge(ctx, {
      label,
      target: `min=${desired}`,
      trigger: 'other',
      // 'draining': min 0 with replicas still live and a revision that is not failed (a slow drain: waited for, never stopped).
      transitional: ['InProgress', 'draining'],
      verb: `set minReplicas ${desired}`,
      verbPast: 'scaled',
      budgetMs: BUDGET.airflowMs,
      holdBlocks: action === 'pause',
      read: async () => {
        const g = await restGet(ctx, url, label);
        if (!g.ok) return g;
        const rv = await restGet(ctx, revUrl, `the revisions of ${label}`);
        if (!rv.ok) return rv;
        const holdTag = tagValue(g.json?.tags, HOLD_TAG);
        const c = classifyAirflow(g.json, rv.json?.value, desired, ctx.now());
        hadStoppedTag = hadStoppedTag || tagValue(g.json?.tags, STOPPED_TAG) !== '';
        return { ok: true, ...c, holdTag };
      },
      act: () => restSend(ctx, 'patch', url, label, { properties: { template: { scale: { minReplicas: desired } } } }),
      alt: action === 'pause'
        ? {
          // #5348/#5691: min 0 cannot drain a failed revision in single mode. Record that Loom stops it (a tag, written
          // FIRST), then the native stop. A stop that fails takes the tag back off.
          trigger: 'stuck',
          verb: 'stop (native)',
          verbPast: 'stopped',
          act: async () => {
            const stamp = new Date(ctx.now()).toISOString();
            const t = await restSend(ctx, 'patch', tagsUrl(row.id), label, { operation: 'Merge', properties: { tags: { [STOPPED_TAG]: stamp } } });
            if (!t.ok) return t;
            const s = await restSend(ctx, 'post', `${row.id}/stop?api-version=${API.containerApp}`, label);
            if (!s.ok) await restSend(ctx, 'patch', tagsUrl(row.id), label, { operation: 'Delete', properties: { tags: { [STOPPED_TAG]: stamp } } });
            return s;
          },
        }
        : {
          // Resume: an app Loom stopped (it carries the tag) is started; the range is restored by `act` once it reads Running.
          trigger: 'loom-stopped',
          verb: 'start (native)',
          verbPast: 'started',
          act: () => restSend(ctx, 'post', `${row.id}/start?api-version=${API.containerApp}`, label),
        },
    });
    // The tag has done its job once the app is back at its range; an operator-stopped app never carried one.
    if (action === 'resume' && hadStoppedTag && (r.outcome === 'done' || r.outcome === 'already')) {
      const cur = await restGet(ctx, tagsUrl(row.id), label);
      const v = cur.ok ? tagValue(cur.json?.properties?.tags, STOPPED_TAG) : '';
      if (v) await restSend(ctx, 'patch', tagsUrl(row.id), label, { operation: 'Delete', properties: { tags: { [STOPPED_TAG]: v } } });
    }
    out.push({ kind: 'airflow', name: row.name, ...r });
  }
  return out;
}

// ── orchestration ───────────────────────────────────────────────────────────

/**
 * @param {{action:'pause'|'resume', states:object[], estateId:string, dryRun?:boolean}} args
 * @param {{spawn?, sleep?, now?, out?, guard?, approveScript?}} deps
 * @returns {Promise<{ok:boolean, items:object[]}>}
 */
export async function runHourlyCompute(args, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const ctx = {
    warn: (s) => out(`::warning::${sanitizeLine(s)}`),
    spawn: deps.spawn ?? defaultSpawn,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: deps.now ?? (() => Date.now()),
    guard: deps.guard ?? (async () => ({ ok: true })),
    dryRun: args.dryRun === true,
    approveScript: deps.approveScript ?? APPROVE_SCRIPT,
  };
  const action = args.action;
  if (action !== 'pause' && action !== 'resume') throw new Error(`hourly-compute action must be pause or resume, got ${action}`);
  const items = [];

  // 1. Synapse dedicated SQL pool(s) the console names.
  const pools = sqlPoolIdsFromState(...(args.states ?? []));
  if (pools.length === 0) {
    items.push({ kind: 'sql-pool', name: '-', outcome: 'not-applicable', detail: 'the console names no Synapse dedicated SQL pool (LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL unset in its manifest).' });
  }
  for (const id of pools) items.push({ kind: 'sql-pool', name: parseArmId(id).name, ...(await sqlPool(ctx, id, action)) });

  // 2. LHDS stamp AKS cluster(s), discovered (never hard-coded), then the FHIR Private Link check on resume.
  const found = await graphQuery(ctx, stampQuery(), 'the LHDS stamp AKS clusters');
  if (!found.ok) {
    items.push({ kind: 'aks', name: '-', outcome: 'failed', detail: `${found.message}. No stamp cluster was acted on.` });
  } else {
    const { act, held } = classifyStampClusters(found.rows);
    if (act.length === 0 && held.length === 0) items.push({ kind: 'aks', name: '-', outcome: 'not-applicable', detail: `no AKS cluster in a ${STAMP_RG_PREFIX}* resource group carries the ${STAMP_TAG} tag (Resource Graph read, not assumed).` });

    // The stamp's Application Gateway and PostgreSQL stop and start WITH its AKS. A failed
    // discovery of them fails the run (never "nothing to do") and leaves them untouched.
    const depFound = await graphQuery(ctx, stampDependentsQuery(), 'the LHDS stamp Application Gateways and PostgreSQL servers');
    const depRows = depFound.ok ? classifyStampDependents(depFound.rows) : { act: [], held: [] };
    if (!depFound.ok) items.push({ kind: 'stamp-deps', name: '-', outcome: 'failed', detail: `${depFound.message}. No stamp gateway or PostgreSQL server was acted on.` });

    const stamps = new Map();
    const stampOf = (rg) => {
      const k = String(rg).toLowerCase();
      if (!stamps.has(k)) stamps.set(k, { aks: [], heldAks: [], deps: { act: [], held: [] } });
      return stamps.get(k);
    };
    for (const c of act) stampOf(parseArmId(c.id).rg).aks.push(c);
    for (const h of held) stampOf(parseArmId(h.id).rg).heldAks.push(h);
    for (const d of depRows.act) stampOf(d.rg).deps.act.push(d);
    for (const d of depRows.held) stampOf(d.rg).deps.held.push(d);
    for (const stamp of stamps.values()) stamp.depsUnreadable = !depFound.ok;
    for (const stamp of stamps.values()) items.push(...(await runStamp(ctx, action, stamp)));
    if (depFound.ok && depRows.act.length + depRows.held.length === 0 && stamps.size > 0) {
      items.push({ kind: 'stamp-deps', name: '-', outcome: 'not-applicable', detail: `no Application Gateway or PostgreSQL flexible server in a ${STAMP_RG_PREFIX}* resource group carries the ${STAMP_TAG} tag (Resource Graph read, not assumed).` });
    }
  }

  // 3. loom-airflow.
  items.push(...(await airflow(ctx, args.estateId, action)));

  for (const i of items) out(sanitizeLine(`HOURLY ${action} ${i.kind} ${i.name}: ${i.outcome.toUpperCase()} - ${i.detail}`));
  const ok = !items.some((i) => i.outcome === 'failed');
  out(ok
    ? `HOURLY ${action}: every item reads back at its target, is held with a stated reason, or is absent (read).`
    : `ERROR: HOURLY ${action} is NOT verified for ${items.filter((i) => i.outcome === 'failed').length} item(s) above.`);
  return { ok, items };
}

/**
 * A guard that re-reads the console state before a mutation. `want` is the state
 * the estate must still be in; a failed read is a failure, a different state is a
 * deliberate hold (the operator moved the estate; this run does not fight it).
 */
export function consoleStateGuard(readState, want) {
  return async () => {
    const s = await readState();
    if (!s.ok) return { ok: false, failed: true, reason: `the console state could not be re-read before acting (${s.message}); nothing was sent` };
    const st = s.data?.[FIELD.state];
    return st === want ? { ok: true } : { ok: false, failed: false, reason: `the estate is now ${JSON.stringify(st ?? null)}, not ${want}; this run does not act against that` };
  };
}

// ── setting and clearing a hold (power-hold.mjs, the LHDS lanes) ────────────

const TAGS_API = '2021-04-01';
const tagsUrl = (id) => `${id}/providers/Microsoft.Resources/tags/default?api-version=${TAGS_API}`;

function holdCtx(deps) {
  return {
    spawn: deps.spawn ?? defaultSpawn,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: deps.now ?? (() => Date.now()),
    guard: async () => ({ ok: true }),
    warn: () => {},
    dryRun: false,
  };
}

/**
 * Resolve the target(s): an explicit resource id, or every stamp AKS (lhds-stamp tag)
 * in the named `rg-csa-loom-health-*` resource group. Returns {ok, ids} | {ok:false, message}.
 */
export async function resolveHoldTargets({ resourceId, stampRg }, deps = {}) {
  const ctx = holdCtx(deps);
  if (resourceId) {
    return parseArmId(resourceId) ? { ok: true, ids: [resourceId] } : { ok: false, message: `--resource-id ${JSON.stringify(resourceId)} is not an ARM resource id` };
  }
  const rg = String(stampRg ?? '').trim().toLowerCase();
  if (!/^rg-csa-loom-health-[a-z0-9-]{1,60}$/.test(rg)) return { ok: false, message: `--stamp-rg must name an rg-csa-loom-health-* resource group, got ${JSON.stringify(stampRg ?? null)}` };
  const q = await graphQuery(ctx, `${stampQuery()} | where resourceGroup =~ '${rg}'`, `the stamp AKS in ${rg}`);
  if (!q.ok) return { ok: false, message: q.message };
  const { act, held } = classifyStampClusters(q.rows.filter((r) => String(r?.resourceGroup ?? '').toLowerCase() === rg));
  return { ok: true, ids: [...act, ...held].map((c) => c.id) };
}

async function readTag(ctx, id) {
  const r = await restGet(ctx, tagsUrl(id), `the tags of ${parseArmId(id).name}`);
  return r.ok ? { ok: true, value: tagValue(r.json?.properties?.tags, HOLD_TAG) } : r;
}

/**
 * Set `loom-power-hold` (clamped to the cap) and read it back. With ensureRunning,
 * an AKS cluster that is Stopped is started and read back Running, so a lane that
 * assumes a running stamp gets one. The hold is written FIRST where Azure accepts it,
 * so the idle lane cannot stop the cluster while it starts.
 * @returns {Promise<{ok:boolean, lines:string[]}>}
 */
export async function setHold({ id, minutes, ensureRunning = false }, deps = {}) {
  const ctx = holdCtx(deps);
  const name = parseArmId(id).name;
  const lines = [];
  const { until, clamped } = holdUntil(minutes, ctx.now());
  if (clamped) lines.push(`::warning::the requested ${minutes} min hold on ${name} exceeds the ${HOLD_MAX_MS / 3600e3} h cap; clamped to ${until}.`);
  const isAks = /\/providers\/Microsoft\.ContainerService\/managedClusters\//i.test(id);
  const writeTag = () => restSend(ctx, 'patch', tagsUrl(id), `the tags of ${name}`, { operation: 'Merge', properties: { tags: { [HOLD_TAG]: until } } });
  let w = await writeTag();
  let started = false;
  if (!w.ok && isAks && ensureRunning) {
    // A stopped managed cluster can refuse a tag update; start it, then write the hold.
    lines.push(`writing the hold on ${name} failed (${w.message}); starting the cluster first, then writing it again.`);
    const s = await bringStampUp(ctx, id);
    lines.push(...s.lines);
    if (!s.ok) return { ok: false, lines };
    started = true;
    w = await writeTag();
  }
  if (!w.ok) { lines.push(`ERROR: ${w.message}. REMEDIATION: ${remediation(w.kind, name)}`); return { ok: false, lines }; }
  const rb = await readTag(ctx, id);
  if (!rb.ok || rb.value !== until) {
    lines.push(`ERROR: the hold on ${name} did not read back (${rb.ok ? `read ${JSON.stringify(rb.value)}` : rb.message}); it is NOT established.`);
    return { ok: false, lines };
  }
  lines.push(`HOLD set on ${name} until ${until} (read back).`);
  if (isAks && ensureRunning && !started) {
    const s = await bringStampUp(ctx, id);
    lines.push(...s.lines);
    if (!s.ok) return { ok: false, lines };
  }
  return { ok: true, lines };
}

/** Remove `loom-power-hold` and read back that it is gone. An absent tag is already clear. */
export async function clearHold({ id }, deps = {}) {
  const ctx = holdCtx(deps);
  const name = parseArmId(id).name;
  const cur = await readTag(ctx, id);
  if (!cur.ok) return { ok: false, lines: [`ERROR: ${cur.message}. The hold on ${name} was NOT cleared. REMEDIATION: ${remediation(cur.kind, name)}`] };
  if (cur.value === '') return { ok: true, lines: [`no hold on ${name}; nothing to clear.`] };
  const d = await restSend(ctx, 'patch', tagsUrl(id), `the tags of ${name}`, { operation: 'Delete', properties: { tags: { [HOLD_TAG]: cur.value } } });
  if (!d.ok) return { ok: false, lines: [`ERROR: ${d.message}. The hold until ${cur.value} on ${name} stays (it expires on its own). REMEDIATION: ${remediation(d.kind, name)}`] };
  const rb = await readTag(ctx, id);
  if (!rb.ok || rb.value !== '') return { ok: false, lines: [`ERROR: the hold on ${name} still reads ${rb.ok ? JSON.stringify(rb.value) : `unknown (${rb.message})`} after the delete.`] };
  return { ok: true, lines: [`HOLD cleared on ${name} (was until ${cur.value}; read back absent).`] };
}
