/**
 * #5614 - Event Hub teardown helpers for the SHARED per-workspace hubs.
 *
 *  1. `resolveTeardownNamespace` - which namespace an item's recorded consumer
 *     groups live in. Only the main namespace or a configured spill namespace
 *     is trusted (item state is user-writable: a recorded namespace must not
 *     redirect the Console's ARM token); anything else is a classified skip.
 *  2. `teardownWorkspaceSharedHubs` - the workspace-delete cascade: delete that
 *     workspace's shared hubs (base, every `-N` spill hub, every `-out` sink)
 *     in the main namespace and every configured spill namespace. Names are
 *     matched with the strict `sharedWorkspaceHubOrdinal` against THIS
 *     workspace's derived base name, never by prefix, so `loom-ws-abc` can
 *     never match `loom-ws-abcd-2`.
 *
 * Server-only.
 */
import { DefaultAzureCredential } from '@azure/identity';
import { armCountedFetch } from '@/lib/azure/arm-counted-fetch';
import { armBase, armScope } from '@/lib/azure/cloud-endpoints';
import { resolveSameOriginUrl } from '@/lib/util/same-origin-url';
import { listEventHubsIn, readEventHubsConfig, type EventHubsConfig } from '@/lib/azure/eventhubs-client';
import { sharedWorkspaceEventHubName, sharedWorkspaceHubOrdinal } from '@/lib/azure/backing-name';

export interface HubTeardownRow {
  kind: string;
  ref: string;
  result: 'deleted' | 'not_found' | 'skipped' | 'error';
  error?: string;
}

export type NamespaceResolution =
  | { ok: true; /** undefined = the main namespace (the client default). */ cfg?: EventHubsConfig; namespace: string }
  | { ok: false; message: string };

/**
 * Mirrors the allocator's `spillNamespacesFromEnv` (the allocator is not
 * imported: it extends a client class at module load, which would couple every
 * teardown consumer to the full client). A test pins the two to the same output.
 */
export function spillNamespacesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const raw of String(env.LOOM_EVENTHUB_SPILL_NAMESPACES || '').split(',')) {
    const n = raw.trim();
    if (n && !out.some((o) => o.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

/** The main namespace: the env var, else whatever the client's own config resolves to ('' when neither). */
const mainNamespace = (): string => {
  const env = (process.env.LOOM_EVENTHUB_NAMESPACE || '').trim();
  if (env) return env;
  try { return (readEventHubsConfig().namespace || '').trim(); } catch { return ''; }
};

/** Main + configured spill namespaces, deduplicated case-insensitively. */
export function configuredNamespaces(): string[] {
  const out: string[] = [];
  for (const n of [mainNamespace(), ...spillNamespacesFromEnv()]) {
    if (n && !out.some((o) => o.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out;
}

export function resolveTeardownNamespace(recorded: string): NamespaceResolution {
  const rec = (recorded || '').trim();
  const main = mainNamespace();
  if (!rec || (main && rec.toLowerCase() === main.toLowerCase())) return { ok: true, namespace: main };
  const spill = spillNamespacesFromEnv().find((n) => n.toLowerCase() === rec.toLowerCase());
  if (!spill) {
    return {
      ok: false,
      message: `Namespace '${rec}' is not configured (configured: ${configuredNamespaces().join(', ') || 'none'}); consumer groups left in place.`,
    };
  }
  try {
    return { ok: true, cfg: { ...readEventHubsConfig(), namespace: spill }, namespace: spill };
  } catch (e: any) {
    return { ok: false, message: `Namespace '${spill}' is configured but the Event Hubs ARM config could not be read (${(e?.message || String(e)).slice(0, 160)}); consumer groups left in place.` };
  }
}

/** True when `name` is one of THIS workspace's shared hubs: base, `-N` spill, or the `-out` sink of either. */
export function isWorkspaceSharedHub(name: string, workspaceId: string): boolean {
  const n = (name || '').trim().toLowerCase();
  const stripped = n.endsWith('-out') ? n.slice(0, -'-out'.length) : n;
  return sharedWorkspaceHubOrdinal(stripped, workspaceId) !== null;
}

let credential: DefaultAzureCredential | undefined;

/** ARM DELETE of one hub in an explicit namespace (the client only deletes in the main one). 404 = already gone. */
export async function deleteEventHubIn(cfg: EventHubsConfig, name: string): Promise<void> {
  credential ??= new DefaultAzureCredential();
  const t = await credential.getToken(armScope());
  if (!t?.token) throw new Error('deleteEventHubIn: failed to acquire an ARM token (401)');
  const url = `${armBase()}/subscriptions/${cfg.subscriptionId}/resourceGroups/${encodeURIComponent(cfg.resourceGroup)}/providers/Microsoft.EventHub/namespaces/${encodeURIComponent(cfg.namespace)}/eventhubs/${encodeURIComponent(name)}?api-version=2024-01-01`;
  const r = await armCountedFetch(resolveSameOriginUrl(url, armBase(), 'the ARM token'), {
    method: 'DELETE',
    headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
  });
  if (!r.ok && r.status !== 204 && r.status !== 404) {
    throw new Error(`deleteEventHub ${cfg.namespace}/${name} failed ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

export interface WorkspaceHubDeps {
  listHubs: (cfg: EventHubsConfig) => Promise<Array<{ name: string }>>;
  deleteHub: (cfg: EventHubsConfig, name: string) => Promise<void>;
}

const defaultDeps: WorkspaceHubDeps = { listHubs: (cfg) => listEventHubsIn(cfg), deleteHub: deleteEventHubIn };

/**
 * Workspace-delete cascade (#5614): call AFTER the workspace's items' teardown.
 * Never throws; every namespace/hub outcome is a row.
 */
export async function teardownWorkspaceSharedHubs(
  workspaceId: string,
  deps: WorkspaceHubDeps = defaultDeps,
): Promise<HubTeardownRow[]> {
  const rows: HubTeardownRow[] = [];
  let base: string;
  try {
    base = sharedWorkspaceEventHubName(workspaceId);
  } catch (e: any) {
    return [{ kind: 'event-hub', ref: String(workspaceId || '(none)'), result: 'skipped', error: `No shared hub name can be derived for this workspace id (${e?.message || e}); nothing deleted.` }];
  }
  const main = mainNamespace();
  if (!main) {
    return [{ kind: 'event-hub', ref: `${base}*`, result: 'skipped', error: "No Event Hubs namespace is configured (neither LOOM_EVENTHUB_NAMESPACE nor the Event Hubs client config resolved one), so no namespace can be searched for this workspace's shared hubs; nothing deleted." }];
  }
  let mainCfg: EventHubsConfig;
  try {
    mainCfg = { ...readEventHubsConfig(), namespace: main };
  } catch (e: any) {
    return [{ kind: 'event-hub', ref: `${base}*`, result: 'error', error: `Event Hubs ARM config could not be read (${(e?.message || String(e)).slice(0, 160)}); shared hubs not deleted.` }];
  }
  // TODO(#5614 item 6b-DB): drop the workspace's shared ADX database here, after the hubs. Deliberately NOT done in this change.
  for (const ns of configuredNamespaces()) {
    const cfg = { ...mainCfg, namespace: ns };
    let hubs: Array<{ name: string }>;
    try {
      hubs = await deps.listHubs(cfg);
    } catch (e: any) {
      rows.push({ kind: 'event-hub', ref: `${ns}/${base}*`, result: 'error', error: `Could not list hubs in namespace '${ns}' (${(e?.message || String(e)).slice(0, 160)}); this workspace's hubs there were not deleted.` });
      continue;
    }
    for (const h of hubs.filter((x) => isWorkspaceSharedHub(x?.name, workspaceId))) {
      const ref = `${ns}/${h.name}`;
      try {
        await deps.deleteHub(cfg, h.name);
        rows.push({ kind: 'event-hub', ref, result: 'deleted' });
      } catch (e: any) {
        const msg = e?.message || String(e);
        rows.push(/\b404\b|not[\s_-]?found/i.test(msg)
          ? { kind: 'event-hub', ref, result: 'not_found' }
          : { kind: 'event-hub', ref, result: 'error', error: msg.slice(0, 300) });
      }
    }
  }
  return rows;
}
