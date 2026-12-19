/**
 * GET /api/foundry/projects?account=<name>&rg=<rg>&sub=<sub> — list the Microsoft
 * Foundry PROJECTS on one model-hosting account (#4444). Feeds the Copilot &
 * Agents admin card's project picker so the Agent Service endpoint and project
 * GUID are picked and derived, never typed (auto-bind-by-default.md).
 *
 * Real ARM (child collection of the AIServices account, the same resource type
 * platform/fiab/bicep/modules/admin-plane/ai-foundry.bicep deploys):
 *   GET /subscriptions/{sub}/resourceGroups/{rg}/providers/Microsoft.CognitiveServices
 *       /accounts/{account}/projects?api-version=2025-04-01-preview   (paged)
 * The ARM host comes from armBase() via the shared arm-client, so Commercial,
 * GCC-High and IL5 each hit their own endpoint; the project endpoint host used
 * when ARM does not return one is cloud-derived (services.ai.azure.us on Gov).
 *
 * Account selection mirrors the sibling /api/foundry/* routes (`_selector.ts`);
 * with no `account` the env/discovery default is used.
 *
 * Response: { ok: true, data: { account, projects: [{ name, displayName,
 *   endpoint, endpointSource, projectId, resourceId, provisioningState }] } }
 * or { ok: false, error, hint? } with the matching status.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { resolveAccount, CsError, CsNotConfiguredError } from '@/lib/azure/foundry-cs-client';
import { armGet } from '@/lib/azure/arm-client';
import { isGovCloud } from '@/lib/azure/cloud-endpoints';
import { selectorFromQuery } from '../_selector';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PROJECTS_API = '2025-04-01-preview';
/** Hard stop on a nextLink walk: a hostile or looping response cannot spin the route. */
const MAX_PAGES = 20;

interface FoundryProjectRow {
  name: string;
  displayName?: string;
  /** The Agent Service endpoint: https://<acct>.services.ai.azure.{com|us}/api/projects/<name>. */
  endpoint?: string;
  /** 'arm' = read from the resource; 'derived' = built from the account's subdomain + cloud suffix. */
  endpointSource?: 'arm' | 'derived';
  /** The project's workspace GUID (ARM `properties.internalId`), dashed. Absent when ARM does not return one. */
  projectId?: string;
  resourceId?: string;
  provisioningState?: string;
}

/** ARM returns `internalId` as 32 hex chars; the Foundry / Copilot Studio fields take the dashed form. */
function toDashedGuid(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const hex = raw.trim().replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return undefined;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function shapeProjectRow(raw: any, subdomain: string | undefined): FoundryProjectRow {
  const p = raw?.properties || {};
  // Child-resource names can come back as "<account>/<project>".
  const name = String(raw?.name || '').split('/').pop() || '';
  const armEndpoint = p?.endpoints?.['AI Foundry API'];
  let endpoint: string | undefined;
  let endpointSource: FoundryProjectRow['endpointSource'];
  if (typeof armEndpoint === 'string' && armEndpoint.trim()) {
    endpoint = armEndpoint.trim();
    endpointSource = 'arm';
  } else if (subdomain && name) {
    const host = isGovCloud() ? 'services.ai.azure.us' : 'services.ai.azure.com';
    endpoint = `https://${subdomain}.${host}/api/projects/${name}`;
    endpointSource = 'derived';
  }
  return {
    name,
    displayName: typeof p.displayName === 'string' && p.displayName ? p.displayName : undefined,
    endpoint,
    endpointSource,
    projectId: toDashedGuid(p.internalId),
    resourceId: raw?.id,
    provisioningState: p.provisioningState,
  };
}

/** `ARM GET <path> failed 403: ...` -> 403. armGet folds the status into the message. */
function armStatus(e: unknown): number | undefined {
  const m = /failed (\d{3})/.exec(String((e as any)?.message || ''));
  return m ? Number(m[1]) : undefined;
}

export async function GET(req: NextRequest) {
  const session = getSession();
  if (!session) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  try {
    const acct = await resolveAccount(false, selectorFromQuery(req));
    const sub = acct.subscriptionId || selectorFromQuery(req)?.sub;
    if (!sub) {
      return NextResponse.json(
        { ok: false, error: `Could not determine the subscription of account "${acct.name}" from its ARM id.` },
        { status: 502 },
      );
    }
    const base =
      `/subscriptions/${sub}/resourceGroups/${encodeURIComponent(acct.rg)}` +
      `/providers/Microsoft.CognitiveServices/accounts/${encodeURIComponent(acct.name)}/projects`;
    const rows: any[] = [];
    let next: string | undefined = `${base}?api-version=${PROJECTS_API}`;
    for (let page = 0; next && page < MAX_PAGES; page += 1) {
      let j: { value?: any[]; nextLink?: string };
      try {
        j = await armGet<{ value?: any[]; nextLink?: string }>(next);
      } catch (e) {
        // A 404 on the collection means this account exposes no projects
        // collection to ARM; that is an empty list, said as such, not an error.
        if (armStatus(e) === 404 && page === 0) { next = undefined; break; }
        throw e;
      }
      rows.push(...(Array.isArray(j.value) ? j.value : []));
      next = typeof j.nextLink === 'string' && j.nextLink ? j.nextLink : undefined;
    }
    const projects = rows
      .map((r) => shapeProjectRow(r, acct.customSubDomainName))
      .filter((r) => r.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    return NextResponse.json({
      ok: true,
      data: { account: { name: acct.name, rg: acct.rg, subscriptionId: sub }, projects },
    });
  } catch (e: any) {
    if (e instanceof CsNotConfiguredError) {
      return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    }
    const status = e instanceof CsError ? e.status : armStatus(e) ?? 502;
    const hint = status === 403
      ? 'The Console managed identity needs read access (Reader or Cognitive Services User) on this account.'
      : undefined;
    return NextResponse.json({ ok: false, error: e?.message || String(e), hint }, { status });
  }
}
