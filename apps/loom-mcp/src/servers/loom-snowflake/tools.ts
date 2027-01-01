/**
 * `loom-snowflake` tools: browse a customer's Snowflake account, and mirror
 * tables from it, with the caller's own Loom credential.
 *
 * Nothing here talks to Snowflake. Every read is `POST /api/migrate/snowflake`
 * on the console, which resolves the caller's saved connection. There is no
 * credential tool: connections are made in Loom.
 */
import { z } from 'zod';
import { LoomApiError } from '@csa-loom/sdk';
import type { ToolSpec } from '../../core/types.js';
import { clampLimit, MAX_ROWS_HARD } from '../loom-query/guards.js';
import { assertReadOnlySnowflake } from './guards.js';
import { readerOp, readerTable, column, capped, cappedSections, type Table } from './reader.js';
import { mirrorTools } from './mirror.js';

const connectionId = z.string().describe('Loom connection id of your Snowflake connection.');
const database = z.string().optional().describe('Database (default: the connection’s). Case-sensitive.');
const str = (v: unknown): string | undefined => (v === undefined ? undefined : String(v));

/** A read-only tool: same floor for all of them. */
function read(spec: Omit<ToolSpec, 'readOnly' | 'minScope'>): ToolSpec {
  return { ...spec, readOnly: true, minScope: 'read-only' };
}

/** `SHOW`/listing ops that take nothing or a database. */
function listTool(name: string, title: string, description: string, op: string, needsDatabase = false): ToolSpec {
  return read({
    name,
    title,
    description,
    inputSchema: { connectionId, ...(needsDatabase ? { database } : {}) },
    async run({ auth, args }) {
      return capped(await readerTable(auth, String(args.connectionId), op, { database: str(args.database) }));
    },
  });
}

function filterTables(table: Table, kind: string): Table {
  if (kind === 'all') return table;
  if (kind === 'iceberg') {
    if (table.icebergKnown !== true) {
      throw new LoomApiError(
        'Iceberg tables cannot be told apart here: the reader reports no IS_ICEBERG column for this database.',
        422,
        'iceberg_unknown',
      );
    }
    const i = column(table, 'IS_ICEBERG');
    return { ...table, rows: table.rows.filter((r) => String(r[i]).toUpperCase() === 'YES') };
  }
  const i = column(table, 'TABLE_TYPE');
  const isView = (r: unknown[]) => String(r[i]).toUpperCase().includes('VIEW');
  return { ...table, rows: table.rows.filter((r) => (kind === 'view' ? isView(r) : !isView(r))) };
}

/** The Snowflake tools. */
export function snowflakeTools(): ToolSpec[] {
  return [
    listTool('loom.snowflake.databases.list', 'List Snowflake databases', 'SHOW DATABASES on the account.', 'databases'),
    listTool(
      'loom.snowflake.schemas.list',
      'List Snowflake schemas',
      'SHOW SCHEMAS in a database.',
      'schemas',
      true,
    ),
    read({
      name: 'loom.snowflake.tables.list',
      title: 'List Snowflake tables and views',
      description:
        'Tables and views of a database (optionally one schema), with type, rows and bytes. `kind` filters to table, view or iceberg. ' +
        'A filter applies to what was read, so a truncated result may be missing matches.',
      inputSchema: {
        connectionId,
        database,
        schema: z.string().optional().describe('Schema name. Case-sensitive.'),
        kind: z.enum(['all', 'table', 'view', 'iceberg']).optional().describe('Default all.'),
      },
      async run({ auth, args }) {
        const table = await readerTable(auth, String(args.connectionId), 'tables', {
          database: str(args.database),
          schema: str(args.schema),
        });
        return capped(filterTables(table, str(args.kind) ?? 'all'));
      },
    }),
    read({
      name: 'loom.snowflake.table.describe',
      title: 'Describe a Snowflake table or view',
      description: 'Columns, types, nullability, defaults and comments.',
      inputSchema: { connectionId, database, schema: z.string(), table: z.string() },
      async run({ auth, args }) {
        return capped(
          await readerTable(auth, String(args.connectionId), 'describe', {
            database: str(args.database),
            schema: str(args.schema),
            table: str(args.table),
          }),
        );
      },
    }),
    read({
      name: 'loom.snowflake.definition.get',
      title: 'Get a Snowflake object definition',
      description: 'The GET_DDL text of a table, view, procedure, function or schema.',
      inputSchema: {
        connectionId,
        database,
        objectType: z.enum(['TABLE', 'VIEW', 'PROCEDURE', 'FUNCTION', 'SCHEMA']),
        schema: z.string(),
        name: z.string().optional().describe('Object name (not for SCHEMA).'),
        argTypes: z.array(z.string()).optional().describe('Argument types of a procedure or function.'),
      },
      async run({ auth, args }) {
        return capped(
          await readerTable(auth, String(args.connectionId), 'definition', {
            database: str(args.database),
            objectType: str(args.objectType),
            schema: str(args.schema),
            name: str(args.name),
            argTypes: args.argTypes,
          }),
        );
      },
    }),
    read({
      name: 'loom.snowflake.query',
      title: 'Run a bounded read-only Snowflake query',
      description:
        'One SELECT / WITH / SHOW / DESCRIBE statement. Anything else, SYSTEM$ functions, IDENTIFIER() and a second statement ' +
        `are refused before anything is sent. Rows default to ${clampLimit()}, at most ${MAX_ROWS_HARD}; a cut result says truncated and cappedBy.`,
      inputSchema: {
        connectionId,
        sql: z.string(),
        database,
        schema: z.string().optional(),
        maxRows: z.number().int().min(1).max(MAX_ROWS_HARD).optional(),
      },
      async run({ auth, args }) {
        const sql = String(args.sql ?? '');
        assertReadOnlySnowflake(sql); // before any request
        const maxRows = clampLimit(args.maxRows as number | undefined);
        const table = await readerTable(auth, String(args.connectionId), 'query', {
          sql,
          database: str(args.database),
          schema: str(args.schema),
          maxRows,
        });
        return capped(table, maxRows);
      },
    }),
    listTool(
      'loom.snowflake.warehouses.list',
      'List Snowflake warehouses',
      'SHOW WAREHOUSES: size, state, auto-suspend and load as Snowflake reports them.',
      'warehouses',
    ),
    read({
      name: 'loom.snowflake.lineage.get',
      title: 'Get Snowflake lineage',
      description:
        'Object dependencies from SNOWFLAKE.ACCOUNT_USAGE.OBJECT_DEPENDENCIES, optionally filtered to one object name, ' +
        'and optionally recent ACCESS_HISTORY. Needs a privileged role; these views lag real time.',
      inputSchema: {
        connectionId,
        database,
        object: z.string().optional().describe('Keep dependencies that name this object on either side.'),
        accessHistoryDays: z.number().int().min(1).max(365).optional().describe('Also read access history.'),
      },
      async run({ auth, args }) {
        const id = String(args.connectionId);
        const deps = await readerOp(auth, id, 'dependencies', { database: str(args.database) });
        const { sections } = cappedSections(deps.data.sections);
        const object = str(args.object);
        const found = sections.objectDependencies as Table & { ok?: boolean };
        if (object && found?.ok === true) {
          const a = column(found, 'REFERENCED_OBJECT_NAME');
          const b = column(found, 'REFERENCING_OBJECT_NAME');
          const rows = found.rows.filter((r) => r[a] === object || r[b] === object);
          sections.objectDependencies = { ...found, rows, rowCount: rows.length };
        }
        if (args.accessHistoryDays !== undefined) {
          try {
            const history = await readerOp(auth, id, 'accessHistory', { days: args.accessHistoryDays });
            Object.assign(sections, cappedSections(history.data.sections).sections);
          } catch (e) {
            sections.accessHistory = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        }
        return { data: { sections } };
      },
    }),
    read({
      name: 'loom.snowflake.grants.list',
      title: 'List Snowflake roles or a role’s grants',
      description: 'Without `role`: SHOW ROLES. With `role`: SHOW GRANTS TO ROLE.',
      inputSchema: { connectionId, role: z.string().optional().describe('Role name. Case-sensitive.') },
      async run({ auth, args }) {
        const role = str(args.role);
        return capped(await readerTable(auth, String(args.connectionId), role ? 'grants' : 'roles', { role }));
      },
    }),
    read({
      name: 'loom.snowflake.governance.get',
      title: 'Get Snowflake policies and tags',
      description:
        'Masking and row-access policies, tags, and where each is applied. A part Snowflake refused is reported as failed with its message, never as empty.',
      inputSchema: { connectionId, database },
      async run({ auth, args }) {
        const id = String(args.connectionId);
        const params = { database: str(args.database) };
        const sections: Record<string, unknown> = {};
        const errors: unknown[] = [];
        for (const op of ['policies', 'tags']) {
          try {
            const reply = await readerOp(auth, id, op, params);
            Object.assign(sections, cappedSections(reply.data.sections).sections);
          } catch (e) {
            errors.push(e);
            sections[op] = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        }
        if (errors.length === 2) throw errors[0];
        return { data: { sections } };
      },
    }),
    ...mirrorTools(),
  ];
}
