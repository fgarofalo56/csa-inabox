'use client';

/**
 * Models -> Endpoints (W2-3). Guided empty state (no red first open), discovery of AI accounts the Console
 * identity can read, register by resource id, per-endpoint deployments and the Access card.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Badge, Body1, Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle,
  Field, Input, MessageBar, MessageBarBody, Spinner, Subtitle2, makeStyles, tokens,
} from '@fluentui/react-components';
import { Add20Regular, ArrowSync20Regular, BrainCircuit24Regular, Delete20Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import type { EndpointScanResult, ModelEndpointDoc, ObservedModelDeploymentDoc } from '@/lib/api-gateway/registry/endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { AccessCard } from './access-card';
import { getEndpoint, listEndpoints, listGatewaysForAccess, registerEndpoint, removeEndpoint, scanCandidates, syncEndpoint } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  toolbar: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 },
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
  form: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  pick: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, maxHeight: '30vh', overflowY: 'auto' },
});

function EndpointCard({ ep, gateways, onChanged }: { ep: ModelEndpointDoc; gateways: GatewayDoc[]; onChanged: () => void }) {
  const s = useStyles();
  const [deps, setDeps] = useState<ObservedModelDeploymentDoc[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getEndpoint(ep.id).then((r) => { if (live) setDeps(r.data?.deployments ?? []); });
    return () => { live = false; };
  }, [ep.id, ep.lastDeploymentSync?.at]);

  const sync = async () => {
    setBusy(true); setMsg(null);
    const r = await syncEndpoint(ep.id);
    setBusy(false);
    if (!r.ok) setMsg(r.error ?? 'Sync failed.');
    onChanged();
  };
  const remove = async () => {
    setBusy(true); setMsg(null);
    const r = await removeEndpoint(ep.id);
    setBusy(false);
    if (!r.ok) setMsg(r.error ?? 'Remove failed.');
    else onChanged();
  };
  const sync1 = ep.lastDeploymentSync;
  return (
    <div className={s.card} data-testid="endpoint-card">
      <div className={s.head}>
        <BrainCircuit24Regular />
        <Subtitle2 className={s.name}>{ep.displayName}</Subtitle2>
      </div>
      <div className={s.badges}>
        {ep.accountKind && <Badge appearance="tint" color="brand">{ep.accountKind}</Badge>}
        <Badge appearance="outline">{ep.environmentKey ?? 'Unclassified'}</Badge>
        {ep.publicNetworkAccess && <Badge appearance="outline">{`Public: ${ep.publicNetworkAccess}`}</Badge>}
      </div>
      <Caption1 className={s.muted}>{ep.host}</Caption1>
      <Caption1 className={s.muted}>
        {deps === null ? 'Reading deployments' : `${deps.length} deployment${deps.length === 1 ? '' : 's'}`}
        {sync1 && !sync1.ok ? ` (last read failed: HTTP ${sync1.status ?? 'error'}; showing stored list)` : ''}
        {deps && deps.length > 0 ? `: ${deps.slice(0, 6).map((d) => d.name).join(', ')}${deps.length > 6 ? ', ...' : ''}` : ''}
      </Caption1>
      {msg && <MessageBar intent="warning"><MessageBarBody>{msg}</MessageBarBody></MessageBar>}
      <AccessCard endpointId={ep.id} gateways={gateways} />
      <div className={s.toolbar}>
        <Button size="small" icon={<ArrowSync20Regular />} disabled={busy} onClick={sync}>Re-read deployments</Button>
        <Button size="small" icon={<Delete20Regular />} disabled={busy} onClick={remove}>Remove</Button>
      </div>
    </div>
  );
}

function RegisterDialog({ open, onClose, onRegistered }: { open: boolean; onClose: () => void; onRegistered: () => void }) {
  const s = useStyles();
  const [resourceId, setResourceId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const [scan, setScan] = useState<EndpointScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void scanCandidates().then((r) => {
      if (!live) return;
      if (r.ok && r.data) setScan(r.data);
      else setScanError(r.error ?? 'Discovery is unavailable; paste a resource id instead.');
    });
    return () => { live = false; };
  }, [open]);

  const submit = async () => {
    setBusy(true); setFail(null);
    const r = await registerEndpoint(resourceId.trim(), displayName.trim() || undefined);
    setBusy(false);
    if (!r.ok) { setFail(r.error ?? `Registration failed (HTTP ${r.status}).`); return; }
    setResourceId(''); setDisplayName('');
    onRegistered();
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => { if (!d.open && !busy) onClose(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Register a model endpoint</DialogTitle>
          <DialogContent>
            <div className={s.form}>
              <Body1>Register an Azure AI Foundry or Azure OpenAI account by resource id. Loom reads the account and its deployments; nothing is changed in Azure.</Body1>
              {!scan && !scanError && <Spinner size="tiny" label="Scanning subscriptions" />}
              {scanError && <Caption1 className={s.muted}>{scanError}</Caption1>}
              {scan && scan.partial && (
                <MessageBar intent="warning"><MessageBarBody>{`Some reads failed (${scan.failures.length}); the list below may be incomplete.`}</MessageBarBody></MessageBar>
              )}
              {scan && scan.candidates.length > 0 && (
                <div className={s.pick}>
                  {scan.candidates.map((c) => (
                    <Button
                      key={c.resourceId} appearance="subtle" disabled={Boolean(c.registeredAs)}
                      onClick={() => { setResourceId(c.resourceId); setDisplayName(c.name); setFail(null); }}
                    >
                      {c.name}{c.registeredAs ? ' (registered)' : ''}{c.kind ? ` - ${c.kind}` : ''}
                    </Button>
                  ))}
                </div>
              )}
              <Field label="Account or project resource id" required>
                <Input value={resourceId} onChange={(_, d) => setResourceId(d.value)} placeholder="/subscriptions/<guid>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<name>" />
              </Field>
              <Field label="Display name (optional)">
                <Input value={displayName} onChange={(_, d) => setDisplayName(d.value)} />
              </Field>
              {fail && <MessageBar intent="warning" data-testid="register-endpoint-error"><MessageBarBody>{fail}</MessageBarBody></MessageBar>}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={busy || !resourceId.trim()} onClick={submit}>{busy ? 'Registering...' : 'Register'}</Button>
            <Button appearance="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

export function EndpointsView() {
  const s = useStyles();
  const [endpoints, setEndpoints] = useState<ModelEndpointDoc[] | null>(null);
  const [gateways, setGateways] = useState<GatewayDoc[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    const [e, g] = await Promise.all([listEndpoints(), listGatewaysForAccess()]);
    if (!e.ok || !e.data) { setError(e.error ?? `Endpoints could not be listed (HTTP ${e.status}).`); setEndpoints([]); }
    else { setError(null); setEndpoints(e.data.endpoints); }
    setGateways((g.data?.gateways ?? []).filter((x) => x.access.canRead));
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (endpoints === null) return <Spinner label="Loading model endpoints" />;
  return (
    <div className={s.root}>
      <div className={s.toolbar}>
        <Button appearance="primary" icon={<Add20Regular />} onClick={() => setOpen(true)}>Register endpoint</Button>
      </div>
      {error && <MessageBar intent="warning"><MessageBarBody>{error}</MessageBarBody></MessageBar>}
      {endpoints.length === 0 && !error ? (
        <EmptyState
          icon={<BrainCircuit24Regular />}
          title="No model endpoints yet"
          body="Register an Azure AI Foundry or Azure OpenAI account. Loom discovers the accounts you can read, lists their deployments and checks whether a gateway can invoke them."
          primaryAction={{ label: 'Register endpoint', onClick: () => setOpen(true) }}
        />
      ) : (
        <TileGrid minTileWidth={360}>
          {endpoints.map((ep) => <EndpointCard key={ep.id} ep={ep} gateways={gateways} onChanged={load} />)}
        </TileGrid>
      )}
      <RegisterDialog open={open} onClose={() => setOpen(false)} onRegistered={() => { setOpen(false); void load(); }} />
    </div>
  );
}
