'use client';

import { useEffect, useState } from 'react';
import {
  Badge, Caption1, MessageBar, MessageBarBody, Spinner, Switch, Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow, makeStyles, tokens,
} from '@fluentui/react-components';
import { Box24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { call, type ApiResult, type UnpricedData } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  tableWrap: { overflowX: 'auto', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
});

export function UnpricedTab() {
  const s = useStyles();
  const [res, setRes] = useState<ApiResult<UnpricedData> | null>(null);
  const [only, setOnly] = useState(true);
  useEffect(() => { void call<UnpricedData>('/unpriced').then(setRes); }, []);
  if (!res) return <Spinner label="Loading deployments" />;
  if (!res.ok || !res.data) return <MessageBar intent="error"><MessageBarBody>{res.error ?? 'Deployments are unavailable.'}</MessageBarBody></MessageBar>;
  const all = res.data.deployments;
  const rows = only ? all.filter((d) => d.price === null) : all;
  return (
    <div className={s.root}>
      <Switch checked={only} onChange={(_, d) => setOnly(d.checked)} label="Only deployments with no price" />
      <Caption1 className={s.muted}>{all.filter((d) => d.price === null).length} of {all.length} registered deployments have no price on {res.data.at}.</Caption1>
      {rows.length === 0 ? (
        <EmptyState
          icon={<Box24Regular />}
          title={all.length === 0 ? 'No model deployments registered' : 'Every deployment has a price'}
          body={all.length === 0 ? 'Register a model endpoint to see its deployments here.' : 'Turn the filter off to see each deployment with its price.'}
          primaryAction={all.length === 0 ? { label: 'Register a model endpoint', href: '/admin/api-gateway/models/register' } : undefined}
        />
      ) : (
        <div className={s.tableWrap}>
          <Table aria-label="Deployments and prices">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Endpoint</TableHeaderCell><TableHeaderCell>Deployment</TableHeaderCell><TableHeaderCell>Model</TableHeaderCell>
                <TableHeaderCell>Type</TableHeaderCell><TableHeaderCell>Price</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((d) => (
                <TableRow key={`${d.endpointId}/${d.deployment}`}>
                  <TableCell>{d.endpointName}</TableCell>
                  <TableCell>{d.deployment}</TableCell>
                  <TableCell>{d.model ?? 'Unknown'}</TableCell>
                  <TableCell>{d.deploymentType ?? 'Unknown'}</TableCell>
                  <TableCell>
                    {d.price
                      ? (d.price.billing === 'ptu' ? `$${d.price.ptuPerHour} per PTU hour` : `$${d.price.inputPer1M} in / ${d.price.outputPer1M ? `$${d.price.outputPer1M}` : 'no output price'} out per 1M`)
                      : <><Badge appearance="tint" color="warning">No price</Badge> <Caption1 className={s.muted}>{d.why}</Caption1></>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
