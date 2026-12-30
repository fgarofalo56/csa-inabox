/**
 * deletePath names a folder without a trailing slash. Storage refuses the slash
 * form ("The request URI is invalid"), so the fake below refuses it too: with
 * the slash left on, the recursive delete never happens.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const rec = vi.hoisted(() => ({ dirs: [] as string[], files: [] as string[], existing: new Set<string>() }));

vi.mock('@/lib/azure/workspace-credential-factory', () => ({
  workspaceScopedCredential: () => ({ getToken: async () => ({ token: 't', expiresOnTimestamp: Date.now() + 60_000 }) }),
}));

vi.mock('@azure/storage-file-datalake', () => {
  const check = (path: string) => {
    if (path === '' || path.endsWith('/')) throw new Error('The request URI is invalid.');
  };
  class DataLakeServiceClient {
    getFileSystemClient(container: string) {
      return {
        getDirectoryClient: (path: string) => ({
          exists: async () => { check(path); return rec.existing.has(path); },
          delete: async (recursive: boolean) => { check(path); rec.dirs.push(`${container}/${path} recursive=${recursive}`); },
        }),
        getFileClient: (path: string) => ({
          delete: async () => { check(path); rec.files.push(`${container}/${path}`); },
        }),
      };
    }
  }
  return { DataLakeServiceClient };
});

import { deletePath } from '../adls-client';

describe('deletePath', () => {
  beforeEach(() => {
    rec.dirs.length = 0;
    rec.files.length = 0;
    rec.existing = new Set(['lakehouses/sales']);
    vi.stubEnv('LOOM_LANDING_URL', 'https://acct.dfs.core.windows.net/landing');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('removes a folder that the caller wrote with a trailing slash', async () => {
    await deletePath('landing', 'lakehouses/sales/', true);
    expect(rec.dirs).toEqual(['landing/lakehouses/sales recursive=true']);
    expect(rec.files).toEqual([]);
  });

  it('still removes a single file', async () => {
    await deletePath('landing', 'lakehouses/a.csv');
    expect(rec.files).toEqual(['landing/lakehouses/a.csv']);
    expect(rec.dirs).toEqual([]);
  });

  it.each(['', '/', '//'])('refuses the container root (%j)', async (path) => {
    await expect(deletePath('landing', path, true)).rejects.toThrow('refusing to delete a whole container');
    expect(rec.dirs).toEqual([]);
    expect(rec.files).toEqual([]);
  });
});
