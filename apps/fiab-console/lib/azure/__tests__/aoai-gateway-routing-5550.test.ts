/**
 * #5550 — with LOOM_AOAI_VIA_APIM=true, Copilot calls went straight to Azure
 * OpenAI (Help `callAoai` and the router `classifyIntent` never consulted the
 * gateway resolver; a gateway transport failure fell back to direct SILENTLY).
 *
 * Every test drives a REAL call site and records the URL each fetch hit.
 * What value breaks each assertion:
 *   • "all URLs start with the gateway" — breaks if ANY site still builds its URL
 *     from the raw `LOOM_AOAI_ENDPOINT` host (the pre-fix Help/router code).
 *   • "no URL hits the direct host" — same, from the other side.
 *   • fallback tests — break if the fallback is silent (no log / no count) or if
 *     an HTTP 5xx from the gateway is mistaken for an outage and re-sent direct.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@azure/identity', async () => {
  const real = await vi.importActual<any>('@azure/identity');
  class StubCred {
    async getToken() { return { token: 'stub-token', expiresOnTimestamp: Date.now() + 60_000 }; }
  }
  return { ...real, DefaultAzureCredential: StubCred, ManagedIdentityCredential: StubCred, ChainedTokenCredential: StubCred };
});
vi.mock('@/lib/copilot/token-budget', () => ({
  enforceTokenBudget: vi.fn(async () => {}),
  recordTurnSpend: vi.fn(async () => {}),
  resolveAttribution: vi.fn(() => undefined),
  usageFromResponse: vi.fn(() => undefined),
}));

import { aoaiChatRaw } from '../aoai-chat-client';
import { __callAoaiForTest as orchestratorCallAoai } from '../copilot-orchestrator';
import { __internal as helpInternal } from '../help-copilot-orchestrator';
import { classifyIntent } from '../copilot-router';
import { classifyOpsIntent } from '../../copilot/ops-tools';
import {
  gatewayFetch,
  getApimFallbackCount,
  __resetApimFallbackState,
  resolveAoaiCallTarget,
} from '../aoai-apim-gateway';

const DIRECT = 'https://fake-aoai.openai.azure.com';
const GATEWAY = 'https://fake-apim.azure-api.net/loom-aoai';
// Compare parsed ORIGINS, never string prefixes: `https://fake-aoai.openai.azure.com.evil.example` starts with DIRECT.
const isDirect = (u: string): boolean => new URL(u).origin === new URL(DIRECT).origin;
const isGatewayOrigin = (u: string): boolean => new URL(u).origin === new URL(GATEWAY).origin;
const isGatewayDeployment = (u: string): boolean => {
  const url = new URL(u);
  const gw = new URL(GATEWAY);
  return url.origin === gw.origin && url.pathname.startsWith(`${gw.pathname}/openai/deployments/`);
};
const target = { endpoint: DIRECT, deployment: 'gpt-6-astra', apiVersion: '2024-10-21' };
const messages = [{ role: 'user' as const, content: 'hi' }];
const TOOLS = [{ type: 'function', function: { name: 'noop', description: 'noop', parameters: { type: 'object', properties: {} } } }];
const OK = { choices: [{ message: { content: 'answer', tool_calls: [{ function: { name: 'route', arguments: '{"agent":"docs","reason":"x"}' } }] } }] };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

let urls: string[];
function install(handler?: (url: string) => Response | Promise<Response>) {
  urls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url));
    return handler ? handler(String(url)) : json(OK);
  }));
}

beforeEach(() => {
  process.env.LOOM_AOAI_VIA_APIM = 'true';
  process.env.LOOM_AOAI_APIM_URL = GATEWAY;
  delete process.env.LOOM_AOAI_CLIENT_V2;
  delete process.env.LOOM_AOAI_APIM_SUBSCRIPTION_KEY;
  process.env.LOOM_AOAI_ENDPOINT = DIRECT;
  process.env.LOOM_AOAI_DEPLOYMENT = target.deployment;
  process.env.LOOM_AOAI_RETRY_BASE_MS = '1';
  process.env.LOOM_AOAI_RETRY_MAX_DELAY_MS = '1';
  __resetApimFallbackState();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.LOOM_AOAI_VIA_APIM;
  delete process.env.LOOM_AOAI_APIM_URL;
});

const sites: Array<[string, () => Promise<unknown>]> = [
  ['aoaiChatRaw (unified client)', () => aoaiChatRaw({ target, messages, tools: TOOLS, toolChoice: 'auto', temperature: 0.2 })],
  ['orchestrator callAoai (Build & data agent)', () => orchestratorCallAoai(target, messages as any, TOOLS)],
  ['help-copilot callAoai (Help & docs agent)', () => helpInternal.callAoai(target, messages as any, TOOLS)],
  ['router classifyIntent', () => classifyIntent('how do I make a lakehouse', null)],
  ['ops-tools classifyOpsIntent', () => classifyOpsIntent('pause the estate', target, 'sys').catch(() => undefined)],
];

describe('#5550 every Copilot site routes through the gateway when the flag is on', () => {
  it.each(sites)('%s', async (_name, run) => {
    install();
    await run();
    expect(urls.length, 'the site must have issued a request').toBeGreaterThan(0);
    // Breaks if any request still goes to the raw AOAI host.
    expect(urls.filter(isDirect)).toEqual([]);
    // Breaks if the request does not land on the gateway's openai path.
    for (const u of urls) expect(isGatewayDeployment(u), u).toBe(true);
    expect(getApimFallbackCount()).toBe(0);
  });

  it('flag OFF: the same sites hit the direct host (default path unchanged)', async () => {
    process.env.LOOM_AOAI_VIA_APIM = 'false';
    install();
    await helpInternal.callAoai(target, messages as any, TOOLS);
    await classifyIntent('how do I make a lakehouse', null);
    expect(urls.length).toBeGreaterThanOrEqual(2);
    for (const u of urls) expect(isDirect(u), u).toBe(true);
  });
});

describe('#5550 the APIM -> direct fallback is LOUD, and only for transport failures', () => {
  it('gateway transport error: retries direct, logs the metric line, bumps the counter', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    install((u) => {
      if (isGatewayOrigin(u)) throw new TypeError('fetch failed');
      return json(OK);
    });
    const res = await gatewayFetch(target, 'unit', (call) => fetch(`${call.endpoint}/x`));
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${GATEWAY}/x`, `${DIRECT}/x`]);
    // Breaks if the fallback is silent (the pre-fix behaviour).
    expect(getApimFallbackCount()).toBe(1);
    const line = err.mock.calls.map((c) => String(c[0])).find((l) => l.includes('metric=loom.aoai.apim_fallback'));
    expect(line, 'a greppable fallback line must be logged').toBeDefined();
    expect(line).toContain('label=unit');
    expect(line).toContain('fetch failed');
  });

  it('gateway HTTP 503 is NOT an outage: returned as-is, never re-sent direct', async () => {
    install((u) => (isGatewayOrigin(u) ? json({ error: 'busy' }, 503) : json(OK)));
    const res = await gatewayFetch(target, 'unit', (call) => fetch(`${call.endpoint}/x`));
    // Breaks if a gateway 5xx/429 (token-limit) is silently bypassed via direct.
    expect(res.status).toBe(503);
    expect(urls).toEqual([`${GATEWAY}/x`]);
    expect(getApimFallbackCount()).toBe(0);
  });

  it('flag ON but LOOM_AOAI_APIM_URL empty: goes direct AND says so once', () => {
    delete process.env.LOOM_AOAI_APIM_URL;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = resolveAoaiCallTarget(target, { cloud: 'Commercial' });
    resolveAoaiCallTarget(target, { cloud: 'Commercial' });
    expect(a.viaApim).toBe(false);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('LOOM_AOAI_VIA_APIM is on but calls go DIRECT'));
    // Breaks if the misconfig is silent (0) or spams every call (2).
    expect(lines).toHaveLength(1);
  });

  it('gov boundary stays direct with NO warning (policy gate, not a misconfig)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = resolveAoaiCallTarget(target, { cloud: 'GCC-High' as any });
    expect(r.viaApim).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
