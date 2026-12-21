'use client';

/**
 * /admin/api-gateway/pools - one governed URL per vendor and shape over many deployments, with health from
 * per-attempt traces and suggested pools (W7-1, W7-2).
 */
import { AdminShell } from '@/lib/components/admin-shell';
import { PoolsView } from './pools-view';

export default function ApiGatewayPoolsPage() {
  return (
    <AdminShell
      sectionTitle="Model pools"
      learn={{
        title: 'Model pools',
        content: 'A pool serves one model from several deployments behind one gateway URL. Balanced pools spread load and skip a deployment that is throttling; preferential pools use provisioned-throughput deployments first and overflow to pay-as-you-go; linear pools try each deployment in order.',
        tips: [
          'Every member carries the same deployment name',
          'Batch deployments cannot be members',
          'Planning writes nothing; apply runs only against the plan you reviewed',
        ],
        learnMoreHref: 'https://learn.microsoft.com/azure/api-management/backends',
      }}
    >
      <PoolsView />
    </AdminShell>
  );
}
