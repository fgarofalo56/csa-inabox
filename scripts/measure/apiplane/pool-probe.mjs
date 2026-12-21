#!/usr/bin/env node
/**
 * pool-probe.mjs - the live verifier for Loom model pools (PRPs/active/loom-api-gateway-plane/
 * apigw-W07a-pools-health.md, W7-1 and W7-2; TEST-STRATEGY.md section 3).
 *
 * WHAT IT PROVES, AND THE VALUE THAT BREAKS EACH EXPECTATION
 *   failover mode   (one member is throttling: the operator exhausted its quota BEFORE the run)
 *     F1  every request answered 2xx.            Breaks if any request answered 429 or 5xx.
 *     F2  at least one request shows TWO attempts in the `loom-attempt` traces, the first 429 and the
 *         last 2xx.                              Breaks if no trace pair exists (a gateway that never retried).
 *     F3  no response header from MEMBER_IDENTIFYING_HEADERS and no --member-host string anywhere in
 *         a response header or body.             Breaks if a member header or host leaks to the caller.
 *   exhausted mode  (EVERY member is throttling)
 *     X1  the final answer is 429.               Breaks if the pool turned a throttle into a 200/5xx.
 *     X2  the 429 carries a Retry-After header.  Breaks if the header was stripped.
 *     X3  same leak check as F3.
 *     X4  the traces show at least 2 attempts for a request, all 429.
 *
 * The probe NEVER changes the gateway or a model account: forcing a member to 429 is an operator step
 * (exhaust a small deployment's tokens-per-minute, or point one member at a deployment with a tiny quota).
 * Trace expectations need Monitoring Reader on the APIM instance and the GatewayLogs diagnostic setting;
 * traces lag by minutes, so it polls. Traces it cannot read are UNKNOWN, never a pass.
 *
 *   node scripts/measure/apiplane/pool-probe.mjs --mode failover|exhausted \
 *        --gateway-url https://<apim-host> --pool-path pools/<slug>/openai --deployment <name> \
 *        --resource-id /subscriptions/<guid>/resourceGroups/<rg>/providers/Microsoft.ApiManagement/service/<name> \
 *        --api-id loom-pool-<slug> [--shape azureOpenAi] [--requests 8] [--member-host <host> ...] \
 *        [--cloud commercial|gov] [--trace-wait-seconds 600]
 *
 * CREDENTIALS - environment and the az login only, never arguments, never printed:
 *   LOOM_POOL_SUBSCRIPTION_KEY   an APIM subscription key that may call the pool API.
 *   (traces)                     `az login` in the current environment.
 *
 * EXIT CODES  0 every expectation passed | 1 an expectation failed | 2 instrument invalid or unknown.
 *
 * NOT RUN LIVE. Written for the W7-1 receipts; only the evaluation logic is unit-tested
 * (__tests__/pool-probe.test.mjs). Gov receipts must come from a GitHub Actions run (cloud-parity.md).
 */
import { pathToFileURL } from 'node:url';
import { az, MeasurementError } from '../measure.mjs';

/** Mirror of lib/api-gateway/policy/pool.ts MEMBER_IDENTIFYING_HEADERS. The unit test pins the two together. */
export const MEMBER_IDENTIFYING_HEADERS = ['x-ms-region', 'x-ms-deployment-name', 'azureml-model-deployment', 'x-ms-model-name'];

const MESSAGE_RE = /^loom-attempt v=1 g=(\S+) p=(\S+) n=(\d+) s=(\d{3}) m=(\S+)$/;

export function parseAttemptMessage(message) {
  const m = MESSAGE_RE.exec(String(message).trim());
  if (!m) return null;
  return { gateway: m[1], pool: m[2], n: Number(m[3]), status: Number(m[4]), member: m[5] === '-' ? null : m[5] };
}

const SHAPES = {
  azureOpenAi: (dep) => ({ path: `/deployments/${encodeURIComponent(dep)}/chat/completions?api-version=2024-10-21`, body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 } }),
  foundryModels: (dep) => ({ path: '/chat/completions', body: { model: dep, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 } }),
  anthropicMessages: (dep) => ({ path: '/v1/messages', body: { model: dep, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 } }),
};

/** Group parsed trace rows ({ correlationId, ...attempt }) by request. Rows without a correlation id each stand alone. */
export function groupAttempts(rows) {
  const by = new Map();
  rows.forEach((r, i) => {
    const k = r.correlationId || `row-${i}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  });
  return [...by.values()].map((g) => g.sort((a, b) => a.n - b.n));
}

/** Leak check over what a CALLER sees: header names, and header values and body text for member hosts. */
export function leaks(resp, memberHosts) {
  const found = [];
  const names = Object.keys(resp.headers).map((h) => h.toLowerCase());
  for (const h of MEMBER_IDENTIFYING_HEADERS) if (names.includes(h)) found.push(`header ${h}`);
  const haystack = `${Object.values(resp.headers).join('\n')}\n${resp.body ?? ''}`.toLowerCase();
  for (const host of memberHosts) if (host && haystack.includes(host.toLowerCase())) found.push(`member host ${host}`);
  return found;
}

const row = (id, ok, text) => ({ id, ok, text });

export function evaluateFailover({ responses, attempts, memberHosts }) {
  if (responses.length === 0) throw new MeasurementError('no request was sent: nothing to evaluate', {});
  const bad = responses.filter((r) => r.status < 200 || r.status >= 300);
  const pairs = groupAttempts(attempts).filter((g) => g.length >= 2 && g[0].status === 429 && g[g.length - 1].status >= 200 && g[g.length - 1].status < 300);
  const leaked = responses.flatMap((r) => leaks(r, memberHosts));
  return [
    row('F1', bad.length === 0, bad.length === 0 ? `all ${responses.length} requests answered 2xx` : `${bad.length} of ${responses.length} requests answered ${[...new Set(bad.map((r) => r.status))].join(', ')}`),
    row('F2', pairs.length > 0, pairs.length > 0 ? `${pairs.length} request(s) show a 429 then a 2xx on another attempt` : 'no request shows a 429 attempt followed by a 2xx attempt in the loom-attempt traces'),
    row('F3', leaked.length === 0, leaked.length === 0 ? 'no member header or host reached the caller' : `leaked to the caller: ${[...new Set(leaked)].join('; ')}`),
  ];
}

export function evaluateExhausted({ responses, attempts, memberHosts }) {
  if (responses.length === 0) throw new MeasurementError('no request was sent: nothing to evaluate', {});
  const notThrottled = responses.filter((r) => r.status !== 429);
  const noRetryAfter = responses.filter((r) => r.status === 429 && !Object.keys(r.headers).some((h) => h.toLowerCase() === 'retry-after'));
  const multi = groupAttempts(attempts).filter((g) => g.length >= 2 && g.every((a) => a.status === 429));
  const leaked = responses.flatMap((r) => leaks(r, memberHosts));
  return [
    row('X1', notThrottled.length === 0, notThrottled.length === 0 ? 'every final answer was 429' : `${notThrottled.length} final answer(s) were ${[...new Set(notThrottled.map((r) => r.status))].join(', ')} instead of 429`),
    row('X2', noRetryAfter.length === 0, noRetryAfter.length === 0 ? 'every 429 carried Retry-After' : `${noRetryAfter.length} 429 response(s) had no Retry-After header`),
    row('X3', leaked.length === 0, leaked.length === 0 ? 'no member header or host reached the caller' : `leaked to the caller: ${[...new Set(leaked)].join('; ')}`),
    row('X4', multi.length > 0, multi.length > 0 ? `${multi.length} request(s) show 2 or more attempts, all 429` : 'no request shows two or more 429 attempts in the loom-attempt traces'),
  ];
}

/** Linear slash trim (a regex run-trim is quadratic; check-quadratic-trims). */
function trimSlashes(s) {
  let a = 0;
  let b = s.length;
  while (a < b && s[a] === '/') a++;
  while (b > a && s[b - 1] === '/') b--;
  return s.slice(a, b);
}

export function parseArgs(argv) {
  const out = { 'member-host': [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new MeasurementError(`unexpected argument: ${a}`, {});
    const key = a.slice(2);
    const val = argv[++i];
    if (val === undefined || val.startsWith('--')) throw new MeasurementError(`--${key} needs a value`, {});
    if (key === 'member-host') out[key].push(val); else out[key] = val;
  }
  for (const k of ['mode', 'gateway-url', 'pool-path', 'deployment', 'resource-id', 'api-id']) if (!out[k]) throw new MeasurementError(`--${k} is required`, {});
  if (!['failover', 'exhausted'].includes(out.mode)) throw new MeasurementError('--mode must be failover or exhausted', {});
  const shape = out.shape ?? 'azureOpenAi';
  if (!SHAPES[shape]) throw new MeasurementError(`--shape must be one of ${Object.keys(SHAPES).join(', ')}`, {});
  const gw = new URL(out['gateway-url']);
  if (gw.protocol !== 'https:') throw new MeasurementError('--gateway-url must be https', {});
  if (!/^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9_().-]{1,90}\/providers\/Microsoft\.ApiManagement\/service\/[A-Za-z][A-Za-z0-9-]{0,48}$/i.test(out['resource-id'])) {
    throw new MeasurementError('--resource-id must be an API Management service id', {});
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(out['api-id'])) throw new MeasurementError('--api-id is not a valid API id', {});
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(out['pool-path'])) throw new MeasurementError('--pool-path has characters a path cannot', {});
  const requests = Number(out.requests ?? 8);
  if (!Number.isInteger(requests) || requests < 1 || requests > 50) throw new MeasurementError('--requests must be 1..50', {});
  const cloud = out.cloud ?? 'commercial';
  if (!['commercial', 'gov'].includes(cloud)) throw new MeasurementError('--cloud must be commercial or gov', {});
  const wait = Number(out['trace-wait-seconds'] ?? 600);
  if (!Number.isInteger(wait) || wait < 0 || wait > 3600) throw new MeasurementError('--trace-wait-seconds must be 0..3600', {});
  return {
    mode: out.mode, gatewayOrigin: gw.origin, poolPath: trimSlashes(out['pool-path']), deployment: out.deployment, resourceId: out['resource-id'],
    apiId: out['api-id'], shape, requests, memberHosts: out['member-host'], cloud, traceWaitSeconds: wait,
  };
}

async function sendOne(a, key, fetchImpl) {
  const s = SHAPES[a.shape](a.deployment);
  const res = await fetchImpl(`${a.gatewayOrigin}/${a.poolPath}${s.path}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', 'ocp-apim-subscription-key': key },
    body: JSON.stringify(s.body),
  });
  const headers = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, headers, body: (await res.text()).slice(0, 4000) };
}

/** Read `loom-attempt` traces for the pool API over the last hour through the resource-centric query. */
export function readTraces(a, runAz = az) {
  const host = a.cloud === 'gov' ? 'https://api.loganalytics.us' : 'https://api.loganalytics.io';
  const query = [
    'ApiManagementGatewayLogs', '| where TimeGenerated > ago(1h)', `| where ApiId =~ '${a.apiId}'`, '| mv-expand tr = TraceRecords',
    "| where tostring(tr.source) == 'loom-attempt'", '| project CorrelationId, Message = tostring(tr.message)',
  ].join('\n');
  const out = runAz(['rest', '--method', 'post', '--resource', host, '--url', `${host}/v1${a.resourceId}/query`, '--body', JSON.stringify({ query, timespan: 'PT1H' })]);
  const table = out?.tables?.[0];
  if (!table) throw new MeasurementError('the trace query returned no table: the trace source is UNKNOWN, not empty', {});
  const iC = table.columns.findIndex((c) => c.name === 'CorrelationId');
  const iM = table.columns.findIndex((c) => c.name === 'Message');
  if (iM < 0) throw new MeasurementError('the trace query result has no Message column', {});
  return table.rows.map((r) => ({ correlationId: iC >= 0 ? r[iC] : undefined, ...parseAttemptMessage(r[iM]) })).filter((r) => r.n !== undefined);
}

export async function main(argv, env = process.env, deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: pool-probe.mjs --mode failover|exhausted --gateway-url <https://apim-host> --pool-path <pools/slug/openai> --deployment <name> --resource-id <APIM id> --api-id <loom-pool-slug> [--shape azureOpenAi|foundryModels|anthropicMessages] [--requests 8] [--member-host <host> ...] [--cloud commercial|gov] [--trace-wait-seconds 600]\n' +
      'Sends requests through a pool whose member(s) the operator has already throttled, reads the loom-attempt traces and checks failover, Retry-After and the absence of member identity. Needs LOOM_POOL_SUBSCRIPTION_KEY and an az login. Never changes the gateway.');
    return 0;
  }
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  try {
    const a = parseArgs(argv);
    const key = env.LOOM_POOL_SUBSCRIPTION_KEY;
    if (!key) throw new MeasurementError('LOOM_POOL_SUBSCRIPTION_KEY is not set (an APIM subscription key that may call the pool API)', {});
    const responses = [];
    for (let i = 0; i < a.requests; i++) responses.push(await sendOne(a, key, fetchImpl));
    const want = a.mode === 'failover' ? 'a 429 attempt then a 2xx attempt' : 'two or more 429 attempts';
    let attempts = [];
    const deadline = Date.now() + a.traceWaitSeconds * 1000;
    for (;;) {
      attempts = (deps.readTraces ?? readTraces)(a);
      const groups = groupAttempts(attempts);
      const enough = groups.length >= a.requests;
      if (enough || Date.now() >= deadline) break;
      await sleep(30_000);
    }
    if (attempts.length === 0) throw new MeasurementError(`no loom-attempt trace was readable within ${a.traceWaitSeconds}s (looking for ${want}): the trace expectations are UNKNOWN, not failed. Check GatewayLogs diagnostics and Monitoring Reader.`, {});
    const rows = (a.mode === 'failover' ? evaluateFailover : evaluateExhausted)({ responses, attempts, memberHosts: a.memberHosts });
    for (const r of rows) (r.ok ? console.log : console.error)(`${r.ok ? 'PASS' : 'FAIL'} ${r.id}: ${r.text}`);
    return rows.every((r) => r.ok) ? 0 : 1;
  } catch (e) {
    console.error(`INSTRUMENT INVALID: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
