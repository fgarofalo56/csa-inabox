'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Badge, Body1, Button, Caption1, Dropdown, Field, Input, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle, Option, Spinner, Subtitle2,
  Switch, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens,
} from '@fluentui/react-components';
import { Delete20Regular, PersonAdd20Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import type { CostCenterDoc } from '@/lib/api-gateway/cost-centers/types';
import { call, getCenter, listCenters, type RevokeData } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, minWidth: 0 },
  card: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  row: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'end', flexWrap: 'wrap', minWidth: 0 },
  badges: { display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0 },
  tableWrap: { overflowX: 'auto', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
});

export function CostCenterDetail({ id }: { id: string }) {
  const s = useStyles();
  const [cc, setCc] = useState<CostCenterDoc | null>(null);
  const [isDefault, setIsDefault] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [notice, setNotice] = useState<{ intent: 'success' | 'warning' | 'error'; text: string } | undefined>();
  const [name, setName] = useState('');
  const [mid, setMid] = useState('');
  const [mtype, setMtype] = useState<'user' | 'group'>('user');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [one, all] = await Promise.all([getCenter(id), listCenters()]);
    if (!one.ok || !one.data) { setLoadError(one.error ?? 'Cost center not found.'); return; }
    setCc(one.data.costCenter);
    setName(one.data.costCenter.name);
    setIsDefault(all.data?.defaultCostCenterId === id);
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  if (loadError) return <MessageBar intent="error"><MessageBarBody>{loadError}</MessageBarBody></MessageBar>;
  if (!cc) return <Spinner label="Loading cost center" />;
  const enc = encodeURIComponent(id);

  async function run(fn: () => Promise<void>) { setBusy(true); try { await fn(); } finally { setBusy(false); } }
  const saveName = () => run(async () => {
    const r = await call<{ costCenter: CostCenterDoc }>(`/${enc}`, { method: 'PUT', body: { name } });
    if (r.ok && r.data) { setCc(r.data.costCenter); setNotice({ intent: 'success', text: 'Saved.' }); } else setNotice({ intent: 'error', text: r.error ?? 'Could not save.' });
  });
  const toggleKeys = (keysAllowed: boolean) => run(async () => {
    const r = await call<{ costCenter: CostCenterDoc }>(`/${enc}`, { method: 'PUT', body: { keysAllowed } });
    if (r.ok && r.data) setCc(r.data.costCenter); else setNotice({ intent: 'error', text: r.error ?? 'Could not save.' });
  });
  const makeDefault = () => run(async () => {
    const r = await call('', { method: 'PUT', body: { defaultCostCenterId: id } });
    if (r.ok) { setIsDefault(true); setNotice({ intent: 'success', text: 'This is now the tenant default cost center.' }); } else setNotice({ intent: 'error', text: r.error ?? 'Could not set the default.' });
  });
  const addMember = () => run(async () => {
    const r = await call<{ costCenter: CostCenterDoc }>(`/${enc}/members`, { method: 'POST', body: { id: mid.trim(), type: mtype } });
    if (r.ok && r.data) { setCc(r.data.costCenter); setMid(''); setNotice(undefined); } else setNotice({ intent: 'error', text: r.error ?? 'Could not add the member.' });
  });
  const removeMember = (principalId: string) => run(async () => {
    const r = await call<RevokeData>(`/${enc}/members?principalId=${encodeURIComponent(principalId)}`, { method: 'DELETE' });
    if (!r.ok || !r.data) { setNotice({ intent: 'error', text: r.error ?? 'Could not remove the member.' }); return; }
    setCc(r.data.costCenter);
    const v = r.data.revoke;
    setNotice(v.pending > 0
      ? { intent: 'warning', text: `Member removed. ${v.revoked} grant${v.revoked === 1 ? '' : 's'} revoked; ${v.pending} wait on a lock (Recheck pending).` }
      : { intent: 'success', text: v.grantsAvailable ? `Member removed. ${v.revoked} grant${v.revoked === 1 ? '' : 's'} revoked.` : 'Member removed. No grants depend on this cost center yet.' });
  });
  const recheck = () => run(async () => {
    const r = await call<{ costCenter: CostCenterDoc; stillPending: number }>(`/${enc}/recheck`, { method: 'POST' });
    if (r.ok && r.data) { setCc(r.data.costCenter); setNotice({ intent: r.data.stillPending > 0 ? 'warning' : 'success', text: r.data.stillPending > 0 ? `${r.data.stillPending} still waiting on a lock.` : 'All pending revokes are done.' }); } else setNotice({ intent: 'error', text: r.error ?? 'Recheck failed.' });
  });
  const remove = () => run(async () => {
    const r = await call(`/${enc}`, { method: 'DELETE' });
    if (r.ok) window.location.assign('/admin/api-gateway/cost-centers'); else setNotice({ intent: 'error', text: r.error ?? 'Could not delete.' });
  });

  return (
    <div className={s.root}>
      <div className={s.badges}>
        <Subtitle2>{cc.name}</Subtitle2>
        <Badge appearance="outline">Code {cc.code}</Badge>
        {isDefault ? <Badge appearance="tint" color="brand">Tenant default</Badge> : null}
        {cc.builtIn ? <Badge appearance="outline">Built in</Badge> : null}
        {cc.workspaceId ? <Badge appearance="tint" color="informative">Workspace</Badge> : null}
      </div>
      {notice ? <MessageBar intent={notice.intent}><MessageBarBody>{notice.text}</MessageBarBody></MessageBar> : null}
      {cc.recheckPending.length > 0 ? (
        <MessageBar intent="warning">
          <MessageBarBody>
            <MessageBarTitle>Recheck pending</MessageBarTitle>
            {cc.recheckPending.length} removed member{cc.recheckPending.length === 1 ? ' still has' : 's still have'} grants waiting to be revoked.
          </MessageBarBody>
          <MessageBarActions><Button disabled={busy} onClick={() => void recheck()}>Check grants again</Button></MessageBarActions>
        </MessageBar>
      ) : null}

      <div className={s.card}>
        <Subtitle2>Settings</Subtitle2>
        <div className={s.row}>
          <Field label="Name"><Input value={name} onChange={(_, d) => setName(d.value)} /></Field>
          <Button disabled={busy || !name.trim() || name === cc.name} onClick={() => void saveName()}>Save name</Button>
          {isDefault ? null : <Button disabled={busy} onClick={() => void makeDefault()}>Make tenant default</Button>}
        </div>
        <Switch checked={cc.keysAllowed} disabled={busy} onChange={(_, d) => void toggleKeys(d.checked)} label="Allow API keys to charge this cost center" />
        <Caption1 className={s.muted}>
          Owners: {cc.owners.length === 0 ? 'none' : cc.owners.map((o) => o.displayName ?? o.id).join(', ')}
        </Caption1>
      </div>

      <div className={s.card}>
        <Subtitle2>Members</Subtitle2>
        <Caption1 className={s.muted}>{isDefault ? 'This is the tenant default, so everyone can charge it. Members here are listed for completeness.' : 'Members, and members of listed groups, may charge this cost center.'}</Caption1>
        <div className={s.row}>
          <Field label="Entra object id"><Input value={mid} onChange={(_, d) => setMid(d.value)} placeholder="User or group object id" /></Field>
          <Field label="Type">
            <Dropdown value={mtype === 'user' ? 'User' : 'Group'} selectedOptions={[mtype]} onOptionSelect={(_, d) => setMtype(d.optionValue === 'group' ? 'group' : 'user')}>
              <Option value="user">User</Option>
              <Option value="group">Group</Option>
            </Dropdown>
          </Field>
          <Button icon={<PersonAdd20Regular />} disabled={busy || !mid.trim()} onClick={() => void addMember()}>Add member</Button>
        </div>
        {cc.members.length === 0 ? (
          <EmptyState title="No members listed" body="Add a user or a group by Entra object id. Nobody is listed on this cost center yet." />
        ) : (
          <div className={s.tableWrap}>
            <Table aria-label="Members">
              <TableHeader><TableRow><TableHeaderCell>Principal</TableHeaderCell><TableHeaderCell>Type</TableHeaderCell><TableHeaderCell /></TableRow></TableHeader>
              <TableBody>
                {cc.members.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell>{m.displayName ?? m.id}</TableCell>
                    <TableCell>{m.type === 'group' ? 'Group' : 'User'}</TableCell>
                    <TableCell><Button size="small" icon={<Delete20Regular />} disabled={busy} onClick={() => void removeMember(m.id)} aria-label={`Remove ${m.displayName ?? m.id}`}>Remove</Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <div className={s.card}>
        <Subtitle2>Delete</Subtitle2>
        <Body1>Deleting is refused while this is the built-in center, the tenant default, has grants, or belongs to a workspace that still exists.</Body1>
        <div><Button disabled={busy} onClick={() => void remove()} icon={<Delete20Regular />}>Delete cost center</Button></div>
      </div>
    </div>
  );
}
