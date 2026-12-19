/**
 * GET /api/admin/gates returns the probe gates (#5201) with a LIVE status and
 * the Fix-it metadata, and reports 'unknown' (never configured) when the probe
 * cannot establish a finding.
 *
 * The probes run for real; only the seams are mocked: the Cosmos-backed
 * gateway registry (`listGateways`) and the ARM port.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GW_ID, OID, READER_PERMS, armDouble } from '@/lib/api-gateway/registry/__tests__/arm-double';

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'oid-test', upn: 'u@t.com' }, exp: Date.now() / 1000 + 3600 }),
  tenantScopeId: (s: any) => s?.claims?.tid ?? s?.claims?.oid,
}));
vi.mock('@/lib/auth/feature-gate', () => ({ enforceCapability: async () => null }));
vi.mock('@/lib/admin/env-apply', () => ({
  envWriteAvailability: () => ({ platform: 'aca', writeConfigured: true, writeError: undefined }),
}));

const listGateways = vi.fn();
vi.mock('@/lib/api-gateway/registry/gateway-service', () => ({
  listGateways: (...a: unknown[]) => listGateways(...a),
}));
vi.mock('@/lib/api-gateway/registry/deps', () => ({ registryDeps: () => ({}) }));
let permissions: ReturnType<typeof armDouble> | undefined;
vi.mock('@/lib/api-gateway/registry/arm-port', () => ({ hostArmPort: () => permissions }));

const GW = {
  id: 'gw-1',
  displayName: 'apim-test',
  resourceId: GW_ID,
  cloud: 'AzureCloud',
  managementMode: 'observe',
  access: { canRead: true, canWrite: false, checkedAt: '2026-12-19T00:00:00.000Z', source: 'permissions', principalId: OID },
};

async function get() {
  const { GET } = await import('../route');
  const res = await GET(new Request('http://localhost/api/admin/gates') as any, { params: Promise.resolve({}) } as any);
  return (await res.json()) as any;
}

beforeEach(() => {
  vi.resetModules();
  listGateways.mockReset();
});
afterEach(() => vi.resetModules());

describe('GET /api/admin/gates: probe gates', () => {
  it('lists the three api-gateway gates with live status from the probe (Reader at scope => role gates configured)', async () => {
    listGateways.mockResolvedValue([GW]);
    permissions = armDouble({ permissions: READER_PERMS });
    const j = await get();
    expect(j, JSON.stringify(j).slice(0, 300)).toMatchObject({ ok: true });
    const byId = new Map<string, any>(j.gates.map((g: any) => [g.id, g]));
    // Breaks if the probe family is not part of the route's registry (index import dropped).
    expect(byId.get('api-gateway.gateway-role')).toMatchObject({ kind: 'probe', status: 'configured' });
    expect(byId.get('api-gateway.monitoring-reader')).toMatchObject({ kind: 'probe', status: 'configured' });
    // Commercial offers GatewayLlmLogs, so the declared-gap gate is configured here.
    expect(byId.get('api-gateway.llm-logs-unavailable')).toMatchObject({ kind: 'probe', status: 'configured' });
    expect(j.count).toBe(j.gates.length);
  });

  it('a failing probe is blocked, carries the exact az grant as fixScript and keeps its role-grant Fix-it', async () => {
    listGateways.mockResolvedValue([GW]);
    permissions = armDouble({ permissions: [{ actions: ['Microsoft.Storage/*'], notActions: [] }] });
    const j = await get();
    const g = j.gates.find((x: any) => x.id === 'api-gateway.gateway-role');
    expect(g.status).toBe('blocked');
    expect(g.fixit.kind).toBe('role-grant');
    expect(g.fixScript).toContain(`--assignee-object-id ${OID}`);
    expect(g.fixScript).toContain(`--scope ${GW_ID}`);
    expect(j.blocked).toBeGreaterThanOrEqual(1);
  });

  it('MUTATION (registry read throws): the probe gates are unknown with a true reason, not configured; env gates still evaluate', async () => {
    listGateways.mockRejectedValue(new Error('cosmos unreachable'));
    permissions = armDouble({ permissions: READER_PERMS });
    const j = await get();
    const probes = j.gates.filter((g: any) => g.kind === 'probe');
    expect(probes.map((g: any) => g.status)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(probes[0].detail).toContain('cosmos unreachable');
    expect(probes[0].detail).toContain('Nothing was established');
    // Breaks if unknown probes are folded into the configured count.
    expect(j.unknown).toBe(3);
    const envConfigured = j.gates.filter((g: any) => g.kind === 'env' && g.status === 'configured').length;
    expect(j.configured).toBe(envConfigured);
  });

  it('the declared-gap gate has Fix-it kind none (no button that does nothing)', async () => {
    listGateways.mockResolvedValue([{ ...GW, cloud: 'AzureUSGovernment' }]);
    permissions = armDouble({ permissions: READER_PERMS });
    const j = await get();
    const g = j.gates.find((x: any) => x.id === 'api-gateway.llm-logs-unavailable');
    expect(g.status).toBe('blocked');
    expect(g.fixit.kind).toBe('none');
  });
});
