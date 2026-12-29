/** Databricks code a user wrote never runs as the Console. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../aca-managed-identity', () => ({
  AcaManagedIdentityCredential: class {
    constructor(private o: { clientId?: string } = {}) {}
    async getToken() { return { token: this.o.clientId || 'console-id', expiresOnTimestamp: Date.now() + 3600_000 }; }
  },
}));
vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'console-id', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/estate/estate-wake-guard', () => ({ assertEstateAllowsWake: vi.fn(async () => undefined) }));

import * as dbx from '../databricks-client';
import { objectsInSpec, resetRunPermissions, runsUserCode } from '../databricks-run-identity';

const prior = { ...process.env };
const realFetch = global.fetch;
let calls: Array<{ path: string; as: string; body: any }>;
let permissionStatus = 200;

beforeEach(() => {
  resetRunPermissions();
  permissionStatus = 200;
  Object.assign(process.env, { IDENTITY_ENDPOINT: 'http://localhost/msi', LOOM_UAMI_CLIENT_ID: 'console-id', LOOM_SPARK_UAMI_CLIENT_ID: 'run-id', LOOM_DATABRICKS_HOSTNAME: 'adb-1.1.azuredatabricks.net' });
  calls = [];
  global.fetch = vi.fn(async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname + u.search, as: new Headers(init?.headers).get('authorization')!.replace('Bearer ', ''), body: init?.body ? JSON.parse(init.body) : null });
    if (u.pathname.startsWith('/api/2.0/permissions/')) return new Response('{}', { status: permissionStatus });
    if (u.pathname.endsWith('/get-status')) return Response.json({ object_id: 9, object_type: 'NOTEBOOK' });
    return Response.json({ run_id: 1, job_id: 2, id: 'x', pipeline_id: 'p', update_id: 'u', name: 'cat' });
  }) as any;
});
afterEach(() => { process.env = { ...prior }; global.fetch = realFetch; });

const callTo = (part: string) => calls.find((c) => c.path.includes(part))!;

describe('who runs the code', () => {
  // BREAKS IF any of these goes back to the Console credential.
  it.each<[string, string, () => Promise<unknown>]>([
    ['a notebook run', '/jobs/runs/submit', () => dbx.runNotebook('/Shared/a', 'c1')],
    ['a one-time run', '/jobs/runs/submit', () => dbx.runOneTimeNotebook({ clusterId: 'c1', code: 'x' })],
    ['a new job', '/jobs/create', () => dbx.createJob({ name: 'j', tasks: [] } as any)],
    ['a changed job', '/jobs/reset', () => dbx.updateJob(2, { name: 'j', tasks: [] } as any)],
    ['a job started now', '/jobs/run-now', () => dbx.runJob(2)],
    ['a cell session', '/1.2/contexts/create', () => dbx.createExecutionContext('c1', 'python')],
    ['a cell', '/1.2/commands/execute', () => dbx.runCommand('c1', 'x', 'python', '1')],
    ['a new pipeline', '/2.0/pipelines', () => dbx.createDltPipeline({ name: 'p' } as any)],
    ['a pipeline update', '/pipelines/p/updates', () => dbx.startDltUpdate('p')],
  ])('%s runs as the run identity', async (_n, part, run) => {
    await run();
    expect(callTo(part).as).toBe('run-id');
  });

  it('refuses to run when only the Console identity is there', async () => {
    delete process.env.LOOM_SPARK_UAMI_CLIENT_ID;
    await expect(dbx.runJob(2)).rejects.toThrow(/other than the Console identity/);
    expect(calls).toHaveLength(0);
  });

  it('leaves workspace and catalog management with the Console', async () => {
    await dbx.listClusters();
    expect(callTo('/clusters/list').as).toBe('console-id');
    // BREAKS IF the pattern matches on a name inside another API.
    expect(runsUserCode('/api/2.0/permissions/jobs/2')).toBe(false);
    expect(runsUserCode('/api/2.0/clusters/list')).toBe(false);
    expect(runsUserCode('/api/2.2/jobs/runs/submit')).toBe(true);
  });
});

describe('what the run identity is given', () => {
  it('gives it the cluster and the notebook, as the Console, once', async () => {
    await dbx.runNotebook('/Shared/a', 'c1');
    await dbx.runNotebook('/Shared/a', 'c1');
    const given = calls.filter((c) => c.path.includes('/permissions/'));
    expect(given.map((c) => [c.path, c.as, c.body.access_control_list[0]])).toEqual([
      ['/api/2.0/permissions/clusters/c1', 'console-id', { service_principal_name: 'run-id', permission_level: 'CAN_RESTART' }],
      ['/api/2.0/permissions/notebooks/9', 'console-id', { service_principal_name: 'run-id', permission_level: 'CAN_RUN' }],
    ]);
  });

  it('still submits the run when a permission is refused, and tries again next time', async () => {
    permissionStatus = 403;
    await dbx.createExecutionContext('c1', 'python');
    await dbx.createExecutionContext('c1', 'python');
    expect(calls.filter((c) => c.path.includes('/permissions/'))).toHaveLength(2);
    expect(calls.filter((c) => c.path.includes('/contexts/create'))).toHaveLength(2);
  });

  it('gives it data rights, and no ownership, in a catalog Loom creates', async () => {
    await dbx.createUcCatalog({ name: 'sales' } as any);
    const { principal, add } = callTo('/permissions/catalog/sales').body.changes[0];
    expect(principal).toBe('run-id');
    expect(add).toContain('SELECT');
    // BREAKS IF someone adds a right that lets user code hand out access.
    expect(add.filter((p: string) => /ALL_PRIVILEGES|MANAGE|OWN|GRANT/.test(p))).toEqual([]);
  });

  it('finds every object a job names', () => {
    expect(objectsInSpec({
      job_clusters: [{ new_cluster: { num_workers: 1 } }],
      tasks: [
        { existing_cluster_id: 'c1', notebook_task: { notebook_path: '/Workspace/Shared/n' } },
        { existing_cluster_id: 'c1', sql_task: { warehouse_id: 'w1' } },
        { dbt_task: { project_directory: '/Shared/dbt', warehouse_id: 'w2' } },
        { spark_python_task: { python_file: 'dbfs:/x.py' } },
      ],
      libraries: [{ notebook: { path: '/Shared/dlt' } }],
      email: { path: '/not/an/object' },
    })).toEqual({ clusters: ['c1'], warehouses: ['w1', 'w2'], paths: ['/Shared/n', '/Shared/dbt', '/Shared/dlt'] });
  });
});
