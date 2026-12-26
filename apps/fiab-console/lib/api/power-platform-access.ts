/**
 * Who may use Loom's identity for a Copilot Studio agent or a Dataverse table.
 *
 * A change uses the caller's own account, so Power Platform applies the
 * caller's roles (`lib/auth/own-account`). Loom's identity is there for tenant
 * admins, for someone who creates an agent or table from an item they can
 * edit, and for people with access to the item that created it.
 */
import type { NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { asCaller, asLoom } from '@/lib/auth/own-account';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { pageItemAccess } from '@/lib/api/page-item-access';
import { createForItem, mayUseRecordedObject, readableRecordsUnder } from '@/lib/api/recorded-object-access';
import { forgetObject, objectRef, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';

type PpKind = 'pp-agent' | 'pp-table';
const refOf = (kind: PpKind, envId: string, name: string) => objectRef(kind, `${envId.trim()}/${name.trim()}`);

const AGENT_ITEMS: ReadonlySet<string> = new Set([
  'copilot-studio-agent', 'copilot-studio-knowledge', 'copilot-studio-topic', 'copilot-studio-action',
  'copilot-studio-channel', 'copilot-studio-analytics', 'copilot-template-library',
]);
const TABLE_ITEMS: ReadonlySet<string> = new Set(['dataverse-table']);

/** True when an item the caller can read (or write) created the agent or table. */
export const ppGranted = (
  session: SessionPayload, kind: PpKind, envId: string, name: string, mode: 'read' | 'write',
): Promise<boolean> => (name ? mayUseRecordedObject(session, refOf(kind, envId, name), mode) : Promise.resolve(false));

/** Use an agent, with Loom's identity when `ppGranted`. */
export async function withAgent<T>(
  session: SessionPayload, envId: string, agentId: string, mode: 'read' | 'write', call: () => Promise<T>,
): Promise<T> {
  return asCaller(session, call, await ppGranted(session, 'pp-agent', envId, agentId, mode));
}

/** Change a part of an agent. `list` reads the parts of `agentId`, so the part is known to belong to it. */
export async function withAgentPart<T>(
  session: SessionPayload, envId: string, agentId: string, partId: string,
  list: (envId: string, agentId: string) => Promise<Array<{ id: string }>>, mode: 'read' | 'write', call: () => Promise<T>,
): Promise<T> {
  const granted = (await ppGranted(session, 'pp-agent', envId, agentId, mode))
    && (await asLoom('an item the caller can use recorded this agent', () => list(envId, agentId))).some((p) => p.id === partId);
  return asCaller(session, call, granted);
}

/** Read a table, with Loom's identity when an item the caller can open created it. */
export async function withTable<T>(session: SessionPayload, envId: string, table: string, call: () => Promise<T>): Promise<T> {
  return asCaller(session, call, await ppGranted(session, 'pp-table', envId, table, 'read'));
}

async function openItem(req: NextRequest, session: SessionPayload, types: ReadonlySet<string>): Promise<OwnerItem | null> {
  const access = await pageItemAccess(req, session, types);
  return access?.canWrite ? access.item : null;
}

/** Create an agent, which then belongs to the open item. */
export async function createAgentFor<T extends { id: string }>(
  req: NextRequest, session: SessionPayload, envId: string, create: () => Promise<T>,
): Promise<T> {
  const item = await openItem(req, session, AGENT_ITEMS);
  const agent = await asCaller(session, create, !!item);
  if (item && agent.id) await recordCreatedObject(item, refOf('pp-agent', envId, agent.id));
  return agent;
}

/**
 * The agents (or tables) of an environment that the caller may see: those their
 * own account lists, and those an item they can open recorded, read one by one. A
 * tenant admin gets the whole list.
 */
async function visible<T>(
  session: SessionPayload, kind: PpKind, envId: string, idOf: (row: T) => string, list: () => Promise<T[]>, one: (id: string) => Promise<T>,
): Promise<T[]> {
  if (!requireTenantAdmin(session)) return list();
  let own: T[] = [];
  let refused: unknown;
  try {
    own = await asCaller(session, list);
  } catch (e) {
    refused = e;
  }
  const seen = new Set(own.map((a) => idOf(a).toLowerCase()));
  const prefix = refOf(kind, envId, '');
  const ids = [...await readableRecordsUnder(session, prefix)].map((ref) => ref.slice(prefix.length)).filter((id) => !seen.has(id));
  // One that was deleted elsewhere still has its record: leave it out.
  const recorded = (await asLoom('an item the caller can open recorded these', () => Promise.all(ids.map((id) => one(id).catch(() => null)))))
    .filter((a): a is Awaited<T> => !!a);
  if (refused && !recorded.length) throw refused;
  return [...own, ...recorded];
}

export const visibleAgents = <T extends { id: string }>(
  session: SessionPayload, envId: string, list: () => Promise<T[]>, one: (agentId: string) => Promise<T>,
): Promise<T[]> => visible(session, 'pp-agent', envId, (a) => a.id, list, one);

export const visibleTables = <T extends { LogicalName: string }>(
  session: SessionPayload, envId: string, list: () => Promise<T[]>, one: (table: string) => Promise<T>,
): Promise<T[]> => visible(session, 'pp-table', envId, (t) => t.LogicalName, list, one);

/** After an agent was deleted: no item owns it any more. */
export const forgetAgent = (envId: string, agentId: string): Promise<void> => forgetObject(refOf('pp-agent', envId, agentId));

/** Create a table, which then belongs to the open item. `exists` looks its name up. */
export async function createTableFor<T>(
  req: NextRequest, session: SessionPayload, envId: string, name: string, exists: () => Promise<boolean>, create: () => Promise<T>,
): Promise<T> {
  const item = await openItem(req, session, TABLE_ITEMS);
  if (!item) return asCaller(session, create);
  return asLoom('the open item, which the caller can edit, creates and records this table', () =>
    createForItem(session, item, refOf('pp-table', envId, name), 'Dataverse table', name, exists, create));
}
