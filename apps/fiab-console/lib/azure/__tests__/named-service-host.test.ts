/**
 * Service addresses that an item or a workspace records (`requireServiceHost`,
 * `admitServiceEndpoint`) and the callers that send a Console token there.
 * "Refused" is read as zero token requests and zero fetches.
 *
 * What breaks these: a suffix compared without its dot, one cloud's suffix used
 * in the other, a name under the right suffix accepted with no listing behind
 * it, or the token requested before the check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  token: vi.fn(async () => ({ token: 't' })), net: vi.fn(), list: vi.fn(), attached: [] as any[], config: null as any,
}));
vi.mock('@azure/identity', () => {
  class Cred { getToken = h.token; }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred, ClientSecretCredential: Cred };
});
vi.mock('@/lib/azure/fetch-with-timeout', () => ({ fetchWithTimeout: h.net }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: h.list }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'user', tid: 't1' } }) }));
vi.mock('@/lib/azure/copilot-config-store', () => ({ loadTenantCopilotConfig: async (id: string) => (id === 'user' ? h.config : null) }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  attachedServicesContainer: async () => ({ items: { query: (q: any) => ({ fetchAll: async () => ({
    resources: h.attached.filter((r) => q.parameters.some((p: any) => p.name === '@k' && p.value === r.kind)),
  }) }) } }),
}));

import { sendEventGrid, sendServiceBus } from '@/lib/activation/destinations';
import { writeToDataverse } from '@/lib/activation/dataverse-sink';
import { requireServiceHost, resetEndpointCache } from '../endpoint-host-policy';
import {
  dataverseSuffixes, eventGridSuffixes, foundryProjectSuffixes, parseAasServer, serviceBusSuffix,
} from '../cloud-endpoints';
import { readEventHubsDataConfig, sendEvents } from '../eventhubs-data-client';
import { listAgents } from '../foundry-agent-client';

const rows = [{ dedupId: 'd', key: 'k', op: 'upsert', data: {} }] as any;
const deps = { getToken: async () => (await h.token()).token };
const ENV = ['LOOM_CLOUD', 'LOOM_SUBSCRIPTION_ID', 'LOOM_FOUNDRY_PROJECT_ENDPOINT', 'LOOM_SERVICEBUS_NAMESPACE', 'LOOM_EVENTHUB_NAMESPACE', 'LOOM_EVENTGRID_TOPIC_ENDPOINT'];
/** What Azure Resource Manager lists, by the kind that was asked for. */
const LISTED: Record<string, string[]> = {
  servicebus: ['https://ns.servicebus.windows.net:443/'],
  eventhubs: ['https://spill1.servicebus.windows.net:443/'],
  eventgrid: ['https://t.eastus-1.eventgrid.azure.net/api/events'],
  'eventgrid-domain': ['https://dom.eastus-1.eventgrid.azure.net/api/events'],
  foundry: ['https://acct.cognitiveservices.azure.com/', 'https://acct.services.ai.azure.com/'],
};
const nothingSent = () => {
  expect(h.token).not.toHaveBeenCalled();
  expect(h.net).not.toHaveBeenCalled();
};

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_SUBSCRIPTION_ID = 'sub';
  h.token.mockClear();
  h.list.mockReset().mockImplementation(async (kind: string) => ({ hosts: LISTED[kind], incomplete: '' }));
  h.attached = [];
  h.config = null;
  resetEndpointCache();
  h.net.mockReset().mockImplementation(async () => new Response('{"data":[],"value":[]}', { status: 200 }));
});
afterEach(() => { for (const k of ENV) delete process.env[k]; });

const SUFFIXES = {
  eventGrid: eventGridSuffixes, serviceBus: () => [serviceBusSuffix()], dataverse: dataverseSuffixes, foundryProject: foundryProjectSuffixes,
};
const CASES = [
  ['eventGrid', 't.eastus-1.eventgrid.azure.net', 't.usgovvirginia-1.eventgrid.azure.us', 'evileventgrid.azure.net'],
  ['serviceBus', 'ns.servicebus.windows.net', 'ns.servicebus.usgovcloudapi.net', 'evilservicebus.windows.net'],
  ['dataverse', 'org.crm4.dynamics.com', 'org.crm.microsoftdynamics.us', 'evildynamics.com'],
  ['foundryProject', 'acct.services.ai.azure.com', 'acct.services.ai.azure.us', 'evilservices.ai.azure.com'],
] as const;

describe('requireServiceHost', () => {
  it.each(CASES)('%s: accepts its own cloud only', (service, commercial, gov) => {
    expect(requireServiceHost(SUFFIXES[service](), `https://${commercial}/path`)).toBe(commercial);
    expect(() => requireServiceHost(SUFFIXES[service](), `https://${gov}/path`)).toThrow(/in this cloud/);
    process.env.LOOM_CLOUD = 'GCC-High';
    expect(requireServiceHost(SUFFIXES[service](), gov)).toBe(gov);
    expect(() => requireServiceHost(SUFFIXES[service](), commercial)).toThrow(/in this cloud/);
  });
  it.each(CASES)('%s: refuses look-alikes', (service, host, _gov, joined) => {
    for (const bad of [`${host}.example.com`, `https://${host}@example.com`, `http://${host}`, `https://${host}:8443`, 'https://example.com', joined, '']) {
      expect(() => requireServiceHost(SUFFIXES[service](), bad)).toThrow(/in this cloud/);
    }
  });
});

describe('callers', () => {
  const grid = (topicEndpoint: string) => sendEventGrid({ kind: 'event-grid', topicEndpoint }, rows, { itemId: 'i' }, deps);
  const bus = (namespace: string) => sendServiceBus({ kind: 'service-bus', namespace, entity: 'q' }, rows, { itemId: 'i' }, deps);
  const hub = (namespace: string) => sendEvents('hub', [{ body: { a: 1 } }] as any, { namespace });
  const agents = (projectEndpoint?: string) => listAgents('p', { projectEndpoint, projectId: 'p' });

  it('Event Grid: sends to a listed topic or domain, and nothing elsewhere', async () => {
    for (const bad of ['https://example.com/api/events', 'https://unlisted.eastus-1.eventgrid.azure.net/api/events']) {
      expect(await grid(bad)).toMatchObject({ errors: 1, firstError: expect.stringMatching(/event ?grid/i) });
    }
    nothingSent();
    expect((await grid(LISTED.eventgrid[0])).errors).toBe(0);
    expect((await grid(LISTED['eventgrid-domain'][0])).errors).toBe(0);
    expect(h.net).toHaveBeenCalledTimes(2);
  });
  it('Service Bus: sends to a listed namespace, and nothing elsewhere', async () => {
    // `unlisted` is a well-formed namespace name: a suffix check alone accepts it.
    for (const ns of ['unlisted', 'unlisted.servicebus.windows.net', 'example.com', 'example.com/x', 'ns#']) {
      expect(await bus(ns)).toMatchObject({ errors: 1, firstError: expect.stringMatching(/Service Bus namespace|servicebus/) });
    }
    nothingSent();
    expect((await bus('ns')).errors).toBe(0);
    expect(new URL(h.net.mock.calls[0][0]).host).toBe('ns.servicebus.windows.net');
  });
  // Breaks if the kinds share one listing: `spill1` is an Event Hubs namespace.
  it('Service Bus: a namespace of another type is not accepted', async () => {
    expect((await bus('spill1')).errors).toBe(1);
    nothingSent();
  });
  it('sends to the resource the environment names, with no lookup', async () => {
    process.env.LOOM_SERVICEBUS_NAMESPACE = 'mainbus';
    process.env.LOOM_EVENTGRID_TOPIC_ENDPOINT = 'https://main.eastus-1.eventgrid.azure.net/api/events';
    expect((await bus('mainbus')).errors).toBe(0);
    expect((await grid(process.env.LOOM_EVENTGRID_TOPIC_ENDPOINT)).errors).toBe(0);
    expect(h.list).not.toHaveBeenCalled();
  });
  it('says so when the listing fails, and sends nothing', async () => {
    h.list.mockResolvedValue({ hosts: [], incomplete: 'HTTP 403' });
    expect((await bus('ns')).firstError).toContain('could not confirm');
    expect((await grid(LISTED.eventgrid[0])).firstError).toContain('could not confirm');
    nothingSent();
  });
  // Breaks if the address an item saved is used: the write would go to the other organization.
  it('Dataverse: writes to the organization of the environment, whatever address the item saved', async () => {
    const write = (org: string, instanceUrl?: string) => writeToDataverse(
      { environmentId: 'e', entitySetName: 's', keyAttribute: 'k', instanceUrl }, [{ keyValue: 1, fields: {}, op: 'upsert' }],
      { ...deps, resolveInstanceUrl: async () => org });
    await expect(write('https://example.com')).rejects.toMatchObject({ status: 400 });
    nothingSent();
    expect((await write('https://org.crm.dynamics.com', 'https://other.crm.dynamics.com')).upserts).toBe(1);
    expect(new URL(h.net.mock.calls[0][0]).host).toBe('org.crm.dynamics.com');
  });
  it("Foundry: a workspace project endpoint is confirmed; the deployment endpoint is the operator's", async () => {
    for (const [bad, status] of [['https://example.com/api/projects/x', 400], ['https://unlisted.services.ai.azure.com/api/projects/x', 403]] as const) {
      await expect(agents(bad)).rejects.toMatchObject({ status, body: { code: 'endpoint_refused' } });
    }
    nothingSent();
    await agents('https://acct.services.ai.azure.com/api/projects/x');
    h.config = { foundryProjectEndpoint: 'https://saved.services.ai.azure.com/api/projects/x' };
    await agents(h.config.foundryProjectEndpoint);
    process.env.LOOM_FOUNDRY_PROJECT_ENDPOINT = 'https://foundry.internal.example/api/projects/x';
    await agents();
    expect(h.net.mock.calls.map((c) => new URL(c[0]).host))
      .toEqual(['acct.services.ai.azure.com', 'saved.services.ai.azure.com', 'foundry.internal.example']);
  });
  it('Event Hubs: sends to a listed or attached namespace, and nothing elsewhere', async () => {
    process.env.LOOM_EVENTHUB_NAMESPACE = 'mainhub';
    await expect(hub('unlisted')).rejects.toMatchObject({ status: 403 });
    nothingSent();
    h.attached = [{ kind: 'eventhubs', armResourceId: '/subscriptions/s/resourceGroups/r/providers/Microsoft.EventHub/namespaces/byo' }];
    resetEndpointCache();
    for (const ns of ['mainhub', 'spill1', 'byo']) await hub(ns);
    expect(h.net.mock.calls.map((c) => new URL(c[0]).host.split('.')[0])).toEqual(['mainhub', 'spill1', 'byo']);
  });
  it('Event Hubs: a recorded namespace is a namespace host of this cloud', () => {
    expect(readEventHubsDataConfig('spill1').fullyQualifiedNamespace).toBe('spill1.servicebus.windows.net');
    expect(readEventHubsDataConfig('spill1.servicebus.windows.net').fullyQualifiedNamespace).toBe('spill1.servicebus.windows.net');
    for (const bad of ['example.com', 'example.com/.servicebus.windows.net', 'example.com#', 'localhost/', 'a.servicebus.windows.net@example.com']) {
      expect(() => readEventHubsDataConfig(bad)).toThrow(/not an Event Hubs namespace/);
    }
  });
  // Breaks if the region goes back to "anything but a dot": it becomes the host label.
  it('Analysis Services: the region is one plain label', () => {
    expect(parseAasServer('asazure://eastus2.asazure.windows.net/srv')).toEqual({ region: 'eastus2', serverName: 'srv' });
    for (const bad of ['asazure://localhost#.asazure.windows.net/srv', 'asazure://3232235777?.asazure.windows.net/srv', 'srv.localhost/.asazure.windows.net']) {
      expect(parseAasServer(bad)).toBeNull();
    }
  });
});
