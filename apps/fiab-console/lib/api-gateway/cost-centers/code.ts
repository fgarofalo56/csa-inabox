/** Cost-center `code` rules (ADR-006 decision 1) and the deterministic workspace-code derivation. */

const CODE = /^[A-Za-z0-9._-]{1,64}$/;

/** 1-64 characters of letters, digits, dots, hyphens, underscores. Uniqueness is the caller's check. */
export function validateCode(code: unknown): string | undefined {
  if (typeof code !== 'string' || !CODE.test(code)) {
    return 'code must be 1-64 characters: letters, digits, dots, hyphens and underscores';
  }
  return undefined;
}

export const codeKey = (code: string): string => code.toLowerCase();

/** The workspace "slug": its name, lowercased, restricted to the code alphabet. Never empty. */
export function workspaceSlug(name: string | undefined, workspaceId: string): string {
  const base = (name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64)
    .replace(/[-._]+$/g, '');
  return base || `workspace-${idPrefix(workspaceId)}`;
}

const idPrefix = (id: string): string => id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase() || 'ws';

/**
 * Deterministic dedupe: the slug if free, else `<slug>-<first 8 of the workspace id>`, else a numeric
 * counter. The same (workspace, taken-set) always yields the same code.
 */
export function deriveWorkspaceCode(name: string | undefined, workspaceId: string, taken: ReadonlySet<string>): string {
  const slug = workspaceSlug(name, workspaceId);
  if (!taken.has(codeKey(slug))) return slug;
  const suffix = `-${idPrefix(workspaceId)}`;
  const withId = `${slug.slice(0, 64 - suffix.length)}${suffix}`;
  if (!taken.has(codeKey(withId))) return withId;
  for (let n = 2; ; n++) {
    const tail = `${suffix}-${n}`;
    const c = `${slug.slice(0, 64 - tail.length)}${tail}`;
    if (!taken.has(codeKey(c))) return c;
  }
}
