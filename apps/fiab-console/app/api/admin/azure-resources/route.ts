/**
 * GET /api/admin/azure-resources — every Azure resource deployed in the Loom
 * resource groups, from Azure Resource Manager. Paused and stopped resources
 * are included: this is what exists, not what is running.
 *
 * Names, types, regions and provisioning states are real ARM values. Cost and
 * utilization come from the sibling /api/admin/capacity routes.
 *
 * WHICH GROUPS ARE COUNTED, each once (keyed by subscription + group name):
 *   - the admin group (LOOM_ADMIN_RG in LOOM_SUBSCRIPTION_ID);
 *   - the wired landing zone (LOOM_DLZ_RG in LOOM_DLZ_SUBSCRIPTION_ID, else the
 *     admin subscription), when set;
 *   - every `rg-csa-loom-dlz-*` group Resource Graph returns, the source the
 *     landing-zone overview uses;
 *   - the resource groups of the logical landing zones in the registry.
 *
 * A group, page or landing-zone source that cannot be read is named in `errors`
 * and `complete` is false, so a lower total is never presented as the whole.
 */
import { NextRequest, NextResponse } from 'next/server';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { armBase, armScope } from '@/lib/azure/cloud-endpoints';
import { queryDlzResourceGroups } from '@/lib/azure/dlz-resource-groups';
import { listLandingZones } from '@/lib/azure/landing-zones-store';
import { dlzSubscriptionId } from '@/lib/azure/loom-subscriptions';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { armCountedRawFetch } from '@/lib/util/arm-counted-raw-fetch';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const credential = uamiArmCredential();
const MAX_PAGES = 50;

interface ArmResource {
  id: string;
  name: string;
  type: string;
  location: string;
  kind?: string;
  sku?: { name?: string; tier?: string };
  properties?: any;
}

interface Scope { rg: string; sub: string }

/** Every page of one group's resources. `error` means `items` is not all of it. */
async function listGroup({ rg, sub }: Scope, token: string): Promise<{ items: ArmResource[]; error?: string }> {
  const items: ArmResource[] = [];
  let url = `${armBase()}/subscriptions/${encodeURIComponent(sub)}/resourceGroups/${encodeURIComponent(rg)}`
    + '/resources?api-version=2024-03-01&$expand=provisioningState';
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await armCountedRawFetch(url, { headers: { authorization: `Bearer ${token}` } });
      if (!r.ok) return { items, error: `${r.status} ${(await r.text()).slice(0, 120)}` };
      const j: any = await r.json();
      if (!Array.isArray(j?.value)) return { items, error: 'ARM returned no resource list' };
      items.push(...(j.value as ArmResource[]));
      if (!j.nextLink) return { items };
      // The next page gets the ARM token, so it must stay on the ARM origin.
      url = resolveSameOriginUrl(j.nextLink, armBase(), 'the ARM token');
    }
    return { items, error: `more than ${MAX_PAGES} pages; the rest were not read` };
  } catch (e: any) {
    return { items, error: e?.message || String(e) };
  }
}

export const GET = withTenantAdmin(async (_req: NextRequest, { session }) => {
  // Deployment-wide ARM inventory (admin + landing-zone groups across subs via
  // the Console UAMI) is estate-scoped, not per-user — tenant admins only.

  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  if (!sub) {
    return NextResponse.json({
      ok: false, error: 'LOOM_SUBSCRIPTION_ID not configured',
      hint: 'Set LOOM_SUBSCRIPTION_ID on the loom-console container app.',
    }, { status: 503 });
  }

  let token: string;
  try {
    const t = await credential.getToken(armScope());
    token = t!.token;
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: `auth failed: ${e?.message}` }, { status: 502 });
  }

  const errors: string[] = [];
  const scopes = new Map<string, Scope>();
  const add = (rg: string | undefined, rgSub: string) => {
    const name = (rg || '').trim();
    const key = `${rgSub}/${name}`.toLowerCase();
    if (name && !scopes.has(key)) scopes.set(key, { rg: name, sub: rgSub });
  };

  add(process.env.LOOM_ADMIN_RG || 'rg-csa-loom-admin-eastus2', sub);
  add(process.env.LOOM_DLZ_RG, dlzSubscriptionId() || sub);
  try {
    for (const row of await queryDlzResourceGroups(token)) add(row.name, row.subscriptionId);
  } catch (e: any) {
    errors.push(`landing zone discovery failed, so some landing zones may be missing: ${e?.message || e}`);
  }
  try {
    for (const zone of await listLandingZones(session)) {
      for (const rg of zone.resourceGroups || []) add(rg, zone.subscriptionId || sub);
    }
  } catch (e: any) {
    errors.push(`landing zone registry could not be read, so some landing zones may be missing: ${e?.message || e}`);
  }

  const list = [...scopes.values()];
  const reads = await Promise.all(list.map((scope) => listGroup(scope, token)));

  const byId = new Map<string, ArmResource & { resourceGroup: string }>();
  const groups = list.map((scope, i) => {
    const { items, error } = reads[i];
    let counted = 0;
    for (const item of items) {
      const key = item.id.toLowerCase();
      if (byId.has(key)) continue;
      byId.set(key, { ...item, resourceGroup: scope.rg });
      counted++;
    }
    if (error) errors.push(`${scope.rg} (subscription ${scope.sub}): ${error}`);
    return { resourceGroup: scope.rg, subscription: scope.sub, resources: error ? null : counted };
  });

  // Shape for the UI: trim to fields we actually render.
  const resources = [...byId.values()].map(r => ({
    id: r.id,
    name: r.name,
    type: r.type,
    location: r.location,
    resourceGroup: r.resourceGroup,
    sku: r.sku?.name || r.sku?.tier,
    kind: r.kind,
    provisioningState: r.properties?.provisioningState,
  })).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));

  // Group counts by Azure provider for the summary cards.
  const byProvider: Record<string, number> = {};
  for (const r of resources) {
    const provider = r.type.split('/')[0].replace('Microsoft.', '');
    byProvider[provider] = (byProvider[provider] || 0) + 1;
  }

  return NextResponse.json({
    ok: true,
    subscription: sub,
    resourceGroups: list.map(p => p.rg),
    subscriptions: list.map(p => ({ resourceGroup: p.rg, subscription: p.sub })),
    groups,
    complete: errors.length === 0,
    totalResources: resources.length,
    byProvider,
    resources,
    errors,
  });
});
