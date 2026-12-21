'use client';

import { useEffect, useState } from 'react';
import {
  Badge, Button, Caption1, Dropdown, MessageBar, MessageBarBody, Option, Spinner, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens,
} from '@fluentui/react-components';
import { Globe24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { cloudFromHost } from '@/lib/api-gateway/pricing/clouds';
import type { GatewayCloud } from '@/lib/api-gateway/registry/types';
import { call, type ApiResult, type PricingData, type UnpricedData } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  tableWrap: { overflowX: 'auto', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
});

const LABEL: Record<string, string> = { AzureCloud: 'Commercial', AzureUSGovernment: 'Government', AzureDOD: 'DoD' };

export function CloudsTab() {
  const s = useStyles();
  const [deps, setDeps] = useState<ApiResult<UnpricedData> | null>(null);
  const [pricing, setPricing] = useState<ApiResult<PricingData> | null>(null);
  const [overrides, setOverrides] = useState<Record<string, GatewayCloud>>({});
  const [msg, setMsg] = useState<{ intent: 'success' | 'error'; text: string } | undefined>();
  useEffect(() => {
    void call<UnpricedData>('/unpriced').then(setDeps);
    void call<PricingData>('').then((r) => { setPricing(r); if (r.data) setOverrides(r.data.overrides); });
  }, []);
  if (!deps || !pricing) return <Spinner label="Loading endpoints" />;
  if (!deps.ok || !deps.data) return <MessageBar intent="error"><MessageBarBody>{deps.error ?? 'Endpoints are unavailable.'}</MessageBarBody></MessageBar>;
  const hosts = [...new Set(deps.data.deployments.map((d) => d.host))].sort();
  if (hosts.length === 0) {
    return <EmptyState icon={<Globe24Regular />} title="No model endpoints registered" body="Each endpoint's cloud is inferred from its host. Register one to see it here." primaryAction={{ label: 'Register a model endpoint', href: '/admin/api-gateway/models/register' }} />;
  }
  async function save(next: Record<string, GatewayCloud>) {
    const r = await call('/clouds', { method: 'PUT', body: { overrides: next } });
    if (r.ok) { setOverrides(next); setMsg({ intent: 'success', text: 'Saved. Prices on the Unpriced tab use this cloud.' }); } else setMsg({ intent: 'error', text: r.error ?? 'Could not save.' });
  }
  return (
    <div className={s.root}>
      <Caption1 className={s.muted}>The cloud decides which prices apply. It is inferred from the host; an override you set here wins. Commercial prices are never applied to a Government host.</Caption1>
      {msg ? <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar> : null}
      <div className={s.tableWrap}>
        <Table aria-label="Endpoint clouds">
          <TableHeader><TableRow><TableHeaderCell>Host</TableHeaderCell><TableHeaderCell>Inferred</TableHeaderCell><TableHeaderCell>Cloud used</TableHeaderCell></TableRow></TableHeader>
          <TableBody>
            {hosts.map((h) => {
              const inferred = cloudFromHost(h);
              const used = overrides[h.toLowerCase()] ?? inferred;
              return (
                <TableRow key={h}>
                  <TableCell>{h}</TableCell>
                  <TableCell>{inferred ? LABEL[inferred] : <Badge appearance="tint" color="warning">Unknown</Badge>}</TableCell>
                  <TableCell>
                    <Dropdown
                      aria-label={`Cloud for ${h}`}
                      value={used ? LABEL[used] : 'Not set'}
                      selectedOptions={used ? [used] : []}
                      onOptionSelect={(_, d) => d.optionValue && void save({ ...overrides, [h.toLowerCase()]: d.optionValue as GatewayCloud })}
                    >
                      {Object.entries(LABEL).map(([v, l]) => <Option key={v} value={v}>{l}</Option>)}
                    </Dropdown>
                    {overrides[h.toLowerCase()] ? <Button size="small" appearance="subtle" onClick={() => { const n = { ...overrides }; delete n[h.toLowerCase()]; void save(n); }}>Use inferred</Button> : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
