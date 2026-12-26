/**
 * Names for the functions and policies that filter or mask one table.
 *
 * The hash covers the exact target (schema, table, role, …), so two targets
 * whose readable part is the same still get a function each. Object names ignore
 * case in Unity Catalog and in the dedicated SQL pool, and so does the hash.
 *
 * Pure strings, no network.
 */
import { createHash } from 'node:crypto';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';

/** The schema of the dedicated SQL pool that holds Loom's filter functions and policies. */
const SECURITY_SCHEMA = 'LoomSecurity';

/** `<prefix>_<readable>_<hash of the target>`. `readable` is already a safe identifier. */
export function ownObjectName(prefix: string, readable: string, target: readonly string[]): string {
  const hash = createHash('sha256').update(JSON.stringify(target.map((t) => String(t).toLowerCase()))).digest('hex').slice(0, 20);
  return `${prefix}_${readable}_${hash}`;
}

/** The readable part made of several names, within the 128 characters a SQL Server name may have. */
export const readablePart = (...names: string[]): string =>
  names.map((n) => String(n || '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40) || 'x').join('_');

/** The function and policy that filter one table of the dedicated SQL pool, for one role or statement. */
export function rowPolicyNames(kind: 'rls' | 'pc', schema: string, table: string, by: readonly string[]): { fnName: string; polName: string } {
  const own = (prefix: string) => ownObjectName(`${prefix}_${kind}`, readablePart(...by, table), [schema, table, ...by]);
  return { fnName: own('fn'), polName: own('pol') };
}

/**
 * Remove what filters the table before it is created again: the policy and
 * function of these names, and the policy Loom made under the earlier name
 * `oldPolicy`, only when that one is on this table. Each statement is a batch.
 */
export function dropRowPolicy(names: { fnName: string; polName: string }, oldPolicy: string, schema: string, table: string): string[] {
  const s = bracket(SECURITY_SCHEMA);
  const lit = (v: string) => `N'${escapeSqlLiteral(v)}'`;
  return [
    `IF EXISTS (SELECT 1 FROM sys.security_policies WHERE name = ${lit(names.polName)}) DROP SECURITY POLICY ${s}.${bracket(names.polName)};`,
    `IF OBJECT_ID(${lit(`${SECURITY_SCHEMA}.${names.fnName}`)}) IS NOT NULL DROP FUNCTION ${s}.${bracket(names.fnName)};`,
    'IF EXISTS (SELECT 1 FROM sys.security_policies p JOIN sys.security_predicates f ON f.object_id = p.object_id '
      + `WHERE p.name = ${lit(oldPolicy)} AND f.target_object_id = OBJECT_ID(${lit(`${bracket(schema)}.${bracket(table)}`)})) `
      + `DROP SECURITY POLICY ${s}.${bracket(oldPolicy)};`,
  ];
}
