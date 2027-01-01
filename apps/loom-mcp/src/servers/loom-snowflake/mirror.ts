/**
 * `loom.snowflake.mirror.plan` / `.apply` — a facade over the console's
 * mirrored-database routes, which drive `lib/azure/mirror-engine.ts`. No copy
 * engine lives here.
 *
 *   GET  /api/connections                                        the caller's own connections
 *   GET  /api/items/mirrored-database/{id}?workspaceId=          an existing mirror
 *   POST /api/items/mirrored-database?workspaceId=               create
 *   POST /api/items/mirrored-database/{id}/lifecycle?workspaceId=  { action: 'start' }
 *
 * The database mirrored is always the connection's own. The ADF linked service
 * is built from the connection (`lib/azure/snowflake-adf.ts`) and the source
 * dataset carries only schema and table, so a database named anywhere else
 * would label the mirror without changing what is copied.
 *
 * State is reported from what the start reply established. The console answers
 * `Running` both when the initial load succeeded and when it stopped waiting,
 * so that word is never passed on: tables still `pending` mean `unknown`.
 */
import { z } from 'zod';
import { LoomApiError, isLoomApiError } from '@csa-loom/sdk';
import type { AuthContext, ToolSpec } from '../../core/types.js';
import { consoleOk, consoleRequest, isObject, refusal, type ConsoleReply, type Json } from './console.js';
import { readerTable, column } from './reader.js';

export const MIRROR_ROUTE = '/api/items/mirrored-database';
/** The lifecycle route allows itself 300 s. */
export const START_TIMEOUT_MS = 310_000;
/** The console's default `LOOM_MIRROR_MAX_TABLES`; a deployment can change it. */
const DEFAULT_TABLE_CAP = 50;

interface TableRef {
  schema: string;
  table: string;
}

const tablesArg = z
  .array(z.strictObject({ schema: z.string().min(1), table: z.string().min(1) }))
  .min(1)
  .describe(
    'Tables of the connection’s database, named exactly as loom.snowflake.tables.list returns them. ' +
      'No database part; a name containing a dot is refused.',
  );

/**
 * The SDK strips unknown keys from a raw shape, so `database: "FINANCE"` would
 * be dropped and the connection's database copied with no word to the caller.
 * It validates a full zod object as given, so a strict one refuses them.
 * `ToolSpec.inputSchema` is typed as a raw shape, hence the cast.
 */
function strictArgs(shape: z.ZodRawShape): z.ZodRawShape {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `Unknown argument: ${issue.keys.join(', ')}. Nothing was written. ` +
          'A mirror always reads the database of its Snowflake connection.'
        : undefined,
  }) as unknown as z.ZodRawShape;
}

/**
 * Refuse a name that could carry a database part (`FINANCE.PUBLIC.T`). A quoted
 * Snowflake identifier may contain a dot, but that cannot be told apart from a
 * qualified name here, so both are refused.
 */
function assertUnqualified(tables: TableRef[]): void {
  const bad = tables.filter((t) => String(t.schema).includes('.') || String(t.table).includes('.'));
  if (bad.length) {
    throw new LoomApiError(
      `Refused: ${bad.map((t) => `schema "${t.schema}", table "${t.table}"`).join('; ')}. ` +
        'Give the schema and the table separately, without a database; a name containing a dot is not mirrored here. ' +
        'Nothing was written.',
      400,
      'qualified_table_name',
    );
  }
}

const q = (workspaceId: string) => `?workspaceId=${encodeURIComponent(workspaceId)}`;

/** The caller's own Snowflake connection. Anyone else's is not in the list. */
async function snowflakeConnection(auth: AuthContext, connectionId: string): Promise<Json> {
  const body = await consoleOk(auth, 'GET', '/api/connections');
  if (!Array.isArray(body.connections)) {
    throw new LoomApiError('GET /api/connections answered without a connection list.', 502, 'unexpected_response');
  }
  const found = body.connections.find((c): c is Json => isObject(c) && c.id === connectionId);
  if (!found) {
    throw new LoomApiError(
      `Connection ${connectionId} is not among your Loom connections. Nothing was written.`,
      404,
      'connection_not_found',
    );
  }
  if (found.type !== 'snowflake') {
    throw new LoomApiError(`Connection ${connectionId} is not a Snowflake connection.`, 400, 'not_a_snowflake_connection');
  }
  return found;
}

function sourceOf(conn: Json): { server: string; database: string } {
  const server = String(conn.host ?? '').trim();
  const database = String(conn.database ?? '').trim();
  if (!server) throw new LoomApiError('The connection has no account (host).', 400, 'connection_incomplete');
  if (!database) {
    throw new LoomApiError(
      'The connection names no database, and a mirror reads the database of its connection. ' +
        'Save a Snowflake connection in Loom that names one. Nothing was written.',
      400,
      'database_required',
    );
  }
  return { server, database };
}

/**
 * Check a saved mirror before it is started: the copy reads the database of the
 * mirror's saved connection, whatever database the mirror records.
 *
 * Names are compared exactly. Snowflake folds an unquoted name to upper case but
 * keeps a quoted one as written, so `sales` and `SALES` can be two databases,
 * and nothing here says which form either value was meant as.
 */
async function savedTables(
  auth: AuthContext,
  mirrorId: string,
  source: Json,
  givenConnectionId: unknown,
): Promise<TableRef[] | undefined> {
  const saved = typeof source.connectionId === 'string' ? source.connectionId : '';
  if (!saved) {
    throw new LoomApiError(
      `Mirror ${mirrorId} has no saved connection. Choose one on the mirror in Loom. Nothing was written.`,
      400,
      'mirror_without_connection',
    );
  }
  if (givenConnectionId !== undefined && String(givenConnectionId) !== saved) {
    throw new LoomApiError(
      `Mirror ${mirrorId} is saved with connection ${saved}, not ${String(givenConnectionId)}. Omit connectionId to ` +
        'use the saved one, or change the mirror’s connection in Loom. Nothing was written.',
      409,
      'mirror_connection_mismatch',
    );
  }
  const { database } = sourceOf(await snowflakeConnection(auth, saved));
  const recorded = String(source.database ?? '').trim();
  if (recorded !== database) {
    throw new LoomApiError(
      `Mirror ${mirrorId} records database "${recorded}" but its connection ${saved} points at "${database}", ` +
        `which is what would be copied. In Loom, set the mirror’s database to "${database}", or give the mirror ` +
        `a connection whose database is "${recorded}". Names must match exactly, including case. Nothing was written.`,
      409,
      'mirror_database_mismatch',
    );
  }
  if (!Array.isArray(source.tables)) return undefined;
  const tables = source.tables as TableRef[];
  assertUnqualified(tables);
  return tables;
}

async function planMirror(auth: AuthContext, args: Json): Promise<{ data: unknown; count?: number }> {
  const connectionId = String(args.connectionId);
  const tables = args.tables as TableRef[];
  assertUnqualified(tables);
  const conn = await snowflakeConnection(auth, connectionId);
  const source = sourceOf(conn);
  const warnings: string[] = [];
  const found = new Map<string, { rows: unknown; bytes: unknown; type: unknown }>();
  let verified = true;
  try {
    for (const schema of new Set(tables.map((t) => t.schema))) {
      const listing = await readerTable(auth, connectionId, 'tables', { database: source.database, schema });
      const [s, n, type, rows, bytes] = ['TABLE_SCHEMA', 'TABLE_NAME', 'TABLE_TYPE', 'ROW_COUNT', 'BYTES'].map((c) =>
        column(listing, c),
      ) as [number, number, number, number, number];
      for (const row of listing.rows) {
        found.set(JSON.stringify([row[s], row[n]]), { type: row[type], rows: row[rows], bytes: row[bytes] });
      }
      if (listing.truncated) {
        warnings.push(`The table list for ${schema} was cut off (${listing.cappedBy}); a table may be missed.`);
      }
    }
  } catch (e) {
    // A connection the reader cannot sign in with can still be mirrored by ADF.
    // Every other refusal is the caller's answer.
    if (!isLoomApiError(e) || e.code !== 'connection_gated') throw e;
    verified = false;
    warnings.push(`The tables were NOT checked against Snowflake. ${e.message}`);
  }

  const planned = tables.map((t) => {
    const hit = found.get(JSON.stringify([t.schema, t.table]));
    if (verified && !hit) warnings.push(`${t.schema}.${t.table} is not in the table list (names are case-sensitive).`);
    return { schema: t.schema, table: t.table, found: verified ? Boolean(hit) : null, ...(hit ?? {}) };
  });
  const sizes = planned.map((t) => ('bytes' in t && t.bytes != null ? Number(t.bytes) : NaN));
  if (tables.length > DEFAULT_TABLE_CAP) {
    warnings.push(
      `${tables.length} tables requested. The console mirrors at most LOOM_MIRROR_MAX_TABLES per mirror (default ${DEFAULT_TABLE_CAP}).`,
    );
  }
  return {
    data: {
      mode: 'dry-run',
      source: { connectionId, connectionName: conn.name, ...source },
      tables: planned,
      // Snowflake's own stored size. Null unless it was read for every table.
      estimatedBytes: sizes.every(Number.isFinite) ? sizes.reduce((a, b) => a + b, 0) : null,
      warnings,
      next: 'loom.snowflake.mirror.apply with workspaceId, connectionId, tables and apply:true',
    },
    count: planned.length,
  };
}

/** What a lifecycle `start` reply established. */
export function mirrorOutcome(auth: AuthContext, mirrorId: string, reply: ConsoleReply, requested?: TableRef[]): Json {
  const { status, body } = reply;
  const after = body && isObject(body.after) ? body.after : undefined;
  if (!after) {
    // A 4xx with a body is the console refusing to start. Anything else says nothing.
    if (body && status >= 400 && status < 500) {
      const refused = refusal(auth, `Starting mirror ${mirrorId}`, reply);
      throw new LoomApiError(refused.message, status, refused.code, refused.hint);
    }
    throw new LoomApiError(
      `The state of mirror ${mirrorId} is unknown: the start request answered HTTP ${status} without a run result. ` +
        'Check the mirror in Loom before starting it again.',
      status,
      'mirror_state_unknown',
    );
  }
  const tables = Array.isArray(body?.tables) ? body.tables.filter(isObject) : [];
  const failed = tables.filter((t) => t.status === 'error');
  const note = typeof body?.note === 'string' ? body.note : undefined;
  if (isObject(body?.gate) && after.mirroringStatus !== 'Error') {
    throw new LoomApiError(
      `Mirror ${mirrorId} did not start: ${String(body.gate.message ?? body.gate.missing)}`,
      status,
      'mirror_gated',
    );
  }
  if (after.mirroringStatus === 'Error' || failed.length > 0 || typeof body?.error === 'string') {
    const why = [
      body?.error,
      ...failed.map((t) => `${t.schema}.${t.table}: ${t.error ?? t.note ?? 'failed'}`),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);
    throw new LoomApiError(
      `Mirror ${mirrorId} run FAILED: ${why.join('; ') || 'the console gave no message'}`,
      status,
      'mirror_run_failed',
    );
  }

  const loaded = body?.ok === true && tables.length > 0 && tables.every((t) => t.status === 'replicated');
  const mirrored = new Set(tables.map((t) => JSON.stringify([t.schema, t.table])));
  const notMirrored = (requested ?? []).filter((t) => !mirrored.has(JSON.stringify([t.schema, t.table])));
  return {
    mirrorId,
    state: loaded && notMirrored.length === 0 ? 'initial_load_succeeded' : 'unknown',
    ...(loaded && notMirrored.length === 0
      ? {}
      : { reason: 'The start reply did not establish that every requested table landed. Check the mirror in Loom.' }),
    tables: tables.map((t) => ({ schema: t.schema, table: t.table, status: t.status, rows: t.rows, bytes: t.bytes })),
    ...(notMirrored.length ? { notMirrored } : {}),
    note,
  };
}

/**
 * Create the mirror and return its id. Only the console saying no means nothing
 * was made; with no answer, or a server error, the item may exist.
 */
async function createMirror(auth: AuthContext, path: string, body: Json): Promise<string> {
  const unknown = (why: string, status: number) =>
    new LoomApiError(
      `The mirror may or may not have been created: ${why}. Before retrying, look for a mirrored database named ` +
        `"${String(body.displayName)}" in the workspace in Loom (GET ${path}). If it is there, call apply with its ` +
        'id as mirrorId; calling with connectionId and tables again could make a second one.',
      status,
      'mirror_create_unknown',
    );
  let reply: ConsoleReply;
  try {
    reply = await consoleRequest(auth, 'POST', path, body);
  } catch (e) {
    throw unknown(e instanceof Error ? e.message : String(e), 0);
  }
  const { status } = reply;
  const item = reply.body && isObject(reply.body.mirroredDatabase) ? reply.body.mirroredDatabase : undefined;
  if (status < 300 && reply.body?.ok === true && typeof item?.id === 'string') return item.id;
  if (reply.body && status < 500 && (status >= 400 || reply.body.ok === false)) {
    throw refusal(auth, `POST ${MIRROR_ROUTE}`, reply);
  }
  throw unknown(`the create request answered HTTP ${status} without a mirror id`, status);
}

/** A failure after the create: carry the id, so a retry starts that mirror. */
function afterCreate(e: unknown, mirrorId: string): LoomApiError {
  const api = isLoomApiError(e) ? e : undefined;
  return new LoomApiError(
    `${e instanceof Error ? e.message : String(e)} The mirror WAS created, with mirrorId "${mirrorId}". To retry, ` +
      `call apply with workspaceId, mirrorId "${mirrorId}" and apply:true; calling with connectionId and tables ` +
      'again would make a second mirror.',
    api?.status ?? 0,
    api?.code ?? 'mirror_state_unknown',
    api?.hint,
  );
}

async function applyMirror(
  auth: AuthContext,
  args: Json,
): Promise<{ data: unknown; count?: number; audit: { mutation: 'planned' | 'applied'; target: string } }> {
  const apply = args.apply === true;
  const workspaceId = String(args.workspaceId);
  let mirrorId = args.mirrorId === undefined ? undefined : String(args.mirrorId);
  let create: Json | undefined;
  let requested: TableRef[] | undefined;

  if (mirrorId) {
    const extra = ['tables', 'displayName'].filter((k) => args[k] !== undefined);
    if (extra.length) {
      throw new LoomApiError(
        `With mirrorId the mirror's saved settings are used; remove ${extra.join(', ')}. Nothing was written.`,
        400,
        'invalid_arguments',
      );
    }
    const existing = await consoleOk(auth, 'GET', `${MIRROR_ROUTE}/${encodeURIComponent(mirrorId)}${q(workspaceId)}`);
    const source = isObject(existing.source) ? existing.source : {};
    if (source.sourceType !== 'Snowflake') {
      throw new LoomApiError(`Mirror ${mirrorId} is not a Snowflake mirror.`, 400, 'not_a_snowflake_mirror');
    }
    requested = await savedTables(auth, mirrorId, source, args.connectionId);
  } else {
    if (args.connectionId === undefined || args.tables === undefined) {
      throw new LoomApiError('Pass mirrorId, or connectionId and tables.', 400, 'invalid_arguments');
    }
    const connectionId = String(args.connectionId);
    requested = args.tables as TableRef[];
    assertUnqualified(requested);
    const source = sourceOf(await snowflakeConnection(auth, connectionId));
    create = {
      displayName: String(args.displayName ?? `${source.database} (Snowflake)`),
      sourceType: 'Snowflake',
      connectionId,
      ...source,
      tables: requested,
    };
  }

  const createPath = `${MIRROR_ROUTE}${q(workspaceId)}`;
  if (!apply) {
    const id = mirrorId ?? '{new id}';
    return {
      data: {
        mode: 'dry-run',
        wouldMutate: true,
        plan: [
          ...(create ? [{ method: 'POST', endpoint: createPath, body: create }] : []),
          {
            method: 'POST',
            endpoint: `${MIRROR_ROUTE}/${id}/lifecycle${q(workspaceId)}`,
            body: { action: 'start' },
          },
        ],
        note: 'Nothing was written. Re-invoke with apply:true to execute.',
      },
      audit: { mutation: 'planned', target: `mirrored-database:${mirrorId ?? workspaceId}` },
    };
  }

  if (create) mirrorId = await createMirror(auth, createPath, create);
  const id = mirrorId as string;
  let outcome: Json;
  try {
    let reply: ConsoleReply;
    try {
      reply = await consoleRequest(
        auth,
        'POST',
        `${MIRROR_ROUTE}/${encodeURIComponent(id)}/lifecycle${q(workspaceId)}`,
        { action: 'start' },
        START_TIMEOUT_MS,
      );
    } catch (e) {
      throw new LoomApiError(
        `The state of mirror ${id} is unknown: ${e instanceof Error ? e.message : String(e)}. ` +
          'Check the mirror in Loom before starting it again.',
        0,
        'mirror_state_unknown',
      );
    }
    outcome = mirrorOutcome(auth, id, reply, requested);
  } catch (e) {
    throw create ? afterCreate(e, id) : e;
  }
  return {
    data: { mode: 'applied', created: Boolean(create), ...outcome },
    audit: { mutation: 'applied', target: `mirrored-database:${id}` },
  };
}

export function mirrorTools(): ToolSpec[] {
  return [
    {
      name: 'loom.snowflake.mirror.plan',
      title: 'Plan a Snowflake mirror',
      description:
        'Read-only. Check the chosen Snowflake tables exist, report their Snowflake row and byte counts, and list warnings. ' +
        'Writes nothing; use loom.snowflake.mirror.apply to create and start the mirror. ' +
        'Always the connection’s database.',
      inputSchema: strictArgs({
        connectionId: z.string().describe('Loom connection id of your Snowflake connection.'),
        tables: tablesArg,
      }),
      readOnly: true,
      minScope: 'read-only',
      run: ({ auth, args }) => planMirror(auth, args),
    },
    {
      name: 'loom.snowflake.mirror.apply',
      title: 'Create and start a Snowflake mirror',
      description:
        'Create a mirrored database for a Snowflake connection (or take an existing mirrorId) and start it through Loom’s mirroring engine. ' +
        'DRY-RUN by default; pass apply:true to write. Reports initial_load_succeeded, unknown, or an error; a failed run is an error with the run’s message. ' +
        'Always the connection’s database.',
      inputSchema: strictArgs({
        workspaceId: z.string().describe('Loom workspace id that holds (or will hold) the mirror.'),
        mirrorId: z.string().optional().describe('Start this existing Snowflake mirror instead of creating one.'),
        connectionId: z
          .string()
          .optional()
          .describe('Loom connection id (to create a mirror). With mirrorId it must be the mirror’s saved one.'),
        tables: tablesArg.optional(),
        displayName: z.string().min(1).optional().describe('Name for the new mirror.'),
        apply: z.boolean().optional().describe('Default false = DRY-RUN. Set true to create and start.'),
      }),
      readOnly: false,
      minScope: 'read-write',
      run: ({ auth, args }) => applyMirror(auth, args),
    },
  ];
}
