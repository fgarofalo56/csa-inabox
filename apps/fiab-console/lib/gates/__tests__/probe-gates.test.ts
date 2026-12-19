/**
 * Probe gates (#5201): the status of the API gateway gates comes from a LIVE
 * role / ARM read, bounded, with an honest 'unknown' when the read cannot run.
 *
 * Every assertion names the value that breaks it (assertion-design.md). The
 * ARM seam is the shared test double; Cosmos is replaced by an injected
 * `listGateways`.
 */
import { describe, expect, it } from 'vitest';
import {
  CONTRIBUTOR_PERMS,
  GW_ID,
  OID,
  READER_PERMS,
  armDouble,
  type ArmDoubleOpts,
} from '@/lib/api-gateway/registry/__tests__/arm-double';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import {
  allGateStatusesWithProbes,
  evaluateProbeGate,
  makeApiGatewayProbes,
  probeResultToStatus,
  runProbe,
  type ProbeFn,
} from '../probe-gates';
import { API_GATEWAY_GATE_IDS, ENV_GATES, GATES, getGate } from '../registry';

const CTX = { tenantId: 'tenant-1' };

function gw(over: Partial<GatewayDoc> = {}): GatewayDoc {
  return {
    id: 'gw-1',
    displayName: 'apim-test',
    resourceId: GW_ID,
    cloud: 'AzureCloud',
    managementMode: 'observe',
    access: { canRead: true, canWrite: false, checkedAt: '2026-12-19T00:00:00.000Z', source: 'permissions', principalId: OID },
    ...over,
  } as GatewayDoc;
}

function probes(gws: GatewayDoc[], arm: ArmDoubleOpts) {
  const a = armDouble(arm);
  return { table: makeApiGatewayProbes(async () => ({ listGateways: async () => gws, arm: () => a })), arm: a };
}

const gate = (id: string) => getGate(id)!;

describe('runProbe: a probe that cannot establish a finding is unknown, never pass', () => {
  it('MUTATION (check throws): status is unknown and the evidence names the throw, not a pass', async () => {
    const boom: ProbeFn = async () => {
      throw new Error('cosmos 503');
    };
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, {
      probes: { [API_GATEWAY_GATE_IDS.gatewayRole]: boom },
    });
    // Breaks if a thrown check is swallowed into pass/fail.
    expect(r.status).toBe('unknown');
    expect(r.evidence).toContain('cosmos 503');
    expect(r.evidence).toContain('Nothing was established');
    const st = await evaluateProbeGate(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, {
      probes: { [API_GATEWAY_GATE_IDS.gatewayRole]: boom },
    });
    // Breaks if unknown is folded into configured (the false-green this kind exists to prevent).
    expect(st.status).toBe('unknown');
    expect(st.status).not.toBe('configured');
    expect(st.check.inconclusive).toBe(true);
  });

  it('a probe slower than the bound is unknown and the message states the bound', async () => {
    const never: ProbeFn = () => new Promise(() => undefined);
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.monitoringReader), CTX, {
      probes: { [API_GATEWAY_GATE_IDS.monitoringReader]: never },
      timeoutMs: 25,
    });
    expect(r.status).toBe('unknown');
    expect(r.evidence).toContain('did not finish within 25 ms');
  });

  it('a gate with no registered probe is unknown, not pass', async () => {
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: {} });
    expect(r.status).toBe('unknown');
    expect(r.evidence).toContain('No probe is registered');
  });

  it('a malformed probe result (status outside pass/fail/unknown) is unknown', async () => {
    const bad = (async () => ({ status: 'ok', evidence: 'fine' })) as unknown as ProbeFn;
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, {
      probes: { [API_GATEWAY_GATE_IDS.gatewayRole]: bad },
    });
    expect(r.status).toBe('unknown');
  });

  it('probeResultToStatus maps pass/fail/unknown to configured/blocked/unknown (and only pass is configured)', () => {
    const g = gate(API_GATEWAY_GATE_IDS.gatewayRole);
    expect(probeResultToStatus(g, { status: 'pass', evidence: 'e' }).status).toBe('configured');
    expect(probeResultToStatus(g, { status: 'fail', evidence: 'e', fixScript: 'az x' })).toMatchObject({
      status: 'blocked',
      check: { status: 'fail', fixScript: 'az x' },
    });
    expect(probeResultToStatus(g, { status: 'unknown', evidence: 'e' }).status).toBe('unknown');
  });
});

describe('api-gateway.gateway-role probe (real preflight read)', () => {
  it('POSITIVE: Reader at the scope passes', async () => {
    const { table } = probes([gw()], { permissions: READER_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: table });
    expect(r.status).toBe('pass');
  });

  it('NEGATIVE: effective permissions without read fail, naming the exact Reader grant at the literal scope for the literal principal', async () => {
    const { table } = probes([gw()], { permissions: [{ actions: ['Microsoft.Storage/*'], notActions: [] }] });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: table });
    expect(r.status).toBe('fail');
    expect(r.fixScript).toBe(
      `az role assignment create --assignee-object-id ${OID} --assignee-principal-type ServicePrincipal ` +
        `--role acdd72a7-3385-48ef-bd42-f606fba81ae7 --scope ${GW_ID}`,
    );
    expect(r.evidence).toContain('apim-test');
  });

  it('manage mode with read-only access fails (Contributor needed); with Contributor perms it passes', async () => {
    const manage = gw({ managementMode: 'manage' });
    const ro = probes([manage], { permissions: READER_PERMS });
    const rFail = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: ro.table });
    expect(rFail.status).toBe('fail');
    expect(rFail.fixScript).toContain('--scope ' + GW_ID);
    const rw = probes([manage], { permissions: [...READER_PERMS, ...CONTRIBUTOR_PERMS] });
    expect((await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: rw.table })).status).toBe('pass');
  });

  it('R7: permissions refused + service GET 503 is unknown (no role-grant fix); 403 and 404 are fail', async () => {
    // permissions undefined => the double answers 403 on the permissions call, forcing the GET fallback.
    const run = async (probeStatus: number) =>
      runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: probes([gw()], { probeStatus }).table });
    const transient = await run(503);
    // Breaks if a transient 503 is reported as a missing role.
    expect(transient.status).toBe('unknown');
    expect(transient.fixScript).toBeUndefined();
    expect(transient.evidence).toContain('returned 503');
    const denied = await run(403);
    expect(denied.status).toBe('fail');
    expect(denied.fixScript).toContain('--scope ' + GW_ID);
    expect((await run(404)).status).toBe('fail');
  });

  it('no registered gateway is unknown (nothing to probe), not pass', async () => {
    const { table } = probes([], { permissions: READER_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.gatewayRole), CTX, { probes: table });
    expect(r.status).toBe('unknown');
    expect(r.evidence).toContain('No API gateway is registered');
  });
});

describe('api-gateway.monitoring-reader probe (effective telemetry reads)', () => {
  it('POSITIVE: */read (Reader / Monitoring Reader) covers the telemetry reads and passes', async () => {
    const { table, arm } = probes([gw()], { permissions: READER_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.monitoringReader), CTX, { probes: table });
    expect(r.status).toBe('pass');
    // The check really read effective permissions at the APIM scope (not a stub).
    expect(arm.calls.some((u) => u.endsWith(`${GW_ID}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`))).toBe(true);
  });

  it('NEGATIVE: APIM-only permissions lack Microsoft.Insights reads: fail with the Monitoring Reader grant', async () => {
    const { table } = probes([gw()], { permissions: CONTRIBUTOR_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.monitoringReader), CTX, { probes: table });
    expect(r.status).toBe('fail');
    expect(r.fixScript).toBe(
      `az role assignment create --assignee-object-id ${OID} --assignee-principal-type ServicePrincipal ` +
        `--role 43d0d8ad-25c7-4714-9337-8ba259a9fe05 --scope ${GW_ID}`,
    );
  });

  it('the permissions call refused (403) is unknown: a refused read is not a finding that the role is missing', async () => {
    const { table } = probes([gw()], {}); // no permissions => the double answers 403
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.monitoringReader), CTX, { probes: table });
    expect(r.status).toBe('unknown');
    expect(r.evidence).toContain('did not answer');
  });
});

describe('api-gateway.llm-logs-unavailable probe (declared gap by boundary)', () => {
  it('Commercial passes; GCC-High fails naming the boundary and the owner', async () => {
    const com = probes([gw()], { permissions: READER_PERMS });
    expect((await runProbe(gate(API_GATEWAY_GATE_IDS.llmLogsUnavailable), CTX, { probes: com.table })).status).toBe('pass');
    const gov = probes([gw({ cloud: 'AzureUSGovernment' })], { permissions: READER_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.llmLogsUnavailable), CTX, { probes: gov.table });
    expect(r.status).toBe('fail');
    expect(r.evidence).toContain('GCC-High');
    expect(r.evidence).toContain('llm-emit-token-metric');
  });

  it('IL5 is "not measured", never reported as offered', async () => {
    const il5 = probes([gw({ cloud: 'AzureDOD' })], { permissions: READER_PERMS });
    const r = await runProbe(gate(API_GATEWAY_GATE_IDS.llmLogsUnavailable), CTX, { probes: il5.table });
    expect(r.status).toBe('fail');
    expect(r.evidence).toContain('not measured');
  });
});

describe('allGateStatusesWithProbes: env gates + probe gates, probe failures isolated', () => {
  it('returns one status per gate in GATES; a throwing probe table makes exactly the 3 probe gates unknown and leaves env gates evaluated', async () => {
    const throwing: Record<string, ProbeFn> = Object.fromEntries(
      Object.values(API_GATEWAY_GATE_IDS).map((id) => [
        id,
        (async () => {
          throw new Error('registry unreachable');
        }) as ProbeFn,
      ]),
    );
    const all = await allGateStatusesWithProbes(CTX, { probes: throwing });
    expect(all.map((s) => s.id).sort()).toEqual(GATES.map((g) => g.id).sort());
    const unknown = all.filter((s) => s.status === 'unknown').map((s) => s.id).sort();
    expect(unknown).toEqual(Object.values(API_GATEWAY_GATE_IDS).slice().sort());
    // Env gates are untouched by the probe failure (still one per ENV gate, none unknown).
    expect(all.filter((s) => ENV_GATES.some((g) => g.id === s.id) && s.status === 'unknown')).toEqual([]);
  });
});
