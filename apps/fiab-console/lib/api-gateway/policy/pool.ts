/**
 * Model pool renderers (W7-1, ADR-003 / ADR-005, architecture section 5 row `loom-pool-<slug>`).
 *
 * `renderPoolFragment(spec)`  -> `loom-pool-<slug>`: the publication fragment's inbound content (operation guard,
 *   credential intake, cost-center, attribution trace, limits, credential strip, backend auth). Breaker and
 *   preferential pools end with `set-backend-service` on the APIM backend pool; linear pools select a member
 *   per attempt in the API policy, so the fragment ends without one.
 * `renderPoolApiPolicy(spec)` -> the API-scope policy: include the fragment, then `retry` (first-fast-retry,
 *   request body buffered, response NOT buffered so streams pass) around `forward-request` with a per-attempt
 *   `trace loom-attempt v=1`; outbound strips member-identifying response headers and KEEPS `Retry-After`.
 *
 * Pure. XML is written to APIM and discarded; callers keep `facets` and `sha256`.
 * Design: microsoft/mosaic-apim ADR 0024 (MIT), Loom naming. The Mosaic Python source was not readable (see
 * common.ts), so this is written from the ADR summary and the Microsoft Learn policy references.
 *
 * NOT verified live: (1) that `context.Variables` set inside `retry` persists between attempts; (2) that
 * `context.Request.Url.Host` after a backend-pool `forward-request` names the member that answered (the trace
 * falls back to `-` and health then reports pool-level numbers only); (3) the exact set of response headers an
 * Azure OpenAI account returns that identify a member. pool-probe.mjs measures (1) and (2) on a live gateway.
 */
import { renderPublicationFragment, type PublicationFragmentSpec } from './publication';
import { PLANE_PREFIX, PolicyRenderError, poolFragmentId, sha256Hex, stripHeaderXml, traceValue, xmlEscape, type RenderedPolicy } from './common';
import { ATTEMPT_TRACE_SOURCE } from '../telemetry/attempts';
import type { BreakerPreset, PoolRouting } from '../pools/types';

export const ATTEMPT_VARIABLE = `${PLANE_PREFIX}-pool-attempt`;

/**
 * Response headers that identify WHICH member answered (region, deployment). Removed in the outbound section so a
 * caller learns nothing about the pool's makeup. `Retry-After` is deliberately absent: a throttled caller needs it.
 */
export const MEMBER_IDENTIFYING_HEADERS = ['x-ms-region', 'x-ms-deployment-name', 'azureml-model-deployment', 'x-ms-model-name'] as const;

/** Status codes that move a request to the next member. `throttling` retries 429 only. */
export const cascadeStatuses = (preset: BreakerPreset): number[] => (preset === 'throttling' ? [429] : [429, 500, 502, 503, 504]);

export interface PoolPolicyMember {
  /** APIM backend id of this member. */
  backendId: string;
}

export interface PoolPolicySpec extends Omit<PublicationFragmentSpec, 'backendId'> {
  routing: PoolRouting;
  breakerPreset: BreakerPreset;
  /** The APIM backend pool id (breaker, preferential). Required for those routings, unused for linear. */
  backendPoolId?: string;
  /** Members in the order they are tried (linear) or listed (backend pool). */
  members: PoolPolicyMember[];
}

const BACKEND_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

function validate(spec: PoolPolicySpec): void {
  if (spec.members.length < 2) throw new PolicyRenderError('invalidSpec', 'A pool policy needs at least two members');
  if (spec.routing === 'linear' && spec.members.length > 10) throw new PolicyRenderError('invalidSpec', 'A linear pool makes at most 10 attempts');
  if (spec.members.length > 30) throw new PolicyRenderError('invalidSpec', 'A backend pool holds at most 30 members');
  for (const m of spec.members) {
    if (!BACKEND_ID_RE.test(m.backendId)) throw new PolicyRenderError('invalidSpec', `member backend id "${m.backendId}" is not a valid APIM backend id`);
  }
  if (spec.routing !== 'linear' && !(spec.backendPoolId && BACKEND_ID_RE.test(spec.backendPoolId))) {
    throw new PolicyRenderError('invalidSpec', `${spec.routing} pools route through an APIM backend pool: backendPoolId is required`);
  }
}

const BACKEND_LINE = /^\s*<set-backend-service backend-id="[^"]*" \/>\n/m;

export function renderPoolFragment(spec: PoolPolicySpec): RenderedPolicy {
  validate(spec);
  const base = renderPublicationFragment({ ...spec, backendId: spec.backendPoolId ?? spec.members[0].backendId });
  const baseId = `loom-pub-${spec.slug}`;
  const id = poolFragmentId(spec.slug);
  if (!base.xml.includes(`<!-- ${baseId}:`) || !BACKEND_LINE.test(base.xml)) {
    // The publication renderer changed shape underneath us: fail loudly instead of writing a pool fragment that routes wrongly.
    throw new PolicyRenderError('invalidSpec', 'The publication fragment no longer has the expected comment and backend lines; the pool renderer needs updating.');
  }
  let xml = base.xml.replace(`<!-- ${baseId}:`, `<!-- ${id}:`);
  // Linear: the member is chosen per attempt inside `retry` (API policy), so the fragment must not pin a backend.
  if (spec.routing === 'linear') xml = xml.replace(BACKEND_LINE, '');
  const sha256 = sha256Hex(xml);
  return {
    xml,
    sha256,
    warnings: base.warnings,
    facets: {
      ...base.facets,
      kind: 'pool-fragment',
      fragmentId: id,
      routing: spec.routing,
      backend: spec.routing === 'linear' ? null : (spec.backendPoolId ?? null),
      members: spec.members.length,
      contentSha256: sha256,
    },
  };
}

export interface PoolApiPolicySpec {
  slug: string;
  gatewayId: string;
  routing: PoolRouting;
  breakerPreset: BreakerPreset;
  members: PoolPolicyMember[];
}


export function renderPoolApiPolicy(spec: PoolApiPolicySpec): RenderedPolicy {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(spec.slug)) throw new PolicyRenderError('invalidSpec', `slug "${spec.slug}" must be lower-case letters, digits and hyphens`);
  if (spec.members.length < 2) throw new PolicyRenderError('invalidSpec', 'A pool policy needs at least two members');
  if (spec.routing === 'linear' && spec.members.length > 10) throw new PolicyRenderError('invalidSpec', 'A linear pool makes at most 10 attempts');
  for (const m of spec.members) if (!BACKEND_ID_RE.test(m.backendId)) throw new PolicyRenderError('invalidSpec', `member backend id "${m.backendId}" is not a valid APIM backend id`);

  const statuses = cascadeStatuses(spec.breakerPreset);
  // One retry per other member, never more than 9 retries (10 attempts).
  const retries = Math.min(spec.members.length - 1, 9);
  const cond = statuses.map((s) => `context.Response.StatusCode == ${s}`).join(' || ');
  const attempt = `(int)context.Variables[&quot;${ATTEMPT_VARIABLE}&quot;]`;
  const g = traceValue(spec.gatewayId);
  const p = traceValue(spec.slug);
  const L: string[] = [];
  const add = (indent: number, s: string) => L.push(`${'  '.repeat(indent)}${s}`);

  add(0, '<policies>');
  add(1, '<inbound>');
  add(2, '<base />');
  add(2, `<include-fragment fragment-id="${xmlEscape(poolFragmentId(spec.slug))}" />`);
  add(1, '</inbound>');
  add(1, '<backend>');
  add(2, `<retry condition="@(${cond})" count="${retries}" interval="1" first-fast-retry="true">`);
  add(3, `<set-variable name="${ATTEMPT_VARIABLE}" value="@(context.Variables.ContainsKey(&quot;${ATTEMPT_VARIABLE}&quot;) ? (int)context.Variables[&quot;${ATTEMPT_VARIABLE}&quot;] + 1 : 1)" />`);
  if (spec.routing === 'linear') {
    add(3, '<choose>');
    spec.members.slice(0, -1).forEach((m, i) => {
      add(4, `<when condition="@(${attempt} == ${i + 1})"><set-backend-service backend-id="${xmlEscape(m.backendId)}" /></when>`);
    });
    add(4, `<otherwise><set-backend-service backend-id="${xmlEscape(spec.members[spec.members.length - 1].backendId)}" /></otherwise>`);
    add(3, '</choose>');
  }
  add(3, '<forward-request buffer-request-body="true" buffer-response="false" />');
  // After the forward so the status is that of THIS attempt. Internal trace: it may name the member, the caller never sees it.
  add(3, `<trace source="${ATTEMPT_TRACE_SOURCE}" severity="information">`);
  add(4, `<message>@(&quot;${ATTEMPT_TRACE_SOURCE} v=1 g=${xmlEscape(g)} p=${xmlEscape(p)} n=&quot; + ${attempt} + &quot; s=&quot; + context.Response.StatusCode + &quot; m=&quot; + (context.Request.Url?.Host ?? &quot;-&quot;))</message>`);
  add(3, '</trace>');
  add(2, '</retry>');
  add(1, '</backend>');
  add(1, '<outbound>');
  add(2, '<base />');
  for (const h of MEMBER_IDENTIFYING_HEADERS) add(2, stripHeaderXml(h));
  add(1, '</outbound>');
  add(1, '<on-error>');
  add(2, '<base />');
  add(1, '</on-error>');
  add(0, '</policies>');
  const xml = L.join('\n') + '\n';
  const sha256 = sha256Hex(xml);
  return {
    xml,
    sha256,
    warnings: [],
    facets: {
      kind: 'pool-api-policy',
      includedFragment: poolFragmentId(spec.slug),
      routing: spec.routing,
      retries,
      cascadeStatuses: statuses,
      strippedResponseHeaders: [...MEMBER_IDENTIFYING_HEADERS],
      contentSha256: sha256,
    },
  };
}
