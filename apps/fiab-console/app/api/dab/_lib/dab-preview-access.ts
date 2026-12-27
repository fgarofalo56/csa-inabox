/**
 * Who may use the preview of a Data API, and under which role.
 *
 * One preview runtime serves the entities of every Data API item. A preview
 * needs access to its item. It runs as `anonymous`, the role every caller of the
 * runtime has. Another role is for a tenant admin, or for an editor of the item
 * who reads, over REST, an entity of that item, under a role the entity grants.
 * Both come from the server's record of what was applied to the runtime, not
 * from the saved configuration, which editors change.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { jerr } from '../../items/_lib/item-crud';
import type { DabConfig, DabEntity } from './dab-config-model';
import type { DabMergeResult } from './dab-merge';

const ITEM_TYPE = 'data-api-builder';
const ANONYMOUS = 'anonymous';

/** An entity on the runtime that answers on a path of its own, and the roles it grants. */
export interface AppliedEntity { name: string; path: string; roles: string[] }
/** Server-owned item state: the item's entities on the runtime. Written only by apply-to-runtime. */
export const DAB_APPLIED_KEY = 'dabApplied';

export interface DabPreview { canWrite: boolean; entities: DabEntity[] | null; applied: AppliedEntity[] }

const entitiesOf = (cfg: unknown): DabEntity[] | null => {
  const list = (cfg as DabConfig | undefined)?.entities;
  return Array.isArray(list) ? list.filter((e) => typeof e?.name === 'string') : null;
};

/** The item to preview, or a 404 when `session` cannot open it. */
export async function dabPreviewItem(session: SessionPayload, id: string): Promise<{ preview: DabPreview } | { denied: NextResponse }> {
  const access = await resolveItemAccessByOid(session, id, ITEM_TYPE);
  if (!access) return { denied: jerr('This Data API item was not found, or you do not have access to it. Save it first, or ask its owner for access.', 404) };
  const state = access.item.state as Record<string, unknown> | undefined;
  const applied = state?.[DAB_APPLIED_KEY];
  return {
    preview: {
      canWrite: access.canWrite,
      entities: entitiesOf(state?.dabConfig),
      applied: Array.isArray(applied) ? (applied as AppliedEntity[]) : [],
    },
  };
}

/** The REST path an entity answers on (mirrors the editor's pick). */
export function entityRestPath(e: Pick<DabEntity, 'name' | 'rest'>): string {
  const p = e.rest?.path || `/${e.name.toLowerCase()}`;
  return p.startsWith('/') ? p : `/${p}`;
}

/** True when `segment` is empty or names one row: `/column/value`, once or more, without "." or ".." segments. */
export function isKeySegment(segment: string): boolean {
  if (!segment) return true;
  if (!/^\/[^/?#]+(\/[^/?#]+)*$/.test(segment)) return false;
  let path: string;
  try { path = decodeURIComponent(segment); } catch { return false; }
  // Encoded twice, a character could still change the path on the runtime.
  return !/[\\\x00-\x1f]/.test(path) && !/%(2e|2f|5c)/i.test(path) && !path.split('/').some((s) => s === '.' || s === '..');
}

/**
 * The record of `itemId` for a merged configuration. An entity is left out when
 * another one of the runtime has its name, or a path at or below its own.
 */
export function appliedEntities(merged: Pick<DabMergeResult, 'config' | 'owners'>, itemId: string): AppliedEntity[] {
  const all = merged.config.entities.map((e) => ({ e, name: e.name.trim(), path: entityRestPath(e).toLowerCase() }));
  return all
    .filter((a) => merged.owners.get(a.name) === itemId && !all.some((o) => o !== a
      && (o.name.toLowerCase() === a.name.toLowerCase() || o.path === a.path || o.path.startsWith(`${a.path}/`))))
    .map(({ e, name, path }) => ({ name, path, roles: (e.permissions ?? []).map((p) => String(p?.role ?? '')).filter(Boolean) }));
}

const refusedRole = (session: SessionPayload, role: string, why: string) => requireTenantAdmin(session, {
  reason: `The preview cannot run as the role "${role}": ${why}`,
  remediation: 'Leave the role empty to preview as anonymous, or ask a tenant admin.',
});

/**
 * The role a preview runs as (undefined for anonymous), or a refusal. `rest`
 * names the entity a REST read asks for; a GraphQL query has none, since its
 * text can name any entity of the runtime.
 */
export async function dabPreviewRole(
  session: SessionPayload, preview: DabPreview, asked: unknown, rest?: { restBasePath: string; entityPath: string; pkSegment: string },
): Promise<{ role?: string } | { denied: NextResponse }> {
  const role = String(asked ?? '').trim();
  if (!role || role.toLowerCase() === ANONYMOUS) return {};
  if (isTenantAdmin(session)) return { role };
  const refuse = (why: string) => ({ denied: refusedRole(session, role, why)! });
  if (!rest) return refuse('a GraphQL query can name every entity of the shared runtime, so only a tenant admin can choose its role.');
  if (!preview.canWrite) return refuse('choosing a role needs edit access to this Data API item.');
  const path = rest.entityPath.toLowerCase();
  const own = preview.applied.find((e) => e.path === path);
  // One segment each, so the address cannot lead into another entity.
  if (!own || !/^\/[\w-]+$/.test(path) || !/^\/[\w-]+$/.test(rest.restBasePath)) {
    return refuse('Loom has no record that this path was applied to the preview runtime as an entity of this Data API item alone. A tenant admin applies the entities.');
  }
  // The address that is sent, with the row, stays below the path of that entity.
  if (rest.pkSegment && !`${path}${rest.pkSegment}`.startsWith(`${path}/`)) return refuse('the address leads out of that entity.');
  const granted = own.roles.find((r) => r.toLowerCase() === role.toLowerCase());
  return granted ? { role: granted } : refuse(`the entity "${own.name}" does not define it.`);
}
