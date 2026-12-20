'use client';

/**
 * Models -> Register (W2-4). Two ways in, one product:
 *   - "Azure AI by resource id": the identity-based path from W2-3 (no key involved).
 *   - "Azure AI with an API key": the URL + key path. The key is typed into a password field, sent once, written
 *     to the environment Key Vault by the server and never shown, stored in the browser or read back; the
 *     card shows only the secret identifier and the status of the last key check.
 * First open is a neutral form, never a red banner.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Badge, Body1, Button, Caption1, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Dropdown, Field, Input,
  MessageBar, MessageBarBody, Option, Radio, RadioGroup, Spinner, Subtitle2, Tab, TabList, Textarea, makeStyles, tokens,
} from '@fluentui/react-components';
import { Key24Regular, KeyReset20Regular } from '@fluentui/react-icons';
import { EmptyState } from '@/lib/components/empty-state';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import type { EndpointScanResult, ModelEndpointDoc } from '@/lib/api-gateway/registry/endpoints';
import type { ReadinessVerdict } from '@/lib/api-gateway/registry/readiness';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { getKeyStatus, listEndpoints, listGatewaysForAccess, registerEndpoint, registerKeyEndpoint, replaceApiKey, scanCandidates } from './api';

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  form: {
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0, maxWidth: '640px',
    padding: tokens.spacingHorizontalL, borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`, backgroundColor: tokens.colorNeutralBackground1, boxShadow: tokens.shadow4,
  },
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
  mono: { fontFamily: tokens.fontFamilyMonospace, fontSize: tokens.fontSizeBase200, overflowWrap: 'anywhere' },
  toolbar: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalS, alignItems: 'center', minWidth: 0 },
});

function checkBadge(c: NonNullable<ModelEndpointDoc['credential']>['check']) {
  if (!c) return <Badge appearance="outline">Key not checked</Badge>;
  return c.ok
    ? <Badge appearance="tint" color="success">Key accepted</Badge>
    : <Badge appearance="tint" color="warning">{`Key check failed (${c.httpStatus === null ? 'host not reached' : `HTTP ${c.httpStatus}`})`}</Badge>;
}

function ResourceIdTab({ onDone }: { onDone: () => void }) {
  const s = useStyles();
  const [resourceId, setResourceId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'warning'; text: string } | null>(null);
  const [scan, setScan] = useState<EndpointScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void scanCandidates().then((r) => {
      if (!live) return;
      if (r.ok && r.data) setScan(r.data);
      else setScanError(r.error ?? 'Discovery is unavailable.');
    });
    return () => { live = false; };
  }, []);
  const submit = async () => {
    setBusy(true); setMsg(null);
    const r = await registerEndpoint(resourceId.trim(), displayName.trim() || undefined);
    setBusy(false);
    if (!r.ok) { setMsg({ intent: 'warning', text: r.error ?? `Registration failed (HTTP ${r.status}).` }); return; }
    setMsg({ intent: 'success', text: `Registered ${r.data?.displayName ?? 'the endpoint'}. Its gateway access is on Model endpoints.` });
    setResourceId(''); setDisplayName('');
    onDone();
  };
  return (
    <div className={s.form}>
      <Body1>Register an Azure AI Foundry or Azure OpenAI account by ARM resource id. The gateway calls it with its managed identity: no key is involved. Loom lists the accounts it can read.</Body1>
      {!scan && !scanError && <Spinner size="tiny" label="Scanning subscriptions" />}
      {scanError && <Caption1 className={s.muted}>{scanError}</Caption1>}
      {scan?.partial && <MessageBar intent="warning"><MessageBarBody>{`Some reads failed (${scan.failures.length}); the list may be incomplete.`}</MessageBarBody></MessageBar>}
      <Field label="Account" required hint="Pick from the accounts the Console identity can read.">
        <Dropdown
          placeholder={scan ? 'Choose an account' : 'Scanning...'}
          value={scan?.candidates.find((c) => c.resourceId === resourceId)?.name ?? ''}
          selectedOptions={resourceId ? [resourceId] : []}
          onOptionSelect={(_, d) => { if (d.optionValue) { setResourceId(d.optionValue); setDisplayName(d.optionText ?? ''); } }}
        >
          {(scan?.candidates ?? []).filter((c) => !c.registeredAs).map((c) => <Option key={c.resourceId} value={c.resourceId} text={c.name}>{c.name}</Option>)}
        </Dropdown>
      </Field>
      <Field label="Display name (optional)"><Input value={displayName} onChange={(_, d) => setDisplayName(d.value)} /></Field>
      {msg && <MessageBar intent={msg.intent}><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
      <div className={s.toolbar}><Button appearance="primary" disabled={busy || !resourceId.trim()} onClick={submit}>{busy ? 'Registering...' : 'Register'}</Button></div>
    </div>
  );
}

function ReplaceKeyDialog({ ep, onClose, onDone }: { ep: ModelEndpointDoc | null; onClose: () => void; onDone: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<string | null>(null);
  const close = () => { setApiKey(''); setFail(null); onClose(); };
  const submit = async () => {
    if (!ep) return;
    setBusy(true); setFail(null);
    const r = await replaceApiKey(ep.id, apiKey);
    setBusy(false);
    if (!r.ok) { setFail(r.error ?? `Replace failed (HTTP ${r.status}).`); return; }
    setApiKey('');
    onDone();
  };
  return (
    <Dialog open={ep !== null} onOpenChange={(_, d) => { if (!d.open && !busy) close(); }}>
      <DialogSurface>
        <DialogBody>
          <DialogTitle>Replace API key</DialogTitle>
          <DialogContent>
            <Body1>{`Writes a new version of the stored key for ${ep?.displayName ?? 'this endpoint'}. The gateway keeps using the same secret reference, so nothing needs re-publishing; API Management picks up the new version on its next refresh.`}</Body1>
            <Field label="New API key" required>
              <Input type="password" autoComplete="off" value={apiKey} onChange={(_, d) => setApiKey(d.value)} />
            </Field>
            {fail && <MessageBar intent="warning" data-testid="replace-key-error"><MessageBarBody>{fail}</MessageBarBody></MessageBar>}
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" disabled={busy || !apiKey.trim()} onClick={submit}>{busy ? 'Replacing...' : 'Replace key'}</Button>
            <Button appearance="secondary" disabled={busy} onClick={close}>Cancel</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function VaultAccess({ ep, gateways }: { ep: ModelEndpointDoc; gateways: GatewayDoc[] }) {
  const s = useStyles();
  const [busy, setBusy] = useState(false);
  const [verdict, setVerdict] = useState<ReadinessVerdict | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const check = async (gatewayId: string) => {
    setBusy(true); setErr(null); setVerdict(null);
    const r = await getKeyStatus(ep.id, gatewayId);
    setBusy(false);
    if (!r.ok || !r.data) setErr(r.error ?? `Vault access could not be read (HTTP ${r.status}).`);
    else setVerdict(r.data.vaultReadiness);
  };
  return (
    <div className={s.root}>
      <Caption1 className={s.muted}>Can the gateway identity read this key from the vault (Key Vault Secrets User)?</Caption1>
      <Dropdown placeholder="Choose a gateway" disabled={busy || gateways.length === 0} onOptionSelect={(_, d) => { if (d.optionValue) void check(d.optionValue); }}>
        {gateways.map((g) => <Option key={g.id} value={g.id} text={g.displayName}>{g.displayName}</Option>)}
      </Dropdown>
      {busy && <Spinner size="tiny" label="Reading role assignments" />}
      {err && <MessageBar intent="warning"><MessageBarBody>{err}</MessageBarBody></MessageBar>}
      {verdict && (
        <div data-testid="vault-readiness">
          <Badge appearance="tint" color={verdict.state === 'ready' ? 'success' : verdict.state === 'unknown' ? 'informative' : 'warning'}>{verdict.state}</Badge>
          <Caption1 className={s.muted}>{` ${verdict.reason}`}</Caption1>
          {verdict.recommendedRole && <div className={s.mono}>{verdict.recommendedRole.azCommand}</div>}
        </div>
      )}
    </div>
  );
}

function KeyEndpointCard({ ep, gateways, onReplace }: { ep: ModelEndpointDoc; gateways: GatewayDoc[]; onReplace: () => void }) {
  const s = useStyles();
  const cred = ep.credential;
  return (
    <div className={s.card} data-testid="key-endpoint-card">
      <div className={s.head}><Key24Regular /><Subtitle2 className={s.name}>{ep.displayName}</Subtitle2></div>
      <div className={s.badges}>
        <Badge appearance="tint" color="brand">API key</Badge>
        {cred && checkBadge(cred.check)}
        {cred?.referenced && <Badge appearance="outline">Referenced secret</Badge>}
      </div>
      <Caption1 className={s.muted}>{ep.host}</Caption1>
      <Caption1 className={s.muted}>{`Deployments: ${(ep.declaredDeployments ?? []).join(', ') || 'none declared'}`}</Caption1>
      {cred && <Caption1 className={s.mono}>{cred.secretIdentifier}</Caption1>}
      <VaultAccess ep={ep} gateways={gateways} />
      <div className={s.toolbar}>
        <Button size="small" icon={<KeyReset20Regular />} disabled={cred?.referenced} onClick={onReplace}>Replace API key</Button>
        {cred?.referenced && <Caption1 className={s.muted}>Rotate this secret in Key Vault.</Caption1>}
      </div>
    </div>
  );
}

function KeyTab({ onDone }: { onDone: () => void }) {
  const s = useStyles();
  const [mode, setMode] = useState<'paste' | 'reference'>('paste');
  const [baseUrl, setBaseUrl] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [deployments, setDeployments] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [secretUri, setSecretUri] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ intent: 'success' | 'warning'; text: string } | null>(null);
  const [eps, setEps] = useState<ModelEndpointDoc[] | null>(null);
  const [gateways, setGateways] = useState<GatewayDoc[]>([]);
  const [replacing, setReplacing] = useState<ModelEndpointDoc | null>(null);

  const load = useCallback(async () => {
    const [e, g] = await Promise.all([listEndpoints(), listGatewaysForAccess()]);
    setEps((e.data?.endpoints ?? []).filter((x) => x.auth === 'key'));
    setGateways((g.data?.gateways ?? []).filter((x) => x.access.canRead));
  }, []);
  useEffect(() => { void load(); }, [load]);

  const ready = baseUrl.trim() && deployments.trim() && (mode === 'paste' ? apiKey.trim() : secretUri.trim());
  const submit = async () => {
    setBusy(true); setMsg(null);
    const r = await registerKeyEndpoint({
      baseUrl: baseUrl.trim(), displayName: displayName.trim() || undefined, deployments,
      ...(mode === 'paste' ? { apiKey } : { credentialSecretUri: secretUri.trim() }),
    });
    setBusy(false);
    if (!r.ok) { setMsg({ intent: 'warning', text: r.error ?? `Registration failed (HTTP ${r.status}).` }); return; }
    // The key leaves this component's state the moment the server has it.
    setApiKey(''); setSecretUri(''); setBaseUrl(''); setDisplayName(''); setDeployments('');
    setMsg({ intent: 'success', text: `Registered ${r.data?.displayName ?? 'the endpoint'}. The key is stored in Key Vault and is not shown again.` });
    void load(); onDone();
  };

  return (
    <div className={s.root}>
      <div className={s.form}>
        <Body1>Register an Azure AI endpoint by URL when the gateway must call it with an API key. Loom writes the key to the environment Key Vault once and keeps only a reference; it is never shown or read back.</Body1>
        <Field label="Endpoint URL" required hint="https://<name>.openai.azure.com (also *.cognitiveservices.azure.com and *.services.ai.azure.com)">
          <Input value={baseUrl} onChange={(_, d) => setBaseUrl(d.value)} />
        </Field>
        <Field label="Display name (optional)"><Input value={displayName} onChange={(_, d) => setDisplayName(d.value)} /></Field>
        <Field label="Deployments" required hint="The deployment names this endpoint serves, separated by commas or new lines. They cannot be changed later.">
          <Textarea value={deployments} onChange={(_, d) => setDeployments(d.value)} />
        </Field>
        <Field label="Credential">
          <RadioGroup value={mode} onChange={(_, d) => setMode(d.value as 'paste' | 'reference')} layout="horizontal">
            <Radio value="paste" label="Paste an API key" />
            <Radio value="reference" label="Use a Key Vault secret" />
          </RadioGroup>
        </Field>
        {mode === 'paste' ? (
          <Field label="API key" required hint="Sent once over TLS and written to Key Vault. Not shown again.">
            <Input type="password" autoComplete="off" value={apiKey} onChange={(_, d) => setApiKey(d.value)} />
          </Field>
        ) : (
          <Field label="Key Vault secret identifier" required hint="https://<vault>/secrets/loom-apiplane-ref-<name> in the environment vault. Only secrets named loom-apiplane-ref-... can be referenced (opt-in). The key is not read, so no key check is run.">
            <Input value={secretUri} onChange={(_, d) => setSecretUri(d.value)} />
          </Field>
        )}
        {msg && <MessageBar intent={msg.intent} data-testid="key-register-message"><MessageBarBody>{msg.text}</MessageBarBody></MessageBar>}
        <div className={s.toolbar}><Button appearance="primary" disabled={busy || !ready} onClick={submit}>{busy ? 'Registering...' : 'Register endpoint'}</Button></div>
      </div>
      {eps === null ? <Spinner label="Loading key endpoints" /> : eps.length === 0 ? (
        <EmptyState icon={<Key24Regular />} title="No key endpoints yet" body="Endpoints you register with an API key appear here, with their stored secret reference, key check and vault access." />
      ) : (
        <TileGrid minTileWidth={360}>
          {eps.map((ep) => <KeyEndpointCard key={ep.id} ep={ep} gateways={gateways} onReplace={() => setReplacing(ep)} />)}
        </TileGrid>
      )}
      <ReplaceKeyDialog ep={replacing} onClose={() => setReplacing(null)} onDone={() => { setReplacing(null); void load(); }} />
    </div>
  );
}

export function RegisterView() {
  const s = useStyles();
  const [tab, setTab] = useState<'resource' | 'key'>('resource');
  return (
    <div className={s.root}>
      <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as 'resource' | 'key')}>
        <Tab value="resource">Azure AI by resource id</Tab>
        <Tab value="key">Azure AI with an API key</Tab>
      </TabList>
      {tab === 'resource' ? <ResourceIdTab onDone={() => undefined} /> : <KeyTab onDone={() => undefined} />}
    </div>
  );
}
