'use client';

/**
 * The Access card (W2-3): pick a gateway, see whether its identity can invoke this endpoint, and when it
 * cannot, the exact role, scope and az command. A first open shows a neutral prompt, never a red banner;
 * every verdict carries its reason (R7: the card states only what the API established).
 */
import { useState } from 'react';
import { Badge, Body1, Button, Caption1, Dropdown, Field, MessageBar, MessageBarBody, Option, Spinner, makeStyles, tokens } from '@fluentui/react-components';
import { Copy16Regular, ShieldCheckmark24Regular } from '@fluentui/react-icons';
import type { ReadinessState, ReadinessVerdict } from '@/lib/api-gateway/registry/readiness';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { getReadiness } from './api';

const useStyles = makeStyles({
  root: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0,
    paddingTop: tokens.spacingVerticalM, paddingBottom: tokens.spacingVerticalM,
    paddingLeft: tokens.spacingHorizontalM, paddingRight: tokens.spacingHorizontalM,
    borderRadius: tokens.borderRadiusLarge, backgroundColor: tokens.colorNeutralBackground2,
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  command: {
    fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200,
    padding: tokens.spacingHorizontalS, borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground3, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap',
  },
  muted: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere', minWidth: 0 },
});

const LABEL: Record<ReadinessState, { text: string; color: 'success' | 'warning' | 'danger' | 'informative' }> = {
  ready: { text: 'Ready', color: 'success' },
  narrowerScope: { text: 'Narrower scope', color: 'warning' },
  notConfirmed: { text: 'Not confirmed', color: 'warning' },
  denied: { text: 'Denied', color: 'danger' },
  noRole: { text: 'No role', color: 'warning' },
  networkUnreachable: { text: 'Network unreachable', color: 'danger' },
  unknown: { text: 'Unknown', color: 'informative' },
};

export function AccessCard({ endpointId, gateways }: { endpointId: string; gateways: GatewayDoc[] }) {
  const s = useStyles();
  const [gatewayId, setGatewayId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [verdict, setVerdict] = useState<ReadinessVerdict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const check = async (id: string) => {
    setGatewayId(id);
    setBusy(true);
    setError(null);
    setVerdict(null);
    const r = await getReadiness(endpointId, id);
    setBusy(false);
    if (!r.ok || !r.data) setError(r.error ?? `Readiness could not be read (HTTP ${r.status}).`);
    else setVerdict(r.data.verdict);
  };

  const rr = verdict?.recommendedRole;
  return (
    <div className={s.root} data-testid="access-card">
      <div className={s.row}>
        <ShieldCheckmark24Regular />
        <Body1><b>Access</b></Body1>
        <Caption1 className={s.muted}>Can a gateway identity invoke this endpoint?</Caption1>
      </div>
      {gateways.length === 0 ? (
        <Caption1 className={s.muted}>Register a gateway first; readiness is checked per gateway identity.</Caption1>
      ) : (
        <Field label="Gateway">
          <Dropdown
            placeholder="Choose a gateway to check"
            value={gateways.find((g) => g.id === gatewayId)?.displayName ?? ''}
            selectedOptions={gatewayId ? [gatewayId] : []}
            onOptionSelect={(_, d) => { if (d.optionValue) void check(d.optionValue); }}
          >
            {gateways.map((g) => <Option key={g.id} value={g.id}>{g.displayName}</Option>)}
          </Dropdown>
        </Field>
      )}
      {busy && <Spinner size="tiny" label="Reading role assignments" />}
      {error && <MessageBar intent="warning"><MessageBarBody>{error}</MessageBarBody></MessageBar>}
      {verdict && (
        <>
          <div className={s.row}>
            <Badge appearance="filled" color={LABEL[verdict.state].color} data-testid="readiness-state">{LABEL[verdict.state].text}</Badge>
            <Caption1 className={s.muted}>checked {verdict.checkedAt}</Caption1>
          </div>
          <Body1 data-testid="readiness-reason">{verdict.reason}</Body1>
          {rr && (
            <>
              <Caption1 className={s.muted}>Grant {rr.roleName} ({rr.roleDefinitionId}) at {rr.scope}, then check again.</Caption1>
              <div className={s.command}>{rr.azCommand}</div>
              <div className={s.row}>
                <Button
                  size="small" appearance="primary" icon={<Copy16Regular />}
                  onClick={async () => {
                    try { await navigator.clipboard.writeText(rr.azCommand); setCopied(true); } catch { setCopied(false); }
                  }}
                >
                  {copied ? 'Copied' : 'Fix it: copy az command'}
                </Button>
                <Button size="small" onClick={() => void check(gatewayId)}>Check again</Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
