/** GET /api/foundry/keys — primary/secondary keys + regional endpoint URLs. */
import { NextRequest, NextResponse } from 'next/server';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { getAccountKeys, CsError, CsNotConfiguredError } from '@/lib/azure/foundry-cs-client';
import { selectorFromQuery } from '../_selector';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withTenantAdmin(async (req: NextRequest) => {
  try {
    const { account, keys } = await getAccountKeys(selectorFromQuery(req));
    return NextResponse.json({ ok: true, account: { name: account.name, location: account.location }, keys });
  } catch (e: any) {
    if (e instanceof CsNotConfiguredError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof CsError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
}, { reason: 'Reading AI Foundry account keys is restricted to tenant admins.' });
