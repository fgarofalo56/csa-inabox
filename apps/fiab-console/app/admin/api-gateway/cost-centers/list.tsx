'use client';

import { useEffect, useState } from 'react';
import { Badge, Body1, Button, Caption1, MessageBar, MessageBarBody, Spinner, Subtitle2, makeStyles, mergeClasses, tokens } from '@fluentui/react-components';
import { Add20Regular, Building24Regular, Money24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { listCenters, type ApiResult, type ListData } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalL, minWidth: 0 },
  header: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalM, flexWrap: 'wrap', minWidth: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
  card: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0, textDecorationLine: 'none', color: 'inherit',
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
    ':hover': { boxShadow: tokens.shadow16 },
  },
  title: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  badges: { display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap', minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3 },
});

export function CostCentersList() {
  const s = useStyles();
  const [res, setRes] = useState<ApiResult<ListData> | null>(null);
  useEffect(() => { void listCenters().then(setRes); }, []);

  if (!res) return <Spinner label="Loading cost centers" />;
  if (!res.ok || !res.data) {
    return <MessageBar intent="error"><MessageBarBody>{res.error ?? 'Cost centers are unavailable.'}</MessageBarBody></MessageBar>;
  }
  const { centers, defaultCostCenterId } = res.data;
  const sorted = [...centers].sort((a, b) => Number(b.id === defaultCostCenterId) - Number(a.id === defaultCostCenterId) || a.code.localeCompare(b.code));
  return (
    <div className={s.root}>
      <div className={s.header}>
        <Body1 className={mergeClasses(s.grow, s.muted)}>{centers.length} cost center{centers.length === 1 ? '' : 's'}. Usage and budgets are charged to these.</Body1>
        <Button as="a" href="/admin/api-gateway/pricing" appearance="secondary" icon={<Money24Regular />}>Pricing</Button>
        <Button as="a" href="/admin/api-gateway/cost-centers/new" appearance="primary" icon={<Add20Regular />}>New cost center</Button>
      </div>
      {sorted.length === 0 ? (
        <EmptyState
          icon={<Building24Regular />}
          title="No cost centers yet"
          body="Each workspace gets a cost center when it is created. Add one here for a team that spans workspaces."
          primaryAction={{ label: 'New cost center', href: '/admin/api-gateway/cost-centers/new' }}
        />
      ) : (
        <TileGrid minTileWidth={280}>
          {sorted.map((c) => (
            <a key={c.id} className={s.card} href={`/admin/api-gateway/cost-centers/${encodeURIComponent(c.id)}`}>
              <div className={s.title}>
                <Building24Regular />
                <Subtitle2 className={s.name}>{c.name}</Subtitle2>
              </div>
              <Caption1 className={s.muted}>Code {c.code}</Caption1>
              <div className={s.badges}>
                {c.id === defaultCostCenterId ? <Badge appearance="tint" color="brand">Tenant default</Badge> : null}
                {c.builtIn ? <Badge appearance="outline">Built in</Badge> : null}
                {c.workspaceId ? <Badge appearance="tint" color="informative">Workspace</Badge> : null}
                {c.recheckPending.length > 0 ? <Badge appearance="tint" color="warning">Recheck pending</Badge> : null}
              </div>
              <Caption1 className={s.muted}>{c.members.length} member{c.members.length === 1 ? '' : 's'}, {c.owners.length} owner{c.owners.length === 1 ? '' : 's'}</Caption1>
            </a>
          ))}
        </TileGrid>
      )}
    </div>
  );
}
