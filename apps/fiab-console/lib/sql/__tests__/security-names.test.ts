/** Names of the functions and policies that filter or mask a table. */
import { describe, expect, it } from 'vitest';
import { dropRowPolicy, rowPolicyNames } from '@/lib/sql/security-names';
import { compileDatabricks, compileSynapse, type SecurityRoleDef } from '@/lib/azure/rls-compiler';
import { buildSynapseRlsSteps } from '@/lib/azure/onelake-rls-reconciler';

const role = (name: string, ...tables: string[]): SecurityRoleDef => ({
  name, members: [], tablePermissions: tables.map((table) => ({ table, filterExpression: '[Region] = "West"', metadataPermission: 'read' })),
} as SecurityRoleDef);
const long = 'x'.repeat(100);
/** Targets whose readable part is, or was, the same. */
const TARGETS: [string, string][] = [
  ['R', 'dbo.a b'], ['R', 'dbo.a_b'], ['R', 'sales.a_b'], ['R 1', 'dbo.t'], ['R_1', 'dbo.t'], ['R', 'dbo.1_t'],
  ['R', `dbo.${long}1`], ['R', `dbo.${long}2`],
];
const created = (sql: string[], what: string) => sql.map((s) => new RegExp(`CREATE (?:OR REPLACE )?${what} ([^\\s(]+(?: [^\\s(]+)*?)(?=[\\s(])`).exec(s)?.[1]).filter(Boolean) as string[];

describe('two targets never share a function or policy', () => {
  // Breaking inputs: a name from the sanitised or shortened role and table only, or one without the schema.
  it.each([
    ['Synapse roles', 'FUNCTION', (r: string, t: string) => compileSynapse([role(r, t)], 'USER_NAME()').steps.map((s) => s.sql)],
    ['Synapse roles', 'SECURITY POLICY', (r: string, t: string) => compileSynapse([role(r, t)], 'USER_NAME()').steps.map((s) => s.sql)],
    ['lake roles', 'FUNCTION', (r: string, t: string) => buildSynapseRlsSteps(r, { table: t, predicate: '[Region] = 1' }).steps.map((s) => s.sql)],
    ['Databricks roles', 'FUNCTION', (r: string, t: string) => compileDatabricks([role(r, t)], 'c', t.split('.')[0]).steps.map((s) => s.sql)],
  ])('%s: %s', (_n, what, compile) => {
    // Databricks keeps one filter for a table, whatever the role.
    const targets = _n === 'Databricks roles' ? TARGETS.filter(([r]) => r === 'R') : TARGETS;
    const names = targets.flatMap(([r, t]) => created(compile(r, t), what));
    expect(names).toHaveLength(targets.length);
    expect(new Set(names).size).toBe(targets.length);
    for (const n of names) expect(n.split('.').pop()!.length).toBeLessThanOrEqual(130);
  });

  it('the same target keeps its names, in any case', () => {
    expect(rowPolicyNames('rls', 'DBO', 't', ['r']).fnName).toBe(rowPolicyNames('rls', 'dbo', 't', ['r']).fnName);
    expect(rowPolicyNames('rls', 'dbo', 't', ['r']).polName).not.toBe(rowPolicyNames('pc', 'dbo', 't', ['r']).polName);
  });
});

it('a policy with an earlier name is dropped only when it filters this table', () => {
  const drops = dropRowPolicy(rowPolicyNames('rls', 'dbo', "o'x", ['R']), 'pol_rls_R_t', 'dbo', "o'x");
  const old = drops.filter((d) => d.includes('pol_rls_R_t'));
  expect(old).toHaveLength(1);
  // Breaking input: a drop by name alone, which takes the filter off another table.
  expect(old[0]).toContain("f.target_object_id = OBJECT_ID(N'[dbo].[o''x]')");
});
