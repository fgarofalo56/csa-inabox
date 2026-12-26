/**
 * The Fabric path rule, and that both Fabric clients apply it before a token.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What the calls send. Whose account they may use: `lib/api/__tests__/service-account-rules.test.ts`. */
vi.mock('@/lib/auth/own-account', async (actual) => ({
  ...(await actual<typeof import('@/lib/auth/own-account')>()),
  ownAccountOnly: () => false, sharedModelProblem: () => null, sharedModelReadProblem: () => null,
}));

const h = vi.hoisted(() => ({ tokens: 0, urls: [] as string[],
  rows: {
    items: { upsert: async (d: any) => ({ resource: d }), create: async (d: any) => ({ resource: d }), query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: { id: 'r' } }), delete: async () => undefined }),
  },
}));
vi.mock('@/lib/azure/cosmos-client', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/cosmos-client')),
  workspaceRolesContainer: async () => h.rows,
  itemPermissionsContainer: async () => h.rows,
}));
vi.mock('@azure/identity', () => {
  class Cred { async getToken() { h.tokens += 1; return { token: 'T', expiresOnTimestamp: Date.now() + 3_600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});

import { fabricPathProblem } from '../fabric-path';
import {
  deleteFabricSqlDatabase, deleteOneLakeShortcut, getDeploymentPipeline, getFabricItem, getFabricSqlDatabaseConnection,
  getWorkspaceGitStatus, getOperationState,
} from '../fabric-client';
import { addWorkspaceRoleAssignment, getWorkspaceLineage, listWorkspaceItems } from '../onelake-catalog-client';
import { applyTmslViaFabric, updateFabricSemanticModelTmsl } from '../aas-client';
import { deleteActivator, triggerRule } from '../activator-client';
import { grantItemPermission } from '../item-permissions-client';
import { addWorkspaceRole, removeWorkspaceRole } from '../workspace-roles-client';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
beforeEach(() => {
  h.tokens = 0; h.urls = [];
  vi.stubGlobal('fetch', async (u: unknown) => { h.urls.push(String(u)); return new Response('{"value":[]}', { status: 200 }); });
});

describe('fabricPathProblem', () => {
  it.each([
    '/workspaces', '/capacities', `/workspaces/${WS}`, `/workspaces/${WS}/items/${ID}`, `/workspaces/${WS}/items?type=Lakehouse`,
    `/workspaces/${WS}/git/status`, `/deploymentPipelines/${ID}/stages/${WS}/items`, `/deploymentPipelines/${ID}/deploy`,
    `/workspaces/${WS}/items/${ID}/shortcuts/Files%2Fraw%2F2026/daily.v2`,
  ])('accepts %s', (path) => { expect(fabricPathProblem(path)).toBeNull(); });

  // Each names a value that passes when one part of the rule is dropped.
  it.each([
    ['a dot segment', `/workspaces/${WS}/items/${ID}/shortcuts/Files/..`],
    ['a dot segment inside a folder', `/workspaces/${WS}/items/${ID}/shortcuts/Files%2F..%2Fx/s1`],
    ['a dot segment, encoded once more', `/workspaces/${WS}/items/${ID}/shortcuts/Files/%252e%252e`],
    ['a separator', `/workspaces/${WS}/items/${ID}/shortcuts/Files/a%2Fb`],
    ['a backslash', `/workspaces/${WS}/items/${ID}/shortcuts/Files/a%5Cb`],
    ['an empty segment', `/workspaces/${WS}/items/${ID}/shortcuts/Files/`],
    ['a broken escape', '/capacities/%zz'],
    ['a workspace id that is not a GUID', '/workspaces/ws1/items'],
    ['an item id that is not a GUID', `/workspaces/${WS}/items/db1`],
    ['a stage id that is not a GUID', `/deploymentPipelines/${ID}/stages/s1/items`],
  ])('refuses %s', (_l, path) => { expect(fabricPathProblem(path)).not.toBeNull(); });
});

describe('the Fabric clients', () => {
  // Breaks if a client asks for its token before the rule, or does not apply it.
  it.each<[string, () => Promise<unknown>]>([
    ['getFabricItem', () => getFabricItem(WS, '..')],
    ['getFabricSqlDatabaseConnection', () => getFabricSqlDatabaseConnection(WS, '..')],
    ['deleteFabricSqlDatabase', () => deleteFabricSqlDatabase(WS, '.')],
    ['deleteOneLakeShortcut', () => deleteOneLakeShortcut(WS, ID, '../..', 's')],
    ['getDeploymentPipeline', () => getDeploymentPipeline('..')],
    ['getWorkspaceGitStatus', () => getWorkspaceGitStatus('..')],
    ['getOperationState, by id', () => getOperationState('..')],
    ['getOperationState', () => getOperationState('/operations/../workspaces')],
    ['listWorkspaceItems', () => listWorkspaceItems('..')],
    ['addWorkspaceRoleAssignment', () => addWorkspaceRoleAssignment('..', { principal: { id: ID, type: 'User' }, role: 'Viewer' })],
    ['deleteActivator', () => deleteActivator(WS, '..')],
    ['triggerRule', () => triggerRule(WS, ID, '..')],
    ['applyTmslViaFabric', () => applyTmslViaFabric(WS, '..', '{}', 'm', [])],
  ])('%s refuses with 400 and sends nothing', async (_n, go) => {
    await expect(go()).rejects.toMatchObject({ status: 400 });
    expect(h.tokens).toBe(0);
    expect(h.urls).toEqual([]);
  });

  // Breaks if the path is not checked, or only after the token. The second call proves a good id is sent.
  it('updateFabricSemanticModelTmsl reports a refused id and sends nothing', async () => {
    expect(await updateFabricSemanticModelTmsl(WS, '..', '{}')).toMatchObject({ ok: false, error: expect.stringContaining('Fabric') });
    expect(h.tokens).toBe(0);
    expect(h.urls).toEqual([]);
    expect(await updateFabricSemanticModelTmsl(WS, ID, '{}')).toEqual({ ok: true });
    expect(h.urls.map((u) => new URL(u).pathname)).toEqual([`/v1/workspaces/${WS}/semanticModels/${ID}/updateDefinition`]);
  });

  // These report the outcome beside the Azure grant. Each breaks if its path is not checked.
  it('report a refused id of a role or a share, and send Fabric nothing', async () => {
    vi.stubEnv('LOOM_WORKSPACE_ROLES_FABRIC', '1');
    vi.stubEnv('LOOM_FABRIC_PERMISSIONS_ENABLED', 'true');
    const fabric = () => h.urls.map((u) => new URL(u)).filter((u) => u.hostname === 'api.fabric.microsoft.com').map((u) => u.pathname);
    const role = (ws: string) => addWorkspaceRole(
      { workspaceId: 'w', principalId: ID, principalType: 'User', displayName: 'u', role: 'Viewer', addedBy: 'a' } as any, ws);
    const share = (item: string) => grantItemPermission({
      itemId: 'i', itemType: 'report', workspaceId: 'w', tenantId: 't', principalId: ID, principalType: 'user',
      permissionTypes: ['Read'], grantedBy: 'a', fabricWorkspaceId: WS, fabricItemId: item,
    } as any);
    expect(JSON.stringify(await role(`${WS}/../${ID}`))).toContain('A Fabric id');
    expect(JSON.stringify(await removeWorkspaceRole('w', '..', WS))).toContain('A Fabric id');
    expect(JSON.stringify(await share('..'))).toContain('A Fabric id');
    expect(fabric()).toEqual([]);
    await role(WS); await removeWorkspaceRole('w', ID, WS); await share(ID);
    expect(fabric()).toEqual([
      `/v1/workspaces/${WS}/roleAssignments`, `/v1/workspaces/${WS}/roleAssignments/${ID}`, `/v1/workspaces/${WS}/items/${ID}/users`,
    ]);
    vi.unstubAllEnvs();
  });

  it('send a valid path as it is', async () => {
    await deleteOneLakeShortcut(WS, ID, 'Files/raw', 's1');
    await getOperationState(`/operations/${ID}`);
    expect(h.urls.map((u) => new URL(u).pathname)).toEqual([
      `/v1/workspaces/${WS}/items/${ID}/shortcuts/Files%2Fraw/s1`, `/v1/operations/${ID}`,
    ]);
  });

  // Breaks if the scan calls, which carry a scan id, are held to the workspace rule.
  it('still run the admin lineage scan', async () => {
    await getWorkspaceLineage(WS).catch(() => undefined);
    expect(h.urls[0]).toContain('/admin/workspaces/getInfo');
  });
});
