'use client';

/** The people and Entra groups who approve a promotion, picked from the directory. */
import {
  Button, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, Text, tokens,
} from '@fluentui/react-components';
import { Delete20Regular } from '@fluentui/react-icons';
import { OwnerPeoplePicker } from '@/lib/dataproducts/owner-picker';
import { EntraGroupPicker } from '@/lib/components/admin/entra-group-picker';

export interface Approver { id: string; type: 'user' | 'group'; displayName: string }

export function ApproversField({ approvers, onChange }: {
  approvers: Approver[]; onChange: (approvers: Approver[]) => void;
}) {
  const add = (a: Approver) => { if (!approvers.some((x) => x.id === a.id)) onChange([...approvers, a]); };
  return (
    <>
      <Text weight="semibold">Approvers (users or Entra groups)</Text>
      <Table aria-label="Approvers" size="small">
        <TableHeader><TableRow>
          <TableHeaderCell>Kind</TableHeaderCell>
          <TableHeaderCell>Name</TableHeaderCell>
          <TableHeaderCell style={{ width: 40 }} />
        </TableRow></TableHeader>
        <TableBody>
          {approvers.length === 0 ? (
            <TableRow><TableCell colSpan={3}><Text size={200} style={{ color: tokens.colorNeutralForeground3 }}>No approvers yet. Add a user or group.</Text></TableCell></TableRow>
          ) : approvers.map((a, i) => (
            <TableRow key={a.id}>
              <TableCell>{a.type === 'group' ? 'Group' : 'User'}</TableCell>
              <TableCell title={a.id} style={{ overflowWrap: 'anywhere' }}>{a.displayName || a.id}</TableCell>
              <TableCell><Button appearance="subtle" size="small" icon={<Delete20Regular />} onClick={() => onChange(approvers.filter((x) => x.id !== a.id))} aria-label={`Remove approver ${i + 1}`} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <OwnerPeoplePicker
        label="Add a user" hint="Search your directory by name or UPN, or paste an object id." owners={[]} acceptId
        onChange={(picked) => picked.forEach((p) => add({ id: p.id, type: 'user', displayName: p.displayName }))}
      />
      <EntraGroupPicker
        label="Add a group" value=""
        onChange={(id, displayName) => { if (id) add({ id, type: 'group', displayName: displayName || id }); }}
      />
    </>
  );
}
