/**
 * Copilot gate tools: probe evidence (gateway names, resource ids, the az grant
 * with the principal oid) is for admin.env-config Admin only; everyone else
 * gets status only. Probes run for real; Cosmos, ARM and the capability check
 * are the seams.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GW_ID, OID, armDouble } from '@/lib/api-gateway/registry/__tests__/arm-double';

const allow = vi.fn();
vi.mock('@/lib/auth/feature-gate', () => ({ checkCapability: (...a: unknown[]) => allow(...a) }));
const listGateways = vi.fn();
vi.mock('@/lib/api-gateway/registry/gateway-service', () => ({ listGateways: (...a: unknown[]) => listGateways(...a) }));
vi.mock('@/lib/api-gateway/registry/deps', () => ({ registryDeps: () => ({}) }));
vi.mock('@/lib/api-gateway/registry/arm-port', () => ({
  // No Microsoft.Storage-only permission => the role gates FAIL with a real az command.
  hostArmPort: () => armDouble({ permissions: [{ actions: ['Microsoft.Storage/*'], notActions: [] }] }),
}));

const SESSION = { claims: { oid: 'oid-user', tid: 'tenant-1' } } as any;
const GW = {
  id: 'gw-1',
  displayName: 'apim-secret-name',
  resourceId: GW_ID,
  cloud: 'AzureCloud',
  managementMode: 'observe',
  access: { canRead: true, canWrite: false, checkedAt: '2026-12-19T00:00:00.000Z', source: 'permissions', principalId: OID },
};

beforeEach(() => {
  allow.mockReset();
  listGateways.mockReset().mockResolvedValue([GW]);
});

describe('loom_list_gates / loom_explain_gate probe evidence', () => {
  it('NON-ADMIN list: status only. The gateway name, scope and principal oid never appear (any of them present breaks this)', async () => {
    allow.mockResolvedValue({ allow: false });
    const { listGatesForCopilot } = await import('../probe-gates');
    const r = await listGatesForCopilot(SESSION, 'all');
    // Positive: the probe gate is still listed with its real (blocked) status.
    expect(r.md).toContain('api-gateway.gateway-role');
    expect(r.md).toContain('Evidence withheld');
    expect(r.md).not.toContain('apim-secret-name');
    expect(r.md).not.toContain(GW_ID);
    expect(r.md).not.toContain(OID);
    expect(r.md).not.toContain('az role assignment');
  });

  it('ADMIN list: the same call carries the evidence (a redaction that always fires breaks this)', async () => {
    allow.mockResolvedValue({ allow: true });
    const { listGatesForCopilot } = await import('../probe-gates');
    const r = await listGatesForCopilot(SESSION, 'all');
    expect(r.md).toContain('apim-secret-name');
    expect(allow).toHaveBeenCalledWith(SESSION, 'admin.env-config', 'Admin');
  });

  it('NON-ADMIN explain: status kept, detail and fixScript dropped; ADMIN explain: both present', async () => {
    const { evaluateProbeGateForCopilot } = await import('../probe-gates');
    const { getGate } = await import('../registry');
    const gate = getGate('api-gateway.gateway-role')!;
    allow.mockResolvedValue({ allow: false });
    const n = await evaluateProbeGateForCopilot(gate, SESSION);
    expect(n.status).toBe('blocked'); // the finding itself is not hidden
    expect(n.check.fixScript).toBeUndefined();
    expect(n.check.detail).toContain('Evidence withheld');
    expect(n.check.detail).not.toContain(GW_ID);
    allow.mockResolvedValue({ allow: true });
    const a = await evaluateProbeGateForCopilot(gate, SESSION);
    expect(a.check.fixScript).toContain(`--assignee-object-id ${OID}`);
    expect(a.check.detail).toContain('apim-secret-name');
  });
});
