/**
 * POST /api/items/eventhouse/[id]/ingest
 *
 * Three modes (selected by request `Content-Type`):
 *
 *   1. multipart/form-data:
 *        fields: database, table, file (CSV/JSON)
 *        Behavior: parse small file server-side (<= 5 MB / 50k rows) and
 *        push to ADX via `.ingest inline`. This is the real, end-to-end
 *        Loom path and works against the shared ADX cluster.
 *
 *   2. application/json with kind === 'eventhub':
 *        Body: { kind: 'eventhub', database, table, eventHubName, consumerGroup }
 *        Behavior: provisions an ADX → Event Hub data connection via ARM
 *        (PUT Microsoft.Kusto/clusters/{c}/databases/{d}/dataConnections/{n}).
 *        Returns provisioningState; runtime ingestion is driven by ADX.
 *
 *   3. application/json with kind === 'onelake':
 *        Body: { kind: 'onelake', database, table, oneLakePath }
 *        Behavior: runs `.ingest into table ['<table>'] (h'<path>')` against
 *        ADX. Storage auth is via the cluster's managed identity; if it
 *        lacks RBAC on the path the editor surfaces the ADX error verbatim.
 *
 * Per .claude/rules/no-vaporware.md — no mock arrays. All three modes either
 * succeed with real data or return a structured error explaining what's
 * missing.
 *
 * SECURITY — GHSA-v2g8-gp3r-rg4r. This is the WRITE half of the same class the
 * advisory names, on the same item family, and the first pass at it missed this
 * route. `withSession` proved a caller was signed in; then `handleFile(_id, req)`
 * DISCARDED the item id and took `database` from the form behind nothing but a
 * `validKustoIdent` syntax check, so `ingestInline(database, …)` wrote rows into
 * any ADX database on the shared cluster. The two JSON kinds were worse: the
 * onelake kind put a CALLER-CONTROLLED URL into
 * `.ingest into table [...] (h'<url>')`, fetched by the CLUSTER's identity, and
 * the eventhub kind PUT an ARM `dataConnections` resource onto any database —
 * a persistent ingestion pipe into someone else's data.
 *
 * All three handlers now receive an AUTHORIZED item (not a bare id) and resolve
 * `database` through `scopeAdxDatabase` against that item's own workspace scope,
 * the same binding the sibling `[id]/purge` route uses. Passing the item rather
 * than the id is deliberate: there is no id-shaped parameter left for a handler
 * to ignore, which is exactly how this route stayed broken.
 */

import { kqlEscapeSingle } from '@/lib/azure/kql-escape';
import { NextRequest, NextResponse } from 'next/server';
import {
  executeMgmtCommand, ingestInline, KustoError,
} from '@/lib/azure/kusto-client';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { armBase, armScope } from '@/lib/azure/cloud-endpoints';
import { guardAdxItemRequest, scopeAdxDatabase } from '../../../_lib/adx-item-scope';
import type { WorkspaceItem } from '@/lib/types/workspace';
import type { SessionPayload } from '@/lib/auth/session';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { admitKustoAddress } from '@/app/api/lakehouse/_lib/storage-read';
import { armCountedRawFetch } from '@/lib/util/arm-counted-raw-fetch';
import { sharedHubDataConnectionRefusal } from '@/lib/azure/eventstream-shared-hub';
import { denyItemHub } from '@/lib/api/messaging-entity-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_INLINE_ROWS = 50_000;

// ACA-first UAMI chain (see lib/azure/arm-credential.ts — the ACA MI token bug).
const credential = uamiArmCredential();

// Cloud-aware ARM base/scope come from cloud-endpoints (armBase / armScope),
// which honor LOOM_ARM_ENDPOINT / AZURE_CLOUD for Gov (GCC-High / IL5).

// .ingest formats accepted from the Get-Data wizard's Format dropdown. 'auto'
// lets ADX infer from the extension; anything else is passed through verbatim
// in a `with (format=...)` clause.
const INGEST_FORMATS = new Set(['csv', 'tsv', 'json', 'multijson', 'parquet', 'orc', 'avro', 'psv', 'scsv']);

function sanitizeId(s: string, max = 200): string {
  return String(s || '').trim().slice(0, max);
}

/** An Event Hub entity name (Azure rules: alnum start, then alnum . - _, max 256). */
const EVENT_HUB_ENTITY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;

function validKustoIdent(s: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_\-]{0,127}$/.test(s);
}

/** Parse a CSV line respecting RFC-4180 double-quote escaping. */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else {
        cur += c;
      }
    } else {
      if (c === ',') { out.push(cur); cur = ''; }
      else if (c === '"') inQ = true;
      else cur += c;
    }
  }
  out.push(cur);
  return out;
}

function parseCsv(text: string): unknown[][] {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  return lines.map(parseCsvLine);
}

function parseJsonLines(text: string): unknown[][] {
  // Accept either JSON array of objects OR JSONL. We flatten to a stable
  // column order from the union of keys in the first row.
  const trimmed = text.trim();
  let rows: any[] = [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error('JSON root must be an array of objects');
    rows = parsed;
  } else {
    rows = trimmed.split(/\r?\n/).filter((l) => l).map((l) => JSON.parse(l));
  }
  if (!rows.length) return [];
  const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r ?? {}))));
  const header = keys;
  const data = rows.map((r) => keys.map((k) => r?.[k] ?? null));
  return [header, ...data];
}

async function handleFile(item: WorkspaceItem, req: NextRequest): Promise<NextResponse> {
  const form = await req.formData();
  const requested = sanitizeId(form.get('database') as string);
  const table = sanitizeId(form.get('table') as string);
  const file = form.get('file') as File | null;
  if (!requested || !table) return NextResponse.json({ ok: false, error: 'database + table required' }, { status: 400 });
  if (!validKustoIdent(requested)) return NextResponse.json({ ok: false, error: 'invalid database name' }, { status: 400 });
  if (!validKustoIdent(table)) return NextResponse.json({ ok: false, error: 'invalid table name' }, { status: 400 });
  // LAYER 2 — the write target must belong to this eventhouse item's workspace.
  const scoped = await scopeAdxDatabase(item, requested);
  if (!scoped.ok) return NextResponse.json({ ok: false, error: scoped.error }, { status: scoped.status });
  const database = scoped.database;
  if (!file) return NextResponse.json({ ok: false, error: 'file is required' }, { status: 400 });
  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json({
      ok: false,
      error: `file too large (${(file.size / 1024 / 1024).toFixed(1)} MB > 5 MB cap for inline ingest). For larger loads use Eventstream or a OneLake shortcut.`,
    }, { status: 413 });
  }

  const buffer = await file.arrayBuffer();
  const text = new TextDecoder().decode(buffer);
  const name = (file.name || '').toLowerCase();
  let rows: unknown[][];
  try {
    if (name.endsWith('.json') || name.endsWith('.jsonl') || name.endsWith('.ndjson')) {
      rows = parseJsonLines(text);
    } else {
      rows = parseCsv(text);
    }
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: `parse failed: ${e?.message || String(e)}` }, { status: 400 });
  }

  if (!rows.length) return NextResponse.json({ ok: false, error: 'file appears empty' }, { status: 400 });
  if (rows.length > MAX_INLINE_ROWS) {
    return NextResponse.json({
      ok: false,
      error: `too many rows (${rows.length} > ${MAX_INLINE_ROWS} inline cap). For larger loads use Eventstream or a OneLake shortcut.`,
    }, { status: 413 });
  }

  // Strip header row from CSV/JSON; we don't auto-create the table — caller
  // must `.create table` first. If the table doesn't exist ADX will return a
  // structured error which we surface verbatim.
  const dataRows = rows.slice(1);
  if (!dataRows.length) return NextResponse.json({ ok: false, error: 'file has only a header row' }, { status: 400 });

  try {
    const result = await ingestInline(database, table, dataRows);
    return NextResponse.json({
      ok: true,
      tableName: table,
      rows: dataRows.length,
      executionMs: result.executionMs,
      mode: 'inline',
    });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}

async function handleEventHub(session: SessionPayload, item: WorkspaceItem, body: any): Promise<NextResponse> {
  const requested = sanitizeId(body?.database);
  const table = sanitizeId(body?.table);
  const eventHubName = sanitizeId(body?.eventHubName);
  const consumerGroup = sanitizeId(body?.consumerGroup) || '$Default';
  if (!requested || !table || !eventHubName) {
    return NextResponse.json({ ok: false, error: 'database, table, eventHubName required' }, { status: 400 });
  }
  if (!validKustoIdent(requested) || !validKustoIdent(table)) {
    return NextResponse.json({ ok: false, error: 'invalid database or table name' }, { status: 400 });
  }
  // #5614 - the hub name becomes the last segment of an ARM id, so it must be
  // exactly an Event Hub entity name (no `/`, no traversal) before the shared
  // check below judges it.
  if (!EVENT_HUB_ENTITY_RE.test(eventHubName)) {
    return NextResponse.json({ ok: false, error: `invalid eventHubName '${eventHubName.slice(0, 64)}' (letters, digits, '.', '-', '_'; starts with a letter or digit)` }, { status: 400 });
  }
  // A SHARED workspace hub carries every eventstream's events, and an ADX data
  // connection on it would ingest all of them into this table. Refuse before
  // any ARM request is built.
  const sharedRefusal = sharedHubDataConnectionRefusal(eventHubName);
  if (sharedRefusal) return NextResponse.json({ ok: false, ...sharedRefusal }, { status: 409 });
  // LAYER 2 — an ARM dataConnections PUT is a PERSISTENT ingestion pipe into the
  // named database. Bind it before the ARM request is built, not after.
  const scoped = await scopeAdxDatabase(item, requested);
  if (!scoped.ok) return NextResponse.json({ ok: false, error: scoped.error }, { status: scoped.status });
  const database = scoped.database;
  const hubDenied = await denyItemHub(session, item, eventHubName, 'read'); if (hubDenied) return hubDenied;

  // The Event Hub resource ID needs to be supplied or resolved. We require
  // the operator to set LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID (full ARM id) and
  // we append /eventhubs/<eventHubName>.
  const nsResourceId = process.env.LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID;
  if (!nsResourceId) {
    return NextResponse.json({
      ok: false,
      error: 'LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID env var not set. Set the namespace ARM id to enable Event Hub → ADX data connections.',
    }, { status: 503 });
  }
  const eventHubResourceId = `${nsResourceId}/eventhubs/${eventHubName}`;

  const sub = process.env.LOOM_SUBSCRIPTION_ID;
  const rg = process.env.LOOM_KUSTO_RG || 'rg-csa-loom-admin-eastus2';
  const cluster = process.env.LOOM_KUSTO_CLUSTER_NAME || 'adx-csa-loom-shared';
  const location = process.env.LOOM_KUSTO_LOCATION || 'eastus2';
  if (!sub) return NextResponse.json({ ok: false, error: 'LOOM_SUBSCRIPTION_ID env var not set' }, { status: 503 });

  const armToken = await credential.getToken(armScope());
  if (!armToken?.token) return NextResponse.json({ ok: false, error: 'failed to acquire ARM token' }, { status: 401 });

  const connName = `${table}-eh-${eventHubName}`.slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '-');
  const url =
    `${armBase()}/subscriptions/${sub}/resourceGroups/${rg}` +
    `/providers/Microsoft.Kusto/clusters/${cluster}/databases/${encodeURIComponent(database)}` +
    `/dataConnections/${encodeURIComponent(connName)}?api-version=2023-08-15`;
  const payload = {
    location,
    kind: 'EventHub',
    properties: {
      eventHubResourceId,
      consumerGroup,
      tableName: table,
      dataFormat: 'JSON',
      compression: 'None',
    },
  };
  const res = await armCountedRawFetch(url, {
    method: 'PUT',
    headers: { 'authorization': `Bearer ${armToken.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    const msg = (json?.error?.message || text || `ARM ${res.status}`).toString();
    return NextResponse.json({ ok: false, error: msg, status: res.status }, { status: res.status });
  }
  return NextResponse.json({
    ok: true,
    tableName: table,
    mode: 'eventhub',
    provisioningState: json?.properties?.provisioningState || 'Accepted',
    dataConnectionId: json?.id,
  });
}

async function handleOneLake(session: SessionPayload, item: WorkspaceItem, body: any): Promise<NextResponse> {
  const requested = sanitizeId(body?.database);
  const table = sanitizeId(body?.table);
  const path = String(body?.oneLakePath || '').trim();
  if (!requested || !table || !path) {
    return NextResponse.json({ ok: false, error: 'database, table, oneLakePath required' }, { status: 400 });
  }
  if (!validKustoIdent(requested) || !validKustoIdent(table)) {
    return NextResponse.json({ ok: false, error: 'invalid database or table name' }, { status: 400 });
  }
  if (!/^(abfss|https):\/\//i.test(path)) {
    return NextResponse.json({ ok: false, error: 'oneLakePath must be abfss:// or https:// URL' }, { status: 400 });
  }
  // LAYER 2 — the ingest target.
  const scoped = await scopeAdxDatabase(item, requested);
  if (!scoped.ok) return NextResponse.json({ ok: false, error: scoped.error }, { status: scoped.status });
  const database = scoped.database;
  // The source is read by the cluster's identity, so it must be a path the
  // caller may read; a SAS URL carries its own grant.
  let source: string;
  try {
    source = await admitKustoAddress(path, session);
  } catch (e) {
    const refused = ownStoreResponse(e);
    if (refused) return refused;
    throw e;
  }
  // Optional explicit format from the wizard's Format dropdown. 'auto' (or
  // unset) lets ADX infer from the URL extension; a recognized format is
  // emitted as a `with (format=...)` clause.
  const fmt = String(body?.format || 'auto').toLowerCase();
  const formatClause = fmt !== 'auto' && INGEST_FORMATS.has(fmt) ? ` with (format='${fmt}')` : '';
  // .ingest into table T (h'<url>') ; storage authn is via the cluster's
  // managed identity. If the cluster's MI doesn't have RBAC on the path,
  // ADX will return a clear error which we surface.
  const command = `.ingest into table ["${table}"] (h'${kqlEscapeSingle(source)}')${formatClause}`;
  try {
    const result = await executeMgmtCommand(database, command);
    return NextResponse.json({
      ok: true,
      tableName: table,
      mode: 'onelake',
      executionMs: result.executionMs,
      rows: result.rowCount,
    });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  // LAYER 1 — WRITE-scoped: every mode below writes to ADX or provisions ARM.
  const guard = await guardAdxItemRequest({
    itemId: id,
    itemType: 'eventhouse',
    notFound: 'eventhouse not found',
  });
  if (guard.res) return guard.res;
  const { item, session } = guard.ctx;

  const ct = (req.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    return handleFile(item, req);
  }
  const body = await req.json().catch(() => ({}));
  const kind = String(body?.kind || '').toLowerCase();
  if (kind === 'eventhub') return handleEventHub(session, item, body);
  if (kind === 'onelake') return handleOneLake(session, item, body);
  return NextResponse.json({ ok: false, error: 'unknown ingest kind; expected file / eventhub / onelake' }, { status: 400 });
}
