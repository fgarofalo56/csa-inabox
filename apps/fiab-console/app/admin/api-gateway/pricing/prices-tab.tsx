'use client';

import { useMemo, useState } from 'react';
import {
  Badge, Button, Caption1, Dropdown, Field, Input, MessageBar, MessageBarBody, Option, Spinner, Subtitle2,
  Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens,
} from '@fluentui/react-components';
import { Money24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { pricesInForce } from '@/lib/api-gateway/pricing/in-force';
import { call } from './api';
import { usePricing } from './use-pricing';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, minWidth: 0 },
  card: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
  row: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'end', flexWrap: 'wrap', minWidth: 0 },
  tableWrap: { overflowX: 'auto', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
});

const CLOUD_LABEL: Record<string, string> = { AzureCloud: 'Commercial', AzureUSGovernment: 'Government', AzureDOD: 'DoD' };
const usd = (n: number | null | undefined) => (n === null || n === undefined ? 'No price' : `$${n.toLocaleString(undefined, { maximumFractionDigits: 6 })}`);

export function PricesTab() {
  const s = useStyles();
  const { res, reload } = usePricing();
  const [at, setAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [form, setForm] = useState({ cloud: 'AzureCloud', model: '', deploymentType: 'GlobalStandard', effectiveFrom: new Date().toISOString().slice(0, 10), inputPer1M: '', outputPer1M: '', ptuPerHour: '', sourceId: '' });
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | undefined>();
  const rows = useMemo(() => (res?.data ? pricesInForce(res.data.prices, at) : []), [res, at]);

  if (!res) return <Spinner label="Loading prices" />;
  if (!res.ok || !res.data) return <MessageBar intent="error"><MessageBarBody>{res.error ?? 'Prices are unavailable.'}</MessageBarBody></MessageBar>;
  const provisioned = /provisioned/i.test(form.deploymentType);

  async function record() {
    const num = (v: string) => (v.trim() === '' ? undefined : Number(v));
    const r = await call('/versions', { method: 'POST', body: {
      cloud: form.cloud, model: provisioned ? '*' : form.model, deploymentType: form.deploymentType, effectiveFrom: form.effectiveFrom,
      inputPer1M: num(form.inputPer1M), outputPer1M: num(form.outputPer1M), ptuPerHour: num(form.ptuPerHour), sourceId: form.sourceId || undefined,
    } });
    if (r.ok) { setMsg({ intent: 'success', text: 'Price version recorded.' }); reload(); } else setMsg({ intent: 'error', text: r.error ?? 'Could not record the price.' });
  }

  return (
    <div className={s.root}>
      <div className={s.row}>
        <Field label="Prices in force on"><Input type="date" value={at} onChange={(_, d) => setAt(d.value)} /></Field>
        <Caption1 className={s.muted}>List read {res.data.readDate}, {res.data.currency}. Token prices are per 1 million tokens; provisioned prices are per PTU hour.</Caption1>
      </div>
      {rows.length === 0 ? (
        <EmptyState icon={<Money24Regular />} title="No prices in force on this date" body="Choose a later date, or record a price version below." />
      ) : (
        <div className={s.tableWrap}>
          <Table aria-label="Prices in force">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Model</TableHeaderCell><TableHeaderCell>Deployment type</TableHeaderCell><TableHeaderCell>Cloud</TableHeaderCell>
                <TableHeaderCell>Input</TableHeaderCell><TableHeaderCell>Output</TableHeaderCell><TableHeaderCell>PTU hour</TableHeaderCell>
                <TableHeaderCell>Effective</TableHeaderCell><TableHeaderCell>Source</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{r.model === '*' ? 'Any model' : r.model}</TableCell>
                  <TableCell>{r.deploymentType}</TableCell>
                  <TableCell>{CLOUD_LABEL[r.cloud] ?? r.cloud}</TableCell>
                  <TableCell>{r.billing === 'token' ? usd(r.inputPer1M) : ''}</TableCell>
                  <TableCell>{r.billing === 'token' ? (r.outputPer1M ? usd(r.outputPer1M) : 'No output price') : ''}</TableCell>
                  <TableCell>{r.billing === 'ptu' ? usd(r.ptuPerHour) : ''}</TableCell>
                  <TableCell>{r.effectiveFrom}</TableCell>
                  <TableCell>{r.sourceId}{r.layer === 'admin' ? <> <Badge appearance="tint" color="brand">Recorded</Badge></> : null}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <div className={s.card}>
        <Subtitle2>Record a price version</Subtitle2>
        <Caption1 className={s.muted}>Adds a dated version that wins over the list price. Versions are never edited; to correct one, record a new effective date.</Caption1>
        {msg ? <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar> : null}
        <div className={s.row}>
          <Field label="Cloud">
            <Dropdown value={CLOUD_LABEL[form.cloud]} selectedOptions={[form.cloud]} onOptionSelect={(_, d) => setForm({ ...form, cloud: d.optionValue ?? 'AzureCloud' })}>
              {Object.entries(CLOUD_LABEL).map(([v, l]) => <Option key={v} value={v}>{l}</Option>)}
            </Dropdown>
          </Field>
          <Field label="Deployment type" hint="For example GlobalStandard or ProvisionedManaged"><Input value={form.deploymentType} onChange={(_, d) => setForm({ ...form, deploymentType: d.value })} /></Field>
          {provisioned ? null : <Field label="Model"><Input value={form.model} onChange={(_, d) => setForm({ ...form, model: d.value })} /></Field>}
          <Field label="Effective from"><Input type="date" value={form.effectiveFrom} onChange={(_, d) => setForm({ ...form, effectiveFrom: d.value })} /></Field>
        </div>
        <div className={s.row}>
          {provisioned
            ? <Field label="USD per PTU hour"><Input type="number" value={form.ptuPerHour} onChange={(_, d) => setForm({ ...form, ptuPerHour: d.value })} /></Field>
            : <>
              <Field label="USD per 1M input tokens"><Input type="number" value={form.inputPer1M} onChange={(_, d) => setForm({ ...form, inputPer1M: d.value })} /></Field>
              <Field label="USD per 1M output tokens"><Input type="number" value={form.outputPer1M} onChange={(_, d) => setForm({ ...form, outputPer1M: d.value })} /></Field>
            </>}
          <Field label="Source" hint="Where this price comes from"><Input value={form.sourceId} onChange={(_, d) => setForm({ ...form, sourceId: d.value })} /></Field>
          <Button appearance="primary" onClick={() => void record()}>Record price</Button>
        </div>
      </div>
    </div>
  );
}
