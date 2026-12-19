/**
 * purviewName(kind, loomName, id, taken) - the one pure name sanitiser (DESIGN s5.1).
 *
 * Purview data-source and scan names must match ^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$ and be
 * 3..63 characters (Learn, Run Scan 2023-09-01): letters, digits, single hyphens only. No
 * underscore, no leading/trailing hyphen. Ruleset names: 63 chars, no spaces (the same
 * output satisfies it). Collection and ruleset names reuse the same output.
 *
 * Deterministic: the same (loomName, id) always yields the same name. A short stable suffix
 * (6 hex of sha256(id)) is appended ONLY when the candidate is already owned by a different
 * id (`taken` maps purviewName -> owner id), and the base is cut so the total stays <= 63.
 */
import { createHash } from 'node:crypto';
import { trimEdges } from '@/lib/util/trim';

export type PurviewNameKind = 'source' | 'scan' | 'ruleset' | 'collection';

export const PURVIEW_NAME_MAX = 63;
export const PURVIEW_NAME_MIN = 3;
export const PURVIEW_NAME_RE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;

export function stableSuffix(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 6);
}

export function sanitizePurviewName(loomName: string): string {
  const dashed = loomName
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-');
  return trimEdges(dashed, '-');
}

function cut(base: string, max: number): string {
  return trimEdges(base.slice(0, max), '-');
}

export function purviewName(
  kind: PurviewNameKind,
  loomName: string,
  id: string,
  taken: ReadonlyMap<string, string> = new Map(),
): string {
  const suffix = stableSuffix(id);
  let base = cut(sanitizePurviewName(loomName), PURVIEW_NAME_MAX);
  // Too short (or nothing left after sanitising, e.g. an all-symbol or CJK name): kind + suffix.
  if (base.length < PURVIEW_NAME_MIN) base = `${kind}-${suffix}`;
  // Purview names are case-insensitive: `My-Store` and `my-store` collide.
  const lower = base.toLowerCase();
  let owner: string | undefined;
  for (const [k, v] of taken) if (k.toLowerCase() === lower && v !== id) owner = v;
  if (owner === undefined) return base;
  const room = PURVIEW_NAME_MAX - suffix.length - 1;
  return `${cut(base, room)}-${suffix}`;
}
