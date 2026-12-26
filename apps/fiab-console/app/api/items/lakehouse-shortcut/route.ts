/**
 * Lakehouse shortcut item — the Azure-native equivalent of a OneLake shortcut.
 *
 * A shortcut is a NAMED POINTER to external data that a lakehouse reads IN PLACE
 * without copying. The pointer (name + a CONNECTOR: source type + non-secret
 * coordinates + an optional Key Vault `secretRef`) persists as a Cosmos workspace
 * item; every source resolves against a REAL Azure/cloud backend so a shortcut is
 * proven to resolve WITHOUT moving a byte. No Microsoft Fabric / OneLake
 * dependency (no-fabric-dependency.md).
 *
 * Source types (Azure-native parity with Fabric's New-shortcut dialog):
 *   internal      internal lakehouse-to-lakehouse (primary ADLS Gen2 medallion) — UAMI
 *   adls          external ADLS Gen2 account + container + path                 — UAMI (or SAS)
 *   blob          Azure Blob account + container + path                         — UAMI (or SAS)
 *   s3            Amazon S3 bucket (region + access key)                        — KV secret
 *   s3compatible  S3-compatible store (endpoint host + access key)             — KV secret
 *   gcs           Google Cloud Storage bucket (service-account JSON)           — KV secret
 *   dataverse     Dataverse via its Azure Synapse Link ADLS Gen2 export path   — UAMI
 *
 *   GET    /api/items/lakehouse-shortcut?workspaceId=…          → { ok, shortcuts, adlsConfigured, kvConfigured }
 *   POST   /api/items/lakehouse-shortcut?workspaceId=…  { sourceType, displayName, …connector, secret? }
 *   POST   /api/items/lakehouse-shortcut?workspaceId=…  { action:'verify', sourceType, …connector, secret? }
 *   DELETE /api/items/lakehouse-shortcut?workspaceId=…&id=…     → delete the pointer (+ its KV secret)
 *
 * Secrets (S3/GCS access keys, SAS) go to Key Vault via the shortcut vault and
 * only a `secretRef` is persisted — never raw secret material in Cosmos
 * (no-vaporware.md). Honest gate: when a source needs a secret but no shortcut
 * Key Vault is configured, create returns 503 naming LOOM_SHORTCUT_KEYVAULT.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { authorizeItemWorkspace, authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { getAccountName, hasConfiguredContainers } from '@/lib/azure/adls-client';
import { getDfsSuffix } from '@/lib/azure/cloud-endpoints';
import {
  browseAdls, listS3Objects, listGcsObjects, listAdlsWithSas, listDataverseEntities,
  ShortcutSourceError, type BrowseResult, type GcsServiceAccount,
} from '@/lib/azure/shortcut-client';
import {
  putShortcutSecret, deleteShortcutSecret, shortcutKeyVaultConfigGate,
} from '@/lib/azure/kv-secrets-client';
import { assertSecretReadAllowed } from '@/lib/azure/kv-secret-purpose';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { apiError } from '@/lib/api/respond';
import {
  pickTablesEngine, createTablesShortcut, dropShortcutObject, bindExternalSource,
  dropExternalBinding, isMintedEngineObject, type TablesRegistration, type EngineGate,
} from '@/lib/azure/shortcut-engines';
import type { ShortcutCredentialRef } from '@/lib/azure/lakehouse-shortcuts';
import { executeQuery, serverlessTarget } from '@/lib/azure/synapse-sql-client';
import { trimSlashes } from '@/lib/util/trim';
import { NoUsableWarehouseError } from '@/lib/api/databricks-access';
import { shortcutKept } from '@/app/api/lakehouse/_lib/shortcut-drop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export type SourceType = 'internal' | 'adls' | 'blob' | 's3' | 's3compatible' | 'gcs' | 'dataverse';
const SOURCE_TYPES: SourceType[] = ['internal', 'adls', 'blob', 's3', 's3compatible', 'gcs', 'dataverse'];
/** Sources whose credential MUST be persisted to Key Vault to resolve later. */
const SECRET_REQUIRED = new Set<SourceType>(['s3', 's3compatible', 'gcs']);

/** A shortcut is a named POINTER (kind='files') or a zero-copy queryable external
 *  TABLE/VIEW (kind='tables') the lakehouse SQL endpoint reads in place. */
export type ShortcutKind = 'files' | 'tables';
const SHORTCUT_KINDS: ShortcutKind[] = ['files', 'tables'];
type TableFormat = 'delta' | 'parquet' | 'csv' | 'json';
const TABLE_FORMATS: TableFormat[] = ['delta', 'parquet', 'csv', 'json'];

function isGate(x: unknown): x is EngineGate {
  return !!x && typeof x === 'object' && (x as EngineGate).gated === true;
}

/**
 * #3611 — is `name` a secret this route is allowed to DESTROY?
 *
 * `state.secretRef` is item state, and item state is writable by the caller
 * (the generic item PATCH replaces `state` wholesale). The vault it names is
 * the MAIN Loom vault in every shipped deployment — `admin-plane/main.bicep`
 * sets LOOM_SHORTCUT_KEYVAULT to the admin-plane vault and no params file
 * overrides it — so an unchecked `secretRef` let any authenticated user with a
 * shortcut in their OWN workspace soft-delete `loom-msal-client-secret` and
 * reproduce the 2026-07-19 production sign-in outage.
 *
 * The name-space policy is reused verbatim from the READ path
 * (`getShortcutSecretValue` → `assertSecretReadAllowed`): DELETING a credential
 * is at least as destructive as reading it, and the set of names this surface
 * may legitimately touch is identical — the `loom-sc-` / `loom-shortcut-`
 * names Loom itself mints, and never a platform credential.
 *
 * This is the control that holds regardless of HOW `state.secretRef` was
 * written, which is why it is the primary fix rather than the write-side guard:
 * it also covers `createOwnedItem` (deliberately unguarded, so the `.loomapp`
 * import can carry nested `env[].secretRef`) and any route added later.
 */
function mayDeleteShortcutSecret(name: unknown): name is string {
  if (typeof name !== 'string' || !name.trim()) return false;
  try {
    assertSecretReadAllowed(name, 'shortcut-credential');
    return true;
  } catch {
    return false;
  }
}

/**
 * #3611 — may this route interpolate `state.engineObject` into SQL?
 *
 * Delegates to `isMintedEngineObject`, which lives beside this module's mints
 * (`synapseObject` / `synapseQualified` / `ucObject`) and carries the
 * enumeration of every minted schema (`SYNAPSE_MINTED_SCHEMAS`). There is
 * exactly ONE definition of the policy in the codebase; this is a re-export for
 * readability at the call sites below, not a second copy.
 *
 * WHAT THIS ESTABLISHES, precisely: that the stored name is inside the
 * name-space Loom registers shortcut engine objects into — `<LOOM_SERVERLESS_DB
 * (default loom_lakehouse)>.<shortcuts|lakehouse>.<leaf>` on Synapse (or the
 * 2-part form of the same), `loom.<schema>.<table>` on Databricks. It does NOT
 * establish who wrote the value, or that Loom created the underlying object,
 * and it is an ENUMERATION — a mint that is not listed there is refused, which
 * is why the DELETE path reports a refusal instead of passing over it.
 *
 * THE PREVIOUS REVISION OF THIS CHECK WAS WEAKER THAN ITS COMMENT CLAIMED. It
 * tested only "well-formed 1–3 part identifier" while asserting it was "the
 * shape registerTablesObject MINTS". `master.sys.sql_logins`,
 * `finance_db.dbo.payroll` and `loom_lakehouse.dbo.someone_elses_view` are all
 * well-formed identifiers and all passed; `dropShortcutObject` reads the target
 * DATABASE out of `parts[0]`; and `state` is caller-supplied at create time
 * (`createOwnedItem` takes it wholesale). Separator-escaping was never the whole
 * problem — WHICH OBJECT is, and only the name-space answers that.
 * #3960 — IT NOW ALSO CARRIES THE ITEM ID. Both call sites below know which
 * shortcut ITEM the stored `engineObject` came off, and `registerTablesObject`
 * mints the leaf as `${id.slice(0,8)}_${displayName}` precisely so two
 * shortcuts cannot collide. Passing that id makes the guard check the mint
 * prefix it already promises, so item A's state naming item B's table is
 * refused rather than DROPped / SELECTed as the Console UAMI.
 */
function isSafeEngineObject(v: unknown, engine?: string, itemId?: string): v is string {
  return isMintedEngineObject(v, engine, itemId ? { itemId } : undefined);
}

/**
 * Longest `displayName` a Tables shortcut may be created with (#3960).
 * 8 (the `id.slice(0,8)` mint prefix) + 1 (the `_`) + 119 = 128, the T-SQL
 * identifier limit. Enforced at POST, where the mint is decided — see the check
 * itself for why an uncapped name fails silently rather than loudly.
 */
const MAX_SHORTCUT_DISPLAY_NAME = 119;

/**
 * Register a Tables shortcut as a REAL zero-copy external table/view on the
 * default Azure-native engine (Synapse Serverless view via OPENROWSET, or —
 * when only Databricks is configured — a Unity Catalog external table over the
 * abfss/object location). The lakehouse SQL analytics endpoint then queries it
 * by its 3-part `engineObject` name WITHOUT copying a byte. No Fabric REST.
 *
 * `resolved` is the proven read address from resolveByType(); `secretRef` is the
 * Key Vault secret name for S3/GCS credentials (bindExternalSource resolves it).
 * Returns a TablesRegistration on success or an EngineGate (honest, Fix-it-able).
 */
async function registerTablesObject(opts: {
  session: SessionPayload;
  id: string;
  displayName: string;
  sourceType: SourceType;
  resolved: ResolveOk;
  secretRef?: string;
  format?: TableFormat;
}): Promise<TablesRegistration | EngineGate> {
  const { session, id, displayName, sourceType, resolved, secretRef, format } = opts;
  // Namespace the engine object by the shortcut id so two shortcuts of the same
  // display name (across workspaces) never collide in the shared `shortcuts`
  // schema / `loom` UC catalog, and never leak across tenants.
  const engName = `${id.slice(0, 8)}_${displayName}`;
  const lakehouseNs = `sc_${id.slice(0, 8)}`;

  // S3 / GCS: bind the external cloud source (UC external location / Synapse
  // data source over a Key-Vault-stored credential) then register the table.
  if (sourceType === 's3' || sourceType === 'gcs') {
    if (!secretRef) {
      return { gated: true, code: 'needs_credential', hint: `${sourceType.toUpperCase()} Tables shortcuts need a stored credential — save a Key Vault-backed shortcut secret first.` };
    }
    const targetType = sourceType === 'gcs' ? 'gcs' : 's3';
    const credentialRef: ShortcutCredentialRef = {
      kind: sourceType === 'gcs' ? 'gcsServiceAccount' : 'awsKeys',
      keyVaultSecret: secretRef,
    };
    // The credential is resolved as THIS item's: the resolver accepts only the
    // `loom-shortcut-<id>` name this route minted for it.
    const bind = await bindExternalSource({
      lakehouseId: lakehouseNs, name: engName, targetType, targetUri: resolved.targetUri, credentialRef,
      owner: { kind: 'item', itemId: id },
    });
    if (isGate(bind)) return bind;
    const m = bind.readUri.match(/^(?:s3a?|gs):\/\/[^/]+\/?(.*)$/i);
    return createTablesShortcut({
      session, lakehouseId: lakehouseNs, name: engName, abfssUri: bind.readUri, format,
      external: { objectUri: bind.readUri, ucExternalLocation: bind.ucExternalLocation, synapseDataSource: bind.synapse?.dataSource, objectKey: m ? m[1] : '' },
    });
  }

  // S3-compatible (MinIO/Wasabi/etc): no Synapse/UC external-location binding on
  // the default path — surface as a Files shortcut, or use the lakehouse editor's
  // Shortcuts tab which carries the full external-credential engine.
  if (sourceType === 's3compatible') {
    return { gated: true, code: 's3compatible_files_only', hint: 'S3-compatible sources register as Files shortcuts (read in a notebook via the stored credential). Use kind=files, or create the Tables shortcut from the lakehouse editor Shortcuts tab.' };
  }

  // ADLS / Blob / internal / Dataverse: an abfss read address the engine reads
  // in place on the Console UAMI (OPENROWSET / UC external table over abfss).
  const abfss = resolved.abfss;
  if (!abfss) {
    return { gated: true, code: 'no_abfss_target', hint: 'A Tables shortcut needs an ADLS Gen2 (abfss) target the query engine can read in place.' };
  }
  return createTablesShortcut({ session, lakehouseId: lakehouseNs, name: engName, abfssUri: abfss, format });
}

function err(error: string, status: number, extra?: Record<string, unknown>) {
  return apiError(error, status, extra);
}

function sanitize(e: any): string {
  return (e?.message || String(e)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** Sovereign-cloud-correct abfss:// for an ADLS-family target (bare account name). */
function buildAbfss(account: string, container: string, path: string): string {
  const acct = (account || '').replace(/^https?:\/\//, '').split('.')[0];
  const clean = trimSlashes((path || ''));
  return `abfss://${container}@${acct}.${getDfsSuffix()}/${clean}`;
}

function sampleOf(r: BrowseResult) {
  return r.entries.slice(0, 10).map((e) => ({ name: e.name, isDirectory: e.isDirectory, size: e.size }));
}

interface Connector {
  container?: string; path?: string; account?: string;
  bucket?: string; region?: string; endpointHost?: string;
  environmentUrl?: string; exportAbfssUri?: string;
}

type ResolveOk = { resolved: true; targetUri: string; abfss?: string; entryCount: number; sample: any[] };
type ResolveNo = { resolved: false; reason: string; code?: string; status: number };

/**
 * Resolve + prove a source connector against its REAL backend by listing one
 * level (no copy). `secret` is the plaintext credential the caller supplied for
 * this request only (never persisted here). Returns the resolved read address +
 * entry count, or an honest not-resolved reason with a machine code + status.
 */
async function resolveByType(sourceType: SourceType, cfg: Connector, secret?: string): Promise<ResolveOk | ResolveNo> {
  const path = trimSlashes((cfg.path || ''));
  const sas = (secret || '').trim();
  try {
    if (sourceType === 'internal') {
      const container = (cfg.container || '').trim();
      if (!container) return { resolved: false, reason: 'Target container is required.', status: 400 };
      if (!hasConfiguredContainers()) {
        return {
          resolved: false,
          code: 'not_configured',
          reason: 'No ADLS Gen2 data lake is configured. Set LOOM_BRONZE_URL / LOOM_SILVER_URL / LOOM_GOLD_URL (the DLZ medallion containers) so shortcuts can resolve internal paths.',
          status: 503,
        };
      }
      const account = getAccountName();
      const r = await browseAdls({ account, container, prefix: path });
      const abfss = buildAbfss(account, container, path);
      return { resolved: true, targetUri: abfss, abfss, entryCount: r.entries.length, sample: sampleOf(r) };
    }

    if (sourceType === 'adls' || sourceType === 'blob') {
      const account = (cfg.account || '').trim().replace(/^https?:\/\//, '').split('.')[0];
      const container = (cfg.container || '').trim();
      if (!account || !container) return { resolved: false, reason: 'Storage account and container/filesystem are required.', status: 400 };
      const r: BrowseResult = sas
        ? await listAdlsWithSas({ account, container, path, sasToken: sas })
        : await browseAdls({ account, container, prefix: path });
      const abfss = buildAbfss(account, container, path);
      return { resolved: true, targetUri: abfss, abfss, entryCount: r.entries.length, sample: sampleOf(r) };
    }

    if (sourceType === 's3' || sourceType === 's3compatible') {
      const bucket = (cfg.bucket || '').trim();
      const region = (cfg.region || 'us-east-1').trim();
      if (!bucket) return { resolved: false, reason: 'S3 bucket is required.', status: 400 };
      if (!sas || !sas.includes(':')) {
        return { resolved: false, code: 'needs_credential', reason: "S3 requires an access key in 'AccessKeyId:SecretAccessKey' form.", status: 400 };
      }
      const idx = sas.indexOf(':');
      const accessKeyId = sas.slice(0, idx);
      const secretAccessKey = sas.slice(idx + 1);
      let endpointHost: string | undefined;
      if (sourceType === 's3compatible') {
        endpointHost = (cfg.endpointHost || '').trim();
        if (!endpointHost) return { resolved: false, reason: 'An S3-compatible endpoint host is required (e.g. minio.example.com).', status: 400 };
      }
      const r = await listS3Objects({ bucket, region, prefix: path, accessKeyId, secretAccessKey, endpointHost });
      return { resolved: true, targetUri: `s3://${bucket}/${path}`, entryCount: r.entries.length, sample: sampleOf(r) };
    }

    if (sourceType === 'gcs') {
      const bucket = (cfg.bucket || '').trim();
      if (!bucket) return { resolved: false, reason: 'GCS bucket is required.', status: 400 };
      if (!sas) return { resolved: false, code: 'needs_credential', reason: 'GCS requires a service-account JSON key.', status: 400 };
      let serviceAccount: GcsServiceAccount;
      try { serviceAccount = JSON.parse(sas); } catch {
        return { resolved: false, reason: 'The GCS service-account key must be valid JSON (client_email + private_key).', status: 400 };
      }
      const r = await listGcsObjects({ bucket, prefix: path, serviceAccount });
      return { resolved: true, targetUri: `gs://${bucket}/${path}`, entryCount: r.entries.length, sample: sampleOf(r) };
    }

    if (sourceType === 'dataverse') {
      const exportUri = (cfg.exportAbfssUri || '').trim();
      if (!exportUri) return { resolved: false, reason: 'The Dataverse Azure Synapse Link export path (abfss://…) is required.', status: 400 };
      const r = await listDataverseEntities({ exportAbfssUri: exportUri, prefix: path });
      return { resolved: true, targetUri: exportUri, abfss: exportUri, entryCount: r.entries.length, sample: sampleOf(r) };
    }

    return { resolved: false, reason: `Unknown source type: ${sourceType}`, status: 400 };
  } catch (e: any) {
    if (e instanceof ShortcutSourceError) return { resolved: false, reason: sanitize(e), code: e.code, status: e.status || 502 };
    return { resolved: false, reason: sanitize(e), code: e?.code, status: (typeof e?.statusCode === 'number' ? e.statusCode : 502) };
  }
}

/** Pull the connector coordinates out of a request body. */
function connectorFromBody(body: any): Connector {
  return {
    container: typeof body?.container === 'string' ? body.container.trim() : undefined,
    path: typeof body?.path === 'string' ? body.path.trim() : undefined,
    account: typeof body?.account === 'string' ? body.account.trim() : undefined,
    bucket: typeof body?.bucket === 'string' ? body.bucket.trim() : undefined,
    region: typeof body?.region === 'string' ? body.region.trim() : undefined,
    endpointHost: typeof body?.endpointHost === 'string' ? body.endpointHost.trim() : undefined,
    environmentUrl: typeof body?.environmentUrl === 'string' ? body.environmentUrl.trim() : undefined,
    exportAbfssUri: typeof body?.exportAbfssUri === 'string' ? body.exportAbfssUri.trim() : undefined,
  };
}

/** Legacy rows (pre source-type) carried only container/path on the primary account. */
function shortcutView(r: WorkspaceItem) {
  const st = (r.state as any) || {};
  const sourceType: SourceType = (st.sourceType as SourceType) || 'internal';
  return {
    id: r.id,
    displayName: r.displayName,
    sourceType,
    kind: (st.kind as ShortcutKind) || 'files',
    format: st.format,
    engine: st.engine || 'none',
    engineObject: st.engineObject,
    engineStatus: st.engineStatus || (st.engineObject ? 'active' : undefined),
    engineDetail: st.engineDetail,
    container: st.container,
    path: st.path,
    account: st.account,
    bucket: st.bucket,
    targetUri: st.targetUri || st.abfss || (st.container ? `${st.container}/${st.path || ''}` : undefined),
    abfss: st.abfss,
    hasSecret: !!st.secretRef,
    entryCount: st.entryCount,
    lastVerifiedAt: st.lastVerifiedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export async function GET(req: NextRequest) {
  const s = getSession();
  if (!s) return err('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);
  try {
    // #2947 — was `loadWs(workspaceId, s.claims.oid)`: `assertOwner` inlined under
    // another name (a point read in the CALLER's partition), so it answered "did
    // you CREATE this workspace" and 404'd a tenant admin / shared member on the
    // editor's own shortcut LIST. Canonical ladder, read-scoped.
    {
      const denied = await authorizeWorkspace(s, workspaceId, { allowReadRoles: true });
      if (denied) return err('workspace not found', 404);
    }
    const items = await itemsContainer();
    const { resources } = await items.items.query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.workspaceId = @w AND c.itemType = @t ORDER BY c.updatedAt DESC',
      parameters: [{ name: '@w', value: workspaceId }, { name: '@t', value: 'lakehouse-shortcut' }],
    }, { partitionKey: workspaceId }).fetchAll();
    return NextResponse.json({
      ok: true, workspaceId,
      adlsConfigured: hasConfiguredContainers(),
      kvConfigured: !shortcutKeyVaultConfigGate(),
      shortcuts: resources.map(shortcutView),
    });
  } catch (e: any) { return err(sanitize(e), 500); }
}

export async function POST(req: NextRequest) {
  const s = getSession();
  if (!s) return err('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);
  const body = await req.json().catch(() => ({}));

  const sourceType = (String(body?.sourceType || 'internal') as SourceType);
  if (!SOURCE_TYPES.includes(sourceType)) return err(`sourceType must be one of ${SOURCE_TYPES.join(', ')}`, 400);
  const cfg = connectorFromBody(body);
  const secret = typeof body?.secret === 'string' ? body.secret : '';
  const kind: ShortcutKind = SHORTCUT_KINDS.includes(body?.kind) ? body.kind : 'files';
  const format: TableFormat = TABLE_FORMATS.includes(body?.format) ? body.format : 'delta';

  try {
    // #2947 — was `loadWs(workspaceId, s.claims.oid)`: `assertOwner` inlined under
    // another name (a point read in the CALLER's partition), so it answered "did
    // you CREATE this workspace" and 404'd a tenant admin / shared member on the
    // editor's own shortcut CREATE/QUERY. Canonical ladder, write-scoped.
    {
      const denied = await authorizeWorkspace(s, workspaceId);
      if (denied) return err('workspace not found', 404);
    }

    // Zero-copy QUERY: run SELECT TOP n over a Tables shortcut's engine object
    // through the Synapse Serverless SQL endpoint (the lakehouse SQL endpoint) —
    // reading the external data IN PLACE, no copy. Proves the acceptance in-editor.
    if (body?.action === 'query') {
      const id = String(body?.id || '').trim();
      if (!id) return err('id required', 400);
      const items = await itemsContainer();
      let row: WorkspaceItem | undefined;
      try {
        const { resource } = await items.item(id, workspaceId).read<WorkspaceItem>();
        row = resource || undefined;
      } catch (e: any) { if (e?.code !== 404) throw e; }
      if (!row || row.itemType !== 'lakehouse-shortcut') return err('shortcut not found', 404);
      const stt = (row.state as any) || {};
      if ((stt.kind || 'files') !== 'tables' || !stt.engineObject) {
        return err('This shortcut is not a queryable Tables shortcut. Create it with kind=tables.', 400, { code: 'not_queryable' });
      }
      // #3611 — `engineObject` is interpolated into `SELECT TOP n * FROM …` and
      // runs as the Console UAMI (a Synapse SQL admin), while being caller-
      // supplied item state. Anything outside the name-space Loom registers
      // into is refused before it reaches the engine, so this cannot become an
      // arbitrary-read surface over every object that principal can see.
      if (!isSafeEngineObject(stt.engineObject, stt.engine, id)) {
        // R7 — say only what was established. The check proves the stored name
        // is OUTSIDE the name-space Loom registers into; it does not establish
        // who wrote it, so it must not claim "Loom did not create this".
        return err(
          "This shortcut's stored engine object is outside the name-space Loom " +
          'registers shortcut engine objects into, so it is refused before it reaches ' +
          'the SQL engine. Recreate the shortcut (kind=tables) to re-register it.',
          400, { code: 'invalid_engine_object' },
        );
      }
      if (stt.engine === 'databricks') {
        // The UC external table is queryable from a Databricks SQL editor; the
        // Synapse TDS client cannot read a UC catalog. Return the queryable name
        // honestly rather than a fake grid (no-vaporware).
        return NextResponse.json({
          ok: true, engineObject: stt.engineObject, engine: 'databricks',
          columns: [], rows: [],
          note: `Query zero-copy in a Databricks SQL editor: SELECT * FROM ${stt.engineObject} LIMIT 100;`,
        });
      }
      if (!process.env.LOOM_SYNAPSE_WORKSPACE) {
        return err(
          'Synapse Serverless SQL endpoint not provisioned. Set LOOM_SYNAPSE_WORKSPACE and grant the Console UAMI Synapse SQL admin + Storage Blob Data Reader to query shortcuts zero-copy.',
          503, { code: 'synapse_not_configured' },
        );
      }
      const top = Math.min(Math.max(parseInt(String(body?.top || '100'), 10) || 100, 1), 1000);
      try {
        const result = await executeQuery(serverlessTarget('master'), `SELECT TOP ${top} * FROM ${stt.engineObject};`);
        return NextResponse.json({ ok: true, engineObject: stt.engineObject, engine: 'synapse', columns: result.columns, rows: result.rows, rowCount: result.rowCount });
      } catch (e: any) {
        const raw = sanitize(e);
        const isEmpty = /cannot be listed|does not exist|not found|no files|0x80070002/i.test(raw);
        if (isEmpty) return NextResponse.json({ ok: true, engineObject: stt.engineObject, engine: 'synapse', columns: [], rows: [], rowCount: 0, note: 'The shortcut target is empty or not yet populated — no rows (expected until the source has data).' });
        return err(raw, 502, { code: 'query_failed' });
      }
    }

    // Verify-only: resolve the target without persisting a pointer or a secret.
    if (body?.action === 'verify') {
      const r = await resolveByType(sourceType, cfg, secret || undefined);
      if (!r.resolved) return NextResponse.json({ ok: true, resolved: false, reason: r.reason, code: r.code });
      return NextResponse.json({ ok: true, resolved: true, targetUri: r.targetUri, abfss: r.abfss, entryCount: r.entryCount, sample: r.sample });
    }

    const displayName = String(body?.displayName || '').trim();
    if (!displayName) return err('displayName required', 400);
    // #3960 — CAP IT AT CREATE, where the mint is decided.
    //
    // `registerTablesObject` mints the engine leaf as
    // `${id.slice(0,8)}_${displayName}`, so the leaf is 9 + displayName.length
    // characters. Two hard bounds sit downstream and neither was checked here:
    // Synapse/T-SQL identifiers stop at 128 characters, and
    // `isMintedEngineObject` refuses any engineObject longer than 260. An
    // uncapped 235-character displayName therefore minted a name the ENGINE
    // truncates (so the DROP sink later targets a name that does not exist) or
    // that Loom's own guard refuses (so the object is orphaned and the shortcut
    // reads as `error`). Both are silent at create time — the POST returned 200.
    //
    // 119 is arithmetic, not a round number: 8 (id prefix) + 1 ('_') + 119 =
    // 128, the T-SQL identifier limit exactly.
    if (displayName.length > MAX_SHORTCUT_DISPLAY_NAME) {
      return err(
        `displayName is ${displayName.length} characters; the maximum is ${MAX_SHORTCUT_DISPLAY_NAME}. ` +
        `The Tables engine object is named "<first 8 chars of the item id>_<displayName>", and a SQL ` +
        `identifier stops at 128 characters — a longer name would be truncated by the engine or refused ` +
        `by Loom's own name-space guard, leaving the registered table orphaned.`,
        400, { code: 'display_name_too_long', max: MAX_SHORTCUT_DISPLAY_NAME },
      );
    }

    const needsSecret = SECRET_REQUIRED.has(sourceType);
    if (needsSecret && !secret.trim()) return err('This source requires a credential.', 400, { code: 'needs_credential' });

    // A shortcut whose secret must persist can only be created when a shortcut
    // Key Vault is configured (so the pointer resolves later). Honest gate.
    const willPersistSecret = !!secret.trim() && (needsSecret || sourceType === 'adls' || sourceType === 'blob');
    if (willPersistSecret) {
      const gate = shortcutKeyVaultConfigGate();
      if (gate) return err(gate.detail, 503, { code: 'kv_not_configured', missing: gate.missing });
    }

    // Resolve against the real backend BEFORE persisting — never a dangling pointer.
    const r = await resolveByType(sourceType, cfg, secret || undefined);
    if (!r.resolved) {
      return NextResponse.json(
        { ok: false, error: r.reason, code: r.code || 'not_resolved' },
        { status: r.status >= 400 ? r.status : 502 },
      );
    }

    const id = crypto.randomUUID();
    let secretRef: string | undefined;
    if (willPersistSecret) {
      // Recorded with the secret (Key Vault tags) — who saved it and for which item.
      const { name } = await putShortcutSecret(`loom-shortcut-${id}`, secret, {
        oid: s.claims.oid, upn: s.claims.upn || s.claims.email, tid: (s.claims as { tid?: string }).tid,
        itemId: id, workspaceId,
      });
      secretRef = name;
    }

    // Tables shortcut → register a REAL zero-copy external table/view on the
    // Azure-native engine so the lakehouse SQL endpoint can query it in place.
    let engine: 'synapse' | 'databricks' | 'none' = 'none';
    let engineObject: string | undefined;
    let engineStatus: 'active' | 'pending' | 'error' | undefined;
    let engineDetail: string | undefined;
    let tablesGate: EngineGate | undefined;
    if (kind === 'tables') {
      if (!pickTablesEngine()) {
        // Honest infra-gate: no query engine configured. Persist the pointer as
        // pending so it's visible + retryable; the editor renders a Fix-it.
        tablesGate = {
          gated: true, code: 'no_tables_engine',
          hint: 'A Tables shortcut registers a zero-copy external table, which needs a query engine. Set LOOM_SYNAPSE_WORKSPACE (Synapse Serverless — preferred) or LOOM_DATABRICKS_HOSTNAME (Databricks Unity Catalog). Files shortcuts work without either.',
        };
        engineStatus = 'pending';
        engineDetail = tablesGate.hint;
      } else {
        try {
          const reg = await registerTablesObject({ session: s, id, displayName, sourceType, resolved: r, secretRef, format });
          if (isGate(reg)) { tablesGate = reg; engineStatus = 'pending'; engineDetail = reg.hint; }
          else { engine = reg.engine as 'synapse' | 'databricks'; engineObject = reg.engineObject; engineStatus = 'active'; }
        } catch (e: any) {
          engineStatus = 'error';
          engineDetail = sanitize(e);
        }
      }
    }

    const now = new Date().toISOString();
    const item: WorkspaceItem = {
      id, workspaceId, itemType: 'lakehouse-shortcut',
      displayName, description: body?.description,
      state: {
        sourceType,
        kind, format: kind === 'tables' ? format : undefined,
        engine, engineObject, engineStatus, engineDetail,
        container: cfg.container, path: cfg.path, account: cfg.account,
        bucket: cfg.bucket, region: cfg.region, endpointHost: cfg.endpointHost,
        environmentUrl: cfg.environmentUrl, exportAbfssUri: cfg.exportAbfssUri,
        secretRef,
        targetUri: r.targetUri, abfss: r.abfss,
        entryCount: r.entryCount, lastVerifiedAt: now,
      },
      createdBy: s.claims.upn || s.claims.email || s.claims.oid,
      createdAt: now, updatedAt: now,
    };
    const items = await itemsContainer();
    const { resource } = await items.items.create(item);
    const view = resource ? shortcutView(resource as WorkspaceItem) : null;
    // Tables shortcut whose engine object could not be created → honest 503 with
    // the exact remediation, but the pointer row exists (visible + retryable).
    if (tablesGate) {
      return NextResponse.json(
        { ok: false, code: tablesGate.code, error: tablesGate.hint, hint: tablesGate.hint, shortcut: view, resolution: r },
        { status: 503 },
      );
    }
    if (engineStatus === 'error') {
      return NextResponse.json(
        { ok: false, code: 'engine_error', error: engineDetail, shortcut: view, resolution: r },
        { status: 502 },
      );
    }
    return NextResponse.json({ ok: true, shortcut: view, resolution: r, engineObject });
  } catch (e: any) { return err(sanitize(e), 500); }
}

export async function DELETE(req: NextRequest) {
  const s = getSession();
  if (!s) return err('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  const id = req.nextUrl.searchParams.get('id');
  if (!workspaceId || !id) return err('workspaceId and id required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: id, itemType: 'lakehouse-shortcut',
      notFound: 'workspace not found',
    });
    if (denied) return denied;
  }
  try {
    const items = await itemsContainer();
    // #3611 — read the row FIRST and confirm it really IS a lakehouse-shortcut,
    // using the same pattern the `action=query` path above already used.
    //
    // `authorizeItemWorkspace` does NOT establish the type: when `workspaceId`
    // is supplied it authorizes the WORKSPACE, and its `itemType` argument is
    // not consulted. So this point read returned whatever item carried that id
    // in a workspace the caller may write — including an item type whose CREATE
    // path passes `state` through wholesale (`createOwnedItem` does not filter
    // it). Its `state.secretRef` / `state.engineObject` then reached the
    // vault-delete and DROP sinks below. The query path has always had this
    // check; DELETE did not, and that asymmetry was the reachable half.
    let row: WorkspaceItem | undefined;
    try {
      const { resource } = await items.item(id, workspaceId).read<WorkspaceItem>();
      row = resource || undefined;
    } catch (e: any) { if (e?.code !== 404) throw e; }
    // Already gone — delete stays idempotent (this is what the unconditional
    // delete + 404-swallow below used to produce for a missing row).
    if (!row) return NextResponse.json({ ok: true });
    if (row.itemType !== 'lakehouse-shortcut') return err('shortcut not found', 404);

    // Side effects: drop the engine object + delete its KV secret. The engine
    // object (Synapse view / UC table) is dropped — NEVER the underlying source
    // bytes (matches UC/Fabric semantics). A failure here must not strand the
    // user's own pointer, so the pointer delete still happens; but per
    // deploy-integrity R7 the RESPONSE must not report a side effect that did
    // not occur. `engineObjectDropped` carries what actually happened.
    let engineObjectDropped: boolean | undefined;
    let engineObjectNote: string | undefined;
    try {
      const st = (row.state as any) || {};
      // #3611 — `engineObject` is interpolated into DROP and, on the Synapse
      // arm, selects the target DATABASE (`parts[0]`). Refusing a value outside
      // the minted name-space is a TRADE: a name the engine really holds but
      // that fails this check is orphaned in the engine rather than dropped.
      // That trade is deliberate — an orphaned view costs catalog metadata,
      // whereas dropping an object this surface never registered destroys
      // someone else's data.
      //
      // The allow-set is `SYNAPSE_MINTED_SCHEMAS` + the UC catalog, NOT "every
      // object Loom could have made": it is an enumeration, and an unlisted mint
      // is refused. That is why a refusal is REPORTED below rather than passed
      // over in silence — a wrong entry in that list shows up here as a visible
      // orphan instead of a silent one. (`lakehouse.<leaf>`, minted by the
      // install provisioner, was exactly that miss.)
      if (st.engine && st.engine !== 'none' && st.engineObject) {
        if (isSafeEngineObject(st.engineObject, st.engine, id)) {
          try {
            await dropShortcutObject({ session: s, engine: st.engine, engineObject: st.engineObject, scope: { itemId: id } });
            engineObjectDropped = true;
          } catch (e) {
            // The caller may use no SQL warehouse: the pointer stays, so the table is not left without one.
            if (e instanceof NoUsableWarehouseError) return shortcutKept(e);
            // Already-dropped/missing/transient must not block the pointer
            // delete — but it is not a success either, so say so.
            engineObjectDropped = false;
            engineObjectNote =
              'The pointer was deleted. Dropping the engine object did not complete, so it may still ' +
              'exist in the query engine; re-running the delete is safe and will retry it.';
          }
          if ((st.sourceType === 's3' || st.sourceType === 'gcs') && st.engine === 'databricks') {
            await dropExternalBinding(`sc_${id.slice(0, 8)}`, `${id.slice(0, 8)}_${row.displayName || ''}`).catch(() => { /* best-effort */ });
          }
        } else {
          // R7 — state only what was established: the stored name is outside the
          // enumerated name-space. That does NOT establish who wrote it.
          engineObjectDropped = false;
          engineObjectNote =
            "The pointer was deleted. Its stored engine object is outside the name-space Loom registers " +
            'shortcut engine objects into, so it was NOT dropped and is left in place in the query engine.';
        }
      }
      // #3611 — only ever delete a secret inside the shortcut name-space. A
      // `secretRef` outside it was not minted by this surface, so deleting it
      // would be destroying someone else's (or the platform's) credential.
      if (mayDeleteShortcutSecret(st.secretRef)) await deleteShortcutSecret(st.secretRef);
    } catch { /* proceed to delete the pointer regardless */ }
    await items.item(id, workspaceId).delete();
    return NextResponse.json(
      engineObjectDropped === false
        ? { ok: true, engineObjectDropped: false, engineObjectNote }
        : { ok: true },
    );
  } catch (e: any) {
    if (e?.code === 404) return NextResponse.json({ ok: true });
    return err(sanitize(e), 500);
  }
}
