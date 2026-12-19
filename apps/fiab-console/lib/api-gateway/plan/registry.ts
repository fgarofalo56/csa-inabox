/**
 * Step registry: the extension point of the plan engine (W2-1, ADR-002).
 *
 * MODULE CONTRACT (read plan/README block in plan.ts for the full design note):
 *  - A *step type* = { type, rank, handler }. `rank` is the dependency order (named values 100 ->
 *    subscriptions 1000); deletes run in reverse rank. A step handler knows how to read / write /
 *    remove ONE kind of APIM resource through `ApimClientLike`.
 *  - A *contributor* = { id, contribute(input) -> DesiredResource[] }. Publications (W2c), governed
 *    access (W3b) and the budget block-list step (W5) register contributors and, if they need a new
 *    resource kind, step types and policy renderers. They never edit plan.ts / apply.ts / rollback.ts.
 *  - A *policy renderer* turns structured spec -> { xml, facets, sha256 } at WRITE time. Plans carry the
 *    spec and the facets, never the XML (ADR-003).
 *
 * `ApimClientLike` is everything the engine does to a gateway. Production = `realApimClient(resourceId)`
 * (apim-client.ts, real ARM REST). Tests inject an in-memory gateway that records every write.
 */
import type { DesiredResource, PlanResourceType, PlanStep, RunDoc } from '../types';
import { renderApiPolicy, renderPublicationFragment, type ApiPolicySpec, type PublicationFragmentSpec } from '../policy/publication';
import { sha256Hex, type RenderedPolicy } from '../policy/common';

/** What a read says about one resource. `contentSha256` is set for XML-bearing resources (fragment, API policy). */
export interface ObservedResource {
  exists: boolean;
  contentSha256?: string;
}

export interface ApimNamedValueWrite {
  displayName: string;
  /** Inline, non-secret values only (e.g. the block list). A secret is refused: use keyVault. */
  value?: string;
  secret?: boolean;
  keyVault?: { secretIdentifier: string; identityClientId?: string };
  tags?: string[];
}

export interface ApimClientLike {
  /**
   * Run `fn` so every PUT inside it is create-only (`If-None-Match: *`): a resource someone else created after the
   * engine read it answers 412 instead of being overwritten. Required, never optional: a client that cannot
   * guarantee it must not be usable by apply().
   */
  createOnly<T>(fn: () => Promise<T>): Promise<T>;
  getNamedValue(id: string): Promise<unknown | null>;
  putNamedValue(id: string, body: ApimNamedValueWrite): Promise<void>;
  deleteNamedValue(id: string): Promise<void>;
  getBackend(id: string): Promise<unknown | null>;
  putBackend(id: string, body: Record<string, unknown>): Promise<void>;
  deleteBackend(id: string): Promise<void>;
  getFragment(id: string): Promise<{ xml: string } | null>;
  putFragment(id: string, body: { xml: string; description?: string }): Promise<void>;
  deleteFragment(id: string): Promise<void>;
  getApi(id: string): Promise<unknown | null>;
  putApi(id: string, body: Record<string, unknown>): Promise<void>;
  deleteApi(id: string): Promise<void>;
  getOperation(apiId: string, operationId: string): Promise<unknown | null>;
  putOperation(apiId: string, operationId: string, body: Record<string, unknown>): Promise<void>;
  deleteOperation(apiId: string, operationId: string): Promise<void>;
  getApiPolicy(apiId: string): Promise<{ xml: string } | null>;
  putApiPolicy(apiId: string, xml: string): Promise<void>;
  deleteApiPolicy(apiId: string): Promise<void>;
  getProduct(id: string): Promise<unknown | null>;
  putProduct(id: string, body: Record<string, unknown>): Promise<void>;
  deleteProduct(id: string): Promise<void>;
  productHasApi(productId: string, apiId: string): Promise<boolean>;
  addProductApi(productId: string, apiId: string): Promise<void>;
  removeProductApi(productId: string, apiId: string): Promise<void>;
  getSubscription(sid: string): Promise<unknown | null>;
  putSubscription(sid: string, body: Record<string, unknown>): Promise<void>;
  deleteSubscription(sid: string): Promise<void>;
}

export interface StepHandler {
  read(c: ApimClientLike, name: string): Promise<ObservedResource>;
  write(c: ApimClientLike, step: PlanStep, ctx: HandlerContext): Promise<void>;
  remove(c: ApimClientLike, name: string): Promise<void>;
}

export interface HandlerContext {
  render(renderer: string, spec: unknown): RenderedPolicy;
}

export interface StepType {
  type: PlanResourceType;
  /** Dependency rank (lower first). Core ranks are 100..1000 in steps of 100; contributors pick a free value. */
  rank: number;
  handler: StepHandler;
}

export interface StepContributor {
  id: string;
  contribute(input: unknown): DesiredResource[];
}

export type PolicyRenderer = (spec: any) => RenderedPolicy;

/** Re-establishes a deny (e.g. unpublish a model API) for an interrupted run. Registered by contributors that grant access. */
export type RecoveryHook = (ctx: { run: RunDoc; client: ApimClientLike }) => Promise<void>;

export class StepRegistry {
  private readonly types = new Map<string, StepType>();
  private readonly contributors = new Map<string, StepContributor>();
  private readonly renderers = new Map<string, PolicyRenderer>();
  private readonly hooks: RecoveryHook[] = [];

  registerType(t: StepType): void {
    if (this.types.has(t.type)) throw new Error(`Step type "${t.type}" is already registered`);
    this.types.set(t.type, t);
  }

  registerContributor(c: StepContributor): void {
    if (this.contributors.has(c.id)) throw new Error(`Step contributor "${c.id}" is already registered`);
    this.contributors.set(c.id, c);
  }

  registerRenderer(name: string, fn: PolicyRenderer): void {
    if (this.renderers.has(name)) throw new Error(`Policy renderer "${name}" is already registered`);
    this.renderers.set(name, fn);
  }

  registerRecoveryHook(h: RecoveryHook): void {
    this.hooks.push(h);
  }

  recoveryHooks(): readonly RecoveryHook[] {
    return this.hooks;
  }

  /** Throws for an unregistered type: a plan must never contain a step nobody can execute. */
  stepType(type: PlanResourceType): StepType {
    const t = this.types.get(type);
    if (!t) throw new Error(`No step handler is registered for resource type "${type}"`);
    return t;
  }

  rankOf(type: PlanResourceType): number {
    return this.stepType(type).rank;
  }

  contribute(id: string, input: unknown): DesiredResource[] {
    const c = this.contributors.get(id);
    if (!c) throw new Error(`No step contributor "${id}" is registered`);
    return c.contribute(input);
  }

  handlerContext(): HandlerContext {
    return {
      render: (renderer, spec) => {
        const fn = this.renderers.get(renderer);
        if (!fn) throw new Error(`No policy renderer "${renderer}" is registered`);
        return fn(spec);
      },
    };
  }
}

const exists = (v: unknown | null): ObservedResource => ({ exists: v !== null && v !== undefined });
const splitName = (name: string): [string, string] => {
  const i = name.indexOf('/');
  if (i <= 0 || i === name.length - 1) throw new Error(`Step name "${name}" must be "<parent>/<child>"`);
  return [name.slice(0, i), name.slice(i + 1)];
};
const body = (step: PlanStep): Record<string, unknown> => (step.payload ?? {}) as Record<string, unknown>;

const namedValue: StepHandler = {
  read: async (c, n) => exists(await c.getNamedValue(n)),
  write: async (c, s) => {
    const b = body(s) as unknown as ApimNamedValueWrite;
    if (b.secret && b.value !== undefined) {
      throw new Error(`Named value ${s.name}: an inline secret value must not travel in a plan; reference a Key Vault secret instead.`);
    }
    await c.putNamedValue(s.name, b);
  },
  remove: (c, n) => c.deleteNamedValue(n),
};
const backendLike = (put: 'putBackend'): StepHandler => ({
  read: async (c, n) => exists(await c.getBackend(n)),
  write: (c, s) => c[put](s.name, body(s)),
  remove: (c, n) => c.deleteBackend(n),
});
const fragment: StepHandler = {
  read: async (c, n) => {
    const f = await c.getFragment(n);
    return f ? { exists: true, contentSha256: sha256Hex(f.xml) } : { exists: false };
  },
  write: async (c, s, ctx) => {
    const p = body(s) as { renderer: string; spec: unknown; description?: string };
    const r = ctx.render(p.renderer, p.spec);
    await c.putFragment(s.name, { xml: r.xml, description: p.description });
  },
  remove: (c, n) => c.deleteFragment(n),
};
const api: StepHandler = {
  read: async (c, n) => exists(await c.getApi(n)),
  write: (c, s) => c.putApi(s.name, body(s)),
  remove: (c, n) => c.deleteApi(n),
};
const operation: StepHandler = {
  read: async (c, n) => exists(await c.getOperation(...splitName(n))),
  write: (c, s) => c.putOperation(...splitName(s.name), body(s)),
  remove: (c, n) => c.deleteOperation(...splitName(n)),
};
const apiPolicy: StepHandler = {
  read: async (c, n) => {
    const p = await c.getApiPolicy(n);
    return p ? { exists: true, contentSha256: sha256Hex(p.xml) } : { exists: false };
  },
  write: async (c, s, ctx) => {
    const p = body(s) as { renderer: string; spec: unknown };
    await c.putApiPolicy(s.name, ctx.render(p.renderer, p.spec).xml);
  },
  remove: (c, n) => c.deleteApiPolicy(n),
};
const product: StepHandler = {
  read: async (c, n) => exists(await c.getProduct(n)),
  write: (c, s) => c.putProduct(s.name, body(s)),
  remove: (c, n) => c.deleteProduct(n),
};
const productApi: StepHandler = {
  read: async (c, n) => ({ exists: await c.productHasApi(...splitName(n)) }),
  write: (c, s) => c.addProductApi(...splitName(s.name)),
  remove: (c, n) => c.removeProductApi(...splitName(n)),
};
const subscription: StepHandler = {
  read: async (c, n) => exists(await c.getSubscription(n)),
  write: (c, s) => c.putSubscription(s.name, body(s)),
  remove: (c, n) => c.deleteSubscription(n),
};

export const CORE_STEP_TYPES: StepType[] = [
  { type: 'namedValue', rank: 100, handler: namedValue },
  { type: 'backend', rank: 200, handler: backendLike('putBackend') },
  { type: 'backendPool', rank: 300, handler: backendLike('putBackend') },
  { type: 'fragment', rank: 400, handler: fragment },
  { type: 'api', rank: 500, handler: api },
  { type: 'operation', rank: 600, handler: operation },
  { type: 'apiPolicy', rank: 700, handler: apiPolicy },
  { type: 'product', rank: 800, handler: product },
  { type: 'productApi', rank: 900, handler: productApi },
  { type: 'subscription', rank: 1000, handler: subscription },
];

export function createStepRegistry(): StepRegistry {
  const r = new StepRegistry();
  for (const t of CORE_STEP_TYPES) r.registerType(t);
  r.registerRenderer('publication', (spec: PublicationFragmentSpec) => renderPublicationFragment(spec));
  r.registerRenderer('api-policy', (spec: ApiPolicySpec) => renderApiPolicy(spec));
  return r;
}

/** Process-wide registry that later PRPs register into at module load. Tests build their own with createStepRegistry(). */
export const defaultStepRegistry: StepRegistry = createStepRegistry();

/** Read every resource a set of desired entries addresses. Keys are "<type>:<name>". */
export async function observeResources(
  client: ApimClientLike,
  registry: StepRegistry,
  refs: Array<{ resourceType: PlanResourceType; name: string }>,
): Promise<Record<string, ObservedResource>> {
  const out: Record<string, ObservedResource> = {};
  for (const r of refs) {
    out[`${r.resourceType}:${r.name}`] = await registry.stepType(r.resourceType).handler.read(client, r.name);
  }
  return out;
}

/**
 * Production client: real APIM ARM REST through lib/azure/apim-client.ts, retargeted at one gateway with
 * withApimGateway. apim-client is imported lazily so the pure engine modules load without the Azure SDK.
 */
export function realApimClient(resourceId: string): ApimClientLike {
  const m = () => import('@/lib/azure/apim-client');
  const pc = () => import('./apim-plan-client');
  const on = async <T>(fn: (c: Awaited<ReturnType<typeof m>>) => Promise<T>): Promise<T> => {
    const c = await m();
    return c.withApimGateway(resourceId, () => fn(c));
  };
  return {
    createOnly: async (fn) => (await pc()).withApimCreateOnly(fn),
    getNamedValue: (id) => on((c) => c.getNamedValue(id)),
    putNamedValue: (id, b) => on(async (c) => {
      if (b.keyVault) await (await pc()).putKeyVaultNamedValue(resourceId, id, { displayName: b.displayName, secretIdentifier: b.keyVault.secretIdentifier, identityClientId: b.keyVault.identityClientId, tags: b.tags });
      else await c.upsertNamedValue(id, { displayName: b.displayName, value: b.value, secret: b.secret, tags: b.tags });
    }),
    deleteNamedValue: (id) => on((c) => c.deleteNamedValue(id)),
    getBackend: (id) => on((c) => c.getBackend(id)),
    putBackend: (id, b) => on(async (c) => { await (await pc()).putBackendForPlane(resourceId, id, b as unknown as Parameters<Awaited<ReturnType<typeof pc>>['putBackendForPlane']>[2]); }),
    deleteBackend: (id) => on((c) => c.deleteBackend(id)),
    getFragment: async (id) => (await (await pc()).getPolicyFragment(resourceId, id)),
    putFragment: async (id, b) => { await (await pc()).putPolicyFragment(resourceId, id, b); },
    deleteFragment: async (id) => { await (await pc()).deletePolicyFragment(resourceId, id); },
    getApi: (id) => on((c) => c.getApi(id)),
    putApi: (id, b) => on(async (c) => { await c.upsertApi(id, b as unknown as Parameters<typeof c.upsertApi>[1]); }),
    deleteApi: (id) => on((c) => c.deleteApi(id)),
    getOperation: (a, o) => on((c) => c.getOperation(a, o)),
    putOperation: (a, o, b) => on(async (c) => { await c.upsertOperation(a, o, b as unknown as Parameters<typeof c.upsertOperation>[2]); }),
    deleteOperation: (a, o) => on((c) => c.deleteOperation(a, o)),
    getApiPolicy: (id) => on(async (c) => {
      const p = await c.getPolicy(`apis/${encodeURIComponent(id)}`);
      return p && p.value ? { xml: p.value } : null;
    }),
    putApiPolicy: (id, xml) => on(async (c) => { await c.upsertPolicy(`apis/${encodeURIComponent(id)}`, xml); }),
    deleteApiPolicy: async (id) => { await (await pc()).deleteApiPolicy(resourceId, id); },
    getProduct: (id) => on((c) => c.getProduct(id)),
    putProduct: (id, b) => on(async (c) => { await c.upsertProduct(id, b as unknown as Parameters<typeof c.upsertProduct>[1]); }),
    deleteProduct: (id) => on((c) => c.deleteProduct(id)),
    productHasApi: (p, a) => on(async (c) => (await c.listProductApis(p)).some((x) => x.name === a)),
    addProductApi: (p, a) => on((c) => c.addApiToProduct(p, a)),
    removeProductApi: (p, a) => on((c) => c.removeApiFromProduct(p, a)),
    getSubscription: (sid) => on((c) => c.getSubscription(sid)),
    putSubscription: (sid, b) => on(async (c) => { await c.createSubscription({ ...(b as object), sid } as Parameters<typeof c.createSubscription>[0]); }),
    deleteSubscription: (sid) => on((c) => c.deleteSubscription(sid)),
  };
}

/**
 * Error bounding for plan/run documents: status + trimmed message, never a response body or header.
 * An ApimError is recognised structurally (numeric `status` and a `body`), so this module does not
 * import apim-client.
 */
export function boundError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const flat = msg.replace(/\s+/g, ' ').trim().slice(0, 300);
  const status = (e as { status?: unknown } | null)?.status;
  return e instanceof Error && typeof status === 'number' && 'body' in e ? `APIM ${status}: ${flat}` : flat;
}
