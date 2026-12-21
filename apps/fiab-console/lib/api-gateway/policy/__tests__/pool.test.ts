/**
 * Pool policy renderers (W7-1).
 *
 * Breaking values (assertion-design.md):
 *  - outbound: every header in MEMBER_IDENTIFYING_HEADERS must be deleted and `Retry-After` must NOT be. Adding
 *    `Retry-After` to the list, or dropping `x-ms-region` from it, turns a case below red.
 *  - retry: `first-fast-retry="true"`, `buffer-request-body="true"` on the forward and `buffer-response="false"`.
 *  - linear vs backend pool: the fragment pins a backend only for breaker/preferential; the API policy selects a member
 *    per attempt only for linear. A swap fails both pairs.
 */
import { describe, expect, it } from 'vitest';
import { MEMBER_IDENTIFYING_HEADERS, cascadeStatuses, renderPoolApiPolicy, renderPoolFragment, type PoolPolicySpec } from '../pool';
import { PolicyRenderError } from '../common';

const members = (n: number) => Array.from({ length: n }, (_, i) => ({ backendId: `loom-pm-p-${i + 1}` }));
const base = (over: Partial<PoolPolicySpec> = {}): PoolPolicySpec => ({
  slug: 'gpt4o', shape: 'azureOpenAi', gatewayId: 'gw-1', tier: { tier: 'v2', llmPolicies: 'available' },
  auth: { mode: 'managedIdentity', audience: 'https://cognitiveservices.azure.com/' }, intake: { subscriptionKey: true },
  attribution: { model: 'gpt-4o' }, routing: 'breaker', breakerPreset: 'throttling', backendPoolId: 'loom-bp-gpt4o', members: members(3), ...over,
});
const section = (xml: string, tag: string): string => xml.slice(xml.indexOf(`<${tag}>`), xml.indexOf(`</${tag}>`));

describe('outbound', () => {
  const xml = renderPoolApiPolicy({ slug: 'gpt4o', gatewayId: 'gw-1', routing: 'breaker', breakerPreset: 'throttling', members: members(3) }).xml;
  const outbound = section(xml, 'outbound');

  it('deletes every member-identifying header', () => {
    for (const h of MEMBER_IDENTIFYING_HEADERS) expect(outbound).toContain(`<set-header name="${h}" exists-action="delete" />`);
    expect(MEMBER_IDENTIFYING_HEADERS.length).toBeGreaterThan(0);
  });

  it('keeps Retry-After: no set-header of it anywhere in the policy (a throttled caller needs it)', () => {
    expect(xml.toLowerCase()).not.toContain('retry-after');
    // Paired positive: the outbound section is real (it strips) and still inherits the base policy.
    expect(outbound).toContain('<base />');
    expect(outbound).toContain('x-ms-region');
  });

  it('the strip list itself never contains Retry-After', () => {
    expect(MEMBER_IDENTIFYING_HEADERS.map((h) => h.toLowerCase())).not.toContain('retry-after');
  });
});

describe('retry and forward', () => {
  it('retries with first-fast-retry, buffers the request body and NOT the response', () => {
    const xml = renderPoolApiPolicy({ slug: 'gpt4o', gatewayId: 'gw-1', routing: 'breaker', breakerPreset: 'throttling', members: members(3) }).xml;
    expect(xml).toContain('first-fast-retry="true"');
    expect(xml).toContain('<forward-request buffer-request-body="true" buffer-response="false" />');
  });

  it('retries once per other member: 3 members -> count 2; capped at 9 for 10', () => {
    const c = (n: number) => /count="(\d+)"/.exec(renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'linear', breakerPreset: 'throttling', members: members(n) }).xml)?.[1];
    expect(c(3)).toBe('2');
    expect(c(10)).toBe('9');
  });

  it('the throttling preset retries 429 only; throttlingAndErrors adds 5xx', () => {
    expect(cascadeStatuses('throttling')).toEqual([429]);
    expect(cascadeStatuses('throttlingAndErrors')).toEqual([429, 500, 502, 503, 504]);
    const t = renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'breaker', breakerPreset: 'throttling', members: members(2) }).xml;
    const e = renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'breaker', breakerPreset: 'throttlingAndErrors', members: members(2) }).xml;
    expect(t).not.toContain('== 503');
    expect(t).toContain('== 429');
    expect(e).toContain('== 503');
  });

  it('writes one loom-attempt v=1 trace after the forward, carrying the attempt and the status of that attempt', () => {
    const xml = renderPoolApiPolicy({ slug: 'gpt4o', gatewayId: 'gw-1', routing: 'breaker', breakerPreset: 'throttling', members: members(2) }).xml;
    expect(xml.indexOf('<forward-request')).toBeLessThan(xml.indexOf('source="loom-attempt"'));
    expect(xml).toContain('loom-attempt v=1 g=gw-1 p=gpt4o n=');
    expect(xml).toContain('context.Response.StatusCode');
  });
});

describe('breaker/preferential vs linear', () => {
  it('breaker: the fragment ends on the backend pool and the API policy selects no member', () => {
    const f = renderPoolFragment(base()).xml;
    expect(f).toContain('<set-backend-service backend-id="loom-bp-gpt4o" />');
    const a = renderPoolApiPolicy({ slug: 'gpt4o', gatewayId: 'gw-1', routing: 'breaker', breakerPreset: 'throttling', members: members(3) }).xml;
    expect(a).not.toContain('set-backend-service');
  });

  it('linear: the fragment pins NO backend; the API policy picks member n on attempt n and the last member after', () => {
    const f = renderPoolFragment(base({ routing: 'linear', backendPoolId: undefined })).xml;
    expect(f).not.toContain('set-backend-service');
    expect(f).toContain('<fragment>');
    const a = renderPoolApiPolicy({ slug: 'gpt4o', gatewayId: 'gw-1', routing: 'linear', breakerPreset: 'throttling', members: members(3) }).xml;
    expect(a).toContain('== 1)"><set-backend-service backend-id="loom-pm-p-1" />');
    expect(a).toContain('== 2)"><set-backend-service backend-id="loom-pm-p-2" />');
    expect(a).toContain('<otherwise><set-backend-service backend-id="loom-pm-p-3" />');
  });

  it('the fragment is named loom-pool-<slug>, not loom-pub-<slug>', () => {
    const r = renderPoolFragment(base());
    expect(r.xml).toContain('<!-- loom-pool-gpt4o:');
    expect(r.xml).not.toContain('loom-pub-');
    expect(r.facets).toMatchObject({ kind: 'pool-fragment', fragmentId: 'loom-pool-gpt4o', routing: 'breaker', backend: 'loom-bp-gpt4o', members: 3 });
  });

  it('a breaker pool without a backend pool id is refused (it would route nowhere)', () => {
    expect(() => renderPoolFragment(base({ backendPoolId: undefined }))).toThrow(PolicyRenderError);
  });
});

describe('member limits', () => {
  it('a linear policy with 11 members is refused; 10 renders', () => {
    expect(() => renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'linear', breakerPreset: 'throttling', members: members(11) })).toThrow('at most 10');
    expect(renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'linear', breakerPreset: 'throttling', members: members(10) }).xml).toContain('count="9"');
  });

  it('an unknown tier blocks rendering (D25), as for a publication', () => {
    expect(() => renderPoolFragment(base({ tier: { tier: 'unknown' } }))).toThrow('tier');
  });

  it('a member backend id with a quote is refused before it reaches XML', () => {
    expect(() => renderPoolApiPolicy({ slug: 'p', gatewayId: 'g', routing: 'breaker', breakerPreset: 'throttling', members: [{ backendId: 'a"b' }, { backendId: 'c' }] })).toThrow(PolicyRenderError);
  });
});
