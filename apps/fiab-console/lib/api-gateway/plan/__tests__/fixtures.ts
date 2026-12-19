/** Test doubles for the plan engine: an in-memory APIM gateway that records every write, plus builders. */
import type { ApiplaneDoc, ApiplaneRepo, DesiredResource, PlanDoc, RunDoc, WriteLockDoc } from '../../types';
import type { GatewayDoc } from '../../registry/types';
import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import { renderApiPolicy, renderPublicationFragment, type PublicationFragmentSpec } from '../../policy/publication';
import { environmentFingerprint } from '../digest';
import { createStepRegistry, type ApimClientLike, type StepRegistry } from '../registry';
import type { EngineDeps } from '../apply';
import type { LockRepo } from '../lease';
import { createPlan } from '../plan';

export const TENANT = 'tenant-1';
export const GW_ID = 'gw-1';

type Entry = { xml?: string; body?: unknown };

/** A gateway that behaves like APIM and records what the engine does to it. */
export class FakeGateway implements ApimClientLike {
  readonly store = new Map<string, Entry>();
  /** Every mutating call, "<verb> <type>:<name>". */
  readonly log: string[] = [];
  /** Fragment names whose PUT is accepted and then dropped: 'immediate' = first read 404, 'delayed' = 404 from the second read on. */
  readonly drop = new Map<string, 'immediate' | 'delayed'>();
  /** Insert `key` into the store the Nth time (1-based) it is read, simulating a resource that appears mid-run. */
  inject?: { key: string; atRead: number; entry?: Entry };
  private readonly reads = new Map<string, number>();
  private readonly delayed = new Map<string, number>();
  /** Keys whose write throws (a gateway-side failure). */
  readonly failWrite = new Set<string>();

  private read(key: string): Entry | null {
    const n = (this.reads.get(key) ?? 0) + 1;
    this.reads.set(key, n);
    if (this.inject && this.inject.key === key && this.inject.atRead === n) this.store.set(key, this.inject.entry ?? { body: { injected: true } });
    const left = this.delayed.get(key);
    if (left !== undefined) {
      if (left <= 0) { this.store.delete(key); this.delayed.delete(key); } else this.delayed.set(key, left - 1);
    }
    return this.store.get(key) ?? null;
  }
  /** Create-only scope flag (set by createOnly()). */
  private co = false;
  /** Simulate a foreign object appearing between the engine's read and its PUT. */
  foreignOnPut?: { key: string; entry?: Entry };
  createOnly = async <T>(fn: () => Promise<T>): Promise<T> => {
    this.co = true;
    try { return await fn(); } finally { this.co = false; }
  };
  private guard(key: string): void {
    if (this.foreignOnPut?.key === key) { this.store.set(key, this.foreignOnPut.entry ?? { body: { owner: 'someone-else' } }); this.foreignOnPut = undefined; }
    if (this.co && this.store.has(key)) throw Object.assign(new Error('precondition failed'), { status: 412, body: null });
  }
  private put(key: string, entry: Entry): void {
    this.guard(key);
    if (this.failWrite.has(key)) throw Object.assign(new Error(`boom writing ${key} {"secret":"must-not-leak"}`), { status: 500, body: { secret: 'must-not-leak' } });
    this.log.push(`put ${key}`);
    this.store.set(key, entry);
  }
  private del(key: string): void {
    this.log.push(`delete ${key}`);
    this.store.delete(key);
  }
  seed(key: string, entry: Entry = { body: { seeded: true } }): void { this.store.set(key, entry); }
  writes(): string[] { return this.log.filter((l) => l.startsWith('put ')); }
  deletes(): string[] { return this.log.filter((l) => l.startsWith('delete ')); }

  getNamedValue = async (id: string) => this.read(`namedValue:${id}`);
  putNamedValue = async (id: string, body: unknown) => this.put(`namedValue:${id}`, { body });
  deleteNamedValue = async (id: string) => this.del(`namedValue:${id}`);
  getBackend = async (id: string) => this.read(`backend:${id}`) ?? this.read(`backendPool:${id}`);
  putBackend = async (id: string, body: Record<string, unknown>) => this.put(`${(body as { kind?: string }).kind === 'pool' ? 'backendPool' : 'backend'}:${id}`, { body });
  deleteBackend = async (id: string) => { for (const t of ['backend', 'backendPool']) if (this.store.has(`${t}:${id}`)) this.del(`${t}:${id}`); };
  getFragment = async (id: string) => {
    const e = this.read(`fragment:${id}`);
    return e ? { xml: e.xml ?? '' } : null;
  };
  putFragment = async (id: string, body: { xml: string }) => {
    const key = `fragment:${id}`;
    const mode = this.drop.get(id);
    this.guard(key);
    this.log.push(`put ${key}`);
    if (this.failWrite.has(key)) throw new Error('fragment write failed');
    if (mode === 'immediate') return;
    this.store.set(key, { xml: body.xml });
    if (mode === 'delayed') this.delayed.set(key, 1);
  };
  deleteFragment = async (id: string) => this.del(`fragment:${id}`);
  getApi = async (id: string) => this.read(`api:${id}`);
  putApi = async (id: string, body: Record<string, unknown>) => this.put(`api:${id}`, { body });
  deleteApi = async (id: string) => this.del(`api:${id}`);
  getOperation = async (a: string, o: string) => this.read(`operation:${a}/${o}`);
  putOperation = async (a: string, o: string, body: Record<string, unknown>) => this.put(`operation:${a}/${o}`, { body });
  deleteOperation = async (a: string, o: string) => this.del(`operation:${a}/${o}`);
  getApiPolicy = async (id: string) => {
    const e = this.read(`apiPolicy:${id}`);
    return e ? { xml: e.xml ?? '' } : null;
  };
  putApiPolicy = async (id: string, xml: string) => this.put(`apiPolicy:${id}`, { xml });
  deleteApiPolicy = async (id: string) => this.del(`apiPolicy:${id}`);
  getProduct = async (id: string) => this.read(`product:${id}`);
  putProduct = async (id: string, body: Record<string, unknown>) => this.put(`product:${id}`, { body });
  deleteProduct = async (id: string) => this.del(`product:${id}`);
  productHasApi = async (p: string, a: string) => this.read(`productApi:${p}/${a}`) !== null;
  addProductApi = async (p: string, a: string) => this.put(`productApi:${p}/${a}`, { body: {} });
  removeProductApi = async (p: string, a: string) => this.del(`productApi:${p}/${a}`);
  getSubscription = async (sid: string) => this.read(`subscription:${sid}`);
  putSubscription = async (sid: string, body: Record<string, unknown>) => this.put(`subscription:${sid}`, { body });
  deleteSubscription = async (sid: string) => this.del(`subscription:${sid}`);
}

export function gatewayDoc(over: Partial<GatewayDoc> = {}): GatewayDoc {
  return {
    id: GW_ID, tenantId: TENANT, docType: 'gateway', kind: 'gateway', displayName: 'Test gateway',
    resourceId: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-test',
    cloud: 'AzureCloud', managementMode: 'manage', environmentKey: null,
    access: { canRead: true, canWrite: true, checkedAt: '2026-12-19T00:00:00Z', source: 'permissions' },
    capabilities: { tier: 'v2', mcpServers: 'unknown', llmPolicies: 'available' },
    inventory: { apis: 0, products: 0, subscriptions: 0, backends: 0, namedValues: 0, mcpServers: 0, partialTypes: [] },
    ownedBy: 'registered', createdAt: '2026-12-19T00:00:00Z', createdBy: 'test',
    ...over,
  };
}

export const SPEC: PublicationFragmentSpec = {
  slug: 'gpt4o', shape: 'azureOpenAi', gatewayId: GW_ID, backendId: 'loom-be-gpt4o', tier: { tier: 'v2', llmPolicies: 'available' },
  auth: { mode: 'managedIdentity', audience: 'https://cognitiveservices.azure.com/' },
  intake: { subscriptionKey: true },
  limits: { tokensPerMinute: 500 },
  attribution: { model: 'gpt-4o' },
};

/** The publication a plan is built for: backend -> fragment -> api -> apiPolicy -> product -> product link. */
export function publicationDesired(spec: PublicationFragmentSpec = SPEC, displayName = 'GPT-4o'): DesiredResource[] {
  const frag = renderPublicationFragment(spec);
  const pol = renderApiPolicy({ fragmentId: `loom-pub-${spec.slug}` });
  return [
    { resourceType: 'backend', name: spec.backendId, facets: { kind: 'backend', host: 'models.example.test' }, payload: { kind: 'single', url: 'https://models.example.test/openai' } },
    { resourceType: 'fragment', name: `loom-pub-${spec.slug}`, facets: frag.facets, payload: { renderer: 'publication', spec }, warnings: frag.warnings },
    { resourceType: 'api', name: `loom-api-${spec.slug}`, displayName, facets: { kind: 'api', path: 'openai' }, payload: { displayName, path: 'openai' } },
    { resourceType: 'apiPolicy', name: `loom-api-${spec.slug}`, facets: pol.facets, payload: { renderer: 'api-policy', spec: { fragmentId: `loom-pub-${spec.slug}` } } },
    { resourceType: 'product', name: `loom-prod-${spec.slug}`, displayName, facets: { kind: 'product', subscriptionRequired: true }, payload: { displayName } },
    { resourceType: 'productApi', name: `loom-prod-${spec.slug}/loom-api-${spec.slug}`, facets: { kind: 'productApi' }, payload: {} },
  ];
}

export interface Harness {
  deps: EngineDeps;
  gw: FakeGateway;
  repo: InMemoryApiplaneRepo<ApiplaneDoc>;
  registry: StepRegistry;
  gateways: Map<string, ReturnType<typeof gatewayDoc>>;
  clock: { t: number };
  locks: LockRepo;
  plan(desired?: DesiredResource[], priorOwnership?: string[], kind?: PlanDoc['kind']): Promise<PlanDoc>;
  runs(): Promise<RunDoc[]>;
}

export function harness(over: { gateway?: Partial<GatewayDoc>; leaseTtlMs?: number } = {}): Harness {
  const gw = new FakeGateway();
  const repo = new InMemoryApiplaneRepo<ApiplaneDoc>();
  const registry = createStepRegistry();
  const clock = { t: Date.parse('2026-12-19T10:00:00Z') };
  const gateways = new Map([[GW_ID, gatewayDoc(over.gateway)]]);
  let n = 0;
  const fp = environmentFingerprint({ gatewayEnv: null, resourceEnv: null, requireClassification: false });
  // Test lock repo: the claim in create() is synchronous like a Cosmos create; replaceIfHolder checks the holder.
  const taken = new Set<string>();
  const locks: LockRepo = {
    get: (t, i) => repo.get(t, i) as Promise<WriteLockDoc | undefined>,
    list: (t, d) => repo.list(t, d) as Promise<WriteLockDoc[]>,
    upsert: async (d) => (await repo.upsert(d)) as WriteLockDoc,
    remove: async (t, i) => { taken.delete(i); return repo.remove(t, i); },
    create: async (d) => { if (taken.has(d.id)) return false; taken.add(d.id); if (await repo.get(d.tenantId, d.id)) return false; await repo.upsert(d); return true; },
    replaceIfHolder: async (d, run) => { const cur = (await repo.get(d.tenantId, d.id)) as WriteLockDoc | undefined; if (!cur || cur.runId !== run) return false; await repo.upsert(d); return true; },
  };
  const deps: EngineDeps = {
    repo,
    locks,
    gateways: { get: async (_t, id) => gateways.get(id) },
    clientFor: () => gw,
    registry,
    context: async () => ({ environmentFingerprint: fp, appliedVersion: 1 }),
    now: () => clock.t,
    newId: () => String(++n),
    sleep: async () => { clock.t += 1; },
    env: {},
    leaseTtlMs: over.leaseTtlMs,
    settleMs: 1,
  };
  return {
    deps, gw, repo, registry, gateways, clock, locks,
    plan: (desired = publicationDesired(), priorOwnership = [], kind = 'publish') => createPlan(
      { repo: repo as unknown as ApiplaneRepo<PlanDoc>, registry, client: gw, now: () => clock.t, newId: () => String(++n) },
      { tenantId: TENANT, gatewayId: GW_ID, kind, ownerKey: 'pub-1', desired, priorOwnership, environmentFingerprint: fp, appliedVersion: 1, actor: 'tester' },
    ),
    runs: async () => (await repo.list(TENANT)).filter((d) => d.docType === 'publishRun' || d.docType === 'deploymentRun') as RunDoc[],
  };
}
