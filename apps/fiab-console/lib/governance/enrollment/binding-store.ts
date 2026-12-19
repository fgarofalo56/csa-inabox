/**
 * governance-bindings store: `upsertBinding` + `getBindingBySource` (PRP W2 s9).
 *
 * The Cosmos etag is the per-binding lease (DESIGN s5.2 "Concurrency"): every replace is
 * IfMatch(etag); a 412/409 means another enroller (sweep vs inline create) won, so we
 * re-read, re-fold and retry, bounded, then fail closed. A fold that changes nothing does
 * NOT write, so an idempotent second `enroll` leaves the etag untouched.
 */
import { createHash } from 'node:crypto';
import type { GovernanceBinding } from './types';

export const MAX_LEASE_RETRIES = 4;

export class BindingConflictError extends Error {
  constructor(public readonly status: 404 | 409 | 412) {
    super(status === 409 ? 'binding already exists' : status === 404 ? 'binding vanished before replace' : 'binding etag precondition failed');
    this.name = 'BindingConflictError';
  }
}

export class BindingLeaseError extends Error {
  constructor(id: string) {
    super(`lease-conflict: binding ${id} was changed by another enroller ${MAX_LEASE_RETRIES} times in a row`);
    this.name = 'BindingLeaseError';
  }
}

/** The narrow container surface the store needs; the Cosmos adapter and test fakes both implement it. */
export interface BindingDocStore {
  read(id: string, tenantKey: string): Promise<GovernanceBinding | null>;
  /** Throws BindingConflictError(409) when the id exists. Returns the doc with its new etag. */
  create(doc: GovernanceBinding): Promise<GovernanceBinding>;
  /** IfMatch(etag). Throws BindingConflictError(412) on a stale etag. */
  replace(doc: GovernanceBinding, etag: string): Promise<GovernanceBinding>;
  listByTenant(tenantKey: string): Promise<GovernanceBinding[]>;
}

/** Binding id: one per (tenant, backing source), never per item. */
export function bindingId(tenantKey: string, backingResourceId: string): string {
  return 'gb-' + createHash('sha256').update(`${tenantKey}|${backingResourceId.toLowerCase()}`).digest('hex').slice(0, 32);
}

/** Key-sorted JSON so key order (spread order, Cosmos round-trip) never decides equality. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Structural equality ignoring what changes without meaning: etag, version, observed.lastReconciled. */
export function sameDesiredState(a: GovernanceBinding, b: GovernanceBinding): boolean {
  const strip = (x: GovernanceBinding) => {
    const { etag: _e, version: _v, ...rest } = x;
    return { ...rest, observed: { ...rest.observed, lastReconciled: undefined } };
  };
  return canonical(strip(a)) === canonical(strip(b));
}

export interface UpsertResult {
  binding: GovernanceBinding;
  /** false = the fold equalled the stored doc and nothing was written. */
  changed: boolean;
}

/**
 * Read the stored doc (or null), apply `fold`, write only when it changed. `fold` must be
 * pure: it is re-run against a fresh read on every lease conflict.
 */
export async function upsertBinding(
  store: BindingDocStore,
  tenantKey: string,
  backingResourceId: string,
  fold: (current: GovernanceBinding | null) => GovernanceBinding | Promise<GovernanceBinding>,
): Promise<UpsertResult> {
  const id = bindingId(tenantKey, backingResourceId);
  for (let attempt = 0; attempt < MAX_LEASE_RETRIES; attempt++) {
    const current = await store.read(id, tenantKey);
    const next = await fold(current);
    if (current && sameDesiredState(current, next)) return { binding: current, changed: false };
    try {
      if (!current) {
        const created = await store.create({ ...next, id, tenantKey, version: 1, etag: undefined });
        return { binding: created, changed: true };
      }
      // Never send IfMatch '': a stored doc without an etag cannot be leased, so fail closed.
      if (!current.etag) throw new Error(`binding ${id} has no etag; refusing an unconditional replace`);
      const written = await store.replace({ ...next, id, tenantKey, version: current.version + 1 }, current.etag);
      return { binding: written, changed: true };
    } catch (e) {
      if (e instanceof BindingConflictError) continue; // lost the lease: re-read, re-fold
      throw e;
    }
  }
  throw new BindingLeaseError(id);
}

export async function getBindingBySource(
  store: BindingDocStore,
  tenantKey: string,
  backingResourceId: string,
): Promise<GovernanceBinding | null> {
  return store.read(bindingId(tenantKey, backingResourceId), tenantKey);
}

// ---- Cosmos adapter (the real backend) -------------------------------------------------

type CosmosErr = { code?: number; statusCode?: number };
const codeOf = (e: unknown) => (e as CosmosErr)?.code ?? (e as CosmosErr)?.statusCode;

function fromCosmos(resource: any): GovernanceBinding {
  const { _etag, _rid, _self, _ts, _attachments, ...doc } = resource;
  return { ...(doc as GovernanceBinding), etag: _etag };
}
function toCosmos(doc: GovernanceBinding): Record<string, unknown> {
  const { etag: _etag, ...rest } = doc;
  return rest;
}

/** Wrap a Cosmos `Container` (see `governanceBindingsContainer()` in cosmos-client). */
export function cosmosBindingDocStore(container: any): BindingDocStore {
  return {
    async read(id, tenantKey) {
      const { resource } = await container.item(id, tenantKey).read();
      return resource ? fromCosmos(resource) : null;
    },
    async create(doc) {
      try {
        const { resource } = await container.items.create(toCosmos(doc));
        return fromCosmos(resource);
      } catch (e) {
        if (codeOf(e) === 409) throw new BindingConflictError(409);
        throw e;
      }
    },
    async replace(doc, etag) {
      try {
        const { resource } = await container
          .item(doc.id, doc.tenantKey)
          .replace(toCosmos(doc), { accessCondition: { type: 'IfMatch', condition: etag } });
        return fromCosmos(resource);
      } catch (e) {
        if (codeOf(e) === 412) throw new BindingConflictError(412);
        if (codeOf(e) === 404) throw new BindingConflictError(404); // deleted under us: re-read, re-create
        throw e;
      }
    },
    async listByTenant(tenantKey) {
      const { resources } = await container.items
        .query({ query: 'SELECT * FROM c WHERE c.tenantKey = @t', parameters: [{ name: '@t', value: tenantKey }] }, { partitionKey: tenantKey })
        .fetchAll();
      return (resources as unknown[]).map(fromCosmos);
    },
  };
}

/** The production store over the real `governance-bindings` container. */
export async function defaultBindingStore(): Promise<BindingDocStore> {
  const { governanceBindingsContainer } = await import('@/lib/azure/cosmos-client');
  return cosmosBindingDocStore(await governanceBindingsContainer());
}
