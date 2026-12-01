import { describe, expect, it } from 'vitest';
import type { Lookup, TenantArm } from '../src/jobs/tenant-arm.js';
import { Registry } from '../src/registry/registry.js';
import {
  assertStampBaseMatchesTokenAudience,
  ensureStampRegistered,
  type SelfRegisterDeps,
  type StampSelfRegistration,
} from '../src/registry/self-register.js';
import type { StampDoc, TenantDoc } from '../src/registry/types.js';
import { MemoryCollection } from './helpers.js';

const OLD = 'https://lhds-dev01-old.centralus.cloudapp.azure.com';
const FD = 'https://lhds-fhir-dev01.b02.azurefd.net';
const cfgFor = (baseUrl: string): StampSelfRegistration => ({ id: 'dev01', cloud: 'commercial', region: 'centralus', class: 'S', baseUrl });

const stampDoc = (id: string, baseUrl: string, status: StampDoc['status'] = 'healthy'): StampDoc =>
  ({ id, displayName: id, cloud: 'commercial', region: 'centralus', class: 'S', status, baseUrl, engineVersions: {}, createdAt: 't', updatedAt: 't', updatedBy: 'op' }) as StampDoc;
const tenantDoc = (id: string, stampId: string, status: TenantDoc['status'] = 'active'): TenantDoc =>
  ({ id, displayName: id, stampId, status, quotas: { maxRequestsPerMinute: 60, maxStorageGiB: 1 }, createdAt: 't', updatedAt: 't', updatedBy: 'op' }) as TenantDoc;

interface Submitted {
  kind: string;
  subjectId: string;
  idempotencyKey: string;
}

async function world(stampBase: string, status: StampDoc['status'] = 'healthy', submit?: () => Promise<never>) {
  const stamps = new MemoryCollection<StampDoc>();
  await stamps.create(stampDoc('dev01', stampBase, status));
  await stamps.create(stampDoc('other', OLD));
  const tenants = new MemoryCollection<TenantDoc>();
  for (const t of [tenantDoc('t-a', 'dev01'), tenantDoc('t-b', 'dev01'), tenantDoc('t-gone', 'dev01', 'destroying'), tenantDoc('t-other', 'other')]) {
    await tenants.create(t);
  }
  const submitted: Submitted[] = [];
  const events: { event: string; fields: Record<string, string | number> }[] = [];
  const found = async (): Promise<Lookup<Record<string, unknown>>> => ({ state: 'found', value: {} });
  const deps: SelfRegisterDeps = {
    registry: new Registry(stamps, tenants),
    arm: { getStampManifest: found } as unknown as TenantArm,
    log: (event, fields) => void events.push({ event, fields }),
    jobs: {
      submit: async (r: Submitted) => {
        if (submit) return submit();
        submitted.push(r);
        return { job: { id: `${r.kind}:${r.subjectId}` }, created: true };
      },
    } as unknown as NonNullable<SelfRegisterDeps['jobs']>,
  };
  return { stamps, submitted, events, deps };
}

describe('stamp self-registration: base URL reconcile (#5591)', () => {
  it('updates a healthy stamp whose base differs, logs before and after, and re-ensures each live tenant of THAT stamp only', async () => {
    // Breaks if the create-only early return is restored: the stamp keeps OLD, the outcome is already_healthy, nothing is submitted.
    const w = await world(OLD);
    expect(await ensureStampRegistered(w.deps, cfgFor(FD))).toBe('base_reconciled');
    expect(w.stamps.docs.get('dev01')!.baseUrl).toBe(FD);
    expect(w.stamps.docs.get('other')!.baseUrl).toBe(OLD); // a different stamp is untouched
    // t-gone (destroying) and t-other (another stamp) must NOT be re-ensured: breaks if the filter drops the stamp or status test.
    const ensured = w.submitted.filter((r) => r.kind === 'fhir-tenant.create').map((r) => r.subjectId).sort();
    expect(ensured).toEqual(['t-a', 't-b']);
    expect(w.submitted.filter((r) => r.kind === 'routing.publish')).toHaveLength(1);
    expect(w.events.find((e) => e.event === 'stamp.base_reconciled')!.fields).toMatchObject({ stamp: 'dev01', before: OLD, after: FD });
  });

  it('does nothing when the base is equal, even with a trailing slash difference', async () => {
    // Breaks if equal values re-ensure (a restart with unchanged env would restart every engine) or the compare is not slash-tolerant.
    const w = await world(FD);
    const etag = w.stamps.docs.get('dev01')!._etag;
    expect(await ensureStampRegistered(w.deps, cfgFor(`${FD}/`))).toBe('already_healthy');
    // Routing is republished on every healthy pass (no drift reconciler exists for it); nothing else is submitted.
    expect(w.submitted.map((r) => r.kind)).toEqual(['routing.publish']);
    expect(w.stamps.docs.get('dev01')!._etag).toBe(etag);
  });

  it('equal bases still submit routing.publish exactly once per pass, and a listTenants throw during a reconcile still publishes it', async () => {
    // Breaks if publishing stays inside the base-changed branch (crash between update and submits = stale routing forever) or a throw aborts it.
    const w = await world(FD);
    await ensureStampRegistered(w.deps, cfgFor(FD));
    await ensureStampRegistered(w.deps, cfgFor(FD));
    expect(w.submitted.filter((r) => r.kind === 'routing.publish')).toHaveLength(2);
    const boom = await world(OLD);
    (boom.deps.registry as unknown as { listTenants: () => Promise<never> }).listTenants = async () => { throw new Error('cosmos down'); };
    expect(await ensureStampRegistered(boom.deps, cfgFor(FD))).toBe('base_reconciled');
    expect(boom.submitted.filter((r) => r.kind === 'routing.publish')).toHaveLength(1);
    expect(boom.events.some((e) => e.event === 'stamp.base_reconcile_followup_failed' && e.fields.step === 'listTenants')).toBe(true);
  });

  it('two separate A -> B reconciles each submit fresh ensure jobs, and a non-active tenant is skipped with a log line', async () => {
    // Breaks if the key is only before>after: the second A -> B would replay the first, finished job and re-ensure nothing.
    const w = await world(OLD);
    await ensureStampRegistered(w.deps, cfgFor(FD));
    await ensureStampRegistered(w.deps, cfgFor(OLD));
    await ensureStampRegistered(w.deps, cfgFor(FD));
    const keys = w.submitted.filter((r) => r.subjectId === 't-a' && r.kind === 'fhir-tenant.create').map((r) => r.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(w.events.some((e) => e.event === 'stamp.base_reconcile_tenant_skipped' && e.fields.tenant === 't-gone' && e.fields.status === 'destroying')).toBe(true);
  });

  it('leaves an operator-paused stamp with a different base untouched', async () => {
    const w = await world(OLD, 'paused');
    expect(await ensureStampRegistered(w.deps, cfgFor(FD))).toBe('left_alone');
    expect(w.stamps.docs.get('dev01')!.baseUrl).toBe(OLD);
    expect(w.submitted).toEqual([]);
  });

  it('flipping A -> B then B -> A uses a different idempotency key, so the second flip is not swallowed as a replay', async () => {
    // Breaks if the key ignores the direction (both flips would hash alike and the runner would return the first job).
    const w = await world(OLD);
    await ensureStampRegistered(w.deps, cfgFor(FD));
    await ensureStampRegistered(w.deps, cfgFor(OLD));
    const keys = w.submitted.filter((r) => r.subjectId === 't-a').map((r) => r.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('a failed follow-up submit is logged per step and does not throw; the registry is already corrected', async () => {
    const w = await world(OLD, 'healthy', async () => {
      throw new Error('unknown job kind');
    });
    expect(await ensureStampRegistered(w.deps, cfgFor(FD))).toBe('base_reconciled');
    expect(w.stamps.docs.get('dev01')!.baseUrl).toBe(FD);
    // 1 routing.publish + 2 live tenants.
    expect(w.events.filter((e) => e.event === 'stamp.base_reconcile_followup_failed')).toHaveLength(3);
  });
});

describe('stamp self-registration: token-audience invariant (#5591)', () => {
  it('refuses to start naming BOTH values when they differ', () => {
    // Breaks if the check is removed, or names only one value.
    let msg = '';
    try {
      assertStampBaseMatchesTokenAudience(cfgFor('https://fd.example.net'), 'https://ingress.example.net');
    } catch (e) {
      msg = (e as Error).message;
    }
    // The two values are the parenthesised fields, FHIR base first, stamp base second; compare each exactly.
    expect([...msg.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).slice(0, 2)).toEqual(['https://ingress.example.net', 'https://fd.example.net']);
  });

  it('accepts equal values (trailing slash tolerated) and is off without self-registration', () => {
    expect(() => assertStampBaseMatchesTokenAudience(cfgFor('https://fd.example.net'), 'https://fd.example.net/')).not.toThrow();
    expect(() => assertStampBaseMatchesTokenAudience(undefined, 'https://anything.example.net')).not.toThrow();
  });
});
