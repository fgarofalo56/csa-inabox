'use client';

/**
 * What a user who is not a tenant admin sees in place of the index editor: the
 * server's reason. Index my data stays, since it works on their own sources.
 */
import { tokens } from '@fluentui/react-components';
import { Search20Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { IndexMyDataWizard } from '@/lib/components/ai-search/index-my-data-wizard';

export function AiSearchAdminOnly({ reason, open, onOpenChange }: {
  reason: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  return (
    <div style={{ padding: tokens.spacingHorizontalL }}>
      <EmptyState icon={<Search20Regular />} title="Tenant admin access required" body={reason}
        primaryAction={{ label: 'Index my data', onClick: () => onOpenChange(true) }} />
      <IndexMyDataWizard open={open} onOpenChange={onOpenChange} />
    </div>
  );
}
