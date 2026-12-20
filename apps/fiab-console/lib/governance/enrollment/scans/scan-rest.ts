/**
 * Real Purview scanning-plane port (`ScanPlane`). Lives here, not in `purview-client.ts`, because
 * that file is size-frozen (check-file-size ceiling); it reuses the client's exported writers
 * (`registerDataSource`, `triggerScanRun`) and adds only the calls the client lacks: scan GET with
 * scope, trigger PUT/GET, run GET with statistics, scan DELETE.
 *
 * Endpoint: `purviewBaseSync(account)` from purview-endpoints = cloud-correct host
 * (`*.purview.azure.com` Commercial, `*.purview.azure.us` in the US Government clouds, or the
 * ARM-resolved / LOOM_PURVIEW_ENDPOINT value). Token scope is cloud-invariant (W0-RECEIPT).
 * Scan-plane api-version 2022-07-01-preview, the version proven live (purview-client.ts:1855).
 */
import { ChainedTokenCredential, DefaultAzureCredential, ManagedIdentityCredential } from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import { normalizePurviewAccountName, purviewBaseSync } from '@/lib/azure/purview-endpoints';
import type { RunView, ScanLevel, ScanPlane, ScanSchedule, ScanView, SourceView, TriggerView } from './types';

const SCAN_API_VERSION = '2022-07-01-preview';
const PURVIEW_SCOPE = 'https://purview.azure.net/.default';

/** Minimal error shape the classifier reads (`status`); same name as the client's for log grep. */
export class ScanRestError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
    this.name = 'PurviewError';
  }
}

let cred: ChainedTokenCredential | DefaultAzureCredential | undefined;
function credential() {
  if (cred) return cred;
  const id = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
  cred = id
    ? new ChainedTokenCredential(new AcaManagedIdentityCredential(), new ManagedIdentityCredential({ clientId: id }), new DefaultAzureCredential())
    : new DefaultAzureCredential();
  return cred;
}

function base(): string {
  const raw = process.env.LOOM_PURVIEW_ACCOUNT;
  if (!raw) {
    const err = new Error('Microsoft Purview is not provisioned in this deployment: missing LOOM_PURVIEW_ACCOUNT') as Error & { hint: unknown };
    err.hint = { missingEnvVar: 'LOOM_PURVIEW_ACCOUNT' };
    throw err;
  }
  return purviewBaseSync(normalizePurviewAccountName(raw));
}

async function call(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: any }> {
  const token = await credential().getToken(PURVIEW_SCOPE);
  if (!token?.token) throw new Error('Failed to acquire Purview data-plane token');
  const res = await fetchWithTimeout(`${base()}${path}?api-version=${SCAN_API_VERSION}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token.token}`, 'content-type': 'application/json' },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
  if (res.status === 404 && (init.method ?? 'GET') !== 'PUT') return { status: 404, json };
  if (!res.ok) {
    const code = json?.error?.code;
    const msg = json?.error?.message || json?.message || (typeof json === 'string' && json) || `Purview ${res.status}`;
    throw new ScanRestError(res.status, json, code ? `${code}: ${msg}` : msg);
  }
  return { status: res.status, json };
}

const seg = encodeURIComponent;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export function createRealScanPlane(): ScanPlane {
  return {
    async getSource(name): Promise<SourceView | null> {
      const r = await call(`/scan/datasources/${seg(name)}`);
      if (r.status === 404) return null;
      return { name: r.json?.name ?? name, kind: r.json?.kind, collection: r.json?.properties?.collection?.referenceName };
    },
    async upsertSource(a) {
      const { registerDataSource } = await import('@/lib/azure/purview-client');
      const isArm = /^\/subscriptions\//i.test(a.backingResourceId);
      await registerDataSource({
        name: a.name,
        kind: a.kind,
        properties: {
          collection: { referenceName: a.collection, type: 'CollectionReference' },
          ...(isArm ? { resourceId: a.backingResourceId } : { endpoint: `${a.backingResourceId.replace(/\/$/, '')}/` }),
        },
      });
    },
    async upsertScan(a) {
      await call(`/scan/datasources/${seg(a.sourceName)}/scans/${seg(a.scanName)}`, {
        method: 'PUT',
        body: {
          kind: a.kind,
          properties: {
            scanRulesetName: a.rulesetName,
            scanRulesetType: 'System',
            collection: { referenceName: a.collection, type: 'CollectionReference' },
            ...a.scope,
          },
        },
      });
    },
    async getScan(sourceName, scanName): Promise<ScanView | null> {
      const r = await call(`/scan/datasources/${seg(sourceName)}/scans/${seg(scanName)}`);
      if (r.status === 404) return null;
      const p = r.json?.properties ?? {};
      return { kind: r.json?.kind, rulesetName: p.scanRulesetName, collection: p.collection?.referenceName, properties: p };
    },
    async upsertTrigger({ sourceName, scanName, schedule }: { sourceName: string; scanName: string; schedule: ScanSchedule }) {
      await call(`/scan/datasources/${seg(sourceName)}/scans/${seg(scanName)}/triggers/default`, {
        method: 'PUT',
        body: {
          properties: {
            scanLevel: 'Incremental',
            recurrence: {
              frequency: schedule.frequency,
              interval: schedule.interval,
              startTime: new Date().toISOString(),
              timezone: 'UTC',
              schedule: { hours: [schedule.hour], minutes: [schedule.minute], ...(schedule.weekDays ? { weekDays: schedule.weekDays } : {}) },
            },
          },
        },
      });
    },
    async getTrigger(sourceName, scanName): Promise<TriggerView | null> {
      const r = await call(`/scan/datasources/${seg(sourceName)}/scans/${seg(scanName)}/triggers/default`);
      if (r.status === 404) return null;
      const p = r.json?.properties ?? {};
      return { frequency: p.recurrence?.frequency, interval: num(p.recurrence?.interval), scanLevel: p.scanLevel };
    },
    async startRun({ sourceName, scanName, level }: { sourceName: string; scanName: string; level: ScanLevel }) {
      const { triggerScanRun } = await import('@/lib/azure/purview-client');
      const r = await triggerScanRun(sourceName, scanName, level);
      if (!r.runId) throw new ScanRestError(502, r.raw, 'Purview accepted the run but returned no run id');
      return { runId: r.runId };
    },
    async getRun({ sourceName, scanName, runId }): Promise<RunView | null> {
      const r = await call(`/scan/datasources/${seg(sourceName)}/scans/${seg(scanName)}/runs/${seg(runId)}`);
      if (r.status === 404) return null;
      const stats = r.json?.discoveryExecutionDetails?.statistics?.assets;
      return {
        status: String(r.json?.status ?? ''),
        errorMessage: r.json?.error?.message ?? r.json?.errorMessage,
        discovered: num(stats?.discovered),
        classified: num(stats?.classified),
        failed: num(stats?.failed),
      };
    },
    async deleteScan(sourceName, scanName) {
      const r = await call(`/scan/datasources/${seg(sourceName)}/scans/${seg(scanName)}`, { method: 'DELETE' });
      return r.status !== 404;
    },
  };
}
