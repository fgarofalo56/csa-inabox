/**
 * GET /api/catalog/metastores
 *   List every back-end the unified catalog federates over:
 *     - unity-catalog: every UC metastore reachable from each registered
 *       Databricks workspace (env hosts UNIONed with the Cosmos-persisted
 *       registrations, so a registration survives a Console reload)
 *     - purview: the Purview account configured for this tenant
 *     - onelake: every Fabric region/capacity the UAMI can see
 *     - registrations: the persisted Databricks workspace registrations
 *       (Cosmos), with UC-attach + Purview source/scan status badges
 *
 * POST /api/catalog/metastores  (tenant admin)
 *   Body: {
 *     source: 'unity-catalog', hostname,
 *     workspaceNumericId?, metastoreId?, defaultCatalog?,
 *     registerPurview?: bool, runScan?: bool,
 *     purviewCollection?, scan?: { httpPath, credentialName, integrationRuntimeName? }
 *   }
 *   Orchestrates a REAL, PERSISTENT registration:
 *     0. The caller is a tenant admin and the host is an Azure Databricks
 *        workspace host in this cloud. The row records the admin, and only a
 *        row with that record is federated (`metastore-registrations.ts`).
 *     1. Probe the workspace's UC catalogs (no account-admin needed).
 *     2. Persist the registration to Cosmos (this alone makes it survive reloads).
 *     3. If metastoreId given + account API configured → attach the workspace to
 *        the UC metastore (account-plane PUT). 403 → honest account-admin gate.
 *     4. If registerPurview + LOOM_PURVIEW_ACCOUNT set → register the workspace
 *        as a Purview "Azure Databricks Unity Catalog" source; optionally define
 *        + trigger a scan. The scan is MI-first: the Purview account's
 *        system-assigned managed identity is used by default (no Key Vault),
 *        with a Key-Vault Access-Token (PAT) credential as an alternative. The
 *        scan gates honestly only when no SQL Warehouse HTTP path is supplied
 *        (or, for the access-token path, no credential name).
 *   Each external step is best-effort: a failure in one folds an honest gate into
 *   the response rather than failing the whole call (the Cosmos persist already
 *   succeeded). No mocks, no placeholders — real Azure REST or honest gate.
 */
import { trimChar } from '@/lib/util/trim';
import { NextRequest, NextResponse } from 'next/server';
import { normalizePurviewAccountName, purviewBaseSync } from '@/lib/azure/purview-endpoints';
import {
  listAllMetastores, listMetastoresFromWorkspace, listWorkspaceHostnames, listCatalogs,
  UnityCatalogNotConfiguredError, UnityCatalogError,
} from '@/lib/azure/unity-catalog-client';
import {
  listAccountMetastores, getWorkspaceMetastoreAssignment, assignMetastore,
  isAccountApiConfigured, UnityCatalogAccountError,
} from '@/lib/azure/unity-catalog-account-client';
import { listOneLakeWorkspaces } from '@/lib/azure/onelake-catalog-client';
import { listDatabricksWorkspaces } from '@/lib/azure/databricks-discovery';
import { metastoreRegistrationsContainer, type MetastoreRegistration } from '@/lib/azure/cosmos-client';
import {
  registerDatabricksUnityCatalogSource, defineDatabricksUnityCatalogScan, triggerScanRun,
  PurviewNotConfiguredError, PurviewError,
} from '@/lib/azure/purview-client';
import { withSession } from '@/lib/api/route-toolkit';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { tenantScopeId } from '@/lib/auth/session';
import { admitDatabricksHost } from '@/lib/azure/endpoint-host-policy';
import { isAdminRegistration, metastoreAdminRecord } from '@/lib/azure/metastore-registrations';
import { METASTORE_REGISTER_ADMIN_ONLY } from '@/lib/util/admin-only-copy';
import { logSafe } from '@/lib/util/log-safe';

/** Detect the "calling identity is not a Databricks account admin" 403 that
 *  the UC account/metastore API returns. Databricks phrases this a few ways
 *  ("not an account admin", "User is not an account admin for Account"). */
function isAccountAdmin403(status?: number, message?: string): boolean {
  if (status !== 403) return false;
  const m = (message || '').toLowerCase();
  return m.includes('account admin') || m.includes('account-admin');
}

const ACCOUNT_ADMIN_GATE = {
  title: 'Unity Catalog not enabled / metastore not listable',
  detail:
    'Listing Unity Catalog metastores needs the workspace to be attached to a UC metastore AND the caller to be a ' +
    'Databricks account/metastore admin. If the catalog is empty, the workspace likely has no UC metastore yet — ' +
    'a Databricks ACCOUNT ADMIN must create one (once per region) and assign it to the workspace. ' +
    'Selecting a workspace below still lists its UC catalogs directly (no account-admin needed) once UC is enabled.',
  remediation: {
    role: 'Databricks "Account Admin" (to enable UC) → then "Metastore Admin" for the Loom UAMI (least-privilege)',
    identity: 'The Console UAMI named by LOOM_UAMI_CLIENT_ID',
    where: 'Databricks ACCOUNT console (accounts.azuredatabricks.net) → Catalog → Create metastore + Assign to workspace; then run scripts/csa-loom/add-loom-uami-to-uc-metastore-admin.sh',
    docs: 'docs/fiab/catalog/metastores.md#enabling-unity-catalog-on-a-loom-databricks-workspace-one-time-account-admin',
  },
};

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Best-effort read of the registrations a caller sees: the tenant's rows, plus
 * rows kept under the caller's own id by an earlier version. Each row says
 * whether it is in use (`adminRegistered`); one that is not needs a tenant admin
 * to register the workspace again. Returns
 * `null` (NOT an empty list) when the Cosmos read fails so the caller can
 * surface an honest degraded envelope instead of silently rendering an empty
 * registrations list during an outage (no-vaporware.md).
 */
async function listRegistrations(
  tenantId: string,
  oid: string,
): Promise<Array<MetastoreRegistration & { adminRegistered: boolean }> | null> {
  try {
    const c = await metastoreRegistrationsContainer();
    const { resources } = await c.items
      .query<MetastoreRegistration>({
        query: 'SELECT * FROM c WHERE c.tenantId = @t OR c.tenantId = @o',
        parameters: [{ name: '@t', value: tenantId }, { name: '@o', value: oid }],
      })
      .fetchAll();
    const rows = resources.map((r) => ({ ...r, adminRegistered: isAdminRegistration(r, tenantId) }));
    const inUse = new Set(rows.filter((r) => r.adminRegistered).map((r) => r.workspaceUrl));
    return rows.filter((r) => r.adminRegistered || !inUse.has(r.workspaceUrl));
  } catch (e: any) {
    // Log the underlying Cosmos error so an outage is diagnosable in the
    // Console logs (not swallowed); the caller turns the null into an honest
    // degraded envelope instead of a silent empty registrations list.
    console.warn(`[catalog/metastores] registration read failed for tenant ${logSafe(tenantId)}: ${logSafe(e?.message || e)}`);
    return null;
  }
}

export const GET = withSession(async (_req, { session: s }) => {
  const tenantId = tenantScopeId(s);

  // `unityOk` (#4656): an honest, top-level SIBLING of `ok` scoped to the Unity
  // listing specifically. `ok` means "the envelope executed" and must stay true
  // on a partial Unity outage — the Console catalog-shell page renders the
  // WHOLE surface (registrations, OneLake, Purview, discoverable workspaces)
  // only when `ok` is true, so flipping the shared `ok` on a Unity-only failure
  // would blank every OTHER working backend too (a bigger no-vaporware.md
  // violation than the one being fixed here). `unityOk` is the field a caller
  // checking only `ok`-adjacent top-level keys would actually see, instead of
  // the real state being buried only in the `unityWorkspaceErrors` sibling
  // array — which is exactly the shape the gov-bff-verify failure measured.
  const result: any = { ok: true, unityOk: true };

  // Unity — federated metastore list. listAllMetastores() folds per-workspace
  // failures into synthetic `ERROR_<host>` rows so one bad workspace doesn't
  // 500 the whole call. We split those out here: account-admin 403s become an
  // honest gate, other per-workspace errors become a `unityWorkspaceErrors`
  // list, and only real metastores stay in `result.unity`.
  try {
    const metas = await listAllMetastores();
    const real: typeof metas = [];
    const workspaceErrors: Array<{ workspace_hostname: string; message: string; accountAdmin: boolean }> = [];
    let accountAdminGate = false;
    for (const m of metas) {
      if (m.metastore_id.startsWith('ERROR_')) {
        const adminLike = /account.?admin/i.test(m.name);
        if (adminLike) accountAdminGate = true;
        workspaceErrors.push({
          workspace_hostname: m.workspace_hostname,
          message: m.name,
          accountAdmin: adminLike,
        });
      } else {
        real.push(m);
      }
    }
    result.unity = real;
    result.unityHosts = safeEnvHosts();
    if (workspaceErrors.length) {
      result.unityWorkspaceErrors = workspaceErrors;
      // A workspace gated purely on "needs a Databricks account admin" already
      // carries its own honest, well-understood signal (`accountAdminGate`
      // below) — an expected, documented state. Any OTHER per-workspace error
      // means a workspace that was EXPECTED to list came back failed instead,
      // which is the #4656 defect: flip the Unity verdict for that.
      if (workspaceErrors.some((w) => !w.accountAdmin)) result.unityOk = false;
    }
    if (accountAdminGate) result.accountAdminGate = ACCOUNT_ADMIN_GATE;
  } catch (e: any) {
    result.unity = [];
    if (isAccountAdmin403(e?.status, e?.message)) {
      result.accountAdminGate = ACCOUNT_ADMIN_GATE;
    } else {
      result.unityError = e?.message || String(e);
      result.unityOk = false; // #4656: the whole Unity listing failed outright.
      if (e instanceof UnityCatalogNotConfiguredError) result.unityHint = e.hint;
    }
  }

  // Persisted registrations (Cosmos) — what makes registration survive reloads.
  // A Cosmos failure degrades honestly (empty list + warning) rather than
  // silently rendering "no registrations".
  const registrations = await listRegistrations(tenantId, s.claims.oid);
  if (registrations === null) {
    result.registrations = [];
    result.degraded = true;
    result.warning =
      'Persisted metastore registrations could not be read (Cosmos query failed) — the registrations list may be incomplete. ' +
      'Live Unity Catalog / HMS listings are unaffected. Retry, or check the Cosmos account / Console UAMI data-plane role if this persists.';
  } else {
    result.registrations = registrations;
  }

  // Account metastores (for the attach picker). Soft-fail with an honest gate
  // when the account API isn't configured or the UAMI isn't an account admin.
  result.accountApiConfigured = isAccountApiConfigured();
  if (result.accountApiConfigured) {
    try {
      result.accountMetastores = await listAccountMetastores();
    } catch (e: any) {
      result.accountMetastores = [];
      if (e instanceof UnityCatalogAccountError && e.accountAdmin) {
        result.accountAdminGate = result.accountAdminGate || ACCOUNT_ADMIN_GATE;
      } else {
        result.accountMetastoresError = e?.message || String(e);
      }
    }
  } else {
    result.accountMetastores = [];
    result.accountApiHint = {
      missingEnvVar: 'LOOM_DATABRICKS_ACCOUNT_ID',
      detail:
        'Set LOOM_DATABRICKS_ACCOUNT_ID (the Databricks account GUID) on the Console Container App to enable one-click ' +
        'metastore attach. Registration + catalog listing work without it.',
      bicepModule: 'platform/fiab/bicep/modules/admin-plane/main.bicep (apps[].env)',
    };
  }

  // Discoverable Databricks workspaces (ARM) — powers the registration
  // dropdown. Soft-fail: if the identity can't read ARM we simply omit the
  // list and the UI falls back to manual hostname entry.
  try {
    result.discoverableWorkspaces = await listDatabricksWorkspaces();
  } catch (e: any) {
    result.discoverableWorkspaces = [];
    result.discoveryError = e?.message || String(e);
  }

  // OneLake
  try {
    result.onelake = await listOneLakeWorkspaces();
  } catch (e: any) {
    result.onelake = [];
    result.onelakeError = e?.message || String(e);
  }

  // Purview — surface the configured account env var if present.
  const account = process.env.LOOM_PURVIEW_ACCOUNT;
  if (account) {
    const shortName = normalizePurviewAccountName(account);
    // Cloud-aware endpoint (ARM-cache -> convention; .purview.azure.us in Gov).
    result.purview = { account: shortName, endpoint: purviewBaseSync(shortName), configured: true };
  } else {
    result.purview = null;
    result.purviewError = 'LOOM_PURVIEW_ACCOUNT not configured';
  }

  return NextResponse.json(result);
});

/** Env-only hostnames without throwing the NotConfigured gate (for display). */
function safeEnvHosts(): string[] {
  try { return listWorkspaceHostnames(); } catch { return []; }
}

export const POST = withSession(async (req: NextRequest, { session: s }) => {
  const gate = requireTenantAdmin(s, METASTORE_REGISTER_ADMIN_ONLY);
  if (gate) return gate;
  const tenantId = tenantScopeId(s);
  const who = s.claims.upn || s.claims.email || s.claims.oid;

  let body: any = {};
  try { body = await req.json(); } catch { /* allow empty */ }
  if (body.source !== 'unity-catalog' || !body.hostname) {
    return NextResponse.json({ ok: false, error: 'source=unity-catalog and hostname required' }, { status: 400 });
  }
  let host: string;
  try {
    host = await admitDatabricksHost(String(body.hostname), { registering: true });
  } catch (e) {
    const refused = ownStoreResponse(e);
    if (refused) return refused;
    throw e;
  }
  const workspaceNumericId: string | undefined = body.workspaceNumericId ? String(body.workspaceNumericId) : undefined;
  const workspaceName: string | undefined = body.workspaceName;
  const workspaceArmId: string | undefined = body.workspaceArmId;
  const metastoreId: string | undefined = body.metastoreId;
  const defaultCatalog: string = body.defaultCatalog || 'main';
  const registerPurview: boolean = !!body.registerPurview;
  const runScan: boolean = !!body.runScan;
  const purviewCollection: string | undefined = body.purviewCollection;
  const scanCfg = body.scan as { httpPath?: string; credentialName?: string; integrationRuntimeName?: string; auth?: 'managed-identity' | 'access-token' } | undefined;

  // ---- Step 1: probe the workspace's UC catalogs (no account-admin needed) ----
  // A catalogs 401/403 means the workspace is unreachable for this identity —
  // a hard failure worth returning with the upstream code (we don't persist a
  // registration we can't even read).
  let catalogs: Awaited<ReturnType<typeof listCatalogs>> = [];
  try {
    catalogs = await listCatalogs(host, { registering: true });
  } catch (e: any) {
    const status = e instanceof UnityCatalogError ? e.status : 500;
    return NextResponse.json({
      ok: false,
      probed: host,
      error: e?.message || String(e),
      ...(isAccountAdmin403(status, e?.message) ? { accountAdminGate: ACCOUNT_ADMIN_GATE } : {}),
    }, { status });
  }

  // ---- Step 2: persist the registration to Cosmos (survives reloads) ----
  const now = new Date().toISOString();
  let registration: MetastoreRegistration;
  let persisted = false;
  try {
    const c = await metastoreRegistrationsContainer();
    let existing: MetastoreRegistration | undefined;
    // An earlier row for the same workspace may be kept under the caller's own id.
    for (const partition of new Set([tenantId, s.claims.oid])) {
      try {
        existing ??= (await c.item(host, partition).read<MetastoreRegistration>()).resource || undefined;
      } catch { /* not found */ }
    }
    registration = {
      id: host,
      tenantId,
      adminRecord: metastoreAdminRecord(s, host),
      workspaceUrl: host,
      workspaceName: workspaceName ?? existing?.workspaceName,
      workspaceArmId: workspaceArmId ?? existing?.workspaceArmId,
      workspaceNumericId: workspaceNumericId ?? existing?.workspaceNumericId,
      metastoreId: existing?.metastoreId,
      defaultCatalog: existing?.defaultCatalog,
      ucAttached: existing?.ucAttached ?? false,
      purviewSourceName: existing?.purviewSourceName,
      purviewScanName: existing?.purviewScanName,
      lastScanRunId: existing?.lastScanRunId,
      purviewRegistered: existing?.purviewRegistered ?? false,
      purviewScanned: existing?.purviewScanned ?? false,
      registeredAt: existing?.registeredAt ?? now,
      registeredBy: existing?.registeredBy ?? who,
      updatedAt: now,
    };
    await c.items.upsert(registration);
    persisted = true;
  } catch (e: any) {
    // If we can't even persist, the core acceptance ("survives reloads") fails —
    // surface it but still return the catalogs we already read.
    return NextResponse.json({
      ok: false,
      probed: host,
      catalogs,
      error: `Failed to persist registration: ${e?.message || String(e)}`,
    }, { status: 500 });
  }

  const steps: Record<string, unknown> = {};
  let accountAdminGate: typeof ACCOUNT_ADMIN_GATE | undefined;

  // Also surface the workspace's currently-assigned metastore (read-only probe).
  try {
    const metastores = await listMetastoresFromWorkspace(host);
    steps.workspaceMetastores = metastores;
  } catch (e: any) {
    if (isAccountAdmin403(e instanceof UnityCatalogError ? e.status : undefined, e?.message)) {
      accountAdminGate = ACCOUNT_ADMIN_GATE;
    }
  }

  // ---- Step 3: attach to a UC metastore (account-plane) when requested ----
  if (metastoreId) {
    if (!isAccountApiConfigured()) {
      steps.attach = {
        ok: false,
        gate: accountApiGate(),
      };
    } else if (!workspaceNumericId) {
      steps.attach = {
        ok: false,
        error:
          'Numeric Databricks workspace id is required to attach a metastore. Pick the workspace from the discovered ' +
          'list (it carries the id) rather than typing the hostname manually.',
      };
    } else {
      try {
        const assignment = await assignMetastore(workspaceNumericId, metastoreId, defaultCatalog);
        registration.metastoreId = metastoreId;
        registration.defaultCatalog = defaultCatalog;
        registration.ucAttached = true;
        steps.attach = { ok: true, assignment };
      } catch (e: any) {
        if (e instanceof UnityCatalogAccountError && e.accountAdmin) {
          accountAdminGate = ACCOUNT_ADMIN_GATE;
          steps.attach = { ok: false, accountAdminGate: ACCOUNT_ADMIN_GATE };
        } else {
          steps.attach = { ok: false, error: e?.message || String(e) };
        }
      }
    }
  } else {
    // No metastoreId passed — surface whatever the workspace is already attached
    // to, best-effort, so the UI can reflect current state.
    try {
      const current = await getWorkspaceMetastoreAssignment(workspaceNumericId || '0');
      if (current?.metastore_id) {
        registration.metastoreId = registration.metastoreId || current.metastore_id;
        registration.ucAttached = true;
        steps.currentAssignment = current;
      }
    } catch { /* best-effort */ }
  }

  // ---- Step 4: register as a Purview source + optionally scan ----
  if (registerPurview) {
    if (!process.env.LOOM_PURVIEW_ACCOUNT) {
      steps.purview = {
        ok: false,
        gate: {
          title: 'Purview not configured',
          detail: 'Set LOOM_PURVIEW_ACCOUNT on the Console Container App to register this workspace as a Purview Data Map source.',
          envVar: 'LOOM_PURVIEW_ACCOUNT',
          bicepModule: 'platform/fiab/bicep/modules/admin-plane/catalog.bicep',
        },
      };
    } else if (!registration.metastoreId) {
      steps.purview = {
        ok: false,
        error: 'A UC metastore id is required to register the Azure Databricks Unity Catalog source in Purview. Attach a metastore first (or select one above).',
      };
    } else {
      const sourceName = `adbuc-${trimChar(host.replace(/[^a-z0-9]+/gi, '-'), '-').slice(0, 50)}`;
      try {
        const ds = await registerDatabricksUnityCatalogSource({
          name: sourceName,
          metastoreId: registration.metastoreId,
          collectionName: purviewCollection,
        });
        registration.purviewSourceName = sourceName;
        registration.purviewRegistered = true;
        const purviewStep: Record<string, unknown> = { ok: true, source: ds };

        // Scan define + trigger — MI-first. The Databricks UC scan supports a
        // system-assigned managed identity (DEFAULT — no Key Vault), an Access
        // Token stored in Key Vault, or a service principal (per Learn). We pick
        // managed-identity unless the operator supplied a Key-Vault credential
        // name. Either way a running SQL Warehouse + its HTTP path is required;
        // the step gates honestly when the HTTP path is missing.
        if (runScan) {
          const scanAuth: 'managed-identity' | 'access-token' =
            scanCfg?.auth || (scanCfg?.credentialName ? 'access-token' : 'managed-identity');
          const missingHttpPath = !scanCfg?.httpPath;
          const missingCredential = scanAuth === 'access-token' && !scanCfg?.credentialName;
          if (missingHttpPath || missingCredential) {
            purviewStep.scanGate = {
              title: 'Scan needs a SQL Warehouse HTTP path' + (missingCredential ? ' + a Key Vault credential' : ''),
              detail:
                'Microsoft Purview scans of Azure Databricks Unity Catalog need a running SQL Warehouse and its HTTP path. ' +
                'For auth, the Purview account’s system-assigned managed identity is used by default (no Key Vault) — ' +
                'register that managed identity as a Databricks service principal (using the Purview Application ID) and grant ' +
                'it UC SELECT/USE privileges (scripts/csa-loom/setup-purview-databricks-scan.sh). ' +
                'Alternatively, supply a Purview credential name backed by a Key Vault Access Token (PAT). ' +
                'Table/column lineage additionally requires the system.access schema enabled in Unity Catalog.',
              authMethod: scanAuth,
              docs: 'https://learn.microsoft.com/purview/register-scan-azure-databricks-unity-catalog#authentication-for-a-scan',
            };
          } else {
            const scanName = `${sourceName}-scan`;
            try {
              const scan = await defineDatabricksUnityCatalogScan(sourceName, scanName, {
                workspaceUrl: `https://${host}`,
                httpPath: scanCfg!.httpPath!,
                auth: scanAuth,
                credentialName: scanCfg?.credentialName,
                integrationRuntimeName: scanCfg?.integrationRuntimeName,
                collectionName: purviewCollection,
              });
              registration.purviewScanName = scanName;
              const run = await triggerScanRun(sourceName, scanName);
              registration.lastScanRunId = run.runId;
              registration.purviewScanned = true;
              purviewStep.scan = { ok: true, scan, runId: run.runId, authMethod: scanAuth };
            } catch (e: any) {
              purviewStep.scan = { ok: false, error: e?.message || String(e) };
            }
          }
        }
        steps.purview = purviewStep;
      } catch (e: any) {
        if (e instanceof PurviewNotConfiguredError) {
          steps.purview = { ok: false, gate: e.hint };
        } else if (e instanceof PurviewError) {
          steps.purview = { ok: false, error: e.message, status: e.status };
        } else {
          steps.purview = { ok: false, error: e?.message || String(e) };
        }
      }
    }
  }

  // Re-persist the updated registration so the attach/Purview status sticks.
  if (persisted) {
    try {
      registration.updatedAt = new Date().toISOString();
      const c = await metastoreRegistrationsContainer();
      await c.items.upsert(registration);
    } catch { /* best-effort — the initial persist already succeeded */ }
  }

  return NextResponse.json({
    ok: true,
    probed: host,
    persisted,
    registration,
    catalogs,
    steps,
    ...(accountAdminGate ? { accountAdminGate } : {}),
  });
});

/** Build the account-API not-configured hint without constructing the error
 *  (the constructor needs a hint object). Kept inline so the route stays one
 *  file; mirrors UnityCatalogAccountNotConfiguredError.hint. */
function accountApiGate() {
  return {
    missingEnvVar: 'LOOM_DATABRICKS_ACCOUNT_ID',
    detail:
      'Metastore attach is an account-level operation. Set LOOM_DATABRICKS_ACCOUNT_ID (the Databricks account GUID) ' +
      'on the Console Container App and make the Loom UAMI a Databricks account admin. The registration still persists ' +
      'and lists catalogs without it — only the one-click attach is unavailable.',
    bicepModule: 'platform/fiab/bicep/modules/admin-plane/main.bicep (apps[].env)',
  };
}
