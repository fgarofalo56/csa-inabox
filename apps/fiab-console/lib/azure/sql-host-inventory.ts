/**
 * The TDS hosts Azure Resource Manager reports for one subscription: logical SQL
 * servers, SQL managed instances and Synapse workspaces (dedicated + serverless
 * endpoints). `sql-host-policy.ts` compares a requested host with this list.
 */
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { isSameOrigin } from '@/lib/util/same-origin-url';
import { armBase, armScope } from './cloud-endpoints';

export interface SqlHostListing {
  hosts: string[];
  /** Why the list may be missing hosts; empty when every page of every type was read. */
  incomplete: string;
}

const MAX_PAGES = 50;

interface HostType {
  path: string;
  api: string;
  hosts: (properties: Record<string, any>) => unknown[];
}

const TYPES: HostType[] = [
  { path: 'Microsoft.Sql/servers', api: '2023-08-01-preview', hosts: (p) => [p.fullyQualifiedDomainName] },
  { path: 'Microsoft.Sql/managedInstances', api: '2023-08-01-preview', hosts: (p) => [p.fullyQualifiedDomainName] },
  {
    path: 'Microsoft.Synapse/workspaces',
    api: '2021-06-01',
    hosts: (p) => [p.connectivityEndpoints?.sql, p.connectivityEndpoints?.sqlOnDemand],
  },
];

async function listType(subscriptionId: string, type: HostType, token: string): Promise<SqlHostListing> {
  const base = armBase();
  const hosts: string[] = [];
  let url: string | undefined =
    `${base}/subscriptions/${encodeURIComponent(subscriptionId)}/providers/${type.path}?api-version=${type.api}`;
  for (let page = 0; url; page += 1) {
    if (page >= MAX_PAGES) return { hosts, incomplete: `the ${type.path} listing was cut short` };
    // A next page is followed only on the ARM host the first page came from.
    if (!isSameOrigin(url, base)) {
      return { hosts, incomplete: `the ${type.path} listing continued on another host` };
    }
    const res: Response = await armCountedFetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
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

const SYNAPSE_ID_RE =
  /^\/subscriptions\/[0-9a-z-]+\/resourceGroups\/[^/?#%]+\/providers\/Microsoft\.Synapse\/workspaces\/[0-9a-z-]+$/i;

/** The SQL endpoints of one Synapse workspace. A workspace that does not exist has none. */
export async function readSynapseHosts(resourceId: string): Promise<SqlHostListing> {
  if (!SYNAPSE_ID_RE.test(resourceId)) return { hosts: [], incomplete: 'its resource id is not a Synapse workspace id' };
  try {
    const token = await uamiArmCredential().getToken(armScope());
    if (!token?.token) return { hosts: [], incomplete: 'no Azure Resource Manager token was issued' };
    const res: Response = await armCountedFetch(`${armBase()}${resourceId}?api-version=2021-06-01`, {
      headers: { authorization: `Bearer ${token.token}`, accept: 'application/json' },
      cache: 'no-store',
    });
    if (res.status === 404) return { hosts: [], incomplete: '' };
    if (!res.ok) return { hosts: [], incomplete: `reading the workspace returned HTTP ${res.status}` };
    const e = ((await res.json()) as { properties?: Record<string, any> }).properties?.connectivityEndpoints;
    return { hosts: [e?.sql, e?.sqlOnDemand].filter((h): h is string => typeof h === 'string' && !!h), incomplete: '' };
  } catch (e) {
    return { hosts: [], incomplete: `reading the workspace failed (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** Every SQL host in the subscription. A failure is reported in `incomplete`, never as an empty list. */
export async function listSqlHosts(subscriptionId: string): Promise<SqlHostListing> {
  const token = await uamiArmCredential().getToken(armScope());
  if (!token?.token) return { hosts: [], incomplete: 'no Azure Resource Manager token was issued' };
  const parts = await Promise.all(
    TYPES.map((t) =>
      listType(subscriptionId, t, token.token).catch((e): SqlHostListing => ({
        hosts: [],
        incomplete: `listing ${t.path} failed (${e instanceof Error ? e.message : String(e)})`,
      })),
    ),
  );
  return {
    hosts: parts.flatMap((p) => p.hosts),
    incomplete: parts.map((p) => p.incomplete).filter(Boolean).join('; '),
  };
}
