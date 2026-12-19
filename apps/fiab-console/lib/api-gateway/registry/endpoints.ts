/**
 * API Gateway Plane — model endpoint registry (W2-3, ADR-008).
 *
 * An endpoint is a Foundry / Azure OpenAI account, registered BY ARM RESOURCE ID (a project id maps to
 * its account: `account_scope`). Pure orchestration over injected ports so the routes and tests share one
 * implementation. Ids are deterministic (`ep-<sha256(lowercase scope)[0..16]>`) so a double registration is
 * the same document, never a second one.
 *
 * Reads only: this module never writes to the account. Deployments are READ (`2024-10-01`) into
 * `observedModelDeployment` documents; a failed or truncated read exempts the sweep (a partial list must
 * never delete deployments it simply did not see).
 */
import { createHash } from 'node:crypto';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';
import { buildApiplaneAuditRecord } from '../audit';
import type { ApiplaneAuditRecord, ApiplaneDoc, ApiplaneRepo } from '../types';
import { buildMissingRole, oidFromToken, ROLE_READER, type ArmPort } from './preflight';
import type { GatewayCloud, GatewayDoc } from './types';
import type { Actor, ServiceResult } from './gateway-service';

export const COGNITIVE_API = '2024-10-01';
const SUBSCRIPTIONS_API = '2022-12-01';
/** Hard stop on nextLink so a looping server cannot spin a scan. */
const MAX_PAGES = 20;

/** Hosts an AI backend may live on (Commercial/GCC `.com`, sovereign `.us`). The registration refusal list. */
const AI_HOST_SUFFIXES = [
  '.openai.azure.com',
  '.cognitiveservices.azure.com',
  '.services.ai.azure.com',
  '.openai.azure.us',
  '.cognitiveservices.azure.us',
  '.services.ai.azure.us',
] as const;

/** True only for `<label>.<suffix>` hosts (the bare suffix and look-alikes such as `evilopenai.azure.com` are refused). */
export function isAiHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return AI_HOST_SUFFIXES.some((s) => h.length > s.length && h.endsWith(s) && /^[a-z0-9-]+$/.test(h.slice(0, h.length - s.length)));
}

export type EndpointSource = 'resourceId' | 'keyUrl';

export interface EndpointCredential {
  /** Versionless Key Vault secret identifier. The key itself is never stored anywhere. */
  secretIdentifier: string;
  secretName: string;
  /** True when the operator referenced an existing secret (`credentialSecretUri`) rather than pasting a key. */
  referenced: boolean;
  rotatedAt: string;
  check?: { ok: boolean; httpStatus: number | null; at: string };
}

export interface ModelEndpointDoc extends ApiplaneDoc {
  docType: 'modelEndpoint';
  kind: 'modelEndpoint';
  displayName: string;
  source: EndpointSource;
  /** Canonical account scope (a project id is stored as its account). */
  accountScope?: string;
  /** The project the operator pasted, when they pasted one. */
  projectScope?: string;
  host: string;
  baseUrl: string;
  cloud: GatewayCloud;
  accountKind?: string;
  publicNetworkAccess?: string;
  /** Approved private endpoint connections seen on the account at registration. */
  approvedPrivateEndpoints?: number;
  auth: 'entra' | 'key';
  credential?: EndpointCredential;
  /** Key endpoints: the deployments the operator declared. Immutable after registration. */
  declaredDeployments?: string[];
  lastDeploymentSync?: { at: string; ok: boolean; count: number; status?: number };
  /** Environment catalog key; null = Unclassified. */
  environmentKey: string | null;
  armTags?: Record<string, string>;
  _etag?: string;
  createdAt: string;
  createdBy: string;
}

export interface ObservedModelDeploymentDoc extends ApiplaneDoc {
  docType: 'observedModelDeployment';
  endpointId: string;
  name: string;
  model?: string;
  version?: string;
  format?: string;
  skuName?: string;
  observedAt: string;
}

/** Just enough of a publication to guard removal; W2c owns the full type. */
export interface PublicationRef extends ApiplaneDoc {
  /** The architecture shape writes `kind: 'publication'`; either discriminator counts. */
  kind?: string;
  endpointId?: string;
  unpublishedAt?: string;
}

export interface EndpointDeps {
  repo: ApiplaneRepo<ModelEndpointDoc>;
  observed: ApiplaneRepo<ObservedModelDeploymentDoc>;
  /** Registered publications (docType 'publication'); empty until the workbench ships. */
  publications: Pick<ApiplaneRepo<PublicationRef>, 'list'>;
  gateways: Pick<ApiplaneRepo<GatewayDoc>, 'get' | 'list'>;
  arm: ArmPort;
  writeAudit(rec: ApiplaneAuditRecord): Promise<void>;
  cloud(): GatewayCloud;
  now?: () => Date;
}

export const nowOf = (d: { now?: () => Date }): Date => (d.now ?? (() => new Date()))();

export function endpointId(scopeOrHost: string): string {
  return `ep-${createHash('sha256').update(scopeOrHost.toLowerCase()).digest('hex').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Resource id
// ---------------------------------------------------------------------------

export interface ParsedAccountId {
  subscriptionId: string;
  resourceGroup: string;
  account: string;
  /** Canonical account scope. */
  accountScope: string;
  project?: string;
  projectScope?: string;
}

const ACCOUNT_RE =
  /^\/subscriptions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/resourceGroups\/([A-Za-z0-9_().-]{1,90})\/providers\/Microsoft\.CognitiveServices\/accounts\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?:\/projects\/([A-Za-z0-9][A-Za-z0-9_-]{0,63}))?$/i;

/** Strict parse of a Cognitive Services account id, or an account/project id (project maps to its account). */
export function parseAccountResourceId(input: unknown): ParsedAccountId | null {
  if (typeof input !== 'string') return null;
  const m = ACCOUNT_RE.exec(input.trim());
  if (!m) return null;
  const [, sub, rg, account, project] = m;
  const accountScope = `/subscriptions/${sub.toLowerCase()}/resourceGroups/${rg}/providers/Microsoft.CognitiveServices/accounts/${account}`;
  return {
    subscriptionId: sub.toLowerCase(),
    resourceGroup: rg,
    account,
    accountScope,
    ...(project ? { project, projectScope: `${accountScope}/projects/${project}` } : {}),
  };
}

// ---------------------------------------------------------------------------
// ARM reads (partial-read aware)
// ---------------------------------------------------------------------------

export function armReason(status: number, body: unknown): string {
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  const code = typeof err?.code === 'string' ? err.code : '';
  const msg = typeof err?.message === 'string' ? err.message : '';
  return [code, msg].filter(Boolean).join(': ') || `ARM answered HTTP ${status}`;
}

export interface PagedRead<T> {
  items: T[];
  /** Set when any page failed or a nextLink was not followed: the list is NOT proven complete. */
  failure?: { status: number; reason: string };
}

export async function armListPaged<T>(arm: ArmPort, firstUrl: string, token: string): Promise<PagedRead<T>> {
  const items: T[] = [];
  let url: string | undefined = firstUrl;
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) return { items, failure: { status: 200, reason: `Stopped after ${MAX_PAGES} pages; more results exist.` } };
    let res: { status: number; body: unknown };
    try {
      res = await arm.get(url, token);
    } catch (e) {
      return { items, failure: { status: 0, reason: e instanceof Error ? e.message : 'ARM request failed' } };
    }
    if (res.status !== 200) return { items, failure: { status: res.status, reason: armReason(res.status, res.body) } };
    const b = res.body as { value?: unknown; nextLink?: unknown } | null;
    if (Array.isArray(b?.value)) items.push(...(b.value as T[]));
    const link = typeof b?.nextLink === 'string' && b.nextLink ? b.nextLink : undefined;
    if (!link) {
      url = undefined;
      continue;
    }
    // A nextLink comes out of a response body and is fetched with the ARM token: pin it to the ARM origin.
    try { url = resolveSameOriginUrl(link, arm.armBase(), 'the ARM token'); }
    catch { return { items, failure: { status: 200, reason: 'A nextLink left the ARM host and was not followed; more results may exist.' } }; }
  }
  return { items };
}

interface RawAccount {
  id?: string;
  name?: string;
  kind?: string;
  tags?: Record<string, string>;
  properties?: {
    endpoint?: string;
    publicNetworkAccess?: string;
    privateEndpointConnections?: Array<{ properties?: { privateLinkServiceConnectionState?: { status?: string } } }>;
  };
}

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
};

// ---------------------------------------------------------------------------
// Register / list / remove
// ---------------------------------------------------------------------------

async function audit(d: EndpointDeps, actor: Actor, verb: string, target: string, prior: unknown, next: unknown, at: Date): Promise<void> {
  await d.writeAudit(buildApiplaneAuditRecord({ ...actor, area: 'endpoint', verb, target, prior, next, now: at }));
}

/** Another endpoint already fronts this host or account scope (a project of a registered account, or the reverse). */
export async function findOverlap(d: EndpointDeps, tenantId: string, host: string, scope?: string): Promise<ModelEndpointDoc | undefined> {
  const all = await d.repo.list(tenantId, 'modelEndpoint');
  return all.find((e) => e.host === host || (scope !== undefined && e.accountScope?.toLowerCase() === scope.toLowerCase()));
}

export async function registerEndpoint(
  d: EndpointDeps,
  actor: Actor,
  input: { resourceId?: unknown; displayName?: unknown },
): Promise<ServiceResult<ModelEndpointDoc>> {
  const target = parseAccountResourceId(input.resourceId);
  if (!target) {
    return {
      ok: false, status: 400, code: 'invalid_resource_id',
      error: 'resourceId must be an Azure AI account id: /subscriptions/<guid>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<name> (a project id under it is accepted and maps to its account).',
    };
  }
  const id = endpointId(target.accountScope);
  const existing = await d.repo.get(actor.tenantId, id);
  if (existing) {
    return { ok: false, status: 409, code: 'already_registered', error: `${target.accountScope} is already registered as endpoint ${id}. A project maps to its account, so a project of a registered account overlaps it.` };
  }

  const at = nowOf(d);
  let token: string;
  let acct: { status: number; body: unknown };
  try {
    token = await d.arm.getToken();
    acct = await d.arm.get(`${d.arm.armBase()}${target.accountScope}?api-version=${COGNITIVE_API}`, token);
  } catch (e) {
    return { ok: false, status: 502, code: 'account_read_failed', error: `Could not read ${target.accountScope}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (acct.status !== 200) {
    const role = buildMissingRole(ROLE_READER, target.accountScope, oidFromToken(token));
    return {
      ok: false, status: acct.status === 404 ? 404 : 422, code: acct.status === 404 ? 'account_not_found' : 'account_unreadable',
      error:
        `The Console identity could not read ${target.accountScope} (${armReason(acct.status, acct.body)}). ` +
        `If this is a permission problem, grant role "${role.roleName}" (${role.roleDefinitionId}) at scope ${role.scope} with: ${role.azCommand}`,
    };
  }
  const raw = acct.body as RawAccount;
  const host = hostOf(raw.properties?.endpoint);
  if (!host || !isAiHost(host)) {
    return { ok: false, status: 422, code: 'host_not_allowed', error: `The account endpoint host "${host ?? 'unknown'}" is not an Azure OpenAI, Cognitive Services or AI Foundry host.` };
  }
  const overlap = await findOverlap(d, actor.tenantId, host, target.accountScope);
  if (overlap) {
    return { ok: false, status: 409, code: 'overlap', error: `Endpoint ${overlap.id} (${overlap.displayName}) already fronts ${host}; remove it first or register the other one instead.` };
  }

  const approvedPe = (raw.properties?.privateEndpointConnections ?? []).filter(
    (c) => (c.properties?.privateLinkServiceConnectionState?.status ?? '').toLowerCase() === 'approved',
  ).length;
  const displayName = typeof input.displayName === 'string' && input.displayName.trim() ? input.displayName.trim() : target.account;
  const doc: ModelEndpointDoc = {
    id, tenantId: actor.tenantId, docType: 'modelEndpoint', kind: 'modelEndpoint',
    displayName, source: 'resourceId',
    accountScope: target.accountScope,
    ...(target.projectScope ? { projectScope: target.projectScope } : {}),
    host, baseUrl: `https://${host}`, cloud: d.cloud(),
    accountKind: raw.kind,
    publicNetworkAccess: raw.properties?.publicNetworkAccess,
    approvedPrivateEndpoints: approvedPe,
    auth: 'entra',
    environmentKey: null,
    armTags: raw.tags,
    createdAt: at.toISOString(), createdBy: actor.actorOid,
  };
  const synced = await syncDeployments(d, doc, token, at);
  const saved: ModelEndpointDoc = { ...doc, lastDeploymentSync: synced };
  await d.repo.upsert(saved);
  await audit(d, actor, 'register', id, null, { accountScope: doc.accountScope, host }, at);
  return { ok: true, data: saved };
}

interface RawDeployment {
  name?: string;
  sku?: { name?: string };
  properties?: { model?: { name?: string; version?: string; format?: string } };
}

const deploymentDocId = (endpoint: string, name: string): string =>
  `omd-${createHash('sha256').update(`${endpoint}|${name.toLowerCase()}`).digest('hex').slice(0, 16)}`;

/**
 * Read the account's deployments into `observedModelDeployment`. A failed or truncated read keeps every
 * stored document (the sweep is exempt); only a COMPLETE read removes deployments that no longer exist.
 */
export async function syncDeployments(
  d: EndpointDeps,
  ep: ModelEndpointDoc,
  token: string,
  at: Date,
): Promise<NonNullable<ModelEndpointDoc['lastDeploymentSync']>> {
  if (!ep.accountScope) return { at: at.toISOString(), ok: true, count: ep.declaredDeployments?.length ?? 0 };
  const read = await armListPaged<RawDeployment>(d.arm, `${d.arm.armBase()}${ep.accountScope}/deployments?api-version=${COGNITIVE_API}`, token);
  const seen = new Set<string>();
  for (const r of read.items) {
    if (!r.name) continue;
    const doc: ObservedModelDeploymentDoc = {
      id: deploymentDocId(ep.id, r.name), tenantId: ep.tenantId, docType: 'observedModelDeployment', endpointId: ep.id,
      name: r.name, model: r.properties?.model?.name, version: r.properties?.model?.version, format: r.properties?.model?.format,
      skuName: r.sku?.name, observedAt: at.toISOString(),
    };
    seen.add(doc.id);
    await d.observed.upsert(doc);
  }
  if (!read.failure) {
    for (const o of await d.observed.list(ep.tenantId, 'observedModelDeployment')) {
      if (o.endpointId === ep.id && !seen.has(o.id)) await d.observed.remove(ep.tenantId, o.id);
    }
  }
  return { at: at.toISOString(), ok: !read.failure, count: seen.size, ...(read.failure ? { status: read.failure.status } : {}) };
}

export async function listEndpoints(d: EndpointDeps, tenantId: string): Promise<ModelEndpointDoc[]> {
  return (await d.repo.list(tenantId, 'modelEndpoint')).sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export async function listObservedDeployments(d: EndpointDeps, tenantId: string, id: string): Promise<ObservedModelDeploymentDoc[]> {
  return (await d.observed.list(tenantId, 'observedModelDeployment')).filter((o) => o.endpointId === id).sort((a, b) => a.name.localeCompare(b.name));
}

/** Re-read deployments on demand (the Endpoints tab refresh). */
export async function refreshDeployments(d: EndpointDeps, actor: Actor, id: string): Promise<ServiceResult<ModelEndpointDoc>> {
  const ep = await d.repo.get(actor.tenantId, id);
  if (!ep || ep.docType !== 'modelEndpoint') return { ok: false, status: 404, code: 'not_found', error: `Endpoint ${id} is not registered.` };
  if (ep.source !== 'resourceId') {
    return { ok: false, status: 409, code: 'not_applicable', error: 'This endpoint was registered by URL and key; its deployments are the ones declared at registration.' };
  }
  const at = nowOf(d);
  let token: string;
  try { token = await d.arm.getToken(); } catch (e) {
    return { ok: false, status: 502, code: 'token_failed', error: `Could not acquire an ARM token: ${e instanceof Error ? e.message : String(e)}` };
  }
  const synced = await syncDeployments(d, ep, token, at);
  const next = { ...ep, lastDeploymentSync: synced };
  await d.repo.upsert(next);
  return { ok: true, data: next };
}

/** Removal guard: an endpoint with an applied (not unpublished) publication cannot be removed. */
export async function removeEndpoint(d: EndpointDeps, actor: Actor, id: string): Promise<ServiceResult<{ id: string; secretName?: string }>> {
  const ep = await d.repo.get(actor.tenantId, id);
  if (!ep || ep.docType !== 'modelEndpoint') return { ok: false, status: 404, code: 'not_found', error: `Endpoint ${id} is not registered.` };
  const pubs = (await d.publications.list(actor.tenantId)).filter((p) => (p.kind === 'publication' || p.docType === 'publication') && p.endpointId === id && !p.unpublishedAt);
  if (pubs.length > 0) {
    return {
      ok: false, status: 409, code: 'in_use',
      error: `Endpoint ${ep.displayName} is used by ${pubs.length} publication(s): ${pubs.map((p) => p.id).join(', ')}. Unpublish them first.`,
      data: { publications: pubs.map((p) => p.id) },
    };
  }
  await d.repo.remove(actor.tenantId, id);
  for (const o of await d.observed.list(actor.tenantId, 'observedModelDeployment')) {
    if (o.endpointId === id) await d.observed.remove(actor.tenantId, o.id);
  }
  await audit(d, actor, 'remove', id, { host: ep.host }, null, nowOf(d));
  return { ok: true, data: { id, ...(ep.credential && !ep.credential.referenced ? { secretName: ep.credential.secretName } : {}) } };
}

// ---------------------------------------------------------------------------
// Discovery: hosts observed as AI backends + per-subscription scan
// ---------------------------------------------------------------------------

export interface EndpointCandidate {
  resourceId: string;
  name: string;
  kind?: string;
  host: string;
  registeredAs?: string;
}

export interface EndpointScanResult {
  candidates: EndpointCandidate[];
  subscriptionsScanned: number;
  /** True when ANY read failed: an empty list then proves nothing. */
  partial: boolean;
  failures: Array<{ scope: string; status: number; reason: string }>;
  scannedAt: string;
}

/** Scan every readable subscription for AI accounts. Read only; registers nothing. */
export async function scanEndpointCandidates(d: EndpointDeps, tenantId: string): Promise<EndpointScanResult> {
  const at = nowOf(d);
  const failures: EndpointScanResult['failures'] = [];
  const token = await d.arm.getToken();
  const base = d.arm.armBase();
  const subs = await armListPaged<{ subscriptionId?: string; state?: string }>(d.arm, `${base}/subscriptions?api-version=${SUBSCRIPTIONS_API}`, token);
  if (subs.failure) failures.push({ scope: '/subscriptions', ...subs.failure });
  const registered = await d.repo.list(tenantId, 'modelEndpoint');
  const candidates: EndpointCandidate[] = [];
  const ids = subs.items.filter((s) => s.subscriptionId && (s.state ?? 'Enabled') === 'Enabled').map((s) => s.subscriptionId as string);
  for (const sub of ids) {
    const r = await armListPaged<RawAccount>(d.arm, `${base}/subscriptions/${sub}/providers/Microsoft.CognitiveServices/accounts?api-version=${COGNITIVE_API}`, token);
    if (r.failure) failures.push({ scope: `/subscriptions/${sub}`, ...r.failure });
    for (const a of r.items) {
      const host = hostOf(a.properties?.endpoint);
      if (!a.id || !a.name || !host || !isAiHost(host)) continue;
      const parsed = parseAccountResourceId(a.id);
      candidates.push({
        resourceId: parsed?.accountScope ?? a.id, name: a.name, kind: a.kind, host,
        registeredAs: registered.find((e) => e.host === host)?.id,
      });
    }
  }
  return { candidates, subscriptionsScanned: ids.length, partial: failures.length > 0, failures, scannedAt: at.toISOString() };
}
