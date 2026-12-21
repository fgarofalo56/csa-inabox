'use client';

/**
 * Pools (W7-1, W7-2). Guided empty state (no red first open), suggested pools from deployments already registered,
 * per-pool health, and the review-then-apply flow. A failed list is stated, never shown as "no pools".
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Body1, Button, Caption1, MessageBar, MessageBarBody, Spinner, Subtitle2, makeStyles, tokens } from '@fluentui/react-components';
import { Add20Regular, ArrowSplit24Regular, Lightbulb24Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import type { PoolSuggestion } from '@/lib/api-gateway/pools/health';
import type { ModelPoolDoc } from '@/lib/api-gateway/pools/types';
import type { ModelEndpointDoc } from '@/lib/api-gateway/registry/endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import type { PlanDoc } from '@/lib/api-gateway/types';
import { CreateDialog } from './create-dialog';
import { listEndpoints, listGateways, listPools, listSuggestions } from './api';
import { PlanDialog } from './plan-dialog';
import { PoolCard } from './pool-card';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  toolbar: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 },
  section: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  suggestion: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px dashed ${tokens.colorBrandStroke1}`, backgroundColor: tokens.colorBrandBackground2, boxShadow: tokens.shadow4,
  },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  badges: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', minWidth: 0 },
});

export function PoolsView() {
  const s = useStyles();
  const [pools, setPools] = useState<ModelPoolDoc[] | null>(null);
  const [endpoints, setEndpoints] = useState<ModelEndpointDoc[]>([]);
  const [gateways, setGateways] = useState<GatewayDoc[]>([]);
  const [suggestions, setSuggestions] = useState<PoolSuggestion[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [seed, setSeed] = useState<PoolSuggestion | null>(null);
  const [review, setReview] = useState<{ poolId: string; plan: PlanDoc } | null>(null);

  const load = useCallback(async () => {
    const [p, e, g, sg] = await Promise.all([listPools(), listEndpoints(), listGateways(), listSuggestions()]);
    if (!p.ok || !p.data) { setError(p.error ?? `Pools could not be listed (HTTP ${p.status}).`); setPools([]); }
    else { setError(null); setPools(p.data.pools); }
    setEndpoints(e.data?.endpoints ?? []);
    setGateways((g.data?.gateways ?? []).filter((x) => x.access.canWrite && x.managementMode === 'manage'));
    setSuggestions(sg.data?.suggestions ?? []);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const names = useMemo(() => Object.fromEntries(endpoints.map((e) => [e.id, e.displayName])), [endpoints]);
  const openCreate = (sug: PoolSuggestion | null) => { setSeed(sug); setOpen(true); };

  if (pools === null) return <Spinner label="Loading model pools" />;
  return (
    <div className={s.root}>
      <div className={s.toolbar}>
        <Button appearance="primary" icon={<Add20Regular />} onClick={() => openCreate(null)}>Create pool</Button>
      </div>
      {error && <MessageBar intent="warning"><MessageBarBody>{error}</MessageBarBody></MessageBar>}
      {gateways.length === 0 && !error && (
        <MessageBar intent="info" data-testid="no-manage-gateway">
          <MessageBarBody>A pool needs a gateway in manage mode that the Console identity can write to. Register one or switch an observed gateway to manage on the <a href="/admin/api-gateway">gateway page</a>.</MessageBarBody>
        </MessageBar>
      )}

      {suggestions.length > 0 && (
        <div className={s.section} data-testid="suggestions">
          <Subtitle2>Suggested pools</Subtitle2>
          <TileGrid minTileWidth={360}>
            {suggestions.map((sg) => (
              <div key={sg.publicName} className={s.suggestion} data-testid="suggestion">
                <div className={s.head}><Lightbulb24Regular /><Subtitle2>{sg.publicName}</Subtitle2></div>
                <div className={s.badges}>
                  <Badge appearance="tint" color="brand">{sg.routing === 'preferential' ? 'PTU first' : 'Balanced'}</Badge>
                  <Badge appearance="outline">{`${sg.endpointIds.length} endpoints`}</Badge>
                </div>
                <Caption1 className={s.muted}>{sg.reason}</Caption1>
                <Caption1 className={s.muted}>{sg.endpointIds.map((id) => names[id] ?? id).join(', ')}</Caption1>
                <div><Button size="small" appearance="primary" onClick={() => openCreate(sg)}>Create this pool</Button></div>
              </div>
            ))}
          </TileGrid>
        </div>
      )}

      {pools.length === 0 && !error ? (
        <EmptyState
          icon={<ArrowSplit24Regular />}
          title="No model pools yet"
          body="A pool puts one model behind a single gateway URL and spreads requests over its deployments across endpoints and regions. Register at least two endpoints that host the same deployment, then create a pool."
          primaryAction={{ label: 'Create pool', onClick: () => openCreate(null) }}
        />
      ) : (
        <div className={s.section}>
          {pools.length > 0 && <Body1>Pools</Body1>}
          <TileGrid minTileWidth={360}>
            {pools.map((p) => <PoolCard key={p.id} pool={p} endpointNames={names} onChanged={load} onPlan={(poolId, plan) => setReview({ poolId, plan })} />)}
          </TileGrid>
        </div>
      )}

      <CreateDialog open={open} gateways={gateways} endpoints={endpoints} seed={seed} onClose={() => setOpen(false)} onCreated={() => { setOpen(false); void load(); }} />
      <PlanDialog poolId={review?.poolId ?? ''} plan={review?.plan ?? null} onClose={() => setReview(null)} onApplied={() => void load()} />
    </div>
  );
}
