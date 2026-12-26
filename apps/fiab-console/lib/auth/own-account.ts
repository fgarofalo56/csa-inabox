/**
 * Whose rights a Power Platform, Copilot Studio, Power BI or Fabric call may use.
 *
 * Those clients call the service with the signed-in user's own token, so the
 * service applies the user's own roles. They continue with Loom's identity only
 * for a tenant admin, and inside `asLoom`. Open `asLoom` around the smallest
 * call that needs it: an object that an item the caller can use recorded
 * (`asCaller` with `granted`), a name the deployment set, or work without a
 * session (health checks, schedules). Without a session and outside `asLoom`
 * the clients refuse.
 *
 * Analysis Services has no such token: Loom calls it with its own identity. There
 * the same scope decides (`sharedModelProblem`, `sharedModelReadProblem`).
 *
 * Server-only (imports node:async_hooks).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { requestSession } from '@/lib/azure/endpoint-host-policy';

const store = new AsyncLocalStorage<{ loom: string | null }>();

/** True when the current call must not continue with Loom's identity. */
export function ownAccountOnly(): boolean {
  const scope = store.getStore();
  if (scope) return scope.loom === null;
  const session = requestSession();
  return !session || requireTenantAdmin(session) !== null;
}

/** Run `call` with Loom's identity allowed. `reason` says why it may be, for the reader of the code. */
export const asLoom = <T>(reason: string, call: () => Promise<T>): Promise<T> => store.run({ loom: reason }, call);

/** Run `call` with the caller's own account, or with both identities for a tenant admin or a `granted` caller. */
export function asCaller<T>(session: SessionPayload, call: () => Promise<T>, granted = false): Promise<T> {
  return granted || !requireTenantAdmin(session) ? asLoom('the caller may use this object', call) : store.run({ loom: null }, call);
}

type Handler<R, P, T> = (req: R, ctx: { session: SessionPayload; params: P }) => Promise<T>;

/** A route handler that runs as a whole with the caller's own account, inside `withSession`. */
export const ownAccount = <R, P, T>(handler: Handler<R, P, T>): Handler<R, P, T> =>
  (req, ctx) => asCaller(ctx.session, () => handler(req, ctx));

/** True for the error of a call that stopped because it may only use the caller's own account. */
export const refusedOwnAccount = (e: unknown): boolean =>
  (e as { body?: { ownAccountOnly?: boolean } } | null)?.body?.ownAccountOnly === true;

/** Look up an environment's address, which only Loom's identity can read, inside a call that uses the caller's account. */
export const environmentLookup = <T>(call: () => Promise<T>): Promise<T> => asLoom('address of an environment', call);

/** Why Power BI or Fabric was not called; `signIn` says how the caller signs in, null when the deployment does not use their account. */
export function powerBiOwnAccountText(signIn: string | null, service = 'Power BI'): string {
  if (!requestSession()) return `This work has no signed-in user, and it does not say why it may use Loom's own ${service} account.`;
  return signIn
    ? `${signIn} A Loom tenant admin can also do this for you.`
    : `This deployment calls ${service} with Loom's own identity (LOOM_POWERBI_USER_PASSTHROUGH=false), so only a tenant admin can do this here.`;
}

/** Why the current call may not change the live Analysis Services model, or null. */
export const sharedModelProblem = (): string | null => (ownAccountOnly()
  ? 'Loom writes to the live Analysis Services model with its own identity, so only a tenant admin can change it. Ask a tenant admin to apply the change.'
  : null);

/** `<region>/<server>` of `asazure://<region>.<suffix>/<server>`, in lower case. */
const serverKey = (address: string): string => {
  const parts = address.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/+$/, '').split('/');
  return `${parts[0].split('.')[0]}/${parts[parts.length - 1]}`;
};

/**
 * Why the current call may not read this Analysis Services model, or null. The
 * deployment names one server and model for everyone (LOOM_AAS_SERVER, an address
 * or a name, or LOOM_AAS_SERVER_NAME, a name in LOOM_AAS_REGION; and
 * LOOM_AAS_DATABASE or LOOM_AAS_MODEL). `server` is left out when the call goes to the deployment's server.
 */
export function sharedModelReadProblem(database: string, server?: string): string | null {
  if (!ownAccountOnly()) return null;
  const { LOOM_AAS_DATABASE, LOOM_AAS_MODEL, LOOM_AAS_SERVER, LOOM_AAS_SERVER_NAME, LOOM_AAS_REGION } = process.env;
  const models = [LOOM_AAS_DATABASE, LOOM_AAS_MODEL].map((m) => m?.trim().toLowerCase()).filter(Boolean);
  const servers = [LOOM_AAS_SERVER?.trim(), LOOM_AAS_SERVER_NAME?.trim()]
    .flatMap((s) => (s ? [serverKey(s.includes('/') ? s : `${LOOM_AAS_REGION ?? ''}/${s}`)] : []));
  if (models.includes(database.trim().toLowerCase()) && (server === undefined || servers.includes(serverKey(server)))) return null;
  return `Loom reads Analysis Services with its own identity, so without admin rights you can use only the model that this deployment names (LOOM_AAS_DATABASE), not "${database}". Ask a tenant admin for this one.`;
}
