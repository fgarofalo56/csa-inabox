/**
 * Server-only: the PULL route of the Snowflake copy-in, for private deployments.
 *
 * Data Factory cannot copy from Snowflake without a Blob staging account that
 * Snowflake can reach. Here the Console asks the internal reader (`loom-migrate`,
 * `POST /copy`) to copy one table at a time into one run folder of Bronze, with a
 * write-only SAS for that folder. Contract: PRPs/backlog/snowflake-parity/
 * W1-extraction-spine.md, amendment of 2027-01-02.
 *
 * DRIVER. A loop in the Console process advances the job one reader call at a
 * time and saves after every step. Several replicas run, so the job document
 * carries a lease: every claim and every write is a replace with IfMatch, and a
 * driver that no longer holds the lease stops. A replica that dies leaves a
 * lease that expires; the next status read by the person who started the job
 * resumes it from the saved cursor.
 *
 * SECRETS. A Snowflake JWT and a SAS are minted per step and never stored,
 * logged or returned. Anything the reader says is redacted before it is kept.
 */
import { createHash, randomUUID } from 'node:crypto';

import { generateDirectoryWriteSas, getAccountName, pathToHttpsUrl } from '@/lib/azure/adls-client';
import { getBlobSuffix } from '@/lib/azure/cloud-endpoints';
import { migrationCopyJobsContainer } from '@/lib/azure/cosmos-client';
import { describeBindFailure } from '@/lib/install/provisioners/snowflake-connection';
import { logSafe } from '@/lib/util/log-safe';
import {
  copyJobId, summarizeCopyJob, type CopyJobDoc, type CopyObjectResult,
} from './copy-job-model';
import type { CopyInPlan } from './copy-plan';
import type { CopyStartResult } from './copy-engine';
import { callReaderCopy, isMigrateConfigured } from './migrate-client';
import { openSnowflakeConnection } from './snowflake-reader';

const BRONZE = 'bronze';

/** Longer than the longest step (a reader call times out at 150 s). */
export const PULL_LEASE_MS = 5 * 60_000;
export const PULL_MAX_ATTEMPTS = 3;
/** Wait before the second and the third try of a step. */
export const PULL_BACKOFF_MS = [2_000, 5_000] as const;
/** Keeps the job document well under the Cosmos item limit. */
export const MAX_PULL_OBJECTS = 500;

export const PULL_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'rate_limited', 'unreachable', 'sink_unreachable', 'deadline', 'still_running',
]);

/* ── planning ─────────────────────────────────────────────────────────────── */

/** A table's landing segment as one safe path segment; distinct names stay distinct. */
export function pullSegment(landingSegment: string): string {
  if (/^[A-Za-z0-9_.-]{1,200}$/.test(landingSegment) && !landingSegment.endsWith('.')) return landingSegment;
  const hash = createHash('sha256').update(landingSegment).digest('hex').slice(0, 16);
  return `${landingSegment.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}-${hash}`;
}

/** A new folder for one run of one table. Earlier runs are never touched. */
function runFolder(migrationId: string, segment: string): string {
  return `migrations/${migrationId}/${segment}/run-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/** Where the Delta step and the Serverless read find this run's files. */
function landing(folder: string): Pick<CopyObjectResult, 'landingPath' | 'readBack'> {
  const url = pathToHttpsUrl(BRONZE, `${folder}/`);
  return { landingPath: url, readBack: `SELECT TOP 100 * FROM OPENROWSET(BULK N'${url}', FORMAT = 'PARQUET') AS rows` };
}

/**
 * Check that the pull can run and seed one pending result per table. Nothing is
 * copied here; the route saves the job and starts the driver.
 */
export async function preparePullCopy(
  plan: CopyInPlan,
  migrationId: string,
  connection: { ownerOid: string; connectionId: string },
): Promise<CopyStartResult> {
  const refuse = (missing: string, message: string): CopyStartResult => ({ ok: false, gate: { missing, message } });
  const why = 'This deployment has no staging storage account, so Loom copies through its internal reader. ';
  if (!isMigrateConfigured()) {
    return refuse('LOOM_MIGRATE_URL', `${why}That reader (loom-migrate) is not deployed here. Deploy it, then run the copy.`);
  }
  if (plan.objects.length > MAX_PULL_OBJECTS) {
    return refuse(
      'object-budget',
      `This plan has ${plan.objects.length} tables. One copy job holds at most ${MAX_PULL_OBJECTS}. ` +
      'Narrow the plan and run the remainder as a second migration.',
    );
  }

  let database = '';
  try {
    const opened = await openSnowflakeConnection(connection.ownerOid, connection.connectionId);
    if (opened.kind === 'not-found') {
      return refuse(
        'snowflake-connection',
        'That connection was not found among yours: it may have been deleted, or it belongs to someone else. ' +
        'Pick one of your Snowflake connections.',
      );
    }
    if (opened.kind === 'gate') return refuse('snowflake-connection', `${why}${opened.message}`);
    database = opened.connection.database || '';
  } catch (e) {
    return refuse('snowflake-connection', `The Snowflake connection could not be opened: ${describeBindFailure(e)}.`);
  }

  const objects: CopyObjectResult[] = plan.objects.map((o) => {
    const segment = pullSegment(o.landingSegment);
    const folder = runFolder(migrationId, segment);
    const named = o.source.database;
    return {
      source: o.landingSegment,
      targetTable: o.targetTable,
      targetKind: o.targetKind,
      status: 'pending',
      rows: null,
      activityName: '',
      ...landing(folder),
      note: named || !database
        ? 'Waiting for the internal reader.'
        : `Waiting for the internal reader. The plan names no database, so the connection's (${database}) is read.`,
      pull: {
        database: named || database || undefined,
        schema: o.source.schema || undefined,
        table: o.source.name,
        segment,
        folder,
      },
    };
  });

  return {
    ok: true, route: 'pull', connectionId: connection.connectionId, objects,
    basePath: pathToHttpsUrl(BRONZE, `migrations/${migrationId}/`),
  };
}

/* ── the stored job ───────────────────────────────────────────────────────── */

type StoredJob = CopyJobDoc & { _etag?: string };

async function readStored(tenantId: string, migrationId: string): Promise<StoredJob | null> {
  const c = await migrationCopyJobsContainer();
  try {
    const { resource } = await c.item(copyJobId(migrationId), tenantId).read<StoredJob>();
    return resource ?? null;
  } catch (e) {
    if ((e as { code?: number })?.code === 404) return null;
    throw e;
  }
}

/**
 * Read, change and replace the job with IfMatch, re-reading after a lost race.
 * `change` returns false to write nothing. Returns the written job, or null.
 */
export async function mutatePullJob(
  tenantId: string,
  migrationId: string,
  change: (doc: CopyJobDoc) => boolean,
): Promise<CopyJobDoc | null> {
  const c = await migrationCopyJobsContainer();
  for (let i = 0; i < 5; i++) {
    const doc = await readStored(tenantId, migrationId);
    // Without an etag a replace could not detect a race, so nothing is written.
    if (!doc?._etag || !change(doc)) return null;
    const { status, totals } = summarizeCopyJob(doc.objects);
    doc.status = status;
    doc.totals = totals;
    doc.updatedAt = new Date().toISOString();
    if (status !== 'running' && doc.pull) delete doc.pull.lease;
    try {
      await c.item(doc.id, tenantId).replace(doc, { accessCondition: { type: 'IfMatch', condition: doc._etag } });
      return doc;
    } catch (e) {
      if ((e as { code?: number })?.code !== 412) throw e;
    }
  }
  return null;
}

export function newLease(holder: string, now = Date.now()): { holder: string; expiresAt: string } {
  return { holder, expiresAt: new Date(now + PULL_LEASE_MS).toISOString() };
}

function leaseLive(doc: CopyJobDoc, now = Date.now()): boolean {
  const until = Date.parse(doc.pull?.lease?.expiresAt || '');
  return Number.isFinite(until) && until > now;
}

/** Take the lease of a running pull job that nobody holds. At most one caller wins. */
export async function claimPullJob(tenantId: string, migrationId: string, holder: string): Promise<boolean> {
  const claimed = await mutatePullJob(tenantId, migrationId, (doc) => {
    if (doc.route !== 'pull' || !doc.pull || doc.status !== 'running' || leaseLive(doc)) return false;
    doc.pull.lease = newLease(holder);
    return true;
  });
  return claimed !== null;
}

/** The job as the browser may see it: no cursor, no lease, no connection or owner id. */
export function publicCopyJob(doc: CopyJobDoc): CopyJobDoc {
  if (doc.route !== 'pull') return doc;
  const { pull: _pull, objects, ...rest } = doc as CopyJobDoc & Record<string, unknown>;
  const job = Object.fromEntries(Object.entries(rest).filter(([k]) => !k.startsWith('_'))) as unknown as CopyJobDoc;
  return { ...job, objects: (objects as CopyObjectResult[]).map(({ pull: _state, ...o }) => o) };
}

/* ── one step ─────────────────────────────────────────────────────────────── */

/** Remove anything that could be a token or a SAS signature from reader text. */
function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
  return out
    .replace(/sig=[^&\s"']+/gi, 'sig=[redacted]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .slice(0, 400);
}

type Outcome =
  | { kind: 'progress'; done: boolean; cursor: unknown; rows: number; totalRows: number | null; files: number; notes: string[] }
  | { kind: 'retry'; message: string }
  | { kind: 'expired'; message: string }
  | { kind: 'failed'; message: string };

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** Ask the reader for one step. Never throws. */
async function step(ownerOid: string, connectionId: string, obj: CopyObjectResult): Promise<Outcome> {
  const state = obj.pull;
  if (!state?.database || !state.schema) {
    return { kind: 'failed', message: 'The plan does not name the database and schema of this table. Assess the source again.' };
  }
  const secrets: string[] = [];
  try {
    const opened = await openSnowflakeConnection(ownerOid, connectionId);
    if (opened.kind === 'not-found') return { kind: 'failed', message: 'The Snowflake connection no longer exists.' };
    if (opened.kind === 'gate') return { kind: 'failed', message: opened.message };
    const { host, token, tokenType, warehouse, role } = opened.connection;
    const { sas } = await generateDirectoryWriteSas(BRONZE, state.folder);
    const sig = new URLSearchParams(sas).get('sig') || '';
    secrets.push(token, sas, sig, encodeURIComponent(sig));

    const { status, body } = await callReaderCopy({
      connection: {
        host, token, tokenType,
        ...(warehouse ? { warehouse } : {}),
        ...(role ? { role } : {}),
      },
      source: { database: state.database, schema: state.schema, table: state.table },
      sink: { folderUrl: `https://${getAccountName()}.${getBlobSuffix()}/${BRONZE}/${state.folder}`, sas },
      cursor: state.cursor ?? null,
    });

    if (body.ok !== true) {
      const code = typeof body.code === 'string' ? body.code : '';
      const message = redact(String(body.error || `The reader answered ${status}.`), secrets) + (code ? ` (${code})` : '');
      if (PULL_RETRYABLE_CODES.has(code)) return { kind: 'retry', message };
      return { kind: code === 'result_expired' ? 'expired' : 'failed', message };
    }

    const rows = count(body.rows);
    const done = body.state === 'done';
    const cursor = done ? null : body.cursor;
    if (rows === null || (!done && (body.state !== 'running' || !cursor || typeof cursor !== 'object'))) {
      return { kind: 'failed', message: 'The reader answered in a form Loom does not understand.' };
    }
    const kept = JSON.stringify(cursor ?? null);
    if (secrets.some((s) => s && kept.includes(s))) {
      return { kind: 'failed', message: 'The reader put a credential in its cursor, so the cursor was not saved.' };
    }
    return {
      kind: 'progress', done, cursor, rows,
      totalRows: count(body.totalRows),
      files: count(body.files) ?? 0,
      notes: Array.isArray(body.notes) ? body.notes.map((n) => redact(String(n), secrets)) : [],
    };
  } catch (e) {
    return { kind: 'retry', message: redact(`The step could not be completed: ${(e as Error)?.message || e}`, secrets) };
  }
}

/** Fold one outcome into the object. Returns the wait before the next step. */
function apply(obj: CopyObjectResult, out: Outcome, migrationId: string): number {
  const state = obj.pull!;
  const finish = (status: 'succeeded' | 'failed', note: string) => {
    obj.status = status;
    obj.note = note;
    delete state.cursor;
    delete state.attempts;
  };

  if (out.kind === 'progress') {
    obj.status = 'running';
    obj.rows = out.rows;
    obj.totalRows = out.totalRows;
    obj.files = out.files;
    const notes = [...new Set([...(obj.notes || []), ...out.notes])].slice(0, 50);
    if (notes.length) obj.notes = notes;
    delete state.attempts;
    if (!out.done) {
      state.cursor = out.cursor;
      obj.note = 'The internal reader is copying.';
    } else if (out.totalRows !== null && out.rows !== out.totalRows) {
      finish('failed', `The reader wrote ${out.rows} rows but Snowflake counted ${out.totalRows}.`);
    } else {
      finish('succeeded', 'Copied to Bronze (Parquet). Materialize as managed Delta to read it in the lakehouse editor.');
    }
    return 0;
  }

  if (out.kind === 'retry') {
    const attempts = (state.attempts || 0) + 1;
    if (attempts >= PULL_MAX_ATTEMPTS) {
      finish('failed', out.message);
      return 0;
    }
    state.attempts = attempts;
    obj.status = 'running';
    obj.note = `Trying again (${attempts + 1} of ${PULL_MAX_ATTEMPTS}). ${out.message}`;
    return PULL_BACKOFF_MS[attempts - 1];
  }

  if (out.kind === 'expired' && !state.restarts) {
    state.restarts = 1;
    state.folder = runFolder(migrationId, state.segment);
    delete state.cursor;
    delete state.attempts;
    delete obj.totalRows;
    delete obj.files;
    delete obj.notes;
    Object.assign(obj, landing(state.folder), { status: 'running', rows: null });
    obj.note = 'The Snowflake result expired, so this table is being copied again from the start.';
    return 0;
  }

  finish('failed', out.message);
  return 0;
}

/* ── the driver ───────────────────────────────────────────────────────────── */

export interface PullDriverOptions {
  /** Called once, by the driver whose write finished the job. */
  onFinished?: (doc: CopyJobDoc) => Promise<unknown> | unknown;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Advance a job this `holder` has the lease on, one table after another, until
 * it finishes or the lease is lost.
 */
export async function drivePullJob(
  tenantId: string,
  migrationId: string,
  holder: string,
  options: PullDriverOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const held = (change: (doc: CopyJobDoc) => void) => mutatePullJob(tenantId, migrationId, (doc) => {
    if (!doc.pull || doc.status !== 'running' || doc.pull.lease?.holder !== holder) return false;
    doc.pull.lease = newLease(holder);
    change(doc);
    return true;
  });
  const next = (o: CopyObjectResult) => o.status === 'pending' || o.status === 'running';

  for (;;) {
    // The heartbeat: the lease is renewed before every step.
    const doc = await held((d) => {
      const o = d.objects.find(next);
      if (o) o.status = 'running';
    });
    if (!doc?.pull) return;
    const index = doc.objects.findIndex(next);
    if (index < 0) return;

    const outcome = await step(doc.pull.ownerOid, doc.pull.connectionId, doc.objects[index]);
    let wait = 0;
    const saved = await held((d) => { wait = apply(d.objects[index], outcome, migrationId); });
    if (!saved) return;
    if (saved.status !== 'running') {
      await options.onFinished?.(saved);
      return;
    }
    if (wait) await sleep(wait);
  }
}

/** Run the driver in the background. A crash leaves a lease that expires. */
export function launchPullDriver(
  tenantId: string,
  migrationId: string,
  holder: string,
  options: PullDriverOptions = {},
): void {
  void drivePullJob(tenantId, migrationId, holder, options).catch((e) => {
    // eslint-disable-next-line no-console
    console.warn('[migrate-copy] pull driver stopped; it resumes when the lease expires:', logSafe((e as Error)?.name || 'error'));
  });
}

/**
 * The job for a status read. A running job whose lease expired is resumed for
 * the person who started it (it reads through their saved connection); anyone
 * else is told it is paused.
 */
export async function pullJobStatus(
  doc: CopyJobDoc,
  callerOid: string,
  options: PullDriverOptions = {},
): Promise<CopyJobDoc> {
  if (doc.status !== 'running' || !doc.pull || leaseLive(doc)) return publicCopyJob(doc);
  if (doc.pull.ownerOid !== callerOid) {
    return {
      ...publicCopyJob(doc),
      paused: `This copy is paused. It reads through the saved connection of ${doc.startedBy}, ` +
        'so it continues only when they open it.',
    };
  }
  const holder = randomUUID();
  if (await claimPullJob(doc.tenantId, doc.migrationId, holder)) {
    launchPullDriver(doc.tenantId, doc.migrationId, holder, options);
  }
  return publicCopyJob(doc);
}
