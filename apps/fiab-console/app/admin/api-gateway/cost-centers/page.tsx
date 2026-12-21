'use client';

/** /admin/api-gateway/cost-centers - the cost centers list (W4-1). One per workspace appears on its own. */
import { AdminShell } from '@/lib/components/admin-shell';
import { CostCentersList } from './list';

export default function CostCentersPage() {
  return (
    <AdminShell
      sectionTitle="Cost centers"
      learn={{
        title: 'Cost centers',
        content: 'A cost center is the unit that API usage and budgets are charged to. Every workspace gets one automatically, named after the workspace, and General is the default everyone can charge. Add cross-workspace centers for teams that span workspaces.',
        tips: [
          'A workspace\'s center is created when the workspace is, with its admins as owners',
          'Removing a member revokes the grants that relied on that membership',
          'Renaming a workspace does not change its cost center code',
        ],
      }}
    >
      <CostCentersList />
    </AdminShell>
  );
}
