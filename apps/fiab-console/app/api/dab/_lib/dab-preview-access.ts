/**
 * Who may use the preview of a Data API, and under which role.
 *
 * One preview runtime serves the entities of every Data API item. A preview
 * needs access to its item. It runs as `anonymous`, the role every caller of the
 * runtime has. Another role is for a tenant admin, or for an editor of the item
 * who reads, over REST, an entity only that item defines, under a role the
 * entity grants.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { jerr } from '../../items/_lib/item-crud';
import type { DabConfig, DabEntity } from './dab-config-model';

const ITEM_TYPE = 'data-api-builder';
const ANONYMOUS = 'anonymous';

export interface DabPreview { id: string; canWrite: boolean; entities: DabEntity[] | null }

const entitiesOf = (cfg: unknown): DabEntity[] | null => {
  const list = (cfg as DabConfig | undefined)?.entities;
  return Array.isArray(list) ? list.filter((e) => typeof e?.name === 'string') : null;
};

/** The item to preview, or a 404 when `session` cannot open it. */
export async function dabPreviewItem(session: SessionPayload, id: string): Promise<{ preview: DabPreview } | { denied: NextResponse }> {
  const access = await resolveItemAccessByOid(session, id, ITEM_TYPE);
  if (!access) return { denied: jerr('This Data API item was not found, or you do not have access to it. Save it first, or ask its owner for access.', 404) };
  const state = access.item.state as Record<string, unknown> | undefined;
  return { preview: { id: access.item.id, canWrite: access.canWrite, entities: entitiesOf(state?.dabConfig) } };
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

/** True when an entity of another Data API item has this name, or a path at or below `path`. */
async function definedElsewhere(id: string, name: string, path: string): Promise<boolean> {
  const { resources } = await (await itemsContainer()).items
    .query<{ id: string; dabConfig?: unknown }>({
      query: 'SELECT c.id, c.state.dabConfig AS dabConfig FROM c WHERE c.itemType = @t',
      parameters: [{ name: '@t', value: ITEM_TYPE }],
    })
    .fetchAll();
  return resources.some((o) => o.id !== id && (entitiesOf(o.dabConfig) ?? []).some((e) => {
    const other = entityRestPath(e).toLowerCase();
    return e.name.toLowerCase() === name.toLowerCase() || other === path || other.startsWith(`${path}/`);
  }));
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
  const own = (preview.entities ?? []).filter((e) => entityRestPath(e).toLowerCase() === path);
  // One segment each, so the address cannot lead into another entity.
  if (own.length !== 1 || !/^\/[\w-]+$/.test(path) || !/^\/[\w-]+$/.test(rest.restBasePath)) {
    return refuse('the path is not the path of one entity of this Data API item.');
  }
  // The address that is sent, with the row, stays below the path of that entity.
  if (rest.pkSegment && !`${path}${rest.pkSegment}`.startsWith(`${path}/`)) return refuse('the address leads out of that entity.');
  const granted = own[0].permissions?.find((p) => p.role?.toLowerCase() === role.toLowerCase());
  if (!granted) return refuse(`the entity "${own[0].name}" does not define it.`);
  if (await definedElsewhere(preview.id, own[0].name, path)) {
    return refuse(`another Data API item also defines an entity named "${own[0].name}" or its path, and the shared runtime serves one of them.`);
  }
  return { role: granted.role };
}
