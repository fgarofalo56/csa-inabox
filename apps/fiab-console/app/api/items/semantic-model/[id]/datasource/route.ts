/**
 * GET  /api/items/semantic-model/[id]/datasource?workspaceId=...&itemId=...
 *   Returns the persisted DirectQuery source config (from the Loom item's
 *   `state.dqSource`, looked up by `itemId` cross-partition) — or null.
 *
 * PUT  /api/items/semantic-model/[id]/datasource?workspaceId=...&itemId=...
 *   Body: { action, sourceType, server, database, secretRef?, tables[] }
 *     action='test'   → probe the source (SELECT 1 / print 1 / .show cluster)
 *     action='tables' → list base tables on the source
 *     action='apply'  → push DirectQuery TMSL to the AAS model (real XMLA write)
 *                        + persist config to Cosmos
 *     action='save'   → persist config to Cosmos only (no AAS call)
 *
 *   Azure-native by default (no-fabric-dependency.md): source reached via the
 *   Synapse / Azure SQL TDS clients or the ADX REST client — NO Fabric / Power
 *   BI host on the default path, and the DirectQuery write targets Azure
 *   Analysis Services (aas-client), not a Fabric capacity.
 *
 *   Honest gates (no-vaporware.md):
 *     - secretRef supplied but KV not configured        → 503 LOOM_KV_NAME
 *     - secretRef supplied but secret not found          → 503 (name surfaced)
 *     - action='apply' but AAS not configured            → 503 LOOM_AAS_SERVER/REGION/MODEL
 *     - action='test'/'tables' + ADX cluster unset       → 503 LOOM_KUSTO_CLUSTER_URI
 *
 * POST /api/items/semantic-model/[id]/datasource?workspaceId=...
 *
 * Composite + Dual storage mode. Builds a `model.bim` TMSL with a per-partition
 * storage mode (`import` / `directQuery` / `dual`) for every table in the body
 * — so one semantic model can mix modes — then applies it and probes the live
 * model.
 *
 * APPLY PATH (no-vaporware.md / no-fabric-dependency.md)
 *   - The TMSL is ALWAYS built and returned (the receipt).
 *   - Fabric / Power-BI-Premium opt-in (LOOM_SEMANTIC_BACKEND=fabric or a bound
 *     LOOM_FABRIC_WORKSPACE_ID / LOOM_DEFAULT_FABRIC_WORKSPACE): the TMSL is
 *     applied in-place via the Fabric updateDefinition REST API. applied=true.
 *   - Otherwise: applied=false and the TMSL is the offline receipt.
 *   - After build/apply, a DAX probe EVALUATE TOPN(1, '<firstTable>') runs
 *     against the live model via Power BI executeQueries.
 *
 * GOV GATE: in a US-Gov boundary, `dual` mode is rejected with a precise 400 —
 * Dual requires Power BI Premium / Fabric capacity, unavailable for standalone
 * AAS at GCC-High / IL5.
 *
 * 200 → { ok: true, tmsl, applied, probe?, steps }
 * 4xx/5xx → { ok: false, error, steps? }
 *
 * No mocks. All errors surfaced verbatim.
 */
import { NextRequest, NextResponse } from 'next/server';
import { authorizeItemWorkspace, authorizeWorkspace } from '@/lib/auth/workspace-guard';
import {
  AasError,
  buildCompositeTmsl,
  applyTmslViaFabric,
  TABLE_STORAGE_MODES,
  applyDqSource,
  dqSourceConfigGate,
  type CompositeTableSpec,
  type CompositeRelationship,
  type CompositeDataSource,
  type TableStorageMode,
  type DqSourceConfig,
  type DqSourceType,
} from '@/lib/azure/aas-client';
import { executeDatasetQueries, PowerBiError } from '@/lib/azure/powerbi-client';
import { isGovCloud } from '@/lib/azure/cloud-endpoints';
import { kvSecretsConfigGate, getKeyVaultSecretValue } from '@/lib/azure/kv-secrets-client';
import {
  serverlessTarget,
  dedicatedTarget,
  executeQuery as synapseExecute,
  type SynapseTarget,
} from '@/lib/azure/synapse-sql-client';
import { executeQuery as azureSqlExecute } from '@/lib/azure/azure-sql-client';
import {
  executeQuery as kustoQuery,
  executeMgmtCommand as kustoMgmt,
  kustoConfigGate,
} from '@/lib/azure/kusto-client';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { resolveItemDatabase } from '../../../_lib/adx-item-scope';
import { listDataSourceItems, mapLegacyDatabaseToItem, resolveDataSourceItem } from '../../../_lib/adx-data-source';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { escapeSqlLiteral } from '@/lib/sql/quoting';
import { withSession } from '@/lib/api/route-toolkit';
import { ownAccount } from '@/lib/auth/own-account';
import { denyUnlessTenantAdmin } from '@/lib/api/scale-role';
import { denyItemSqlTarget } from '@/lib/api/sql-refusal';
import type { SessionPayload } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VALID_DQ_SOURCES: DqSourceType[] = ['synapse-serverless', 'synapse-dedicated', 'azure-sql', 'adx'];

const DQ_TABLE_SQL = `SELECT TABLE_SCHEMA + '.' + TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_SCHEMA, TABLE_NAME`;
const DQ_PROBE_SQL = `SELECT 1 AS probe`;
const DQ_TABLE_KQL = `.show tables`;
const DQ_PROBE_KQL = `print probe = 1`;

function dqErr(error: string, status: number, extra?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...(extra || {}) }, { status });
}
function dqGate(missing: string, detail: string) {
  return NextResponse.json({ ok: false, code: 'not_configured', missing, error: detail }, { status: 503 });
}

/** Resolve an item by id cross-partition, then authorize the caller against its
 *  workspace — never returns another tenant's item.
 *
 *  #2947 — this used `assertOwner(item.workspaceId, ownerOid)`, a point read in
 *  the CALLER's partition, so it answered "did you CREATE this workspace" and
 *  returned null (→ "not persisted") for a tenant admin or a shared-ACL member.
 *  Now the canonical ladder, scoped by the CALLER: the GET reader passes
 *  `allowReadRoles`, `dqSaveConfig` does not, so a read-only Viewer that may
 *  read the config still cannot persist one. */
async function dqFindItem(
  itemId: string,
  session: SessionPayload,
  opts: { allowReadRoles?: boolean } = {},
): Promise<WorkspaceItem | null> {
  try {
    const items = await itemsContainer();
    const { resources } = await items.items
      .query<WorkspaceItem>({
        query: 'SELECT * FROM c WHERE c.id = @id',
        parameters: [{ name: '@id', value: itemId }],
      })
      .fetchAll();
    const item = resources[0] ?? null;
    if (!item) return null;
    if (await authorizeWorkspace(session, item.workspaceId, opts)) return null;
    return item;
  } catch {
    return null;
  }
}

/** The KQL item id an ADX source was bound through (persisted so a re-open re-selects it). */
function adxRef(sourceType: string, raw: unknown): { kqlItemId?: string } {
  const id = sourceType === 'adx' ? String(raw || '').trim() : '';
  return id ? { kqlItemId: id } : {};
}

async function dqSaveConfig(itemId: string | null, session: SessionPayload, config: DqSourceConfig, extra: { kqlItemId?: string } = {}): Promise<boolean> {
  if (!itemId) return false;
  // No `allowReadRoles` — persisting the datasource config is a MUTATION.
  const existing = await dqFindItem(itemId, session);
  if (!existing) return false;
  const items = await itemsContainer();
  const next: WorkspaceItem = {
    ...existing,
    state: { ...(existing.state || {}), dqSource: { ...config, ...extra } },
    updatedAt: new Date().toISOString(),
  };
  await items.item(existing.id, existing.workspaceId).replace(next);
  return true;
}

async function dqResolveDefaultServer(sourceType: DqSourceType, database: string): Promise<string> {
  try {
    if (sourceType === 'synapse-serverless') return serverlessTarget(database || 'master').server;
    if (sourceType === 'synapse-dedicated') return dedicatedTarget().server;
  } catch {
    /* env not set */
  }
  return '';
}

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session }) => {
  const itemId = req.nextUrl.searchParams.get('itemId');
  const existing = itemId ? await dqFindItem(itemId, session, { allowReadRoles: true }) : null;
  // #5614 item 6c: the ADX source picker lists the KQL database / eventhouse
  // ITEMS of this semantic model's workspace the caller may use (id + name only).
  if (req.nextUrl.searchParams.get('sources') === '1') {
    if (!existing) return dqErr('This semantic model item was not found or you cannot open it.', 404);
    return NextResponse.json({ ok: true, items: await listDataSourceItems(session, existing.workspaceId) });
  }
  let config = (existing?.state as any)?.dqSource ?? null;
  // A legacy ADX config stored only a database NAME. Map it at read time to the
  // unique authorized same-workspace owner item; no unique owner -> `needsRepick`
  // (the panel shows a guided "pick the source" state, not an error).
  if (existing && config?.sourceType === 'adx' && !config.kqlItemId && typeof config.database === 'string' && config.database.trim()) {
    const { database: legacyName, ...rest } = config;
    if (legacyName.trim() === resolveItemDatabase(existing)) {
      config = rest; // the model's own database: nothing to pick
    } else {
      const m = await mapLegacyDatabaseToItem(session, existing.workspaceId, legacyName);
      config = m.kind === 'mapped'
        ? { ...rest, kqlItemId: m.item.id }
        : { ...rest, needsRepick: true, legacyDatabase: legacyName.trim() };
    }
  }
  return NextResponse.json({ ok: true, config });
});

/**
 * #5614: the ADX database for a DirectQuery source is resolved ONCE, server
 * side, from the item - the KQL database / eventhouse item the caller binds
 * (`kqlItemId`), else the semantic model's own scope - never from the request
 * body. A request-supplied `database` that differs is refused with 400. Used by
 * test, tables, apply and save so every path queries/persists the same value.
 */
async function resolveAdxDatabase(
  itemId: string | null,
  session: Parameters<typeof dqFindItem>[1],
  kqlItemIdRaw: unknown,
  requested: string,
): Promise<{ db: string; res?: undefined } | { res: NextResponse; db?: undefined }> {
  const smItem = itemId ? await dqFindItem(itemId, session) : null;
  if (!smItem) return { res: dqErr('This semantic model item was not found or you cannot open it, so no ADX database could be resolved.', 404) };
  let db: string = resolveItemDatabase(smItem);
  const kqlItemId = String(kqlItemIdRaw || '').trim();
  if (kqlItemId) {
    // #5614 item 6c: the caller is authorized on THAT item, it must be in the
    // semantic model's workspace, and its database resolves server-side. A
    // refusal is classified (403 / 404 / 409) and names the item id.
    const ds = await resolveDataSourceItem(session, kqlItemId, { workspaceId: smItem.workspaceId });
    if (!ds.ok) return { res: dqErr(ds.error, ds.status) };
    db = ds.database;
  }
  if (requested && requested !== db) {
    return { res: dqErr(`This source queries its own database "${db}"; a different database ("${requested}") cannot be selected here.`, 400) };
  }
  return { db };
}

export const PUT = withSession<{ id: string }>(async (req: NextRequest, { session }) => {
  const itemId = req.nextUrl.searchParams.get('itemId');

  const body = await req.json().catch(() => ({} as any));
  const action: string = body.action || 'save';
  const sourceType: DqSourceType = body.sourceType;
  const server: string = String(body.server || '').trim();
  const database: string = String(body.database || '').trim();
  const secretRef: string | undefined = body.secretRef ? String(body.secretRef).trim() : undefined;
  const tables: string[] = Array.isArray(body.tables) ? body.tables.map((t: unknown) => String(t)) : [];

  if (!VALID_DQ_SOURCES.includes(sourceType)) {
    return dqErr(`sourceType must be one of: ${VALID_DQ_SOURCES.join(', ')}`, 400);
  }

  if (secretRef) {
    const kvGate = kvSecretsConfigGate();
    if (kvGate) return dqGate(kvGate.missing, kvGate.detail);
    try {
      await getKeyVaultSecretValue(secretRef, 'directquery-source');
    } catch (e: any) {
      return dqGate(
        secretRef,
        `Key Vault secret "${secretRef}" did not resolve: ${e?.message || String(e)}. ` +
          'Create it (the DirectQuery source connection string / credential) or clear the secret ' +
          'reference to use the Console managed identity.',
      );
    }
  }

  try {
    if (action === 'test' || action === 'tables') {
      const wantTables = action === 'tables';
      if (sourceType === 'adx') {
        const kGate = kustoConfigGate();
        if (kGate) return dqGate(kGate.missing, `Azure Data Explorer is not configured: set ${kGate.missing} to bind a DirectQuery source against ADX.`);
        // #5614: the database is resolved from the item - the KQL database /
        // eventhouse item the caller binds (`kqlItemId`), else the semantic
        // model's own scope - never from the request body. A request-supplied
        // `database` that is not that database is refused. Both items are
        // authorized for the caller here; the KQL below is a fixed constant.
        const r = await resolveAdxDatabase(itemId, session, body.kqlItemId, database);
        if (r.res) return r.res;
        const db = r.db;
        const result = wantTables ? await kustoMgmt(db, DQ_TABLE_KQL) : await kustoQuery(db, DQ_PROBE_KQL);
        const names = wantTables ? result.rows.map((r) => String(r[0])) : [];
        return NextResponse.json({
          ok: true,
          action,
          columns: result.columns,
          rows: result.rows.slice(0, 50),
          tables: names,
          executionMs: result.executionMs,
        });
      }

      const sql = wantTables ? DQ_TABLE_SQL : DQ_PROBE_SQL;
      const smItem = itemId ? await dqFindItem(itemId, session) : null;
      if (!smItem) return dqErr('This semantic model item was not found or you cannot edit it.', 404);
      if (server) {
        const denied = await denyItemSqlTarget(session, smItem, server, database || 'master');
        if (denied) return denied;
      }
      if (sourceType === 'azure-sql') {
        if (!server) return dqErr('server (FQDN) required for azure-sql source', 400);
        const result = await azureSqlExecute(server, database || 'master', sql);
        const names = wantTables ? result.rows.map((r) => String(r[0])) : [];
        return NextResponse.json({
          ok: true,
          action,
          columns: result.columns,
          rows: result.rows.slice(0, 50),
          tables: names,
          executionMs: result.executionMs,
        });
      }
      let target: SynapseTarget;
      if (sourceType === 'synapse-serverless') {
        target = server
          ? { server, database: database || 'master', cacheKey: `serverless:${server}:${database || 'master'}` }
          : serverlessTarget(database || 'master');
      } else {
        target = server
          ? { server, database: database || 'master', cacheKey: `dedicated:${server}:${database || 'master'}` }
          : dedicatedTarget();
      }
      const result = await synapseExecute(target, sql);
      const names = wantTables ? result.rows.map((r) => String(r[0])) : [];
      return NextResponse.json({
        ok: true,
        action,
        columns: result.columns,
        rows: result.rows.slice(0, 50),
        tables: names,
        executionMs: result.executionMs,
        endpoint: target.server,
      });
    }

    if (action === 'apply') {
      const aGate = dqSourceConfigGate();
      if (aGate) return dqGate(aGate.missing, aGate.detail);
      if (!tables.length) return dqErr('tables[] required for apply', 400);
      let effDatabase = database;
      if (sourceType === 'adx') {
        const r = await resolveAdxDatabase(itemId, session, body.kqlItemId, database);
        if (r.res) return r.res;
        effDatabase = r.db;
      }
      const effServer = server || (await dqResolveDefaultServer(sourceType, effDatabase));
      const config: DqSourceConfig = {
        sourceType,
        server: effServer,
        database: effDatabase,
        secretRef,
        tables,
        appliedAt: new Date().toISOString(),
      };
      await applyDqSource(config);
      const persisted = await dqSaveConfig(itemId, session, config, adxRef(sourceType, body.kqlItemId));
      return NextResponse.json({ ok: true, action: 'applied', config, persisted });
    }

    if (action === 'save') {
      let effDatabase = database;
      if (sourceType === 'adx') {
        const r = await resolveAdxDatabase(itemId, session, body.kqlItemId, database);
        if (r.res) return r.res;
        effDatabase = r.db;
      }
      const config: DqSourceConfig = {
        sourceType,
        server,
        database: effDatabase,
        secretRef,
        tables,
        appliedAt: new Date().toISOString(),
      };
      const persisted = await dqSaveConfig(itemId, session, config, adxRef(sourceType, body.kqlItemId));
      return NextResponse.json({ ok: true, action: 'saved', config, persisted });
    }

    return dqErr(`unknown action: ${action}`, 400);
  } catch (e: any) {
    if (e instanceof AasError && (e as any).code === 'not_configured' && (e as any).missing) {
      return dqGate((e as any).missing, e.message);
    }
    const status = typeof e?.status === 'number' ? Math.min(Math.max(e.status, 400), 599) : 502;
    return dqErr(e?.message || String(e), status);
  }
});

interface DatasourceBody {
  displayName?: string;
  tables?: Array<{
    name?: string;
    mode?: string;
    sourceQuery?: string;
    dataSourceName?: string;
    columns?: Array<{ name: string; dataType?: string; sourceColumn?: string }>;
    measures?: Array<{ name: string; expression: string; formatString?: string }>;
  }>;
  relationships?: CompositeRelationship[];
  dataSources?: CompositeDataSource[];
}

function fabricBackend(workspaceId: string): { ws: string } | null {
  const optedIn =
    (process.env.LOOM_SEMANTIC_BACKEND || '').toLowerCase() === 'fabric' ||
    !!process.env.LOOM_FABRIC_WORKSPACE_ID ||
    !!process.env.LOOM_DEFAULT_FABRIC_WORKSPACE;
  if (!optedIn) return null;
  const ws = process.env.LOOM_FABRIC_WORKSPACE_ID || process.env.LOOM_DEFAULT_FABRIC_WORKSPACE || workspaceId;
  return ws ? { ws } : null;
}

export const POST = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return NextResponse.json({ ok: false, error: 'workspaceId required' }, { status: 400 });
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(session, {
      workspaceId, itemId: params.id, itemType: 'semantic-model',
      notFound: 'semantic model not found',
    });
    if (denied) return denied;
  }
  const id = params.id;

  const body = (await req.json().catch(() => ({}))) as DatasourceBody;
  const rawTables = Array.isArray(body.tables) ? body.tables : [];
  if (rawTables.length === 0) {
    return NextResponse.json({ ok: false, error: 'tables[] required' }, { status: 400 });
  }

  const gov = isGovCloud();
  const tables: CompositeTableSpec[] = [];
  for (const t of rawTables) {
    const name = (t.name || '').trim();
    if (!name) return NextResponse.json({ ok: false, error: 'each table needs a name' }, { status: 400 });
    const mode = t.mode as TableStorageMode;
    if (!TABLE_STORAGE_MODES.includes(mode)) {
      return NextResponse.json(
        { ok: false, error: `invalid storage mode "${t.mode}" for table "${name}"` },
        { status: 400 },
      );
    }
    if ((mode === 'directQuery' || mode === 'dual') && !(t.sourceQuery || '').trim()) {
      return NextResponse.json(
        { ok: false, error: `table "${name}" mode="${mode}" requires sourceQuery` },
        { status: 400 },
      );
    }
    if (mode === 'dual' && gov) {
      return NextResponse.json(
        {
          ok: false,
          error:
            `Dual storage mode requires Power BI Premium / Fabric capacity. This deployment is a US-Gov boundary ` +
            `(GCC-High / IL5) where standalone Azure Analysis Services supports only Import and DirectQuery. ` +
            `Set table "${name}" to Import or DirectQuery.`,
        },
        { status: 400 },
      );
    }
    tables.push({
      name,
      mode,
      sourceQuery: t.sourceQuery,
      dataSourceName: t.dataSourceName,
      columns: t.columns,
      measures: t.measures,
    });
  }

  const steps: string[] = [];
  let tmsl: string;
  try {
    tmsl = buildCompositeTmsl(
      (body.displayName || 'CompositeModel').trim(),
      tables,
      body.relationships,
      body.dataSources,
      { targetEngine: gov ? 'aas-standalone' : 'fabric' },
    );
  } catch (e: any) {
    const status = e instanceof AasError ? e.status : 400;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
  const modeSummary = tables.map((t) => `${t.name}=${t.mode}`).join(', ');
  steps.push(`Built composite TMSL: ${tmsl.length} bytes, ${tables.length} table(s) [${modeSummary}].`);

  let applied = false;
  const fabric = fabricBackend(workspaceId);
  if (fabric) {
    const refused = denyUnlessTenantAdmin(
      session,
      'Loom writes a model to Fabric with its own identity, so only a tenant admin can apply this composite model.',
      'Ask a tenant admin to apply the model.',
    );
    if (refused) return refused;
  }
  try {
    if (fabric) {
      const modelId = process.env.LOOM_FABRIC_SEMANTIC_MODEL_ID || id;
      await applyTmslViaFabric(fabric.ws, modelId, tmsl, body.displayName || 'CompositeModel', steps);
      applied = true;
      steps.push('Composite TMSL applied in-place via Fabric updateDefinition.');
    } else {
      steps.push(
        'No Fabric/Premium backend configured — TMSL built as receipt. Apply offline via ' +
          'Invoke-ASCmd, or set LOOM_SEMANTIC_BACKEND=fabric with a bound LOOM_FABRIC_WORKSPACE_ID.',
      );
    }
  } catch (e: any) {
    const status = e instanceof AasError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), tmsl, steps }, { status });
  }

  let probe: string | undefined;
  try {
    const firstTable = escapeSqlLiteral(tables[0].name);
    const dax = `EVALUATE TOPN(1, '${firstTable}')`;
    const qr = await executeDatasetQueries(workspaceId, id, dax);
    const rows = qr?.results?.[0]?.tables?.[0]?.rows || [];
    probe = JSON.stringify(rows).slice(0, 300);
    steps.push(`DAX probe EVALUATE TOPN(1, '${tables[0].name}') returned ${rows.length} row(s).`);
  } catch (e: any) {
    const status = e instanceof PowerBiError ? e.status : 0;
    steps.push(`DAX probe skipped (${status || 'error'}): ${e?.message || String(e)}`);
  }

  return NextResponse.json({ ok: true, tmsl, applied, probe, steps });
}));
