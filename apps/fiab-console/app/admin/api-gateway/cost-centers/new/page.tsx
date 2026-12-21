'use client';

/** /admin/api-gateway/cost-centers/new - a cross-workspace cost center (workspace centers create themselves). */
import { useState } from 'react';
import { Body1, Button, Field, Input, MessageBar, MessageBarBody, Switch, makeStyles, tokens } from '@fluentui/react-components';
import { AdminShell } from '@/lib/components/admin-shell';
import { call } from '../api';
import type { CostCenterDoc } from '@/lib/api-gateway/cost-centers/types';

const useStyles = makeStyles({
  form: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, maxWidth: '520px', minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  actions: { display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
});

export default function NewCostCenterPage() {
  const s = useStyles();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [keysAllowed, setKeysAllowed] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function submit() {
    setBusy(true);
    setError(undefined);
    const r = await call<{ costCenter: CostCenterDoc }>('', { method: 'POST', body: { code: code.trim(), name: name.trim() || undefined, keysAllowed } });
    setBusy(false);
    if (r.ok && r.data) window.location.assign(`/admin/api-gateway/cost-centers/${encodeURIComponent(r.data.costCenter.id)}`);
    else setError(r.error ?? 'Could not create the cost center.');
  }

  return (
    <AdminShell
      sectionTitle="New cost center"
      learn={{ title: 'New cost center', content: 'Use a cross-workspace cost center for a team or project that spans workspaces. The code is permanent; the name can change.', tips: ['Codes are 1 to 64 letters, digits, dots, hyphens or underscores', 'Codes are unique ignoring case'] }}
    >
      <div className={s.form}>
        <Field label="Code" required hint="Permanent. Letters, digits, dots, hyphens and underscores, up to 64.">
          <Input value={code} onChange={(_, d) => setCode(d.value)} maxLength={64} />
        </Field>
        <Field label="Name" hint="Defaults to the code.">
          <Input value={name} onChange={(_, d) => setName(d.value)} />
        </Field>
        <Switch checked={keysAllowed} onChange={(_, d) => setKeysAllowed(d.checked)} label="Allow API keys to charge this cost center" />
        {error ? <MessageBar intent="error"><MessageBarBody>{error}</MessageBarBody></MessageBar> : null}
        <div className={s.actions}>
          <Button appearance="primary" disabled={busy || !code.trim()} onClick={() => void submit()}>Create</Button>
          <Button as="a" href="/admin/api-gateway/cost-centers">Cancel</Button>
        </div>
        <Body1>Members and limits are set on the cost center after it is created.</Body1>
      </div>
    </AdminShell>
  );
}
