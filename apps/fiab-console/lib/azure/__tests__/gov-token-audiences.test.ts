/**
 * Data-plane token audiences that differ in Azure Government.
 *
 * Found on a live GCC-High estate: seven AI Search modules, the shortcut
 * credential store and the Foundry agent client asked for the Commercial
 * audience by literal. Entra answers AADSTS500011 there, so the help index,
 * catalog search and Copilot memory never worked.
 *
 * What breaks these: a Commercial literal passed straight to getToken() in any
 * lib/azure module, or one of the scope helpers ignoring the cloud.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { foundryAgentAadScope, kvScope, searchAadScope } from '../cloud-endpoints';

const AZURE_DIR = join(__dirname, '..');
const COMMERCIAL_ONLY = /['"`]https:\/\/(?:search\.azure\.com|vault\.azure\.net|ai\.azure\.com)\/\.default['"`]/;

/** Files allowed to spell a Commercial audience because they pick it by cloud. */
const CLOUD_AWARE = ['cloud-endpoints.ts', 'trigger-param-resolver.ts'];

function offenders(files: { name: string; text: string }[]): string[] {
  return files
    .filter((f) => !CLOUD_AWARE.includes(f.name) && COMMERCIAL_ONLY.test(f.text))
    .map((f) => f.name);
}

afterEach(() => vi.unstubAllEnvs());

describe('Gov data-plane token audiences', () => {
  it.each([
    ['AzureUSGovernment', 'https://search.azure.us/.default', 'https://vault.usgovcloudapi.net/.default', 'https://ai.azure.us/.default'],
    ['AzureCloud', 'https://search.azure.com/.default', 'https://vault.azure.net/.default', 'https://ai.azure.com/.default'],
  ])('%s gets its own audiences', (cloud, search, vault, foundry) => {
    vi.stubEnv('AZURE_CLOUD', cloud);
    vi.stubEnv('LOOM_CLOUD', '');
    expect([searchAadScope(), kvScope(), foundryAgentAadScope()]).toEqual([search, vault, foundry]);
  });

  it('no lib/azure module hard-codes a Commercial-only audience', () => {
    const files = readdirSync(AZURE_DIR)
      .filter((n) => n.endsWith('.ts'))
      .map((name) => ({ name, text: readFileSync(join(AZURE_DIR, name), 'utf8') }));
    expect(files.length).toBeGreaterThan(100);
    expect(offenders(files)).toEqual([]);
  });

  it('the scan sees a hard-coded literal (positive control)', () => {
    expect(offenders([{ name: 'x.ts', text: "getToken('https://search.azure.com/.default')" }])).toEqual(['x.ts']);
  });
});
