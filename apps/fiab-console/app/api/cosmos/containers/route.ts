/**
 * /api/cosmos/containers — SQL (NoSQL) containers within a database.
 *
 *   GET    ?db=<name>                                  → { ok, containers:[…] }
 *   POST   { db, id, partitionKey, throughput?, maxThroughput? } → create
 *   DELETE ?db=<name>&container=<name>                 → delete
 *
 * Real backend:
 *   Microsoft.DocumentDB/databaseAccounts/{acct}/sqlDatabases/{db}/containers
 *   (ARM api-version 2024-11-15) via lib/azure/cosmos-account-client.ts.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  listContainers, createContainer, deleteContainer,
  type CosmosIndexingPolicy, type CosmosUniqueKeyPolicy,
} from '@/lib/azure/cosmos-account-client';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { COSMOS_ADMIN_REFUSAL, gateResponse, errorResponse, readBody, loomStoreWriteRefusal } from '../_shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withTenantAdmin(async (req: NextRequest) => {
  const gated = gateResponse(); if (gated) return gated;
  try {
    const db = req.nextUrl.searchParams.get('db');
    if (!db) return NextResponse.json({ ok: false, error: 'db query param is required' }, { status: 400 });
    const containers = await listContainers(db, { withThroughput: true, ownStoreRead: true });
    return NextResponse.json({ ok: true, containers });
  } catch (e) {
    return errorResponse(e);
  }
}, COSMOS_ADMIN_REFUSAL);

export const POST = withTenantAdmin(async (req: NextRequest) => {
  const gated = gateResponse(); if (gated) return gated;
  try {
    const body = await readBody<{
      db?: string; id?: string; partitionKey?: string; throughput?: number; maxThroughput?: number;
      defaultTtl?: number; indexingPolicy?: CosmosIndexingPolicy; uniqueKeyPolicy?: CosmosUniqueKeyPolicy;
    }>(req);
    if (!body.db?.trim()) return NextResponse.json({ ok: false, error: 'db is required' }, { status: 400 });
    if (!body.id?.trim()) return NextResponse.json({ ok: false, error: 'id is required' }, { status: 400 });
    if (!body.partitionKey?.trim()) {
      return NextResponse.json({ ok: false, error: 'partitionKey is required (e.g. /id)' }, { status: 400 });
    }
    const ownStore = loomStoreWriteRefusal(body.db.trim(), body.id.trim()); if (ownStore) return ownStore;
    const container = await createContainer(body.db.trim(), {
      id: body.id.trim(),
      partitionKey: body.partitionKey.trim(),
      throughput: body.throughput,
      maxThroughput: body.maxThroughput,
      defaultTtl: body.defaultTtl,
      indexingPolicy: body.indexingPolicy,
      uniqueKeyPolicy: body.uniqueKeyPolicy,
    });
    return NextResponse.json({ ok: true, container });
  } catch (e) {
    return errorResponse(e);
  }
}, COSMOS_ADMIN_REFUSAL);

export const DELETE = withTenantAdmin(async (req: NextRequest) => {
  const gated = gateResponse(); if (gated) return gated;
  try {
    const db = req.nextUrl.searchParams.get('db');
    const container = req.nextUrl.searchParams.get('container');
    if (!db || !container) {
      return NextResponse.json({ ok: false, error: 'db and container query params are required' }, { status: 400 });
    }
    const ownStore = loomStoreWriteRefusal(db, container); if (ownStore) return ownStore;
    await deleteContainer(db, container);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}, COSMOS_ADMIN_REFUSAL);
