/**
 * spark-id-W01 — `buildLakehouseAbfssUri` is the one abfss builder, and its DFS
 * suffix follows the boundary.
 *
 * VALUE THAT BREAKS EACH ASSERTION
 *  - Commercial row: any change to the Commercial suffix or path shape (golden).
 *  - Gov row: a builder that hard-codes `dfs.core.windows.net` returns the
 *    Commercial host here, so `toBe('abfss://...usgovcloudapi.net/...')` fails.
 *    The Gov row also asserts the Commercial suffix is ABSENT, paired with the
 *    positive equality above it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const SAVED = { ...process.env };

async function loadBuilder(cloud: string) {
  vi.resetModules();
  delete process.env.AZURE_CLOUD;
  delete process.env.LOOM_CLOUD;
  process.env.AZURE_CLOUD = cloud;
  return import('../lakehouse-abfss');
}

afterEach(() => {
  process.env = { ...SAVED };
});

describe('buildLakehouseAbfssUri — per-boundary DFS suffix', () => {
  it('AzureCloud (Commercial/GCC) keeps the Commercial host, byte-identical to the pre-W01 template', async () => {
    const m = await loadBuilder('AzureCloud');
    expect(m.buildLakehouseAbfssUri('landing', 'stloomdlz', 'sjd/abc/Main/job.py')).toBe(
      'abfss://landing@stloomdlz.dfs.core.windows.net/sjd/abc/Main/job.py',
    );
  });

  it('AzureUSGovernment (GCC-High/IL5) gets the Gov host and never the Commercial one', async () => {
    const m = await loadBuilder('AzureUSGovernment');
    const uri = m.buildLakehouseAbfssUri('silver', 'stloomgov', 'lakehouses/sales--1/Tables/orders');
    expect(uri).toBe('abfss://silver@stloomgov.dfs.core.usgovcloudapi.net/lakehouses/sales--1/Tables/orders');
    expect(uri.endsWith('/lakehouses/sales--1/Tables/orders')).toBe(true);
    expect(uri.includes('@stloomgov.dfs.core.windows.net')).toBe(false);
  });
});
