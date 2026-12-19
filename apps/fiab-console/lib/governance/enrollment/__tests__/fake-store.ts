/**
 * TEST-ONLY in-memory BindingDocStore with real Cosmos etag semantics (create 409 on an
 * existing id, replace 412 on a stale etag, a fresh etag on every write). Not product code.
 */
import { BindingConflictError, type BindingDocStore } from '../binding-store';
import type { GovernanceBinding } from '../types';

export class FakeBindingStore implements BindingDocStore {
  docs = new Map<string, GovernanceBinding>();
  private counter = 0;
  writes = 0;
  /** runs once, between the next `read` and the following write: simulates a concurrent enroller. */
  onNextRead?: (s: FakeBindingStore) => void;

  private key(id: string, t: string) { return `${t}|${id}`; }
  private stamp(doc: GovernanceBinding): GovernanceBinding {
    this.writes++;
    return { ...doc, etag: `etag-${++this.counter}` };
  }
  async read(id: string, t: string) {
    const d = this.docs.get(this.key(id, t));
    const out = d ? structuredClone(d) : null;
    const hook = this.onNextRead;
    this.onNextRead = undefined;
    hook?.(this);
    return out;
  }
  /** a competing writer: mutate a stored doc and move its etag, as another enroller's replace would. */
  competingWrite(t: string, fn: (d: GovernanceBinding) => GovernanceBinding) {
    const [k, cur] = [...this.docs.entries()].find(([, d]) => d.tenantKey === t)!;
    this.docs.set(k, structuredClone(this.stamp(fn(structuredClone(cur)))));
  }
  async create(doc: GovernanceBinding) {
    const k = this.key(doc.id, doc.tenantKey);
    if (this.docs.has(k)) throw new BindingConflictError(409);
    const s = this.stamp(doc);
    this.docs.set(k, structuredClone(s));
    return s;
  }
  async replace(doc: GovernanceBinding, etag: string) {
    const k = this.key(doc.id, doc.tenantKey);
    if (this.docs.get(k)?.etag !== etag) throw new BindingConflictError(412);
    const s = this.stamp(doc);
    this.docs.set(k, structuredClone(s));
    return s;
  }
  async listByTenant(t: string) {
    return [...this.docs.values()].filter((d) => d.tenantKey === t).map((d) => structuredClone(d));
  }
}
