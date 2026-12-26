/**
 * The one place that gets a token for Fabric, Power BI, OneLake, Power Platform
 * (with Dataverse and Copilot Studio) and Analysis Services.
 *
 * The rule is the one of `own-account.ts`: the signed-in person's own token.
 * Loom's own identity is used only for a tenant admin and inside
 * `asLoom(reason, call)`. Every other call is refused with the reason.
 * Analysis Services has no token of a person here, so Loom's identity reads only
 * the model that the deployment names, and changes one only for a tenant admin.
 *
 * `scripts/ci/check-service-tokens.mjs` fails a direct `getToken` for one of
 * these services anywhere else.
 *
 * Server-only.
 */
import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';
import { uamiArmCredential } from '@/lib/azure/arm-credential';
import { ownAccountOnly, powerBiOwnAccountText, sharedModelProblem, sharedModelReadProblem } from '@/lib/auth/own-account';

type MakeError = (message: string, status: number, body?: unknown) => Error;

interface TokenOptions {
  /** Builds the error of the calling client. */
  error?: MakeError;
  /** Another identity of this deployment, such as its Dataverse application user. */
  credential?: TokenCredential;
  abortSignal?: GetTokenOptions['abortSignal'];
}

const plainError: MakeError = (message, status, body) => Object.assign(new Error(message), { status, body });

let chain: TokenCredential | undefined;

/** A token of Loom's own identity. Only the functions below call this, after their check. */
async function loomToken(scope: string, { error = plainError, credential, abortSignal }: TokenOptions): Promise<AccessToken> {
  const from = credential ?? (chain ??= uamiArmCredential());
  const token = abortSignal ? await from.getToken(scope, { abortSignal }) : await from.getToken(scope);
  if (!token?.token) throw error(`Failed to acquire AAD token for ${scope}`, 401);
  return token;
}

/** Power BI: the person's own token, then Loom's where `own-account.ts` allows it. */
export async function powerBiToken(scope: string, opts: TokenOptions = {}): Promise<string> {
  const error = opts.error ?? plainError;
  const obo = await import('@/lib/auth/obo');
  const personal = obo.userPassthroughEnabled();
  if (personal) {
    const own = await obo.getUserPbiToken(scope);
    if (own.ok) return own.token;
    if (own.error !== 'no_user_token') throw error(obo.oboRemediation(own.error), own.error === 'consent_required' ? 403 : 401);
  }
  if (ownAccountOnly()) {
    throw error(powerBiOwnAccountText(personal ? obo.oboRemediation('no_user_token') : null), 403, { ownAccountOnly: true });
  }
  return (await loomToken(scope, opts)).token;
}

/** Fabric and OneLake: Loom's token where `own-account.ts` allows it, else the person's own. */
export async function fabricToken(scope = 'https://api.fabric.microsoft.com/.default', opts: TokenOptions = {}): Promise<string> {
  if (!ownAccountOnly()) return (await loomToken(scope, opts)).token;
  const obo = await import('@/lib/auth/obo');
  const own = obo.userPassthroughEnabled() ? await obo.getUserDelegatedToken(scope) : null;
  if (own?.ok) return own.token;
  throw (opts.error ?? plainError)(powerBiOwnAccountText(own ? obo.oboRemediation(own.error) : null, 'Fabric'), 403, { ownAccountOnly: true });
}

/** Why Power Platform, Dataverse or Copilot Studio was not called: there is no token of the person. */
export const OWN_ACCOUNT_NO_TOKEN =
  'Loom does this with your own account, and it could not get a Power Platform token for it. Sign out and sign back '
  + 'in, then try again. If that does not help, ask a tenant admin to consent to the delegated Power Platform '
  + 'permissions of the Loom app registration, or to do this for you.';

/** Power Platform and Dataverse with an identity of Loom. The caller tries the person's own token first. */
export async function powerPlatformLoomToken(scope: string, opts: TokenOptions = {}): Promise<string> {
  if (ownAccountOnly()) throw (opts.error ?? plainError)(OWN_ACCOUNT_NO_TOKEN, 403, { ownAccountOnly: true });
  return (await loomToken(scope, opts)).token;
}

/** Dataverse: Loom's application user where `own-account.ts` allows it, else the person's own account. */
export async function dataverseToken(scope: string, opts: TokenOptions = {}): Promise<string> {
  if (ownAccountOnly()) {
    const own = await (await import('@/lib/auth/obo')).tryUserTokenForPowerPlatform(scope);
    if (own) return own;
  }
  return powerPlatformLoomToken(scope, opts);
}

/**
 * What a call does with Analysis Services:
 *   - `write`: change or refresh a model;
 *   - `{ database, server }`: read the model with this name;
 *   - `deployment model`: read the model whose address is only in the deployment's settings.
 */
export type ModelUse = 'write' | 'deployment model' | { database: string; server?: string };

/** Analysis Services, with Loom's identity. */
export async function analysisServicesAccessToken(scope: string, use: ModelUse, opts: TokenOptions = {}): Promise<AccessToken> {
  const problem = use === 'write' ? sharedModelProblem()
    : use === 'deployment model' ? null : sharedModelReadProblem(use.database, use.server);
  if (problem) throw (opts.error ?? plainError)(problem, 403);
  return loomToken(scope, opts);
}

export const analysisServicesToken = async (scope: string, use: ModelUse, opts: TokenOptions = {}): Promise<string> =>
  (await analysisServicesAccessToken(scope, use, opts)).token;
