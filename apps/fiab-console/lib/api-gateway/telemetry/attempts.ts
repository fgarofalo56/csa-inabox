/**
 * Pool attempt telemetry (W7-2): the `loom-attempt v=1` trace the pool API policy writes once per backend
 * attempt, the KQL that reads it from the gateway's Log Analytics, and the parser.
 *
 *   loom-attempt v=1 g=<gateway> p=<pool slug> n=<attempt, from 1> s=<HTTP status> m=<member host | ->
 *
 * Pure: no I/O. The query runner is a port (pools/health.ts takes the rows), so the same code is tested with
 * fixtures and run against a real workspace in production.
 *
 * NOT verified live: that the gateway's `TraceRecords` column carries these messages with the diagnostics
 * settings the plane enables (W4 owns them). pool-probe.mjs reads them back after a forced failover.
 */
import { PLANE_PREFIX } from '../policy/common';

export const ATTEMPT_TRACE_SOURCE = `${PLANE_PREFIX}-attempt`;

export interface AttemptRecord {
  at?: string;
  /** Groups the attempts of one client request. Absent = the row cannot be grouped and counts as its own request. */
  correlationId?: string;
  apiId?: string;
  gateway: string;
  pool: string;
  /** 1 = the first attempt. */
  n: number;
  status: number;
  /** Member host, or null when the gateway could not name the member. */
  member: string | null;
}

const MESSAGE_RE = /^loom-attempt v=1 g=(\S+) p=(\S+) n=(\d+) s=(\d{3}) m=(\S+)$/;

/** Parse one trace message. Null for anything that is not a well-formed v=1 attempt (other versions are ignored, never guessed at). */
export function parseAttemptMessage(message: string): Omit<AttemptRecord, 'at' | 'correlationId' | 'apiId'> | null {
  const m = MESSAGE_RE.exec(message.trim());
  if (!m) return null;
  const n = Number(m[3]);
  const status = Number(m[4]);
  if (n < 1 || n > 30) return null;
  return { gateway: m[1], pool: m[2], n, status, member: m[5] === '-' ? null : m[5] };
}

export interface AttemptQueryOptions {
  /** APIM API ids of the pools to read (`loom-pool-<slug>`). */
  apiIds: string[];
  /** Look-back window in hours, 1..168. */
  hours: number;
}

const API_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export const ATTEMPT_QUERY_ROW_CAP = 50000;

/** KQL for the attempt traces of the given pools. Values are validated before they reach the query text. */
export function attemptsQuery(opts: AttemptQueryOptions): string {
  if (opts.apiIds.length === 0) throw new Error('attemptsQuery needs at least one API id');
  for (const id of opts.apiIds) if (!API_ID_RE.test(id)) throw new Error(`API id "${id.slice(0, 40)}" cannot be used in a query`);
  if (!Number.isInteger(opts.hours) || opts.hours < 1 || opts.hours > 168) throw new Error('hours must be a whole number from 1 to 168');
  const ids = opts.apiIds.map((i) => `'${i}'`).join(', ');
  return [
    'ApiManagementGatewayLogs',
    `| where TimeGenerated > ago(${opts.hours}h)`,
    `| where ApiId in~ (${ids})`,
    '| mv-expand tr = TraceRecords',
    `| where tostring(tr.source) == '${ATTEMPT_TRACE_SOURCE}'`,
    '| project TimeGenerated, ApiId, CorrelationId, Message = tostring(tr.message)',
    '| order by TimeGenerated asc',
    `| take ${ATTEMPT_QUERY_ROW_CAP}`,
  ].join('\n');
}

export interface ParsedAttempts {
  records: AttemptRecord[];
  /** Rows whose message was not a v=1 attempt (counted, never silently dropped). */
  skipped: number;
  /** True when the row cap was reached: the window holds more attempts than were read. */
  truncated: boolean;
}

/** Map a Log Analytics table (`columns` + `rows`) to attempt records. */
export function parseAttemptRows(columns: string[], rows: unknown[][]): ParsedAttempts {
  const ix = (name: string) => columns.indexOf(name);
  const iMsg = ix('Message');
  if (iMsg < 0) throw new Error('The attempt query result has no Message column.');
  const iAt = ix('TimeGenerated');
  const iCorr = ix('CorrelationId');
  const iApi = ix('ApiId');
  const records: AttemptRecord[] = [];
  let skipped = 0;
  for (const r of rows) {
    const p = typeof r[iMsg] === 'string' ? parseAttemptMessage(r[iMsg] as string) : null;
    if (!p) { skipped++; continue; }
    records.push({
      ...p,
      ...(iAt >= 0 && typeof r[iAt] === 'string' ? { at: r[iAt] as string } : {}),
      ...(iCorr >= 0 && typeof r[iCorr] === 'string' && r[iCorr] ? { correlationId: r[iCorr] as string } : {}),
      ...(iApi >= 0 && typeof r[iApi] === 'string' ? { apiId: r[iApi] as string } : {}),
    });
  }
  return { records, skipped, truncated: rows.length >= ATTEMPT_QUERY_ROW_CAP };
}
