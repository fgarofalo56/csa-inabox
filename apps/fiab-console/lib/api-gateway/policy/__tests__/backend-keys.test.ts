/**
 * W2-4 `<backend>-key` named-value plan step.
 *
 * Breaking values:
 *  - the step references the identifier: a step that carries an inline `value`, or a pinned-version identifier, fails.
 *  - the key text: a contributor that took `apiKey` into the payload would put FAKE_KEY into the serialised step.
 *  - last status: reporting `ok` for anything but `Success` (e.g. an absent status) fails the unknown/failed cases.
 */
import { describe, expect, it, vi } from 'vitest';
import { createStepRegistry } from '../../plan/registry';
import type { ApimClientLike } from '../../plan/registry';
import type { PlanStep } from '../../types';
import {
  BACKEND_KEY_CONTRIBUTOR_ID, backendKeyNamedValueId, backendKeyStep, interpretKeyVaultLastStatus, readBackKeyVaultStatus,
  registerBackendKeyContributor,
} from '../backend-keys';

const FAKE_KEY = 'fake-key-for-tests-0000';
const SECRET_ID = 'https://kv-test.vault.azure.net/secrets/loom-apiplane-key-aoai-0123456789ab';

describe('backendKeyStep', () => {
  it('is a namedValue step that REFERENCES the versionless Key Vault secret and carries no value', () => {
    const s = backendKeyStep({ backend: 'Aoai East', secretIdentifier: SECRET_ID, identityClientId: 'client-1' });
    expect(s.resourceType).toBe('namedValue');
    expect(s.name).toBe('loom-aoai-east-key');
    expect(s.payload).toEqual({
      displayName: 'loom-aoai-east-key', secret: true, keyVault: { secretIdentifier: SECRET_ID, identityClientId: 'client-1' }, tags: ['loom-managed'],
    });
    expect('value' in s.payload).toBe(false);
    expect(s.facets).toMatchObject({ secretIdentifier: SECRET_ID });
    expect(JSON.stringify(s)).not.toContain(FAKE_KEY);
  });

  it('contributes through the registry as the lowest-rank step type, and the engine handler writes the reference', async () => {
    const reg = createStepRegistry();
    registerBackendKeyContributor(reg);
    const [desired] = reg.contribute(BACKEND_KEY_CONTRIBUTOR_ID, { backend: 'aoai', secretIdentifier: SECRET_ID });
    expect(desired.name).toBe(backendKeyNamedValueId('aoai'));
    const type = reg.stepType('namedValue');
    expect(type.rank).toBe(100);
    for (const t of ['backend', 'backendPool', 'fragment', 'api', 'operation', 'apiPolicy', 'product', 'productApi', 'subscription']) {
      expect(reg.rankOf(t)).toBeGreaterThan(type.rank); // the named value exists before anything that references {{it}}
    }
    const putNamedValue = vi.fn(async () => undefined);
    const step: PlanStep = { id: 's1', resourceType: 'namedValue', name: desired.name, action: 'create', found: false, facets: desired.facets, payload: desired.payload };
    await type.handler.write({ putNamedValue } as unknown as ApimClientLike, step, reg.handlerContext());
    expect(putNamedValue).toHaveBeenCalledTimes(1);
    expect(putNamedValue).toHaveBeenCalledWith(desired.name, expect.objectContaining({ secret: true, keyVault: { secretIdentifier: SECRET_ID } }));
  });

  it.each([
    ['a pinned version', `${SECRET_ID}/0123456789abcdef0123456789abcdef`],
    ['a non-https URL', 'http://kv-test.vault.azure.net/secrets/x'],
    ['the key text itself', FAKE_KEY],
    ['a path that is not a secret', 'https://kv-test.vault.azure.net/keys/x'],
  ])('refuses %s as the identifier', (_n, secretIdentifier) => {
    expect(() => backendKeyStep({ backend: 'aoai', secretIdentifier })).toThrow(/versionless Key Vault secret identifier/);
    try { backendKeyStep({ backend: 'aoai', secretIdentifier }); } catch (e) { expect((e as Error).message).not.toContain(FAKE_KEY); }
  });

  it('the engine namedValue handler refuses an inline secret value (belt and braces for a future contributor)', async () => {
    const type = createStepRegistry().stepType('namedValue');
    const step: PlanStep = { id: 's', resourceType: 'namedValue', name: 'n', action: 'create', found: false, facets: {}, payload: { secret: true, value: FAKE_KEY } };
    const err = await type.handler.write({ putNamedValue: async () => undefined } as unknown as ApimClientLike, step, createStepRegistry().handlerContext()).catch((e) => e as Error);
    expect((err as Error).message).toContain('must not travel in a plan');
    expect((err as Error).message).not.toContain(FAKE_KEY);
  });
});

describe('Key Vault last-status read-back', () => {
  it('Success is ok; any other code is failed with the code; no status is unknown (never ok)', () => {
    expect(interpretKeyVaultLastStatus({ keyVault: { lastStatus: { code: 'Success' } } })).toEqual({ state: 'ok', code: 'Success' });
    expect(interpretKeyVaultLastStatus({ properties: { keyVault: { lastStatus: { code: 'Success' } } } }).state).toBe('ok');
    expect(interpretKeyVaultLastStatus({ keyVault: { lastStatus: { code: 'Forbidden', message: `denied for ${FAKE_KEY}` } } })).toEqual({ state: 'failed', code: 'Forbidden' });
    expect(interpretKeyVaultLastStatus({ keyVault: { secretIdentifier: SECRET_ID } }).state).toBe('unknown');
    expect(interpretKeyVaultLastStatus(null).state).toBe('unknown');
  });

  it('readBack reads the named value; an absent one or a read failure is unknown, not ok', async () => {
    const get = (v: unknown) => ({ getNamedValue: async () => v }) as Pick<ApimClientLike, 'getNamedValue'>;
    expect((await readBackKeyVaultStatus(get({ keyVault: { lastStatus: { code: 'Success' } } }), 'loom-x-key')).state).toBe('ok');
    expect((await readBackKeyVaultStatus(get(null), 'loom-x-key')).state).toBe('unknown');
    const boom = { getNamedValue: async () => { throw Object.assign(new Error(`bad ${FAKE_KEY}`), { status: 403 }); } } as Pick<ApimClientLike, 'getNamedValue'>;
    const r = await readBackKeyVaultStatus(boom, 'loom-x-key');
    expect(r.state).toBe('unknown');
    expect(JSON.stringify(r)).toContain('HTTP 403');
    expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
  });
});
