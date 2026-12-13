/**
 * Follower database attach (database shortcut) — T7.
 *
 *   GET    /api/items/kql-database/[id]/follower
 *     Lists all attachedDatabaseConfigurations on the Loom (follower) cluster.
 *   POST   /api/items/kql-database/[id]/follower
 *     Attaches a leader database as a read-only follower, then records the
 *     follower state onto the Cosmos item so the editor renders read-only.
 *   DELETE /api/items/kql-database/[id]/follower?configName=<name>
 *     Detaches the follower configuration and clears follower state.
 *
 * A follower database is a live, read-only replica of a leader cluster's
 * database surfaced on THIS cluster via an `attachedDatabaseConfigurations`
 * ARM child resource. This is the Azure-native parity for "database shortcut"
 * — no Fabric / OneLake dependency. Real ARM REST only (kusto-arm-client).
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  attachFollowerDatabase,
  listAttachedDatabaseConfigurations,
  detachFollowerDatabase,
  KustoArmError,
  KustoNotConfiguredError,
} from '@/lib/azure/kusto-arm-client';
import { loadKustoItem, saveItemState, listDatabases, KustoError } from '@/lib/azure/kusto-client';
import { ADX_CREATED_DATABASES_KEY, namesOf, workspaceAdxScope } from '@/app/api/items/_lib/adx-item-scope';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LEADER_ID_RE =
  /^\/subscriptions\/[0-9a-fA-F-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.Kusto\/clusters\/[^/]+$/;

/** Build a safe, unique attachedDatabaseConfiguration name (≤40 chars). */
function makeConfigName(databaseName: string): string {
  const slug = (databaseName === '*' ? 'all' : databaseName)
    .replace(/[^A-Za-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24) || 'db';
  return `attcfg-${slug}-${Date.now().toString(36)}`.slice(0, 40);
}

const CONFIRM_ATTEMPTS = 3;
const CONFIRM_DELAY_MS = 750;

/**
 * Has the attach COMPLETED? Reads the configuration back: it must be
 * `Succeeded` AND list the database among its attached databases. ARM answers
 * the PUT with 200/201/202, and 202 only means "accepted", so the PUT alone
 * establishes nothing. A read that fails counts as "not confirmed".
 */
async function attachConfirmed(configName: string, databaseName: string): Promise<boolean> {
  for (let i = 0; i < CONFIRM_ATTEMPTS; i++) {
    try {
      const cfg = (await listAttachedDatabaseConfigurations()).find((c) => c.name === configName);
      if (cfg?.provisioningState === 'Succeeded'
        && (cfg.attachedDatabaseNames ?? []).some((n) => n.toLowerCase() === databaseName.toLowerCase())) return true;
    } catch { /* unconfirmed */ }
    if (i < CONFIRM_ATTEMPTS - 1) await new Promise((r) => setTimeout(r, CONFIRM_DELAY_MS));
  }
  return false;
}

function notConfigured(e: KustoNotConfiguredError) {
  return NextResponse.json(
    {
      ok: false,
      error: e.message,
      missing: e.missing,
    },
    { status: 503 },
  );
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const body = await req.json().catch(() => ({}));
  const leaderClusterResourceId = String(body?.leaderClusterResourceId || '').trim();
  const leaderClusterUri = String(body?.leaderClusterUri || '').trim();
  const databaseName = (String(body?.databaseName || '').trim() || '*');
  const principalsModificationKind = String(body?.principalsModificationKind || 'Union');

  if (!LEADER_ID_RE.test(leaderClusterResourceId)) {
    return NextResponse.json({
      ok: false,
      error:
        'leaderClusterResourceId must be a full ARM resource id: ' +
        '/subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.Kusto/clusters/{name}',
    }, { status: 400 });
  }
  if (databaseName !== '*' && !/^[\w .-]{1,260}$/.test(databaseName)) {
    return NextResponse.json({ ok: false, error: 'databaseName must be a valid database name or "*"' }, { status: 400 });
  }
  if (!['Union', 'Replace', 'None'].includes(principalsModificationKind)) {
    return NextResponse.json({ ok: false, error: 'principalsModificationKind must be Union, Replace, or None' }, { status: 400 });
  }

  try {
    const item = await loadKustoItem(params.id, 'kql-database', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 });

    // PRE-FLIGHT, before anything is attached: a database name that already
    // exists on this cluster and is not one of THIS item's own is refused, so a
    // name cannot be claimed onto an item it does not belong to. Fails closed:
    // a list that cannot be read leaves the name unverifiable, so nothing happens.
    if (databaseName !== '*') {
      let present: Array<{ name: string }>;
      try {
        present = await listDatabases();
      } catch (e: any) {
        return NextResponse.json({
          ok: false,
          error: `The cluster's database list could not be read (${e?.message || 'unknown error'}), so the name "${databaseName}" cannot be verified as new. Nothing was attached or recorded.`,
        }, { status: 409 });
      }
      const own = [...(await workspaceAdxScope(item as unknown as WorkspaceItem))].map((n) => n.toLowerCase());
      const lower = databaseName.toLowerCase();
      if (present.some((d) => String(d.name).toLowerCase() === lower) && !own.includes(lower)) {
        return NextResponse.json({
          ok: false,
          error: `A database named "${databaseName}" already exists on this cluster and is not one of this item's databases, so it was not attached or recorded.`,
        }, { status: 409 });
      }
    }

    const configName = makeConfigName(databaseName);
    const result = await attachFollowerDatabase({
      configName,
      leaderClusterResourceId,
      databaseName,
      defaultPrincipalsModificationKind: principalsModificationKind as 'Union' | 'Replace' | 'None',
    });

    // Persist follower state so the editor + query route enforce read-only.
    // databaseName is the resolved DB the editor queries; for follow-all ('*')
    // there is no single DB, so we leave it unset and the user picks per-query.
    const patch: Record<string, any> = {
      isFollower: true,
      followerConfigName: configName,
      followerLeaderCluster: leaderClusterUri || leaderClusterResourceId,
      followerLeaderResourceId: leaderClusterResourceId,
      followerDatabaseName: databaseName,
    };
    // Recorded databases: only once the attach is CONFIRMED complete (read back
    // `Succeeded` with the database attached) does the platform record the
    // follower database in the item's server-owned list; the item then resolves
    // its database from that record. Until then nothing is recorded.
    const confirmed = databaseName !== '*' && await attachConfirmed(configName, databaseName);
    if (confirmed) {
      patch.databaseName = databaseName;
      patch[ADX_CREATED_DATABASES_KEY] = [
        ...new Set([...namesOf(item.state?.[ADX_CREATED_DATABASES_KEY]), databaseName]),
      ].sort();
    }
    await saveItemState(item, patch);

    const pending = databaseName !== '*' && !confirmed;
    return NextResponse.json({
      ok: true,
      configName,
      provisioningState: result.provisioningState,
      id: result.id,
      databaseName,
      leaderClusterResourceId,
      recorded: confirmed,
      ...(pending
        ? { message: `The attach was accepted but is not complete yet (${result.provisioningState}); "${databaseName}" is not recorded on this item yet.` }
        : {}),
    }, { status: pending ? 202 : 200 });
  } catch (e: any) {
    if (e instanceof KustoNotConfiguredError) return notConfigured(e);
    const status = e instanceof KustoArmError ? e.status : e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

export const GET = withSession<{ id: string }>(async (_req: Request, { session, params }) => {

  try {
    const item = await loadKustoItem(params.id, 'kql-database', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 });
    const configs = await listAttachedDatabaseConfigurations();
    return NextResponse.json({
      ok: true,
      configs,
      thisItemConfig: item?.state?.followerConfigName || null,
      isFollower: !!item?.state?.isFollower,
    });
  } catch (e: any) {
    if (e instanceof KustoNotConfiguredError) return notConfigured(e);
    const status = e instanceof KustoArmError ? e.status : e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const { searchParams } = new URL(req.url);
  const requested = (searchParams.get('configName') || '').trim();

  try {
    const item = await loadKustoItem(params.id, 'kql-database', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 });
    // Only the configuration recorded on THIS item is detached. The query value
    // is a confirmation at most: the cluster is shared, so a name that is not
    // this item's own is refused, never detached.
    const configName = typeof item.state?.followerConfigName === 'string' ? item.state.followerConfigName.trim() : '';
    if (!configName) {
      return NextResponse.json({ ok: false, error: 'This item has no follower configuration recorded, so nothing was detached.' }, { status: 404 });
    }
    if (requested && requested !== configName) {
      return NextResponse.json({ ok: false, error: `"${requested}" is not the follower configuration recorded on this item, so nothing was detached.` }, { status: 409 });
    }
    await detachFollowerDatabase(configName);
    // The follower database no longer exists on this cluster: drop it from the
    // item's recorded databases, and the stored name that mirrored it.
    const followerDb = typeof item.state?.followerDatabaseName === 'string' ? item.state.followerDatabaseName.trim() : '';
    const recorded = namesOf(item.state?.[ADX_CREATED_DATABASES_KEY]);
    const isFollowerDb = !!followerDb && followerDb !== '*';
    await saveItemState(item, {
      ...(isFollowerDb && recorded.includes(followerDb)
        ? { [ADX_CREATED_DATABASES_KEY]: recorded.filter((n) => n !== followerDb) }
        : {}),
      // Also clears the stored name of a follower attached before databases were
      // recorded, so that item can re-attach from a clean state.
      ...(isFollowerDb && item.state?.databaseName === followerDb ? { databaseName: null } : {}),
      isFollower: false,
      followerConfigName: null,
      followerLeaderCluster: null,
      followerLeaderResourceId: null,
      followerDatabaseName: null,
    });
    return NextResponse.json({ ok: true, detached: configName });
  } catch (e: any) {
    if (e instanceof KustoNotConfiguredError) return notConfigured(e);
    const status = e instanceof KustoArmError ? e.status : e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
