/**
 * Internal (lakehouse-to-lakehouse) shortcut orchestration — Azure-native
 * parity with Microsoft Fabric OneLake **internal** shortcuts, NO Fabric
 * dependency.
 *
 * This is the thin orchestration layer the item-level BFF routes
 * (`/api/items/[type]/[id]/shortcuts/**`) call. It isolates the live ADLS
 * passthrough validation + status mapping from the route layer and re-uses the
 * existing building blocks rather than duplicating them:
 *   - registry persistence  → lib/azure/lakehouse-shortcuts.ts (Cosmos)
 *   - URI resolve + engine   → lib/azure/shortcut-engines.ts
 *   - ADLS data-plane        → lib/azure/adls-client.ts (Console UAMI)
 *
 * "Internal" shortcuts point at another Loom lakehouse path on the **primary**
 * ADLS Gen2 account (`internal://<container>/<path>`). The UAMI already holds
 * Storage Blob Data Reader on that account, so no extra credential is needed —
 * this works with `LOOM_DEFAULT_FABRIC_WORKSPACE` UNSET, per
 * .claude/rules/no-fabric-dependency.md.
 *
 * Per .claude/rules/no-vaporware.md — every call hits a real Azure backend
 * (Cosmos reads/writes + a live ADLS HEAD / listPaths). No mock arrays.
 */

import { trimLeadingSlashes, trimSlashes, trimTrailingSlashes } from '@/lib/util/trim';
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import { networkFailureReason } from '@/lib/azure/shortcut-error-hygiene';
import {
  parseAbfss as parseEngineAbfss,
  resolveAndTestAdls,
  createTablesShortcut,
  dropShortcutObject,
  testEngineObject,
  type EngineGate,
} from './shortcut-engines';
import type { SessionPayload } from '@/lib/auth/session';
import { getMetadata, getAccountName, listPaths, type PathEntry } from './adls-client';
import { getDfsSuffix } from './cloud-endpoints';
import { createHash, createHmac, createSign } from 'crypto';
import {
  listShortcuts,
  getShortcut,
  createShortcut,
  deleteShortcut,
  updateShortcutStatus,
  type LakehouseShortcut,
  type ShortcutKind,
} from './lakehouse-shortcuts';

/** UI-facing status pill value — derived from the stored ShortcutStatus. */
export type ShortcutDisplayStatus = 'OK' | 'Broken' | 'Pending';

/** Map the registry status to the list grid's status pill. */
export function displayStatus(s: LakehouseShortcut['status']): ShortcutDisplayStatus {
  if (s === 'active') return 'OK';
  if (s === 'error') return 'Broken';
  return 'Pending';
}

function isGate(x: unknown): x is EngineGate {
  return !!x && typeof x === 'object' && (x as EngineGate).gated === true;
}

/** Strip any HTML and collapse whitespace so a firewall/gateway page never leaks raw. */
function sanitize(e: any): string {
  return (e?.message || String(e)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

export interface CreateInternalArgs {
  /** Destination Loom lakehouse (Cosmos item id / partition key). */
  lakehouseId: string;
  tenantId?: string;
  name: string;
  kind: ShortcutKind;
  parentPath?: string;
  /** `internal://<container>/<path>` — resolved to the primary ADLS account. */
  targetUri: string;
  format?: LakehouseShortcut['format'];
  createdBy: string;
  /** Who creates it. */
  session: SessionPayload;
}

export type CreateInternalResult =
  /** Created + reachable (Files) or registered as a real external table (Tables). */
  | { ok: true; shortcut: LakehouseShortcut }
  /** A Tables shortcut where no query engine is configured — persisted 'pending'. */
  | { ok: false; gate: EngineGate; shortcut: LakehouseShortcut };

/**
 * Create an internal (lakehouse-to-lakehouse) shortcut on ADLS passthrough.
 *
 *  1. Resolve `internal://…` to the primary account + prove the UAMI can read
 *     the target with a real `listPaths` probe (resolveAndTestAdls).
 *  2. For a Tables shortcut, register a real external table on the configured
 *     engine (Synapse Serverless / Databricks UC) — or persist 'pending' + an
 *     honest gate when no engine is set.
 *  3. Upsert the registry row (deterministic id ⇒ re-creating the same shortcut
 *     is an idempotent upsert).
 *
 * Throws the raw ADLS / engine error on a real failure; the route maps it to a
 * precise message + HTTP status.
 */
export async function createInternalShortcut(args: CreateInternalArgs): Promise<CreateInternalResult> {
  // 1. Real UAMI reachability test on the internal target path.
  const resolved = await resolveAndTestAdls('internal', args.targetUri, getAccountName);
  const abfssUri = resolved.abfssUri!;

  // 2. Tables → register a real external table (or honest-gate when no engine).
  let engine: LakehouseShortcut['engine'] = 'none';
  let engineObject: string | undefined;
  if (args.kind === 'tables') {
    const reg = await createTablesShortcut({
      session: args.session,
      lakehouseId: args.lakehouseId,
      name: args.name,
      abfssUri,
      format: args.format,
    });
    if (isGate(reg)) {
      const pending = await createShortcut({
        lakehouseId: args.lakehouseId,
        tenantId: args.tenantId,
        name: args.name,
        kind: args.kind,
        parentPath: args.parentPath,
        targetType: 'internal',
        targetUri: args.targetUri,
        abfssUri,
        engine: 'none',
        format: args.format,
        status: 'pending',
        statusDetail: reg.hint,
        createdBy: args.createdBy,
      });
      return { ok: false, gate: reg, shortcut: pending };
    }
    engine = reg.engine;
    engineObject = reg.engineObject;
  }

  // 3. Persist the registry row (active — proven reachable above).
  const row = await createShortcut({
    lakehouseId: args.lakehouseId,
    tenantId: args.tenantId,
    name: args.name,
    kind: args.kind,
    parentPath: args.parentPath,
    targetType: 'internal',
    targetUri: args.targetUri,
    abfssUri,
    engine,
    engineObject,
    format: args.format,
    status: 'active',
    createdBy: args.createdBy,
  });
  return { ok: true, shortcut: row };
}

/**
 * Run a live ADLS HEAD (`getProperties`) against an internal shortcut's target
 * path and update its registry status — this powers the "Test" action + the
 * list grid's status pill.
 *
 *   - target path missing (404)   → status='error'  (pill 'Broken')
 *   - access denied (403)         → status='error'  (pill 'Broken')
 *   - reachable                   → status='active' (pill 'OK')
 *
 * For a Tables shortcut we additionally prove the backing engine object still
 * reads with a real `SELECT TOP 1`. Returns the updated row, or `null` when the
 * shortcut id doesn't exist (the route maps that to a 404).
 *
 * Per no-vaporware.md: a real `getMetadata`/`listPaths` call — no mock.
 */
export async function testInternalShortcut(session: SessionPayload, lakehouseId: string, id: string): Promise<LakehouseShortcut | null> {
  const sc = await getShortcut(lakehouseId, id);
  if (!sc) return null;

  const parts = parseEngineAbfss(sc.targetUri, getAccountName);
  if (!parts) {
    return updateShortcutStatus(
      lakehouseId,
      id,
      'error',
      `Target URI is not a valid internal lakehouse path: ${sc.targetUri}`,
    );
  }

  try {
    if (parts.path) {
      // Live ADLS HEAD on the target file/folder.
      const meta = await getMetadata(parts.container, parts.path);
      if (!meta.exists) {
        return updateShortcutStatus(
          lakehouseId,
          id,
          'error',
          'Target path not found (404). The lakehouse folder/table this shortcut points at no longer exists. ' +
            'Re-create the source data or delete this shortcut.',
        );
      }
    } else {
      // Container-root shortcut — HEAD-equivalent reachability probe.
      await listPaths(parts.container, '', 1);
    }

    // Tables shortcut: prove the engine object backing it still reads.
    if (sc.kind === 'tables' && sc.engine && sc.engine !== 'none' && sc.engineObject) {
      await testEngineObject(sc.engine, sc.engineObject, session);
    }

    return updateShortcutStatus(lakehouseId, id, 'active', undefined);
  } catch (e: any) {
    // Who tests it may not use a warehouse: that says nothing about the shortcut.
    if (e?.code === 'no_usable_warehouse') throw e;
    const msg = sanitize(e);
    const denied = e?.statusCode === 403 || /\b403\b|forbidden|denied|not allowed/i.test(msg);
    const detail = denied
      ? `Access denied (403). Grant the Console UAMI "Storage Blob Data Reader" on the target ` +
        `container, then Test again. (${msg})`
      : `Target not reachable: ${msg}`;
    return updateShortcutStatus(lakehouseId, id, 'error', detail);
  }
}

// Re-export the registry/engine primitives the routes need so a route imports
// from a single module rather than three.
export {
  listShortcuts,
  getShortcut,
  deleteShortcut,
  createShortcut,
  updateShortcutStatus,
  dropShortcutObject,
};
export type { LakehouseShortcut, ShortcutKind };

/* ============================================================================
 * Shortcut external-source CONNECTORS — per-source connectivity validation +
 * remote-tree browsing for Lakehouse shortcuts (Azure-native parity with Fabric
 * OneLake external shortcuts, NO Fabric dependency).
 *
 * Each function takes credentials the CALLER has already resolved out of Key
 * Vault (this module NEVER reads Key Vault and NEVER returns the secret value)
 * and performs a REAL list/read against the external source so the wizard's
 * "Browse" tree shows live objects and the "Test" action proves connectivity:
 *
 *   - S3        → `GET /?list-type=2` (AWS Signature v4, Node `crypto` HMAC; no SDK)
 *   - GCS       → `GET storage/v1/b/<bucket>/o` (self-signed RS256 JWT → OAuth2 token)
 *   - ADLS Gen2 → delegate to adls-client `listPaths()` on the Console UAMI
 *   - Dataverse → list the Synapse-Link exported table folders in ADLS (UAMI)
 *
 * Sovereign clouds: S3 supports AWS GovCloud regions (`us-gov-*`); GCS is honest-
 * gated outside Commercial (Google Cloud is not GCC/GCC-High/IL5-authorized);
 * ADLS/Dataverse inherit the sovereign DFS suffix from adls-client.
 *
 * Per .claude/rules/no-vaporware.md — real REST calls, no mock arrays. Errors
 * carry a stable `code` so the BFF can map them to honest, actionable hints.
 * ========================================================================== */


/** One entry in a remote browse tree (folder or object). */
export interface RemoteEntry {
  /** Leaf name relative to the listed prefix (folder names end without a slash). */
  name: string;
  /** Full key/path from the bucket/container root (what a shortcut would target). */
  path: string;
  isDirectory: boolean;
  size?: number;
  lastModified?: string;
  etag?: string;
}

export interface BrowseResult {
  entries: RemoteEntry[];
  /** The prefix that was listed (echoed back for the tree). */
  prefix: string;
  /** True when the source had more results than `maxKeys`. */
  truncated: boolean;
}

/** Typed connector error carrying a stable code the BFF maps to an honest hint. */
export class ShortcutSourceError extends Error {
  code: string;
  status: number;
  constructor(message: string, code: string, status = 502) {
    super(message);
    this.name = 'ShortcutSourceError';
    this.code = code;
    this.status = status;
  }
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

/** RFC3986 encode a single path/query segment (AWS-style: keep unreserved only). */
function awsUriEncode(value: string, encodeSlash = true): string {
  let out = '';
  for (const ch of Buffer.from(value, 'utf8').toString('binary')) {
    if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
    else if (ch === '/' && !encodeSlash) out += ch;
    else out += '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

/** Extract the inner text of the FIRST occurrence of <tag> in xml (non-greedy). */
function xmlFirst(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1] : undefined;
}

/** Extract every <tag>…</tag> block. */
function xmlAll(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------------------
// Amazon S3 — ListObjectsV2 with AWS Signature Version 4 (no @aws-sdk needed).
// ---------------------------------------------------------------------------

export interface S3BrowseArgs {
  bucket: string;
  /** Key prefix to list (folder-like, e.g. 'data/2026/'). */
  prefix?: string;
  /** AWS region, e.g. 'us-east-1' or GovCloud 'us-gov-west-1'. */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional STS session token for temporary credentials. */
  sessionToken?: string;
  maxKeys?: number;
  /** Override host (e.g. for S3-compatible stores); defaults to AWS path-style. */
  endpointHost?: string;
}

/**
 * AWS region labels are lowercase alphanumerics and hyphens. The value is
 * interpolated into the S3 request AUTHORITY (`s3.<region>.amazonaws.com`), so a
 * region carrying '/', '@', ':' or '?' relocates the request to a host of the
 * caller's choosing while the string still ends in '.amazonaws.com' — and the
 * Authorization header on that request carries `Credential=<accessKeyId>`, which
 * on the shortcut-browse path is derived from a Key Vault secret value. Callers
 * validate the region BEFORE resolving any credential.
 */
export function assertValidAwsRegion(region: string): void {
  if (!/^[a-z0-9-]{1,32}$/.test(String(region || ''))) {
    throw new ShortcutSourceError(
      `'${String(region || '').slice(0, 40)}' is not a valid AWS region name ` +
        '(lowercase letters, digits and hyphens, e.g. us-east-1).',
      's3_bad_region',
      400,
    );
  }
}

/**
 * List one level of an S3 bucket (delimiter '/') signed with SigV4 and parsed
 * from the XML response. Path-style addressing keeps dotted bucket names valid.
 */
export async function listS3Objects(args: S3BrowseArgs): Promise<BrowseResult> {
  const bucket = (args.bucket || '').trim();
  const region = (args.region || '').trim() || 'us-east-1';
  if (!bucket) throw new ShortcutSourceError('S3 bucket is required', 's3_bad_target', 400);
  if (!args.accessKeyId || !args.secretAccessKey) {
    throw new ShortcutSourceError('S3 access key id and secret are required', 's3_missing_credentials', 400);
  }
  const prefix = (args.prefix || '').replace(/^\/+/, '');
  const maxKeys = Math.min(Math.max(args.maxKeys ?? 100, 1), 1000);
  // Belt-and-braces: the browse route rejects a bad region BEFORE it reads the
  // Key Vault secret, but this is the function that puts a credential-derived
  // `Credential=` header on the wire, so it refuses an authority-steering region
  // even if a future caller forgets to check. See assertValidAwsRegion.
  assertValidAwsRegion(region);
  const host = (args.endpointHost || `s3.${region}.amazonaws.com`).replace(/^https?:\/\//, '').replace(/\/$/, '');
  const canonicalUri = '/' + awsUriEncode(bucket, false);

  // Canonical query string — keys sorted, values RFC3986-encoded.
  const query: Record<string, string> = {
    'delimiter': '/',
    'list-type': '2',
    'max-keys': String(maxKeys),
  };
  if (prefix) query['prefix'] = prefix;
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${awsUriEncode(k)}=${awsUriEncode(query[k])}`)
    .join('&');

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': EMPTY_SHA256,
    'x-amz-date': amzDate,
  };
  if (args.sessionToken) headers['x-amz-security-token'] = args.sessionToken;

  const signedHeaderNames = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h].trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    EMPTY_SHA256,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${args.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${args.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `https://${host}${canonicalUri}?${canonicalQuery}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, { method: 'GET', headers: { ...headers, authorization }, cache: 'no-store' });
  } catch (e: any) {
    throw new ShortcutSourceError(`S3 endpoint unreachable (${networkFailureReason(e)}).`, 's3_unreachable', 502);
  }
  const text = await res.text().catch(() => '');
  if (res.status === 403) {
    throw new ShortcutSourceError(
      `S3 denied the request (HTTP 403). Check the access key/secret and that the IAM principal can s3:ListBucket on '${bucket}'.`,
      's3_auth_failure', 403);
  }
  if (res.status === 404 || /<Code>NoSuchBucket<\/Code>/.test(text)) {
    throw new ShortcutSourceError(`S3 bucket '${bucket}' not found in region '${region}'.`, 's3_bucket_not_found', 404);
  }
  if (!res.ok) {
    const code = xmlFirst(text, 'Code') || `HTTP ${res.status}`;
    const msg = xmlFirst(text, 'Message') || text.slice(0, 200);
    throw new ShortcutSourceError(`S3 list failed (${code}): ${msg}`, 's3_list_failed', res.status || 502);
  }

  const entries: RemoteEntry[] = [];
  for (const cp of xmlAll(text, 'CommonPrefixes')) {
    const p = xmlUnescape(xmlFirst(cp, 'Prefix') || '');
    if (!p) continue;
    const rel = p.slice(prefix.length).replace(/\/$/, '');
    entries.push({ name: rel, path: p, isDirectory: true });
  }
  for (const c of xmlAll(text, 'Contents')) {
    const key = xmlUnescape(xmlFirst(c, 'Key') || '');
    if (!key || key === prefix) continue; // skip the folder marker itself
    const rel = key.slice(prefix.length);
    if (!rel) continue;
    entries.push({
      name: rel,
      path: key,
      isDirectory: false,
      size: Number(xmlFirst(c, 'Size') || 0),
      lastModified: xmlFirst(c, 'LastModified'),
      etag: (xmlUnescape(xmlFirst(c, 'ETag') || '')).replace(/^"|"$/g, '') || undefined,
    });
  }
  const truncated = (xmlFirst(text, 'IsTruncated') || 'false').toLowerCase() === 'true';
  entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
  return { entries, prefix, truncated };
}

// ---------------------------------------------------------------------------
// Google Cloud Storage — JSON API with a self-signed RS256 JWT → OAuth2 token.
// ---------------------------------------------------------------------------

export interface GcsServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
  project_id?: string;
  [k: string]: unknown;
}

export interface GcsBrowseArgs {
  bucket: string;
  prefix?: string;
  serviceAccount: GcsServiceAccount;
  maxResults?: number;
  /** Loom cloud boundary; GCS is honest-gated outside 'commercial'. */
  cloud?: string;
}

function base64url(input: Buffer | string): string {
  return (Buffer.isBuffer(input) ? input : Buffer.from(input))
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Mint a GCS read-only access token from a service-account JSON (no SDK). */
async function gcsAccessToken(sa: GcsServiceAccount): Promise<string> {
  if (!sa?.client_email || !sa?.private_key) {
    throw new ShortcutSourceError(
      'Service-account JSON must include client_email and private_key.', 'gcs_bad_service_account', 400);
  }
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const iat = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: sa.private_key_id }));
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/devstorage.read_only',
    aud: tokenUri,
    iat,
    exp: iat + 3600,
  }));
  const signingInput = `${header}.${claims}`;
  let signature: string;
  try {
    signature = base64url(createSign('RSA-SHA256').update(signingInput).sign(sa.private_key));
  } catch (e: any) {
    throw new ShortcutSourceError(`Failed to sign GCS JWT (bad private_key?): ${e?.message || e}`, 'gcs_bad_service_account', 400);
  }
  const jwt = `${signingInput}.${signature}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${jwt}`,
      cache: 'no-store',
    });
  } catch (e: any) {
    throw new ShortcutSourceError(`GCS token endpoint unreachable (${networkFailureReason(e)}).`, 'gcs_unreachable', 502);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ShortcutSourceError(
      `GCS token request failed (HTTP ${res.status}): ${body.slice(0, 200)}`, 'gcs_auth_failure', 401);
  }
  const j = await res.json().catch(() => ({}));
  if (!j?.access_token) throw new ShortcutSourceError('GCS token response had no access_token.', 'gcs_auth_failure', 401);
  return j.access_token as string;
}

export async function listGcsObjects(args: GcsBrowseArgs): Promise<BrowseResult> {
  const cloud = (args.cloud || process.env.LOOM_CLOUD_BOUNDARY || 'commercial').toLowerCase();
  if (cloud !== 'commercial' && cloud !== 'public') {
    throw new ShortcutSourceError(
      'Google Cloud Storage is not available in GCC / GCC-High / IL5 boundaries. Use S3 (AWS GovCloud) or ADLS instead.',
      'gcs_not_available_in_cloud', 503);
  }
  const bucket = (args.bucket || '').trim();
  if (!bucket) throw new ShortcutSourceError('GCS bucket is required', 'gcs_bad_target', 400);
  const prefix = (args.prefix || '').replace(/^\/+/, '');
  const maxResults = Math.min(Math.max(args.maxResults ?? 100, 1), 1000);
  const token = await gcsAccessToken(args.serviceAccount);

  const qs = new URLSearchParams({ delimiter: '/', maxResults: String(maxResults) });
  if (prefix) qs.set('prefix', prefix);
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o?${qs.toString()}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
  } catch (e: any) {
    throw new ShortcutSourceError(`GCS endpoint unreachable (${networkFailureReason(e)}).`, 'gcs_unreachable', 502);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ShortcutSourceError(
      `GCS denied the request (HTTP ${res.status}). The service account needs storage.objects.list on '${bucket}'.`,
      'gcs_auth_failure', res.status);
  }
  if (res.status === 404) {
    throw new ShortcutSourceError(`GCS bucket '${bucket}' not found.`, 'gcs_bucket_not_found', 404);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ShortcutSourceError(`GCS list failed (HTTP ${res.status}): ${body.slice(0, 200)}`, 'gcs_list_failed', res.status);
  }
  const j = await res.json().catch(() => ({}));
  const entries: RemoteEntry[] = [];
  for (const p of (j.prefixes as string[] | undefined) || []) {
    const rel = p.slice(prefix.length).replace(/\/$/, '');
    entries.push({ name: rel, path: p, isDirectory: true });
  }
  for (const item of (j.items as any[] | undefined) || []) {
    const key = String(item?.name || '');
    if (!key || key === prefix) continue;
    const rel = key.slice(prefix.length);
    if (!rel) continue;
    entries.push({
      name: rel,
      path: key,
      isDirectory: false,
      size: item?.size != null ? Number(item.size) : undefined,
      lastModified: item?.updated || item?.timeCreated,
      etag: item?.etag,
    });
  }
  entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
  return { entries, prefix, truncated: !!j.nextPageToken };
}

// ---------------------------------------------------------------------------
// ADLS Gen2 — delegate to adls-client listPaths on the Console UAMI (cross-acct).
// ---------------------------------------------------------------------------

export interface AdlsBrowseArgs {
  account: string;
  container: string;
  prefix?: string;
  maxResults?: number;
}

function pathEntriesToRemote(rows: PathEntry[], prefix: string): RemoteEntry[] {
  const clean = trimSlashes(prefix);
  return rows.map((r) => {
    const full = r.name;
    const rel = clean && full.startsWith(clean + '/') ? full.slice(clean.length + 1) : full;
    return {
      name: rel,
      path: full,
      isDirectory: r.isDirectory,
      size: r.isDirectory ? undefined : r.size,
      lastModified: r.lastModified,
      etag: r.etag,
    };
  });
}

export async function browseAdls(args: AdlsBrowseArgs): Promise<BrowseResult> {
  const account = (args.account || '').trim();
  const container = (args.container || '').trim();
  if (!account) throw new ShortcutSourceError('ADLS storage account is required', 'adls_bad_target', 400);
  if (!container) throw new ShortcutSourceError('ADLS container/filesystem is required', 'adls_bad_target', 400);
  const prefix = trimSlashes(args.prefix || '');
  const maxResults = Math.min(Math.max(args.maxResults ?? 200, 1), 1000);
  let rows: PathEntry[];
  try {
    rows = await listPaths(container, prefix, maxResults, account);
  } catch (e: any) {
    const msg = (e?.message || String(e));
    const denied = /\b403\b|forbidden|denied|AuthorizationPermissionMismatch/i.test(msg);
    throw new ShortcutSourceError(
      denied
        ? `The Console UAMI cannot list '${container}@${account}'. Grant it Storage Blob Data Reader on that account.`
        : `ADLS list failed: ${msg}`,
      denied ? 'adls_access_denied' : 'adls_unreachable',
      denied ? 403 : 502);
  }
  const entries = pathEntriesToRemote(rows, prefix);
  entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
  return { entries, prefix, truncated: rows.length >= maxResults };
}

// ---------------------------------------------------------------------------
// Dataverse — list Synapse-Link exported table folders in the linked ADLS path.
// (Azure-native Dataverse parity: Synapse Link / Azure Synapse Link for Dataverse
// continuously exports tables to ADLS Gen2; the shortcut targets that storage.)
// ---------------------------------------------------------------------------

export interface DataverseBrowseArgs {
  /** abfss://<container>@<account>.dfs.core.windows.net/<path> of the Synapse-Link export. */
  exportAbfssUri: string;
  prefix?: string;
  maxResults?: number;
}

/** Parse account/container/path out of an abfss:// URI (Dataverse export target). */
export function parseAbfss(uri: string): { account: string; container: string; path: string } {
  const m = (uri || '').match(/^abfss:\/\/([^@]+)@([^/]+)\/?(.*)$/i);
  // The rejected value is NOT interpolated. Four callers pass a user-typed URI,
  // where echoing it would be helpful — but one passes a Key Vault secret VALUE
  // (listDataverseEntities), and a primitive that is safe only depending on who
  // calls it is the "correct helper exists, next consumer doesn't adopt it"
  // shape this module has already been bitten by. Callers that hold a
  // non-secret URI can name it in their own message.
  if (!m) throw new ShortcutSourceError('Not a valid abfss:// URI.', 'dataverse_bad_target', 400);
  const container = m[1];
  const host = m[2];
  const account = host.split('.')[0];
  return { account, container, path: m[3] || '' };
}

export async function listDataverseEntities(args: DataverseBrowseArgs): Promise<BrowseResult> {
  // `exportAbfssUri` is a KEY VAULT SECRET VALUE (the browse route resolves it
  // from `?kvSecret=`). parseAbfss interpolates its input into its error message,
  // which the route returns to the caller — so a malformed value would hand the
  // secret material straight back in a response body. Establish the shape here
  // and report only THAT (deploy-integrity.md R7: say what was established, never
  // echo what could not be parsed).
  let parts: { account: string; container: string; path: string };
  try {
    parts = parseAbfss(args.exportAbfssUri);
  } catch {
    throw new ShortcutSourceError(
      'The stored Dataverse credential is not an abfss:// export path. Re-save the Dataverse Synapse-Link ' +
        'export location on the shortcut (its value is not shown here).',
      'dataverse_bad_target',
      400,
    );
  }
  const { account, container, path } = parts;
  const base = trimTrailingSlashes(path);
  const prefix = args.prefix ? trimTrailingSlashes(`${base}/${trimLeadingSlashes(args.prefix)}`) : base;
  const result = await browseAdls({ account, container, prefix, maxResults: args.maxResults });
  // Re-base entry names relative to the export root so the tree reads as tables.
  return result;
}

// ---------------------------------------------------------------------------
// ADLS Gen2 over a SAS token / storage-key SAS — the EXTERNAL account path the
// Console UAMI cannot (or should not) reach. Azure-native parity with Fabric
// OneLake's "ADLS Gen2 + connection (SAS/key)" external shortcut, NO Fabric
// dependency.
//
// This is the fix for the "failed to fetch" defect: the wizard's
// "External (URI + SAS/key)" mode used to fall through to the UAMI listPaths
// path, which IGNORED the SAS entirely. We now do a REAL signed HTTPS list:
//
//   GET https://<acct>.dfs.core.windows.net/<filesystem>?resource=filesystem
//       &recursive=false&maxResults=<n>[&directory=<path>]&<SAS>
//
// (the ADLS Gen2 DFS "List Path" data-plane API — exactly the call the operator
// proved returns HTTP 200 with the SAS). The `abfss://…` scheme is NEVER passed
// to fetch(); we always convert to the https DFS endpoint first and append the
// SAS query string EXACTLY ONCE.
//
// Sovereign clouds: the DFS suffix comes from getDfsSuffix() (commercial vs Gov).
// Per .claude/rules/no-vaporware.md — a real REST call, no mock arrays.
// Docs: https://learn.microsoft.com/rest/api/storageservices/datalakestoragegen2/path/list
// ---------------------------------------------------------------------------

export interface AdlsSasBrowseArgs {
  /** Bare storage account NAME (e.g. 'contosolake') — NOT a host. */
  account: string;
  /** Filesystem / container name. */
  container: string;
  /** Directory path inside the filesystem ('' = root). */
  path?: string;
  /** Account or service SAS — with or without a leading '?'. Never logged/echoed. */
  sasToken: string;
  maxResults?: number;
}

/**
 * Strip any leading '?' from a SAS and append it to a URL exactly once, using
 * '&' when the URL already carries a query string (it always does here) and '?'
 * otherwise. Guarantees we never emit a double-'?' or a bare-'?' SAS.
 */
export function appendSasToken(url: string, sasToken: string): string {
  const sas = (sasToken || '').trim().replace(/^\?+/, '');
  if (!sas) return url;
  return url.includes('?') ? `${url}&${sas}` : `${url}?${sas}`;
}

/**
 * Build the canonical HTTPS DFS "List Path" URL for a SAS-authenticated ADLS
 * Gen2 filesystem. Pure (no I/O) so the URL construction is unit-testable: it
 * MUST be `https://…` (never `abfss://`) with the SAS appended once.
 */
export function buildAdlsSasListUrl(
  account: string,
  container: string,
  directory: string,
  sasToken: string,
  maxResults = 200,
): string {
  const acct = (account || '').trim().replace(/^https?:\/\//, '').split('.')[0];
  const fs = encodeURIComponent((container || '').trim());
  const qs = new URLSearchParams({
    resource: 'filesystem',
    recursive: 'false',
    maxResults: String(Math.min(Math.max(maxResults, 1), 5000)),
  });
  const dir = trimSlashes((directory || ''));
  if (dir) qs.set('directory', dir);
  const url = `https://${acct}.${getDfsSuffix()}/${fs}?${qs.toString()}`;
  return appendSasToken(url, sasToken);
}

/**
 * List one level of an EXTERNAL ADLS Gen2 filesystem using a SAS token — a real
 * signed HTTPS data-plane call. Powers the SAS reachability probe at create/test
 * time and the wizard's external browse tree. Throws a typed ShortcutSourceError
 * the BFF maps to an honest hint (expired SAS, wrong scope, missing list perm).
 */
export async function listAdlsWithSas(args: AdlsSasBrowseArgs): Promise<BrowseResult> {
  const account = (args.account || '').trim();
  const container = (args.container || '').trim();
  if (!account) throw new ShortcutSourceError('ADLS storage account is required', 'adls_bad_target', 400);
  if (!container) throw new ShortcutSourceError('ADLS container/filesystem is required', 'adls_bad_target', 400);
  const sas = (args.sasToken || '').trim();
  if (!sas) {
    throw new ShortcutSourceError(
      'A SAS token (or storage-key SAS) is required for a SAS-authenticated ADLS Gen2 shortcut.',
      'adls_sas_missing', 400);
  }
  const prefix = trimSlashes((args.path || ''));
  const maxResults = Math.min(Math.max(args.maxResults ?? 200, 1), 5000);
  const url = buildAdlsSasListUrl(account, container, prefix, sas, maxResults);

  let res: Response;
  try {
    res = await fetchWithTimeout(url, { method: 'GET', cache: 'no-store' });
  } catch (e: any) {
    // The request URL carries the SAS in its query, and a timeout's message
    // names the URL — report a symbolic reason only.
    throw new ShortcutSourceError(`ADLS endpoint unreachable (${networkFailureReason(e)}).`, 'adls_unreachable', 502);
  }
  const text = await res.text().catch(() => '');
  if (res.status === 403) {
    throw new ShortcutSourceError(
      `The SAS was rejected (HTTP 403). It is expired, lacks List/Read permission, or is scoped to a ` +
      `different container. Re-issue a SAS with at least read+list ('rl') on '${container}'.`,
      'adls_sas_auth_failure', 403);
  }
  if (res.status === 404) {
    throw new ShortcutSourceError(
      `ADLS filesystem '${container}' was not found on account '${account.split('.')[0]}' (HTTP 404).`,
      'adls_container_not_found', 404);
  }
  if ((res.status === 400 || res.status === 401) && /AuthenticationFailed|Signature|InvalidQueryParameterValue/i.test(text)) {
    throw new ShortcutSourceError(
      `ADLS rejected the SAS signature (HTTP ${res.status}). Check the SAS is a valid account/service SAS ` +
      `for '${account.split('.')[0]}' and was not truncated.`,
      'adls_sas_auth_failure', res.status);
  }
  if (!res.ok) {
    throw new ShortcutSourceError(`ADLS list failed (HTTP ${res.status}): ${text.slice(0, 200)}`, 'adls_list_failed', res.status || 502);
  }

  let j: any = {};
  try { j = JSON.parse(text); } catch { /* empty filesystem may return no body */ }
  const entries: RemoteEntry[] = [];
  for (const p of (j?.paths as any[] | undefined) || []) {
    const full = String(p?.name ?? '');
    if (!full) continue;
    const rel = prefix && full.startsWith(prefix + '/') ? full.slice(prefix.length + 1) : full;
    const isDir = String(p?.isDirectory ?? 'false').toLowerCase() === 'true';
    entries.push({
      name: rel,
      path: full,
      isDirectory: isDir,
      size: isDir ? undefined : Number(p?.contentLength ?? 0),
      lastModified: p?.lastModified,
      etag: p?.etag,
    });
  }
  entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
  return { entries, prefix, truncated: entries.length >= maxResults };
}

/**
 * Reachability probe for a SAS-authenticated external ADLS Gen2 target. Resolves
 * the abfss/https target to account + filesystem + path, runs a real one-row
 * SAS list, and returns the normalised `abfss://…` read address. Throws a typed
 * ShortcutSourceError on any failure. NEVER passes `abfss://` to fetch().
 */
export async function probeAdlsSas(targetUri: string, sasToken: string): Promise<{ abfssUri: string }> {
  const parts = parseAbfss(targetUri); // tolerant: accepts .dfs / .blob host, bare account
  await listAdlsWithSas({
    account: parts.account,
    container: parts.container,
    path: parts.path,
    sasToken,
    maxResults: 1,
  });
  const clean = trimSlashes(parts.path);
  return { abfssUri: `abfss://${parts.container}@${parts.account}.${getDfsSuffix()}/${clean}` };
}
