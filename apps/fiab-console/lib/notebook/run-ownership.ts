/**
 * Who a notebook run belongs to.
 *
 * A run id names a Spark session, a Databricks run or an Azure ML job by a number or a
 * name that anyone can guess, and Loom reads all of them with one identity. Notebook
 * access therefore says nothing about the run: without a record a caller could read the
 * output of any run, or send code into another person's session.
 *
 * A session Loom starts for a user carries that user in its Livy name
 * (`ownSparkSessionName`). A session leased from the warm pool was named before it had an
 * owner, so the lease is recorded in the notebook as a signature over the user and the
 * session. Databricks and Azure ML run ids carry a signature over the notebook. Notebook
 * state is editable by users, which is why the records are signed. The key is derived from
 * SESSION_SECRET under its own label, like `app/api/lakehouse/_lib/job-handle.ts`.
 */
import crypto from 'node:crypto';
import type { SessionPayload } from '@/lib/auth/session';
import { mayUseSparkSession, ownSparkSessionName } from '@/lib/api/synapse-access';

const KEEP = 20;

export interface SavedSparkSession {
  pool?: string; id?: number; kind?: string; sizingKey?: string;
  request?: Record<string, unknown> | null; displayLoaded?: boolean; poolLeaseId?: string;
}
/** The part of a notebook's state this module reads and writes. */
export interface SparkOwnershipState {
  sparkSession?: SavedSparkSession | null;
  sparkSessions?: Record<string, SavedSparkSession>;
  sparkLeases?: Record<string, string>;
  [k: string]: unknown;
}
type Livy = { name?: string | null } | null | undefined;

function sign(...parts: Array<string | number>): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf-8'), Buffer.alloc(32), Buffer.from('loom-notebook-run-v1'), 32) as ArrayBuffer);
  return crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('base64url');
}

function matches(given: unknown, expected: string): boolean {
  const a = Buffer.from(typeof given === 'string' ? given : '');
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const oidOf = (s: SessionPayload) => (s.claims.oid || '').trim().toLowerCase();
/** The Livy name is part of the signature: session numbers start again when a pool is recreated. */
const lease = (s: SessionPayload, pool: string, id: number, name: string) => sign('spark-lease', oidOf(s), pool, id, name);
const last = <T,>(m: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(m).slice(-KEEP));

/** The session this user last ran the notebook in, else the notebook's last one. Check it with `mayUseNotebookSession`. */
export function savedSparkSession(session: SessionPayload, state: SparkOwnershipState): SavedSparkSession | null {
  return state.sparkSessions?.[ownSparkSessionName(session)] ?? state.sparkSession ?? null;
}

/** True when `session` started this Livy session or leased it from the warm pool. */
export function mayUseNotebookSession(session: SessionPayload, state: SparkOwnershipState, pool: string, id: number, livy: Livy): boolean {
  if (mayUseSparkSession(session, livy ?? null)) return true;
  if (!livy?.name || !oidOf(session)) return false;
  return matches(state.sparkLeases?.[`${pool}:${id}`], lease(session, pool, id, livy.name));
}

/** State changes that record `saved` as this user's session. `livy` is given for a session leased from the warm pool. */
export function recordSparkSession(
  session: SessionPayload, state: SparkOwnershipState, saved: SavedSparkSession & { pool: string; id: number }, livy?: Livy,
): Partial<SparkOwnershipState> {
  const own = ownSparkSessionName(session);
  const { [own]: _previous, ...others } = state.sparkSessions || {};
  return {
    sparkSession: saved,
    sparkSessions: last({ ...others, [own]: saved }),
    ...(livy?.name ? { sparkLeases: last({ ...(state.sparkLeases || {}), [`${saved.pool}:${saved.id}`]: lease(session, saved.pool, saved.id, livy.name) }) } : {}),
  };
}

/** `runId` with a signature that ties it to this notebook. */
export const signRunId = (notebookId: string, runId: string): string => `${runId}~${sign('run', notebookId, runId)}`;

/** The run id inside a signed one, or null when Loom did not start that run for this notebook. */
export function openRunId(notebookId: string, signed: string): string | null {
  const at = signed.lastIndexOf('~');
  if (at <= 0) return null;
  const runId = signed.slice(0, at);
  return matches(signed.slice(at + 1), sign('run', notebookId, runId)) ? runId : null;
}

export const NOT_THIS_NOTEBOOKS_RUN = {
  ok: false,
  code: 'not_this_notebooks_run',
  error: 'Loom has no record that this notebook started that run. Run the cell again.',
} as const;
