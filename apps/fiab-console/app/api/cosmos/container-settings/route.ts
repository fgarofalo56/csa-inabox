/**
 * /api/cosmos/container-settings — a container's TTL + indexing + conflict policy.
 *
 *   GET   ?db=<name>&container=<name>                                          → { ok, container: ContainerDetail }
 *   PATCH { db, container, defaultTtl?, indexingPolicy?, conflictResolutionPolicy? } → { ok, container: ContainerDetail }
 *
 * Real backend (no JSON textareas — the panel builds these from form rows):
 *   GET   …/sqlDatabases/{db}/containers/{c}                    (full resource shape)
 *   PUT   …/sqlDatabases/{db}/containers/{c}                    (TTL + indexingPolicy + conflictResolutionPolicy)
 *   (ARM api-version 2024-11-15) via lib/azure/cosmos-account-client.ts.
 *
 * defaultTtl semantics on PATCH:
 *   undefined → leave unchanged · null → TTL off · -1 → on/per-item · >0 → on/seconds.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  getContainer, updateContainerSettings,
  type CosmosIndexingPolicy,
  type CosmosConflictResolutionPolicy,
} from '@/lib/azure/cosmos-account-client';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { COSMOS_ADMIN_REFUSAL, gateResponse, errorResponse, readBody, loomStoreWriteRefusal } from '../_shared';
import { isLoomOwnedDatabase } from '@/lib/azure/loom-own-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withTenantAdmin(async (req: NextRequest) => {
  const gated = gateResponse(); if (gated) return gated;
  try {
    const db = req.nextUrl.searchParams.get('db');
    const container = req.nextUrl.searchParams.get('container');
    if (!db || !container) {
      return NextResponse.json({ ok: false, error: 'db and container query params are required' }, { status: 400 });
    }
    const detail = await getContainer(db, container, { ownStoreRead: true });
    if (!detail) return NextResponse.json({ ok: false, error: `container ${db}/${container} not found` }, { status: 404 });
    const readOnlyReason = isLoomOwnedDatabase(db)
      ? `"${db}" is a database CSA Loom stores its own data in. Its containers are managed by the deployment.`
      : undefined;
    return NextResponse.json({ ok: true, container: detail, readOnlyReason });
  } catch (e) {
    return errorResponse(e);
  }
}, COSMOS_ADMIN_REFUSAL);

export const PATCH = withTenantAdmin(async (req: NextRequest) => {
  const gated = gateResponse(); if (gated) return gated;
  try {
    const body = await readBody<{
      db?: string; container?: string;
      defaultTtl?: number | null;
      indexingPolicy?: CosmosIndexingPolicy;
      conflictResolutionPolicy?: CosmosConflictResolutionPolicy;
    }>(req);
    if (!body.db?.trim() || !body.container?.trim()) {
      return NextResponse.json({ ok: false, error: 'db and container are required' }, { status: 400 });
    }
    if (body.defaultTtl === undefined && !body.indexingPolicy && !body.conflictResolutionPolicy) {
      return NextResponse.json({ ok: false, error: 'nothing to update (provide defaultTtl, indexingPolicy and/or conflictResolutionPolicy)' }, { status: 400 });
    }
    const ownStore = loomStoreWriteRefusal(body.db.trim(), body.container.trim()); if (ownStore) return ownStore;
    const detail = await updateContainerSettings(body.db.trim(), body.container.trim(), {
      defaultTtl: body.defaultTtl,
      indexingPolicy: body.indexingPolicy,
      conflictResolutionPolicy: body.conflictResolutionPolicy,
    });
    return NextResponse.json({ ok: true, container: detail });
  } catch (e) {
    return errorResponse(e);
  }
}, COSMOS_ADMIN_REFUSAL);
