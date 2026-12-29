/**
 * The identity that Databricks notebooks, jobs, commands and pipelines run as.
 *
 * Databricks runs code as the principal that submitted it, and the code can ask the
 * workspace for anything that principal may do. Users write that code, so every API that
 * runs or stores it is called as uami-loom-spark (`spark-identity.ts`) and never as the
 * Console, which administers Unity Catalog and Azure. All calls to the jobs and pipelines
 * APIs use the same identity, because a job is visible to its owner.
 *
 * The Console owns the clusters, warehouses and notebooks Loom creates. Before a run it
 * gives the run identity the one permission needed on each object the run names.
 */
import { sparkCredential } from './spark-identity';

const RUN_API = /^\/api\/(?:1\.2\/|2\.\d\/(?:jobs|pipelines)(?:[/?]|$))/;

/** True for the Databricks APIs that run user code, or store it to run later. */
export const runsUserCode = (path: string): boolean => RUN_API.test(path);

export async function databricksRunToken(scope: string): Promise<string> {
  const t = await sparkCredential.getToken(scope);
  if (!t?.token) throw new Error('Failed to acquire a Databricks token for the run identity');
  return t.token;
}

/** The run identity's application id, or empty on a developer machine, where one login does both. */
const runIdentityClientId = (): string => (process.env.LOOM_SPARK_UAMI_CLIENT_ID || '').trim();

/** What Unity Catalog lets the run identity do in a catalog that Loom created. It cannot grant, drop or own. */
const RUN_CATALOG_PRIVILEGES = [
  'USE_CATALOG', 'USE_SCHEMA', 'SELECT', 'MODIFY', 'CREATE_TABLE', 'CREATE_FUNCTION', 'EXECUTE', 'READ_VOLUME', 'WRITE_VOLUME',
] as const;

export interface RunObjects { clusters: string[]; warehouses: string[]; paths: string[] }

/** Every cluster, warehouse and workspace path that a job or pipeline definition names. */
export function objectsInSpec(spec: unknown): RunObjects {
  const found = { clusters: new Set<string>(), warehouses: new Set<string>(), paths: new Set<string>() };
  const visit = (v: unknown, key: string, parent: string): void => {
    if (Array.isArray(v)) { v.forEach((x) => visit(x, key, parent)); return; }
    if (v && typeof v === 'object') { for (const [k, x] of Object.entries(v)) visit(x, k, key); return; }
    if (typeof v !== 'string' || !v) return;
    if (key === 'existing_cluster_id') found.clusters.add(v);
    else if (key === 'warehouse_id') found.warehouses.add(v);
    else if (v.startsWith('/') && (key === 'notebook_path' || key === 'project_directory' || key === 'python_file' || (key === 'path' && (parent === 'notebook' || parent === 'file')))) {
      found.paths.add(v.replace(/^\/Workspace(?=\/)/, ''));
    }
  };
  visit(spec, '', '');
  return { clusters: [...found.clusters], warehouses: [...found.warehouses], paths: [...found.paths] };
}

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;
const given = new Set<string>();

/**
 * Give the run identity what it needs on `objects`, as the Console (`fetchAsConsole`).
 * A refusal is logged and the run goes ahead: the permission may exist already, and if it
 * does not, Databricks names the missing one in the run's own error.
 */
export async function allowRunOn(fetchAsConsole: Fetch, objects: Partial<RunObjects>): Promise<void> {
  const clientId = runIdentityClientId();
  if (!clientId) return;
  const give = async (object: string, level: string) => {
    if (given.has(object)) return;
    const res = await fetchAsConsole(`/api/2.0/permissions/${object}`, {
      method: 'PATCH',
      body: JSON.stringify({ access_control_list: [{ service_principal_name: clientId, permission_level: level }] }),
    });
    if (res.ok) given.add(object);
    else console.warn(`[databricks] could not give the run identity ${level} on ${object}: HTTP ${res.status}`);
  };
  const attempt = async (what: string, f: () => Promise<void>) => {
    try { await f(); } catch (e) { console.warn(`[databricks] could not give the run identity access to ${what}: ${(e as Error)?.message || e}`); }
  };
  await Promise.all([
    ...(objects.clusters || []).map((id) => attempt(id, () => give(`clusters/${encodeURIComponent(id)}`, 'CAN_RESTART'))),
    ...(objects.warehouses || []).map((id) => attempt(id, () => give(`sql/warehouses/${encodeURIComponent(id)}`, 'CAN_USE'))),
    ...(objects.paths || []).map((path) => attempt(path, async () => {
      const res = await fetchAsConsole(`/api/2.0/workspace/get-status?path=${encodeURIComponent(path)}`);
      if (!res.ok) { console.warn(`[databricks] could not look up ${path} for the run identity: HTTP ${res.status}`); return; }
      const o = await res.json() as { object_id?: number; object_type?: string };
      const kind = ({ NOTEBOOK: 'notebooks', DIRECTORY: 'directories', FILE: 'files' } as Record<string, string>)[o.object_type || ''];
      if (kind && o.object_id !== undefined) await give(`${kind}/${o.object_id}`, 'CAN_RUN');
    })),
  ]);
}

/** Notebooks and jobs run as the run identity, so they need the data in a catalog the Console just created. */
export async function allowRunInCatalog(fetchAsConsole: Fetch, catalog: string): Promise<void> {
  const principal = runIdentityClientId();
  if (!principal) return;
  const res = await fetchAsConsole(`/api/2.1/unity-catalog/permissions/catalog/${encodeURIComponent(catalog)}`, {
    method: 'PATCH',
    body: JSON.stringify({ changes: [{ principal, add: RUN_CATALOG_PRIVILEGES }] }),
  });
  if (!res.ok) console.warn(`[databricks] notebooks cannot use catalog ${catalog} yet: granting the run identity returned HTTP ${res.status}`);
}

/** Tests only. */
export const resetRunPermissions = (): void => given.clear();
