/**
 * Data-plane host names that differ in Azure Government.
 *
 * Found on a live GCC-High estate: the AI Search callers built
 * `<service>.search.windows.net`, the shared helper answered
 * `search.usgovcloudapi.net` (no such name), and the shortcut parser refused
 * every Government lake address.
 *
 * What breaks these: a Commercial host literal joined to a variable in any
 * lib/azure module, a wrong suffix in the helper, or a parser that accepts one
 * cloud only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redact } from '@/lib/feedback/redaction';
import { joinAdlsPath } from '@/lib/editors/_family-utils';
import { searchEndpointBase } from '../cloud-endpoints';
import { loomKustoClusterUri } from '../endpoint-host-policy';
import { pgHostSuffix } from '../postgres-flex-client';
import { adlsQualifiedName } from '../purview-mip-client';
import { parseAbfss } from '../shortcut-engines';

const AZURE_DIR = join(__dirname, '..');
/** `${name}.<Commercial data-plane host>` in a template literal. */
const JOINED_HOST = /\$\{[^}]*\}\.(?:search|vault|(?:dfs|blob)\.core)\.(?:windows|azure)\.net/;
function offenders(files: { name: string; text: string }[]): string[] {
  return files
    .filter((f) => f.name !== 'cloud-endpoints.ts' && JOINED_HOST.test(f.text))
    .map((f) => f.name);
}

function cloud(name: string) {
  vi.stubEnv('AZURE_CLOUD', name);
  vi.stubEnv('LOOM_CLOUD', '');
}

afterEach(() => vi.unstubAllEnvs());

describe('Gov data-plane hosts', () => {
  it.each([
    ['AzureUSGovernment', 'https://s.search.azure.us', 'https://acct.dfs.core.usgovcloudapi.net/c/f'],
    ['AzureCloud', 'https://s.search.windows.net', 'https://acct.dfs.core.windows.net/c/f'],
  ])('%s gets its own hosts', (name, search, lake) => {
    cloud(name);
    expect([searchEndpointBase('s'), adlsQualifiedName('acct', 'c', '/f')]).toEqual([search, lake]);
  });

  it('no lib/azure module joins a name to a Commercial host', () => {
    const files = readdirSync(AZURE_DIR)
      .filter((n) => n.endsWith('.ts'))
      .map((name) => ({ name, text: readFileSync(join(AZURE_DIR, name), 'utf8') }));
    expect(files.length).toBeGreaterThan(100);
    expect(offenders(files)).toEqual([]);
    // Control: the sweep does report a module that does it.
    expect(offenders([{ name: 'x.ts', text: 'fetch(`https://${svc}.search.windows.net/indexes`)' }])).toEqual(['x.ts']);
  });

  it.each(['windows.net', 'usgovcloudapi.net'])('the shortcut parser keeps a %s address on its own cloud', (sfx) => {
    // The opposite cloud is active, so a parser that rewrites the host fails.
    cloud(sfx === 'windows.net' ? 'AzureUSGovernment' : 'AzureCloud');
    const want = { container: 'c', account: 'acct', path: 'a/b', abfss: `abfss://c@acct.dfs.core.${sfx}/a/b` };
    expect(parseAbfss(`abfss://c@acct.dfs.core.${sfx}/a/b`)).toEqual(want);
    expect(parseAbfss(`https://acct.dfs.core.${sfx}/c/a/b`)).toEqual(want);
    expect(parseAbfss(`https://acct.blob.core.${sfx}/c/a/b`)).toEqual(want);
    expect(joinAdlsPath('c', '/a', `https://acct.dfs.core.${sfx}/c`)).toBe(`abfss://c@acct.dfs.core.${sfx}/a`);
  });

  it('an internal address uses the active cloud', () => {
    cloud('AzureUSGovernment');
    expect(parseAbfss('internal://bronze/x', () => 'lake')?.abfss).toBe('abfss://bronze@lake.dfs.core.usgovcloudapi.net/x');
  });

  it('PostgreSQL falls back to the active cloud', () => {
    cloud('AzureUSGovernment');
    vi.stubEnv('LOOM_POSTGRES_HOST_SUFFIX', '');
    expect(pgHostSuffix()).toBe('postgres.database.usgovcloudapi.net');
  });

  it('feedback redaction covers Government resource names', () => {
    const out = redact('acct.dfs.core.usgovcloudapi.net and app.calm-1.usgovvirginia.azurecontainerapps.us ok');
    expect(out).toBe('[REDACTED:tenant-host] and [REDACTED:tenant-host] ok');
  });

  it('an unset Data Explorer cluster is a name nobody can register', () => {
    vi.stubEnv('LOOM_KUSTO_CLUSTER_URI', '');
    expect(new URL(loomKustoClusterUri()).hostname).toMatch(/\.invalid$/);
    vi.stubEnv('LOOM_KUSTO_CLUSTER_URI', 'https://mine.usgovvirginia.kusto.usgovcloudapi.net');
    expect(loomKustoClusterUri()).toBe('https://mine.usgovvirginia.kusto.usgovcloudapi.net');
  });
});
