/**
 * ARM takes a query key in the delete URL, so failures are scrubbed before they
 * leave `deleteQueryKey`.
 */
import { describe, it, expect, vi } from 'vitest';

const KEY = 'qk-VALUE+not/real=';
const h = vi.hoisted(() => ({ fetch: null as any }));

vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: (...a: unknown[]) => h.fetch(...a) }));
vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 't' }; } }
  return { ChainedTokenCredential: Cred, DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({
  AcaManagedIdentityCredential: class { async getToken() { return { token: 't' }; } },
}));

import { deleteQueryKey } from '../aisearch-admin';

const cfg = { subscriptionId: 's', resourceGroup: 'r', serviceName: 'n' } as any;

async function failure(): Promise<any> {
  try { await deleteQueryKey(KEY, cfg); } catch (e) { return e; }
  throw new Error('expected a failure');
}

describe('deleteQueryKey failures', () => {
  // Breaks if the raw error is rethrown: its text carries the URL.
  it('drops the value from a transport error that names the URL', async () => {
    h.fetch = vi.fn(async (url: string) => { throw new Error(`Request to ${url} timed out`); });
    const e = await failure();
    expect(e.message).toContain('timed out');
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain(encodeURIComponent(KEY));
    expect(e.url).toBeUndefined();
  });

  it('drops the value from an ARM error body, keeping the status', async () => {
    h.fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: `No query key ${KEY}` } }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    ));
    const e = await failure();
    expect(e.status).toBe(404);
    expect(e.message).toContain('No query key ***');
    expect(JSON.stringify([e.message, e.body ?? null])).not.toContain(KEY);
  });
});
