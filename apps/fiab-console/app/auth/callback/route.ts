/**
 * MSAL redirect target. v1.17: dropped NextResponse entirely — returns
 * a raw Web Response so the Set-Cookie header passes through every
 * layer without Next.js cookie-jar abstraction interference.
 */

import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { getMsalClient } from '@/lib/auth/msal';
import { FOREIGN_TENANT_LOG, namesForeignTenant } from '@/lib/auth/tenant-boundary';
import { enforceRateLimitForKey, clientIp } from '@/lib/azure/rate-limiter';
import { encodeSessionCookie, COOKIE_NAME, MAX_AGE_SECS, sessionSlidingEnabled, sessionGroupsDroppedForSize, setSessionCookieHeader } from '@/lib/auth/session';
import {
  authCsrfEnabled,
  AUTHFLOW_COOKIE_NAME,
  decodeAuthFlowCookie,
  clearAuthFlowCookieHeader,
  safeEqual,
} from '@/lib/auth/authflow';
import {
  AUTH_BREAKER_COOKIE,
  HOP_PARAM,
  authBreakerEnabled,
  decodeAttemptCookie,
  hopFromState,
  requestIsHttps,
  setAttemptCookieHeader,
  stampOutcome,
  type AuthFailureCause,
} from '@/lib/auth/auth-breaker';
import { returningUserCookieHeader } from '@/lib/auth/returning-user';
import { saveUserToken } from '@/lib/azure/user-token-store';
import { saveUserSqlToken } from '@/lib/azure/sql-user-token-store';
import { savePbiUserToken } from '@/lib/azure/pbi-user-token-store';
import { saveUserOboToken } from '@/lib/azure/mcp-obo-token-store';
import { REMOTE_BUILTIN_MCP_CATALOG, msRemoteMcpScopeUris, effectiveRemoteState } from '@/lib/mcp/catalog';
import { armBase, getSqlSuffix, getPbiScope } from '@/lib/azure/cloud-endpoints';
import type { UserClaims } from '@/lib/auth/msal';
import { logSafe } from '@/lib/util/log-safe';
import { htmlAttrEscape, jsStringLiteral } from '@/lib/util/html-escape';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'User.Read'];
// Delegated Azure Resource Manager scope — used to obtain an ARM-audience token
// for the user so the cross-subscription resource picker can query with the
// user's own RBAC. Captured best-effort after the session token exchange. The
// ARM host is sovereign-cloud aware via armBase() so the scope matches the
// deployment's cloud (Commercial vs Gov).
const ARM_SCOPE = `${armBase()}/user_impersonation`;

/**
 * Best-effort capture of the user's ARM access token. Wrapped so that ANY
 * failure (scope not consented, silent-acquire fails, Cosmos unavailable) is
 * swallowed — login MUST proceed unchanged. The token is never logged and is
 * encrypted at rest by the store.
 */
async function captureUserArmToken(
  client: ReturnType<typeof getMsalClient>,
  account: import('@azure/msal-node').AccountInfo,
  oid: string,
): Promise<void> {
  try {
    const arm = await client.acquireTokenSilent({ account, scopes: [ARM_SCOPE] });
    if (arm?.accessToken) {
      await saveUserToken(oid, arm.accessToken, arm.expiresOn ?? null);
    }
  } catch {
    // ARM scope not consented / not available — picker falls back to UAMI.
  }
}

/**
 * Best-effort capture of the user's Azure SQL access token (F10 — "user's
 * identity" data-access mode for SQL analytics endpoints). Same swallow-all
 * pattern as the ARM capture: login MUST proceed unchanged whether or not the
 * SQL scope was consented. The token is never logged and is encrypted at rest
 * by sql-user-token-store. The SQL audience host is cloud-portable via
 * LOOM_SYNAPSE_SQL_TOKEN_SCOPE (Commercial/GCC vs GCC-High/IL5).
 */
async function captureUserSqlToken(
  client: ReturnType<typeof getMsalClient>,
  account: import('@azure/msal-node').AccountInfo,
  oid: string,
): Promise<void> {
  try {
    const sqlHost = process.env.LOOM_SYNAPSE_SQL_TOKEN_SCOPE || getSqlSuffix();
    const tok = await client.acquireTokenSilent({
      account,
      scopes: [`https://${sqlHost}/user_impersonation`],
    });
    if (tok?.accessToken) {
      await saveUserSqlToken(oid, tok.accessToken, tok.expiresOn ?? null);
    }
  } catch {
    // SQL scope not consented / not available — query routes set to "user's
    // identity" mode surface an honest gate instead of a silent failure.
  }
}

/**
 * Best-effort capture of the user's Power BI delegated access token for the
 * remote Power BI Model Context Protocol server (preview). This is the OBO
 * audience the PBI remote MCP runs under — every call into
 * `https://api.fabric.microsoft.com/v1/mcp/powerbi` is authorized On-Behalf-Of
 * the signed-in user with their own Power BI RBAC.
 *
 * OPT-IN ONLY (no-fabric-dependency.md): this runs SOLELY when
 * `LOOM_POWERBI_MCP_CLIENT_ID` is set — i.e. an operator has explicitly opted
 * into the Power BI remote MCP and registered the Entra app. With the var
 * unset (the day-one default), this is a no-op and Loom's Azure-native
 * semantic-model / report authoring path is unaffected. No Fabric / Power BI
 * host is ever reached on the default path.
 *
 * The three delegated scopes (Dataset.Read.All, MLModel.Execute.All,
 * Workspace.Read.All) are requested on the Power BI audience resource, whose
 * sovereign-correct host comes from `getPbiScope()` (Commercial
 * `analysis.windows.net/powerbi/api`; the GCC / GCC-High / DoD analysis hosts
 * otherwise) — never a hard-coded Commercial literal.
 *
 * Same swallow-all contract as the ARM / SQL captures: ANY failure (var unset,
 * scope not consented, silent-acquire fails, Cosmos unavailable) is swallowed so
 * login proceeds unchanged. When no token is cached, the PBI MCP client surfaces
 * an honest "sign in again / consent Power BI scopes" gate rather than failing
 * mid-call. The token is never logged and is encrypted at rest by the store.
 */
async function captureUserPbiToken(
  client: ReturnType<typeof getMsalClient>,
  account: import('@azure/msal-node').AccountInfo,
  oid: string,
): Promise<void> {
  // Opt-in gate: skip entirely unless the operator wired the PBI remote MCP.
  if (!process.env.LOOM_POWERBI_MCP_CLIENT_ID?.trim()) return;
  try {
    // Power BI audience resource (no `/.default` suffix), sovereign-cloud aware.
    const pbiResource = getPbiScope().replace(/\/\.default$/i, '');
    const tok = await client.acquireTokenSilent({
      account,
      scopes: [
        `${pbiResource}/Dataset.Read.All`,
        `${pbiResource}/MLModel.Execute.All`,
        `${pbiResource}/Workspace.Read.All`,
      ],
    });
    if (tok?.accessToken) {
      await savePbiUserToken(oid, tok.accessToken, tok.expiresOn ?? null);
    }
  } catch {
    // PBI scopes not consented / not available — the remote PBI MCP surfaces an
    // honest config gate. Loom's Azure-native authoring path is the default.
  }
}

/**
 * Best-effort capture of the signed-in user's per-resource delegated tokens for
 * every ENABLED remote Microsoft MCP server that authenticates via Entra
 * On-Behalf-Of (AI Foundry / Microsoft Graph / M365 / Teams / OneDrive-SharePoint
 * / Sentinel / Admin Center / Dataverse). This GENERALIZES the Power BI capture
 * above rather than adding a parallel system: instead of one hard-coded Power BI
 * audience it walks REMOTE_BUILTIN_MCP_CATALOG and, for each entra-obo server an
 * admin has OPTED INTO (entry.configured()), mints the user's delegated token
 * against that server's own OBO scope URIs (msRemoteMcpScopeUris) and caches it
 * keyed by the server's oboResource via saveUserOboToken — exactly the per-user
 * token mcp-shim later threads as `userToken` for the `mcp_<slug>_*` tool calls.
 *
 * OPT-IN ONLY (no-fabric-dependency.md): Microsoft Learn (auth 'none', the sole
 * default-on server) needs no token and is skipped; every entra-obo server stays
 * inert until its enableEnv toggle is set AND the shared Loom confidential client
 * (LOOM_MSAL_CLIENT_ID) is present, so with nothing opted in this is a no-op and
 * no Fabric / Power BI host is ever reached. The ARM and Power BI audiences are
 * already login-cached above (captureUserArmToken / captureUserPbiToken, with the
 * sovereign-correct scope) and read back through mcp-obo-token-store's delegation,
 * so they are skipped here to avoid a redundant, sovereign-mismatched re-acquire.
 *
 * Same swallow-all contract as the ARM / SQL / PBI captures, applied PER SERVER:
 * a consent failure on one server (delegated scope not consented, admin consent
 * missing, silent-acquire fails, Cosmos unavailable) is swallowed and surfaces
 * later as that server's honest admin-panel gate (entry.gate) — it never blocks
 * login and never leaks into chat. Tokens are never logged and are encrypted at
 * rest by the store. Same-audience servers (e.g. the Graph-backed M365 / Teams /
 * OneDrive-SharePoint / Admin Center) share one acquire (deduped by resource).
 */
async function captureUserMsRemoteMcpTokens(
  client: ReturnType<typeof getMsalClient>,
  account: import('@azure/msal-node').AccountInfo,
  oid: string,
): Promise<void> {
  // ARM + Power BI audiences are already cached by the dedicated captures above
  // (and delegated back through mcp-obo-token-store) — skip them here.
  const loginCachedIds = new Set(['azure-arm', 'powerbi-remote']);
  const acquired = new Set<string>();
  // Per-tenant inline overrides so a server enabled from the admin UI (env left
  // it off) also gets its per-user delegated token minted here. Never throws.
  let overrides: Record<string, import('@/lib/mcp/catalog').RemoteBuiltinOverride> = {};
  try {
    const { getRemoteBuiltinOverrides } = await import('@/lib/azure/mcp-remote-config-store');
    overrides = await getRemoteBuiltinOverrides(oid);
  } catch {
    /* Cosmos unreachable — fall back to pure-env behaviour (honest). */
  }
  for (const entry of REMOTE_BUILTIN_MCP_CATALOG) {
    if (entry.auth !== 'entra-obo' || loginCachedIds.has(entry.id)) continue;
    const eff = effectiveRemoteState(entry, overrides[entry.id]);
    if (!eff.configured) continue;
    const scopeUris = msRemoteMcpScopeUris(entry.id);
    if (scopeUris.length === 0) continue; // resource not resolvable → honest gate stays
    // The OBO audience this token is keyed by — mirrors the catalog's derivation:
    // the explicit oboResource, else the effective endpoint's origin (per-org
    // servers like Dataverse). saveUserOboToken normalizes it to the cache key
    // that mcp-shim later reads with the same resource.
    let resource = (entry.oboResource ?? '').trim();
    if (!resource) {
      try {
        resource = new URL(eff.endpoint).origin;
      } catch {
        continue; // no resolvable audience → leave the honest gate in place
      }
    }
    resource = resource.replace(/\/+$/, '');
    if (acquired.has(resource)) continue; // one token serves every same-audience server
    acquired.add(resource);
    try {
      const tok = await client.acquireTokenSilent({ account, scopes: scopeUris });
      if (tok?.accessToken) {
        await saveUserOboToken(oid, resource, tok.accessToken, tok.expiresOn ?? null);
      }
    } catch {
      // Delegated scope / admin consent not granted for this server — its
      // admin-panel gate surfaces the exact remediation; login proceeds and chat
      // is unaffected (no-vaporware: honest gate, never a silent mid-call failure).
    }
  }
}

function origin(req: NextRequest): string {
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? 'localhost:3000';
  const proto = req.headers.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
  return `${proto}://${host}`;
}

function htmlBody(url: string): string {
  const attr = htmlAttrEscape(url);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${attr}">
<title>Signing you in…</title>
<style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#0f2a4a;color:#fff;font-family:Segoe UI,system-ui,sans-serif}</style>
</head><body>
<noscript>Click <a href="${attr}" style="color:#fff;">here</a> to continue.</noscript>
<div>Signing you in…</div>
<script>window.location.replace(${jsStringLiteral(url)});</script>
</body></html>`;
}

/**
 * HTML meta+JS redirect. `cookieValue` (when set) issues the encrypted
 * `loom_session` cookie; `extraCookies` carries any additional Set-Cookie headers
 * (e.g. clearing the single-use `loom_authflow` cookie). A Headers object is used
 * so MULTIPLE Set-Cookie headers can coexist — a plain record would collapse them.
 */
function htmlRedirect(url: string, cookieValue?: string, extraCookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'text/html; charset=utf-8' });
  if (cookieValue) {
    headers.append(
      'set-cookie',
      `${COOKIE_NAME}=${cookieValue}; Path=/; Max-Age=${MAX_AGE_SECS}; HttpOnly; Secure; SameSite=Lax`,
    );
  }
  for (const c of extraCookies) headers.append('set-cookie', c);
  return new Response(htmlBody(url), { status: 200, headers });
}


/**
 * Pull the `groups` claim off the id token.
 *
 * Returns `undefined` — never `[]` — when Entra sent no usable membership, so
 * the Graph fallbacks downstream can tell "we do not know" from "the user is in
 * no groups". Reporting the second when we only established the first is the
 * error class deploy-integrity R7 exists for.
 *
 * Entra emits `groups` only when the app registration sets
 * `groupMembershipClaims` (wired by entra-app-registration.bicep and
 * bootstrap-msal-app-reg.sh — both halves are required, see #3175), and REPLACES
 * it with `_claim_names`/`_claim_sources` when the user exceeds the token limit.
 */
export function groupsFromIdToken(idTokenClaims: Record<string, unknown> | undefined): string[] | undefined {
  if (!idTokenClaims) return undefined;
  const raw = idTokenClaims.groups;
  if (!Array.isArray(raw)) return undefined;
  const ids = raw.map((g) => String(g)).filter((g) => g.length > 0);
  return ids.length > 0 ? ids : undefined;
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  // ── CIRCUIT BREAKER stamp (#3334) ─────────────────────────────────────────
  // Every terminal branch below records the outcome IT ESTABLISHED into the
  // `loom_authtry` cookie. The callback does NOT count and does NOT decide — it
  // only states what it observed. /auth/sign-in attributes and counts, because
  // only sign-in can observe the other half of the fact ("and yet we are being
  // asked to authenticate again"). That split is what keeps the breaker from
  // firing on a user who simply abandoned the Entra page.
  //
  // deploy-integrity R7: each cause maps 1:1 to one branch here. Nothing is
  // inferred, and the one genuinely ambiguous case (neither the authflow cookie
  // nor a state param came back) has its own cause that says so.
  const breakerOn = authBreakerEnabled();
  const breakerSecure = requestIsHttps(req.headers);
  const prevAttempt = breakerOn
    ? decodeAttemptCookie(req.cookies.get(AUTH_BREAKER_COOKIE)?.value)
    : null;
  const stamp = (cause: AuthFailureCause, cookieHeaderBytes?: number): string[] =>
    breakerOn
      ? [setAttemptCookieHeader(
          stampOutcome(prevAttempt, cause, Math.floor(Date.now() / 1000), cookieHeaderBytes),
          breakerSecure,
        )]
      : [];

  // Per-IP anonymous rate limit (rel-T16) — bound the code-exchange endpoint.
  // On limit, redirect back with an honest error rather than a raw 429 JSON
  // (this is a browser redirect target). Default ON; two-tier.
  const limited = await enforceRateLimitForKey(clientIp(req.headers), 'auth');
  if (limited) return htmlRedirect('/?auth_error=rate_limited', undefined, stamp('rate_limited'));

  const code = url.searchParams.get('code');
  const aadError = url.searchParams.get('error');
  // The single-use authflow cookie is cleared on EVERY terminal response below
  // (success or failure) so a consumed / stale login-CSRF token can't be replayed.
  const clearAuthflow = [clearAuthFlowCookieHeader()];
  if (aadError) {
    // Both are RAW query params: logSafe strips CR/LF so a crafted error value
    // cannot inject a fabricated log record.
    console.error('[auth/callback] AAD error', logSafe(aadError), logSafe(url.searchParams.get('error_description')));
    // Constrain the reflected code to a safe token. Defence in depth: htmlBody
    // already escapes every attribute, but a bounded charset means the value can
    // never carry markup at all — and it keeps the ?auth_error= contract stable
    // for the sign-in page that reads it.
    const safeCode = (aadError.match(/^[A-Za-z0-9_.-]{1,64}/)?.[0]) || 'unknown';
    return htmlRedirect(`/?auth_error=aad_${safeCode}`, undefined, [...clearAuthflow, ...stamp('aad_error')]);
  }
  if (!code) return htmlRedirect(`/?auth_error=missing_code`, undefined, [...clearAuthflow, ...stamp('missing_code')]);
  const msalClientId = process.env.LOOM_MSAL_CLIENT_ID || process.env.AZURE_CLIENT_ID;
  const msalClientSecret = process.env.LOOM_MSAL_CLIENT_SECRET || process.env.AZURE_CLIENT_SECRET;
  if (!msalClientId || !process.env.AZURE_TENANT_ID)
    return htmlRedirect(`/?auth_error=not_configured`, undefined, [...clearAuthflow, ...stamp('not_configured')]);
  if (!msalClientSecret) return htmlRedirect(`/?auth_error=no_client_secret`, undefined, [...clearAuthflow, ...stamp('no_client_secret')]);
  if (!process.env.SESSION_SECRET) return htmlRedirect(`/?auth_error=no_session_secret`, undefined, [...clearAuthflow, ...stamp('no_session_secret')]);

  // Login-CSRF validation (rel-T12). SESSION_SECRET is guaranteed present here, so
  // a hardened sign-in WILL have set the encrypted `loom_authflow` cookie. Require
  // it and match its `state` against the callback `state` param. A missing cookie
  // (a stale in-flight login started before this shipped, OR a forged callback with
  // no matching state) or a mismatch is rejected by bouncing to /auth/sign-in — the
  // sign-in route re-mints the cookie and restarts a clean flow, so it self-heals in
  // ONE hop.
  //
  // #3334 — the comment that stood here claimed this "cannot loop" because the
  // cookie is Path=/auth + SameSite=Lax and therefore always rides the top-level
  // GET back. That reasoning is sound and the claim is still FALSE, because it
  // assumes the premise it needs: it holds only WHILE the cookie round-trips. On
  // 2026-08-13 a cookie stopped round-tripping and this bounce looped forever,
  // silently. The bounce is unchanged; what is new is that the outcome is
  // stamped and the hop count is forwarded, so /auth/sign-in can terminate the
  // loop with a diagnosis instead of restarting it.
  const csrfOn = authCsrfEnabled();
  const flow = csrfOn ? decodeAuthFlowCookie(req.cookies.get(AUTHFLOW_COOKIE_NAME)?.value) : null;
  if (csrfOn) {
    const stateParam = url.searchParams.get('state');
    if (!flow || !safeEqual(stateParam, flow.state)) {
      console.warn('[auth/callback] state validation failed — restarting login', {
        haveCookie: !!flow,
        haveStateParam: !!stateParam,
      });
      // Distinguish the four cases the code can actually tell apart, rather than
      // collapsing them into one `state_mismatch` that would assert more than
      // was established (R7). The ambiguous one is named as ambiguous.
      const cause: AuthFailureCause = !flow && !stateParam
        ? 'no_state_returned'
        : !flow
          ? 'authflow_cookie_missing'
          : !stateParam
            ? 'state_param_missing'
            : 'state_mismatch';
      // The stateless hop rides the `state` Entra echoed back, so it survives a
      // browser that returns no cookies — which is precisely this failure mode.
      const hop = hopFromState(stateParam);
      const hopQuery = breakerOn && hop !== null ? `&${HOP_PARAM}=${hop}` : '';
      return htmlRedirect(
        `/auth/sign-in?auth_error=state_mismatch${hopQuery}`,
        undefined,
        [...clearAuthflow, ...stamp(cause)],
      );
    }
  }
  try {
    const client = getMsalClient();
    const result = await client.acquireTokenByCode({
      code,
      scopes: SCOPES,
      redirectUri: `${origin(req)}/auth/callback`,
      // PKCE (rel-T12): prove this browser initiated the flow. Omitted when the
      // hardening is disabled or no cookie was set, preserving the prior exchange.
      // The nonce MUST ride along: since @azure/msal-node 7.2 the exchange always
      // validates the id_token nonce and rejects one with no expected nonce
      // (nonce_mismatch), which looped every sign-in after #5385. Our own check
      // below stays as defence in depth.
      ...(flow ? { codeVerifier: flow.verifier, nonce: flow.nonce } : {}),
    });
    if (!result?.account || !result.accessToken)
      return htmlRedirect(`/?auth_error=no_token`, undefined, [...clearAuthflow, ...stamp('no_token')]);

    // OIDC nonce (rel-T12): the id_token's `nonce` claim MUST echo the nonce we
    // sent, defeating id_token replay. MSAL already decoded the id_token into
    // `idTokenClaims`, so no extra signature work is needed. Only enforced when a
    // hardened flow supplied a nonce (flow present); a mismatch restarts login.
    if (flow) {
      const idNonce = (result.idTokenClaims as { nonce?: string } | undefined)?.nonce;
      if (!safeEqual(idNonce, flow.nonce)) {
        console.warn('[auth/callback] id_token nonce mismatch — restarting login');
        // Same bounded-restart contract as the state failure above: the hop the
        // browser just echoed back is forwarded so sign-in can terminate a loop
        // even with no cookie round-trip.
        const nonceHop = hopFromState(url.searchParams.get('state'));
        const nonceHopQuery = breakerOn && nonceHop !== null ? `&${HOP_PARAM}=${nonceHop}` : '';
        return htmlRedirect(
          `/auth/sign-in?auth_error=nonce_mismatch${nonceHopQuery}`,
          undefined,
          [...clearAuthflow, ...stamp('nonce_mismatch')],
        );
      }
    }
    const account = result.account;
    const claims: UserClaims = {
      oid: account.homeAccountId.split('.')[0],
      // Entra TENANT id (rel-T11) — partitions tenant-shared state (feature
      // grants) + enforces the tenant boundary on shared workspace reads.
      // homeAccountId is `${oid}.${utid}`; prefer the authoritative id-token
      // `tid` claim, then the account realm, then the home-tenant segment.
      tid:
        ((account.idTokenClaims as Record<string, unknown> | undefined)?.tid as string) ||
        account.tenantId ||
        account.homeAccountId.split('.')[1] ||
        undefined,
      name: account.name ?? account.username,
      email: account.username,
      upn: account.username,
      // #3175 — this was DECLARED on UserClaims and read in six places, and
      // NOTHING ever wrote it. `session.claims.groups` was permanently
      // undefined, so every group-based authorization path in Loom was dead:
      // tenant-admin-by-group could never succeed (only LOOM_TENANT_ADMIN_OID
      // worked), capability grants made to a group never matched, and item ACLs
      // granted to a group never matched. Domain roles survived only because
      // domain-role.ts has its own Graph fallback.
      //
      // Left UNDEFINED rather than [] when Entra sends nothing. The two states
      // are NOT equivalent downstream: `groupsClaimUnavailable()` treats
      // empty-or-absent as "ask Graph", and an empty array asserted as fact
      // would be a claim we never established. This is the group-OVERAGE case
      // too — past ~200 groups Entra drops the inline claim and sends
      // `_claim_names`/`_claim_sources` instead, which is precisely when we must
      // defer to Graph rather than conclude the user has no groups.
      groups: groupsFromIdToken(account.idTokenClaims as Record<string, unknown> | undefined),
    };
    // Before anything is stored: this user's tokens would otherwise be kept for a session
    // that decodeSessionCookie refuses. An alert rule reads this line (monitoring-security-alerts.bicep).
    if (namesForeignTenant(claims.tid)) {
      console.error(logSafe(FOREIGN_TENANT_LOG), 'at sign-in, tenant', logSafe(claims.tid));
      return htmlRedirect('/auth/blocked?cause=other_tenant&n=1', undefined, [...clearAuthflow, ...stamp('other_tenant')]);
    }
    // SLIDING SESSION (LOOM_SESSION_SLIDING_ENABLED, default ON): the cookie
    // `exp` tracks the cookie LIFETIME (MAX_AGE_SECS, 8h), NOT the MSAL
    // ACCESS-token expiry (~60m). The access token is NOT in the cookie (claims
    // only) — it is re-acquired on demand from the MSAL confidential-client cache
    // (refresh token ≈24h) for OBO/downstream — so pinning the cookie `exp` to a
    // 60m access-token expiry was logging users out hourly despite the 8h Max-Age.
    // When the flag is OFF this reverts byte-for-byte to the prior access-token-
    // expiry behavior (migration-safe + reversible).
    const exp = sessionSlidingEnabled()
      ? Math.floor(Date.now() / 1000) + MAX_AGE_SECS
      : Math.floor((result.expiresOn?.getTime() ?? Date.now() + 3600_000) / 1000);
    const cookieValue = encodeSessionCookie({ claims, exp });
    // An oversized `groups` claim is dropped by encodeSessionCookie so the cookie
    // stays deliverable (see lib/auth/session). Say so — the user silently moving
    // from the inline-claim path to the Graph membership fallback is a real change
    // in how their authorization resolves, and it must not be invisible.
    const groupsDropped = sessionGroupsDroppedForSize({ claims, exp });
    if (groupsDropped) {
      console.warn(
        '[auth/callback] groups claim dropped from the session cookie —',
        claims.groups?.length ?? 0,
        'entries would exceed the browser cookie limit; group authorization for this',
        'user resolves via the Graph fallback (lib/auth/domain-role).',
      );
    }
    // Security bar: do NOT log the raw UPN (PII) — it lands in stdout / Log
    // Analytics on every login. Emit a non-reversible, deployment-stable
    // fingerprint instead (salted with SESSION_SECRET, which is guaranteed
    // present here — the handler returns early above if it is unset). The
    // digest is one-way; the secret is never emitted. Still correlatable
    // per-user for diagnostics, without exposing the email/UPN.
    const upnFingerprint = createHash('sha256')
      .update(`${process.env.SESSION_SECRET}:${claims.upn}`)
      .digest('hex')
      .slice(0, 12);
    console.log('[auth/callback] session encoded for upn#', logSafe(upnFingerprint), '— cookie length', cookieValue.length);
    // Additive + non-breaking: capture the user's ARM token for per-user RBAC.
    // Never await-throws into the login path (the helper swallows all errors).
    await captureUserArmToken(client, account, claims.oid);
    // Additive + non-breaking: capture the user's SQL token for "user's
    // identity" data-access mode on SQL analytics endpoints (F10). Same
    // best-effort contract — neither gate blocks the login flow.
    await captureUserSqlToken(client, account, claims.oid);
    // Additive + non-breaking + OPT-IN: capture the user's Power BI delegated
    // token ONLY when the operator has opted into the remote Power BI MCP
    // (LOOM_POWERBI_MCP_CLIENT_ID set). No-op otherwise — the Azure-native
    // semantic-model / report authoring path stays the day-one default. Same
    // best-effort contract — neither gate blocks the login flow.
    await captureUserPbiToken(client, account, claims.oid);
    // Additive + non-breaking + OPT-IN: generalize the Power BI capture to every
    // ENABLED remote Microsoft MCP server that uses Entra OBO (AI Foundry / Graph
    // / M365 / Teams / OneDrive-SharePoint / Sentinel / Admin Center / Dataverse).
    // No-op unless an admin has opted one in (each is endpoint/scope/toggle gated
    // + reuses the shared Loom confidential client). Microsoft Learn (the sole
    // default-on server) needs no token. Same best-effort contract — a per-server
    // consent failure surfaces as that server's honest admin gate, never blocks
    // login, and never reaches a Fabric/Power BI host on the default path.
    await captureUserMsRemoteMcpTokens(client, account, claims.oid);
    // Success: issue the session cookie, clear the now-consumed authflow cookie,
    // AND stamp the durable, identity-free `loom_seen` hint so a LATER session
    // lapse reauth keeps this returning user on the seamless SSO path (rather
    // than the /welcome landing surface reserved for never-authenticated
    // visitors). Carries no identity — just "has signed in before".
    //
    // #3334 — the breaker stamp records `session_issued` plus the MEASURED byte
    // length of the Set-Cookie header emitted here. It deliberately does NOT
    // clear the attempt counter: on 2026-08-13 this exact branch ran, and
    // logged, successfully on EVERY hop of an infinite loop, because the browser
    // discarded the over-length cookie. Clearing here would blind the breaker to
    // the one loop that actually happened. The counter is cleared at
    // /auth/sign-in when a LIVE session is observed — i.e. when the browser has
    // demonstrably kept it — and at /auth/sign-out and /auth/reset.
    //
    // setSessionCookieHeader() renders the identical string htmlRedirect emits,
    // so the length is the real header length (name + value + attributes), which
    // is the quantity RFC 6265's 4096-byte cap applies to.
    return htmlRedirect('/', cookieValue, [
      ...clearAuthflow,
      returningUserCookieHeader(),
      ...stamp('session_issued', setSessionCookieHeader(cookieValue).length),
    ]);
  } catch (e) {
    // Error hygiene (rel-T12): keep the raw AAD/exchange detail on the SERVER only.
    // Do NOT reflect it into the browser URL — a generic `exchange_failed` code is
    // enough for the user; the detail lives in console.error for operators.
    const msg = (e as Error).message ?? 'unknown';
    console.error('[auth/callback] exception:', logSafe(msg));
    return htmlRedirect(`/?auth_error=exchange_failed`, undefined, [...clearAuthflow, ...stamp('exchange_failed')]);
  }
}
