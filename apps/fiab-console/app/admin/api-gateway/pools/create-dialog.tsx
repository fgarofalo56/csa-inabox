'use client';

/**
 * Create a pool (W7-1). The server validates (member count, batch deployments, shapes, deployment names) and its
 * refusal text is shown as returned: it names the member and the way out.
 */
import { useEffect, useState } from 'react';
import {
  Body1, Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, Input,
  MessageBar, MessageBarBody, Option, makeStyles, tokens,
} from '@fluentui/react-components';
import type { PoolSuggestion } from '@/lib/api-gateway/pools/health';
import type { ModelEndpointDoc } from '@/lib/api-gateway/registry/endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { createPool } from './api';

const useStyles = makeStyles({
  form: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  pick: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, maxHeight: '24vh', overflowY: 'auto' },
});

const ROUTINGS = [
  { value: 'breaker', label: 'Balanced (spread load, skip a throttled deployment)' },
  { value: 'preferential', label: 'PTU first (provisioned throughput, then pay-as-you-go)' },
  { value: 'linear', label: 'In order (try each member, at most 10)' },
];
const PRESETS = [
  { value: 'throttling', label: 'Throttling only (429)' },
  { value: 'throttlingAndErrors', label: 'Throttling and server errors' },
];

export function CreateDialog({ open, gateways, endpoints, seed, onClose, onCreated }: {
  open: boolean; gateways: GatewayDoc[]; endpoints: ModelEndpointDoc[]; seed: PoolSuggestion | null; onClose: () => void; onCreated: () => void;
}) {
  const s = useStyles();
  const [displayName, setDisplayName] = useState('');
  const [publicName, setPublicName] = useState('');
  const [gatewayId, setGatewayId] = useState('');
  const [routing, setRouting] = useState('breaker');
  const [preset, setPreset] = useState('throttling');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    setFail(null); setWarnings([]);
    if (seed) { setPublicName(seed.publicName); setDisplayName(`${seed.publicName} pool`); setRouting(seed.routing); setPicked(seed.endpointIds); }
    else { setPublicName(''); setDisplayName(''); setRouting('breaker'); setPicked([]); }
  }, [open, seed]);
  useEffect(() => { if (!gatewayId && gateways.length === 1) setGatewayId(gateways[0].id); }, [gateways, gatewayId]);

  const toggle = (id: string, on: boolean) => setPicked((p) => (on ? [...p, id] : p.filter((x) => x !== id)));
  const submit = async () => {
    setBusy(true); setFail(null);
    const r = await createPool({ displayName: displayName.trim(), gatewayId, routing, breakerPreset: preset, publicName: publicName.trim(), members: picked.map((endpointId) => ({ endpointId, deployment: publicName.trim() })) });
    setBusy(false);
    if (!r.ok) { setFail(r.error ?? `Create failed (HTTP ${r.status}).`); return; }
    if (r.data?.warnings?.length) { setWarnings(r.data.warnings); }
    onCreated();
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open && !busy) onClose(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Create a model pool</DialogTitle>
          <DialogContent>
            <div className={s.form}>
              <Body1>Callers use one gateway URL and the model name below; Loom spreads their requests over the deployments you pick. Creating a pool changes nothing in Azure: you review a plan next.</Body1>
              <Field label="Pool name" required><Input value={displayName} onChange={(_, d) => setDisplayName(d.value)} /></Field>
              <Field label="Model (deployment name)" required hint="Every member carries a deployment with exactly this name.">
                <Input value={publicName} onChange={(_, d) => setPublicName(d.value)} />
              </Field>
              <Field label="Gateway" required>
                <Dropdown
                  placeholder="Choose a gateway" value={gateways.find((g) => g.id === gatewayId)?.displayName ?? ''}
                  selectedOptions={gatewayId ? [gatewayId] : []} onOptionSelect={(_, d) => d.optionValue && setGatewayId(d.optionValue)}
                >
                  {gateways.map((g) => <Option key={g.id} value={g.id} text={g.displayName}>{g.displayName}</Option>)}
                </Dropdown>
              </Field>
              <Field label="Routing">
                <Dropdown value={ROUTINGS.find((r) => r.value === routing)?.label ?? ''} selectedOptions={[routing]} onOptionSelect={(_, d) => d.optionValue && setRouting(d.optionValue)}>
                  {ROUTINGS.map((r) => <Option key={r.value} value={r.value} text={r.label}>{r.label}</Option>)}
                </Dropdown>
              </Field>
              {routing !== 'linear' && (
                <Field label="Circuit breaker">
                  <Dropdown value={PRESETS.find((r) => r.value === preset)?.label ?? ''} selectedOptions={[preset]} onOptionSelect={(_, d) => d.optionValue && setPreset(d.optionValue)}>
                    {PRESETS.map((r) => <Option key={r.value} value={r.value} text={r.label}>{r.label}</Option>)}
                  </Dropdown>
                </Field>
              )}
              <Field label={`Members (${picked.length} selected)`} required hint="Registered endpoints, signed in with Microsoft Entra. Pick at least two.">
                <div className={s.pick}>
                  {endpoints.length === 0 && <Body1>No endpoints registered yet. Register them under Models first.</Body1>}
                  {endpoints.filter((e) => e.auth === 'entra').map((e) => (
                    <Checkbox key={e.id} label={`${e.displayName} (${e.host})`} checked={picked.includes(e.id)} onChange={(_, d) => toggle(e.id, Boolean(d.checked))} />
                  ))}
                </div>
              </Field>
              {warnings.map((w) => <MessageBar key={w} intent="warning"><MessageBarBody>{w}</MessageBarBody></MessageBar>)}
              {fail && <MessageBar intent="warning" data-testid="create-pool-error"><MessageBarBody>{fail}</MessageBarBody></MessageBar>}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={busy || !displayName.trim() || !publicName.trim() || !gatewayId || picked.length < 2} onClick={submit}>{busy ? 'Creating...' : 'Create pool'}</Button>
            <Button appearance="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
