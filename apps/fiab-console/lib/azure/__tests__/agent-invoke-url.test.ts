/**
 * `resolveAgentInvokeUrl` decides which host gets the question of a hosted
 * `agent` source: https, directly under this deployment's Container Apps domain
 * (parsed hostname, never a substring match), always `<host>/invoke`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ token: vi.fn(), net: vi.fn() }));
vi.mock('@azure/identity', async (orig) => {
  class Fake { getToken = h.token; }
  return { ...(await orig<any>()), DefaultAzureCredential: Fake, ManagedIdentityCredential: Fake, ChainedTokenCredential: Fake };
});
vi.mock('@/lib/azure/fetch-with-timeout', async (orig) => ({ ...(await orig<any>()), fetchWithTimeout: h.net }));

import { resolveAgentInvokeUrl } from '../data-agent-client';
import { executeSourceQuery } from '../data-agent-execute';

const saved = process.env.LOOM_ACA_ENV_DOMAIN;
beforeEach(() => {
  process.env.LOOM_ACA_ENV_DOMAIN = 'bluehill-1234.eastus.azurecontainerapps.io';
  h.token.mockReset();
  h.net.mockReset().mockImplementation(async () => new Response('{"output":"42"}', { status: 200 }));
});
afterEach(() => { if (saved === undefined) delete process.env.LOOM_ACA_ENV_DOMAIN; else process.env.LOOM_ACA_ENV_DOMAIN = saved; });

describe('resolveAgentInvokeUrl', () => {
  it('accepts an app of this environment, external or internal, and normalises to /invoke', () => {
    expect(resolveAgentInvokeUrl('https://app-abc.BlueHill-1234.eastus.azurecontainerapps.io/x?y=1'))
      .toBe('https://app-abc.bluehill-1234.eastus.azurecontainerapps.io/invoke');
    expect(resolveAgentInvokeUrl('https://app.internal.bluehill-1234.eastus.azurecontainerapps.io'))
      .toBe('https://app.internal.bluehill-1234.eastus.azurecontainerapps.io/invoke');
  });
  it('accepts an app of a Gov environment', () => {
    process.env.LOOM_ACA_ENV_DOMAIN = 'b.usgovvirginia.azurecontainerapps.us';
    expect(resolveAgentInvokeUrl('https://a.b.usgovvirginia.azurecontainerapps.us/health'))
      .toBe('https://a.b.usgovvirginia.azurecontainerapps.us/invoke');
  });
  it.each([
    ['no TLS', 'http://app.bluehill-1234.eastus.azurecontainerapps.io'],
    // Breaks a check of the shared Container Apps suffix only.
    ["another environment's app", 'https://app.redhill-9.eastus.azurecontainerapps.io'],
    ['another host', 'https://example.com'],
    ['the domain in the path', 'https://example.com/.bluehill-1234.eastus.azurecontainerapps.io'],
    ['the domain in the middle', 'https://app.bluehill-1234.eastus.azurecontainerapps.io.example.com'],
    // Breaks an endsWith without the leading dot.
    ['the domain as a name ending', 'https://xbluehill-1234.eastus.azurecontainerapps.io'],
    ['the domain as user info', 'https://a.bluehill-1234.eastus.azurecontainerapps.io@example.com'],
    ['nothing', ''],
    ['no URL', 'not a url'],
  ])('refuses %s', (_n, url) => {
    expect(resolveAgentInvokeUrl(url)).toBeNull();
  });
  it('refuses every host when the environment is not known', () => {
    delete process.env.LOOM_ACA_ENV_DOMAIN;
    expect(resolveAgentInvokeUrl('https://app.bluehill-1234.eastus.azurecontainerapps.io')).toBeNull();
    expect(resolveAgentInvokeUrl('https://app.')).toBeNull();
  });
});

describe('an agent source', () => {
  const ask = (url: string) => executeSourceQuery({ id: 's', type: 'agent', name: 'a', agent: { url } }, 'my question');
  it('sends the question to its app, and follows no redirect', async () => {
    expect(await ask('https://app.bluehill-1234.eastus.azurecontainerapps.io')).toMatchObject({ executed: true, rows: [['42']] });
    expect(h.net).toHaveBeenCalledTimes(1);
    expect(h.net.mock.calls[0][0]).toBe('https://app.bluehill-1234.eastus.azurecontainerapps.io/invoke');
    // Breaks if a 307 from the app could carry the question to another host.
    expect(h.net.mock.calls[0][1].redirect).toBe('manual');
  });
  it('sends nothing to another host', async () => {
    const r = await ask('https://app.redhill-9.eastus.azurecontainerapps.io');
    expect(r).toMatchObject({ executed: false, gate: expect.stringContaining("own Container Apps environment") });
    expect(h.net).not.toHaveBeenCalled();
    expect(h.token).not.toHaveBeenCalled();
  });
});
