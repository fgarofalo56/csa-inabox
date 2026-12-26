/** Fabric deployment pipelines and Git connections: one account of Loom acts for everyone. */
import type { TenantAdminRefusal } from '@/lib/auth/feature-gate';

export const FABRIC_ALM_ADMIN_ONLY: TenantAdminRefusal = {
  reason: 'Fabric deployment pipelines and Git connections are changed with the account Loom has in Fabric, so only a tenant admin can change them here.',
  remediation: 'Ask a tenant admin, or make the change in Fabric with your own account. Loom deployment pipelines keep working for your own workspaces.',
};
