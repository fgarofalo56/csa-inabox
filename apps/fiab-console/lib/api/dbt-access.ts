/**
 * Who may run a dbt or SQLMesh project, and against what.
 *
 * The same rule holds for the person who last saved the project, because a run
 * uses the rights of the person who starts it (`project-saver.ts`).
 *
 * The runners and the Databricks jobs work with the identity of the Console, and
 * a project is SQL and templates its author wrote, so running one needs the
 * Scale role. The target follows the rule of data quality checks: a Synapse
 * database of an item the caller can edit; on Databricks, sources the caller can
 * read and models in a schema, or replacing a table, of an item they can edit. A
 * schema that does not exist yet is created for the item when the project runs.
 * Loom checks the declared sources and the models, not the SQL of a model.
 * SQLMesh also creates schemas of its own next to the target (its state, its
 * physical tables, and one for each environment); the check covers the target
 * schema only.
 * Loom does not record who owns the data in a DuckDB file or a Fabric warehouse,
 * so those need a tenant admin. Hosts and paths come from the deployment.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { createDatabricksObject, denyTables, schemaExists, schemaIsRecorded, usableWarehouse } from '@/lib/api/databricks-access';
import { admitSynapseTarget } from '@/lib/api/dq-access';
import { denyProjectSaver, type ProjectItem } from '@/lib/api/project-saver';
import { apiError } from '@/lib/api/respond';
import { createUcSchema } from '@/lib/azure/databricks-client';
import { itemSchema } from '@/lib/dbt/item-schema';
import { endpointHost } from '@/lib/azure/endpoint-host-policy';

const ENGINES = ['databricks', 'synapse', 'fabric', 'duckdb'];
/** Names are written into the generated profile and into file paths as they are. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const WAREHOUSE_PATH = /^\/?sql\/1\.0\/warehouses\/([A-Za-z0-9-]+)\/?$/;

/** The parts of a project that say where it runs and what it reads and writes. */
export interface DbtWork {
  engine: string;
  projectName?: unknown;
  profileName?: unknown;
  target: { catalog?: unknown; database?: unknown; schema?: unknown; threads?: unknown; databricksHttpPath?: unknown; fabricEndpoint?: unknown };
  /** The schema and name of each table the project declares as a source. */
  sources: readonly { schema: unknown; table: unknown }[];
  /** The names of the models. */
  models: readonly unknown[];
}

/** The target to generate the project with. It replaces the one on the item. */
export interface DbtTarget {
  catalog?: string;
  database?: string;
  schema?: string;
  threads?: number;
  databricksHost?: string;
  databricksHttpPath?: string;
  synapseServer?: string;
  fabricEndpoint?: string;
}

/** A refusal, or null when `session` may run SQL or project code of their own with the identity of the Console. */
export async function denyOwnProjectCode(session: SessionPayload): Promise<NextResponse | null> {
  if (!(await denyIfNoDlzAccess(session, 'scaling'))) return null;
  return requireTenantAdmin(session, {
    reason: 'A dbt or SQLMesh project runs its own SQL with the identity of the Console, so running one needs the Scale role.',
    remediation: 'Ask someone with the Scale role, or a tenant admin, to run it. You can still edit the project.',
  });
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** What is wrong with the names of a project, or null. */
function nameProblem(work: DbtWork): string | null {
  const { target, sources, models } = work;
  const named: [string, unknown, boolean][] = [
    ['project name', work.projectName, true], ['profile name', work.profileName, true],
    ['catalog', target.catalog, false], ['database', target.database, false], ['schema', target.schema, false],
    ...models.map((m): [string, unknown, boolean] => ['model name', m, true]),
    ...sources.flatMap((s): [string, unknown, boolean][] => [['source schema', s.schema, true], ['source table', s.table, true]]),
  ];
  for (const [what, value, required] of named) {
    if (!required && (value === undefined || value === null || value === '')) continue;
    if (typeof value !== 'string' || !NAME.test(value.trim())) return `The ${what} "${String(value ?? '')}" can have only letters, digits, "_" and "-".`;
  }
  const threads = target.threads ?? 4;
  return Number.isInteger(threads) && (threads as number) >= 1 && (threads as number) <= 64 ? null : 'Threads must be a whole number from 1 to 64.';
}

/** The target to run on. `prepare` creates its schema when that does not exist; call it right before a run that writes. */
export interface DbtAdmission { target: DbtTarget; prepare: () => Promise<NextResponse | null>; denied?: undefined }
type Admitted = DbtAdmission | { denied: NextResponse };
const nothingToPrepare = async () => null;

/**
 * The sources as dbt reads them: every table of a group is in one schema. A
 * group without a schema uses its name.
 */
export function dbtSources<T extends { name: string; schema?: string; table: string }>(sources: readonly T[]): { sources: T[]; problem?: undefined } | { problem: string } {
  const schemas = new Map<string, Set<string>>();
  for (const s of sources) {
    const of = schemas.get(s.name) ?? new Set<string>();
    if (s.schema?.trim()) of.add(s.schema.trim());
    schemas.set(s.name, of);
  }
  const mixed = [...schemas].find(([, of]) => of.size > 1)?.[0];
  if (mixed !== undefined) {
    return { problem: `The tables of the source group "${mixed}" are in different schemas, and dbt reads a group from one schema. Give each schema its own group.` };
  }
  return { sources: sources.map((s) => ({ ...s, schema: [...schemas.get(s.name)!][0] || s.name })) };
}

/** The target `session` may run this project of `item` on, or the refusal. */
export async function admitDbtWork(session: SessionPayload, item: ProjectItem, work: DbtWork): Promise<Admitted> {
  const at = await admit(session, item, work);
  if (at.denied) return at;
  const denied = await denyProjectSaver(session, item, async (saver) => (await admit(saver, item, work)).denied ?? null);
  return denied ? { denied } : at;
}

async function admit(session: SessionPayload, item: ProjectItem, work: DbtWork): Promise<Admitted> {
  const { engine, target } = work;
  if (!ENGINES.includes(engine)) return { denied: apiError(`The engine must be one of: ${ENGINES.join(', ')}.`, 400) };
  const problem = nameProblem(work);
  if (problem) return { denied: apiError(problem, 400, { code: 'invalid_name' }) };
  const denied = await denyOwnProjectCode(session);
  if (denied) return { denied };

  const threads = target.threads === undefined || target.threads === null ? undefined : Number(target.threads);
  const schema = text(target.schema) || undefined;
  const database = text(target.database) || undefined;
  if (engine === 'databricks') return admitDatabricks(session, item, work, { schema, threads });
  if (engine === 'synapse') {
    const at = await admitSynapseTarget(session, database, 'write');
    return at.denied ? at : { target: { schema, threads, ...at.target }, prepare: nothingToPrepare };
  }
  const adminOnly = requireTenantAdmin(session, {
    reason: `Loom has no record of who owns the data in ${engine === 'duckdb' ? 'the DuckDB file' : 'a Fabric warehouse'}, so only a tenant admin can run a project on it.`,
    remediation: 'Use Databricks or a Synapse database of an item you can edit, or ask a tenant admin.',
  });
  if (adminOnly) return { denied: adminOnly };
  if (engine === 'duckdb') return { target: { schema, threads }, prepare: nothingToPrepare };
  const endpoint = text(target.fabricEndpoint);
  const host = endpointHost(endpoint);
  if (endpoint && !host.endsWith('.datawarehouse.fabric.microsoft.com')) {
    return { denied: apiError('The Fabric endpoint must be the SQL endpoint of a Fabric warehouse.', 400) };
  }
  return { target: { schema, threads, database, fabricEndpoint: host || undefined }, prepare: nothingToPrepare };
}

async function admitDatabricks(
  session: SessionPayload, item: ProjectItem, { target, sources, models }: DbtWork, rest: { schema?: string; threads?: number },
): Promise<Admitted> {
  const catalog = text(target.catalog) || 'main';
  const schema = rest.schema ?? itemSchema(item.id);
  const full = `${catalog}.${schema}`;
  const unreadable = await denyTables(session, sources.map((s) => [catalog, text(s.schema), text(s.table)].join('.')), 'read');
  if (unreadable) return { denied: unreadable };
  const refused = await denyTables(session, models.map((m) => `${full}.${text(m)}`), 'write');
  // A schema that no item records and that does not exist is created for this item.
  const isNew = !(await schemaIsRecorded(full)) && !(await schemaExists(full));
  if (refused && !isNew) {
    return {
      denied: apiError(
        `This project writes its models to the schema "${full}", and Loom has no record that an item you can edit created it. `
        + 'Clear the default schema of the target to use a schema of this item, enter the name of a new one, or ask a tenant admin.',
        403, { code: 'schema_not_allowed' },
      ),
    };
  }
  const prepare = async () => {
    if (!isNew) return null;
    const made = await createDatabricksObject(
      { item: { id: item.id, type: item.itemType } }, session, 'schema', full, () => createUcSchema({ name: schema, catalog_name: catalog }),
    );
    return 'denied' in made ? made.denied : null;
  };
  const path = text(target.databricksHttpPath);
  const asked = WAREHOUSE_PATH.exec(path)?.[1];
  if (path && !asked) return { denied: apiError('The HTTP path must be that of a SQL warehouse, such as /sql/1.0/warehouses/abc123. Leave it empty to use the shared one.', 400) };
  const warehouse = await usableWarehouse(session, asked);
  if (warehouse?.denied) return { denied: warehouse.denied };
  return {
    prepare,
    target: {
      ...rest, catalog, schema,
      databricksHost: (process.env.LOOM_DATABRICKS_HOSTNAME || '').trim().replace(/^https?:\/\//, '').replace(/\/$/, '') || undefined,
      databricksHttpPath: warehouse ? `/sql/1.0/warehouses/${warehouse.id}` : undefined,
    },
  };
}
