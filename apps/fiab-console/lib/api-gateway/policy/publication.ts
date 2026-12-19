/**
 * Publication fragment + thin API policy renderers (W2-2, ADR-003).
 *
 * `renderPublicationFragment(spec)` -> the `loom-pub-<slug>` policy fragment (inbound content only).
 * `renderApiPolicy(spec)` -> the thin API-scope policy: `<include-fragment>` plus the backend/outbound
 * sections that cannot live in a fragment (`forward-request`, optionally inside `retry`).
 *
 * Pure. The XML is written to APIM and discarded; callers keep `facets` and `sha256`.
 * Design: microsoft/mosaic-apim ADR 0010 / 0018 (MIT), Loom naming. See common.ts for the attribution note.
 *
 * NOT verified live: the `budgetCheck` branch hashes the cost-center id inside a policy expression with
 * System.Security.Cryptography; it is OFF by default and the W5 receipt must prove the gateway accepts it.
 */
import type { ApiShape } from '../shapes/types';
import { SHAPES } from '../shapes';
import {
  BLOCK_LIST_NAMED_VALUE, CALLER_CREDENTIAL_HEADERS, METRIC_NAMESPACE, PLANE_HEADER_PREFIX, PLANE_PREFIX,
  PolicyRenderError, publicationFragmentId, sha256Hex, stripHeaderXml, tokenPoliciesSupported, traceValue, xmlEscape,
  type RenderedPolicy, type TierCapabilities,
} from './common';

const QUOTA_PERIODS = ['Hourly', 'Daily', 'Weekly', 'Monthly', 'Yearly'] as const;
export type QuotaPeriod = (typeof QUOTA_PERIODS)[number];

export interface PublicationFragmentSpec {
  /** Slug of the publication; the fragment is `loom-pub-<slug>`. */
  slug: string;
  shape: ApiShape;
  /** Gateway id (trace metadata). */
  gatewayId: string;
  /** APIM backend id the fragment routes to (`set-backend-service`). */
  backendId: string;
  tier: TierCapabilities;
  /** How the gateway authenticates to the model backend. */
  auth:
    | { mode: 'managedIdentity'; audience: string }
    | { mode: 'key'; /** Named value holding the key (Key Vault backed); referenced as {{name}}. */ namedValue: string };
  /** How callers authenticate to the gateway. At least one. */
  intake: {
    subscriptionKey: boolean;
    entra?: { tenantId: string; audience: string; roles?: string[] };
  };
  limits?: { tokensPerMinute?: number; tokenQuota?: { amount: number; period: QuotaPeriod }; requestsPerMinute?: number };
  attribution?: { model?: string; clientApp?: string };
  /** Enforce the plane-written block list (named value `loom-blocked-cost-centers`). Default off; see file header. */
  budgetCheck?: boolean;
}

const posInt = (n: unknown, what: string): number => {
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) throw new PolicyRenderError('invalidSpec', `${what} must be a positive whole number`);
  return n;
};

const COUNTER_KEY = '@(context.Subscription?.Id ?? context.Request.IpAddress)';

function validate(spec: PublicationFragmentSpec): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(spec.slug)) throw new PolicyRenderError('invalidSpec', `slug "${spec.slug}" must be lower-case letters, digits and hyphens`);
  if (!spec.backendId) throw new PolicyRenderError('invalidSpec', 'backendId is required');
  if (!spec.intake.subscriptionKey && !spec.intake.entra) throw new PolicyRenderError('invalidSpec', 'At least one caller credential (subscription key or Entra token) must be enabled');
  if (spec.auth.mode === 'key' && !/^[A-Za-z0-9._-]+$/.test(spec.auth.namedValue)) throw new PolicyRenderError('invalidSpec', 'auth.namedValue must be a named value id');
  // model / clientApp land inside a C# string literal in the trace expression: no quotes, backslashes or spaces.
  for (const [k, v] of Object.entries(spec.attribution ?? {})) {
    if (v !== undefined && v !== '' && !/^[A-Za-z0-9._:/-]+$/.test(v)) throw new PolicyRenderError('invalidSpec', `attribution.${k} may only contain letters, digits and . _ : / -`);
  }
  if (spec.limits?.tokensPerMinute !== undefined) posInt(spec.limits.tokensPerMinute, 'tokensPerMinute');
  if (spec.limits?.requestsPerMinute !== undefined) posInt(spec.limits.requestsPerMinute, 'requestsPerMinute');
  if (spec.limits?.tokenQuota) {
    posInt(spec.limits.tokenQuota.amount, 'tokenQuota.amount');
    // The period is written into an XML attribute: whitelist it, never escape-and-hope.
    if (!QUOTA_PERIODS.includes(spec.limits.tokenQuota.period)) throw new PolicyRenderError('invalidSpec', `tokenQuota.period must be one of ${QUOTA_PERIODS.join(', ')}`);
  }
}

export function renderPublicationFragment(spec: PublicationFragmentSpec): RenderedPolicy {
  validate(spec);
  const shape = SHAPES[spec.shape];
  const tokens = tokenPoliciesSupported(spec.tier); // throws on an unknown tier (D25)
  const warnings: string[] = [];
  const L: string[] = [];
  const add = (indent: number, s: string) => L.push(`${'  '.repeat(indent)}${s}`);
  const fragmentId = publicationFragmentId(spec.slug);

  add(0, '<fragment>');
  add(1, `<!-- ${fragmentId}: written by CSA Loom. Edits are overwritten on the next apply and show as drift. -->`);

  // 1. Operation guard: only the shape's curated operations pass.
  const ids = shape.operations.map((o) => `&quot;${xmlEscape(o.id)}&quot;`).join(', ');
  add(1, `<choose>`);
  add(2, `<when condition="@(!new[] { ${ids} }.Contains(context.Operation.Id))">`);
  add(3, `<return-response><set-status code="404" reason="Not Found" /></return-response>`);
  add(2, `</when>`);
  add(1, `</choose>`);

  // 2. Credential intake.
  const entra = spec.intake.entra;
  const authMethods: string[] = [];
  const entraXml = (indent: number) => {
    if (!entra) return;
    add(indent, `<validate-azure-ad-token tenant-id="${xmlEscape(entra.tenantId)}" failed-validation-httpcode="401" failed-validation-error-message="Unauthorized">`);
    add(indent + 1, `<audiences><audience>${xmlEscape(entra.audience)}</audience></audiences>`);
    if (entra.roles?.length) {
      add(indent + 1, `<required-claims><claim name="roles" match="any">${entra.roles.map((r) => `<value>${xmlEscape(r)}</value>`).join('')}</claim></required-claims>`);
    }
    add(indent, `</validate-azure-ad-token>`);
  };
  const noKey = `<return-response><set-status code="401" reason="Unauthorized" /></return-response>`;
  if (spec.intake.subscriptionKey && entra) {
    authMethods.push('subscriptionKey', 'entra');
    add(1, `<choose>`);
    add(2, `<when condition="@(context.Request.Headers.GetValueOrDefault(&quot;Authorization&quot;, &quot;&quot;).StartsWith(&quot;Bearer &quot;))">`);
    entraXml(3);
    add(2, `</when>`);
    add(2, `<when condition="@(context.Subscription == null)">`);
    add(3, noKey);
    add(2, `</when>`);
    add(1, `</choose>`);
  } else if (entra) {
    authMethods.push('entra');
    entraXml(1);
  } else {
    authMethods.push('subscriptionKey');
    add(1, `<choose>`);
    add(2, `<when condition="@(context.Subscription == null)">`);
    add(3, noKey);
    add(2, `</when>`);
    add(1, `</choose>`);
  }

  // 3. Cost-center resolution + optional budget check.
  add(1, `<set-variable name="${PLANE_PREFIX}-cost-center" value="@(context.Request.Headers.GetValueOrDefault(&quot;${PLANE_HEADER_PREFIX}cost-center&quot;, &quot;&quot;))" />`);
  if (spec.budgetCheck) {
    const nv = `{{${BLOCK_LIST_NAMED_VALUE}}}`;
    add(1, `<choose>`);
    add(2, `<when condition="@(string.IsNullOrWhiteSpace(&quot;${nv}&quot;))">`);
    add(3, `<return-response><set-status code="503" reason="Service Unavailable" /><set-header name="${PLANE_HEADER_PREFIX}reason" exists-action="override"><value>budget-list</value></set-header></return-response>`);
    add(2, `</when>`);
    add(2, `<when condition="@{ var cc = (string)context.Variables[&quot;${PLANE_PREFIX}-cost-center&quot;]; if (cc == &quot;&quot;) { return false; } using (var sha = System.Security.Cryptography.SHA256.Create()) { var h = BitConverter.ToString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(cc))).Replace(&quot;-&quot;, &quot;&quot;).ToLowerInvariant().Substring(0, 12); return (&quot;,&quot; + &quot;${nv}&quot; + &quot;,&quot;).Contains(&quot;,&quot; + h + &quot;,&quot;); } }">`);
    add(3, `<return-response><set-status code="403" reason="Forbidden" /><set-header name="${PLANE_HEADER_PREFIX}reason" exists-action="override"><value>budget</value></set-header></return-response>`);
    add(2, `</when>`);
    add(1, `</choose>`);
  }

  // 4. Attribution trace. Every metadata value is `-` when absent (ADR-003 decision 6).
  const att = spec.attribution ?? {};
  const g = traceValue(spec.gatewayId);
  const m = traceValue(att.model);
  const a = traceValue(att.clientApp);
  add(1, `<trace source="${PLANE_PREFIX}-attribution" severity="information">`);
  add(2, `<message>@(&quot;${PLANE_PREFIX}-attribution v=1 g=&quot; + (context.Subscription?.Id ?? &quot;-&quot;) + &quot; m=-&quot; + &quot; a=${xmlEscape(a)}&quot; + &quot; r=-&quot;)</message>`);
  add(2, `<metadata name="gateway" value="${xmlEscape(g)}" />`);
  add(2, `<metadata name="model" value="${xmlEscape(m)}" />`);
  add(2, `<metadata name="client-app" value="${xmlEscape(a)}" />`);
  add(1, `</trace>`);

  // 5. Limits. Token metering only where the tier supports it (D25); otherwise call limits + a warning.
  const lim = spec.limits ?? {};
  const elements: string[] = [];
  if (tokens && (lim.tokensPerMinute !== undefined || lim.tokenQuota)) {
    const attrs = [`counter-key="${COUNTER_KEY.replace(/"/g, '&quot;')}"`];
    if (lim.tokensPerMinute !== undefined) attrs.push(`tokens-per-minute="${lim.tokensPerMinute}"`);
    if (lim.tokenQuota) attrs.push(`token-quota="${lim.tokenQuota.amount}"`, `token-quota-period="${lim.tokenQuota.period}"`);
    attrs.push('estimate-prompt-tokens="false"');
    add(1, `<llm-token-limit ${attrs.join(' ')} />`);
    elements.push('llm-token-limit');
  } else if (!tokens && (lim.tokensPerMinute !== undefined || lim.tokenQuota)) {
    warnings.push(`Token limits are not enforced on a ${spec.tier.tier} gateway (token metering needs a v2 tier with LLM policies); only the request limit applies.`);
  }
  if (lim.requestsPerMinute !== undefined) {
    add(1, `<rate-limit-by-key calls="${lim.requestsPerMinute}" renewal-period="60" counter-key="${COUNTER_KEY.replace(/"/g, '&quot;')}" />`);
    elements.push('rate-limit-by-key');
  }
  if (tokens) {
    add(1, `<llm-emit-token-metric namespace="${METRIC_NAMESPACE}">`);
    add(2, `<dimension name="API ID" />`);
    add(2, `<dimension name="Subscription ID" />`);
    add(1, `</llm-emit-token-metric>`);
    elements.push('llm-emit-token-metric');
  }

  // 6. Strip caller credentials and plane headers, then authenticate to the backend.
  for (const h of CALLER_CREDENTIAL_HEADERS) add(1, stripHeaderXml(h));
  add(1, stripHeaderXml(`${PLANE_HEADER_PREFIX}cost-center`));
  if (spec.auth.mode === 'managedIdentity') {
    add(1, `<authentication-managed-identity resource="${xmlEscape(spec.auth.audience)}" />`);
  } else {
    add(1, `<set-header name="${xmlEscape(shape.keyHeader)}" exists-action="override"><value>{{${spec.auth.namedValue}}}</value></set-header>`);
  }
  add(1, `<set-backend-service backend-id="${xmlEscape(spec.backendId)}" />`);
  add(0, '</fragment>');

  const xml = L.join('\n') + '\n';
  const sha256 = sha256Hex(xml);
  return {
    xml,
    sha256,
    warnings,
    facets: {
      kind: 'publication-fragment',
      fragmentId,
      shape: spec.shape,
      shapeVersion: shape.version,
      backend: spec.backendId,
      backendAuth: spec.auth.mode,
      intake: authMethods,
      tokenPolicies: tokens,
      tokensPerMinute: lim.tokensPerMinute ?? null,
      tokenQuota: lim.tokenQuota ? `${lim.tokenQuota.amount}/${lim.tokenQuota.period}` : null,
      requestsPerMinute: lim.requestsPerMinute ?? null,
      budgetCheck: !!spec.budgetCheck,
      operations: shape.operations.map((o) => o.id),
      policyElements: elements,
      contentSha256: sha256,
    },
  };
}

export interface ApiPolicySpec {
  fragmentId: string;
  /** Retry on throttling / transient backend errors (forward-request must sit inside `retry`, so it cannot be in the fragment). */
  retry?: { count: number; intervalSeconds: number };
}

/** The thin API policy: include the fragment, forward the request. */
export function renderApiPolicy(spec: ApiPolicySpec): RenderedPolicy {
  if (!/^loom-[a-z]+-[a-z0-9-]+$/.test(spec.fragmentId)) throw new PolicyRenderError('invalidSpec', `fragmentId "${spec.fragmentId}" is not a plane fragment id`);
  const backend = spec.retry
    ? [
        `    <retry condition="@(context.Response.StatusCode == 429 || context.Response.StatusCode &gt;= 500)" count="${posInt(spec.retry.count, 'retry.count')}" interval="${posInt(spec.retry.intervalSeconds, 'retry.intervalSeconds')}" first-fast-retry="true">`,
        `      <forward-request buffer-request-body="true" />`,
        `    </retry>`,
      ]
    : [`    <forward-request />`];
  const xml = [
    '<policies>',
    '  <inbound>',
    '    <base />',
    `    <include-fragment fragment-id="${xmlEscape(spec.fragmentId)}" />`,
    '  </inbound>',
    '  <backend>',
    ...backend,
    '  </backend>',
    '  <outbound>',
    '    <base />',
    '  </outbound>',
    '  <on-error>',
    '    <base />',
    '  </on-error>',
    '</policies>',
    '',
  ].join('\n');
  const sha256 = sha256Hex(xml);
  return {
    xml,
    sha256,
    warnings: [],
    facets: { kind: 'api-policy', includedFragment: spec.fragmentId, retry: spec.retry ? `${spec.retry.count}x${spec.retry.intervalSeconds}s` : null, contentSha256: sha256 },
  };
}
