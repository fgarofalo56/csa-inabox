/**
 * #5614 item 6 - the shared-workspace-database half of the KQL provisioners:
 * the idempotent get-or-create of `loomws_<ws>`, and the seed of one item's
 * bundle into it under the item's table prefix + folder.
 *
 * Used by the open-time auto-bind provider (`adxDatabaseAutoBind`) and by the
 * installer (`kql-db.ts`) so the two cannot diverge.
 *
 * Server-only.
 */
import { createDatabase, listDatabases } from '@/lib/azure/kusto-client';
import type { AutoBindSeedResult } from '@/lib/azure/auto-bind';
import type { KqlPlacement } from '@/lib/azure/kql-workspace-db';
import { applyKqlBundle, type KqlBundleScope } from './_seed-kql-bundle';

/** The creation defaults of the shared database (items tune retention/caching per TABLE). */
export const SHARED_KQL_DB_DEFAULTS = { hotCacheDays: 7, softDeleteDays: 30 } as const;

/**
 * Get-or-create the workspace database. The FIRST item in a workspace creates it;
 * every later item finds it and issues NO `createDatabase` (ARM PUT is
 * create-or-UPDATE, so re-PUTting a shared database would rewrite its policies).
 */
export async function ensureWorkspaceDatabase(
  name: string,
): Promise<{ created: boolean; provisioningState: string }> {
  const dbs = await listDatabases();
  if (dbs.some((d) => d.name === name)) return { created: false, provisioningState: 'Succeeded' };
  const r = await createDatabase(name, { ...SHARED_KQL_DB_DEFAULTS });
  return { created: true, provisioningState: String(r.provisioningState || '') };
}

/** The bundle scope for a shared placement. */
export function bundleScopeOf(p: Pick<KqlPlacement, 'tablePrefix' | 'folder'>): KqlBundleScope {
  return { tablePrefix: p.tablePrefix, folder: p.folder, ...SHARED_KQL_DB_DEFAULTS };
}

interface BundleContent {
  tables?: Array<{ name?: unknown }>;
  functions?: unknown[];
  ingestionPolicies?: unknown[];
}

function authored(ctx: { state: Record<string, unknown> }): BundleContent | null {
  const raw = ctx.state?.content as { kind?: unknown } | undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw.kind === 'kql-database' || raw.kind === 'eventhouse' ? (raw as BundleContent) : null;
}

/**
 * Does THIS item's slice of the shared database exist? An item with no authored
 * tables has nothing to check (true). Otherwise every declared table must exist
 * under the item's prefix - so the 2nd item onto an existing database still
 * reaches `create` + seed instead of being "attached" to nothing.
 */
export async function sharedSlicePresent(
  database: string,
  tablePrefix: string,
  ctx: { state: Record<string, unknown> },
): Promise<boolean> {
  const content = authored(ctx);
  const declared = (content?.tables || [])
    .map((t) => (typeof t?.name === 'string' ? t.name : ''))
    .filter(Boolean);
  if (declared.length === 0) return true;
  const { listTables } = await import('@/lib/azure/kusto-client');
  const have = new Set((await listTables(database)).map((t) => t.name));
  return declared.every((n) => have.has(`${tablePrefix}${n}`));
}

/** Seed one item's authored bundle into the shared database (prefixed, foldered). Mirrors `seedKqlDatabaseFromContent`'s honesty bar. */
export async function seedKqlSharedFromContent(
  database: string,
  placement: Pick<KqlPlacement, 'tablePrefix' | 'folder'>,
  ctx: { state: Record<string, unknown> },
): Promise<AutoBindSeedResult> {
  const content = authored(ctx);
  if (!content) return { seeded: false };
  const declared =
    (Array.isArray(content.tables) ? content.tables.length : 0)
    + (Array.isArray(content.functions) ? content.functions.length : 0)
    + (Array.isArray(content.ingestionPolicies) ? content.ingestionPolicies.length : 0);
  if (declared === 0) return { seeded: false };
  try {
    const steps: string[] = [];
    const r = await applyKqlBundle(database, content, steps, bundleScopeOf(placement));
    if (r.authGate) {
      return {
        seeded: false,
        error:
          `ADX ${r.authGate.status} during ${r.authGate.phase}: the Console UAMI needs AllDatabasesAdmin on the cluster. `
          + r.authGate.message,
      };
    }
    if (r.declaredTables > 0 && r.tableCreateFailures >= r.declaredTables) {
      return { seeded: false, error: `All ${r.declaredTables} table-create command(s) failed; the item has no tables in '${database}'.` };
    }
    if (r.expectedSeedTables > 0 && r.ingestFailures >= r.expectedSeedTables) {
      return { seeded: false, error: `Schema created but all ${r.expectedSeedTables} sample-row ingest(s) failed; no rows landed.` };
    }
    if (r.criticalPolicyFailures > 0) {
      return { seeded: false, error: `${r.criticalPolicyFailures} update-policy command(s) failed; the curated-table feed is not wired.` };
    }
    return { seeded: true, detail: `${r.declaredTables} table(s), ${r.expectedSeedTables} seeded, in folder '${placement.folder}'` };
  } catch (e) {
    return { seeded: false, error: e instanceof Error ? e.message : String(e) };
  }
}
