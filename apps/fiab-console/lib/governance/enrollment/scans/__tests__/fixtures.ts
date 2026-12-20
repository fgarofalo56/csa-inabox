/** TEST-ONLY: a recording fake ScanPlane with in-memory Purview state, and binding builders. */
import { enroll } from '../../enroll';
import { sessionTenantKey, type EnrollItem, type GovernanceBinding } from '../../types';
import { FakeBindingStore } from '../../__tests__/fake-store';
import type { RunView, ScanPlane, ScanView, SourceView, TriggerView } from '../types';

export const T = sessionTenantKey('tid-1');
export const CLUSTER = 'https://kc1.eastus.kusto.windows.net';

export async function adxBinding(opts: { ws?: string; id?: string; mutate?: (b: GovernanceBinding) => GovernanceBinding } = {}) {
  const store = new FakeBindingStore();
  const item: EnrollItem = {
    id: opts.id ?? 'db1', type: 'kql-database', name: 'db1', workspaceId: opts.ws ?? 'ws1', tenantKey: T, cloud: 'commercial',
    values: { 'provisioning.resourceId': `${CLUSTER}/dbone` },
  };
  const r = await enroll(store, item, 'create');
  if (r.outcome !== 'enrolled') throw new Error(`fixture did not enroll: ${r.outcome}`);
  const b = { ...r.binding, purviewCollection: r.binding.purviewCollection || 'root' };
  return opts.mutate ? opts.mutate(b) : b;
}

export class FakePlane implements ScanPlane {
  calls: string[] = [];
  sources = new Map<string, SourceView>();
  scans = new Map<string, ScanView>();
  triggers = new Map<string, TriggerView>();
  runs: RunView[] = [{ status: 'Succeeded', discovered: 7, classified: 3 }];
  runIdx = 0;
  /** inject a failure on the Nth (1-based) call of a method name; `times` consecutive calls. */
  failures: Record<string, { err: unknown; times: number }> = {};
  /** make a write silently not stick (read-back lies) */
  dropScanWrites = false;
  private maybeFail(m: string) {
    this.calls.push(m);
    const f = this.failures[m];
    if (f && f.times > 0) { f.times--; throw f.err; }
  }
  async getSource(n: string) { this.maybeFail('getSource'); return this.sources.get(n) ?? null; }
  async upsertSource(a: { name: string; kind: string; collection: string }) {
    this.maybeFail('upsertSource'); this.sources.set(a.name, { name: a.name, kind: a.kind, collection: a.collection });
  }
  async upsertScan(a: { sourceName: string; scanName: string; kind: string; rulesetName: string; collection: string; scope: Record<string, unknown> }) {
    this.maybeFail('upsertScan');
    if (this.dropScanWrites) return;
    this.scans.set(`${a.sourceName}/${a.scanName}`, { kind: a.kind, rulesetName: a.rulesetName, collection: a.collection, properties: a.scope });
  }
  async getScan(s: string, n: string) { this.maybeFail('getScan'); return this.scans.get(`${s}/${n}`) ?? null; }
  async upsertTrigger(a: { sourceName: string; scanName: string; schedule: { frequency: string; interval: number } }) {
    this.maybeFail('upsertTrigger'); this.triggers.set(`${a.sourceName}/${a.scanName}`, { frequency: a.schedule.frequency, interval: a.schedule.interval });
  }
  async getTrigger(s: string, n: string) { this.maybeFail('getTrigger'); return this.triggers.get(`${s}/${n}`) ?? null; }
  async startRun() { this.maybeFail('startRun'); return { runId: `run-${++this.runIdx}` }; }
  async getRun() { this.maybeFail('getRun'); return this.runs[Math.min(this.runIdx - 1, this.runs.length - 1)] ?? null; }
  async deleteScan(s: string, n: string) { this.maybeFail('deleteScan'); return this.scans.delete(`${s}/${n}`); }
}

export const fastDeps = { sleep: async () => {}, retry: { sleep: async () => {}, random: () => 0.5 }, poll: { maxPolls: 3, intervalMs: 0 } };
export const httpErr = (status: number, message: string) => Object.assign(new Error(message), { status });
