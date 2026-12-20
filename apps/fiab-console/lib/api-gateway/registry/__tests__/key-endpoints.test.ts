/**
 * W2-4 key-authenticated endpoints. The key is an obviously fake, low-entropy value.
 *
 * Breaking values:
 *  - key never stored: a doc/audit/result/error that carries FAKE_KEY fails the `not.toContain` over their JSON,
 *    paired with the positive assertions that the identifier is stored and the key WAS written once to the vault.
 *  - host allow-list: a record created for example.com (or a look-alike) leaves the repo non-empty / status 201.
 *  - referenced secret: a URI on another vault origin, or a reserved platform name, is accepted (status 201).
 *  - replace: a rotation that mints a new name changes secretIdentifier; the test pins it equal.
 */
import { describe, expect, it } from 'vitest';
import { mintApiKeySecretName, type KeyVaultPort } from '../../keyvault/key-vault-writer';
import {
  assessKeyVaultReadiness, deleteEndpointSecret, parseCredentialSecretUri, parseKeyEndpointUrl, registerKeyEndpoint, replaceEndpointKey,
  type KeyEndpointDeps,
} from '../key-endpoints';
import type { ModelEndpointDoc } from '../endpoints';
import { SUB } from './arm-double';
import { ACTOR, GW_PRINCIPAL, makeDeps, readinessRoutes, routedArm, type Routes } from './endpoint-fixtures';

const FAKE_KEY = 'fake-key-for-tests-0000';
const NEW_KEY = 'fake-key-for-tests-1111';
const BASE = 'https://kv-test.vault.azure.net';
const URL_OK = 'https://aoai-key.openai.azure.com';
const VAULT_ID = `/subscriptions/${SUB}/resourceGroups/rg-kv/providers/Microsoft.KeyVault/vaults/kv-test`;
const MINTED = /^loom-apiplane-key-[a-z0-9]+-[0-9a-f]{12}$/;

interface Call { method: string; url: string; body?: string }
function vault(status = 200): KeyVaultPort & { calls: Call[] } {
  const calls: Call[] = [];
  return { calls, vaultBase: () => BASE, async request(method, url, body) { calls.push({ method, url, body }); return status; } };
}

function setup(o: { vaultStatus?: number; probeStatus?: number | null; arm?: Routes } = {}) {
  const base = makeDeps(routedArm(o.arm ?? []));
  const v = vault(o.vaultStatus);
  const probes: Array<{ baseUrl: string; apiKey: string }> = [];
  const deps: KeyEndpointDeps & { audits: typeof base.audits; repo: typeof base.repo } = {
    ...base,
    vault: v,
    async probe(baseUrl, apiKey) { probes.push({ baseUrl, apiKey }); return o.probeStatus === undefined ? 200 : o.probeStatus; },
  };
  return { deps, v, probes };
}

const input = (over: Record<string, unknown> = {}) => ({ baseUrl: URL_OK, deployments: ['gpt-4o'], apiKey: FAKE_KEY, ...over });
const dump = async (deps: ReturnType<typeof setup>['deps']) => JSON.stringify({ docs: await deps.repo.list('tenant-1'), audits: deps.audits });

describe('registerKeyEndpoint: the pasted key', () => {
  it('writes the key ONCE to the vault, stores only the secret identifier, and the key is in no doc, audit row or result', async () => {
    const { deps, v, probes } = setup();
    const r = await registerKeyEndpoint(deps, ACTOR, input({ displayName: 'Key AOAI' }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // positive: it really was written, once, and the identifier points at that very secret (versionless)
    const puts = v.calls.filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0].body as string).value).toBe(FAKE_KEY);
    expect(r.data.credential?.secretName).toMatch(MINTED);
    expect(r.data.credential?.secretIdentifier).toBe(`${BASE}/secrets/${r.data.credential?.secretName}`);
    expect(puts[0].url).toBe(`${BASE}/secrets/${r.data.credential?.secretName}?api-version=7.4`);
    expect(r.data.credential?.referenced).toBe(false);
    expect(r.data.auth).toBe('key');
    expect(r.data.source).toBe('keyUrl');
    expect(r.data.declaredDeployments).toEqual(['gpt-4o']);
    expect(probes).toEqual([{ baseUrl: URL_OK, apiKey: FAKE_KEY }]);
    expect(r.data.credential?.check).toMatchObject({ ok: true, httpStatus: 200 });
    // absence: nothing durable or returned carries the key
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    expect(await dump(deps)).not.toContain(FAKE_KEY);
    expect(deps.audits).toHaveLength(1);
    expect(deps.audits[0].kind).toBe('apiplane.endpoint.register');
  });

  it('a key the host rejects (401) is recorded as a failed check, status only, and registration still stands', async () => {
    const { deps } = setup({ probeStatus: 401 });
    const r = await registerKeyEndpoint(deps, ACTOR, input());
    expect(r.ok && r.data.credential?.check).toMatchObject({ ok: false, httpStatus: 401 });
    const unreachable = await registerKeyEndpoint(setup({ probeStatus: null }).deps, ACTOR, input());
    expect(unreachable.ok && unreachable.data.credential?.check).toMatchObject({ ok: false, httpStatus: null });
  });

  it('a vault 403 stores nothing and the error names the role but not the key', async () => {
    const { deps } = setup({ vaultStatus: 403 });
    const r = await registerKeyEndpoint(deps, ACTOR, input());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(403);
    expect(r.code).toBe('key_vault_refused');
    expect(r.error).toContain('Key Vault Secrets Officer');
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });

  it('when the record cannot be saved the stored key is deleted again and no error carries the key', async () => {
    const { deps, v } = setup();
    deps.repo.upsert = async () => { throw new Error(`cosmos refused a document containing ${FAKE_KEY}`); };
    const r = await registerKeyEndpoint(deps, ACTOR, input());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('store_failed');
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    const del = v.calls.filter((c) => c.method === 'DELETE');
    expect(del).toHaveLength(1);
    const put = v.calls.find((c) => c.method === 'PUT') as Call;
    expect(del[0].url.split('?')[0]).toBe(put.url.split('?')[0]); // the SAME secret that was just written
  });

  it('an unconfigured vault is 503 key_vault_not_configured before anything is probed', async () => {
    const { deps, probes } = setup();
    deps.vault = { vaultBase: () => null, request: async () => 200 };
    const r = await registerKeyEndpoint(deps, ACTOR, input());
    expect(r.ok === false && r.status === 503 && r.code === 'key_vault_not_configured').toBe(true);
    expect(probes).toHaveLength(0);
  });
});

describe('registerKeyEndpoint: refusals leave no record and touch no vault', () => {
  it.each([
    ['https://example.com', 422, 'host_not_allowed'],
    ['https://evilopenai.azure.com', 422, 'host_not_allowed'],
    ['https://aoai.openai.azure.com.evil.example', 422, 'host_not_allowed'],
    ['https://openai.azure.com', 422, 'host_not_allowed'],
    ['http://aoai.openai.azure.com', 400, 'invalid_url'],
    ['https://aoai.openai.azure.com:8443', 400, 'invalid_url'],
    ['https://user:pw@aoai.openai.azure.com', 400, 'invalid_url'],
    ['https://aoai.openai.azure.com/openai/deployments', 400, 'invalid_url'],
    ['not a url', 400, 'invalid_url'],
  ])('%s -> %i %s', async (baseUrl, status, code) => {
    const { deps, v, probes } = setup();
    const r = await registerKeyEndpoint(deps, ACTOR, input({ baseUrl }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect([r.status, r.code]).toEqual([status, code]);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0); // value that breaks it: a record for example.com
    expect(v.calls).toHaveLength(0);
    expect(probes).toHaveLength(0);
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
  });

  it('accepts every documented suffix, including the .us ones', () => {
    for (const h of ['a.openai.azure.com', 'a.cognitiveservices.azure.com', 'a.services.ai.azure.com', 'a.openai.azure.us', 'a.services.ai.azure.us']) {
      expect(parseKeyEndpointUrl(`https://${h}/`)).toEqual({ host: h, baseUrl: `https://${h}` });
    }
  });

  it('needs exactly one of apiKey / credentialSecretUri', async () => {
    for (const over of [{ apiKey: undefined }, { credentialSecretUri: `${BASE}/secrets/my-key` }]) {
      const { deps, v } = setup();
      const r = await registerKeyEndpoint(deps, ACTOR, input(over));
      expect(r.ok === false && r.code === 'credential_required').toBe(true);
      expect(v.calls).toHaveLength(0);
    }
  });

  it.each([[[]], [['bad name!']], [undefined], [Array.from({ length: 51 }, (_, i) => `d${i}`)]])('deployments %j are refused', async (deployments) => {
    const { deps, v } = setup();
    const r = await registerKeyEndpoint(deps, ACTOR, input({ deployments }));
    expect(r.ok === false && r.code === 'invalid_deployments').toBe(true);
    expect(v.calls).toHaveLength(0);
  });

  it('a comma/newline separated string of deployments is accepted and de-duplicated', async () => {
    const r = await registerKeyEndpoint(setup().deps, ACTOR, input({ deployments: 'gpt-4o, gpt-4o\nembed-1' }));
    expect(r.ok && r.data.declaredDeployments).toEqual(['gpt-4o', 'embed-1']);
  });

  it('a host that is already registered is 409 and the vault is not written (no orphan key)', async () => {
    const { deps, v } = setup();
    expect((await registerKeyEndpoint(deps, ACTOR, input())).ok).toBe(true);
    const puts = v.calls.length;
    const again = await registerKeyEndpoint(deps, ACTOR, input({ apiKey: NEW_KEY }));
    expect(again.ok === false && again.status === 409).toBe(true);
    expect(v.calls).toHaveLength(puts);
    expect(await dump(deps)).not.toContain(NEW_KEY);
  });

  it('a host fronted by an account (resource id) endpoint overlaps', async () => {
    const { deps, v } = setup();
    const acct: ModelEndpointDoc = {
      id: 'ep-acct', tenantId: 'tenant-1', docType: 'modelEndpoint', kind: 'modelEndpoint', displayName: 'Acct', source: 'resourceId',
      host: 'aoai-key.openai.azure.com', baseUrl: URL_OK, cloud: 'AzureCloud', auth: 'entra', environmentKey: null, createdAt: 't', createdBy: 'o',
    };
    await deps.repo.upsert(acct);
    const r = await registerKeyEndpoint(deps, ACTOR, input());
    expect(r.ok === false && r.code === 'overlap').toBe(true);
    expect(v.calls).toHaveLength(0);
  });
});

describe('registerKeyEndpoint: a referenced secret', () => {
  it('accepts a secret named loom-apiplane-ref-<name>', () => {
    expect(parseCredentialSecretUri(`${BASE}/secrets/loom-apiplane-ref-myaoai`, BASE)).toEqual({ secretName: 'loom-apiplane-ref-myaoai', secretIdentifier: `${BASE}/secrets/loom-apiplane-ref-myaoai` });
  });

  it('stores the versionless identifier, writes nothing, probes nothing, and sets referenced', async () => {
    const { deps, v, probes } = setup();
    const r = await registerKeyEndpoint(deps, ACTOR, { baseUrl: URL_OK, deployments: ['gpt-4o'], credentialSecretUri: `${BASE}/secrets/loom-apiplane-ref-team/0123456789abcdef0123456789abcdef` });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.credential).toMatchObject({ secretIdentifier: `${BASE}/secrets/loom-apiplane-ref-team`, secretName: 'loom-apiplane-ref-team', referenced: true });
    expect(r.data.credential?.check).toBeUndefined(); // the secret is deliberately not read: no key check
    expect(v.calls).toHaveLength(0);
    expect(probes).toHaveLength(0);
  });

  it.each([
    ['another vault origin', 'https://other-kv.vault.azure.net/secrets/loom-apiplane-ref-k', 'secret_vault_mismatch'],
    ['a look-alike origin', `${BASE}.evil.example/secrets/loom-apiplane-ref-k`, 'secret_vault_mismatch'],
    ['a reserved platform secret', `${BASE}/secrets/loom-msal-client-secret`, 'secret_reserved'],
    ['a reserved pattern', `${BASE}/secrets/loom-github-mcp-pat`, 'secret_reserved'],
    ["another feature's connection secret", `${BASE}/secrets/loom-conn-1234`, 'secret_reserved'],
    ['a non-reserved platform-looking secret (opt-in prefix required)', `${BASE}/secrets/loom-cosmos-primary-key`, 'secret_not_opted_in'],
    ['an arbitrary operator secret (opt-in prefix required)', `${BASE}/secrets/my-aoai-key`, 'secret_not_opted_in'],
    ['a key secret this plane minted', `${BASE}/secrets/loom-apiplane-key-aoai-0123456789ab`, 'secret_reserved'],
    ['a query string', `${BASE}/secrets/loom-apiplane-ref-k?x=1`, 'invalid_secret_uri'],
    ['a non-secret path', `${BASE}/keys/k`, 'invalid_secret_uri'],
  ])('refuses %s', async (_n, credentialSecretUri, code) => {
    const { deps } = setup();
    const r = await registerKeyEndpoint(deps, ACTOR, { baseUrl: URL_OK, deployments: ['gpt-4o'], credentialSecretUri });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe(code);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });

  it('parseCredentialSecretUri compares the parsed origin (the same host under http or another port is refused)', () => {
    expect('error' in parseCredentialSecretUri('http://kv-test.vault.azure.net/secrets/loom-apiplane-ref-k', BASE)).toBe(true);
    expect('error' in parseCredentialSecretUri('https://kv-test.vault.azure.net:8443/secrets/loom-apiplane-ref-k', BASE)).toBe(true);
    expect(parseCredentialSecretUri(`${BASE}/secrets/loom-apiplane-ref-k`, BASE)).toEqual({ secretName: 'loom-apiplane-ref-k', secretIdentifier: `${BASE}/secrets/loom-apiplane-ref-k` });
  });
});

describe('two endpoints and one secret', () => {
  it('B cannot reference the key A minted, so deleting A cannot destroy B\'s secret', async () => {
    const { deps } = setup();
    const a = await registerKeyEndpoint(deps, ACTOR, input());
    if (!a.ok) throw new Error('setup');
    const b = await registerKeyEndpoint(deps, ACTOR, {
      baseUrl: 'https://other.openai.azure.com', deployments: ['d'], credentialSecretUri: a.data.credential!.secretIdentifier,
    });
    expect(b.ok === false && b.code === 'secret_reserved').toBe(true);
    expect((await deps.repo.list('tenant-1')).map((e) => e.id)).toEqual([a.data.id]);
  });

  it('deleteEndpointSecret leaves a secret that a remaining endpoint still names (legacy shared data)', async () => {
    const name = mintApiKeySecretName('aoai');
    const v = vault();
    const other = { credential: { secretName: name, secretIdentifier: `${BASE}/secrets/${name}`, referenced: true, rotatedAt: 't' } };
    expect(await deleteEndpointSecret(v, name, [other])).toBe('shared');
    expect(v.calls).toHaveLength(0); // value that breaks it: a DELETE against the shared secret
    expect(await deleteEndpointSecret(v, name, [])).toBe('deleted');
    expect(v.calls).toHaveLength(1);
  });
});

describe('replaceEndpointKey', () => {
  it('writes a new version of the SAME secret: identifier unchanged, rotatedAt and check updated, key stored nowhere', async () => {
    const { deps, v, probes } = setup();
    const reg = await registerKeyEndpoint(deps, ACTOR, input());
    if (!reg.ok) throw new Error('setup');
    const before = reg.data.credential!;
    deps.now = () => new Date('2026-12-20T00:00:00Z');
    probes.length = 0;
    v.calls.length = 0;
    const r = await replaceEndpointKey(deps, ACTOR, reg.data.id, { apiKey: NEW_KEY });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(v.calls).toHaveLength(1);
    expect(v.calls[0].url).toBe(`${BASE}/secrets/${before.secretName}?api-version=7.4`);
    expect(JSON.parse(v.calls[0].body as string).value).toBe(NEW_KEY);
    expect(r.data.credential?.secretIdentifier).toBe(before.secretIdentifier); // value that breaks it: a new name
    expect(r.data.credential?.rotatedAt).toBe('2026-12-20T00:00:00.000Z');
    expect(probes).toEqual([{ baseUrl: URL_OK, apiKey: NEW_KEY }]);
    const all = await dump(deps);
    expect(all).not.toContain(NEW_KEY);
    expect(all).not.toContain(FAKE_KEY);
    expect(deps.audits.map((a) => a.kind)).toEqual(['apiplane.endpoint.register', 'apiplane.endpoint.rotatekey']);
  });

  it('refuses a referenced credential, an entra endpoint, and an unknown id, without calling the vault', async () => {
    const { deps, v } = setup();
    const ref = await registerKeyEndpoint(deps, ACTOR, { baseUrl: URL_OK, deployments: ['d'], credentialSecretUri: `${BASE}/secrets/loom-apiplane-ref-k` });
    if (!ref.ok) throw new Error('setup');
    const entra: ModelEndpointDoc = { ...ref.data, id: 'ep-entra', auth: 'entra', credential: undefined, host: 'x.openai.azure.com' };
    await deps.repo.upsert(entra);
    const results = await Promise.all([
      replaceEndpointKey(deps, ACTOR, ref.data.id, { apiKey: NEW_KEY }),
      replaceEndpointKey(deps, ACTOR, 'ep-entra', { apiKey: NEW_KEY }),
      replaceEndpointKey(deps, ACTOR, 'ep-missing', { apiKey: NEW_KEY }),
    ]);
    expect(results.map((x) => (x.ok ? 'ok' : `${x.status}:${x.code}`))).toEqual(['409:referenced_credential', '409:not_applicable', '404:not_found']);
    expect(v.calls).toHaveLength(0);
  });

  it('an invalid new key is refused and the stored record is untouched', async () => {
    const { deps } = setup();
    const reg = await registerKeyEndpoint(deps, ACTOR, input());
    if (!reg.ok) throw new Error('setup');
    const r = await replaceEndpointKey(deps, ACTOR, reg.data.id, { apiKey: '   ' });
    expect(r.ok === false && r.code === 'key_vault_invalid_key').toBe(true);
    expect(await deps.repo.get('tenant-1', reg.data.id)).toEqual(reg.data);
  });
});

describe('deleteEndpointSecret', () => {
  it('none without a name; deletes a minted name; reports failed on a vault refusal; never deletes a referenced name', async () => {
    const name = mintApiKeySecretName('aoai');
    expect(await deleteEndpointSecret(vault(), undefined)).toBe('none');
    const ok = vault();
    expect(await deleteEndpointSecret(ok, name)).toBe('deleted');
    expect(ok.calls.map((c) => c.method)).toEqual(['DELETE']);
    expect(await deleteEndpointSecret(vault(403), name)).toBe('failed');
    const guard = vault();
    expect(await deleteEndpointSecret(guard, 'loom-apiplane-ref-team')).toBe('failed');
    expect(guard.calls).toHaveLength(0); // value that breaks it: a DELETE against an operator-owned secret
  });
});

describe('assessKeyVaultReadiness (Key Vault Secrets User for the gateway identity)', () => {
  const KV_USER = '4633458b-17de-408a-b874-0445c86b69e6';
  const SECRET_ACTION = ['Microsoft.KeyVault/vaults/secrets/getSecret/action'];
  const subs: Routes = [
    ['/resources?', { status: 200, body: { value: [{ id: VAULT_ID }] } }],
    ['/subscriptions?', { status: 200, body: { value: [{ subscriptionId: SUB, state: 'Enabled' }] } }],
  ];
  const asg = (scope: string, condition?: string) => ({
    properties: { roleDefinitionId: `/subscriptions/${SUB}/providers/Microsoft.Authorization/roleDefinitions/${KV_USER}`, scope, principalId: GW_PRINCIPAL, ...(condition ? { condition } : {}) },
  });
  const arm = (assignments: unknown[]) => routedArm([...subs, ...readinessRoutes({ assignments, roleDataActions: SECRET_ACTION })]);

  it('ready when the role is held at the vault', async () => {
    const v = await assessKeyVaultReadiness({ arm: arm([asg(VAULT_ID)]) }, BASE, GW_PRINCIPAL);
    expect(v.state).toBe('ready');
    expect(v.canInvoke).toBe(true);
  });

  it('noRole when nothing is assigned, with the Secrets User role and the vault in the recommendation', async () => {
    const v = await assessKeyVaultReadiness({ arm: arm([]) }, BASE, GW_PRINCIPAL);
    expect(v.state).toBe('noRole'); // value that breaks it: ready
    expect(v.recommendedRole?.roleName).toBe('Key Vault Secrets User');
    expect(v.recommendedRole?.scope).toBe(VAULT_ID);
  });

  it('narrowerScope when the grant is on one secret only', async () => {
    const v = await assessKeyVaultReadiness({ arm: arm([asg(`${VAULT_ID}/secrets/other`)]) }, BASE, GW_PRINCIPAL);
    expect(v.state).toBe('narrowerScope');
  });

  it('unknown (nothing claimed) when the vault cannot be located, the gateway has no identity, or no vault is configured', async () => {
    const lost = routedArm([['/resources?', { status: 200, body: { value: [] } }], ['/subscriptions?', { status: 200, body: { value: [{ subscriptionId: SUB }] } }]]);
    expect((await assessKeyVaultReadiness({ arm: lost }, BASE, GW_PRINCIPAL)).state).toBe('unknown');
    expect((await assessKeyVaultReadiness({ arm: arm([asg(VAULT_ID)]) }, BASE, undefined)).state).toBe('unknown');
    expect((await assessKeyVaultReadiness({ arm: arm([asg(VAULT_ID)]) }, null, GW_PRINCIPAL)).state).toBe('unknown');
  });
});
