/** Price versions (W4-4): recorded once, never edited. Audit kind apiplane.pricing.pricerecorded. */
import { buildApiplaneAuditRecord } from '../audit';
import type { GatewayCloud } from '../registry/types';
import { seedRows } from './seed';
import type { CloudOverridesDoc, PriceRow, PriceVersionDoc, PricingDeps } from './types';

export interface PricingActor { who: string; oid: string; capability: 'apiplane-admin' | 'tenant-admin' }
export type PricingResult<T> = { ok: true; data: T } | { ok: false; status: number; code: string; error: string };

const CLOUDS: GatewayCloud[] = ['AzureCloud', 'AzureUSGovernment', 'AzureDOD'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (status: number, code: string, error: string): PricingResult<never> => ({ ok: false, status, code, error });
const num = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

export interface PriceInput {
  cloud: GatewayCloud; model: string; deploymentType: string; effectiveFrom: string; sourceId?: string;
  inputPer1M?: number; outputPer1M?: number | null; ptuPerHour?: number; note?: string;
}

export const priceVersionId = (i: Pick<PriceInput, 'cloud' | 'model' | 'deploymentType' | 'effectiveFrom'>): string =>
  `pv-${i.cloud}-${i.model.toLowerCase()}-${i.deploymentType.toLowerCase()}-${i.effectiveFrom}`;

export async function recordPrice(d: PricingDeps, tenantId: string, a: PricingActor, i: PriceInput): Promise<PricingResult<{ version: PriceVersionDoc }>> {
  if (!CLOUDS.includes(i.cloud)) return fail(400, 'invalid_cloud', 'cloud must be AzureCloud, AzureUSGovernment or AzureDOD');
  if (!i.model?.trim() || !i.deploymentType?.trim()) return fail(400, 'invalid_target', 'model and deploymentType are required');
  if (!DATE.test(i.effectiveFrom ?? '') || Number.isNaN(Date.parse(i.effectiveFrom))) return fail(400, 'invalid_date', 'effectiveFrom must be a real YYYY-MM-DD date');
  const ptu = /provisioned/i.test(i.deploymentType);
  if (ptu ? !num(i.ptuPerHour) : !num(i.inputPer1M)) return fail(400, 'invalid_price', ptu ? 'ptuPerHour must be a positive number' : 'inputPer1M must be a positive number');
  if (!ptu && i.outputPer1M !== undefined && i.outputPer1M !== null && !num(i.outputPer1M)) return fail(400, 'invalid_price', 'outputPer1M must be a positive number or empty');
  const now = (d.now ? d.now() : new Date()).toISOString();
  const row: PriceRow = {
    id: priceVersionId(i), cloud: i.cloud, model: i.model.trim(), deploymentType: i.deploymentType.trim(),
    billing: ptu ? 'ptu' : 'token', effectiveFrom: i.effectiveFrom, sourceId: i.sourceId?.trim() || 'admin-recorded',
    ...(ptu ? { ptuPerHour: i.ptuPerHour } : { inputPer1M: i.inputPer1M, outputPer1M: i.outputPer1M ?? null }),
    layer: 'admin', recordedBy: a.who, recordedAt: now,
  };
  const doc: PriceVersionDoc = { id: row.id, tenantId, docType: 'priceVersion', row, ...(i.note ? { note: i.note } : {}) };
  if (!(await d.store.create(doc))) return fail(409, 'version_exists', 'A price version for this model, deployment type, cloud and date already exists. Versions are never edited; record a new effective date.');
  try {
    await d.writeAudit(buildApiplaneAuditRecord({ tenantId, who: a.who, actorOid: a.oid, area: 'pricing', verb: 'pricerecorded', target: row.id, capability: a.capability, prior: null, next: row, now: d.now?.() }));
  } catch { /* recorded; the audit row is best-effort */ }
  return { ok: true, data: { version: doc } };
}

/** Seed rows plus this tenant's recorded versions. */
export async function allPrices(d: PricingDeps, tenantId: string): Promise<PriceRow[]> {
  const versions = (await d.store.list(tenantId, 'priceVersion')) as PriceVersionDoc[];
  return [...seedRows(), ...versions.map((v) => v.row)];
}

export async function getCloudOverrides(d: PricingDeps, tenantId: string): Promise<Record<string, GatewayCloud>> {
  const doc = (await d.store.get(tenantId, 'pricing-clouds')) as CloudOverridesDoc | undefined;
  return doc?.overrides ?? {};
}

export async function setCloudOverrides(d: PricingDeps, tenantId: string, a: PricingActor, overrides: Record<string, unknown>): Promise<PricingResult<{ overrides: Record<string, GatewayCloud> }>> {
  const clean: Record<string, GatewayCloud> = {};
  for (const [host, cloud] of Object.entries(overrides)) {
    if (!host.trim() || !CLOUDS.includes(cloud as GatewayCloud)) return fail(400, 'invalid_override', `override for "${host}" needs a host and a cloud of ${CLOUDS.join(', ')}`);
    clean[host.trim().toLowerCase()] = cloud as GatewayCloud;
  }
  const prior = await getCloudOverrides(d, tenantId);
  await d.store.upsert({ id: 'pricing-clouds', tenantId, docType: 'pricingClouds', overrides: clean });
  try {
    await d.writeAudit(buildApiplaneAuditRecord({ tenantId, who: a.who, actorOid: a.oid, area: 'pricing', verb: 'cloudsset', target: 'pricing-clouds', capability: a.capability, prior, next: clean, now: d.now?.() }));
  } catch { /* best-effort */ }
  return { ok: true, data: { overrides: clean } };
}
