/**
 * GET  /api/items/warehouse/[id]/copy-into?container=&prefix=
 *   Source picker: lists ADLS containers (KNOWN_CONTAINERS) and, for a chosen
 *   container, its folders/files under `prefix` — so the wizard builds the
 *   source path from real storage, not a free-text URL.
 *
 * POST /api/items/warehouse/[id]/copy-into
 *   Builds + runs a REAL `COPY INTO [schema].[table] FROM '<https storage url>'
 *   WITH ( FILE_TYPE=…, … CREDENTIAL=(IDENTITY='Managed Identity') )` on the
 *   backing Synapse Dedicated SQL pool. Every option is a validated dropdown /
 *   whitelist value — no free-text SQL. The pool's workspace MI reads storage.
 *
 * Fabric parity: the Azure-native equivalent of the Fabric Warehouse
 * `COPY INTO` data-ingestion statement.
 *   https://learn.microsoft.com/sql/t-sql/statements/copy-into-transact-sql?view=azure-sqldw-latest
 *
 * Access: the picker needs read access to the warehouse item. The load needs write
 * access and the Scale role, because it loads into the pool that every warehouse
 * item shares (`denyPoolSql`). The source is a folder or file in the storage of a
 * lakehouse the caller can open; a tenant admin may name any path in a known
 * container. Above such a folder the picker lists only what leads to one.
 */

import { trimSlashes } from '@/lib/util/trim';
import { NextRequest, type NextResponse } from 'next/server';
import { admitLakePath } from '@/lib/api/dq-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { lakehouseFoldersUnder } from '@/app/api/lakehouse/_lib/storage-read';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import { dedicatedTarget, executeQuery } from '@/lib/azure/synapse-sql-client';
import { getPoolState } from '@/lib/azure/synapse-pool-arm';
import { KNOWN_CONTAINERS, listPaths, getAccountName } from '@/lib/azure/adls-client';
import { toHttps } from '@/lib/azure/delta-source-uri';
import { cleanTablePath, isKnownContainer } from '@/lib/azure/delta-history';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';
import { denyPoolSql } from '@/lib/api/shared-pool-access';
import { guardSynapseItemRequest } from '../../../_lib/synapse-item-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WAREHOUSE_NOT_FOUND = 'warehouse not found';

const FILE_TYPES = new Set(['CSV', 'PARQUET', 'ORC']);
const ENCODINGS = new Set(['UTF8', 'UTF16']);

function safeIdent(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s || s.length > 128 || !/^[A-Za-z0-9_ .$#@-]+$/.test(s)) return null;
  return s;
}

// A single-quoted terminator literal (e.g. ',' or '0x0A'); keep it short and
// escape any embedded quote so it can never break out of the WITH clause.
function terminator(v: unknown, fallback: string): string {
  const s = String(v ?? '').trim();
  if (!s || s.length > 8) return fallback;
  return escapeSqlLiteral(s);
}

/** The checked path in the container, or the refusal. An empty path is the whole container. */
async function admitSource(
  session: SessionPayload, container: string, path: string,
): Promise<{ path: string; denied?: undefined } | { denied: NextResponse }> {
  if (path) {
    const source = await admitLakePath(session, container, path);
    return source.denied ? { denied: source.denied } : { path: source.at.path };
  }
  const denied = requireTenantAdmin(session, {
    reason: 'Only a tenant admin can load from a whole container.',
    remediation: 'Choose a folder or file of a lakehouse you can open.',
  });
  return denied ? { denied } : { path };
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'warehouse',
    notFound: WAREHOUSE_NOT_FOUND,
    allowReadRoles: true,
  });
  if (guard.res) return guard.res;
  const { session } = guard.ctx;

  const container = req.nextUrl.searchParams.get('container') || '';
  if (!container) {
    return apiOk({ containers: [...KNOWN_CONTAINERS] });
  }
  if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);
  const prefix = trimSlashes(req.nextUrl.searchParams.get('prefix') || '');
  if (prefix.includes('..')) return apiError('invalid prefix', 400);
  const source = await admitSource(session, container, prefix);
  try {
    if (source.denied) {
      const folders = source.denied.status === 403 ? await lakehouseFoldersUnder(session, container, prefix) : [];
      if (!folders.length && (prefix || source.denied.status !== 403)) return source.denied;
      return apiOk({ container, prefix, entries: folders.map((name) => ({ name, isDirectory: true, size: 0 })) });
    }
    const entries = await listPaths(container, source.path, 200);
    return apiOk({
      container,
      prefix,
      entries: entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory, size: e.size })),
    });
  } catch (e) {
    return apiServerError(e, 'Failed to list storage paths', 'list_failed');
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // COPY INTO LOADS DATA — a write. No `allowReadRoles`.
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'warehouse',
    notFound: WAREHOUSE_NOT_FOUND,
  });
  if (guard.res) return guard.res;
  const { session } = guard.ctx;
  const denied = await denyPoolSql(session);
  if (denied) return denied;

  const body = await req.json().catch(() => ({}));
  const tgtSchema = safeIdent(body?.targetSchema ?? 'dbo');
  const tgtTable = safeIdent(body?.targetTable);
  const container = String(body?.container || '');
  const wantedPath = trimSlashes(String(body?.sourcePath || '').trim());
  const sourcePath = cleanTablePath(wantedPath) ?? '';
  const fileType = String(body?.fileType || 'CSV').toUpperCase();
  const encoding = String(body?.encoding || 'UTF8').toUpperCase();
  const firstRow = Number.isInteger(Number(body?.firstRow)) ? Math.max(1, Number(body.firstRow)) : 1;
  const fieldTerm = terminator(body?.fieldTerminator, ',');
  const rowTerm = terminator(body?.rowTerminator, '0x0A');

  if (!tgtSchema || !tgtTable) return apiError('targetSchema and targetTable are required', 400);
  if (!isKnownContainer(container)) return apiError(`unknown container: ${container}`, 404);
  // Only an empty path means the whole container.
  if (wantedPath && !sourcePath) return apiError('sourcePath cannot contain "..", a backtick or a control character', 400);
  if (!FILE_TYPES.has(fileType)) return apiError(`fileType must be one of ${[...FILE_TYPES].join(', ')}`, 400);
  if (!ENCODINGS.has(encoding)) return apiError('encoding must be UTF8 or UTF16', 400);

  const source = await admitSource(session, container, sourcePath);
  if (source.denied) return source.denied;

  const state = await getPoolState().catch(() => null);
  if (state && state.state !== 'Online') {
    return apiError(`Warehouse compute is ${state.state}. Resume the Synapse Dedicated SQL pool, then run COPY INTO.`, 409, { code: 'pool_offline', state: state.state });
  }

  let account: string;
  try { account = getAccountName(); }
  catch (e) { return apiServerError(e, 'Could not resolve storage account', 'setup_failed'); }

  // https storage URL from validated parts; single-quoted literal (quote-doubled).
  const url = toHttps({ account, container, path: source.path });
  const target = `${bracket(tgtSchema)}.${bracket(tgtTable)}`;

  // CSV-only options (FIELDTERMINATOR/ROWTERMINATOR/FIRSTROW/ENCODING) — Parquet
  // and ORC are self-describing. All values are whitelisted / integer / escaped.
  const opts: string[] = [`FILE_TYPE = '${fileType}'`, "CREDENTIAL = ( IDENTITY = 'Managed Identity' )"];
  if (fileType === 'CSV') {
    opts.push(
      `FIELDTERMINATOR = '${fieldTerm}'`,
      `ROWTERMINATOR = '${rowTerm}'`,
      `FIRSTROW = ${firstRow}`,
      `ENCODING = '${encoding}'`,
    );
  }
  const sql = `COPY INTO ${target}\nFROM '${escapeSqlLiteral(url)}'\nWITH (\n  ${opts.join(',\n  ')}\n);`;

  try {
    const result = await executeQuery(dedicatedTarget(), sql, 300_000);
    return apiOk({
      target: `${tgtSchema}.${tgtTable}`, source: url, fileType, sql,
      rowsLoaded: result.recordsAffected, executionMs: result.executionMs,
      executedBy: session.claims.upn,
    });
  } catch (e) {
    return apiServerError(e, 'COPY INTO failed', 'copy_failed');
  }
}
