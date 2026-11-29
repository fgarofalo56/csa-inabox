/**
 * Gov AOAI direct client. Mirrors `callAoai()` in the Console's
 * copilot-orchestrator.ts exactly — same chat-completions URL shape, same
 * temperature-then-retry-without behaviour for reasoning models — but resolves
 * the target purely from env (no Foundry hub discovery, which is the whole point
 * of the MAF tier in Gov).
 */
import { credential } from './credential.js';
import { cogScope } from './cloud-scope.js';
import type { ChatMessage } from './types.js';
import {
  attemptBody,
  isUnsupportedSamplingParam,
  sendWithReasoningFallbacks,
  type AttemptShape,
} from './reasoning-fallback.js';

export interface AoaiTarget {
  endpoint: string;
  deployment: string;
  apiVersion: string;
}

/** Resolve the AOAI chat target from env — no hub discovery. */
export function resolveAoaiTargetFromEnv(): AoaiTarget {
  const endpoint = (process.env.LOOM_AOAI_ENDPOINT || '').replace(/\/+$/, '');
  const deployment = process.env.LOOM_AOAI_DEPLOYMENT || '';
  const apiVersion = process.env.LOOM_AOAI_API_VERSION || '2024-10-21';
  if (!endpoint || !deployment) {
    throw new Error(
      'MAF tier requires LOOM_AOAI_ENDPOINT + LOOM_AOAI_DEPLOYMENT (Gov AOAI direct, no Foundry-hub discovery).',
    );
  }
  return { endpoint, deployment, apiVersion };
}

let _token: { value: string; exp: number } | null = null;

async function aoaiToken(): Promise<string> {
  const now = Date.now();
  if (_token && _token.exp - 60_000 > now) return _token.value;
  const t = await credential.getToken(cogScope());
  if (!t?.token) throw new Error('Failed to acquire AOAI token (cognitiveservices.azure.us)');
  _token = { value: t.token, exp: t.expiresOnTimestamp ?? now + 5 * 60_000 };
  return _token.value;
}

/**
 * The "this model only supports the default temperature" 400 test — same
 * heuristic as the Console orchestrator. Lives in reasoning-fallback.ts beside
 * the #5547 tools+reasoning_effort test; re-exported for existing callers.
 */
export { isUnsupportedSamplingParam };

export async function callAoai(
  target: AoaiTarget,
  messages: ChatMessage[],
  tools: unknown[],
): Promise<any> {
  const url = `${target.endpoint}/openai/deployments/${encodeURIComponent(target.deployment)}/chat/completions?api-version=${target.apiVersion}`;
  const token = await aoaiToken();
  const base: Record<string, unknown> = { messages };
  if (tools.length > 0) {
    base.tools = tools;
    base.tool_choice = 'auto';
  }

  const send = (shape: AttemptShape) =>
    fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(attemptBody(base, shape)),
    });

  const res = await sendWithReasoningFallbacks(
    send,
    (t) => new Error(`AOAI chat-completions failed 400: ${t.slice(0, 400)}`),
  );
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`AOAI chat-completions failed ${res.status}: ${t.slice(0, 400)}`);
  }
  return res.json();
}
