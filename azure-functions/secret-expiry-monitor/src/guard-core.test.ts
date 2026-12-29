import { describe, expect, it } from 'vitest';
import { buildRules, parseIdentities, parseMode, toFindings } from './guard-core';
import { OffOriginUrlError, resolveSameOriginUrl } from './same-origin-url';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('security guard', () => {
  it('refuses to run when it would watch nobody, or with a value that could change the query', () => {
    expect(() => parseIdentities('')).toThrow();
    expect(() => parseIdentities(undefined)).toThrow();
    expect(() => parseIdentities(`${A},") or true //`)).toThrow();
    expect(parseIdentities(` ${A.toUpperCase()} , ${B},${A}`)).toEqual([A, B]);
  });

  it('limits every rule to Loom identities, so an outsider cannot stop Loom', () => {
    const rules = buildRules([A, B]);
    expect(rules.map((r) => r.name)).toEqual([
      'vault-from-outside',
      'many-secret-reads',
      'many-key-reads',
      'privileged-role',
      'logging-removed',
      'remote-command',
    ]);
    for (const r of rules) expect(r.query, r.name).toContain(`| where PrincipalId in ("${A}", "${B}")`);
  });

  it('ignores an event that is no longer new, so a restart is not undone', () => {
    for (const r of buildRules([A], 15, 20)) expect(r.query, r.name).toContain('| where Newest > ago(20m)');
  });

  it('counts only calls that Azure carried out', () => {
    const q = Object.fromEntries(buildRules([A]).map((r) => [r.name, r.query]));
    for (const n of ['many-key-reads', 'logging-removed']) {
      expect(q[n], n).toContain('| where ActivityStatusValue in~ ("Success", "Succeeded")');
    }
    // The role id is in the Start record only: a plain filter on Success would never match.
    expect(q['privileged-role']).not.toContain('| where ActivityStatusValue');
    expect(q['privileged-role']).toContain('| where Done > 0 and Privileged > 0');
  });

  it('uses the given secret limit', () => {
    expect(buildRules([A], 40)[1].query).toContain('| where N > 40');
    expect(buildRules([A])[1].query).toContain('| where N > 15');
  });

  it('turns rows into findings and drops an identity that is not Loom', () => {
    const rule = buildRules([A])[0];
    const f = toFindings(rule, ['PrincipalId', 'Detail'], [[A.toUpperCase(), '3 calls'], [B, 'x']], [A]);
    expect(f).toEqual([{ rule: 'vault-from-outside', what: rule.what, principalId: A, detail: '3 calls' }]);
    expect(() => toFindings(rule, ['Other'], [], [A])).toThrow();
  });

  it('blocks unless someone chose alert', () => {
    expect(parseMode(undefined)).toBe('block');
    expect(parseMode('alrt')).toBe('block');
    expect(parseMode(' Alert ')).toBe('alert');
  });
});

describe('page links the guard follows', () => {
  const ARM = 'https://management.usgovcloudapi.net';
  it('stay on the service the token is for', () => {
    expect(resolveSameOriginUrl(`${ARM}/x?page=2`, ARM, 'the ARM token')).toBe(`${ARM}/x?page=2`);
  });
  it.each([`${ARM}.evil.test/x`, `${ARM}@evil.test/x`, 'https://evil.test/x', 'http://management.usgovcloudapi.net/x'])(
    'refuse %s', (link) => {
      expect(() => resolveSameOriginUrl(link, ARM, 'the ARM token')).toThrow(OffOriginUrlError);
    });
});
