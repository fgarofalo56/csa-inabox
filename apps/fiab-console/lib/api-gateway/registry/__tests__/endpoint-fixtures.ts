/** Shared doubles for the endpoint registry + readiness tests (W2-3). */
import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import type { ApiplaneAuditRecord } from '../../types';
import type { EndpointDeps, ModelEndpointDoc, ObservedModelDeploymentDoc, PublicationRef } from '../endpoints';
import type { ArmPort } from '../preflight';
import type { GatewayDoc } from '../types';
import { fakeJwt, OID, SUB } from './arm-double';

export const ACCOUNT = `/subscriptions/${SUB}/resourceGroups/rg-ai/providers/Microsoft.CognitiveServices/accounts/aoai-east`;
export const PROJECT = `${ACCOUNT}/projects/proj-a`;
export const RG_SCOPE = `/subscriptions/${SUB}/resourceGroups/rg-ai`;
export const GW_PRINCIPAL = '7c0e2f9a-1d34-4c11-9b55-2a6d8e0f4a10';
export const OPENAI_USER = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd';
export const OWNER = '8e3af657-a8ff-443c-a75c-2fe8c4bcb635';
const roleDefId = (g: string) => `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${g}`;

export interface Reply { status: number; body: unknown }
export type Routes = Array<[match: string | RegExp, reply: Reply | ((url: string) => Reply)]>;

/** First matching route wins; an unmatched URL answers 404 so a missing stub is loud, not silent. */
export function routedArm(routes: Routes): ArmPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    armBase: () => 'https://management.azure.com',
    async getToken() { return fakeJwt({ oid: OID }); },
    async get(url) {
      calls.push(url);
      for (const [m, r] of routes) {
        if (typeof m === 'string' ? url.includes(m) : m.test(url)) return typeof r === 'function' ? r(url) : r;
      }
      return { status: 404, body: { error: { code: 'NotStubbed', message: url } } };
    },
  };
}

export const account = (over: Record<string, unknown> = {}, props: Record<string, unknown> = {}) => ({
  status: 200,
  body: {
    id: ACCOUNT, name: 'aoai-east', kind: 'OpenAI', tags: { env: 'dev' },
    properties: { endpoint: 'https://aoai-east.openai.azure.com/', publicNetworkAccess: 'Enabled', ...props }, ...over,
  },
});

export const roleDef = (dataActions: string[], notDataActions: string[] = []) =>
  ({ status: 200, body: { properties: { permissions: [{ actions: [], dataActions, notDataActions }] } } });

export const assignment = (scope: string, role = OPENAI_USER, condition?: string) => ({
  properties: { roleDefinitionId: roleDefId(role), scope, principalId: GW_PRINCIPAL, ...(condition ? { condition } : {}) },
});

export const OPENAI_USER_ACTIONS = ['Microsoft.CognitiveServices/accounts/OpenAI/deployments/chat/completions/action'];

export interface ReadinessStub {
  assignments: unknown[];
  roleDataActions?: string[];
  denies?: unknown[] | 'fail';
}
export function readinessRoutes(s: ReadinessStub): Routes {
  return [
    ['/roleAssignments?', { status: 200, body: { value: s.assignments } }],
    ['/roleDefinitions/', roleDef(s.roleDataActions ?? OPENAI_USER_ACTIONS)],
    ['/denyAssignments?', s.denies === 'fail' ? { status: 403, body: {} } : { status: 200, body: { value: s.denies ?? [] } }],
  ];
}

export function makeDeps(arm: ArmPort, gateways: GatewayDoc[] = []): EndpointDeps & {
  repo: InMemoryApiplaneRepo<ModelEndpointDoc>;
  observed: InMemoryApiplaneRepo<ObservedModelDeploymentDoc>;
  pubs: InMemoryApiplaneRepo<PublicationRef>;
  audits: ApiplaneAuditRecord[];
} {
  const gw = new InMemoryApiplaneRepo<GatewayDoc>();
  for (const g of gateways) void gw.upsert(g);
  const pubs = new InMemoryApiplaneRepo<PublicationRef>();
  const audits: ApiplaneAuditRecord[] = [];
  return {
    repo: new InMemoryApiplaneRepo<ModelEndpointDoc>(),
    observed: new InMemoryApiplaneRepo<ObservedModelDeploymentDoc>(),
    publications: pubs, pubs, gateways: gw, arm, audits,
    writeAudit: async (r) => { audits.push(r); },
    cloud: () => 'AzureCloud',
    now: () => new Date('2026-12-19T00:00:00Z'),
  };
}

export const ACTOR = { tenantId: 'tenant-1', who: 'a@x', actorOid: 'admin-oid', capability: 'apiplane-admin' as const };
