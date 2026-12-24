/** Who may select an AI Foundry account other than the deployment's default one. */
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyUnlessDeploymentResource } from '@/lib/api/deployment-resource';

/**
 * Null when `accountId` is in the deployment inventory or the caller is a
 * tenant admin, else the refusal. Work without a request session is judged on
 * the inventory alone.
 */
export async function foundryAccountRefusal(accountId: string): Promise<{ status: number; message: string } | null> {
  let session: SessionPayload | null = null;
  try { session = getSession(); } catch { /* not in a request */ }
  if (!requireTenantAdmin(session)) return null;
  const foreign = await denyUnlessDeploymentResource(accountId);
  if (!foreign) return null;
  const { error, code } = (await foreign.json()) as { error: string; code: string };
  return {
    status: foreign.status,
    message: code === 'not_deployment_resource'
      ? 'This AI Foundry account is not part of this deployment. Only a tenant admin can use it.'
      : error,
  };
}
