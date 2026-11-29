/**
 * #5547 — MAF tier chat-completions repair for reasoning deployments that
 * reject function tools at their default reasoning_effort.
 * Run: node --test apps/copilot-maf/test/  (Node >= 23.6 strips types natively).
 *
 * Breaking values, per test: a helper that never sets reasoning_effort:'none'
 * (REASONING fake keeps 400ing → the first test throws); a body builder that
 * adds reasoning_effort up front (GPT4O fake 400s → the second test throws).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptBody,
  isToolsReasoningEffortUnsupported,
  isUnsupportedSamplingParam,
  sendWithReasoningFallbacks,
  type AttemptShape,
} from '../src/reasoning-fallback.ts';

const LIVE_400 = JSON.stringify({
  error: {
    message:
      "Function tools with reasoning_effort are not supported for this model in /v1/chat/completions. " +
      "To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
    param: 'reasoning_effort',
  },
});
const base = { messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }], tool_choice: 'auto' };
const quiet = () => {};

function harness(fake: (b: Record<string, unknown>) => Response) {
  const bodies: Record<string, unknown>[] = [];
  const send = async (shape: AttemptShape) => {
    const b = attemptBody(base, shape);
    bodies.push(b);
    return fake(b);
  };
  return { bodies, send };
}

test('live body is detected, and is not mistaken for the sampling 400', () => {
  assert.equal(isToolsReasoningEffortUnsupported(LIVE_400), true);
  assert.equal(isUnsupportedSamplingParam(LIVE_400), false);
});

test("reasoning deployment with tools: one resend carrying reasoning_effort:'none'", async () => {
  const h = harness((b) =>
    b.reasoning_effort === 'none' ? new Response('{}', { status: 200 }) : new Response(LIVE_400, { status: 400 }),
  );
  const res = await sendWithReasoningFallbacks(h.send, (t) => new Error(t), quiet);
  assert.equal(res.status, 200);
  assert.equal(h.bodies.length, 2);
  assert.equal('reasoning_effort' in h.bodies[0], false);
  assert.equal(h.bodies[1].reasoning_effort, 'none');
  assert.ok(h.bodies[1].tools, 'tools are kept on the resend');
});

test('gpt-4o deployment: single request, no reasoning_effort key', async () => {
  const h = harness((b) => new Response('{}', { status: 'reasoning_effort' in b ? 400 : 200 }));
  const res = await sendWithReasoningFallbacks(h.send, (t) => new Error(t), quiet);
  assert.equal(res.status, 200);
  assert.equal(h.bodies.length, 1);
  assert.equal('reasoning_effort' in h.bodies[0], false);
});

test('bounded: a repeated tools+reasoning 400 throws after two sends', async () => {
  const h = harness(() => new Response(LIVE_400, { status: 400 }));
  await assert.rejects(sendWithReasoningFallbacks(h.send, (t) => new Error(`AOAI 400: ${t}`), quiet), /AOAI 400/);
  assert.equal(h.bodies.length, 2);
});
