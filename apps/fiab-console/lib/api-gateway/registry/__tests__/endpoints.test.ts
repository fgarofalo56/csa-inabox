/**
 * W2-3 endpoint registry.
 *
 * Value that breaks each assertion:
 *  - host refusal: a record created for example.com, evilopenai.azure.com or the bare suffix.
 *  - project -> account: a stored accountScope still ending in /projects/proj-a.
 *  - overlap: a second doc (2 endpoints) after registering a project of a registered account.
 *  - sweep: a failed deployment read that deletes stored deployments (count drops to 0), or a complete
 *    read that leaves a removed deployment behind (count stays 2).
 *  - removal guard: delete succeeds while an applied publication names the endpoint.
 */
import { describe, expect, it } from 'vitest';
import {
  endpointId, isAiHost, parseAccountResourceId, refreshDeployments, registerEndpoint, removeEndpoint,
  scanEndpointCandidates, listObservedDeployments,
} from '../endpoints';
import { ACCOUNT, ACTOR, PROJECT, account, makeDeps, routedArm } from './endpoint-fixtures';
import { SUB } from './arm-double';

const DEPLOYMENTS = (names: string[]) => ({
  status: 200,
  body: { value: names.map((n) => ({ name: n, sku: { name: 'Standard' }, properties: { model: { name: 'gpt-4o', version: '2024-08-06', format: 'OpenAI' } } })) },
});

describe('isAiHost', () => {
  it('accepts the three AI host families in both clouds and refuses everything else', () => {
    for (const h of ['a.openai.azure.com', 'a.cognitiveservices.azure.com', 'a.services.ai.azure.com', 'a.openai.azure.us']) {
      expect(isAiHost(h), h).toBe(true);
    }
    // each of these breaks a loosened suffix check (endsWith without the label dot, or a substring test)
    for (const h of ['example.com', 'evilopenai.azure.com', 'openai.azure.com', 'a.b.openai.azure.com', 'openai.azure.com.evil.io', '']) {
      expect(isAiHost(h), h).toBe(false);
    }
  });
});

describe('parseAccountResourceId', () => {
  it('maps a project id to its account scope and keeps the project', () => {
    const p = parseAccountResourceId(PROJECT);
    expect(p?.accountScope).toBe(ACCOUNT);
    expect(p?.projectScope).toBe(PROJECT);
    expect(parseAccountResourceId(ACCOUNT)?.project).toBeUndefined();
  });
  it('refuses another provider, extra segments and non-strings', () => {
    expect(parseAccountResourceId(`/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/x`)).toBeNull();
    expect(parseAccountResourceId(`${ACCOUNT}/deployments/d1`)).toBeNull();
    expect(parseAccountResourceId(42)).toBeNull();
  });
});

describe('registerEndpoint', () => {
  const okArm = () => routedArm([['/deployments?', DEPLOYMENTS(['gpt-4o', 'embed'])], [`${ACCOUNT}?`, account()]]);

  it('registers by project id as the account, reads deployments, audits, and writes nothing to Azure (GET only)', async () => {
    const arm = okArm();
    const d = makeDeps(arm);
    const r = await registerEndpoint(d, ACTOR, { resourceId: PROJECT, displayName: 'East' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.accountScope).toBe(ACCOUNT);
    expect(r.data.projectScope).toBe(PROJECT);
    expect(r.data.id).toBe(endpointId(ACCOUNT));
    expect(r.data.lastDeploymentSync).toMatchObject({ ok: true, count: 2 });
    expect((await listObservedDeployments(d, 'tenant-1', r.data.id)).map((x) => x.name)).toEqual(['embed', 'gpt-4o']);
    expect(d.audits).toHaveLength(1);
    expect(arm.calls.every((u) => u.includes('api-version=2024-10-01'))).toBe(true);
  });

  it('refuses a second registration of the same account (project of a registered account overlaps)', async () => {
    const d = makeDeps(okArm());
    await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    const again = await registerEndpoint(d, ACTOR, { resourceId: PROJECT });
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.status).toBe(409);
    expect(again.code).toBe('already_registered');
    expect(await d.repo.list('tenant-1')).toHaveLength(1);
  });

  it('refuses an account whose endpoint host is outside the AI host families: no record', async () => {
    const d = makeDeps(routedArm([[`${ACCOUNT}?`, account({}, { endpoint: 'https://example.com/' })]]));
    const r = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('host_not_allowed');
    expect(await d.repo.list('tenant-1')).toHaveLength(0);
  });

  it('refuses a different account that fronts the same host (overlap)', async () => {
    const d = makeDeps(okArm());
    await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    const other = ACCOUNT.replace('aoai-east', 'aoai-clone');
    const d2arm = routedArm([[`${other}?`, account({}, { endpoint: 'https://aoai-east.openai.azure.com/' })], ['/deployments?', DEPLOYMENTS([])]]);
    const r = await registerEndpoint({ ...d, arm: d2arm }, ACTOR, { resourceId: other });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('overlap');
    expect(await d.repo.list('tenant-1')).toHaveLength(1);
  });

  it('an unreadable account names the Reader role and scope, and creates nothing', async () => {
    const d = makeDeps(routedArm([[`${ACCOUNT}?`, { status: 403, body: { error: { code: 'AuthorizationFailed', message: 'no' } } }]]));
    const r = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(422);
    expect(r.error).toContain('grant role "Reader"');
    expect(r.error).toContain(`at scope ${ACCOUNT}`);
    expect(await d.repo.list('tenant-1')).toHaveLength(0);
  });

  it('400 for a malformed id', async () => {
    const r = await registerEndpoint(makeDeps(okArm()), ACTOR, { resourceId: '/subscriptions/x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('invalid_resource_id');
  });
});

describe('deployment sync sweep', () => {
  async function setup(first: string[]) {
    let mode: 'ok' | 'fail' | 'ok2' = 'ok';
    let second = ['gpt-4o'];
    const arm = routedArm([
      ['/deployments?', () => (mode === 'fail' ? { status: 500, body: {} } : DEPLOYMENTS(mode === 'ok2' ? second : first))],
      [`${ACCOUNT}?`, account()],
    ]);
    const d = makeDeps(arm);
    const r = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    if (!r.ok) throw new Error('setup');
    return { d, id: r.data.id, setMode: (m: typeof mode, names?: string[]) => { mode = m; if (names) second = names; } };
  }

  it('a failed read keeps every stored deployment and reports ok:false', async () => {
    const { d, id, setMode } = await setup(['gpt-4o', 'embed']);
    setMode('fail');
    const r = await refreshDeployments(d, ACTOR, id);
    expect(r.ok && r.data.lastDeploymentSync?.ok).toBe(false);
    expect(await listObservedDeployments(d, 'tenant-1', id)).toHaveLength(2);
  });

  it('a complete read removes a deployment that no longer exists', async () => {
    const { d, id, setMode } = await setup(['gpt-4o', 'embed']);
    setMode('ok2', ['gpt-4o']);
    await refreshDeployments(d, ACTOR, id);
    expect((await listObservedDeployments(d, 'tenant-1', id)).map((x) => x.name)).toEqual(['gpt-4o']);
  });
});

describe('removeEndpoint guard', () => {
  it('refuses while an applied publication fronts the endpoint, allows after unpublish, and cleans deployments', async () => {
    const d = makeDeps(routedArm([['/deployments?', DEPLOYMENTS(['gpt-4o'])], [`${ACCOUNT}?`, account()]]));
    const reg = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    if (!reg.ok) throw new Error('setup');
    const id = reg.data.id;
    await d.pubs.upsert({ id: 'pub-1', tenantId: 'tenant-1', docType: 'publication', endpointId: id });
    const blocked = await removeEndpoint(d, ACTOR, id);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) { expect(blocked.status).toBe(409); expect(blocked.error).toContain('pub-1'); }
    expect(await d.repo.get('tenant-1', id)).toBeDefined();

    await d.pubs.upsert({ id: 'pub-1', tenantId: 'tenant-1', docType: 'publication', endpointId: id, unpublishedAt: '2026-12-18T00:00:00Z' });
    expect((await removeEndpoint(d, ACTOR, id)).ok).toBe(true);
    expect(await d.repo.get('tenant-1', id)).toBeUndefined();
    expect(await listObservedDeployments(d, 'tenant-1', id)).toHaveLength(0);
  });
});

describe('scanEndpointCandidates', () => {
  it('marks partial when a subscription read fails, so an empty list proves nothing', async () => {
    const arm = routedArm([
      ['/subscriptions?', { status: 200, body: { value: [{ subscriptionId: SUB, state: 'Enabled' }, { subscriptionId: 'bbbbbbbb-2222-3333-4444-555555555555', state: 'Enabled' }] } }],
      [`/subscriptions/${SUB}/providers/Microsoft.CognitiveServices/accounts?`, { status: 200, body: { value: [{ id: ACCOUNT, name: 'aoai-east', kind: 'OpenAI', properties: { endpoint: 'https://aoai-east.openai.azure.com/' } }] } }],
      ['bbbbbbbb-2222', { status: 403, body: { error: { code: 'AuthorizationFailed' } } }],
    ]);
    const r = await scanEndpointCandidates(makeDeps(arm), 'tenant-1');
    expect(r.partial).toBe(true);
    expect(r.failures[0].status).toBe(403);
    expect(r.candidates.map((c) => c.name)).toEqual(['aoai-east']);
    expect(r.subscriptionsScanned).toBe(2);
  });
});

describe('removal guard fails closed on the architecture shape', () => {
  it('a publication written with kind only (no docType match) still blocks removal with 409', async () => {
    const d = makeDeps(routedArm([['/deployments?', DEPLOYMENTS([])], [`${ACCOUNT}?`, account()]]));
    const reg = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    if (!reg.ok) throw new Error('setup');
    await d.pubs.upsert({ id: 'pub-k', tenantId: 'tenant-1', docType: 'doc', kind: 'publication', endpointId: reg.data.id });
    const r = await removeEndpoint(d, ACTOR, reg.data.id);
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.status).toBe(409); expect(r.error).toContain('pub-k'); }
  });
  it('an unrelated doc that names the endpoint does not block', async () => {
    const d = makeDeps(routedArm([['/deployments?', DEPLOYMENTS([])], [`${ACCOUNT}?`, account()]]));
    const reg = await registerEndpoint(d, ACTOR, { resourceId: ACCOUNT });
    if (!reg.ok) throw new Error('setup');
    await d.pubs.upsert({ id: 'x', tenantId: 'tenant-1', docType: 'entitlement', endpointId: reg.data.id });
    expect((await removeEndpoint(d, ACTOR, reg.data.id)).ok).toBe(true);
  });
});
