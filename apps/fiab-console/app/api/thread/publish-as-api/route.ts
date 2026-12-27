/**
 * POST /api/thread/publish-as-api — Loom Thread edge (PR3).
 *
 * Weaves a warehouse table into a REST + GraphQL **API** by creating a real
 * Loom `data-api-builder` item whose config exposes that table as an entity.
 * The config is built from the table's real catalog schema (columns + primary
 * key) and points at the Azure-native warehouse (Synapse dedicated SQL pool,
 * which DAB's `dwsql` database-type supports). It passes `dab validate` parity
 * out of the box; the user then deploys it from the DAB editor (a disclosed,
 * deliberate step — no hidden hosting claimed).
 *
 * Per .claude/rules:
 *  - no-vaporware: creates a REAL, validate-passing DAB item (reusing the same
 *    createOwnedItem + DabConfig model the DAB editor uses); schema read from a
 *    real catalog query. Deploy/host is the editor's existing explicit action.
 *  - no-fabric-dependency: the backend is Azure-native Synapse dedicated SQL.
 *  - loom-no-freeform-config: every wizard field is a dropdown/toggle.
 *
 * Access: the caller can edit the source item, and the API lands in its workspace.
 * A SELECT of one's own needs the Scale role and becomes a view that the source
 * item records. A view of that name that another item made, or that has no record,
 * is not replaced.
 *
 * Body: { from:{id,type,name}, values:{ table:"objId|schema|name", apiName,
 *         requireAuth? } }
 * Returns: { ok, message, link, linkLabel } | { ok:false, error }
 */
import { NextRequest, NextResponse } from 'next/server';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';
import { createOwnedItem } from '../../items/_lib/item-crud';
import { guardSynapseItemRequest } from '../../items/_lib/synapse-item-scope';
import { createForItem } from '@/lib/api/recorded-object-access';
import { itemsRecording, NameInUseError } from '@/lib/azure/created-objects';
import { dedicatedTarget, executeQuery } from '@/lib/azure/synapse-sql-client';
import { denyPoolSql, denyPoolTable, poolTableRef } from '@/lib/api/shared-pool-access';
import { listColumnsOf } from '@/lib/azure/sql-objects-client';
import {
  emptyDabConfig, emitDabConfigJson, validateDabConfig,
  type DabConfig, type DabEntity, type DabField,
} from '../../dab/_lib/dab-config-model';
import { recordThreadEdge } from '@/lib/thread/thread-edges';
import { readOnlySelect } from '@/lib/thread/sql-guard';
import { apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WAREHOUSE_TYPES = new Set(['warehouse', 'synapse-dedicated-sql-pool']);
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

/** Make a safe GraphQL singular/plural from a table name. */
function gqlNames(name: string): { singular: string; plural: string } {
  const base = name.replace(/[^_0-9A-Za-z]/g, '_').replace(/^([0-9])/, '_$1') || 'Entity';
  const singular = base.charAt(0).toUpperCase() + base.slice(1);
  return { singular, plural: `${singular}s` };
}

export const POST = withSession(async (req: NextRequest, { session }) => {
  const body = await req.json().catch(() => ({} as any));
  const from = body?.from || {};
  const sourceMode = String(body?.values?.sourceMode || 'table').trim();
  const tableValue = String(body?.values?.table || '').trim();
  const queryText = String(body?.values?.query || '').trim();
  const apiName = String(body?.values?.apiName || '').trim();
  const requireAuth = body?.values?.requireAuth !== false; // secure by default

  if (!from.id || !from.type) return NextResponse.json({ ok: false, error: 'missing source item' }, { status: 400 });
  if (!WAREHOUSE_TYPES.has(from.type)) {
    return NextResponse.json({ ok: false, error: `${from.type} can't be published as an API yet (warehouse only).` }, { status: 400 });
  }
  if (!apiName) return NextResponse.json({ ok: false, error: 'name the API' }, { status: 400 });

  const guarded = await guardSynapseItemRequest({
    itemId: String(from.id), itemType: from.type, notFound: 'Open a warehouse that you can edit, then start from there.',
  });
  if (guarded.res) return guarded.res;
  const src = guarded.ctx.item;

  let target;
  try {
    target = dedicatedTarget();
  } catch {
    return NextResponse.json(
      { ok: false, error: 'The Azure-native warehouse is not configured: set LOOM_SYNAPSE_WORKSPACE and LOOM_SYNAPSE_DEDICATED_POOL.' },
      { status: 503 },
    );
  }

  // Resolve the API's backing DB object (schema/name/type) + its key fields.
  //  - table: the catalog table picked in the dropdown.
  //  - query: wrap the user's SELECT as a real VIEW, then expose that view.
  let schema: string;
  let name: string;
  let objectType: 'table' | 'view';
  let fields: DabField[];
  let sourceDescr: string;

  if (sourceMode === 'query') {
    if (!queryText) return NextResponse.json({ ok: false, error: 'enter a SQL query' }, { status: 400 });
    const guard = readOnlySelect(queryText);
    if (!guard.ok) return NextResponse.json({ ok: false, error: guard.error }, { status: 400 });
    const denied = await denyPoolSql(session);
    if (denied) return denied;
    schema = 'dbo';
    // Deterministic, identifier-safe view name from the API name.
    const base = apiName.replace(/[^_0-9A-Za-z]/g, '_').replace(/^([0-9])/, '_$1').slice(0, 80) || 'Api';
    name = `loom_api_${base}`;
    objectType = 'view';
    // Create the view from the user's query, or change the one that this warehouse
    // made: the API needs an object with a name.
    const ref = poolTableRef(target.database, schema, name);
    let taken = false;
    try {
      await createForItem(
        session, src, ref, 'view', `${schema}.${name}`,
        async () => {
          const found = await executeQuery(
            target, `SELECT TOP 1 o.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id WHERE s.name = N'${schema}' AND o.name = N'${escapeSqlLiteral(name)}'`,
          );
          return (taken = found.rows.length > 0);
        },
        async () => {
          if (taken && !(await itemsRecording(ref)).some((i) => i.id === src.id)) throw new NameInUseError('view', `${schema}.${name}`);
          await executeQuery(target, `${taken ? 'ALTER' : 'CREATE'} VIEW [${schema}].${bracket(name)} AS\n${guard.sql}`);
        },
      );
    } catch (e: any) {
      if (e?.status === 409) return NextResponse.json({ ok: false, error: `${e.message} The view gets its name from the name of the API.`, code: e.code }, { status: 409 });
      return NextResponse.json({ ok: false, error: `Could not create the view from your query: ${e?.message || String(e)}` }, { status: 400 });
    }
    fields = []; // views have no declared PK; DAB exposes read over all columns
    sourceDescr = `a custom SQL query (view ${schema}.${name})`;
  } else {
    if (!tableValue) return NextResponse.json({ ok: false, error: 'pick a table' }, { status: 400 });
    const [, sch, nm] = tableValue.split('|');
    if (!sch || !nm) {
      return NextResponse.json({ ok: false, error: 'invalid table selection' }, { status: 400 });
    }
    const denied = await denyPoolTable(session, target.database, sch, nm, 'read');
    if (denied) return denied;
    schema = sch; name = nm; objectType = 'table';
    // Read the table's real columns → derive primary-key fields for the entity.
    try {
      const cols = await listColumnsOf(target.server, target.database, sch, nm);
      if (!cols.length) return NextResponse.json({ ok: false, error: `Table ${schema}.${name} has no readable columns.` }, { status: 400 });
      // DAB auto-discovers columns; we only need to declare the primary key(s).
      fields = cols.filter((c) => c.isPrimaryKey).map((c) => ({ name: c.name, primaryKey: true }));
    } catch (e: any) {
      return apiServerError(e, `Could not read schema for ${schema}.${name}`);
    }
    sourceDescr = `${from.type} table ${schema}.${name}`;
  }

  // Build a real DAB config: dwsql source (Synapse dedicated) + one entity.
  // The host auth PROVIDER (EntraId + jwt issuer/audience) is configured in the
  // editor before deploy — forcing EntraId here without jwt would fail
  // `dab validate`. The "Require authentication" toggle instead controls the
  // entity PERMISSION role (authenticated vs anonymous), the secure default.
  const cfg: DabConfig = emptyDabConfig('dwsql');
  cfg.sourceRef = { kind: 'dwsql', server: target.server, database: target.database, synapseRole: 'dedicated' };

  const entityName = GRAPHQL_NAME.test(name) ? name : gqlNames(name).singular;
  const { singular, plural } = gqlNames(name);
  const entity: DabEntity = {
    name: entityName,
    description: `Auto-exposed via Thread from ${sourceDescr}.`,
    source: { object: `${schema}.${name}`, type: objectType },
    rest: { enabled: true, path: `/${name.toLowerCase()}` },
    graphql: { enabled: true, singular, plural },
    fields,
    // Secure by default: authenticated read. The editor can broaden actions/roles.
    permissions: [{ role: requireAuth ? 'authenticated' : 'anonymous', actions: [{ action: 'read' }] }],
  };
  cfg.entities = [entity];

  // Block only on hard errors (warnings like "no PK" are surfaced in the editor).
  const errors = validateDabConfig(cfg).filter((i) => i.severity === 'error');
  if (errors.length) {
    return NextResponse.json({ ok: false, error: `Generated API config is invalid: ${errors.map((e) => e.message).join('; ')}` }, { status: 400 });
  }

  const res = await createOwnedItem(session, 'data-api-builder', {
    workspaceId: src.workspaceId,
    displayName: apiName,
    description: `REST + GraphQL API over ${schema}.${name}, created via Thread.`,
    state: { dabConfig: cfg, dabConfigJson: emitDabConfigJson(cfg) },
  });
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: res.status });

  await recordThreadEdge(session, {
    fromItemId: from.id, fromType: from.type, fromName: `${schema}.${name}`,
    toItemId: res.item.id, toType: 'data-api-builder', toName: res.item.displayName,
    action: 'publish-as-api',
  });

  return NextResponse.json({
    ok: true,
    message:
      `Created API "${res.item.displayName}" exposing ${schema}.${name} over REST (/${name.toLowerCase()}) and GraphQL ` +
      `(${plural}). ${requireAuth ? 'Secured to authenticated callers. ' : ''}Open it to review permissions, then Deploy.`,
    link: `/items/data-api-builder/${res.item.id}`,
    linkLabel: 'Open the API in the editor',
  });
});
