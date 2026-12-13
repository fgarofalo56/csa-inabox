/**
 * Follower database attach (database shortcut) — T7.
 *
 *   GET    /api/items/kql-database/[id]/follower
 *     Lists all attachedDatabaseConfigurations on the Loom (follower) cluster.
 *   POST   /api/items/kql-database/[id]/follower
 *     Attaches a leader database as a read-only follower. The attach is recorded
 *     server-side (`state.followerAttach`) and confirmed against ARM; the
 *     database is recorded on the item once the cluster reports it attached.
 *   DELETE /api/items/kql-database/[id]/follower?configName=<name>
 *     Detaches the follower configuration recorded for this item and clears
 *     follower state.
 *
 * A follower database is a live, read-only replica of a leader cluster's
 * database surfaced on THIS cluster via an `attachedDatabaseConfigurations`
 * ARM child resource. This is the Azure-native parity for "database shortcut"
 * — no Fabric / OneLake dependency. Real ARM REST only (kusto-arm-client).
 *
 * The leader cluster must be one the deployment allows (see `leaderAllowed`).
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
import {
  FOLLOWER_ATTACH_KEY, leaderAllowed, readFollowerAttach, reconcileFollowerAttach,
} from '@/app/api/items/_lib/follower-attach';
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

function failure(e: any) {
  if (e instanceof KustoNotConfiguredError) return notConfigured(e);
  const status = e instanceof KustoArmError ? e.status : e instanceof KustoError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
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

    // The attach runs as the platform identity, so the leader must be a cluster
    // the deployment allows. Checked before anything is read or attached.
    if (!leaderAllowed(leaderClusterResourceId)) {
      return NextResponse.json({
        ok: false,
        error: 'The leader cluster is not one this deployment allows followers from (its own Kusto subscription and resource group, or a cluster listed in LOOM_KUSTO_FOLLOWER_LEADERS), so nothing was attached.',
      }, { status: 403 });
    }

    // An attach this item already started: report it, never start a second one.
    const existing = readFollowerAttach(item.state);
    if (existing || item.state?.isFollower) {
      if (existing?.status === 'pending') {
        const r = await reconcileFollowerAttach(item);
        if (r.outcome === 'recorded') {
          return NextResponse.json({
            ok: true, configName: existing.configName, databaseName: existing.databaseName,
            leaderClusterResourceId: existing.leaderClusterResourceId, recorded: r.databaseName !== null,
          });
        }
        if (r.outcome === 'cleared') {
          return NextResponse.json({ ok: false, error: r.message, recorded: false }, { status: 409 });
        }
        const same = existing.databaseName.toLowerCase() === databaseName.toLowerCase();
        return NextResponse.json({
          ok: true, pending: true, recorded: false,
          configName: existing.configName, databaseName: existing.databaseName,
          leaderClusterResourceId: existing.leaderClusterResourceId,
          message: same
            ? `${(r as { message: string }).message} No second attach was started.`
            : `An attach for "${existing.databaseName}" is already pending on this item; detach it before attaching "${databaseName}".`,
        }, { status: same ? 202 : 409 });
      }
      return NextResponse.json({
        ok: false,
        error: 'This item is already attached as a follower. Detach it before attaching another database.',
      }, { status: 409 });
    }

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
    // The server's record of the attach, written BEFORE the cluster is asked so
    // that detach and confirm always have the configuration to act on. The
    // database is NOT recorded until the cluster reports it attached.
    const record = {
      configName,
      databaseName,
      leaderClusterResourceId,
      requestedAt: new Date().toISOString(),
      status: 'pending' as const,
    };
    const withRecord = await saveItemState(item, {
      [FOLLOWER_ATTACH_KEY]: record,
      isFollower: true,
      followerLeaderCluster: leaderClusterUri || leaderClusterResourceId,
      followerLeaderResourceId: leaderClusterResourceId,
    });
    let result;
    try {
      result = await attachFollowerDatabase({
        configName,
        leaderClusterResourceId,
        databaseName,
        defaultPrincipalsModificationKind: principalsModificationKind as 'Union' | 'Replace' | 'None',
      });
    } catch (e) {
      await saveItemState(withRecord, {
        [FOLLOWER_ATTACH_KEY]: null, isFollower: false, followerLeaderCluster: null, followerLeaderResourceId: null,
      }).catch(() => undefined);
      throw e;
    }

    // One confirmation read now; a slower attach is settled when the item is next opened.
    const r = await reconcileFollowerAttach(withRecord);
    const recorded = r.outcome === 'recorded' && r.databaseName !== null;
    if (r.outcome === 'cleared') {
      return NextResponse.json({ ok: false, error: r.message, recorded: false }, { status: 409 });
    }
    const pending = r.outcome !== 'recorded' || (databaseName !== '*' && !recorded);
    return NextResponse.json({
      ok: true,
      configName,
      provisioningState: result.provisioningState,
      id: result.id,
      databaseName,
      leaderClusterResourceId,
      recorded,
      ...(pending
        ? {
            pending: true,
            message: r.outcome === 'unknown'
              ? `The attach request was accepted (${result.provisioningState}), but its status could not be read back: ${r.message}. "${databaseName}" is not recorded on this item; its status is checked again when the item is next opened.`
              : `The attach was accepted but is not complete yet (${result.provisioningState}); "${databaseName}" is not recorded on this item yet. It is recorded when the cluster reports it attached.`,
          }
        : {}),
    }, { status: pending ? 202 : 200 });
  } catch (e: any) {
    return failure(e);
  }
});

export const GET = withSession<{ id: string }>(async (_req: Request, { session, params }) => {

  try {
    const loaded = await loadKustoItem(params.id, 'kql-database', session.claims.oid);
    if (!loaded) return NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 });
    const { item } = await reconcileFollowerAttach(loaded);
    const configs = await listAttachedDatabaseConfigurations();
    const rec = readFollowerAttach(item.state);
    return NextResponse.json({
      ok: true,
      configs,
      thisItemConfig: rec?.configName || null,
      attachStatus: rec?.status || null,
      isFollower: !!item?.state?.isFollower,
    });
  } catch (e: any) {
    return failure(e);
  }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const { searchParams } = new URL(req.url);
  const requested = (searchParams.get('configName') || '').trim();

  try {
    const item = await loadKustoItem(params.id, 'kql-database', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 });
    // Only the configuration the SERVER recorded for THIS item is detached. The
    // query value is a confirmation at most: the cluster is shared, so a name
    // that is not this item's own is refused, never detached.
    const rec = readFollowerAttach(item.state);
    const recorded = namesOf(item.state?.[ADX_CREATED_DATABASES_KEY]);
    let configName = rec?.configName ?? '';
    let dropped: string[] = rec && rec.databaseName !== '*' ? [rec.databaseName] : [];
    if (!rec) {
      // A follower recorded before the attach record existed carried only the plain
      // `followerConfigName`, which is not trusted. It is honoured only when the
      // cluster itself shows that configuration attaching databases ALL of which are
      // among this item's server-recorded databases.
      const legacy = typeof item.state?.followerConfigName === 'string' ? item.state.followerConfigName.trim() : '';
      if (legacy) {
        const cfg = (await listAttachedDatabaseConfigurations()).find((c) => c.name === legacy);
        const names = cfg?.attachedDatabaseNames ?? [];
        const lowerRecorded = recorded.map((n) => n.toLowerCase());
        if (names.length && names.every((n) => lowerRecorded.includes(n.toLowerCase()))) {
          configName = legacy;
          dropped = names;
        }
      }
    }
    if (!configName) {
      return NextResponse.json({ ok: false, error: 'This item has no follower configuration recorded, so nothing was detached.' }, { status: 404 });
    }
    if (requested && requested !== configName) {
      return NextResponse.json({ ok: false, error: `"${requested}" is not the follower configuration recorded on this item, so nothing was detached.` }, { status: 409 });
    }
    await detachFollowerDatabase(configName);
    // The follower database no longer exists on this cluster: drop it from the
    // item's recorded databases, and the stored name that mirrored it.
    const droppedLower = dropped.map((n) => n.toLowerCase());
    const stored = typeof item.state?.databaseName === 'string' ? item.state.databaseName : '';
    await saveItemState(item, {
      ...(droppedLower.length && recorded.some((n) => droppedLower.includes(n.toLowerCase()))
        ? { [ADX_CREATED_DATABASES_KEY]: recorded.filter((n) => !droppedLower.includes(n.toLowerCase())) }
        : {}),
      // Also clears the stored name of a follower attached before databases were
      // recorded, so that item can re-attach from a clean state.
      ...(stored && droppedLower.includes(stored.toLowerCase()) ? { databaseName: null } : {}),
      isFollower: false,
      [FOLLOWER_ATTACH_KEY]: null,
      followerConfigName: null,
      followerLeaderCluster: null,
      followerLeaderResourceId: null,
      followerDatabaseName: null,
    });
    return NextResponse.json({ ok: true, detached: configName });
  } catch (e: any) {
    return failure(e);
  }
});
