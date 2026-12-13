/**
 * #5614 (item 6e-c) - the follower attach record, kept and confirmed server-side.
 *
 * An ADX follower attach takes minutes, so the POST that starts it usually cannot
 * confirm it. This module owns what happens next:
 *   - `state.followerAttach` is the server's record of the attach it started
 *     (configuration name, requested database, leader, time, status). It is in
 *     `SERVER_DERIVED_SCOPE_KEYS`, so a request body can neither introduce nor
 *     change it, and an omitting body keeps it.
 *   - {@link reconcileFollowerAttach} reads the protected configuration back from
 *     ARM and, once it is `Succeeded`, records the database ARM reports for THAT
 *     configuration (intersected with the requested name) in the item's recorded
 *     databases. A name is never taken from item state.
 *   - {@link leaderAllowed} bounds which leader clusters may be attached.
 */
import {
  listAttachedDatabaseConfigurations, detachFollowerDatabase, readKustoArmConfig,
} from '@/lib/azure/kusto-arm-client';
import { saveItemState, type KustoItem } from '@/lib/azure/kusto-client';
import { ADX_CREATED_DATABASES_KEY, namesOf } from './adx-item-scope';

export const FOLLOWER_ATTACH_KEY = 'followerAttach';

export interface FollowerAttach {
  configName: string;
  /** The requested leader database, or '*' (follow all). */
  databaseName: string;
  leaderClusterResourceId: string;
  requestedAt: string;
  status: 'pending' | 'attached';
}

/** The record, or null when absent or malformed (a malformed record grants nothing). */
export function readFollowerAttach(state: unknown): FollowerAttach | null {
  const raw = state && typeof state === 'object' ? (state as Record<string, unknown>)[FOLLOWER_ATTACH_KEY] : null;
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const status = r.status === 'pending' || r.status === 'attached' ? r.status : null;
  if (!status || !s(r.configName) || !s(r.databaseName)) return null;
  return {
    configName: s(r.configName),
    databaseName: s(r.databaseName),
    leaderClusterResourceId: s(r.leaderClusterResourceId),
    requestedAt: s(r.requestedAt),
    status,
  };
}

const LEADER_PARTS =
  /^\/subscriptions\/([0-9a-fA-F-]{36})\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Kusto\/clusters\/([^/]+)$/;

/**
 * May this leader cluster be attached? The attach runs as the platform identity,
 * so the leader must be one the DEPLOYMENT allows, not one the caller names:
 *   (a) a cluster in this deployment's own Kusto subscription + resource group
 *       (the coordinates `readKustoArmConfig` resolves), or
 *   (b) a full resource id listed in `LOOM_KUSTO_FOLLOWER_LEADERS` (comma-separated).
 * Anything else, including a cluster in another subscription, is refused.
 */
export function leaderAllowed(leaderClusterResourceId: string): boolean {
  const m = LEADER_PARTS.exec(leaderClusterResourceId);
  if (!m) return false;
  const listed = (process.env.LOOM_KUSTO_FOLLOWER_LEADERS || '')
    .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (listed.includes(leaderClusterResourceId.toLowerCase())) return true;
  const own = readKustoArmConfig();
  return m[1].toLowerCase() === own.subscriptionId.toLowerCase()
    && m[2].toLowerCase() === own.resourceGroup.toLowerCase();
}

export type FollowerReconcile =
  | { outcome: 'none'; item: KustoItem }
  | { outcome: 'pending' | 'unknown'; item: KustoItem; message: string }
  | { outcome: 'recorded'; item: KustoItem; databaseName: string | null }
  | { outcome: 'cleared'; item: KustoItem; message: string; detached: boolean };

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Settle a pending attach. No pending record means NO ARM call. Otherwise ONE
 * configuration read per call - no loop, no timer - so each request moves the
 * attach at most one step.
 */
export async function reconcileFollowerAttach(item: KustoItem): Promise<FollowerReconcile> {
  const rec = readFollowerAttach(item.state);
  if (!rec || rec.status !== 'pending') return { outcome: 'none', item };

  let cfg;
  try {
    cfg = (await listAttachedDatabaseConfigurations()).find((c) => c.name === rec.configName);
  } catch (e: any) {
    return {
      outcome: 'unknown', item,
      message: `The attach is still recorded as pending; its state could not be read (${e?.message || 'unknown error'}), so nothing was recorded.`,
    };
  }

  if (cfg?.provisioningState === 'Succeeded') {
    // Names come from ARM's report for THIS configuration, narrowed to what was requested.
    const reported = cfg.attachedDatabaseNames ?? [];
    const names = rec.databaseName === '*' ? [] : reported.filter((n) => eq(n, rec.databaseName));
    if (rec.databaseName === '*' || names.length) {
      const saved = await saveItemState(item, {
        ...(names.length
          ? {
              databaseName: names[0],
              [ADX_CREATED_DATABASES_KEY]: [...new Set([...namesOf(item.state?.[ADX_CREATED_DATABASES_KEY]), ...names])].sort(),
            }
          : {}),
        [FOLLOWER_ATTACH_KEY]: { ...rec, status: 'attached' },
      });
      return { outcome: 'recorded', item: saved, databaseName: names[0] ?? null };
    }
    return clear(item, rec,
      `The attach finished but the cluster did not report "${rec.databaseName}" among the attached databases, so nothing was recorded.`);
  }
  if (!cfg) {
    return clear(item, rec, 'The attach configuration was not found on the cluster, so nothing was recorded.', false);
  }
  if (cfg.provisioningState !== 'Failed' && cfg.provisioningState !== 'Canceled') {
    return {
      outcome: 'pending', item,
      message: `The attach is not complete yet (${cfg.provisioningState || 'in progress'}); "${rec.databaseName}" is not recorded on this item yet.`,
    };
  }
  return clear(item, rec, `The attach ended in state ${cfg.provisioningState}, so nothing was recorded.`);
}

async function clear(item: KustoItem, rec: FollowerAttach, message: string, detach = true): Promise<FollowerReconcile> {
  let detached = false;
  if (detach) {
    // Best effort: the configuration is this item's own (protected record), and an
    // unusable one would otherwise stay on the cluster unreferenced.
    try { await detachFollowerDatabase(rec.configName); detached = true; } catch { /* reported as not detached */ }
  }
  const saved = await saveItemState(item, {
    [FOLLOWER_ATTACH_KEY]: null,
    isFollower: false,
    followerLeaderCluster: null,
    followerLeaderResourceId: null,
  });
  return { outcome: 'cleared', item: saved, detached, message };
}
