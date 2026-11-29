/**
 * #5547 — every Copilot prompt on Commercial failed with
 *   AOAI chat-completions failed 400: Function tools with reasoning_effort are
 *   not supported for this model in /v1/chat/completions …
 * because the tenant-selected Copilot deployment (gpt-6-astra, a reasoning
 * model) applies a DEFAULT reasoning_effort, which chat-completions rejects
 * whenever `tools` are passed.
 *
 * Each test drives a REAL call site (not just the helper — a mutation proves
 * only the site it is applied at) against two fake deployments:
 *
 *   • REASONING_FAKE — 400s with the live error body unless the request carries
 *     reasoning_effort:'none'. BREAKS any site that never resends with
 *     reasoning_effort:'none' (the pre-fix code: the 400 is thrown on attempt 1).
 *   • GPT4O_FAKE — 400s ("Unrecognized request argument") if reasoning_effort is
 *     present at all. BREAKS any site that adds reasoning_effort up front.
 *
 * Mutation receipt (sandbox copy): deleting the reasoning_effort branch from
 * `sendWithReasoningFallbacks` turns every "reasoning deployment" test RED.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@azure/identity', async () => {
  const real = await vi.importActual<any>('@azure/identity');
  class StubCred {
    async getToken() { return { token: 'stub-token', expiresOnTimestamp: Date.now() + 60_000 }; }
  }
  return {
    ...real,
    DefaultAzureCredential: StubCred,
    ManagedIdentityCredential: StubCred,
    ChainedTokenCredential: StubCred,
  };
});

vi.mock('@/lib/copilot/token-budget', () => ({
  enforceTokenBudget: vi.fn(async () => {}),
  recordTurnSpend: vi.fn(async () => {}),
  resolveAttribution: vi.fn(() => undefined),
  usageFromResponse: vi.fn(() => undefined),
}));

import {
  isToolsReasoningEffortUnsupported,
  isUnsupportedSamplingParam,
  buildAoaiBody,
} from '../aoai-model-contract';
import { aoaiChatRaw } from '../aoai-chat-client';
import { __callAoaiForTest as orchestratorCallAoai } from '../copilot-orchestrator';
import { __internal as helpInternal } from '../help-copilot-orchestrator';
import { classifyIntent } from '../copilot-router';
import { classifyOpsIntent } from '../../copilot/ops-tools';

/** The live 400 body measured on 2026-11-29 (issue #5547), verbatim message. */
const LIVE_TOOLS_REASONING_400 = JSON.stringify({
  error: {
    message:
      "Function tools with reasoning_effort are not supported for this model in /v1/chat/completions. " +
      "To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
    type: 'invalid_request_error',
    param: 'reasoning_effort',
    code: null,
  },
});

const SAMPLING_400 = JSON.stringify({
  error: { message: "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.", code: 'unsupported_value' },
});

const OK = { choices: [{ message: { content: 'answer', tool_calls: [] } }] };
const ROUTE_DOCS = {
  choices: [{ message: { tool_calls: [{ function: { name: 'route', arguments: '{"agent":"docs","reason":"how-to"}' } }] } }],
};

const TOOLS = [{ type: 'function', function: { name: 'noop', description: 'noop', parameters: { type: 'object', properties: {} } } }];
const messages = [{ role: 'user' as const, content: 'hi' }];
const target = { endpoint: 'https://fake-aoai.openai.azure.com', deployment: 'gpt-6-astra', apiVersion: '2024-10-21' };

type Fake = (body: Record<string, unknown>) => Response;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const REASONING_FAKE = (ok: unknown): Fake => (body) =>
  body.tools && body.reasoning_effort !== 'none' ? new Response(LIVE_TOOLS_REASONING_400, { status: 400 }) : json(ok);
const GPT4O_FAKE = (ok: unknown): Fake => (body) =>
  'reasoning_effort' in body
    ? new Response('{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}', { status: 400 })
    : json(ok);

let bodies: Record<string, unknown>[];
function install(fake: Fake) {
  bodies = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    bodies.push(b);
    return fake(b);
  }));
}

beforeEach(() => {
  delete process.env.LOOM_AOAI_VIA_APIM;
  delete process.env.LOOM_AOAI_CLIENT_V2;
  process.env.LOOM_AOAI_ENDPOINT = target.endpoint;
  process.env.LOOM_AOAI_DEPLOYMENT = target.deployment;
  process.env.LOOM_AOAI_RETRY_BASE_MS = '1';
  process.env.LOOM_AOAI_RETRY_MAX_DELAY_MS = '1';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('#5547 detection is lifted from the live body, and distinct from the sampling 400', () => {
  it('matches the live body; the sampling heuristic does not (else the old retry would have fired)', () => {
    // Breaks if the regex requires words absent from the live message.
    expect(isToolsReasoningEffortUnsupported(LIVE_TOOLS_REASONING_400)).toBe(true);
    // Breaks if the two predicates overlap (one repair would mask the other).
    expect(isUnsupportedSamplingParam(LIVE_TOOLS_REASONING_400)).toBe(false);
    expect(isToolsReasoningEffortUnsupported(SAMPLING_400)).toBe(false);
  });

  it('buildAoaiBody emits reasoning_effort only when given (gpt-4o body unchanged)', () => {
    // Breaks if the builder defaults reasoning_effort on.
    expect(Object.keys(buildAoaiBody({ messages, tools: TOOLS, toolChoice: 'auto', temperature: 0.2 })))
      .toEqual(['messages', 'tools', 'tool_choice', 'temperature']);
    expect(buildAoaiBody({ messages, tools: TOOLS, reasoningEffort: 'none' }).reasoning_effort).toBe('none');
  });
});

const sites: Array<[string, () => Promise<unknown>, unknown]> = [
  ['aoaiChatRaw (unified tool loop)', () => aoaiChatRaw({ target, messages, tools: TOOLS, toolChoice: 'auto', temperature: 0.2 }), OK],
  ['copilot-orchestrator callAoai (Build & data agent)', () => orchestratorCallAoai(target, messages as any, TOOLS), OK],
  ['help-copilot-orchestrator callAoai (Help & docs agent)', () => helpInternal.callAoai(target, messages as any, TOOLS), OK],
  ['ops-tools classifyOpsIntent', () => classifyOpsIntent('scale it', target, 'sys'), OK],
];

describe.each(sites)('%s', (_name, call, ok) => {
  it('reasoning deployment WITH tools: resends once with reasoning_effort:"none" and succeeds', async () => {
    install(REASONING_FAKE(ok));
    await expect(call()).resolves.toBeTruthy();
    // Breaks on the pre-fix code: it throws the live 400 after ONE send.
    expect(bodies).toHaveLength(2);
    expect('reasoning_effort' in bodies[0]).toBe(false); // first attempt is unchanged
    expect(bodies[1].reasoning_effort).toBe('none');
    expect(bodies[1].tools).toBeTruthy(); // tools are kept, not dropped
  });

  it('gpt-4o deployment: exactly one request, no reasoning_effort key', async () => {
    install(GPT4O_FAKE(ok));
    await expect(call()).resolves.toBeTruthy();
    // Breaks if reasoning_effort is added up front (GPT4O_FAKE 400s on it).
    expect(bodies).toHaveLength(1);
    expect('reasoning_effort' in bodies[0]).toBe(false);
  });

  it('bounded: a second tools+reasoning 400 is thrown, not retried again', async () => {
    install(() => new Response(LIVE_TOOLS_REASONING_400, { status: 400 }));
    // Breaks if the retry loops (more than 2 sends) or swallows the error.
    await expect(call()).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(2);
  });
});

describe('copilot-router classifyIntent', () => {
  it('reasoning deployment: routes to docs after the reasoning_effort:"none" resend (no silent build fallback)', async () => {
    install(REASONING_FAKE(ROUTE_DOCS));
    const d = await classifyIntent('how do I make a lakehouse', null);
    // Breaks on the pre-fix code: the 400 degraded every turn to agent "build".
    expect(d.agent).toBe('docs');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].reasoning_effort).toBe('none');
  });

  it('gpt-4o deployment: one request, no reasoning_effort key', async () => {
    install(GPT4O_FAKE(ROUTE_DOCS));
    const d = await classifyIntent('how do I make a lakehouse', null);
    expect(d.agent).toBe('docs');
    expect(bodies).toHaveLength(1);
    expect('reasoning_effort' in bodies[0]).toBe(false);
  });
});
