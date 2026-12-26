/**
 * Power Platform AUTH + TRANSPORT — the single dual-identity chokepoint shared
 * by `powerplatform-client.ts` and `copilot-studio-client.ts`.
 *
 * WHY THIS MODULE EXISTS (two reasons, both structural).
 *
 * 1. THE POLICY MUST BE IDENTICAL IN BOTH CLIENTS. They call the same three
 *    surfaces (BAP admin, Power Apps / Flow management, Dataverse Web API) with
 *    the same principals, and they had already drifted once — badly: each read a
 *    DIFFERENT env var for the BAP host, and only one of them was wired by
 *    bicep, so the entire Copilot Studio family was silently pinned to the
 *    Commercial host in every sovereign boundary. Two copies of an auth policy
 *    is the same defect waiting to happen again, so there is now exactly one.
 *
 * 2. NEITHER IDENTITY ALONE CAN SERVE THESE CLIENTS.
 *
 *    - Only a LICENSED USER can author Power Automate flows: "APIs related to
 *      Flow are supported for service principal authentication in situations
 *      where a license isn't required, as it isn't possible to assign licenses
 *      to service principal identities in Microsoft Entra ID."
 *      (learn.microsoft.com/power-platform/admin/powerplatform-api-create-service-principal
 *       #limitations-of-service-principals). And a UAMI-issued token is never a
 *      valid Dataverse Application User — which is what every Copilot Studio
 *      agent / topic / action / knowledge source is stored as.
 *    - Only the registered MANAGEMENT APPLICATION can use the BAP *admin* scope
 *      (`/scopes/admin/...`). An ordinary signed-in user is not a Power Platform
 *      administrator, so a user token 403s there while the SP succeeds.
 *
 *    A "user token first, SP only when no user token could be MINTED" design
 *    therefore REGRESSES the admin control plane: once a user token mints
 *    successfully, every admin listing 403s and the SP is never tried. That is
 *    the difference between "Power Platform works" and "the environment list is
 *    empty" — the reported symptom.
 *
 *    So: try the user, and on 401/403 RETRY the same request as the service
 *    principal. Both legs are pre-existing behaviors, so this can only ever turn
 *    a failure into a success:
 *      - no signed-in user / kill switch / mint failure -> SP only (prior path);
 *      - user allowed                                   -> user (correct licensing + RBAC);
 *      - user denied, SP allowed                        -> SP (prior path).
 *
 *    The bodies sent are always JSON strings, so re-issuing the request is safe.
 *    Kill switch: LOOM_POWERPLATFORM_USER_PASSTHROUGH=false -> pure SP behavior.
 *
 * Azure-native throughout; no Fabric / Power BI dependency (no-fabric-dependency.md).
 */

import { OWN_ACCOUNT_NO_TOKEN, powerPlatformLoomToken } from '@/lib/auth/service-token';
import { fetchWithTimeout } from '@/lib/azure/fetch-with-timeout';
import {
  ChainedTokenCredential, DefaultAzureCredential, ManagedIdentityCredential,
  ClientSecretCredential, type TokenCredential,
} from '@azure/identity';
import { AcaManagedIdentityCredential } from '@/lib/azure/aca-managed-identity';
import { powerPlatformEndpoints, assertPowerPlatformAvailable } from '@/lib/azure/cloud-endpoints';
import { logSafe, logSafeError } from '@/lib/util/log-safe';
import { ownAccountOnly } from '@/lib/auth/own-account';
import { isAbsoluteHttpUrl, resolveSameOriginUrl } from '@/lib/util/same-origin-url';

// ---------------------------------------------------------------------------
// Cloud-aware endpoint accessors (single source of truth)
// ---------------------------------------------------------------------------
//
// These were module-level `process.env` reads in each client that only
// understood the Commercial hosts unless an operator set every var by hand.
// Lazily evaluated (functions, not consts) so a runtime env change and unit
// tests both take effect.

export function bapBase(): string { return powerPlatformEndpoints().bapBase; }
export function bapScope(): string { return powerPlatformEndpoints().bapScope; }
export function powerAppsScope(): string { return powerPlatformEndpoints().powerAppsScope; }
export function flowScope(): string { return powerPlatformEndpoints().flowScope; }

/** Throws an honest, named remediation when this cloud has no known host. */
export function powerAppsBase(): string {
  assertPowerPlatformAvailable('powerapps');
  return powerPlatformEndpoints().powerAppsBase as string;
}
export function flowBase(): string {
  assertPowerPlatformAvailable('flow');
  return powerPlatformEndpoints().flowBase as string;
}

/**
 * Resolve a Power Platform request target — a PATH or an absolute URL — against
 * `base`, PINNED to `base`'s origin (advisory GHSA-4gvx-9p49-p43g).
 *
 * It lives in the transport chokepoint rather than in either client for the same
 * structural reason the rest of this module does: two copies of a host policy
 * have already drifted here once, and a boundary decision is a host policy.
 *
 * THE ABSOLUTE BRANCH IS REQUIRED AND IS THE HAZARD. A lifecycle poll follows
 * the server's `Operation-Location` / `Location` RESPONSE HEADER, which is a
 * whole URL rather than a path — a channel the SERVER chooses, exactly like the
 * `nextLink` body field the advisory names. `powerPlatformFetch` attaches a BAP
 * (or Power Apps / Flow) token to whatever this returns, so an absolute value
 * that cannot be shown to be on `base`'s origin throws instead of being fetched.
 *
 * `base` is passed IN — `bapBase()`, `powerAppsBase()`, `flowBase()` — so this
 * is boundary-correct by construction and never compares against a literal.
 */
export function ppRequestUrl(target: string, base: string, credentialLabel = 'a credential'): string {
  const t = target ?? '';
  const rel = isAbsoluteHttpUrl(t) || t.startsWith('/') ? t : `/${t}`;
  return resolveSameOriginUrl(rel, base, credentialLabel);
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

// UAMI credential — used for BAP / Power Apps / Flow control-plane calls.
const uamiClientId = process.env.LOOM_UAMI_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const uamiCredential: TokenCredential = uamiClientId
  ? new ChainedTokenCredential(
    new AcaManagedIdentityCredential(),
    new ManagedIdentityCredential({ clientId: uamiClientId }),
    new DefaultAzureCredential(),
  )
  : new DefaultAzureCredential();

// Dataverse credential — UAMIs aren't valid Dataverse Application Users
// (Microsoft platform restriction), so we use a confidential SP for any
// `<org>.crm.dynamics.com/.default` scope. The SP must be registered as a
// Dataverse Application User (System Administrator) on every env Loom reads —
// which the day-one bootstrap does for the MSAL Web App SP
// (scripts/csa-loom/dataverse-add-appuser.sh, run from the post-deploy
// workflow). So by DEFAULT we reuse that SAME MSAL app + secret here (no gate,
// works day-one): LOOM_DATAVERSE_CLIENT_ID/_SECRET are honored when set (a
// dedicated Dataverse app), otherwise we fall back to LOOM_MSAL_CLIENT_ID /
// LOOM_MSAL_CLIENT_SECRET (the registered app-user).
//
// Sharing this resolution is itself a bug fix: copilot-studio-client used to
// read ONLY the dedicated LOOM_DATAVERSE_* pair, so any estate that set just the
// MSAL vars left it with NO Dataverse credential and every Copilot Studio call
// fell through to the UAMI — which Dataverse rejects.
// See docs/fiab/dataverse-app-user.md.
const dataverseClientId =
  process.env.LOOM_DATAVERSE_CLIENT_ID || process.env.LOOM_MSAL_CLIENT_ID || process.env.AZURE_CLIENT_ID;
const dataverseClientSecret =
  process.env.LOOM_DATAVERSE_CLIENT_SECRET || process.env.LOOM_MSAL_CLIENT_SECRET || process.env.AZURE_CLIENT_SECRET;
const dataverseTenantId = process.env.LOOM_DATAVERSE_TENANT_ID || process.env.AZURE_TENANT_ID;
const dataverseCredential: TokenCredential | null =
  (dataverseClientId && dataverseClientSecret && dataverseTenantId)
    ? new ClientSecretCredential(dataverseTenantId, dataverseClientId, dataverseClientSecret)
    : null;

/** True for a `<org>.crm[N].dynamics.com/.default` (Dataverse Web API) scope. */
export function isDataverseScope(scope: string): boolean {
  return /\.crm[0-9]*\.dynamics\.com\/\.default$/.test(scope);
}

// ---------------------------------------------------------------------------
// Dual-identity transport
// ---------------------------------------------------------------------------

/** Which identity produced the token an outbound call actually used. */
export type PpCallIdentity = 'user' | 'sp';

/**
 * WHICH identities actually reached the wire — THREE states, because the
 * transport genuinely has three and a boolean can only carry two (#4137).
 *
 *  - `false`   No delegated user token existed (no session / kill switch / mint
 *              refused), so the SP was the only identity used. Unchanged.
 *  - `true`    The user was issued and REFUSED, and the SP was then issued.
 *              "Both identities were refused" is a true sentence here.
 *  - `{ spMintFailed }`
 *              The user was issued and refused, and then the SP token COULD NOT
 *              BE MINTED — so the service principal never made a request and
 *              received no denial.
 *  - `{ ownAccountOnly }`
 *              The user was refused, and the call may only use the user's own
 *              account (`lib/auth/own-account`), so the SP was not asked.
 *
 * The third state is the defect this type exists to make unrepresentable-as-`true`.
 * `powerPlatformFetch` returned `triedUser: true` on the no-SP-token path and
 * `ppAuthHint` rendered "Both identities were refused: your signed-in account,
 * then the service principal", followed by a paragraph of SP remediation — all
 * of it directed at a principal that never made a request, for a denial it never
 * received. That is `deploy-integrity.md` R7 exactly: a failed ACQUISITION
 * rendered as a measured NEGATIVE RESULT, the same shape as #4127 and as the
 * `2>/dev/null` that turned "I could not reach the registry" into "the tag does
 * not exist".
 *
 * WHY THE FIELD IS STILL CALLED `triedUser`, AND `ppAuthHint` STILL TAKES TWO
 * ARGUMENTS. `powerplatform-client.ts` destructures this value and forwards it
 * to `ppAuthHint` without inspecting it, at two call sites, and
 * `__tests__/powerplatform-lifecycle.test.ts` pins `ppAuthHint` at arity 2.
 * Widening the TYPE keeps both true while making the third state sayable;
 * renaming the field would touch files outside this change for no behavioural
 * gain. The name is now narrower than the type — that is a documented wart, not
 * an accident.
 */
export type PpUserAttempt = boolean | { readonly spMintFailed: string } | { readonly ownAccountOnly: true };

/** True when the SP leg was skipped because no SP token could be minted. */
export function ppSpWasNotAttempted(a: PpUserAttempt): a is { readonly spMintFailed: string } {
  return typeof a === 'object' && a !== null && 'spMintFailed' in a && typeof a.spMintFailed === 'string';
}

/** What to do when Power Platform refuses the caller's own account. */
export const OWN_ACCOUNT_REFUSED =
  'Loom did this with your own account, and Power Platform refused it. Ask an administrator of this '
  + 'environment for a role that allows it (and a Power Platform licence if you have none), or ask a Loom tenant admin.';

export interface PpFetchResult {
  res: Response;
  /** The identity whose token produced `res`. */
  identity: PpCallIdentity;
  /**
   * Whether a delegated USER token was attempted at all — and, when it was,
   * whether the SERVICE PRINCIPAL actually reached the wire afterwards. See
   * {@link PpUserAttempt}.
   *
   * This — NOT `identity` — is the right discriminator for remediation copy:
   * after a retry `identity` is 'sp', so keying off it would report an SP-only
   * denial even though the signed-in user was refused first, sending the
   * operator to fix the wrong grant.
   */
  triedUser: PpUserAttempt;
}

export interface PpFetchOptions {
  /**
   * Wrap a token-acquisition failure in the CALLER's error type, so
   * `PowerPlatformError` / `CopilotStudioError` semantics (and the BFF routes'
   * `instanceof` status mapping) are preserved exactly.
   */
  tokenError: (message: string, status?: number) => Error;
}

/**
 * WHICH service principal a scope's token is minted by. Three states, because
 * the code genuinely has three — and the remediation copy differs in ALL of
 * them (#3688):
 *
 *  - `dataverse-app`  Dataverse scope AND a confidential SP is configured. The
 *                     Dataverse app registration is the principal on the wire;
 *                     it is the one that must be an Application User.
 *  - `console-uami`   Control-plane scope (BAP / Power Apps / Flow). The Console
 *                     UAMI is the principal; the allow group + management-app
 *                     registration are what govern it.
 *  - `uami-no-dataverse-cred`
 *                     Dataverse scope but NO confidential SP configured, so the
 *                     call falls through to the UAMI — which Microsoft never
 *                     accepts as a Dataverse Application User, under ANY grant.
 *                     This state is UNFIXABLE by granting anything to the UAMI,
 *                     and saying "add the Console UAMI SP …" here (as this
 *                     module did) sends the operator to do exactly that.
 */
export type PpSpPrincipal = 'dataverse-app' | 'console-uami' | 'uami-no-dataverse-cred';

/**
 * The SINGLE credential-selection expression.
 *
 * `getPowerPlatformSpToken` (what goes on the wire) and `ppAuthHint` (what the
 * operator is told) both read THIS — they are not two copies of one policy.
 * That is the whole point under deploy-integrity R7: a hint that re-derives the
 * principal from its own regex on the scope string is a second policy, and it
 * silently disagrees with the transport the moment the Dataverse SP is absent.
 */
function spCredentialFor(scope: string): { cred: TokenCredential; principal: PpSpPrincipal } {
  if (isDataverseScope(scope)) {
    return dataverseCredential
      ? { cred: dataverseCredential, principal: 'dataverse-app' }
      : { cred: uamiCredential, principal: 'uami-no-dataverse-cred' };
  }
  return { cred: uamiCredential, principal: 'console-uami' };
}

/** The principal that WILL mint (or did mint) the SP token for `scope`. */
export function ppSpPrincipalForScope(scope: string): PpSpPrincipal {
  return spCredentialFor(scope).principal;
}

/**
 * Acquire the SERVICE-PRINCIPAL bearer token for a Power Platform REST call.
 *
 * Dataverse-scoped tokens go through the confidential SP when configured;
 * everything else uses the Console UAMI. Falling back to the UAMI for a
 * Dataverse scope surfaces a 403 with "user is not a member of the
 * organization" — which is actionable, unlike a silent empty result.
 */
export async function getPowerPlatformSpToken(scope: string, opts: PpFetchOptions): Promise<string> {
  return powerPlatformLoomToken(scope, {
    credential: spCredentialFor(scope).cred,
    error: (message, status) => (status === 401 ? opts.tokenError(message) : opts.tokenError(message, status)),
  });
}

/**
 * The reason an SP token could not be minted, in a form safe to put in
 * operator-facing copy (#4137).
 *
 * BOUNDED AND FLATTENED, not redacted. The value is an Entra failure — an
 * AADSTS code, a "tenant not found", a socket error — and the whole point of
 * surfacing it is that it names the real cause. It never carries a secret: the
 * credential classes throw on the value, they do not echo it. `logSafe` strips
 * CR/LF (so a message cannot forge structure in a log or break a MessageBar) and
 * caps the length; 300 chars keeps a full AADSTS line including its correlation
 * id.
 *
 * Never empty: an error with no message still yields something a human can act
 * on, because "" would put us straight back into asserting a cause we do not
 * have.
 */
function ppMintFailureReason(e: unknown): string {
  const raw =
    (e instanceof Error && e.message) ||
    (typeof e === 'string' ? e : '') ||
    (typeof (e as any)?.message === 'string' ? (e as any).message : '');
  return logSafe(raw, 300) || 'the credential threw without a message';
}

function withBearer(init: RequestInit, token: string): RequestInit {
  return {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
  };
}

/**
 * Issue a Power Platform / Dataverse REST call under DUAL IDENTITY. See the
 * file header for why both principals are required and why the retry (rather
 * than a mint-only fallback) is the correct shape.
 */
export async function powerPlatformFetch(
  url: string,
  scope: string,
  init: RequestInit,
  opts: PpFetchOptions,
): Promise<PpFetchResult> {
  const { tryUserTokenForPowerPlatform } = await import('@/lib/auth/obo');
  const userToken = await tryUserTokenForPowerPlatform(scope);
  if (userToken) {
    const res = await fetchWithTimeout(url, withBearer(init, userToken));
    if (res.status !== 401 && res.status !== 403) return { res, identity: 'user', triedUser: true };
    if (ownAccountOnly()) return { res, identity: 'user', triedUser: { ownAccountOnly: true } };
    // The delegated identity is not authorized for this surface — retry as the
    // service principal before surfacing the denial.
    //
    // #4137 — THE CATCH IS NO LONGER BARE. It discarded the reason entirely
    // (bad secret, expired credential, wrong tenant, network, missing env var),
    // which is the discarded-stderr failure mode expressed in TypeScript: the
    // operator simultaneously got a confident wrong remediation AND lost the one
    // piece of information that would have told them the truth.
    let spToken: string | null = null;
    let spMintFailed = '';
    try {
      spToken = await getPowerPlatformSpToken(scope, opts);
    } catch (e: unknown) {
      spToken = null;
      spMintFailed = ppMintFailureReason(e);
      // Logged in full as well as surfaced in truncated form: the hint has a
      // length budget, the log does not.
      console.warn(
        `[power-platform] the service principal was NOT attempted for ${logSafe(scope, 160)}: its token could not be ` +
          `minted — ${logSafeError(e)}`,
      );
    }
    // SP NEVER ON THE WIRE. The caller is told that, rather than being told the
    // SP was refused.
    if (!spToken) return { res, identity: 'user', triedUser: { spMintFailed } };
    return { res: await fetchWithTimeout(url, withBearer(init, spToken)), identity: 'sp', triedUser: true };
  }
  if (ownAccountOnly()) throw opts.tokenError(OWN_ACCOUNT_NO_TOKEN, 403);
  return {
    res: await fetchWithTimeout(url, withBearer(init, await getPowerPlatformSpToken(scope, opts))),
    identity: 'sp',
    triedUser: false,
  };
}

/**
 * Remediation copy for a 401/403, naming the principal(s) ACTUALLY refused.
 *
 * `triedUser` comes straight from {@link PpFetchResult}; `scope` is the scope
 * the call was issued under, and it is what makes the SP half of the sentence
 * true. Before #3688 this function took only `triedUser`, so every message
 * named "the Console UAMI SP" — including on Dataverse calls, where the UAMI is
 * NOT the principal on the wire whenever a Dataverse SP is configured. An
 * operator following that copy granted the wrong application, the error did not
 * change, and nothing told them they had gone the wrong way.
 *
 * The SP half is derived from {@link ppSpPrincipalForScope}, i.e. from the same
 * expression the transport mints with — so the HELPER cannot disagree with the
 * transport for a given scope.
 *
 * That is NOT the whole invariant, and reading it as such is how the second
 * call site shipped unguarded. This function is only as truthful as the `scope`
 * its CALLER hands it: pass a control-plane literal on a Dataverse call and the
 * copy names the Console UAMI again — #3688's exact defect, with every
 * helper-level test still green. So each call site must pass the scope it
 * actually issued the request under, and is pinned doing so, against the
 * credential observed on the wire, in
 * `__tests__/power-platform-auth-principal.test.ts` ("the CALL SITES carry the
 * principal, not just the helper").
 */
export function ppAuthHint(triedUser: PpUserAttempt, scope: string): string {
  if (typeof triedUser === 'object' && 'ownAccountOnly' in triedUser) return OWN_ACCOUNT_REFUSED;
  const principal = ppSpPrincipalForScope(scope);
  // #4137 — THREE STATES, BECAUSE THE TRANSPORT HAS THREE. The middle one used
  // to be folded into "both refused" and it is the one that was untrue: when
  // `getPowerPlatformSpToken` throws, the SP request is never issued, so the
  // service principal was not refused — it was never on the wire. Saying so is
  // R7's whole content, and it also changes what the operator should DO: no
  // Dataverse Application User grant and no allow-group membership can fix a
  // token that could not be minted.
  const userHalf = ppSpWasNotAttempted(triedUser)
    ? 'Your signed-in account was refused. The service principal was NOT attempted — its token could not be '
      // The reason is never rendered as an empty parenthesis: an unexplained
      // "could not be acquired" is the same R7 hole one level smaller.
      + `acquired (${logSafe(triedUser.spMintFailed, 300) || 'the credential threw without a message'}), `
      + 'so it issued no request and received no denial. '
      + 'Fix the credential first (client id / secret / tenant for the principal named below); the grants '
      + 'described after that cannot take effect until a token can be minted. '
    : triedUser
      ? 'Both identities were refused: your signed-in account, then the service principal. '
        + 'Confirm your account has a Power Platform licence and a role on this environment. '
      : '';

  switch (principal) {
    case 'dataverse-app':
      return userHalf
        + 'This Dataverse call was made by the Dataverse application registration '
        + '(LOOM_DATAVERSE_CLIENT_ID, or LOOM_MSAL_CLIENT_ID when that is unset) — NOT the Console UAMI. '
        + 'Add THAT application as an Application User with the System Administrator role on this '
        + 'environment (Power Platform admin centre -> Environments -> Settings -> Users + permissions -> '
        + 'Application users -> New app user). The "Service principals can use Power Platform APIs" allow '
        + 'group does not govern Dataverse, so adding the Console UAMI there will not change this result.';
    case 'uami-no-dataverse-cred':
      return userHalf
        + 'No Dataverse service principal is configured (LOOM_DATAVERSE_CLIENT_ID/_SECRET, falling back to '
        + 'LOOM_MSAL_CLIENT_ID/_SECRET), so this Dataverse call was made with the Console UAMI — which '
        + 'Microsoft does not accept as a Dataverse Application User under ANY role or allow-group grant. '
        + 'Set that client id/secret pair on the Console and register that application as an Application '
        + 'User with the System Administrator role on this environment. Granting the UAMI will not help.';
    case 'console-uami':
    default:
      return userHalf
        + 'This control-plane call was made by the Console UAMI SP (LOOM_UAMI_CLIENT_ID). Confirm it is '
        + 'added to the "Service principals can use Power Platform APIs" allow group in Power Platform '
        + 'admin centre, is registered as a management application (New-PowerAppManagementApp), and holds '
        + 'the Power Platform Administrator role required for admin-scope operations.';
  }
}
