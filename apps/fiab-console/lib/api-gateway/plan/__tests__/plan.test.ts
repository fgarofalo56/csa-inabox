import { describe, expect, it } from 'vitest';
import { plan } from '../plan';
import { planDigest } from '../digest';
import { createStepRegistry } from '../registry';
import { renderPublicationFragment } from '../../policy/publication';
import { SPEC, publicationDesired } from './fixtures';

const registry = createStepRegistry();
const base = { gatewayId: 'gw-1', kind: 'publish' as const, ownerKey: 'pub-1', environmentFingerprint: 'fp', appliedVersion: 1 };
const frag = (spec = SPEC) => renderPublicationFragment(spec);

describe('plan()', () => {
  it('a product that already exists is a noop FOUND step, never a create (breaks if the plan lists create for the existing product)', () => {
    const p = plan({ ...base, desired: publicationDesired(), priorOwnership: [], observed: { 'product:loom-prod-gpt4o': { exists: true } } }, registry);
    const product = p.steps.find((s) => s.resourceType === 'product')!;
    expect(product).toMatchObject({ action: 'noop', found: true });
    // positive pair: the resources that do not exist are still created
    expect(p.steps.filter((s) => s.action === 'create').map((s) => s.resourceType)).toEqual(['backend', 'fragment', 'api', 'apiPolicy', 'productApi']);
    expect(p.warnings.some((w) => w.startsWith('product:loom-prod-gpt4o already exists and is not owned'))).toBe(true);
  });

  it('backend exists, fragment missing: [noop backend, create fragment, create api, ...] in dependency order (breaks if fragment sorts before backend)', () => {
    const p = plan({ ...base, desired: publicationDesired(), priorOwnership: [], observed: { 'backend:loom-be-gpt4o': { exists: true } } }, registry);
    expect(p.steps.map((s) => `${s.action} ${s.resourceType}`)).toEqual([
      'noop backend', 'create fragment', 'create api', 'create apiPolicy', 'create product', 'create productApi',
    ]);
  });

  it('input order does not decide step order: reversed desired list yields the same steps', () => {
    const fwd = plan({ ...base, desired: publicationDesired(), priorOwnership: [], observed: {} }, registry);
    const rev = plan({ ...base, desired: [...publicationDesired()].reverse(), priorOwnership: [], observed: {} }, registry);
    expect(rev.steps.map((s) => s.id)).toEqual(fwd.steps.map((s) => s.id));
    expect(fwd.steps[0].resourceType).toBe('backend');
  });

  it('an owned fragment whose stored content digest differs is an update; the same digest is a noop; a foreign one is never updated', () => {
    const want = frag().sha256;
    const owned = ['fragment:loom-pub-gpt4o'];
    const upd = plan({ ...base, desired: publicationDesired(), priorOwnership: owned, observed: { 'fragment:loom-pub-gpt4o': { exists: true, contentSha256: 'stale' } } }, registry);
    expect(upd.steps.find((s) => s.resourceType === 'fragment')?.action).toBe('update');
    const same = plan({ ...base, desired: publicationDesired(), priorOwnership: owned, observed: { 'fragment:loom-pub-gpt4o': { exists: true, contentSha256: want } } }, registry);
    expect(same.steps.find((s) => s.resourceType === 'fragment')?.action).toBe('noop');
    const foreign = plan({ ...base, desired: publicationDesired(), priorOwnership: [], observed: { 'fragment:loom-pub-gpt4o': { exists: true, contentSha256: 'someone-elses' } } }, registry);
    expect(foreign.steps.find((s) => s.resourceType === 'fragment')?.action).toBe('noop');
  });

  it('unpublish deletes only owned resources, in reverse dependency order, after nothing else (breaks if a foreign product is deleted)', () => {
    const desired = publicationDesired().map((d) => ({ ...d, mode: 'absent' as const }));
    const observed = Object.fromEntries(desired.map((d) => [`${d.resourceType}:${d.name}`, { exists: true }]));
    const owned = desired.filter((d) => d.resourceType !== 'product').map((d) => `${d.resourceType}:${d.name}`);
    const p = plan({ ...base, kind: 'unpublish', desired, priorOwnership: owned, observed }, registry);
    expect(p.steps.filter((s) => s.action === 'delete').map((s) => s.resourceType)).toEqual(['productApi', 'apiPolicy', 'api', 'fragment', 'backend']);
    expect(p.steps.find((s) => s.resourceType === 'product')).toMatchObject({ action: 'noop', found: true });
  });

  it('an unregistered resource type fails loudly instead of planning a step nobody can run', () => {
    expect(() => plan({ ...base, desired: [{ resourceType: 'mystery', name: 'x', facets: {}, payload: {} }], priorOwnership: [], observed: {} }, registry)).toThrow(/mystery/);
  });
});

describe('planDigest()', () => {
  const steps = () => plan({ ...base, desired: publicationDesired(), priorOwnership: [], observed: {} }, registry).steps;
  const dig = (s = steps(), over: Partial<Parameters<typeof planDigest>[0]> = {}) => planDigest({ ...base, steps: s, ...over });

  it('changing one facet (tokensPerMinute 500 -> 600) changes the digest (breaks if only the step count is hashed)', () => {
    const six = publicationDesired({ ...SPEC, limits: { tokensPerMinute: 600 } });
    const a = dig();
    const b = dig(plan({ ...base, desired: six, priorOwnership: [], observed: {} }, registry).steps);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a);
  });

  it('changing only a display name does not change the digest (positive pair: same ids, same step count)', () => {
    const renamed = plan({ ...base, desired: publicationDesired(SPEC, 'A totally different display name'), priorOwnership: [], observed: {} }, registry).steps;
    expect(renamed).toHaveLength(steps().length);
    expect(renamed.find((s) => s.resourceType === 'product')?.displayName).toBe('A totally different display name');
    expect(dig(renamed)).toBe(dig());
  });

  it('environment fingerprint and applied version are part of the digest', () => {
    expect(dig(steps(), { environmentFingerprint: 'other' })).not.toBe(dig());
    expect(dig(steps(), { appliedVersion: 2 })).not.toBe(dig());
  });
});
