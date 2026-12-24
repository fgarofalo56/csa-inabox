/**
 * model-serving-item — load/persist helper for the `model-serving-endpoint`
 * Loom item, for a caller with access to it. `[id]` is the Cosmos GUID, NEVER a serving-endpoint name.
 *
 * The item's `state` holds:
 *   state.endpointName  — the bound serving endpoint (AML online endpoint /
 *                         Databricks serving endpoint) this item manages.
 *   state.modelName     — default registered-model name for create/deploy.
 *   state.modelVersion  — default model version.
 *   state.backend       — display hint ('aml' | 'databricks'); the ACTIVE backend
 *                         is resolved from env (resolveServingBackend), never here.
 *
 * No mocks — a real Cosmos query through the item access check.
 */
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const MODEL_SERVING_ITEM_TYPE = 'model-serving-endpoint';

export class ServingItemNotFoundError extends Error {
  readonly code = 'not_found';
  constructor(public itemId: string) {
    super(`Item ${itemId} (${MODEL_SERVING_ITEM_TYPE}) not found in this tenant.`);
    this.name = 'ServingItemNotFoundError';
  }
}

export class ServingItemReadOnlyError extends Error {
  readonly code = 'read_only';
  constructor() {
    super('Your role on this item is read-only. Ask its owner for edit access.');
    this.name = 'ServingItemReadOnlyError';
  }
}

export interface ServingItemBinding {
  endpointName?: string;
  modelName?: string;
  modelVersion?: string;
  item: WorkspaceItem;
}

/** Load a serving-endpoint item the caller can open (`read`) or edit (`write`). Throws otherwise. */
async function loadServingItem(itemId: string, session: SessionPayload, mode: 'read' | 'write'): Promise<WorkspaceItem> {
  const access = await resolveItemAccessByOid(session, itemId, MODEL_SERVING_ITEM_TYPE);
  if (!access) throw new ServingItemNotFoundError(itemId);
  if (mode === 'write' && !access.canWrite) throw new ServingItemReadOnlyError();
  return access.item;
}

/** Resolve the binding for a serving-endpoint item (throws not-found). */
export async function resolveServingItem(itemId: string, session: SessionPayload, mode: 'read' | 'write'): Promise<ServingItemBinding> {
  const item = await loadServingItem(itemId, session, mode);
  const state = (item.state || {}) as Record<string, unknown>;
  const str = (k: string) => (typeof state[k] === 'string' ? (state[k] as string).trim() || undefined : undefined);
  return { endpointName: str('endpointName'), modelName: str('modelName'), modelVersion: str('modelVersion'), item };
}

/** Persist serving-item state (bound endpoint / default model) onto the Cosmos item. */
export async function persistServingItem(
  itemId: string,
  session: SessionPayload,
  patch: { endpointName?: string; modelName?: string; modelVersion?: string; backend?: string },
): Promise<WorkspaceItem> {
  const item = await loadServingItem(itemId, session, 'write');
  const nextState: Record<string, unknown> = { ...(item.state || {}) };
  for (const k of ['endpointName', 'modelName', 'modelVersion', 'backend'] as const) {
    const v = patch[k];
    if (v === undefined) continue;
    if (v === '') delete nextState[k];
    else nextState[k] = v;
  }
  const next: WorkspaceItem = { ...item, state: nextState, updatedAt: new Date().toISOString() };
  const items = await itemsContainer();
  const { resource } = await items.item(item.id, item.workspaceId).replace<WorkspaceItem>(next);
  return resource as WorkspaceItem;
}

/** Map a lookup error to an HTTP status + structured body. */
export function servingItemErrorResponse(e: unknown): { status: number; body: { ok: false; code?: string; error: string } } {
  if (e instanceof ServingItemNotFoundError) {
    return { status: 404, body: { ok: false, code: 'not_found', error: e.message } };
  }
  if (e instanceof ServingItemReadOnlyError) return { status: 403, body: { ok: false, code: e.code, error: e.message } };
  return { status: 502, body: { ok: false, error: (e as any)?.message || String(e) } };
}
