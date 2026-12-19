/**
 * API Gateway Plane - shared policy-renderer helpers (W2-2, ADR-003).
 *
 * Renderers are pure: `render(spec) -> { xml, facets, sha256 }`. The XML is written to APIM and
 * discarded; the plan keeps `facets` and `sha256`. Later renderers (MCP, pools, governed access)
 * IMPORT from here and never edit it.
 *
 * Design follows microsoft/mosaic-apim ADR 0004/0010/0018 (MIT) with Loom naming
 * (`mosaic-` -> `loom-`, `x-mosaic-` -> `x-loom-`). The Mosaic Python sources
 * (`integrations/policy.py`) were NOT readable when this was written (org SAML wall), so these
 * renderers are written from the ADRs, ARCHITECTURE.md section 5 and the Microsoft Learn policy
 * references, not transcribed; attribution is to the design, not to code.
 */
import { createHash } from 'node:crypto';
import type { FacetValue } from '../types';

/** Prefix of every fragment, named value, trace source and plane header the plane writes. */
export const PLANE_PREFIX = 'loom';
export const PLANE_HEADER_PREFIX = 'x-loom-';
/** Metric namespace for llm-emit-token-metric. */
export const METRIC_NAMESPACE = 'loom';
/** Named value holding the comma-separated blocked cost-center hash prefixes (written by W5). */
export const BLOCK_LIST_NAMED_VALUE = 'loom-blocked-cost-centers';

export interface RenderedPolicy {
  xml: string;
  /** Redacted, hashable description of what the XML enforces. No XML, no secrets. */
  facets: Record<string, FacetValue>;
  /** SHA-256 hex of `xml`. */
  sha256: string;
  /** Review-time warnings (a limit the tier cannot enforce, ...). Shown on the plan, not part of the XML. */
  warnings: string[];
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Escape text for an XML attribute value or element text. */
export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * ADR-003 decision 6 (Mosaic amendment 2026-10-01): an empty trace metadata value fails the call with
 * 500, so every value is written as `-` when absent or blank.
 */
export function traceValue(v: string | undefined | null): string {
  const t = (v ?? '').trim();
  return t === '' ? '-' : t;
}

/** Lower-case slug (a-z0-9 and single hyphens), <= 40 chars; throws when nothing usable remains. */
export function slugify(raw: string): string {
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  if (!s) throw new Error(`Cannot derive a slug from "${raw}"`);
  return s;
}

export const publicationFragmentId = (slug: string): string => `${PLANE_PREFIX}-pub-${slug}`;
export const mcpFragmentId = (slug: string): string => `${PLANE_PREFIX}-mcp-${slug}`;
export const poolFragmentId = (slug: string): string => `${PLANE_PREFIX}-pool-${slug}`;

/** True for a name this plane would have written; ownership still comes from the ownership record, never the name. */
export const isPlaneShapedName = (name: string): boolean => name.startsWith(`${PLANE_PREFIX}-`);

export type GatewayTier = 'v2' | 'classic' | 'consumption' | 'unknown';

export class PolicyRenderError extends Error {
  constructor(public readonly code: 'tierUnknown' | 'invalidSpec', message: string) {
    super(message);
    this.name = 'PolicyRenderError';
  }
}

export interface TierCapabilities {
  tier: GatewayTier;
  llmPolicies?: 'available' | 'unavailable' | 'unknown';
}

/**
 * D25: token metering (`llm-token-limit`, `llm-emit-token-metric`) only where the tier supports it:
 * v2 tiers with LLM policies not known to be unavailable. Classic and consumption get call limits and
 * a plan warning. An unknown tier blocks publishing until the access check has run.
 */
export function tokenPoliciesSupported(caps: TierCapabilities): boolean {
  if (caps.tier === 'unknown') {
    throw new PolicyRenderError('tierUnknown', 'The gateway tier is not known yet. Run the access check on the gateway before publishing.');
  }
  return caps.tier === 'v2' && caps.llmPolicies !== 'unavailable';
}

/** Header names stripped before a request is forwarded to a backend; shared by every renderer. */
export const CALLER_CREDENTIAL_HEADERS = ['Authorization', 'Ocp-Apim-Subscription-Key', 'api-key', 'x-api-key', 'subscription-key'] as const;

export const stripHeaderXml = (name: string): string => `<set-header name="${xmlEscape(name)}" exists-action="delete" />`;
