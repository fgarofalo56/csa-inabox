// #5691: per-tenant CMK key size. 2048 ONLY for a synthetic probe tenant on Commercial; everything else 3072.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROBE_TENANT_KEY_BITS, SYNTHETIC_PREFIXES, SYNTHETIC_TENANT_RE, TENANT_KEY_BITS, tenantKeySize } from '../src/jobs/tenant-key-size.js';

const D = '202612041200';
const SOVEREIGN = ['gcc', 'gcc-high', 'il5', 'dod'] as const;
const bicep = readFileSync(new URL('../../../platform/fiab/bicep/modules/health/tenant.bicep', import.meta.url), 'utf8');

describe('tenantKeySize', () => {
  it('every synthetic family on Commercial gets 2048 (breaks if it returns 3072 for, e.g., dc-a-<12 digits>)', () => {
    expect(SYNTHETIC_PREFIXES.length).toBeGreaterThan(0);
    for (const p of SYNTHETIC_PREFIXES) expect(tenantKeySize('commercial', `${p}${D}`), p).toBe(2048);
  });

  it('a synthetic id on every sovereign cloud gets 3072 (breaks if the cloud check is dropped: 2048 for gcc-high)', () => {
    for (const cloud of SOVEREIGN) {
      for (const p of SYNTHETIC_PREFIXES) expect(tenantKeySize(cloud, `${p}${D}`), `${cloud} ${p}`).toBe(3072);
    }
  });

  it('a real or near-miss tenant on Commercial gets 3072 (breaks if the synthetic check is dropped or loosened)', () => {
    // Each near miss differs from a synthetic id in ONE way: unknown family, missing family letter, 10 or 13 digits, a prefix
    // or suffix character, upper case. A loosened pattern (no anchors, a digit-count change, case-insensitive) turns one to 2048.
    for (const id of ['acme-health', 'mercy-general', `dc-c-${D}`, `dc-${D}`, `dc-a-${D.slice(2)}`, `dc-a-${D}0`, `xdc-a-${D}`, `dc-a-${D}x`, `DC-A-${D}`, `ep-${D}`]) {
      expect(tenantKeySize('commercial', id), id).toBe(3072);
    }
  });

  it('the CP pattern is the SAME list the LHDS tooling uses (lifted at runtime, not typed here)', async () => {
    const tooling = (await import('../../../scripts/measure/health/synthetic-tenant.mjs')) as { SYNTHETIC_PREFIXES: string[]; SYNTHETIC_TENANT_RE: RegExp };
    // Breaks if either side declares its own list: the prefixes or the built pattern then differ.
    expect(tooling.SYNTHETIC_PREFIXES).toEqual([...SYNTHETIC_PREFIXES]);
    expect(tooling.SYNTHETIC_TENANT_RE.source).toBe(SYNTHETIC_TENANT_RE.source);
  });
});

describe('tenant.bicep keySize agrees with the control plane', () => {
  it('the keys stay RSA-HSM and take keySize; the param defaults to 3072 and allows only 2048 and 3072', () => {
    const keys = /resource keys 'Microsoft\.KeyVault\/vaults\/keys@[^']+' = \[[\s\S]*?keyOps:/.exec(bicep)?.[0] ?? '';
    // Breaks if the key type changes (RSA, EC-HSM) or the size goes back to a literal (the CP choice would be ignored).
    expect(keys).toContain("kty: 'RSA-HSM'");
    expect(keys).toMatch(/keySize: keySize\r?\n/);
    const decl = /@allowed\(\[([^\]]*)\]\)\r?\nparam keySize int = (\d+)/.exec(bicep);
    if (!decl) throw new Error('param keySize with @allowed not found in tenant.bicep');
    expect(decl[1]!.split(',').map((s) => Number(s.trim()))).toEqual([PROBE_TENANT_KEY_BITS, TENANT_KEY_BITS]);
    // Breaks if the bicep default drifts from the size the CP passes for every real tenant (a direct deploy would differ).
    expect(Number(decl[2])).toBe(TENANT_KEY_BITS);
    expect(TENANT_KEY_BITS).toBe(3072);
  });
});
