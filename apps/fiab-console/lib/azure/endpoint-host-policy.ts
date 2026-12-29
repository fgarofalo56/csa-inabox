/**
 * Which Databricks, Azure Data Explorer, storage, Service Bus, Event Hubs, Event
 * Grid and Foundry endpoints the Console sends its own token to.
 *
 * An endpoint is used when the deployment configured it in its environment, when
 * Azure Resource Manager returns it for a subscription the deployment runs in,
 * or when an administrator connected it (a registered Databricks workspace, or
 * a cluster, storage account or Event Hubs namespace attached to a landing zone,
 * a Foundry project saved in the tenant's Copilot settings). A host suffix alone
 * is not enough.
 *
 * Two services take their address another way. The Dataverse sink reads the
 * organization address from the Power Platform admin API for the environment an
 * item names, and its token is issued for that organization only. An Analysis
 * Services server is a path on a regional Microsoft host
 * (`<region>.asazure...`), so no customer runs the host that gets the token.
 *
 * Each check returns the endpoint to connect to and runs before a token is
 * requested. Host parsing uses the URL class and exact suffixes.
 */
import { getSession, type SessionPayload } from '@/lib/auth/session';
import {
  databricksSuffix, dfsSuffix, eventGridSuffixes, foundryProjectSuffixes, getBlobSuffix, kustoClusterUri, kustoSuffix,
  serviceBusFqdn, serviceBusSuffix,
} from './cloud-endpoints';
import { listEndpointHosts, type EndpointKind, type EndpointListing } from './endpoint-host-inventory';
import { adminSubscriptionId, dlzSubscriptionId } from './loom-subscriptions';
import { adminRegisteredHosts } from './metastore-registrations';

export class EndpointRefusedError extends Error {
  readonly status: number;
  readonly code = 'endpoint_refused' as const;
  constructor(message: string, status = 403) {
    super(message);
    this.name = 'EndpointRefusedError';
    this.status = status;
  }
}

export type EndpointLister = (kind: EndpointKind, subscriptionId: string) => Promise<EndpointListing>;

const LAKE_URL_ENV = [
  'LOOM_BRONZE_URL', 'LOOM_SILVER_URL', 'LOOM_GOLD_URL', 'LOOM_LANDING_URL', 'LOOM_CSV_IMPORTS_URL',
] as const;

const LABEL: Record<EndpointKind, { what: string; connect: string }> = {
  databricks: { what: 'a Databricks workspace', connect: 'A tenant admin can register it under Catalog > Metastores.' },
  kusto: { what: 'an Azure Data Explorer cluster', connect: 'An administrator can attach it to a landing zone.' },
  storage: { what: 'a storage account', connect: 'An administrator can attach it to a landing zone.' },
  servicebus: { what: 'a Service Bus namespace', connect: 'An operator can set it as LOOM_SERVICEBUS_NAMESPACE.' },
  eventhubs: { what: 'an Event Hubs namespace', connect: 'An administrator can attach it to a landing zone.' },
  eventgrid: { what: 'an Event Grid topic', connect: 'An operator can set it as LOOM_EVENTGRID_TOPIC_ENDPOINT.' },
  'eventgrid-domain': { what: 'an Event Grid domain', connect: 'An operator can set it as LOOM_EVENTGRID_TOPIC_ENDPOINT.' },
  foundry: { what: 'a Foundry account', connect: 'An operator can set the project as LOOM_FOUNDRY_PROJECT_ENDPOINT.' },
};

function isLowerAlphanumeric(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
}

/**
 * The lower-case DNS host of a bare host name or an https URL. `''` for any
 * other scheme, for user information, a port other than 443, or a value that is
 * not a plain DNS name.
 */
export function endpointHost(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 4096) return '';
  let u: URL;
  try {
    u = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return '';
  const host = u.hostname.toLowerCase();
  for (const label of host.split('.')) {
    if (!label) return '';
    for (const c of label) if (!isLowerAlphanumeric(c) && c !== '-') return '';
  }
  return host;
}

function under(host: string, suffix: string): boolean {
  return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
}

export function isStorageAccountName(name: string): boolean {
  if (name.length < 3 || name.length > 24) return false;
  for (const c of name) if (!isLowerAlphanumeric(c)) return false;
  return true;
}

/** The storage account a blob or dfs host of this cloud names, else `''`. */
export function storageAccountOf(host: string): string {
  const suffix = [dfsSuffix(), getBlobSuffix()].find((s) => under(host, s));
  const account = suffix ? host.slice(0, -(suffix.length + 1)) : '';
  return isStorageAccountName(account) ? account : '';
}

/** The signed-in user, or null for work that runs outside a request. */
export function requestSession(): SessionPayload | null {
  try {
    return getSession();
  } catch {
    return null;
  }
}

/** The caller's Entra tenant, or the deployment's for work that runs outside a request. */
export function callerTenantId(): string {
  const s = requestSession();
  if (s) return s.claims.tid || s.claims.oid;
  return (process.env.LOOM_TENANT_ID || process.env.AZURE_TENANT_ID || '').trim();
}

const ATTACHED_KIND = { kusto: 'adx', storage: 'storage-adls', eventhubs: 'eventhubs' } as const;

/** The resources an administrator attached to a landing zone of this tenant. */
async function attachedEndpoints(kind: keyof typeof ATTACHED_KIND, tenantId: string): Promise<string[]> {
  if (!tenantId) return [];
  const { attachedServicesContainer } = await import('./cosmos-client');
  const c = await attachedServicesContainer();
  const { resources } = await c.items
    .query<{ armResourceId?: string; location?: string }>({
      query: 'SELECT c.armResourceId, c.location FROM c WHERE c.tenantId = @t AND c.kind = @k',
      parameters: [{ name: '@t', value: tenantId }, { name: '@k', value: ATTACHED_KIND[kind] }],
    })
    .fetchAll();
  return resources.flatMap((r) => {
    const id = typeof r?.armResourceId === 'string' ? r.armResourceId : '';
    // `/subscriptions/.../<name>`, or `byo:<kind>:<name>` for a day-0 resource.
    const name = id.slice(Math.max(id.lastIndexOf('/'), id.lastIndexOf(':')) + 1).toLowerCase();
    if (!name) return [];
    if (kind === 'storage') return [name];
    if (kind === 'eventhubs') return [endpointHost(serviceBusFqdn(name))];
    const region = (r.location || '').split(' ').join('').toLowerCase();
    return region ? [endpointHost(kustoClusterUri(name, region))] : [];
  });
}

/** The comparison key: a storage account is one endpoint under its blob and dfs hosts. */
function keyOf(kind: EndpointKind, value: string): string {
  const host = endpointHost(value);
  return kind === 'storage' ? storageAccountOf(host) : host;
}

/** The Foundry project a tenant admin saved in the Copilot settings. */
async function savedFoundryHosts(): Promise<string[]> {
  const oid = requestSession()?.claims.oid;
  if (!oid) return [];
  const { loadTenantCopilotConfig } = await import('./copilot-config-store');
  return envHosts((await loadTenantCopilotConfig(oid))?.foundryProjectEndpoint);
}

async function connectedKeys(kind: EndpointKind, tenantId: string): Promise<string[]> {
  if (kind === 'databricks') return adminRegisteredHosts(tenantId);
  if (kind === 'foundry') return savedFoundryHosts();
  return kind in ATTACHED_KIND ? attachedEndpoints(kind as keyof typeof ATTACHED_KIND, tenantId) : [];
}

/** The subscriptions this deployment runs in. */
function deploymentSubscriptions(kind: EndpointKind): string[] {
  const own: Partial<Record<EndpointKind, string | undefined>> = {
    kusto: process.env.LOOM_KUSTO_SUB,
    servicebus: process.env.LOOM_SERVICEBUS_SUB,
    eventhubs: process.env.LOOM_EVENTHUB_SUB,
    eventgrid: process.env.LOOM_EVENTGRID_SUB,
    'eventgrid-domain': process.env.LOOM_EVENTGRID_SUB,
    foundry: process.env.LOOM_FOUNDRY_SUB,
  };
  const ids = [adminSubscriptionId(), dlzSubscriptionId(), own[kind]];
  return [...new Set(ids.map((v) => (v || '').trim()).filter(Boolean))];
}

const CONFIRMED_TTL_MS = 60_000;
const confirmed = new Map<string, number>();

/** Test hook: forget which endpoints were confirmed. */
export function resetEndpointCache(): void {
  confirmed.clear();
}

async function confirmEndpoint(kind: EndpointKind, key: string, list: EndpointLister): Promise<void> {
  const tenantId = callerTenantId();
  const subs = deploymentSubscriptions(kind);
  const { what, connect } = LABEL[kind];
  const cacheKey = `${kind}|${tenantId}|${subs.join(',')}|${key}`;
  if ((confirmed.get(cacheKey) || 0) > Date.now()) return;
  const remember = () => { confirmed.set(cacheKey, Date.now() + CONFIRMED_TTL_MS); };

  const unread: string[] = [];
  const failed = (action: string, e: unknown) => {
    unread.push(`${action} failed (${e instanceof Error ? e.message : String(e)})`);
  };
  try {
    if ((await connectedKeys(kind, tenantId)).includes(key)) return remember();
  } catch (e) {
    failed('reading the services an administrator connected', e);
  }
  for (const sub of subs) {
    try {
      const listing = await list(kind, sub);
      if (listing.hosts.some((h) => keyOf(kind, h) === key)) return remember();
      if (listing.incomplete) unread.push(listing.incomplete);
    } catch (e) {
      failed('reading Azure Resource Manager', e);
    }
  }
  if (unread.length) {
    throw new EndpointRefusedError(
      `Loom could not confirm that '${key}' is ${what} it manages: ${unread.join('; ')}.`,
      503,
    );
  }
  throw new EndpointRefusedError(
    `'${key}' is not ${what} in a subscription this Loom deployment runs in, and no administrator connected it, `
      + `so Loom does not sign in to it. ${connect}`,
  );
}

/**
 * The host of a service address, or {@link EndpointRefusedError} when it is not
 * under one of the service's suffixes. The name does not say who owns the
 * resource or which service answers, so a caller that sends a token also
 * confirms the resource: {@link admitServiceEndpoint}, or a lookup that returns
 * the address, as the Dataverse sink does.
 */
export function requireServiceHost(suffixes: string[], value: unknown): string {
  const h = endpointHost(value);
  if (h && suffixes.some((s) => under(h, s))) return h;
  throw new EndpointRefusedError(
    `The address is not one of this service in this cloud (*.${suffixes.join(', *.')}), so Loom does not sign in to it.`,
    400,
  );
}

function envHosts(...values: Array<string | undefined>): string[] {
  return values.flatMap((v) => (v || '').split(',')).map(endpointHost).filter(Boolean);
}

/** The services whose address an item or a workspace records. */
export type RecordedService = 'servicebus' | 'eventhubs' | 'eventgrid' | 'foundry';

const RECORDED_SERVICE: Record<RecordedService, { suffixes: () => string[]; configured: () => string | undefined }> = {
  servicebus: { suffixes: () => [serviceBusSuffix()], configured: () => namespaceFqdn(process.env.LOOM_SERVICEBUS_NAMESPACE) },
  eventhubs: { suffixes: () => [serviceBusSuffix()], configured: () => namespaceFqdn(process.env.LOOM_EVENTHUB_NAMESPACE) },
  eventgrid: { suffixes: () => eventGridSuffixes(), configured: () => process.env.LOOM_EVENTGRID_TOPIC_ENDPOINT },
  foundry: { suffixes: () => foundryProjectSuffixes(), configured: () => process.env.LOOM_FOUNDRY_PROJECT_ENDPOINT },
};

function namespaceFqdn(name: string | undefined): string | undefined {
  return name?.trim() ? serviceBusFqdn(name.trim()) : undefined;
}

/**
 * The host to send a token to for an address that an item or a workspace
 * records, or {@link EndpointRefusedError}. The deployment configured it, Azure
 * Resource Manager lists it, or an administrator connected it.
 */
export async function admitServiceEndpoint(
  service: RecordedService,
  value: unknown,
  list: EndpointLister = listEndpointHosts,
): Promise<string> {
  const { suffixes, configured } = RECORDED_SERVICE[service];
  const h = endpointHost(value);
  if (h && envHosts(configured()).includes(h)) return h;
  requireServiceHost(suffixes(), value);
  if (service !== 'eventgrid') {
    await confirmEndpoint(service, h, list);
    return h;
  }
  // A topic and a domain share a suffix and are listed separately.
  try {
    await confirmEndpoint('eventgrid', h, list);
  } catch (topic) {
    try {
      await confirmEndpoint('eventgrid-domain', h, list);
    } catch (domain) {
      throw topic instanceof EndpointRefusedError && topic.status === 503 ? topic : domain;
    }
  }
  return h;
}

/**
 * The Databricks workspace host to connect to, or {@link EndpointRefusedError}.
 * `registering` is for a tenant admin adding the workspace: it checks the
 * suffix only, and the caller has checked the admin role.
 */
export async function admitDatabricksHost(
  host: string,
  opts: { registering?: boolean } = {},
  list: EndpointLister = listEndpointHosts,
): Promise<string> {
  const h = endpointHost(host);
  if (!h) throw new EndpointRefusedError('The Databricks workspace host is not a valid host name.', 400);
  if (envHosts(process.env.LOOM_DATABRICKS_HOSTNAMES, process.env.LOOM_DATABRICKS_HOSTNAME).includes(h)) return h;
  if (!under(h, databricksSuffix())) {
    throw new EndpointRefusedError(
      `'${h}' is not an Azure Databricks workspace in this cloud (*.${databricksSuffix()}), so Loom does not sign in to it.`,
    );
  }
  if (!opts.registering) await confirmEndpoint('databricks', h, list);
  return h;
}

/**
 * Loom's own cluster; `kusto-client.ts` uses the same value.
 *
 * Unset means there is no cluster. The answer is then a name under the reserved
 * `.invalid` domain, which nobody can register. ADX names are globally unique
 * and free to claim, so a fixed default could send queries and tokens to a
 * cluster that belongs to someone else.
 */
export function loomKustoClusterUri(): string {
  return process.env.LOOM_KUSTO_CLUSTER_URI || 'https://adx-not-configured.invalid';
}

/** Does this address name Loom's own cluster? */
export function isLoomKustoCluster(clusterUri: string): boolean {
  const h = endpointHost(clusterUri);
  return !!h && h === endpointHost(loomKustoClusterUri());
}

/** The `https://host` origin of the cluster to connect to, or {@link EndpointRefusedError}. */
export async function admitKustoCluster(clusterUri: string, list: EndpointLister = listEndpointHosts): Promise<string> {
  const h = endpointHost(clusterUri);
  if (!h) throw new EndpointRefusedError('The Azure Data Explorer cluster URI is not a valid https address.', 400);
  if (!isLoomKustoCluster(h)) {
    if (!under(h, kustoSuffix())) {
      throw new EndpointRefusedError(
        `'${h}' is not an Azure Data Explorer cluster in this cloud (*.${kustoSuffix()}), so Loom does not sign in to it.`,
      );
    }
    await confirmEndpoint('kusto', h, list);
  }
  return `https://${h}`;
}

/** The deployment's own lake accounts, from its configured container URLs. */
function lakeAccounts(): string[] {
  return LAKE_URL_ENV.map((k) => storageAccountOf(endpointHost(process.env[k]))).filter(Boolean);
}

/** True for a storage account of the deployment's own lake. */
export const isLakeAccount = (account: string): boolean => lakeAccounts().includes(account.trim().toLowerCase());

/** The storage account name to connect to, or {@link EndpointRefusedError}. */
export async function admitStorageAccount(account: string, list: EndpointLister = listEndpointHosts): Promise<string> {
  const name = account.trim().toLowerCase();
  if (!isStorageAccountName(name)) throw new EndpointRefusedError('The storage account name is not valid.', 400);
  if (!lakeAccounts().includes(name)) await confirmEndpoint('storage', name, list);
  return name;
}
