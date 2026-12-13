/**
 * Backend contract tests for the AI tile generator (NL → KQL):
 *
 *   POST /api/items/kql-dashboard/[id]/generate-tile
 *
 * The Azure OpenAI call (aoaiCompleteJson) and the ADX I/O (kusto-client) are
 * mocked at their module boundaries; these tests pin the route contract:
 *  - auth gate (401)
 *  - ADX-missing honest gate (503, names the env var)
 *  - AOAI-missing honest gate (503, NoAoaiDeploymentError surfaced)
 *  - happy path: schema grounded → generated {title,kql,viz} → validated by a
 *    real executeQuery → tile returned with its result inlined
 *  - validation-failure path: tile is STILL returned, with validationError set
 *  - management-command rejection (422)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn() }));
vi.mock('@/lib/azure/copilot-config-store', () => ({ loadTenantCopilotConfig: vi.fn(async () => null) }));
vi.mock('@/lib/azure/kusto-client', async () => {
  const actual: any = await vi.importActual('@/lib/azure/kusto-client');
  return {
    ...actual,
    executeQuery: vi.fn(),
    loadKustoItem: vi.fn(),
    getDatabaseSchemaJson: vi.fn(),
    listTables: vi.fn(async () => []),
    resolveDashboardDatabase: vi.fn(async () => 'loomdb-default'),
    kustoConfigGate: vi.fn(() => null),
  };
});
vi.mock('@/lib/azure/copilot-orchestrator', async () => {
  const actual: any = await vi.importActual('@/lib/azure/copilot-orchestrator');
  return {
    ...actual,
    aoaiCompleteJson: vi.fn(),
    resolveAoaiTarget: vi.fn(async () => ({ endpoint: 'https://x', deployment: 'gpt-4o', apiVersion: 'v' })),
  };
});

// #5614 item 6c: a referenced data-source ITEM is read from Cosmos and authorized.
const cosmosItems = vi.hoisted(() => [] as any[]);
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: {
      query: (spec: any) => ({
        fetchAll: async () => {
          const idParam = (spec?.parameters || []).find((p: any) => p.name === '@id');
          return { resources: idParam ? cosmosItems.filter((x) => x.id === idParam.value) : cosmosItems };
        },
      }),
    },
  }),
}));
const guardMock = vi.hoisted(() => ({ authorizeItemWorkspace: vi.fn(async () => null as any) }));
vi.mock('@/lib/auth/workspace-guard', () => guardMock);

import { getSession } from '@/lib/auth/session';
import {
  executeQuery, loadKustoItem, getDatabaseSchemaJson, kustoConfigGate,
} from '@/lib/azure/kusto-client';
import {
  aoaiCompleteJson, resolveAoaiTarget, NoAoaiDeploymentError,
} from '@/lib/azure/copilot-orchestrator';
import { POST } from '../[id]/generate-tile/route';

const ctx = { params: Promise.resolve({ id: 'dash-1' }) };
function jsonReq(body: any) { return { json: async () => body } as any; }

const RESULT = { columns: ['c'], columnTypes: ['long'], rows: [[5]], rowCount: 1, executionMs: 2, truncated: false };
const SCHEMA = { Databases: { 'loomdb-default': { Tables: { Events: { OrderedColumns: [{ Name: 'Timestamp', CslType: 'datetime' }, { Name: 'Service', CslType: 'string' }] } } } } };

beforeEach(() => {
  vi.resetAllMocks();
  guardMock.authorizeItemWorkspace.mockResolvedValue(null as any);
  (kustoConfigGate as any).mockReturnValue(null);
  (resolveAoaiTarget as any).mockResolvedValue({ endpoint: 'https://x', deployment: 'gpt-4o', apiVersion: 'v' });
  (loadKustoItem as any).mockResolvedValue({ id: 'dash-1', workspaceId: 'w', itemType: 'kql-dashboard', displayName: 'D', state: {} });
  (getDatabaseSchemaJson as any).mockResolvedValue(SCHEMA);
  (executeQuery as any).mockResolvedValue(RESULT);
});

describe('POST /api/items/kql-dashboard/[id]/generate-tile', () => {
  it('401 when unauthenticated', async () => {
    (getSession as any).mockReturnValue(null);
    const res = await POST(jsonReq({ prompt: 'x' }), ctx);
    expect(res.status).toBe(401);
  });

  it('400 when prompt is empty', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    const res = await POST(jsonReq({ prompt: '   ' }), ctx);
    expect(res.status).toBe(400);
  });

  it('503 honest gate when ADX is not configured (names the env var)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (kustoConfigGate as any).mockReturnValue({ missing: 'LOOM_KUSTO_CLUSTER_URI' });
    const res = await POST(jsonReq({ prompt: 'count events' }), ctx);
    expect(res.status).toBe(503);
    const j = await res.json();
    expect(j.ok).toBe(false);
    expect(j.error).toContain('LOOM_KUSTO_CLUSTER_URI');
  });

  it('503 honest gate when no AOAI deployment is configured', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (resolveAoaiTarget as any).mockRejectedValue(new NoAoaiDeploymentError('Deploy a gpt-4o model first.'));
    const res = await POST(jsonReq({ prompt: 'count events' }), ctx);
    expect(res.status).toBe(503);
    const j = await res.json();
    expect(j.error).toContain('Deploy a gpt-4o');
  });

  it('generates a validated tile grounded on the live schema', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (aoaiCompleteJson as any).mockResolvedValue({
      title: 'Events per service',
      kql: 'Events | where Timestamp between (_startTime .. _endTime) | summarize count() by Service',
      viz: 'column',
    });
    const res = await POST(jsonReq({ prompt: 'events per service' }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.schemaGrounded).toBe(true);
    expect(j.validated).toBe(true);
    expect(j.tile.viz).toBe('column');
    expect(j.tile.title).toBe('Events per service');
    expect(j.tile.result).toEqual({ ok: true, ...RESULT });
    // The schema summary the model saw must include the real table+columns.
    const sysAndUser = (aoaiCompleteJson as any).mock.calls[0][0];
    expect(JSON.stringify(sysAndUser)).toContain('Events(Timestamp:datetime, Service:string)');
    // The validation run binds _startTime/_endTime so the KQL is executable.
    const [, executedKql] = (executeQuery as any).mock.calls[0];
    expect(executedKql).toContain('let _startTime =');
    expect(executedKql).toContain('let _endTime = now();');
  });

  it('still returns the tile when validation fails, with validationError set', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'Bad', kql: 'NoSuchTable | count', viz: 'stat' });
    (executeQuery as any).mockRejectedValue(new Error("'NoSuchTable' could not be resolved"));
    const res = await POST(jsonReq({ prompt: 'bad query' }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.validated).toBe(false);
    expect(j.validationError).toContain('NoSuchTable');
    expect(j.tile.kql).toBe('NoSuchTable | count');
    expect(j.tile.result).toBeUndefined();
  });

  it('422 when the model returns a management command', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'X', kql: '.show tables', viz: 'table' });
    const res = await POST(jsonReq({ prompt: 'list tables' }), ctx);
    expect(res.status).toBe(422);
  });

  // ── SUGGEST mode (operator review 5.2 — the query→dashboard-tile wizard's
  //    "Help me choose"): body.kql is an EXISTING query; the model only picks
  //    title + viz, and the provided KQL is preserved verbatim. ──
  it('SUGGEST mode preserves the provided KQL verbatim and returns the suggested title/viz', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    const myKql = 'Events | summarize count() by bin(Timestamp, 1h)';
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'Events per hour', kql: 'SOMETHING ELSE | count', viz: 'timechart' });
    const res = await POST(jsonReq({ prompt: 'suggest title and visual', kql: myKql }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    // The caller's query wins — the model cannot rewrite it.
    expect(j.tile.kql).toBe(myKql);
    expect(j.tile.viz).toBe('timechart');
    expect(j.tile.title).toBe('Events per hour');
    // The suggest system prompt + the query itself were sent to the model.
    const messages = (aoaiCompleteJson as any).mock.calls[0][0];
    expect(messages[0].content).toContain('DO NOT modify');
    expect(messages[1].content).toContain(myKql);
  });

  it('SUGGEST mode also resolves when [id] is the SOURCE kql-database (wizard pre-target)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (loadKustoItem as any).mockImplementation(async (_id: string, type: string) =>
      type === 'kql-database'
        ? { id: 'dash-1', workspaceId: 'w', itemType: 'kql-database', displayName: 'DB', state: {} }
        : null);
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'T', kql: 'x', viz: 'table' });
    const res = await POST(jsonReq({ prompt: 'suggest', kql: 'Events | take 5' }), ctx);
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j.ok).toBe(true);
    expect(j.tile.kql).toBe('Events | take 5');
  });

  it('SUGGEST mode rejects a management command as the provided query (400)', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    const res = await POST(jsonReq({ prompt: 'suggest', kql: '.show tables' }), ctx);
    expect(res.status).toBe(400);
  });

  it('falls back to a bare table list when schema JSON is empty', async () => {
    (getSession as any).mockReturnValue({ claims: { oid: 'o' } });
    (getDatabaseSchemaJson as any).mockResolvedValue(null);
    const { listTables } = await import('@/lib/azure/kusto-client');
    (listTables as any).mockResolvedValue([{ name: 'Events' }, { name: 'Metrics' }]);
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'C', kql: 'Events | count', viz: 'stat' });
    const res = await POST(jsonReq({ prompt: 'count' }), ctx);
    const j = await res.json();
    expect(j.schemaGrounded).toBe(true);
    const sysAndUser = (aoaiCompleteJson as any).mock.calls[0][0];
    expect(JSON.stringify(sysAndUser)).toContain('Events');
  });
});

// #5614 item 6c - the tile generator's data source is an ITEM id, authorized and
// resolved server-side; a database name is refused up front.
describe('generate-tile data source reference (#5614 item 6c)', () => {
  const KQL_ITEM = {
    id: 'k2', itemType: 'kql-database', workspaceId: 'w', displayName: 'Beta',
    state: { databaseName: 'loomdb_dedicated_b', provisioning: { status: 'created', secondaryIds: { database: 'loomdb_dedicated_b' } } },
  };
  const ok = () => (getSession as any).mockReturnValue({ claims: { oid: 'o' } });

  it('a raw database NAME is refused (400): nothing is read from or run on ADX', async () => {
    ok();
    const res = await POST(jsonReq({ prompt: 'x', database: 'loomws_someoneelse' }), ctx);
    // Breaks if a body-named database is honoured again (schema read + query on the named db).
    expect(res.status).toBe(400);
    expect(getDatabaseSchemaJson).not.toHaveBeenCalled();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('an authorized item reference grounds and validates on THAT item\'s database', async () => {
    ok();
    cosmosItems.length = 0; cosmosItems.push(KQL_ITEM);
    (aoaiCompleteJson as any).mockResolvedValue({ title: 'T', kql: 'Events | count', viz: 'stat' });
    const res = await POST(jsonReq({ prompt: 'count', dataSourceId: 's', dataSourceItemId: 'k2' }), ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).resolvedDatabase).toBe('loomdb_dedicated_b');
    // Breaks if the item id is ignored (the dashboard's own database would be used).
    expect((getDatabaseSchemaJson as any).mock.calls[0][0]).toBe('loomdb_dedicated_b');
    expect((executeQuery as any).mock.calls[0][0]).toBe('loomdb_dedicated_b');
  });

  it('an item the caller is NOT authorized on is 403 naming the item id; no AOAI, no ADX', async () => {
    ok();
    cosmosItems.length = 0; cosmosItems.push(KQL_ITEM);
    const { NextResponse } = await import('next/server');
    guardMock.authorizeItemWorkspace.mockResolvedValue(NextResponse.json({ ok: false }, { status: 404 }) as any);
    const res = await POST(jsonReq({ prompt: 'count', dataSourceItemId: 'k2' }), ctx);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('"k2"');
    expect(aoaiCompleteJson).not.toHaveBeenCalled();
    expect(getDatabaseSchemaJson).not.toHaveBeenCalled();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it('an item in ANOTHER workspace is 403; no ADX call', async () => {
    ok();
    cosmosItems.length = 0; cosmosItems.push({ ...KQL_ITEM, workspaceId: 'other-ws' });
    const res = await POST(jsonReq({ prompt: 'count', dataSourceItemId: 'k2' }), ctx);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/different workspace/i);
    expect(getDatabaseSchemaJson).not.toHaveBeenCalled();
  });
});
