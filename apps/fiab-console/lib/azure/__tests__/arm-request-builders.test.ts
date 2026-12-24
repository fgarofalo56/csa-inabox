/**
 * Each ARM URL builder that takes a caller-supplied name or id accepts exactly
 * one path segment per name. A refused value means zero requests, including
 * the Resource Graph lookup some clients make when a call fails; the positive
 * row proves the same call still reaches ARM at the exact URL.
 *
 * What breaks a refused row: interpolating the value without
 * `armScopeSegment` / `parseArmResourceId` / `apimPolicyPath`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: '00000000-0000-0000-0000-000000000001',
    LOOM_DLZ_RG: 'rg-dlz', LOOM_ADF_NAME: 'adf-default', LOOM_SYNAPSE_WORKSPACE: 'syn-a',
    LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_APIM_RG: 'rg-apim', LOOM_APIM_NAME: 'apim-a',
    LOOM_ALERT_RG: 'rg-alert', LOOM_LOG_ANALYTICS_RESOURCE_ID: '/subscriptions/s/resourceGroups/r/providers/Microsoft.OperationalInsights/workspaces/law',
  });
  for (const k of ['LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_ADF_SUB', 'LOOM_ADF_RG', 'LOOM_SYNAPSE_SUB', 'LOOM_SYNAPSE_RG', 'LOOM_APIM_SUB', 'LOOM_IOTHUB_SUB', 'LOOM_IOTHUB_RG']) delete process.env[k];
});
vi.mock('@azure/identity', () => {
  class C { getToken = async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }); }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => ({ token: 't' }); } }));

import * as adf from '../adf-client';
import { remediateRecommendation } from '../defender-client';
import { withFactoryOverride } from '../adf-factory-context';
import * as syn from '../synapse-dev-client';
import * as eh from '../eventhubs-client';
import * as iot from '../iothub-client';
import * as apim from '../apim-client';
import * as mon from '../monitor-client';
import * as pool from '../synapse-pool-arm';
import * as fabric from '../fabric-client';
import { apimPolicyPath, parseArmResourceId } from '../arm-scope-segment';

const SUB = '00000000-0000-0000-0000-000000000001';
const ARM = 'https://management.azure.com';
const RID = `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.Kusto/clusters/adx1`;
const CAP = `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.Fabric/capacities/cap1`;
const AG = `/subscriptions/${SUB}/resourceGroups/rg-alert/providers/Microsoft.Insights/actionGroups/Ops team`;

const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{"properties":{}}', { status: 200 }));
beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); });
afterEach(() => vi.unstubAllGlobals());
const urls = () => fetchMock.mock.calls.map((c) => `${(c[1]?.method ?? 'GET')} ${String(c[0]).split('?')[0]}`);

/** One value per rule; each is refused wherever a single name is expected. */
const BAD = ['..', '.', 'a/b', 'a?b', 'a#b', 'a\\b', '%2e%2e', 'a%2fb', '%252e', '%252%65', '%25%32%65', '%25%35%63'];

const NAMES: [string, (v: string) => Promise<unknown>][] = [
  ['ADF factory name', (v) => withFactoryOverride({ factoryName: v }, () => adf.listPipelines())],
  ['mounted factory subscription', (v) => adf.getMountedFactory({ subscriptionId: v, resourceGroup: 'rg', factoryName: 'f' })],
  ['mounted factory resource group', (v) => adf.listMountedFactoryPipelines({ subscriptionId: SUB, resourceGroup: v, factoryName: 'f' })],
  ['mounted factory name', (v) => adf.runMountedFactoryPipeline({ subscriptionId: SUB, resourceGroup: 'rg', factoryName: v }, 'p')],
  ['ADF resource group', (v) => withFactoryOverride({ resourceGroup: v }, () => adf.deletePipeline('p'))],
  ['ADF subscription', (v) => withFactoryOverride({ subscriptionId: v }, () => adf.upsertPipeline('p', { name: 'p', properties: {} }))],
  ['Spark pool PUT', (v) => syn.upsertSparkPool(v, {})],
  ['Spark pool GET', (v) => syn.getSparkPool(v)],
  ['Spark pool DELETE', (v) => syn.deleteSparkPool(v)],
  ['Spark pool auto-pause', (v) => syn.setSparkPoolAutoPause(v, { enabled: false })],
  ['Spark pool scale', (v) => syn.scaleSparkPool(v, { nodeCount: 3 })],
  ['Spark pool config', (v) => syn.updateBigDataPool(v, { nodeCount: 3 })],
  ['Event Hubs namespace', (v) => eh.ensureNamespace({ subscriptionId: SUB, resourceGroup: 'rg', namespace: v }, { location: 'eastus' })],
  ['Event Hubs subscription', (v) => eh.ensureEventHub({ subscriptionId: v, resourceGroup: 'rg', namespace: 'n' }, { name: 'e' })],
  ['Event Hubs resource group', (v) => eh.ensureEventHub({ subscriptionId: SUB, resourceGroup: v, namespace: 'n' }, { name: 'e' })],
  ['IoT hub subscription', (v) => iot.ensureIoTHubConsumerGroup('h', 'cg', { subscriptionId: v })],
  ['IoT hub name', (v) => iot.ensureIoTHubConsumerGroup(v, 'cg')],
  ['IoT consumer group', (v) => iot.ensureIoTHubConsumerGroup('h', v)],
  ['restore point', (v) => pool.deleteRestorePoint(v)],
  ['restore target pool', (v) => pool.restoreToNewPool(v, '2026-01-01T00:00:00Z')],
  ['APIM policy api', (v) => apim.upsertPolicy(`apis/${v}`, '<policies/>')],
  ['diagnostics resource', (v) => mon.enableDiagnostics(RID.replace('adx1', v))],
  ['metrics resource', (v) => mon.fetchMetrics({ resourceId: RID.replace('adx1', v), metricNames: ['CPU'] })],
  ['remediation resource', (v) => remediateRecommendation({ policyDefinitionId: '/p', resourceId: RID.replace('adx1', v) })],
  ['capacity', (v) => fabric.updateCapacitySku(CAP.replace('cap1', v), 'F8')],
  ['action group resource group', (v) => mon.sendActionGroupTestNotification(AG.replace('rg-alert', v))],
  ['action group name', (v) => mon.sendActionGroupTestNotification(AG.replace('Ops team', v))],
];

describe('a value that is not one path segment sends nothing', () => {
  for (const [label, run] of NAMES) {
    it.each(BAD)(`${label}: %s`, async (v) => {
      await expect((async () => run(v))()).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
  // These names are percent-encoded by the client, so the transport check is
  // what refuses them. `a/b` is one such value (it becomes `a%2Fb`).
  for (const [label, run] of [
    ['ADF pipeline DELETE', (v: string) => adf.deletePipeline(v)],
    ['ADF dataset DELETE', (v: string) => adf.deleteDataset(v)],
    ['ADF integration runtime DELETE', (v: string) => adf.deleteIntegrationRuntime(v)],
    ['Synapse integration runtime DELETE', (v: string) => syn.deleteSynapseIr(v)],
    ['event hub PUT', (v: string) => eh.ensureEventHub({ subscriptionId: SUB, resourceGroup: 'rg', namespace: 'n' }, { name: v })],
  ] as [string, (v: string) => Promise<unknown>][]) {
    it.each(['..', '.', 'a/b', 'a\\b', '%2e%2e'])(`${label}: %s`, async (v) => {
      await expect((async () => run(v))()).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }
});

describe('the ordinary call still reaches its exact URL', () => {
  const DF = `${ARM}/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.DataFactory/factories`;
  const SY = `${ARM}/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.Synapse/workspaces/syn-a`;
  it.each<[string, () => Promise<unknown>, string]>([
    ['default factory', () => adf.deletePipeline('p 1'), `DELETE ${DF}/adf-default/pipelines/p%201`],
    ['selected factory', () => withFactoryOverride({ factoryName: 'adf-b', resourceGroup: 'rg_(b).1' }, () => adf.deletePipeline('p')),
      `DELETE ${DF.replace('rg-dlz', 'rg_(b).1')}/adf-b/pipelines/p`],
    ['Spark pool', () => syn.upsertSparkPool('pool1', {}), `PUT ${SY}/bigDataPools/pool1`],
    ['consumer group', () => iot.ensureIoTHubConsumerGroup('h', 'cg'), `PUT ${ARM}/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.Devices/IotHubs/h/eventHubEndpoints/events/ConsumerGroups/cg`],
    ['APIM operation policy', () => apim.upsertPolicy('apis/a%3Brev%3D2/operations/get-x', '<policies/>'),
      `PUT ${ARM}/subscriptions/${SUB}/resourceGroups/rg-apim/providers/Microsoft.ApiManagement/service/apim-a/apis/a%3Brev%3D2/operations/get-x/policies/policy`],
    ['diagnostics', () => mon.enableDiagnostics(RID), `PUT ${ARM}${RID}/providers/microsoft.insights/diagnosticSettings/diag-loom-stdz`],
    ['metrics', () => mon.fetchMetrics({ resourceId: RID, metricNames: ['CPU'] }), `GET ${ARM}${RID}/providers/microsoft.insights/metrics`],
    ['capacity', () => fabric.updateCapacitySku(CAP, 'F8'), `PATCH ${ARM}${CAP}`],
    ['restore point', () => pool.deleteRestorePoint('133900000000000000'), `DELETE ${SY}/sqlPools/pool1/restorePoints/133900000000000000`],
  ])('%s', async (_l, run, want) => {
    await run();
    expect(urls().at(-1)).toBe(want);
  });
  it('action group test: reads the group, then posts to it (a name with a space)', async () => {
    await mon.sendActionGroupTestNotification(AG);
    const g = `${ARM}${AG.replaceAll(' ', '%20')}`;
    expect(urls()).toEqual([`GET ${g}`, `POST ${g}/createNotifications`]);
  });
});

describe('whole-id and policy-scope parsing', () => {
  it.each([
    '', 'service/x', 'apis', 'apis/', 'apis/a/operations', 'apis/a/schemas/b', 'products/a/apis/b',
    'subscriptions/a', '../../x', 'apis/a/../b', 'apis/%2e%2e', 'apis/%zz', '/apis/a',
  ].filter(Boolean))('refuses the policy scope %s', (s) => {
    expect(() => apimPolicyPath(s)).toThrow();
  });
  it.each([['service', '/policies/policy'], ['', '/policies/policy'], ['apis/a', '/apis/a/policies/policy'], ['products/p', '/products/p/policies/policy']])(
    'maps the policy scope "%s"', (s, want) => { expect(apimPolicyPath(s)).toBe(want); });

  it.each([
    '/subscriptions/s', '/subscriptions/s/resourceGroups/r', 'subscriptions/s/resourceGroups/r/providers/N.S/t/n',
    '/subscriptions/s/resourceGroups/r/providers/N.S/t', '/subscriptions//resourceGroups/r/providers/N.S/t/n',
    '/subscriptions/s/resourceGroups/r/providers/N.S/t/n/', `${CAP}?x=1`,
  ])('refuses the resource id %s', (id) => { expect(() => parseArmResourceId(id, 'id')).toThrow(); });
  it('reads the type, child types included, and enforces the allowed ones', () => {
    expect(parseArmResourceId('/subscriptions/s/resourcegroups/r/providers/Microsoft.Synapse/workspaces/w/sqlPools/p', 'id'))
      .toMatchObject({ subscriptionId: 's', resourceGroup: 'r', type: 'microsoft.synapse/workspaces/sqlpools' });
    expect(() => parseArmResourceId(RID, 'id', ['microsoft.fabric/capacities'])).toThrow(/type is not one of/);
  });
  it('a capacity change is limited to capacity types', async () => {
    await expect(fabric.updateCapacitySku(RID, 'F8')).rejects.toThrow(/type is not one of/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
