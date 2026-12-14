/**
 * #5614 (item 6g, round 2) - surfaces with NO workspace context never reach the shared platform
 * database, and an eventstream KQL sink never writes into it.
 *
 * WHAT VALUE WOULD BREAK EACH TEST
 *   - contextlessDatabaseRefusal('loomdb_default') must be non-null (was null: "stays reachable").
 *     POSITIVE: 'customer_db' (a plain external name) stays null.
 *   - executeSourceQuery, kql source with NO name: the fallback is `defaultDatabase()`; breaks if
 *     kustoExecute is called with it (was called with 'loomdb_default').
 *   - queryIqSignals(kql) with no database: breaks if executeQuery runs on the default.
 *   - runDqRules({backend:'kusto'}) with no database: breaks if it scores on the default; and
 *     database 'loomdb_default' / a loomws_ name are refused. POSITIVE: 'customer_db' scores.
 *   - kqlSinkDatabaseRefusal: '' , 'loomdb_default', another workspace's db -> refused;
 *     the stream's own `loomws_` database and 'iot-telemetry' -> allowed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const kusto = vi.hoisted(() => ({
  kustoConfigGate: vi.fn(() => null as any),
  executeQuery: vi.fn(async (_db: string, _kql: string) => ({ columns: ['c'], columnTypes: ['long'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false })),
  defaultDatabase: vi.fn(() => 'loomdb_default'),
  clusterUri: vi.fn(() => 'https://adx.test'),
  listTables: vi.fn(async () => [] as any[]),
  getTableCslSchema: vi.fn(async () => ''),
  qName: (n: string) => n,
  KustoError: class extends Error {},
}));
vi.mock('@/lib/azure/kusto-client', () => kusto);
vi.mock('../kusto-client', () => kusto);
vi.mock('../cosmos-client', () => ({ tenantSettingsContainer: async () => ({ item: () => ({ read: async () => ({ resource: { rules: [] } }) }) }) }));

import { contextlessDatabaseRefusal, workspaceDatabaseName } from '../kql-workspace-db';
import { executeSourceQuery } from '../data-agent-execute';
import { queryIqSignals } from '../iq-mcp';
import { runDqRules, DqTargetRefusedError } from '../data-quality-client';
import { kqlSinkDatabaseRefusal } from '../eventstream-standup';

beforeEach(() => {
  vi.clearAllMocks();
  kusto.kustoConfigGate.mockReturnValue(null);
});

describe('contextlessDatabaseRefusal', () => {
  it('refuses the shared platform default, the monitor and a workspace database', () => {
    expect(contextlessDatabaseRefusal('loomdb_default')).toMatch(/platform database/);
    expect(contextlessDatabaseRefusal('loomdb_workspace_monitor')).not.toBeNull();
    expect(contextlessDatabaseRefusal(workspaceDatabaseName('ws-1'))).not.toBeNull();
  });
  it('POSITIVE: a plain external database name is not refused', () => {
    expect(contextlessDatabaseRefusal('customer_db')).toBeNull();
  });
});

describe('data-agent kql source with no workspace context', () => {
  it('no name -> the default fallback is refused with a gate and nothing is queried', async () => {
    const r = await executeSourceQuery({ id: 's', type: 'kql', name: '' } as any, 'T | take 1');
    expect(r.executed).toBe(false);
    expect((r as any).gate).toMatch(/platform database/); // the refusal, not "source type not wired"
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });
  it('POSITIVE: a plain database name still runs', async () => {
    const r = await executeSourceQuery({ id: 's', type: 'kql', name: 'customer_db' } as any, 'T | take 1');
    expect(r, JSON.stringify(r)).toMatchObject({ executed: true });
    expect(kusto.executeQuery.mock.calls[0][0]).toBe('customer_db');
  });
});

describe('iq signals query', () => {
  it('no database -> refused, executeQuery never called on the platform default', async () => {
    const r: any = await queryIqSignals('T | take 1');
    expect(r.error).toMatch(/platform database/);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });
  it('POSITIVE: a plain database name runs', async () => {
    const r: any = await queryIqSignals('T | take 1', 'customer_db');
    expect(r.database).toBe('customer_db');
  });
});

describe('tenant-level data-quality kusto run', () => {
  it.each([[undefined], ['loomdb_default'], [workspaceDatabaseName('ws-1')]])('database %s is refused before any KQL runs', async (database) => {
    await expect(runDqRules('tenant-1', { backend: 'kusto', database } as any)).rejects.toBeInstanceOf(DqTargetRefusedError);
    expect(kusto.executeQuery).not.toHaveBeenCalled();
  });
  it('POSITIVE: a plain database name is accepted as the target', async () => {
    const r = await runDqRules('tenant-1', { backend: 'kusto', database: 'customer_db' } as any);
    expect(r.target).toBe('kusto:customer_db');
  });
});

describe('eventstream KQL sink destination', () => {
  const own = workspaceDatabaseName('ws-1');
  it.each([[''], [undefined], ['loomdb_default'], ['loomdb-default'], [workspaceDatabaseName('ws-other')]])('database %j is refused', (db) => {
    expect(kqlSinkDatabaseRefusal(db, 'ws-1')).toEqual(expect.any(String));
  });
  it.each([[own], ['iot-telemetry']])('POSITIVE: %s is allowed', (db) => {
    expect(kqlSinkDatabaseRefusal(db, 'ws-1')).toBeNull();
  });
});
