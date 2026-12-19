/**
 * Shared helper: parse the AI Foundry account selector from a Foundry BFF
 * request. The Hub's account picker passes `?account=<name>&rg=<rg>` on GETs
 * and `{ account, rg }` in the JSON body on mutating calls. When absent, the
 * client falls back to the env-var default (LOOM_AOAI_ACCOUNT) / discovery.
 */
import type { NextRequest } from 'next/server';
import type { AccountSelector } from '@/lib/azure/foundry-cs-client';
import { CsError } from '@/lib/azure/foundry-cs-client';

// The three values are interpolated into ARM resource paths, so a `/`, `..` or
// `?` in any of them re-targets the call. Reject at the parse, with CsError(400)
// (every foundry route already maps CsError to its own status).
const SUB_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RG_RE = /^[-\w._()]{1,90}$/;
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

function validated(name: string, rg?: string, sub?: string): AccountSelector {
  if (!ACCOUNT_RE.test(name)) throw new CsError(400, null, 'account is not a valid Azure AI account name');
  if (rg !== undefined && (!RG_RE.test(rg) || rg.endsWith('.'))) throw new CsError(400, null, 'rg is not a valid resource group name');
  if (sub !== undefined && !SUB_RE.test(sub)) throw new CsError(400, null, 'sub is not a valid subscription GUID');
  return { name, rg, sub };
}

/** From query string (`?account=&rg=&sub=`). */
export function selectorFromQuery(req: NextRequest): AccountSelector | undefined {
  const name = req.nextUrl.searchParams.get('account')?.trim();
  if (!name) return undefined;
  const rg = req.nextUrl.searchParams.get('rg')?.trim() || undefined;
  const sub = req.nextUrl.searchParams.get('sub')?.trim() || undefined;
  return validated(name, rg, sub);
}

/** From a parsed JSON body (`{ account, rg, sub }`). */
export function selectorFromBody(body: any): AccountSelector | undefined {
  const name = typeof body?.account === 'string' ? body.account.trim() : '';
  if (!name) return undefined;
  const rg = typeof body?.rg === 'string' && body.rg.trim() ? body.rg.trim() : undefined;
  const sub = typeof body?.sub === 'string' && body.sub.trim() ? body.sub.trim() : undefined;
  return validated(name, rg, sub);
}
