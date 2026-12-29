/**
 * #5614 item 5 - spill namespace NAME LENGTH (Event Hubs namespace names are
 * capped at 50 characters). The names are built in bicep, so this test lifts the
 * expressions OUT of the bicep source at runtime (assertion-design.md #3: never
 * transcribe the pattern) and evaluates them for a long domain + long region.
 *
 * Breaking input: domainName = 24 chars, location = southcentralus ->
 * main name 50 chars; the OLD formula `${main}-spill1` is 57 chars (> 50) and
 * deploys main but fails on the spill namespace.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BICEP = path.resolve(__dirname, '../../../../../platform/fiab/bicep/modules');
const ehBicep = readFileSync(path.join(BICEP, 'landing-zone/eventhubs.bicep'), 'utf8');
const apBicep = readFileSync(path.join(BICEP, 'admin-plane/main.bicep'), 'utf8');

const EH_NS_NAME_MAX = 50; // Azure Event Hubs namespace name limit (6-50 chars)

/** Lift `var <name> = <expr>` out of a bicep file. */
function liftVar(src: string, name: string): string {
  const m = new RegExp(`^var ${name} = (.+)$`, 'm').exec(src);
  if (!m) throw new Error(`var ${name} not found`);
  return m[1].trim();
}

const spillBaseExpr = liftVar(ehBicep, 'spillBase');
const apBaseExpr = liftVar(apBicep, 'effEventHubSpillBase');

/** Evaluate the lifted ternary for a given main name (uniqueString stubbed to 13 chars, like ARM). */
function evalSpillBase(expr: string, mainVar: string, main: string): string {
  const m = /^length\((\w+)\) \+ (\d+) <= (\d+) \? (\w+) : '\$\{take\((\w+), (\d+)\)\}\$\{take\(uniqueString\((\w+)\), (\d+)\)\}'$/.exec(expr);
  if (!m) throw new Error(`spillBase expression changed shape: ${expr}`);
  const [, lenVar, add, max, plain, , keep, , suffix] = m;
  expect(lenVar).toBe(mainVar);
  expect(plain).toBe(mainVar);
  const fakeUnique = 'abcdefghijklm'; // uniqueString() is 13 chars
  return main.length + Number(add) <= Number(max) ? main : main.slice(0, Number(keep)) + fakeUnique.slice(0, Number(suffix));
}

const mainName = (domain: string, location: string) => `evhns-loom-${domain ? `${domain}-` : ''}${location}`;

describe('spill namespace names stay within the 50-char Event Hubs limit', () => {
  const domain24 = 'a'.repeat(24);
  const main = mainName(domain24, 'southcentralus');

  it('fixture arithmetic: main name is 50 chars and the OLD formula yields 57 (> 50) - the defect', () => {
    expect(main.length).toBe(50);
    const old = `${main}-spill1`;
    expect(old.length).toBe(57);
    expect(old.length).toBeGreaterThan(EH_NS_NAME_MAX);
  });

  it('NEW formula: every spill name for the 24-char domain is <= 50 chars, ends -spill<N>, and is unique per N', () => {
    const base = evalSpillBase(spillBaseExpr, 'nsName', main);
    const names = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${base}-spill${n}`);
    for (const n of names) {
      expect(n.length).toBeLessThanOrEqual(EH_NS_NAME_MAX);
      expect(n).toMatch(/^[a-z0-9][a-z0-9-]*-spill[1-8]$/);
    }
    expect(new Set(names).size).toBe(8);
    expect(base).not.toBe(main); // truncated, not passed through
  });

  it('a short name is left EXACTLY as `<main>-spill<N>` (no churn for existing short-name deployments)', () => {
    const short = mainName('prod', 'eastus2');
    expect(evalSpillBase(spillBaseExpr, 'nsName', short)).toBe(short);
    // Boundary: 43 chars + 7 = 50 fits; 44 chars does not.
    expect(evalSpillBase(spillBaseExpr, 'nsName', 'x'.repeat(43))).toBe('x'.repeat(43));
    expect(evalSpillBase(spillBaseExpr, 'nsName', 'x'.repeat(44))).not.toBe('x'.repeat(44));
  });

  it('the bicep resources use spillBase (the old `${nsName}-spill` formula is gone) for namespace AND private endpoint', () => {
    expect(ehBicep).toContain("name: '${spillBase}-spill${i + 1}'");
    expect(ehBicep).toContain("name: 'pe-${spillBase}-spill${i + 1}'");
    expect(ehBicep).not.toContain('${nsName}-spill');
  });

  it('the admin plane derives IDENTICAL names (LOOM_EVENTHUB_SPILL_NAMESPACES is built there, the console consumes it verbatim)', () => {
    // Same shape + same constants, differing only in the variable name.
    expect(apBaseExpr.replace(/effEventHubNamespace/g, 'nsName')).toBe(spillBaseExpr);
    expect(evalSpillBase(apBaseExpr, 'effEventHubNamespace', main)).toBe(evalSpillBase(spillBaseExpr, 'nsName', main));
    expect(apBicep).toContain("'${effEventHubSpillBase}-spill${i}'");
    expect(apBicep).not.toContain("'${effEventHubNamespace}-spill${i}'");
  });

  it('the console consumes the names verbatim (no name arithmetic on the spill list)', () => {
    const alloc = readFileSync(path.resolve(__dirname, '../eventhubs-allocator.ts'), 'utf8');
    expect(alloc).not.toMatch(/-spill\$\{|`[^`]*-spill/);
    expect(alloc).toContain('LOOM_EVENTHUB_SPILL_NAMESPACES');
  });
});

describe('spill namespaces carry every main-namespace role grant (bicep text)', () => {
  const block = (name: string) => {
    const m = new RegExp(`resource ${name} '[^']+' = \\[for i in range\\(0, spillNamespaceCount\\): if \\(([^)]*\\)[^)]*)\\) \\{([\\s\\S]*?)\\n\\}\\]`).exec(ehBicep);
    if (!m) throw new Error(`no spill loop resource ${name}`);
    return m[0];
  };
  it('ADF Data Sender: same principal + role as ehAdfDataSenderRole, scoped to spillNs[i], guid includes the spill ns id', () => {
    const b = block('spillAdfDataSenderRole');
    expect(b).toContain('scope: spillNs[i]');
    expect(b).toContain("guid(spillNs[i].id, adfPrincipalId, '2b629674-e913-4c01-ae53-ef4638d8f975')");
    expect(b).toContain('principalId: adfPrincipalId');
    expect(b).toContain('!empty(adfPrincipalId) && !skipRoleGrants');
  });
  it('ADX Data Receiver: same principal + role as adxEhDataReceiverRole, scoped to spillNs[i], guid includes the spill ns id', () => {
    const b = block('spillAdxEhDataReceiverRole');
    expect(b).toContain('scope: spillNs[i]');
    expect(b).toContain("guid(spillNs[i].id, empty(adxClusterPrincipalId) ? 'adxClusterPrincipalId' : adxClusterPrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')");
    expect(b).toContain('principalId: adxClusterPrincipalId');
    expect(b).toContain('!empty(adxClusterPrincipalId) && !skipRoleGrants');
  });
  it('the main-namespace originals still carry the same role ids (the mirror cannot drift from a changed original)', () => {
    expect(ehBicep).toMatch(/resource ehAdfDataSenderRole[\s\S]*?guid\(ns\.id, adfPrincipalId, '2b629674-e913-4c01-ae53-ef4638d8f975'\)/);
    expect(ehBicep).toMatch(/resource adxEhDataReceiverRole[\s\S]*?guid\(ns\.id, empty\(adxClusterPrincipalId\) \? 'adxClusterPrincipalId' : adxClusterPrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde'\)/);
  });
});
