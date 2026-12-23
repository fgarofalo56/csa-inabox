/**
 * Data-source provisioning + registration for the DAB Data-source stage.
 *
 * GET  /api/dab/deploy-source
 *   → report which deploy paths are available in THIS environment and which
 *     post-deploy registration sinks (Purview, Unity Catalog) are wired, so the
 *     UI can show honest affordances instead of pretending everything deploys.
 *
 * POST /api/dab/deploy-source
 *   body { target: 'sql' | 'postgresql' | 'cosmos', name, server?, location?,
 *          skuName?, sampleName?, adminGroupSid?, adminGroupName?,
 *          registerPurview?: boolean, registerUnityCatalog?: boolean }
 *   → deploy a new source AND register it as far as is REAL:
 *       • SQL: real `createDatabase` of a NEW database on an existing logical
 *         server (ARM PUT). The server's Entra admin is set only when it has
 *         none, never replaced: a requested group that differs from the current
 *         admin is refused before anything is created. The Console identity gets
 *         a user in the database when it can sign in, and the DAB item gets a
 *         record of the database. Optionally registers the server as a Purview
 *         data source and creates a Unity Catalog catalog.
 *       • PostgreSQL / Cosmos: there is no in-product ARM create path for these
 *         in Loom today; they provision through the deploy-planner bicep knob
 *         (`postgresEnabled` / core Cosmos). We HONEST-GATE with the exact knob
 *         + command rather than faking a create.
 *
 * Tenant admins only: it creates a resource and can set who administers a server.
 *
 * Per .claude/rules/no-vaporware.md: every step that runs is a real Azure REST
 * call; every step that can't run returns a precise gate naming the env var /
 * role / resource to provision. We never claim a registration we didn't wire.
 */

import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { jerr, loadOwnedItem } from '../../items/_lib/item-crud';
import { adminConflict, applyServerAdmin, grantConsoleAccess, type StepResult } from '../_lib/sql-deploy-access';
import {
  listServers, createDatabase, getAadAdmin, getDatabase, type AadAdmin,
} from '@/lib/azure/azure-sql-client';
import { PLATFORM_DATABASE_REFUSAL, isPlatformSqlDatabase, sqlHostKey } from '@/lib/azure/sql-host-policy';
import { SQL_PROVISION_TAG } from '@/lib/azure/sql-database-identity';
import { saveSqlBinding, sqlTargetRecord, withTarget } from '@/lib/azure/sql-connection-record';
import {
  isPurviewConfigured, getPurviewAccountName, registerDataSource,
} from '@/lib/azure/purview-client';
import {
  databricksConfigGate, createUcCatalog, listUcCatalogs,
} from '@/lib/azure/databricks-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 180;

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADMIN_ONLY = {
  reason: 'Deploying a data source creates an Azure database and can set who administers its server, so it needs a tenant admin.',
};

interface DeployBody {
  /** The DAB item the new database is for; it gets a record that lets it use the database. */
  itemId?: string;
  target?: 'sql' | 'postgresql' | 'cosmos';
  name?: string;
  server?: string;
  location?: string;
  skuName?: string;
  sampleName?: string;
  /** Optional Entra GROUP object id to ALSO grant as SQL admin. */
  adminGroupSid?: string;
  adminGroupName?: string;
  registerPurview?: boolean;
  registerUnityCatalog?: boolean;
}

export const GET = withTenantAdmin(async (_req, { session }) => {
  const subOk = !!process.env.LOOM_SUBSCRIPTION_ID;
  let sqlServers: string[] = [];
  if (subOk) {
    try { sqlServers = (await listServers()).map((s) => s.name); } catch { /* control-plane may be gated */ }
  }
  const dbxGate = databricksConfigGate();

  return NextResponse.json({
    ok: true,
    deployer: { oid: session.claims.oid, upn: session.claims.upn, name: session.claims.name },
    capabilities: {
      // SQL DB has a real in-product ARM create path (onto an existing server).
      sql: {
        deployable: subOk && sqlServers.length > 0,
        servers: sqlServers,
        gate: !subOk
          ? { missing: 'LOOM_SUBSCRIPTION_ID' }
          : sqlServers.length === 0
            ? { missing: 'an existing Azure SQL logical server (deploy one via the deploy-planner sql knob)' }
            : undefined,
      },
      // PostgreSQL + Cosmos provision via bicep; surfaced as plan-handoff.
      postgresql: { deployable: false, bicepFlag: 'postgresEnabled', module: 'platform/fiab/bicep/modules/deploy-planner/postgres.bicep' },
      cosmos: { deployable: false, bicepCore: true, module: 'platform/fiab/bicep/main.bicep (Cosmos is a core resource)' },
    },
    registration: {
      purview: { configured: isPurviewConfigured(), account: getPurviewAccountName() },
      unityCatalog: { configured: !dbxGate, gate: dbxGate || undefined },
    },
  });
}, ADMIN_ONLY);

export const POST = withTenantAdmin(async (req: NextRequest, { session }) => {
  const body = (await req.json().catch(() => ({}))) as DeployBody;
  const target = body.target;
  if (!target) return jerr('target is required (sql | postgresql | cosmos)', 400);
  const name = (body.name || '').trim();
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) {
    return jerr('a valid resource name is required (letters/digits/-/_, ≤63 chars)', 400);
  }

  // ── PostgreSQL / Cosmos: honest bicep handoff (no fake create) ────────────
  if (target === 'postgresql' || target === 'cosmos') {
    const isPg = target === 'postgresql';
    return NextResponse.json(
      {
        ok: false,
        gate: { missing: isPg ? 'postgresEnabled (bicep)' : 'Cosmos (core bicep)' },
        error: `Loom provisions ${isPg ? 'PostgreSQL Flexible Server' : 'Cosmos DB'} through bicep, not an in-product ARM create.`,
        remediation: {
          message: isPg
            ? 'Plan a PostgreSQL Flexible Server in the deploy-planner (data → PostgreSQL Flexible), export the bicepparam, and deploy. It sets postgresEnabled=true.'
            : 'Cosmos DB is a core resource deployed by main.bicep. If absent, redeploy the stack.',
          module: isPg
            ? 'platform/fiab/bicep/modules/deploy-planner/postgres.bicep'
            : 'platform/fiab/bicep/main.bicep',
          command: 'az deployment sub create -f platform/fiab/bicep/main.bicep -p <plan>.bicepparam',
          plannerHref: '/admin/deploy-plan',
        },
      },
      { status: 503 },
    );
  }

  // ── SQL Database: real create + grant + register ──────────────────────────
  if (!process.env.LOOM_SUBSCRIPTION_ID) {
    return NextResponse.json(
      { ok: false, gate: { missing: 'LOOM_SUBSCRIPTION_ID' }, error: 'Subscription not configured; cannot create a SQL database.' },
      { status: 503 },
    );
  }

  // Resolve a target logical server: provided, else env default, else first.
  let server = (body.server || process.env.LOOM_AZURE_SQL_DEFAULT_SERVER || '').trim();
  let servers: { name: string; fqdn: string }[] = [];
  try {
    servers = (await listServers()).map((s) => ({ name: s.name, fqdn: s.fqdn }));
  } catch (e: any) {
    return jerr(`Could not list SQL servers: ${e?.message || e}`, 502);
  }
  if (!server) {
    if (servers.length === 0) {
      return NextResponse.json(
        {
          ok: false,
          gate: { missing: 'an Azure SQL logical server' },
          error: 'No Azure SQL logical server exists to create the database on.',
          remediation: {
            message: 'Deploy an Azure SQL server first via the deploy-planner (data → Azure SQL Database), then retry.',
            plannerHref: '/admin/deploy-plan',
          },
        },
        { status: 503 },
      );
    }
    server = servers[0].name;
  }
  const chosen = servers.find((s) => sqlHostKey(s.fqdn) === sqlHostKey(server));
  if (!chosen) return jerr(`Azure SQL server '${server}' was not found in this deployment's subscription.`, 404);
  server = chosen.name;
  const serverFqdn = chosen.fqdn;
  if (isPlatformSqlDatabase(serverFqdn, name)) {
    return NextResponse.json({ ok: false, code: 'platform_database', error: PLATFORM_DATABASE_REFUSAL }, { status: 403 });
  }

  const itemId = typeof body.itemId === 'string' ? body.itemId.trim() : '';
  const item = itemId ? await loadOwnedItem(itemId, 'data-api-builder', session.claims.oid, { session }) : null;
  if (itemId && !item) return jerr('Data API item not found', 404);

  // Everything that can refuse runs before the create.
  const adminGroupSid = (body.adminGroupSid || '').trim();
  if (adminGroupSid && !GUID_RE.test(adminGroupSid)) return jerr('adminGroupSid must be an Entra object id (GUID)', 400);
  let existingAdmin: AadAdmin | null;
  try {
    existingAdmin = await getAadAdmin(server);
  } catch (e: any) {
    return jerr(`Could not read the Entra admin of server ${server}, so nothing was created: ${e?.message || e}`, e?.status || 502);
  }
  const conflict = adminConflict(existingAdmin, adminGroupSid || undefined, server);
  if (conflict) return NextResponse.json({ ok: false, code: 'server_admin_exists', error: conflict }, { status: 409 });

  // ARM's create also updates, so an existing name is refused.
  try {
    await getDatabase(server, name);
    return NextResponse.json(
      { ok: false, code: 'database_exists', error: `A database named '${name}' already exists on ${server}.` },
      { status: 409 },
    );
  } catch (e: any) {
    if (e?.status !== 404) return jerr(`Could not check whether '${name}' already exists: ${e?.message || e}`, e?.status || 502);
  }

  const steps: StepResult[] = [];

  // 1) Create the database (real ARM PUT). Default to a serverless GP SKU +
  //    an optional AdventureWorksLT sample so the new source has objects.
  const provisionId = randomUUID();
  const created = await createDatabase({
    server,
    name,
    location: body.location,
    skuName: body.skuName || 'GP_S_Gen5_1',
    tier: body.skuName ? undefined : 'GeneralPurpose',
    sampleName: body.sampleName,
    tags: { [SQL_PROVISION_TAG]: provisionId },
  });
  if (!created.ok) {
    return NextResponse.json({ ok: false, error: `Database create failed: ${created.error}`, server }, { status: created.status || 502 });
  }
  if (!created.created) {
    return NextResponse.json(
      { ok: false, code: 'database_exists', error: `'${name}' was created by another request at the same time, so nothing else was done here. Azure applied these settings to it; check them.` },
      { status: 409 },
    );
  }
  steps.push({ step: 'create-database', state: 'done', detail: `Created database '${name}' on ${serverFqdn}.` });

  if (item) {
    const target = sqlTargetRecord(serverFqdn, name, session.claims, { serverId: created.serverId, provisionId });
    await saveSqlBinding(item, (b) => ({ ...b, provisioned: withTarget(b.provisioned, target) }));
    steps.push({ step: 'connect-item', state: 'done', detail: `This Data API can use '${name}'.` });
  }

  // 2) The server's Entra admin: set when there is none, otherwise kept.
  steps.push(await applyServerAdmin(server, adminGroupSid
    ? { login: body.adminGroupName || 'sql-admins', sid: adminGroupSid, tenantId: process.env.AZURE_TENANT_ID }
    : { login: session.claims.upn || session.claims.name || session.claims.oid, sid: session.claims.oid, tenantId: process.env.AZURE_TENANT_ID }));

  // 3) The Console identity's own access inside the new database.
  steps.push(await grantConsoleAccess(server, name));

  // 4) Register into Microsoft Purview (real PUT /scan/datasources/{name}).
  if (body.registerPurview) {
    if (!isPurviewConfigured()) {
      steps.push({ step: 'register-purview', state: 'gated', detail: 'Purview not configured in this environment.', gate: { missing: 'LOOM_PURVIEW_ACCOUNT' } });
    } else {
      try {
        const ds = await registerDataSource({
          name: `loom-sql-${server}`,
          kind: 'AzureSqlDatabase',
          properties: {
            serverEndpoint: serverFqdn,
            subscriptionId: process.env.LOOM_SUBSCRIPTION_ID,
            location: body.location,
          },
        });
        steps.push({ step: 'register-purview', state: 'done', detail: `Registered Purview data source '${ds.name}' (${getPurviewAccountName()}). Create + run a scan from Admin → Purview → Scans to populate the catalog.` });
      } catch (e: any) {
        steps.push({ step: 'register-purview', state: 'error', detail: `Purview registration failed: ${e?.message || e}` });
      }
    }
  } else {
    steps.push({ step: 'register-purview', state: 'skipped', detail: 'Purview registration not requested.' });
  }

  // 5) Register a governed catalog in Databricks Unity Catalog (real POST).
  //    DAB doesn't read from UC, but landing a UC catalog lets the same data be
  //    governed/queried in Databricks alongside the DAB API.
  if (body.registerUnityCatalog) {
    const dbxGate = databricksConfigGate();
    if (dbxGate) {
      steps.push({ step: 'register-unity-catalog', state: 'gated', detail: 'Databricks Unity Catalog not configured.', gate: dbxGate });
    } else {
      try {
        const catName = `loom_${name}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
        const existing = await listUcCatalogs();
        if (existing.some((c) => c.name === catName)) {
          steps.push({ step: 'register-unity-catalog', state: 'done', detail: `Unity Catalog '${catName}' already exists.` });
        } else {
          const cat = await createUcCatalog({ name: catName, comment: `Loom-governed catalog for SQL source '${name}' on ${serverFqdn}.` });
          steps.push({ step: 'register-unity-catalog', state: 'done', detail: `Created Unity Catalog '${cat.name}'. Add an external location / federated catalog to expose the SQL data in Databricks.` });
        }
      } catch (e: any) {
        steps.push({ step: 'register-unity-catalog', state: 'error', detail: `Unity Catalog registration failed: ${e?.message || e}` });
      }
    }
  } else {
    steps.push({ step: 'register-unity-catalog', state: 'skipped', detail: 'Unity Catalog registration not requested.' });
  }

  // The new source the editor should select (mssql + server + database).
  return NextResponse.json({
    ok: true,
    source: { kind: 'mssql', server, fqdn: serverFqdn, database: name },
    steps,
  });
}, ADMIN_ONLY);
