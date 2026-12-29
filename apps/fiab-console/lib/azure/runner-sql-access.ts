/**
 * The dbt and transform runners execute projects that users wrote, so they run as
 * their own identity (uami-loom-runner) and not as the Console. The Console adds
 * that identity to the dedicated SQL pool the first time it sends work there.
 *
 * Roles: create and change tables, read and write data. Not db_owner: a project
 * must not be able to change permissions or row security.
 */
import { dedicatedTarget, executeQuery } from './synapse-sql-client';
import { sqlBracket, sqlString } from './synapse-permissions-client';

const ROLES = ['db_ddladmin', 'db_datareader', 'db_datawriter'] as const;
const done = new Set<string>();

export function runnerAccessSql(name: string): string {
  return [
    `IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = ${sqlString(name)})`,
    `  CREATE USER ${sqlBracket(name)} FROM EXTERNAL PROVIDER;`,
    ...ROLES.map(
      (r) => `IF ISNULL(IS_ROLEMEMBER('${r}', ${sqlString(name)}), 0) = 0 EXEC sp_addrolemember '${r}', ${sqlString(name)};`,
    ),
  ].join('\n');
}

/**
 * Null when the runner has access (or none is needed), else what went wrong. Never
 * throws: the run goes on, and the caller adds this text if the run fails.
 */
export async function ensureRunnerSqlAccess(): Promise<string | null> {
  const name = (process.env.LOOM_RUNNER_UAMI_NAME || '').trim();
  if (!name || !process.env.LOOM_SYNAPSE_WORKSPACE || !process.env.LOOM_SYNAPSE_DEDICATED_POOL) return null;
  const target = dedicatedTarget();
  const key = `${target.server}/${target.database}/${name}`;
  if (done.has(key)) return null;
  try {
    await executeQuery(target, runnerAccessSql(name));
    done.add(key);
    return null;
  } catch (e) {
    return `Loom could not give the runner identity ${name} access to the SQL pool ${target.database}: ${e instanceof Error ? e.message : String(e)}`;
  }
}
