/** Who a Copilot tool runs for, and how it refuses. */
import { headers } from 'next/headers';
import type { NextResponse } from 'next/server';
import type { ToolContext } from '@/lib/azure/copilot-orchestrator';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { itemOfRequest, parseItemRef, type LoomItemRef } from '@/lib/api/loom-item-header';

export interface ToolRefusal { ok: false; code: string; error: string; remediation?: string }

/** What an access check needs to know about a user besides the oid. */
export interface AskerClaims { tid: string; groups: string[]; authVia: 'device_code' | null }

/** The request session when it is this user's. */
function ownSession(oid: string): SessionPayload | null {
  try {
    const session = getSession();
    return session?.claims.oid === oid ? session : null;
  } catch { return null; /* no request scope */ }
}

/** The claims of the request session, to pass on with this user's oid. */
export function askerClaims(oid: string): AskerClaims | undefined {
  const session = ownSession(oid);
  return parseAskerClaims(session && { tid: session.claims.tid, groups: session.claims.groups ?? [], authVia: session.authVia ?? null });
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** Claims that were passed on, or undefined unless every one of them is there. */
export function parseAskerClaims(raw: unknown): AskerClaims | undefined {
  const c = raw as Partial<AskerClaims> | null | undefined;
  if (!isText(c?.tid)) return undefined;
  if (!Array.isArray(c.groups) || !c.groups.every((g) => typeof g === 'string')) return undefined;
  if (c.authVia !== null && c.authVia !== 'device_code') return undefined;
  return { tid: c.tid, groups: c.groups, authVia: c.authVia };
}

/**
 * The request session when it is this user's; otherwise one with the claims
 * passed on in the tool context. Null without either, so a check then refuses.
 */
export function askerSession(ctx: ToolContext | undefined): SessionPayload | null {
  if (!ctx?.userOid) return null;
  const session = ownSession(ctx.userOid);
  if (session) return session;
  const passed = parseAskerClaims(ctx.asker);
  return passed ? ({
    claims: { oid: ctx.userOid, tid: passed.tid, groups: passed.groups }, exp: 0,
    ...(passed.authVia ? { authVia: passed.authVia } : {}),
  } as unknown as SessionPayload) : null;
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
