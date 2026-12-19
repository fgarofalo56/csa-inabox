import { describe, expect, it } from 'vitest';
import { renderApiPolicy, renderPublicationFragment, type PublicationFragmentSpec } from '../publication';
import { PolicyRenderError, tokenPoliciesSupported, traceValue, publicationFragmentId } from '../common';
import { analyzePolicy } from '../../observe/policy-analysis';

const SPEC: PublicationFragmentSpec = {
  slug: 'gpt4o', shape: 'azureOpenAi', gatewayId: 'gw-1', backendId: 'loom-be-gpt4o', tier: { tier: 'v2', llmPolicies: 'available' },
  auth: { mode: 'managedIdentity', audience: 'https://cognitiveservices.azure.com/' },
  intake: { subscriptionKey: true }, limits: { tokensPerMinute: 500 }, attribution: { model: 'gpt-4o' },
};

const GOLDEN = [
  '<fragment>',
  '  <!-- loom-pub-gpt4o: written by CSA Loom. Edits are overwritten on the next apply and show as drift. -->',
  '  <choose>',
  '    <when condition="@(!new[] { &quot;chat-completions&quot;, &quot;completions&quot;, &quot;embeddings&quot;, &quot;images-generations&quot;, &quot;audio-transcriptions&quot;, &quot;audio-translations&quot;, &quot;responses&quot; }.Contains(context.Operation.Id))">',
  '      <return-response><set-status code="404" reason="Not Found" /></return-response>',
  '    </when>',
  '  </choose>',
  '  <choose>',
  '    <when condition="@(context.Subscription == null)">',
  '      <return-response><set-status code="401" reason="Unauthorized" /></return-response>',
  '    </when>',
  '  </choose>',
  '  <set-variable name="loom-cost-center" value="@(context.Request.Headers.GetValueOrDefault(&quot;x-loom-cost-center&quot;, &quot;&quot;))" />',
  '  <trace source="loom-attribution" severity="information">',
  '    <message>@(&quot;loom-attribution v=1 g=&quot; + (context.Subscription?.Id ?? &quot;-&quot;) + &quot; m=-&quot; + &quot; a=-&quot; + &quot; r=-&quot;)</message>',
  '    <metadata name="gateway" value="gw-1" />',
  '    <metadata name="model" value="gpt-4o" />',
  '    <metadata name="client-app" value="-" />',
  '  </trace>',
  '  <llm-token-limit counter-key="@(context.Subscription?.Id ?? context.Request.IpAddress)" tokens-per-minute="500" estimate-prompt-tokens="false" />',
  '  <llm-emit-token-metric namespace="loom">',
  '    <dimension name="API ID" />',
  '    <dimension name="Subscription ID" />',
  '  </llm-emit-token-metric>',
  '  <set-header name="Authorization" exists-action="delete" />',
  '  <set-header name="Ocp-Apim-Subscription-Key" exists-action="delete" />',
  '  <set-header name="api-key" exists-action="delete" />',
  '  <set-header name="x-api-key" exists-action="delete" />',
  '  <set-header name="subscription-key" exists-action="delete" />',
  '  <set-header name="x-loom-cost-center" exists-action="delete" />',
  '  <authentication-managed-identity resource="https://cognitiveservices.azure.com/" />',
  '  <set-backend-service backend-id="loom-be-gpt4o" />',
  '</fragment>',
  '',
].join('\n');

describe('renderPublicationFragment()', () => {
  it('matches the expected loom- XML exactly and carries no mosaic- string (breaks if any prefix, header or limit changes)', () => {
    const r = renderPublicationFragment(SPEC);
    expect(r.xml).toBe(GOLDEN);
    expect(r.xml).not.toMatch(/mosaic/i);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.facets.fragmentId).toBe('loom-pub-gpt4o');
    expect(r.facets.contentSha256).toBe(r.sha256);
  });

  it('writes `-` for every absent trace value: a spec with no client app and no model has no empty metadata value (breaks if the `-` default is dropped)', () => {
    const r = renderPublicationFragment({ ...SPEC, attribution: undefined });
    const values = [...r.xml.matchAll(/<metadata name="([a-z-]+)" value="([^"]*)" \/>/g)].map((m) => [m[1], m[2]]);
    expect(values).toEqual([['gateway', 'gw-1'], ['model', '-'], ['client-app', '-']]);
    expect(r.xml).not.toContain('value=""');
    expect(traceValue('  ')).toBe('-');
    expect(traceValue(undefined)).toBe('-');
    expect(traceValue('x')).toBe('x');
  });

  it('strips every caller credential and the plane cost-center header BEFORE the backend credential is set', () => {
    const { xml } = renderPublicationFragment({ ...SPEC, auth: { mode: 'key', namedValue: 'loom-key-gpt4o' } });
    const deletes = [...xml.matchAll(/<set-header name="([^"]+)" exists-action="delete" \/>/g)].map((m) => m[1]);
    expect(deletes).toEqual(['Authorization', 'Ocp-Apim-Subscription-Key', 'api-key', 'x-api-key', 'subscription-key', 'x-loom-cost-center']);
    const setKey = xml.indexOf('<set-header name="api-key" exists-action="override"><value>{{loom-key-gpt4o}}</value></set-header>');
    expect(setKey).toBeGreaterThan(xml.lastIndexOf('exists-action="delete"'));
    expect(xml).not.toContain('authentication-managed-identity');
  });

  it('anthropic shape sends the key in x-api-key and guards on its two operations', () => {
    const { xml } = renderPublicationFragment({ ...SPEC, shape: 'anthropicMessages', auth: { mode: 'key', namedValue: 'k' } });
    expect(xml).toContain('<set-header name="x-api-key" exists-action="override"><value>{{k}}</value></set-header>');
    expect(xml).toContain('new[] { &quot;messages&quot;, &quot;count-tokens&quot; }');
  });

  it('Entra intake validates the bearer token with the audience and roles; with keys too it falls back to the subscription check', () => {
    const { xml, facets } = renderPublicationFragment({ ...SPEC, intake: { subscriptionKey: true, entra: { tenantId: 'ten-1', audience: 'api://rt', roles: ['Models.Invoke', 'Models.Invoke.Application'] } } });
    expect(xml).toContain('<validate-azure-ad-token tenant-id="ten-1"');
    expect(xml).toContain('<audience>api://rt</audience>');
    expect(xml).toContain('<value>Models.Invoke</value><value>Models.Invoke.Application</value>');
    expect(xml).toContain('context.Subscription == null');
    expect(facets.intake).toEqual(['subscriptionKey', 'entra']);
    const entraOnly = renderPublicationFragment({ ...SPEC, intake: { subscriptionKey: false, entra: { tenantId: 't', audience: 'api://rt' } } });
    expect(entraOnly.xml).not.toContain('context.Subscription == null');
    expect(entraOnly.facets.intake).toEqual(['entra']);
  });

  it('D25: a classic gateway gets call limits and a warning, never llm-* elements (breaks if token policies render on classic)', () => {
    const r = renderPublicationFragment({ ...SPEC, tier: { tier: 'classic' }, limits: { tokensPerMinute: 500, requestsPerMinute: 30 } });
    expect(r.xml).not.toContain('llm-token-limit');
    expect(r.xml).not.toContain('llm-emit-token-metric');
    expect(r.xml).toContain('<rate-limit-by-key calls="30" renewal-period="60"');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('classic');
    expect(r.facets.tokenPolicies).toBe(false);
    // v2 with llm policies reported unavailable behaves like classic
    expect(renderPublicationFragment({ ...SPEC, tier: { tier: 'v2', llmPolicies: 'unavailable' } }).xml).not.toContain('llm-token-limit');
  });

  it('D25: an unknown tier refuses to render (publishing waits for the access check)', () => {
    expect(() => renderPublicationFragment({ ...SPEC, tier: { tier: 'unknown' } })).toThrowError(PolicyRenderError);
    expect(() => tokenPoliciesSupported({ tier: 'unknown' })).toThrow(/access check/);
    expect(tokenPoliciesSupported({ tier: 'v2' })).toBe(true);
    expect(tokenPoliciesSupported({ tier: 'consumption' })).toBe(false);
  });

  it('rejects specs that would inject into the trace expression or leave no way in', () => {
    expect(() => renderPublicationFragment({ ...SPEC, attribution: { model: 'x" + System.IO.File.ReadAllText("/etc/passwd") + "' } })).toThrow(/attribution\.model/);
    // clientApp is the one attribution field that IS emitted into the C# trace expression (a=...): it must throw too.
    expect(() => renderPublicationFragment({ ...SPEC, attribution: { clientApp: 'x" + 1 + "' } })).toThrow(/attribution\.clientApp/);
    expect(renderPublicationFragment({ ...SPEC, attribution: { clientApp: 'app-1.example' } }).xml).toContain('a=app-1.example');
    expect(() => renderPublicationFragment({ ...SPEC, limits: { tokenQuota: { amount: 5, period: 'Hourly" foo="x' as never } } })).toThrow(/tokenQuota\.period/);
    expect(renderPublicationFragment({ ...SPEC, limits: { tokenQuota: { amount: 5, period: 'Hourly' } } }).xml).toContain('token-quota-period="Hourly"');
    expect(() => renderPublicationFragment({ ...SPEC, intake: { subscriptionKey: false } })).toThrow(/caller credential/);
    expect(() => renderPublicationFragment({ ...SPEC, limits: { tokensPerMinute: 0 } })).toThrow(/positive whole number/);
    expect(() => renderPublicationFragment({ ...SPEC, slug: 'Bad Slug' })).toThrow(/slug/);
  });

  it('the plane\'s own analyzer reads back what the renderer wrote: limit, auth method, llm flag, no externally authored elements', () => {
    const r = renderPublicationFragment({ ...SPEC, limits: { tokensPerMinute: 500, requestsPerMinute: 60 } });
    const a = analyzePolicy(r.xml);
    expect(a.facets.limits).toEqual(expect.arrayContaining([expect.objectContaining({ element: 'llm-token-limit', tokensPerMinute: 500 }), expect.objectContaining({ element: 'rate-limit-by-key', calls: 60 })]));
    expect(a.facets.authMethods).toEqual(['authentication-managed-identity']);
    expect(a.facets.llm).toBe(true);
    // Measured: the W1 analyzer's KNOWN set lacks `set-status` (used inside return-response), so the plane's own
    // 404/401 guards count as "externally authored". Anything ELSE appearing here would be a new gap.
    // Follow-up for observe/policy-analysis.ts (not owned by W2a).
    expect(a.externalElementNames).toEqual(['set-status']);
  });

  it('budgetCheck adds the block-list gate against the plane named value; off by default (breaks if the gate is always on or never rendered)', () => {
    expect(renderPublicationFragment(SPEC).xml).not.toContain('loom-blocked-cost-centers');
    const on = renderPublicationFragment({ ...SPEC, budgetCheck: true });
    expect(on.xml).toContain('{{loom-blocked-cost-centers}}');
    expect(on.xml).toContain('<value>budget</value>');
    expect(on.xml).toContain('<value>budget-list</value>');
    expect(on.facets.budgetCheck).toBe(true);
  });

  it('the facets change when the limit changes and the content digest follows the XML', () => {
    const a = renderPublicationFragment(SPEC);
    const b = renderPublicationFragment({ ...SPEC, limits: { tokensPerMinute: 600 } });
    expect(a.facets.tokensPerMinute).toBe(500);
    expect(b.facets.tokensPerMinute).toBe(600);
    expect(b.sha256).not.toBe(a.sha256);
  });
});

describe('renderApiPolicy()', () => {
  it('is a thin include-fragment policy with forward-request in the backend section', () => {
    const r = renderApiPolicy({ fragmentId: publicationFragmentId('gpt4o') });
    expect(r.xml).toBe([
      '<policies>', '  <inbound>', '    <base />', '    <include-fragment fragment-id="loom-pub-gpt4o" />', '  </inbound>',
      '  <backend>', '    <forward-request />', '  </backend>', '  <outbound>', '    <base />', '  </outbound>', '  <on-error>', '    <base />', '  </on-error>', '</policies>', '',
    ].join('\n'));
    expect(analyzePolicy(r.xml).facets.includedFragments).toEqual(['loom-pub-gpt4o']);
  });

  it('retry wraps forward-request; a non plane fragment id is refused', () => {
    const r = renderApiPolicy({ fragmentId: 'loom-pub-x', retry: { count: 2, intervalSeconds: 1 } });
    expect(r.xml).toContain('<retry condition="@(context.Response.StatusCode == 429 || context.Response.StatusCode &gt;= 500)" count="2" interval="1" first-fast-retry="true">');
    expect(r.xml).toContain('<forward-request buffer-request-body="true" />');
    expect(() => renderApiPolicy({ fragmentId: 'customer-fragment' })).toThrow(/plane fragment id/);
  });
});
