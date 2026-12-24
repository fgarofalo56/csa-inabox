/**
 * Which APIs a signed-in user may call from the test console: one that a Loom
 * item they can edit published, or one an active marketplace subscription of
 * theirs covers. A tenant admin may call any API.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyApimObject } from '@/lib/api/apim-access';
import { hasActiveSubscriptionTo } from '@/lib/api/marketplace-access';
import { mayUseRecordedObject } from '@/lib/api/recorded-object-access';
import { APIM_API, ApimError, apimBase, pagedGet } from '@/lib/azure/apim-client';
import { stripArmBase } from '@/lib/azure/cloud-endpoints';
import { objectRef } from '@/lib/azure/created-objects';

const segments = (path: string) => path.toLowerCase().split('/').filter(Boolean);

/** The path segments of an operation template, or null when they could leave the API's own path. */
function templateSegments(template: string): string[] | null {
  const raw = template.split(/[?#]/, 1)[0];
  let path: string;
  try { path = decodeURIComponent(raw); } catch { return null; }
  if (/[\\\x00-\x1f]/.test(path) || /%(2e|2f|5c)/i.test(path)) return null;
  const parts = segments(path);
  return parts.some((s) => s === '.' || s === '..') ? null : parts;
}

interface ListedApi { name: string; properties?: { path?: string; apiVersion?: string; apiVersionSetId?: string } }
/** What the caller adds to the request, as the test console sends it. */
export interface CallExtras { headers?: Record<string, unknown>; query?: Record<string, string> }

const lastPart = (id: string | undefined) => (id ?? '').split('/').pop()!.toLowerCase();
const baseName = (name: string) => name.split(';', 1)[0].toLowerCase();

/** The values the request carries for the version of the API, or null when Loom cannot tell. */
function versionsAsked(set: Record<string, any>, rest: string[], versions: string[], template: string, extras: CallExtras): string[] | null {
  if (set.versioningScheme === 'Segment') return versions.includes(rest[0]) ? [rest[0]] : [];
  if (set.versioningScheme === 'Header' && set.versionHeaderName) {
    const header = String(set.versionHeaderName).toLowerCase();
    return Object.entries(extras.headers ?? {}).filter(([k]) => k.trim().toLowerCase() === header).map(([, v]) => String(v).trim());
  }
  if (set.versioningScheme !== 'Query' || !set.versionQueryName) return null;
  const wanted = String(set.versionQueryName);
  const added = new URLSearchParams(extras.query ?? {}).toString();
  const url = added ? `${template}?${added}` : template;
  if (url.includes('#')) return null; // what follows is not sent
  const params = url.includes('?') ? [...new URLSearchParams(url.slice(url.indexOf('?') + 1))] : [];
  const named = params.filter(([k]) => k.toLowerCase() === wanted.toLowerCase());
  return named.every(([k]) => k === wanted) ? named.map(([, v]) => v) : null;
}

/** The one of the APIs on a path that the gateway picks for this request, or null when Loom cannot tell. */
async function versionServed(here: ListedApi[], rest: string[], template: string, extras: CallExtras): Promise<ListedApi | null> {
  const sets = new Set(here.map((a) => lastPart(a.properties?.apiVersionSetId)));
  if (sets.size !== 1 || sets.has('')) return null;
  const known = await pagedGet(stripArmBase(apimBase()), '/apiVersionSets', APIM_API);
  const set = known.items.find((v: { name?: string }) => sets.has((v.name ?? '').toLowerCase()))?.properties;
  if (!set) return null;
  const versionOf = (a: ListedApi) => {
    const v = a.properties?.apiVersion ?? '';
    return set.versioningScheme === 'Segment' ? v.toLowerCase() : v;
  };
  const asked = versionsAsked(set, rest, here.map(versionOf).filter(Boolean), template, extras);
  if (!asked || asked.length > 1 || asked[0] === '') return null;
  const served = here.filter((a) => versionOf(a) === (asked[0] ?? ''));
  return served.length === 1 ? served[0] : null;
}

/** May `session` call the API: through the item that published it, or an active subscription. */
const mayCall = async (session: SessionPayload, name: string): Promise<boolean> =>
  !(await denyApimObject(session, 'api', name))
  || (await mayUseRecordedObject(session, objectRef('api', name), 'write'))
  || hasActiveSubscriptionTo(session, name);

/** A refusal, or null when `session` may call `urlTemplate` of the API through the gateway. */
export async function denyApiCall(
  session: SessionPayload, api: { name: string; path?: string }, urlTemplate: string, extras: CallExtras = {},
): Promise<NextResponse | null> {
  const rest = templateSegments(urlTemplate);
  if (!rest) {
    return NextResponse.json({ ok: false, error: 'The operation path must stay inside the API: it cannot contain "." or ".." segments, a backslash or an encoded slash.' }, { status: 400 });
  }
  if (isTenantAdmin(session)) return null;
  // The gateway reads ";rev=N" after a path segment as a revision of the API there.
  if (rest.some((s) => /;|%3b/.test(s))) {
    return NextResponse.json({ ok: false, error: 'The operation path cannot contain ";", also not encoded, because it selects a revision of an API. Leave it out, or ask a tenant admin to make the call.' }, { status: 400 });
  }
  // Every revision of an API has the access of the API.
  const name = api.name.split(';', 1)[0];
  if (!(await mayCall(session, name))) {
    return requireTenantAdmin(session, {
      reason: `Calling the API "${name}" needs an active subscription of yours that covers it, or edit access to the Loom item that published it.`,
      remediation: 'Subscribe to the API or to a product that contains it in the API marketplace, or ask a tenant admin.',
    });
  }
  // The gateway serves the API with the longest matching path.
  const own = segments(api.path ?? '');
  const called = [...own, ...rest];
  const all = await pagedGet(stripArmBase(apimBase()), '/apis', APIM_API);
  if (!all.complete) throw new ApimError(502, null, `API Management returned only part of the API list: ${all.error}`);
  const nested = all.items.find((a: { properties?: { path?: string } }) => {
    const other = segments(a.properties?.path ?? '');
    return other.length > own.length && other.length <= called.length && other.every((s, i) => s === called[i]);
  });
  if (nested) {
    return requireTenantAdmin(session, {
      reason: `The gateway serves this address from another API, "${nested.name}".`,
      remediation: 'Call it from that API, or ask a tenant admin.',
    });
  }
  // The versions of an API can share one path; then the request says which of them answers.
  const here = (all.items as ListedApi[]).filter((a) => segments(a.properties?.path ?? '').join('/') === own.join('/'));
  if (!here.some((a) => baseName(a.name) !== baseName(name))) return null;
  const served = await versionServed(here, rest, urlTemplate, extras);
  if (!served) {
    return requireTenantAdmin(session, {
      reason: `Several APIs share the path "/${own.join('/')}", and this request does not say which version it is for.`,
      remediation: 'Add the version once, the way the API expects it (in the path, a header or the query), or ask a tenant admin.',
    });
  }
  if (baseName(served.name) === baseName(name) || (await mayCall(session, baseName(served.name)))) return null;
  return requireTenantAdmin(session, {
    reason: `The gateway serves this request from another version of the API, "${served.name}", which you cannot call.`,
    remediation: 'Ask for the version you subscribed to, subscribe to the other one, or ask a tenant admin.',
  });
}
