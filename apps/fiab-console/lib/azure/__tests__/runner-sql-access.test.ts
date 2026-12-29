/** The runner's own identity is added to the SQL pool, with no right to change permissions. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const executeQuery = vi.fn(async (..._a: unknown[]) => ({}));
vi.mock('../synapse-sql-client', () => ({
  dedicatedTarget: () => ({ server: 'ws.sql', database: process.env.LOOM_SYNAPSE_DEDICATED_POOL }),
  executeQuery: (...a: unknown[]) => executeQuery(...a),
}));
import { ensureRunnerSqlAccess, runnerAccessSql } from '../runner-sql-access';

const prior = { ...process.env };
let n = 0;
beforeEach(() => {
  executeQuery.mockReset().mockResolvedValue({});
  // A new pool name each time: a finished grant is remembered per pool.
  Object.assign(process.env, { LOOM_RUNNER_UAMI_NAME: 'uami-loom-runner-x', LOOM_SYNAPSE_WORKSPACE: 'ws', LOOM_SYNAPSE_DEDICATED_POOL: `pool${n++}` });
});
afterEach(() => { process.env = { ...prior }; });

describe('runner database access', () => {
  it('gives table and data rights, and not ownership', () => {
    const roles = [...runnerAccessSql('r').matchAll(/sp_addrolemember '(\w+)'/g)].map((m) => m[1]);
    expect(roles).toEqual(['db_ddladmin', 'db_datareader', 'db_datawriter']);
  });
  it('quotes the name', () => {
    const sql = runnerAccessSql("a]b'c");
    expect(sql).toContain("CREATE USER [a]]b'c]");
    expect(sql).toContain("N'a]b''c'".slice(sql.includes("N'") ? 0 : 1));
  });
  it('runs once per pool, and again after a failure', async () => {
    executeQuery.mockRejectedValueOnce(new Error('pool is paused'));
    expect(await ensureRunnerSqlAccess()).toMatch(/uami-loom-runner-x.*pool is paused/);
    expect(await ensureRunnerSqlAccess()).toBeNull();
    expect(await ensureRunnerSqlAccess()).toBeNull();
    expect(executeQuery).toHaveBeenCalledTimes(2);
  });
  it('does nothing without a runner identity', async () => {
    delete process.env.LOOM_RUNNER_UAMI_NAME;
    expect(await ensureRunnerSqlAccess()).toBeNull();
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
