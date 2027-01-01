/**
 * Calls to Loom console routes the SDK has no typed method for.
 *
 * The request goes through the SDK's own transport, so the caller's credential,
 * headers and timeout handling are the ones every other Loom MCP server uses.
 * A copy of that transport is made per call for two things the SDK does not
 * offer: a longer timeout than its 30 s default, and the parsed response body
 * on a refusal (the SDK's error keeps only `error`, `code` and `hint`, which
 * loses the reader's `gate` and a mirror run's per-table errors).
 */
import { LoomApiError, isLoomApiError } from '@csa-loom/sdk';
import type { AuthContext } from '../../core/types.js';

export type Json = Record<string, unknown>;

export interface ConsoleReply {
  status: number;
  /** The parsed JSON object, or null when the body was something else. */
  body: Json | null;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

const PAT_HINT =
  'LOOM_TOKEN (an API token) was sent. These routes read only the loom_session cookie. A `loom auth login` ' +
  '(device code) session is accepted by the connection and mirrored-database routes, so by mirror.apply, ' +
  'but the Snowflake reader route (browse, query, mirror.plan) refuses it.';

const DEVICE_CODE_HINT =
  'This is a `loom auth login` (device code) session, which the Snowflake reader route refuses; signing in ' +
  'that way again will not help. Browse in the Loom console in a browser. mirror.apply does not use this route.';

export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The reply to one console request. Throws only when no response was read. */
export async function consoleRequest(
  auth: AuthContext,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ConsoleReply> {
  const transport = auth.client['http'];
  const send = transport['fetchImpl'];
  let reply: ConsoleReply | undefined;
  const capture: typeof fetch = async (input, init) => {
    const res = await send(input, init);
    const text = await res.clone().text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    reply = { status: res.status, body: isObject(parsed) ? parsed : null };
    return res;
  };
  const copy: typeof transport = Object.assign(Object.create(Object.getPrototypeOf(transport)), transport, {
    timeoutMs,
    fetchImpl: capture,
  });
  try {
    await copy.request(method, path, body);
  } catch (e) {
    if (!reply || !isLoomApiError(e)) throw e;
  }
  if (!reply) throw new LoomApiError(`No response was read from ${method} ${path}.`, 0, 'no_response');
  return reply;
}

/** The error for a reply that is not a success, built only from what came back. */
export function refusal(auth: AuthContext, what: string, reply: ConsoleReply): LoomApiError {
  const { status, body } = reply;
  if (!body) {
    return new LoomApiError(
      `${what} answered HTTP ${status} without a JSON object. Nothing was read from it.`,
      status,
      'unexpected_response',
    );
  }
  const gate = isObject(body.gate) ? body.gate : undefined;
  if (body.gated === true || (status < 300 && gate)) {
    const why = gate?.remediation ?? gate?.message ?? body.error ?? 'no reason was given';
    return new LoomApiError(`${what} is gated: ${String(why)}`, status, 'connection_gated');
  }
  const said = [body.error, body.reason, body.remediation, gate?.remediation]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' ');
  if (status < 300 && body.ok !== false) {
    return new LoomApiError(
      `${what} answered HTTP ${status} without the expected fields.`,
      status,
      'unexpected_response',
    );
  }
  const code = typeof body.code === 'string' ? body.code : `http_${status}`;
  const reader = typeof body.readerCode === 'string' ? ` [reader code ${body.readerCode}]` : '';
  const hint =
    code === 'interactive_sign_in_required'
      ? DEVICE_CODE_HINT
      : status === 401 && auth.mode === 'pat'
        ? PAT_HINT
        : undefined;
  return new LoomApiError(`${what} refused (HTTP ${status}): ${said || 'no reason was given'}${reader}`, status, code, hint);
}

/** A request whose only acceptable answer is a 2xx JSON object with `ok: true`. */
export async function consoleOk(
  auth: AuthContext,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<Json> {
  const reply = await consoleRequest(auth, method, path, body, timeoutMs);
  if (reply.status < 300 && reply.body?.ok === true) return reply.body;
  throw refusal(auth, `${method} ${path.split('?')[0]}`, reply);
}
