#!/usr/bin/env node
/**
 * One-shot backfill of API Gateway Plane cost centers (apigw-W04a W4-1, ADR-006 decision 2):
 * a cost center for every existing workspace that has none. Thin runner like run-access-sweep.mjs:
 * it POSTs the in-VNet console, which runs the real service, so there is one implementation.
 *
 * Env: LOOM_URL (default http://loom-console), LOOM_INTERNAL_TOKEN (deploy-minted shared token).
 * Idempotent: the center id derives from the workspace id, so a second run prints created=0.
 * Exit 0 only when the route answered ok and no workspace failed; non-zero otherwise.
 */
const base = (process.env.LOOM_URL || 'http://loom-console').replace(/\/$/, '');
const token = process.env.LOOM_INTERNAL_TOKEN || '';
if (!token) {
  console.error('[backfill-cost-centers] LOOM_INTERNAL_TOKEN is not set; cannot authenticate to the console.');
  process.exit(2);
}
const url = `${base}/api/admin/api-gateway/cost-centers/backfill`;
console.log(`[backfill-cost-centers] POST ${url}`);
let res;
try {
  res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-loom-internal-token': token, authorization: `Bearer ${token}` }, body: '{}' });
} catch (e) {
  console.error(`[backfill-cost-centers] request failed: ${e?.message || e}`);
  process.exit(1);
}
const body = await res.json().catch(() => ({}));
if (!res.ok || body.ok !== true) {
  console.error(`[backfill-cost-centers] HTTP ${res.status}: ${body.error || 'unexpected response'}`);
  process.exit(1);
}
const d = body.data || {};
console.log(`[backfill-cost-centers] workspaces=${d.workspaces} created=${d.created} existing=${d.existing} failed=${(d.failed || []).length}`);
for (const f of d.failed || []) console.error(`[backfill-cost-centers] ${f.workspaceId}: ${f.error}`);
process.exit((d.failed || []).length > 0 ? 1 : 0);
