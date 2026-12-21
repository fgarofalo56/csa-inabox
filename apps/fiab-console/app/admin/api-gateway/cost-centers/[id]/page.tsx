'use client';

/** /admin/api-gateway/cost-centers/[id] - detail with Members, defaults and deletion (W4-1). */
import { useParams } from 'next/navigation';
import { AdminShell } from '@/lib/components/admin-shell';
import { CostCenterDetail } from '../detail';

export default function CostCenterDetailPage() {
  const params = useParams<{ id: string }>();
  return (
    <AdminShell
      sectionTitle="Cost center"
      learn={{
        title: 'Cost center',
        content: 'Members may charge this cost center. Removing a member revokes the grants that relied on that membership; a revoke that has to wait shows Recheck pending with a Check grants again action.',
        tips: ['The tenant default cost center can be charged by everyone', 'The built-in General center can be renamed but not deleted'],
      }}
    >
      <CostCenterDetail id={decodeURIComponent(params.id)} />
    </AdminShell>
  );
}
