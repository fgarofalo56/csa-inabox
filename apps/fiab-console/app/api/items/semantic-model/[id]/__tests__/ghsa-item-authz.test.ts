/**
 * GHSA-hf73-rp4q-66pf — item-level authorization contract for the seven
 * `semantic-model/[id]/**` routes that had none.
 *
 * THE DEFECT THESE PIN. Each of `direct-lake`, `embed-token`, `measures`,
 * `refresh`, `refresh-schedule`, `refreshes` and `take-over` took `[id]` from the
 * URL, used it to address a Power BI dataset / AAS database, and ran no
 * item-level check. They passed CI because they sat in check-route-guards'
 * SHARED_BACKEND_ITEM_ROUTES under "specific-per-item-TYPE route over a SHARED
 * Azure backend … no per-tenant Cosmos ownership to scope" — a premise EIGHT
 * sibling routes under this same `[id]` disprove by resolving it as an owned Loom
 * item.
 *
 * WHAT IS DELIBERATELY *NOT* MOCKED. `authorizeItemWorkspace` and
 * `authorizeWorkspace` both RUN FOR REAL, as does `isTenantAdmin`; only the data
 * layer beneath them is stubbed (the Cosmos item→workspace lookup and the ACL
 * resolver). Mocking the guard itself would leave a suite that still passes with
 * the guard deleted — which is the exact failure these routes already had, and
 * the reason `check-route-guards` being green proves nothing here.
 *
 * THE TWO CASES THAT MATTER, per route and per handler:
 *   - a NON-OWNER gets 404 and the backend is never called (the hole);
 *   - a legitimate read-only VIEWER still gets through on read surfaces (a fix
 *     that 404s real users is not a fix — item-crud.ts:289 makes read roles an
 *     explicit opt-in, and forgetting it was live on copy-job/[id]/watermark).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AccessRole } from '@/lib/auth/workspace-access';

const getSession = vi.fn();
// The table's folder is checked for the caller; that rule has its own tests in remaining-route-rules.
const storageRead = vi.hoisted(() => ({ admitStorageRead: vi.fn(async (raw: string) => ({ url: raw })) }));
vi.mock('@/app/api/lakehouse/_lib/storage-read', () => storageRead);

vi.mock('@/lib/auth/session', async () => {
  const actual = await vi.importActual<any>('@/lib/auth/session');
  return { ...actual, getSession: () => getSession() };
});

/** Rows the guard's `workspaceIdOfItem` query returns — i.e. "does an item with
 *  this id exist, and in which workspace". */
let itemRows: Array<{ workspaceId?: string }> = [{ workspaceId: 'ws-1' }];
const queryStub = () => ({
  items: { query: () => ({ fetchAll: async () => ({ resources: itemRows }) }) },
});
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => queryStub(),
  workspacesContainer: async () => queryStub(),
}));

/** The ACL resolver: null = the caller has no role on the workspace. */
const resolveWorkspaceAccessByOid = vi.fn();
vi.mock('@/lib/auth/workspace-access', () => ({
  resolveWorkspaceAccessByOid: (...a: any[]) => resolveWorkspaceAccessByOid(...a),
}));

/** `direct-lake`'s raw-SQL branch requires the item to RESOLVE and be
 *  write-scoped, which it gets from `loadOwnedItem` rather than from the
 *  fail-open ladder. Stubbed here so both answers can be exercised. */
const loadOwnedItem = vi.fn();
vi.mock('@/app/api/items/_lib/item-crud', () => ({
  loadOwnedItem: (...a: any[]) => loadOwnedItem(...a),
}));

// ── Backends. Every one is asserted NEVER-CALLED on the non-owner path. ───────
const generateDatasetEmbedToken = vi.fn(async () => ({ token: 'REAL-TOKEN', tokenId: 't', expiration: 'e' }));
const getDataset = vi.fn(async () => ({ id: 'ds-1' }));
const executeDatasetQueries = vi.fn(async () => ({ results: [{ tables: [{ rows: [] }] }] }));
const refreshDataset = vi.fn(async () => undefined);
const listRefreshHistory = vi.fn(async () => []);
const enhancedRefreshDataset = vi.fn(async () => ({ requestId: 'r-1' }));
const takeOverDataset = vi.fn(async () => undefined);
const pbiGetRefreshSchedule = vi.fn(async () => ({ enabled: true }));
const patchRefreshSchedule = vi.fn(async () => undefined);
vi.mock('@/lib/azure/powerbi-client', () => ({
  generateDatasetEmbedToken: (...a: any[]) => generateDatasetEmbedToken(...a),
  getDataset: (...a: any[]) => getDataset(...a),
  executeDatasetQueries: (...a: any[]) => executeDatasetQueries(...a),
  refreshDataset: (...a: any[]) => refreshDataset(...a),
  listRefreshHistory: (...a: any[]) => listRefreshHistory(...a),
  enhancedRefreshDataset: (...a: any[]) => enhancedRefreshDataset(...a),
  takeOverDataset: (...a: any[]) => takeOverDataset(...a),
  getRefreshSchedule: (...a: any[]) => pbiGetRefreshSchedule(...a),
  patchRefreshSchedule: (...a: any[]) => patchRefreshSchedule(...a),
  PowerBiError: class PowerBiError extends Error { status = 502; },
}));

const aasRefresh = vi.fn(async () => ({ refreshId: 'x', location: 'l' }));
const aasGetRefreshes = vi.fn(async () => []);
const aasGetRefreshSchedule = vi.fn(async () => ({ enabled: false }));
const aasSetRefreshSchedule = vi.fn(async () => ({ enabled: true }));
vi.mock('@/lib/azure/aas-server-client', () => ({
  refresh: (...a: any[]) => aasRefresh(...a),
  getRefreshes: (...a: any[]) => aasGetRefreshes(...a),
  getRefreshSchedule: (...a: any[]) => aasGetRefreshSchedule(...a),
  setRefreshSchedule: (...a: any[]) => aasSetRefreshSchedule(...a),
  aasServerConfigGate: () => null,
  AasError: class AasError extends Error { status = 502; },
}));

// direct-lake's wider surface.
const synapseExecuteQuery = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0 }));
vi.mock('@/lib/azure/synapse-sql-client', () => ({
  executeQuery: (...a: any[]) => synapseExecuteQuery(...a),
  serverlessTarget: () => ({}),
  getSynapseSqlSuffix: () => 'sql.azuresynapse.net',
  buildDeltaOpenRowsetSql: () => 'SELECT 1',
  goldDeltaBulkUrl: () => 'https://x/gold',
}));
const getShimConfig = vi.fn(async () => null);
const upsertShimConfig = vi.fn(async (c: any) => c);
vi.mock('@/lib/azure/direct-lake-config-store', () => ({
  getShimConfig: (...a: any[]) => getShimConfig(...a),
  upsertShimConfig: (...a: any[]) => upsertShimConfig(...a),
  SHIM_REFRESH_POLICIES: ['Partition', 'Full'],
}));
vi.mock('@/lib/azure/aas-client', () => ({
  listShimRefreshHistory: vi.fn(async () => []),
  shimEnabled: () => true,
  SHIM_DISABLED_HINT: 'hint',
  AasError: class AasError extends Error { status = 502; },
}));
const ensureShimSubscription = vi.fn(async () => ({ ok: true }));
vi.mock('@/lib/azure/eventgrid-client', () => ({
  ensureShimSubscription: (...a: any[]) => ensureShimSubscription(...a),
  getShimSubscriptionStatus: vi.fn(async () => null),
  parseDeltaSource: () => ({ account: 'acct', container: 'c', path: 'p' }),
  toAbfss: () => 'abfss://c@acct.dfs.core.windows.net/p',
  EventGridError: class EventGridError extends Error {},
}));
vi.mock('@/lib/azure/columnar-cache-query', () => ({
  columnarCacheBackendSelected: () => false,
  columnarCacheQuery: vi.fn(),
  resolveFrame: vi.fn(),
}));
vi.mock('../../_lib/bi-backend', () => ({ usingAasAsync: async () => false }));

import { POST as embedToken } from '../embed-token/route';
import { POST as measures } from '../measures/route';
import { POST as takeOver } from '../take-over/route';
import { GET as refreshGet, POST as refreshPost } from '../refresh/route';
import { GET as refreshesGet, POST as refreshesPost } from '../refreshes/route';
import { GET as scheduleGet, PATCH as schedulePatch } from '../refresh-schedule/route';
import { GET as dlGet, POST as dlPost, PUT as dlPut } from '../direct-lake/route';

const ID = 'sm-1';
const ctx = () => ({ params: Promise.resolve({ id: ID }) }) as any;
const req = (qs = '', body: any = {}) =>
  ({
    nextUrl: new URL(`http://x/api/items/semantic-model/${ID}/x${qs}`),
    json: async () => body,
  }) as any;

const SESSION = { claims: { oid: 'oid-1', tid: 'tid-1' } };

/** What `resolveWorkspaceAccessByOid` returns for each caller shape. */
const OWNER = { workspace: { id: 'ws-1' }, role: 'Owner' as AccessRole, via: 'owner', canWrite: true };
const VIEWER = { workspace: { id: 'ws-1' }, role: 'Viewer' as AccessRole, via: 'acl', canWrite: false };

const ALL_BACKENDS = [
  generateDatasetEmbedToken, getDataset, executeDatasetQueries, refreshDataset,
  listRefreshHistory, enhancedRefreshDataset, takeOverDataset, pbiGetRefreshSchedule,
  patchRefreshSchedule, aasRefresh, aasGetRefreshes, aasGetRefreshSchedule,
  aasSetRefreshSchedule, synapseExecuteQuery, getShimConfig, upsertShimConfig,
  ensureShimSubscription,
];

beforeEach(() => {
  vi.clearAllMocks();
  // direct-lake POST honest-gates on this before it reaches Serverless. Set it
  // so the Viewer case below measures the GUARD's verdict and not the config
  // gate's — a 503 would have made that assertion pass for the wrong reason.
  vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'syn-ws');
  itemRows = [{ workspaceId: 'ws-1' }];
  getSession.mockReturnValue(SESSION);
  resolveWorkspaceAccessByOid.mockResolvedValue(OWNER);
  loadOwnedItem.mockResolvedValue({ id: ID, workspaceId: 'ws-1', itemType: 'semantic-model', state: {} });
  generateDatasetEmbedToken.mockResolvedValue({ token: 'REAL-TOKEN', tokenId: 't', expiration: 'e' });
  getDataset.mockResolvedValue({ id: 'ds-1' });
  executeDatasetQueries.mockResolvedValue({ results: [{ tables: [{ rows: [] }] }] });
  listRefreshHistory.mockResolvedValue([]);
  enhancedRefreshDataset.mockResolvedValue({ requestId: 'r-1' });
  pbiGetRefreshSchedule.mockResolvedValue({ enabled: true });
  getShimConfig.mockResolvedValue(null);
  synapseExecuteQuery.mockResolvedValue({ columns: [], rows: [], rowCount: 0 });
});

/** Every route+handler under test, with the call shape each needs and whether it
 *  is a READ surface (so a Viewer must still get through). */
const ROUTES: Array<{ name: string; read: boolean; call: () => Promise<any> }> = [
  { name: 'embed-token POST', read: true, call: () => embedToken(req('', { workspaceId: 'pbi-ws' }), ctx()) },
  {
    name: 'measures POST',
    // WRITE-scoped, deliberately. See the route header: its only caller is the
    // Validate button on the measure-AUTHORING form, and the probe evaluates
    // caller-authored DAX against the model. The first cut of this fix admitted
    // read roles on "it persists nothing"; the client settled it the other way.
    read: false,
    call: () => measures(req('?workspaceId=pbi-ws', { measureName: 'm', tableName: 't', daxExpression: '1' }), ctx()),
  },
  { name: 'take-over POST', read: false, call: () => takeOver(req('?workspaceId=pbi-ws'), ctx()) },
  { name: 'refresh GET', read: true, call: () => refreshGet(req('?workspaceId=pbi-ws'), ctx()) },
  { name: 'refresh POST', read: false, call: () => refreshPost(req('?workspaceId=pbi-ws'), ctx()) },
  { name: 'refreshes GET', read: true, call: () => refreshesGet(req('?workspaceId=pbi-ws'), ctx()) },
  { name: 'refreshes POST', read: false, call: () => refreshesPost(req('?workspaceId=pbi-ws', {}), ctx()) },
  { name: 'refresh-schedule GET', read: true, call: () => scheduleGet(req('?workspaceId=pbi-ws'), ctx()) },
  { name: 'refresh-schedule PATCH', read: false, call: () => schedulePatch(req('?workspaceId=pbi-ws', { enabled: false }), ctx()) },
  { name: 'direct-lake GET', read: true, call: () => dlGet(req(''), ctx()) },
  { name: 'direct-lake POST', read: true, call: () => dlPost(req('', { table: 'T' }), ctx()) },
  {
    name: 'direct-lake PUT',
    read: false,
    call: () => dlPut(req('', { deltaSourcePath: 'abfss://c@a.dfs.core.windows.net/p', workspaceId: 'ws-1' }), ctx()),
  },
];

describe('GHSA-hf73-rp4q-66pf — a NON-OWNER is refused and no backend is reached', () => {
  for (const r of ROUTES) {
    it(`${r.name} 404s a caller with no role on the owning workspace`, async () => {
      // Before the fix EVERY one of these returned 200 to any signed-in caller
      // who named the id — including a live Power BI embed token.
      resolveWorkspaceAccessByOid.mockResolvedValue(null);
      const res = await r.call();
      expect(res.status).toBe(404);
      for (const backend of ALL_BACKENDS) expect(backend).not.toHaveBeenCalled();
    });
  }
});

describe('GHSA-hf73-rp4q-66pf — a legitimate VIEWER is not locked out of the reads', () => {
  for (const r of ROUTES.filter((x) => x.read)) {
    it(`${r.name} still serves a read-only Viewer (allowReadRoles is not decorative)`, async () => {
      resolveWorkspaceAccessByOid.mockResolvedValue(VIEWER);
      const res = await r.call();
      expect(res.status).not.toBe(404);
      expect(res.status).toBeLessThan(400);
    });
  }
});

describe('GHSA-hf73-rp4q-66pf — the WRITE surfaces stay write-scoped', () => {
  for (const r of ROUTES.filter((x) => !x.read)) {
    it(`${r.name} refuses a read-only Viewer`, async () => {
      // The mirror image of the test above: making the reads work by loosening
      // the mutations would be a regression, not a fix.
      resolveWorkspaceAccessByOid.mockResolvedValue(VIEWER);
      const res = await r.call();
      expect(res.status).toBe(404);
    });
  }
});

describe('GHSA-hf73-rp4q-66pf — the guard is unskippable and runs before the backend', () => {
  it('authorization is scoped to the SEMANTIC-MODEL item, not to the caller-supplied Power BI workspace', async () => {
    // The `?workspaceId=`/body `workspaceId` on this family is a POWER BI group
    // id. Feeding it to the workspace ladder would authorize the wrong object,
    // so the workspace is resolved FROM THE ITEM — which also makes the check
    // unskippable by omitting the parameter.
    await embedToken(req('', { workspaceId: 'pbi-ws' }), ctx());
    expect(resolveWorkspaceAccessByOid).toHaveBeenCalledWith(
      'oid-1',
      'ws-1', // resolved from the item, NOT 'pbi-ws'
      expect.objectContaining({ callerTid: 'tid-1' }),
      // #3825 — the guard now threads the WorkspaceAccessDiagnostics out-channel
      // so a refused tenant-admin grant is rendered as an honest 409 rather than
      // a bare 404. toHaveBeenCalledWith is exact on arity, hence this argument.
      expect.any(Object),
    );
  });

  it('401s with no session, before the item lookup or the backend', async () => {
    getSession.mockReturnValue(null);
    const res = await embedToken(req('', { workspaceId: 'pbi-ws' }), ctx());
    expect(res.status).toBe(401);
    expect(resolveWorkspaceAccessByOid).not.toHaveBeenCalled();
    expect(generateDatasetEmbedToken).not.toHaveBeenCalled();
  });

  it('an id naming NO semantic-model item anywhere still reaches the opt-in Power BI path', async () => {
    // Deliberate, and the reason this family threads `authorizeItemWorkspace`
    // rather than `withWorkspaceOwner`: the ids `GET /api/items/semantic-model`
    // enumerates are raw Power BI dataset GUIDs with no Loom item behind them,
    // and `loadOwnedItem` renders "no item" as 404. Wrapping would have 404'd
    // every caller on that path.
    itemRows = [];
    resolveWorkspaceAccessByOid.mockResolvedValue(null);
    const res = await embedToken(req('', { workspaceId: 'pbi-ws' }), ctx());
    expect(res.status).toBe(200);
    expect(generateDatasetEmbedToken).toHaveBeenCalled();
  });
});

describe('GHSA-hf73-rp4q-66pf — direct-lake RAW T-SQL is gated harder than the preview read', () => {
  // Found in independent review of this PR, and it was a REAL escalation the
  // first cut introduced: `body.sql` reaches
  // `executeQuery(serverlessTarget('master'), rawSql)` verbatim (only a 64KB
  // cap), and Synapse serverless accepts CREATE VIEW / CREATE EXTERNAL TABLE /
  // CREATE DATABASE SCOPED CREDENTIAL on that connection. Two concessions that
  // are correct for the TABLE preview were wrong for this branch:
  //   - `allowReadRoles` made it a Viewer -> Contributor escalation;
  //   - `authorizeItemWorkspace`'s deliberate fail-open on an unknown id meant
  //     ANY authenticated caller could invent an id and submit T-SQL.
  const sqlReq = () => req('', { sql: 'CREATE VIEW pwn AS SELECT 1' });

  it('an INVENTED id can no longer submit T-SQL, even though the ladder fails open on it', async () => {
    // The ladder still says "allow" here — itemRows empty is exactly the raw-PBI
    // -GUID case it is designed to let through. `loadOwnedItem` is what refuses.
    itemRows = [];
    resolveWorkspaceAccessByOid.mockResolvedValue(null);
    loadOwnedItem.mockResolvedValue(null);
    const res = await dlPost(sqlReq(), ctx());
    expect(res.status).toBe(404);
    expect(synapseExecuteQuery).not.toHaveBeenCalled();
  });

  it('a read-only VIEWER cannot submit T-SQL (no DDL via the preview surface)', async () => {
    resolveWorkspaceAccessByOid.mockResolvedValue(VIEWER);
    loadOwnedItem.mockResolvedValue(null); // write-scoped lookup refuses a Viewer
    const res = await dlPost(sqlReq(), ctx());
    expect(res.status).toBe(404);
    expect(synapseExecuteQuery).not.toHaveBeenCalled();
  });

  it('the raw-SQL lookup is WRITE-scoped — it does NOT pass allowReadRoles', async () => {
    await dlPost(sqlReq(), ctx());
    expect(loadOwnedItem).toHaveBeenCalledWith(
      ID, 'semantic-model', 'oid-1',
      expect.not.objectContaining({ allowReadRoles: true }),
    );
  });

  it('an OWNER still runs raw SQL (a SELECT: an owner who is not a tenant admin is classified, #4619)', async () => {
    // Breaks if the loadOwnedItem lookup refuses its own owner (404) or the
    // classifier refuses a plain SELECT (400). Nothing names a location, so no
    // lakehouse root is resolved.
    const res = await dlPost(req('', { sql: 'SELECT 1 AS a' }), ctx());
    expect(res.status).toBe(200);
    expect(synapseExecuteQuery).toHaveBeenCalledTimes(1);
  });

  it('an OWNER who is not a tenant admin cannot run DDL: the classifier refuses it and nothing runs', async () => {
    // Breaks if the raw branch skips the classifier for non-admins (200 and one
    // executeQuery call). The route's own DirectLake scope spec covers the rest.
    const res = await dlPost(sqlReq(), ctx());
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('query_construct_not_accepted');
    expect(synapseExecuteQuery).not.toHaveBeenCalled();
  });

  it('the TABLE preview branch is unaffected — a Viewer still previews, with no item lookup', async () => {
    // The concession stays where it belongs: previewing a table is a read, and
    // the `_`-id path (no dataset bound) must keep working.
    resolveWorkspaceAccessByOid.mockResolvedValue(VIEWER);
    loadOwnedItem.mockResolvedValue(null);
    const res = await dlPost(req('', { table: 'T' }), ctx());
    expect(res.status).toBe(200);
    expect(loadOwnedItem).not.toHaveBeenCalled();
  });
});

describe('GHSA-hf73-rp4q-66pf — when authorization CANNOT be established, it fails CLOSED', () => {  // deploy-integrity R7: a route that cannot establish authorization must not
  // assert something it did not establish. If the ownership lookup THROWS
  // (Cosmos unreachable), the honest answer is a 500 — "something went wrong" —
  // and NOT a 404, which would claim the item is not there. What matters either
  // way is that it fails CLOSED: no backend call, no token minted.
  //
  // This is not hypothetical. It is exactly what the pre-existing
  // powerbi-parity-routes / prompt-flow-routes fixtures hit when they had not
  // stubbed the guard's data layer: every branch returned 500 and no Power BI
  // call was made.
  it('a Cosmos failure in the ownership lookup 500s and mints NO embed token', async () => {
    resolveWorkspaceAccessByOid.mockRejectedValue(new Error('Cosmos DB is not configured'));
    const res = await embedToken(req('', { workspaceId: 'pbi-ws' }), ctx());
    expect(res.status).toBe(500);
    expect(generateDatasetEmbedToken).not.toHaveBeenCalled();
  });

  it('the 500 body leaks neither the failure detail nor a false not-found claim', async () => {
    resolveWorkspaceAccessByOid.mockRejectedValue(new Error('Cosmos DB is not configured: LOOM_COSMOS_ENDPOINT'));
    const res = await embedToken(req('', { workspaceId: 'pbi-ws' }), ctx());
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain('LOOM_COSMOS_ENDPOINT');
    expect(body).not.toContain('not found');
  });
});
