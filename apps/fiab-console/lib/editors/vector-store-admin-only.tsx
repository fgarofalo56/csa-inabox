'use client';

/** Main pane of the vector store editor when the server limits vector actions to tenant admins. */
import { makeStyles, tokens } from '@fluentui/react-components';
import { Database24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';

const useStyles = makeStyles({
  pad: { padding: tokens.spacingHorizontalL, minWidth: 0 },
});

export function VectorStoreAdminOnly({ reason, canSave, saving, onSave }: {
  /** The server's own reason, shown as is. */
  reason: string;
  canSave: boolean;
  saving: boolean;
  onSave: () => void;
}) {
  const s = useStyles();
  return (
    <div className={s.pad}>
      <EmptyState
        icon={<Database24Regular />}
        title="Tenant admin access required"
        body={reason}
        primaryAction={canSave ? { label: saving ? 'Saving…' : 'Save spec', onClick: onSave } : undefined}
      />
    </div>
  );
}
