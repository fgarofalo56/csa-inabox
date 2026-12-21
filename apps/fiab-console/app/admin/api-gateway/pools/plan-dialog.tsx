'use client';

/**
 * Review and apply a pool plan (W7-1). Planning wrote nothing; "Apply this plan" sends the digest the reviewer is
 * looking at, so a gateway that changed in between answers stalePlan instead of being written.
 */
import { useState } from 'react';
import {
  Badge, Body1, Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  MessageBar, MessageBarBody, makeStyles, tokens,
} from '@fluentui/react-components';
import type { PlanDoc, PlanAction } from '@/lib/api-gateway/types';
import { applyPool } from './api';

const useStyles = makeStyles({
  list: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, maxHeight: '40vh', overflowY: 'auto', minWidth: 0 },
  row: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200 },
  body: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  muted: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', minWidth: 0 },
});

const COLOR: Record<PlanAction, 'success' | 'brand' | 'danger' | 'informative'> = { create: 'success', update: 'brand', delete: 'danger', noop: 'informative' };

export function PlanDialog({ poolId, plan, onClose, onApplied }: { poolId: string; plan: PlanDoc | null; onClose: () => void; onApplied: () => void }) {
  const s = useStyles();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const apply = async () => {
    if (!plan) return;
    setBusy(true); setFail(null);
    const r = await applyPool(poolId, plan.id, plan.digest);
    setBusy(false);
    if (!r.ok) { setFail(r.error ?? `Apply failed (HTTP ${r.status}).`); return; }
    setDone(true);
    onApplied();
  };
  const counts = plan ? plan.steps.reduce<Record<string, number>>((m, x) => ({ ...m, [x.action]: (m[x.action] ?? 0) + 1 }), {}) : {};
  const writes = (counts.create ?? 0) + (counts.update ?? 0) + (counts.delete ?? 0);

  return (
    <Dialog open={plan !== null} onOpenChange={(_, d) => { if (!d.open && !busy) { setFail(null); setDone(false); onClose(); } }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{plan?.kind === 'unpublish' ? 'Review removal' : 'Review plan'}</DialogTitle>
          <DialogContent>
            {plan && (
              <div className={s.body}>
                <Body1>
                  {`${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}: ${counts.create ?? 0} create, ${counts.update ?? 0} update, ${counts.delete ?? 0} delete, ${counts.noop ?? 0} unchanged. Nothing has been written yet.`}
                </Body1>
                {plan.warnings.map((w) => <MessageBar key={w} intent="warning"><MessageBarBody>{w}</MessageBarBody></MessageBar>)}
                <div className={s.list} data-testid="plan-steps">
                  {plan.steps.map((st) => (
                    <div key={st.id} className={s.row}>
                      <Badge appearance="tint" color={COLOR[st.action]}>{st.action}</Badge>
                      <Caption1>{st.resourceType}</Caption1>
                      <span className={s.name} title={st.name}>{st.name}</span>
                    </div>
                  ))}
                </div>
                <Caption1 className={s.muted}>{`Plan digest ${plan.digest.slice(0, 12)}. Apply is refused if the gateway changed after this review.`}</Caption1>
                {fail && <MessageBar intent="warning" data-testid="apply-error"><MessageBarBody>{fail}</MessageBarBody></MessageBar>}
                {done && <MessageBar intent="success"><MessageBarBody>Applied. The gateway now holds this pool.</MessageBarBody></MessageBar>}
              </div>
            )}
          </DialogContent>
          <DialogActions>
            {!done && <Button appearance="primary" disabled={busy || !plan || writes === 0} onClick={apply}>{busy ? 'Applying...' : 'Apply this plan'}</Button>}
            <Button appearance="secondary" disabled={busy} onClick={() => { setFail(null); setDone(false); onClose(); }}>{done ? 'Close' : 'Cancel'}</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
