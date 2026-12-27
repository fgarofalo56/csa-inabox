/**
 * Which stored files a caller may have Loom read by path.
 *
 * Report file sources, the eventhouse Get Data preview and its ingest step take
 * a storage path from the request and read it with an identity the caller does
 * not hold. `admitStorageRead` checks the path before any token is requested:
 *
 *   1. The host is a blob or dfs host of this cloud, and the account belongs to
 *      the deployment or was attached by an administrator (`admitStorageAccount`).
 *   2. The path is inside the storage root of a lakehouse the caller can open,
 *      or is a file uploaded to a report, semantic model or paginated report
 *      they can open. A tenant admin may read any path on such an account.
 *
 * The URLs returned are rebuilt from the checked parts, so the reader never sees
 * the caller's own string. If a lookup fails, the read is refused with 503.
 *
 * A SAS URL carries its own grant and Loom adds no token to it, so only its host
 * is checked.
 */
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import type { SessionPayload } from '@/lib/auth/session';
import { getAccountName } from '@/lib/azure/adls-client';
import { lakehouseRootLocation } from '@/lib/azure/backing-name';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import {
  admitStorageAccount, endpointHost, EndpointRefusedError, requestSession, storageAccountOf,
} from '@/lib/azure/endpoint-host-policy';
import { buildLakehouseAbfssUri, listLakehouseRootFacts, resolveLakehouseStorage } from '@/lib/azure/lakehouse-abfss';
import { boundAccountOf, invalidPathMessage, pathSegments, scopePathToRoot, segmentsWithin } from './item-scope';
import { REPORT_UPLOAD_CONTAINER, REPORT_UPLOAD_ITEM_TYPES, REPORT_UPLOAD_PREFIX } from './report-upload';

export interface AdmittedStorageRead {
  account: string;
  container: string;
  /** Path inside the container, not percent-encoded. */
  path: string;
  /** `https://<host>/<container>/<path>`, percent-encoded for an HTTP request. */
  url: string;
  /** The same address with the path as stored, for `OPENROWSET(BULK ...)`. */
  bulkUrl: string;
  abfss: string;
}

interface ParsedPath { host: string; container: string; segments: string[] }

function invalid(message: string): EndpointRefusedError {
  return new EndpointRefusedError(message, 400);
}

function isContainerName(name: string): boolean {
  if (name.length < 3 || name.length > 63) return false;
  for (const c of name) if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-')) return false;
  return true;
}

/** Split `abfss://`, `https://` or `container/path` into its host, container and path. */
function parseStoragePath(raw: string): ParsedPath {
  const text = raw.trim();
  const scheme = text.slice(0, Math.max(0, text.indexOf('://'))).toLowerCase();
  let host: string;
  let container: string;
  let path: string;
  if (scheme === 'abfss') {
    const rest = text.slice('abfss://'.length);
    const slash = rest.indexOf('/');
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const at = authority.indexOf('@');
    host = at > 0 ? endpointHost(authority.slice(at + 1)) : '';
    container = authority.slice(0, Math.max(0, at));
    path = slash < 0 ? '' : rest.slice(slash + 1);
  } else if (scheme === 'https') {
    host = endpointHost(text);
    if (!host) throw invalid('The storage address is not a valid https URL.');
    const u = new URL(text);
    if (u.search || u.hash) throw invalid('A storage URL without a SAS signature cannot carry a query or a fragment.');
    let parts: string[];
    try {
      parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      throw invalid('The storage URL has a path that is not valid percent-encoding.');
    }
    container = parts[0] ?? '';
    path = parts.slice(1).join('/');
  } else if (!scheme) {
    const rel = pathSegments(text.startsWith('/') ? text.slice(1) : text);
    if (!rel) throw invalid(invalidPathMessage(text));
    host = `${getAccountName().toLowerCase()}.${dfsSuffix()}`;
    container = rel[0];
    path = rel.slice(1).join('/');
  } else {
    throw invalid('A storage path starts with abfss:// or https://.');
  }
  if (!isContainerName(container)) throw invalid('The storage path does not name a valid container.');
  const segments = pathSegments(path);
  if (!segments) throw invalid(invalidPathMessage(path));
  // Left out because a reader could decode them into another path.
  if (segments.some((s) => s.includes('%') || s.includes('?') || s.includes('#'))) {
    throw invalid('Loom does not read a storage path that contains %, ? or #. Rename the file or folder and retry.');
  }
  return { host, container, segments };
}

async function callerCanRead(
  session: SessionPayload, account: string, container: string, segments: string[], write: boolean,
): Promise<boolean> {
  if (isTenantAdmin(session)) return true;
  if (
    !write && container === REPORT_UPLOAD_CONTAINER && segments.length === 3 && segments[0] === REPORT_UPLOAD_PREFIX
    && account === getAccountName().toLowerCase()
  ) {
    for (const type of REPORT_UPLOAD_ITEM_TYPES) {
      if (await resolveItemAccessByOid(session, segments[1], type)) return true;
    }
    return false;
  }
  const candidates = (await listLakehouseRootFacts())
    .map(lakehouseRootLocation)
    .filter((l) => l && (l.container === null || l.container === container) && segmentsWithin(segments, l.segments, false));
  for (const c of candidates) {
    const access = await resolveItemAccessByOid(session, c!.id, 'lakehouse');
    if (!access || (write && !access.canWrite)) continue;
    const storage = await resolveLakehouseStorage(c!.id, access.item.workspaceId);
    if (
      storage.ok && boundAccountOf(storage.bound.abfss) === account
      && scopePathToRoot(storage.bound, container, segments.join('/'), false).ok
    ) return true;
  }
  return false;
}

/**
 * The folders directly under `prefix` that are, or lead to, the storage root of
 * a lakehouse `session` can open: what a file picker shows above such a root.
 */
export async function lakehouseFoldersUnder(session: SessionPayload, container: string, prefix: string): Promise<string[]> {
  // An empty prefix is the container itself: every root is below it.
  const at = prefix ? pathSegments(prefix) : [];
  if (!at) return [];
  const under = (path: string[]) => !at.length || segmentsWithin(path, at, false);
  const primary = getAccountName().toLowerCase();
  const below = (await listLakehouseRootFacts())
    .map(lakehouseRootLocation)
    .filter((l) => l && (l.container === null || l.container === container) && under(l.segments));
  const folders = new Set<string>();
  for (let i = 0; i < below.length; i += 10) {
    await Promise.all(below.slice(i, i + 10).map(async (l) => {
      const access = await resolveItemAccessByOid(session, l!.id, 'lakehouse');
      if (!access) return;
      const storage = await resolveLakehouseStorage(l!.id, access.item.workspaceId);
      if (!storage.ok || storage.bound.container !== container || boundAccountOf(storage.bound.abfss) !== primary) return;
      const root = pathSegments(storage.bound.root) ?? [];
      if (root.length > at.length && under(root)) folders.add(root.slice(0, at.length + 1).join('/'));
    }));
  }
  return [...folders].sort();
}

const ALLOWED_TTL_MS = 60_000;
const allowed = new Map<string, number>();

/** Test hook: forget which reads were allowed. */
export function resetStorageReadCache(): void {
  allowed.clear();
}

/**
 * Check a caller-supplied storage path, or throw {@link EndpointRefusedError}
 * (400 / 403 / 503). `session` defaults to the signed-in user of the request.
 * `write` is for a path Loom writes to: the caller must be able to edit the
 * lakehouse that holds it.
 */
export async function admitStorageRead(
  raw: string,
  session: SessionPayload | null = requestSession(),
  { write = false }: { write?: boolean } = {},
): Promise<AdmittedStorageRead> {
  const { host, container, segments } = parseStoragePath(raw);
  const named = storageAccountOf(host);
  if (!named) {
    throw new EndpointRefusedError(
      `'${host}' is not an Azure Storage host in this cloud (<account>.${dfsSuffix()} or its blob host), so Loom does not read from it.`,
    );
  }
  if (!session) throw new EndpointRefusedError('Using a storage path needs a signed-in user.', 401);
  const account = await admitStorageAccount(named);
  const path = segments.join('/');
  const key = JSON.stringify([session.claims.oid, account, container, path, write]);
  if ((allowed.get(key) || 0) <= Date.now()) {
    let ok: boolean;
    try {
      ok = await callerCanRead(session, account, container, segments, write);
    } catch (e) {
      throw new EndpointRefusedError(
        `Loom could not check your access to ${container}/${path} (${e instanceof Error ? e.message : String(e)}), so it was not used.`,
        503,
      );
    }
    if (!ok) {
      throw new EndpointRefusedError(
        write
          ? `${container}/${path} is not in the storage of a lakehouse you can edit. Choose a folder in one you can edit, or ask a tenant admin.`
          : `${container}/${path} is not in the storage of a lakehouse you can open, and is not a file uploaded to a report or semantic model you can open. `
            + 'Ask for access to the lakehouse that holds it.',
      );
    }
    allowed.set(key, Date.now() + ALLOWED_TTL_MS);
  }
  return {
    account,
    container,
    path,
    url: `https://${host}/${container}/${segments.map(encodeURIComponent).join('/')}`,
    bulkUrl: `https://${host}/${container}/${path}`,
    abfss: buildLakehouseAbfssUri(container, account, path),
  };
}

/** The tables of a scan that are in the storage of a lakehouse the caller can open. */
export async function readableTables<T extends { adlsPath: string }>(tables: T[], session: SessionPayload | null = requestSession()): Promise<T[]> {
  const ok = await Promise.all(tables.map((t) => admitStorageRead(t.adlsPath, session).then(() => true, (e) => {
    if (e instanceof EndpointRefusedError) return false;
    throw e;
  })));
  return tables.filter((_, i) => ok[i]);
}

/** The href of a storage URL that carries a SAS signature, or null when it carries none. */
export function admitSasUrl(raw: string): string | null {
  const host = endpointHost(raw);
  if (!host || !raw.includes('://')) return null;
  const u = new URL(raw.trim());
  if (!u.searchParams.get('sig')) return null;
  if (!storageAccountOf(host)) {
    throw new EndpointRefusedError(`'${host}' is not an Azure Storage host in this cloud, so Loom does not read from it.`);
  }
  return u.href;
}

/** Options Kusto accepts after a storage path; anything else after `;` is refused. */
const KUSTO_AUTH_OPTIONS = new Set(['managed_identity=system', 'impersonate']);

/**
 * The checked form of a storage address in a Kusto command or `externaldata`:
 * a path the caller may read, or a SAS address on a storage host.
 */
export async function admitKustoAddress(raw: string, session: SessionPayload | null = requestSession()): Promise<string> {
  const semi = raw.indexOf(';');
  const option = semi < 0 ? '' : raw.slice(semi + 1);
  if (semi >= 0 && !KUSTO_AUTH_OPTIONS.has(option)) {
    throw invalid('After the storage path, only ;managed_identity=system or ;impersonate is accepted.');
  }
  const address = (semi < 0 ? raw : raw.slice(0, semi)).trim();
  const sas = admitSasUrl(address);
  if (sas && option) throw invalid('A SAS address carries its own sign-in, so it takes no option after it.');
  if (sas) return sas;
  if (!address.includes('://')) throw invalid('A storage address starts with abfss:// or https://.');
  const read = await admitStorageRead(address, session);
  return `${address.toLowerCase().startsWith('abfss:') ? read.abfss : read.url}${option ? `;${option}` : ''}`;
}
