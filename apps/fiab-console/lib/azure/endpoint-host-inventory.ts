/**
 * The data-plane hosts Azure Resource Manager reports for one subscription:
 * Databricks workspaces, Azure Data Explorer clusters, storage accounts, Service
 * Bus and Event Hubs namespaces, Event Grid topics and domains, and Foundry
 * accounts.
 * `endpoint-host-policy.ts` compares a requested host with this list.
 */
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { isSameOrigin } from '@/lib/util/same-origin-url';
import { armBase, armScope } from './cloud-endpoints';

export type EndpointKind =
  | 'databricks' | 'kusto' | 'storage' | 'servicebus' | 'eventhubs' | 'eventgrid' | 'eventgrid-domain' | 'foundry';

export interface EndpointListing {
  /** Hosts or endpoint URLs, as ARM returned them. */
  hosts: string[];
  /** Why the list may be missing hosts; empty when every page was read. */
  incomplete: string;
}

const MAX_PAGES = 50;

const TYPES: Record<EndpointKind, { path: string; api: string; hosts: (p: Record<string, any>) => unknown[] }> = {
  databricks: { path: 'Microsoft.Databricks/workspaces', api: '2024-05-01', hosts: (p) => [p.workspaceUrl] },
  kusto: { path: 'Microsoft.Kusto/clusters', api: '2023-08-15', hosts: (p) => [p.uri] },
  storage: {
    path: 'Microsoft.Storage/storageAccounts',
    api: '2023-05-01',
    hosts: (p) => [p.primaryEndpoints?.blob, p.primaryEndpoints?.dfs],
  },
  // An Azure Relay namespace has the same host suffix and its own type, so it is not listed.
  servicebus: { path: 'Microsoft.ServiceBus/namespaces', api: '2021-11-01', hosts: (p) => [p.serviceBusEndpoint] },
  eventhubs: { path: 'Microsoft.EventHub/namespaces', api: '2024-01-01', hosts: (p) => [p.serviceBusEndpoint] },
  eventgrid: { path: 'Microsoft.EventGrid/topics', api: '2022-06-15', hosts: (p) => [p.endpoint] },
  'eventgrid-domain': { path: 'Microsoft.EventGrid/domains', api: '2022-06-15', hosts: (p) => [p.endpoint] },
  foundry: {
    path: 'Microsoft.CognitiveServices/accounts',
    api: '2023-05-01',
    hosts: (p) => [p.endpoint, ...Object.values(p.endpoints ?? {})],
  },
};

/** Every host of one kind in the subscription. A failure is reported in `incomplete`, never as an empty list. */
export async function listEndpointHosts(kind: EndpointKind, subscriptionId: string): Promise<EndpointListing> {
  const type = TYPES[kind];
  const hosts: string[] = [];
  const token = await uamiArmCredential().getToken(armScope());
  if (!token?.token) return { hosts, incomplete: 'no Azure Resource Manager token was issued' };
  const base = armBase();
  let url: string | undefined =
    `${base}/subscriptions/${encodeURIComponent(subscriptionId)}/providers/${type.path}?api-version=${type.api}`;
  for (let page = 0; url; page += 1) {
    if (page >= MAX_PAGES) return { hosts, incomplete: `the ${type.path} listing was cut short` };
    // A next page is followed only on the ARM host the first page came from.
    if (!isSameOrigin(url, base)) return { hosts, incomplete: `the ${type.path} listing continued on another host` };
    const res: Response = await armCountedFetch(url, {
      headers: { authorization: `Bearer ${token.token}`, accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return { hosts, incomplete: `listing ${type.path} returned HTTP ${res.status}` };
    const json = (await res.json()) as { value?: Array<{ properties?: Record<string, any> }>; nextLink?: string };
    for (const row of json.value ?? []) {
      for (const h of type.hosts(row.properties ?? {})) if (typeof h === 'string' && h) hosts.push(h);
    }
    url = json.nextLink || undefined;
  }
  return { hosts, incomplete: '' };
}
