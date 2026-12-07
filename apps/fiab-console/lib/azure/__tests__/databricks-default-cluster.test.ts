/**
 * Unit tests for the shared Databricks cluster resolver
 * (lib/azure/databricks-default-cluster.ts) — the fix that makes notebooks
 * runnable after an app install / on open by auto-provisioning a cluster.
 *
 * Asserts:
 *   (a) a RUNNING all-purpose cluster is reused (no create).
 *   (b) no clusters at all → createCluster is called with a pool-backed spec
 *       (when a loom-pool exists) and the new id is returned as created+starting.
 *   (c) idempotent reuse of an existing (TERMINATED) all-purpose cluster —
 *       started under autoStart, never duplicated.
 *   (d) listClusters failing (no Databricks / RBAC) → honest gate, no create.
 *   (e) no Loom pool → a standalone spec (node_type_id + loom-managed tag).
 *   (f) pickLatestLtsSparkVersion prefers the newest LTS runtime.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ───────────────────────────────────────────────────────────────────
const listClusters = vi.fn();
const getCluster = vi.fn();
const createCluster = vi.fn();
const startCluster = vi.fn();
const listSparkVersions = vi.fn();

vi.mock('@/lib/azure/databricks-client', () => ({
  listClusters: (...a: any[]) => listClusters(...a),
  getCluster: (...a: any[]) => getCluster(...a),
  createCluster: (...a: any[]) => createCluster(...a),
  startCluster: (...a: any[]) => startCluster(...a),
  listSparkVersions: (...a: any[]) => listSparkVersions(...a),
  // Real logic: UI/API-sourced (or unknown) clusters are all-purpose.
  isAllPurposeCluster: (c: any) => !c.cluster_source || c.cluster_source === 'UI' || c.cluster_source === 'API',
}));

const listInstancePools = vi.fn();
vi.mock('@/lib/azure/databricks-scale-client', () => ({
  listInstancePools: (...a: any[]) => listInstancePools(...a),
}));

vi.mock('@/lib/spark/config-presets', () => ({
  databricksClusterLogConf: () => undefined, // log delivery not configured in tests
}));

import {
  ensureRunnableCluster,
  pickLatestLtsSparkVersion,
  DEFAULT_CLUSTER_NAME,
} from '../databricks-default-cluster';

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.LOOM_DATABRICKS_CLUSTER_ID;
  startCluster.mockResolvedValue(undefined);
  listSparkVersions.mockResolvedValue([
    { key: '15.4.x-scala2.12', name: '15.4 LTS (includes Apache Spark 3.5.0, Scala 2.12)' },
    { key: '14.3.x-scala2.12', name: '14.3 LTS (includes Apache Spark 3.5.0, Scala 2.12)' },
    { key: '16.1.x-scala2.12', name: '16.1 (includes Apache Spark 3.5.2, Scala 2.12)' }, // not LTS
  ]);
  listInstancePools.mockResolvedValue([]);
});

describe('ensureRunnableCluster', () => {
  it('(a) reuses a RUNNING loom-notebook-default without creating one', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'run-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'RUNNING', cluster_source: 'UI' },
    ]);
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('run-1');
    expect(res.created).toBeFalsy();
    expect(createCluster).not.toHaveBeenCalled();
  });

  // #5613. Breaks if the picker falls back to "any running all-purpose cluster":
  // the RUNNING 'someone-else' cluster would be returned instead of creating.
  it('does NOT adopt a RUNNING arbitrary user cluster — creates the shared default instead', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'user-1', cluster_name: 'someone-else', state: 'RUNNING', cluster_source: 'UI' },
    ]);
    createCluster.mockResolvedValue({ cluster_id: 'new-1' });
    const res = await ensureRunnableCluster({ autoStart: true });
    expect(res.clusterId).toBe('new-1');
    expect(startCluster).not.toHaveBeenCalled();
  });

  // Breaks if size-tier order flips (-l preferred over -s) or -l is eligible while RUNNING.
  it('prefers loom-cluster-s over a RUNNING loom-cluster-l / -m', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'l-1', cluster_name: 'loom-cluster-l', state: 'RUNNING', cluster_source: 'API' },
      { cluster_id: 'm-1', cluster_name: 'loom-cluster-m', state: 'RUNNING', cluster_source: 'API' },
      { cluster_id: 's-1', cluster_name: 'loom-cluster-s', state: 'RUNNING', cluster_source: 'API' },
    ]);
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('s-1');
  });

  it('prefers loom-notebook-default over a RUNNING loom-cluster-s', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 's-1', cluster_name: 'loom-cluster-s', state: 'RUNNING', cluster_source: 'API' },
      { cluster_id: 'd-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'RUNNING', cluster_source: 'API' },
    ]);
    expect((await ensureRunnableCluster()).clusterId).toBe('d-1');
  });

  // Breaks if the "startable" fallback is widened to any TERMINATED cluster:
  // 'l-1' (listed first) would be started.
  it('never auto-starts loom-cluster-m/-l or an arbitrary TERMINATED cluster; starts loom-cluster-s', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'l-1', cluster_name: 'loom-cluster-l', state: 'TERMINATED', cluster_source: 'API' },
      { cluster_id: 'm-1', cluster_name: 'loom-cluster-m', state: 'TERMINATED', cluster_source: 'API' },
      { cluster_id: 'u-1', cluster_name: 'adhoc', state: 'TERMINATED', cluster_source: 'UI' },
      { cluster_id: 's-1', cluster_name: 'loom-cluster-s', state: 'TERMINATED', cluster_source: 'API' },
    ]);
    const res = await ensureRunnableCluster({ autoStart: true });
    expect(res.clusterId).toBe('s-1');
    expect(startCluster).toHaveBeenCalledTimes(1);
    expect(startCluster).toHaveBeenCalledWith('s-1');
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('with only -m/-l/user clusters TERMINATED, creates the default and starts none of them', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'l-1', cluster_name: 'loom-cluster-l', state: 'TERMINATED', cluster_source: 'API' },
      { cluster_id: 'u-1', cluster_name: 'adhoc', state: 'TERMINATED', cluster_source: 'UI' },
    ]);
    createCluster.mockResolvedValue({ cluster_id: 'new-d' });
    const res = await ensureRunnableCluster({ autoStart: true });
    expect(res.clusterId).toBe('new-d');
    expect(startCluster).not.toHaveBeenCalled();
  });

  // Breaks if the create path is not single-flighted: createCluster would be
  // called 3 times (listClusters is empty for every caller, as in the race).
  it('concurrent callers with no cluster create the default exactly ONCE', async () => {
    listClusters.mockResolvedValue([]);
    let release!: (v: { cluster_id: string }) => void;
    createCluster.mockImplementation(
      () => new Promise((r) => { release = r; }),
    );
    const calls = [ensureRunnableCluster(), ensureRunnableCluster(), ensureRunnableCluster()];
    // let all three reach the single-flight before the create resolves
    await new Promise((r) => setTimeout(r, 20));
    release({ cluster_id: 'only-1' });
    const res = await Promise.all(calls);
    expect(createCluster).toHaveBeenCalledTimes(1);
    expect(res.map((r) => r.clusterId)).toEqual(['only-1', 'only-1', 'only-1']);
    expect(res.filter((r) => r.created).length).toBe(1);
  });

  it('adopts a default created by another replica between the first list and the create', async () => {
    listClusters
      .mockResolvedValueOnce([]) // first list: nothing
      .mockResolvedValueOnce([   // re-list inside single-flight: someone else created it
        { cluster_id: 'other-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'PENDING', cluster_source: 'API' },
      ]);
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('other-1');
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('after its own create, converges on the lowest cluster_id when a duplicate raced in', async () => {
    listClusters
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { cluster_id: 'aaa-0', cluster_name: DEFAULT_CLUSTER_NAME, state: 'PENDING', cluster_source: 'API' },
        { cluster_id: 'zzz-9', cluster_name: DEFAULT_CLUSTER_NAME, state: 'PENDING', cluster_source: 'API' },
      ]);
    createCluster.mockResolvedValue({ cluster_id: 'zzz-9' });
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('aaa-0');
    expect(res.created).toBe(false);
  });

  it('does not duplicate a loom-notebook-default stuck in ERROR — gates honestly', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'err-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'ERROR', cluster_source: 'API' },
    ]);
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBeUndefined();
    expect(res.gate?.reason).toMatch(/err-1.*ERROR/);
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('ignores JOB clusters (not all-purpose) when picking a runnable one', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'job-1', cluster_name: 'job', state: 'RUNNING', cluster_source: 'JOB' },
    ]);
    // The only RUNNING cluster is a JOB cluster → not usable → must create default.
    createCluster.mockResolvedValue({ cluster_id: 'new-1' });
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('new-1');
    expect(res.created).toBe(true);
    expect(createCluster).toHaveBeenCalledTimes(1);
  });

  it('(b) auto-creates a POOL-BACKED default cluster when none exist and a loom pool is present', async () => {
    listClusters.mockResolvedValue([]);
    listInstancePools.mockResolvedValue([
      { instance_pool_id: 'pool-s', instance_pool_name: 'loom-pool-s', state: 'ACTIVE' },
    ]);
    createCluster.mockResolvedValue({ cluster_id: 'new-pooled' });

    const res = await ensureRunnableCluster();
    expect(res).toMatchObject({ clusterId: 'new-pooled', created: true, starting: true });
    expect(createCluster).toHaveBeenCalledTimes(1);
    const spec = createCluster.mock.calls[0][0];
    expect(spec.cluster_name).toBe(DEFAULT_CLUSTER_NAME);
    expect(spec.instance_pool_id).toBe('pool-s');
    expect(spec.node_type_id).toBeUndefined(); // pool supplies the node type
    expect(spec.custom_tags).toBeUndefined();  // avoid pool tag collision
    expect(spec.spark_version).toBe('15.4.x-scala2.12'); // latest LTS
    expect(spec.autotermination_minutes).toBe(30);
  });

  it('(e) auto-creates a STANDALONE default cluster when no loom pool exists', async () => {
    listClusters.mockResolvedValue([]);
    listInstancePools.mockResolvedValue([]);
    createCluster.mockResolvedValue({ cluster_id: 'new-standalone' });

    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('new-standalone');
    const spec = createCluster.mock.calls[0][0];
    expect(spec.instance_pool_id).toBeUndefined();
    expect(spec.node_type_id).toBe('Standard_DS3_v2');
    expect(spec.custom_tags).toMatchObject({ 'loom-managed': 'true', 'loom-role': 'notebook-default' });
  });

  it('(c) reuses an existing TERMINATED all-purpose cluster and starts it under autoStart — no duplicate create', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'def-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'TERMINATED', cluster_source: 'API' },
    ]);
    const res = await ensureRunnableCluster({ autoStart: true });
    expect(res.clusterId).toBe('def-1');
    expect(res.starting).toBe(true);
    expect(createCluster).not.toHaveBeenCalled();
    expect(startCluster).toHaveBeenCalledWith('def-1');
  });

  it('does NOT start a terminated cluster when autoStart is false (runs/submit handles it)', async () => {
    listClusters.mockResolvedValue([
      { cluster_id: 'def-1', cluster_name: DEFAULT_CLUSTER_NAME, state: 'TERMINATED', cluster_source: 'API' },
    ]);
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('def-1');
    expect(startCluster).not.toHaveBeenCalled();
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('(d) returns an honest gate when clusters cannot be listed (no Databricks / RBAC)', async () => {
    listClusters.mockRejectedValue(new Error('403 Forbidden'));
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBeUndefined();
    expect(res.gate?.reason).toMatch(/Could not list Databricks clusters/);
    expect(res.gate?.remediation).toMatch(/SCIM|LOOM_DATABRICKS_CLUSTER_ID/);
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('gates (not throws) when auto-create itself fails', async () => {
    listClusters.mockResolvedValue([]);
    createCluster.mockRejectedValue(new Error('quota exceeded'));
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBeUndefined();
    expect(res.gate?.reason).toMatch(/Could not auto-create/);
  });

  // #5621 - the pinned id is a HINT: read first, fall back only on a definite "missing".
  const apiErr = (status: number, body: string) =>
    Object.assign(new Error(`getCluster failed ${status}: ${body}`), { status, body });

  it('pinned id OK (positive control): used as-is, discovery NOT called', async () => {
    process.env.LOOM_DATABRICKS_CLUSTER_ID = 'explicit-1';
    getCluster.mockResolvedValue({ cluster_id: 'explicit-1' });
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('explicit-1');
    expect(getCluster).toHaveBeenCalledWith('explicit-1');
    expect(listClusters).not.toHaveBeenCalled();
    expect(createCluster).not.toHaveBeenCalled();
  });

  it('pinned id 404 / RESOURCE_DOES_NOT_EXIST: warns naming the stale id and falls back to discovery', async () => {
    // Breaks if the fallback is removed: the result would be the stale 'gone-1'.
    process.env.LOOM_DATABRICKS_CLUSTER_ID = 'gone-1';
    getCluster.mockRejectedValue(apiErr(404, '{"error_code":"RESOURCE_DOES_NOT_EXIST"}'));
    listClusters.mockResolvedValue([
      { cluster_id: 'live-9', cluster_name: DEFAULT_CLUSTER_NAME, state: 'RUNNING' },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBe('live-9');
    expect(listClusters).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map((c) => String(c[0])).join(' ')).toContain('gone-1');
    warn.mockRestore();
  });

  it('pinned id 400 INVALID_PARAMETER_VALUE "does not exist" is also a definite miss', async () => {
    process.env.LOOM_DATABRICKS_CLUSTER_ID = 'gone-2';
    getCluster.mockRejectedValue(apiErr(400, '{"error_code":"INVALID_PARAMETER_VALUE","message":"Cluster gone-2 does not exist"}'));
    listClusters.mockResolvedValue([{ cluster_id: 'live-9', cluster_name: DEFAULT_CLUSTER_NAME, state: 'RUNNING' }]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await ensureRunnableCluster()).clusterId).toBe('live-9');
  });

  it('pinned id 403: honest UNKNOWN gate, NO discovery, NO create', async () => {
    // Breaks if 403 falls back: createCluster/listClusters would be called and no gate returned.
    process.env.LOOM_DATABRICKS_CLUSTER_ID = 'explicit-1';
    getCluster.mockRejectedValue(apiErr(403, 'PERMISSION_DENIED'));
    const res = await ensureRunnableCluster();
    expect(res.clusterId).toBeUndefined();
    expect(res.gate?.reason).toMatch(/explicit-1.*UNKNOWN/s);
    expect(listClusters).not.toHaveBeenCalled();
    expect(createCluster).not.toHaveBeenCalled();
  });
});

describe('pickLatestLtsSparkVersion', () => {
  it('(f) prefers the newest LTS runtime over a newer non-LTS one', () => {
    const key = pickLatestLtsSparkVersion([
      { key: '14.3.x-scala2.12', name: '14.3 LTS (Apache Spark 3.5.0)' },
      { key: '16.1.x-scala2.12', name: '16.1 (Apache Spark 3.5.2)' }, // newer but not LTS
      { key: '15.4.x-scala2.12', name: '15.4 LTS (Apache Spark 3.5.0)' },
    ]);
    expect(key).toBe('15.4.x-scala2.12');
  });

  it('excludes ML/GPU channels and falls back to non-LTS when no LTS exists', () => {
    const key = pickLatestLtsSparkVersion([
      { key: '15.4.x-gpu-ml-scala2.12', name: '15.4 LTS ML GPU' },
      { key: '16.1.x-scala2.12', name: '16.1 (Apache Spark 3.5.2)' },
    ]);
    expect(key).toBe('16.1.x-scala2.12');
  });
});
