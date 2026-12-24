/** Who a Copilot tool runs for, and how it refuses. */
import { headers } from 'next/headers';
import type { NextResponse } from 'next/server';
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { itemOfRequest, parseItemRef, type LoomItemRef } from '@/lib/api/loom-item-header';

export interface ToolRefusal { ok: false; code: string; error: string; remediation?: string }

/**
 * The request session when it is this user's (it carries the group claims);
 * otherwise only the oid the tool context names. Null when there is neither.
 */
export function askerSession(ctx: ToolContext | undefined): SessionPayload | null {
  if (!ctx?.userOid) return null;
  let session: SessionPayload | null = null;
  try { session = getSession(); } catch { /* no request scope */ }
  return session?.claims.oid === ctx.userOid
    ? session
    : ({ claims: { oid: ctx.userOid }, exp: 0 } as unknown as SessionPayload);
}

/** The item a tool call works in: its `item` argument, else the page the request came from. */
export function toolItem(arg: unknown): LoomItemRef | null {
  const named = parseItemRef(arg);
  if (named) return named;
  try { return itemOfRequest(headers() as unknown as Headers); } catch { return null; }
}

/** A route refusal as a tool result. */
export async function toolRefusal(res: NextResponse): Promise<ToolRefusal> {
  const b = await res.json().catch(() => ({})) as Record<string, unknown>;
  return {
    ok: false,
    code: typeof b.code === 'string' ? b.code : 'forbidden',
    error: String(b.reason ?? b.error ?? 'This is not allowed.'),
    ...(typeof b.remediation === 'string' ? { remediation: b.remediation } : {}),
  };
}

export const refuseTool = (error: string, code = 'forbidden'): ToolRefusal => ({ ok: false, code, error });
