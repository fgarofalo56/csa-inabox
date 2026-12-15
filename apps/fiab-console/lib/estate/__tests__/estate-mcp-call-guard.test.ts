/**
 * 2026-12-14 - loom-mcp and loom-mcp-bridge scale to zero with the estate, so a console
 * call to either while the estate is PAUSING/PAUSED must answer "estate is paused"
 * (the wake-guard answer) and must not reach the network, where it would wake the app
 * and time out at the 5 s client budget.
 *
 * Every `it` names the input that breaks it (assertion-design.md). The wiring tests run
 * the REAL `listMcpTools` / `callMcpTool` over a mocked transport, so removing the guard
 * call from either turns its test RED.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

let rows: Array<Record<string, unknown>> = [];
vi.mock('@/lib/azure/cosmos-client', () => ({
  maintenanceJobsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: rows }) }) },
  }),
}));
vi.mock('@azure/identity', () => ({
  ChainedTokenCredential: class { async getToken() { return { token: 'tok' }; } },
  DefaultAzureCredential: class { async getToken() { return { token: 'tok' }; } },
  ManagedIdentityCredential: class { async getToken() { return { token: 'tok' }; } },
}));
vi.mock('@/lib/azure/aca-managed-identity', () => ({
  AcaManagedIdentityCredential: class { async getToken() { return { token: 'tok' }; } },
}));
vi.mock('@/lib/azure/cloud-endpoints', () => ({
  kvScope: () => 'https://vault.azure.net/.default',
  kvSuffix: () => 'vault.azure.net',
}));
const fetchMock = vi.fn();
vi.mock('@/lib/azure/fetch-with-timeout', () => ({
  fetchWithTimeout: (...a: unknown[]) => fetchMock(...a),
  LLM_FETCH_TIMEOUT_MS: 30_000,
}));

import { assertEstateAllowsMcpCall, isEstatePausedError, pausableMcpAppOf } from '../estate-wake-guard';
import { clearStateCache, __setStateCacheClock } from '../estate-state-cache';
import { listMcpTools, callMcpTool } from '@/lib/azure/mcp-client';

const paused = (state: string) => [{ state, createdBy: 'frank@contoso.com', createdAt: '2026-12-14T10:00:00.000Z', pausedAt: '2026-12-14T10:05:00.000Z' }];
const MCP = 'https://loom-mcp.internal.example.azurecontainerapps.io/mcp';
const BRIDGE = 'https://loom-mcp-bridge.internal.example.azurecontainerapps.io/servers/github';

beforeEach(() => {
  rows = [];
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('network reached'));
  clearStateCache();
  __setStateCacheClock(null);
});

describe('pausableMcpAppOf', () => {
  // Breaks if: the match becomes a prefix/substring (loom-mcp-github-x would be treated as the built-in) or stops matching a short name.
  it.each([
    [MCP, 'loom-mcp'],
    [BRIDGE, 'loom-mcp-bridge'],
    ['http://loom-mcp-bridge:8080/servers', 'loom-mcp-bridge'],
    ['https://LOOM-MCP.example.com', 'loom-mcp'],
    ['https://loom-mcp-github-ab12.example.com/mcp', null],
    ['https://mcp.contoso.com/loom-mcp', null],
    ['https://example.com/', null],
    ['not a url', null],
  ])('%s -> %s', (endpoint, app) => {
    expect(pausableMcpAppOf(endpoint)).toBe(app);
  });
});

describe('the real client verbs', () => {
  // Breaks if: the guard call is removed from listMcpTools -> the promise rejects with "network reached", not the estate error.
  it.each(['PAUSING', 'PAUSED'])('listMcpTools to loom-mcp while %s answers "estate is paused" and never touches the network', async (state) => {
    rows = paused(state);
    const e = await listMcpTools(MCP, 'header', 'x').catch((err) => err);
    expect(isEstatePausedError(e)).toBe(true);
    expect((e as Error).message).toContain(`The estate is ${state}`);
    expect((e as Error).message).toContain('waking the Loom MCP server app (loom-mcp) is refused');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if: the guard call is removed from callMcpTool, or the bridge is not covered.
  it('callMcpTool to loom-mcp-bridge while PAUSED answers "estate is paused" and never touches the network', async () => {
    rows = paused('PAUSED');
    const e = await callMcpTool(BRIDGE, 'search', {}, 'header', 'x').catch((err) => err);
    expect(isEstatePausedError(e)).toBe(true);
    expect((e as Error).message).toContain('waking the Loom MCP bridge app (loom-mcp-bridge) is refused');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Breaks if: the guard blocks regardless of state -> these would reject with the estate error instead of reaching the network.
  it.each(['RUNNING', 'RESUMING', 'RESUME_FAILED'])('while %s the call proceeds to the network', async (state) => {
    rows = paused(state);
    const e = await listMcpTools(MCP, 'header', 'x').catch((err) => err);
    expect(isEstatePausedError(e)).toBe(false);
    expect((e as Error).message).toContain('network reached');
    expect(fetchMock).toHaveBeenCalled();
  });

  // Breaks if: the guard covers every MCP endpoint -> an external server (or a catalog-deployed app) would be refused while paused.
  it.each([
    'https://mcp.contoso.com/mcp',
    'https://loom-mcp-github-ab12.example.azurecontainerapps.io/mcp',
  ])('while PAUSED, %s is NOT refused', async (endpoint) => {
    rows = paused('PAUSED');
    const e = await listMcpTools(endpoint, 'header', 'x').catch((err) => err);
    expect(isEstatePausedError(e)).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('assertEstateAllowsMcpCall', () => {
  // Breaks if: a non-Loom endpoint reads the estate state at all (it must be a no-op).
  it('is a no-op for an endpoint that is not a Loom MCP app, even while PAUSED', async () => {
    rows = paused('PAUSED');
    await expect(assertEstateAllowsMcpCall('https://mcp.contoso.com/mcp')).resolves.toBeUndefined();
  });
});
