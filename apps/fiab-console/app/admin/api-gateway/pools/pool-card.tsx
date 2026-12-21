'use client';

/**
 * One pool: routing, members with capacity type, health from attempt traces, and the plan / remove actions (W7-1, W7-2).
 * `noData` is shown as "No data" with its reason, never as a healthy zero; a failed health read keeps its remediation.
 */
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Caption1, MessageBar, MessageBarBody, Spinner, Subtitle2, makeStyles, tokens } from '@fluentui/react-components';
import { ArrowSplit24Regular, Delete20Regular, DocumentSearch20Regular, HeartPulse20Regular } from '@fluentui/react-icons';
import type { PoolHealth } from '@/lib/api-gateway/pools/health';
import type { ModelPoolDoc } from '@/lib/api-gateway/pools/types';
import type { PlanDoc } from '@/lib/api-gateway/types';
import { getHealth, planPool, removePool } from './api';

const useStyles = makeStyles({
  card: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0,
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
    ':hover': { boxShadow: tokens.shadow8 },
  },
  head: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  badges: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', minWidth: 0 },
  actions: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, minWidth: 0 },
  health: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, minWidth: 0,
    padding: tokens.spacingHorizontalM, borderRadius: tokens.borderRadiusMedium, backgroundColor: tokens.colorNeutralBackground2,
  },
});

const HEALTH_COLOR = { healthy: 'success', degraded: 'warning', failing: 'danger', noData: 'informative' } as const;
const HEALTH_LABEL = { healthy: 'Healthy', degraded: 'Degraded', failing: 'Failing', noData: 'No data' } as const;
const ROUTING_LABEL = { breaker: 'Balanced', preferential: 'PTU first', linear: 'In order' } as const;

interface HealthState { health?: PoolHealth; error?: string; code?: string; truncated?: boolean }

export function PoolCard({ pool, endpointNames, onChanged, onPlan }: {
  pool: ModelPoolDoc; endpointNames: Record<string, string>; onChanged: () => void; onPlan: (poolId: string, plan: PlanDoc) => void;
}) {
  const s = useStyles();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [h, setH] = useState<HealthState | null>(null);
  const [loadingHealth, setLoadingHealth] = useState(false);
  const published = pool.ownership.length > 0;

  const loadHealth = useCallback(async () => {
    setLoadingHealth(true);
    const r = await getHealth(pool.id);
    setLoadingHealth(false);
    if (r.ok && r.data) setH({ health: r.data.health, truncated: r.data.truncated });
    else setH({ error: r.error ?? `Health could not be read (HTTP ${r.status}).`, code: r.code });
  }, [pool.id]);
  useEffect(() => { if (published) void loadHealth(); }, [published, loadHealth]);

  const plan = async (mode: 'present' | 'absent') => {
    setBusy(true); setMsg(null);
    const r = await planPool(pool.id, mode);
    setBusy(false);
    if (!r.ok || !r.data) { setMsg(r.error ?? `Planning failed (HTTP ${r.status}).`); return; }
    onPlan(pool.id, r.data.plan);
  };
  const remove = async () => {
    setBusy(true); setMsg(null);
    const r = await removePool(pool.id);
    setBusy(false);
    if (!r.ok) setMsg(r.error ?? 'Remove failed.');
    else onChanged();
  };

  return (
    <div className={s.card} data-testid="pool-card">
      <div className={s.head}>
        <ArrowSplit24Regular />
        <Subtitle2 className={s.name}>{pool.displayName}</Subtitle2>
      </div>
      <div className={s.badges}>
        <Badge appearance="tint" color="brand">{ROUTING_LABEL[pool.routing]}</Badge>
        <Badge appearance="outline">{pool.shape}</Badge>
        <Badge appearance="outline">{`${pool.members.length} members`}</Badge>
        <Badge appearance="tint" color={published ? 'success' : 'informative'}>{published ? 'On the gateway' : 'Not applied'}</Badge>
      </div>
      <Caption1 className={s.muted}>
        {`${pool.publicName}: ${pool.members.map((m) => `${endpointNames[m.endpointId] ?? m.endpointId}${m.capacity === 'ptu' ? ' (PTU)' : ''}`).join(', ')}`}
      </Caption1>

      <div className={s.health} data-testid="pool-health">
        {!published && <Caption1 className={s.muted}>Apply the plan to put this pool on the gateway; health appears once it serves requests.</Caption1>}
        {published && loadingHealth && <Spinner size="tiny" label="Reading attempt traces" />}
        {published && h?.health && (
          <>
            <div className={s.badges}>
              <Badge appearance="filled" color={HEALTH_COLOR[h.health.state]}>{HEALTH_LABEL[h.health.state]}</Badge>
              {h.health.state !== 'noData' && <Badge appearance="outline">{`${h.health.requests} requests`}</Badge>}
              {h.health.state !== 'noData' && <Badge appearance="outline">{`${h.health.failedOver} failed over`}</Badge>}
              {h.health.state !== 'noData' && <Badge appearance="outline">{`${h.health.finalFailures} failed`}</Badge>}
            </div>
            {h.health.state === 'noData' && <Caption1 className={s.muted}>{h.health.reason}</Caption1>}
            {h.health.state !== 'noData' && h.health.byMember.map((m) => (
              <Caption1 key={m.member} className={s.muted}>{`${m.member}: ${m.attempts} attempts, ${m.throttled} throttled, ${m.serverErrors} errors`}</Caption1>
            ))}
            {h.health.state !== 'noData' && h.health.unattributed > 0 && (
              <Caption1 className={s.muted}>{`${h.health.unattributed} attempts did not name a member.`}</Caption1>
            )}
            {h.truncated && <Caption1 className={s.muted}>The window holds more attempts than were read; counts are a lower bound.</Caption1>}
          </>
        )}
        {published && h?.error && (
          <MessageBar intent="warning" data-testid="pool-health-error">
            <MessageBarBody>
              {h.error}{' '}
              {h.code === 'forbidden' && <a href="/admin/api-gateway">Open the gateway to grant it.</a>}
            </MessageBarBody>
          </MessageBar>
        )}
      </div>
      {msg && <MessageBar intent="warning" data-testid="pool-error"><MessageBarBody>{msg}</MessageBarBody></MessageBar>}
      <div className={s.actions}>
        <Button size="small" appearance="primary" icon={<DocumentSearch20Regular />} disabled={busy} onClick={() => plan('present')}>Review plan</Button>
        {published && <Button size="small" icon={<HeartPulse20Regular />} disabled={busy || loadingHealth} onClick={loadHealth}>Refresh health</Button>}
        {published && <Button size="small" icon={<Delete20Regular />} disabled={busy} onClick={() => plan('absent')}>Plan removal</Button>}
        {!published && <Button size="small" icon={<Delete20Regular />} disabled={busy} onClick={remove}>Delete</Button>}
      </div>
    </div>
  );
}
