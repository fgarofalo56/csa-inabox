/**
 * GET /api/admin/mcp-servers/bridge while the estate is PAUSED (2026-12-14): the bridge app
 * is scaled to zero, so the route answers "estate is paused" at once instead of waking it
 * and reporting "bridge unreachable (timeout)" after 5 s. Each `it` names what breaks it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'admin' } }) }));
vi.mock('@/lib/auth/feature-gate', () => ({ requireTenantAdmin: () => null }));
let rows: Array<Record<string, unknown>> = [];
vi.mock('@/lib/azure/cosmos-client', () => ({
  maintenanceJobsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: rows }) }) },
  }),
}));

import { GET } from '../route';
import { clearStateCache, __setStateCacheClock } from '@/lib/estate/estate-state-cache';

const fetchSpy = vi.fn();
const original = globalThis.fetch;

beforeEach(() => {
  rows = [];
  fetchSpy.mockReset();
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
  clearStateCache();
  __setStateCacheClock(null);
  process.env.LOOM_MCP_BRIDGE_URL = 'http://loom-mcp-bridge:8080';
});
afterEach(() => {
  globalThis.fetch = original;
  delete process.env.LOOM_MCP_BRIDGE_URL;
});

describe('bridge route under an estate pause', () => {
  // Breaks if: the guard is removed from the route -> fetch is called (waking the app) and error reads "bridge unreachable".
  it('PAUSED -> reachable:false, estatePaused:true, the wake-guard sentence, and NO request to the bridge', async () => {
    rows = [{ state: 'PAUSED', createdBy: 'frank@contoso.com', pausedAt: '2026-12-14T10:05:00.000Z' }];
    const body = await (await GET()).json();
    expect(body).toMatchObject({ ok: true, configured: true, reachable: false, estatePaused: true });
    expect(body.error).toContain('The estate is PAUSED');
    expect(body.error).toContain('waking the Loom MCP bridge app (loom-mcp-bridge) is refused');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Breaks if: the route refuses regardless of state (positive control: RUNNING must reach the bridge).
  it('RUNNING -> the bridge catalog is fetched and returned', async () => {
    rows = [];
    fetchSpy.mockResolvedValue({ ok: true, status: 200, json: async () => ({ servers: [{ id: 'github', displayName: 'GitHub' }] }) });
    const body = await (await GET()).json();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ reachable: true, servers: [{ id: 'github', name: 'GitHub', endpoint: 'http://loom-mcp-bridge:8080/servers/github' }] });
    expect(body.estatePaused).toBeUndefined();
  });
});
