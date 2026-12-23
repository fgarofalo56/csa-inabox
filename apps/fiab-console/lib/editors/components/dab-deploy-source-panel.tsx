'use client';

/**
 * The Data API builder's "Deploy a new data source" panel, over
 * `/api/dab/deploy-source`. The route is for tenant admins; anyone else sees why.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Badge, Body1, Button, Caption1, Checkbox, Dropdown, Input, Label, MessageBar, MessageBarBody, MessageBarTitle,
  Option, Spinner, makeStyles, mergeClasses, tokens,
} from '@fluentui/react-components';
import { CloudAdd20Regular, ServerLink20Regular } from '@fluentui/react-icons';
import type { DabConfig } from '@/app/api/dab/_lib/dab-config-model';
import { clientFetch } from '@/lib/client-fetch';
import { EntraGroupPicker } from '@/lib/components/admin/entra-group-picker';
import { withServerReason } from '@/lib/components/ai-search/server-reason';

const useStyles = makeStyles({
  field: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
  row: { display: 'flex', gap: tokens.spacingHorizontalM, flexWrap: 'wrap', alignItems: 'flex-end' },
  card: {
    border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: tokens.borderRadiusLarge, padding: tokens.spacingHorizontalM,
    display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
    transitionProperty: 'box-shadow', transitionDuration: tokens.durationNormal, transitionTimingFunction: tokens.curveEasyEase,
    ':hover': { boxShadow: tokens.shadow16 },
  },
  cardHeader: { display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, color: tokens.colorBrandForeground1 },
  pillRow: { display: 'flex', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' },
  spaceBetween: { justifyContent: 'space-between' },
  remediation: { display: 'block', overflowWrap: 'anywhere' },
});

interface DeployStep { step: string; state: 'done' | 'gated' | 'error' | 'skipped'; detail: string; gate?: { missing: string } }

export function DeploySourcePanel({ itemId, mutate, onClose, onDeployed }: {
  itemId: string; mutate: (fn: (c: DabConfig) => DabConfig) => void; onClose: () => void; onDeployed: () => void;
}) {
  const s = useStyles();
  const [target, setTarget] = useState<'sql' | 'postgresql' | 'cosmos'>('sql');
  const [name, setName] = useState('');
  const [adminGroupSid, setAdminGroupSid] = useState('');
  const [registerPurview, setRegisterPurview] = useState(true);
  const [registerUc, setRegisterUc] = useState(false);
  const [busy, setBusy] = useState(false);
  const [caps, setCaps] = useState<any>(null);
  const [result, setResult] = useState<{ ok: boolean; steps?: DeployStep[]; error?: string; remediation?: any; source?: any } | null>(null);

  useEffect(() => {
    (async () => {
      try { const r = await clientFetch('/api/dab/deploy-source'); setCaps(await r.json()); } catch { /* non-fatal */ }
    })();
  }, []);

  const deploy = useCallback(async () => {
    setBusy(true); setResult(null);
    try {
      const r = await clientFetch('/api/dab/deploy-source', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ itemId, target, name: name.trim(), adminGroupSid: adminGroupSid.trim() || undefined, registerPurview, registerUnityCatalog: registerUc }),
      }, 170_000);
      const j = withServerReason(await r.json());
      setResult(j);
      if (j.ok && j.source) {
        // Register the freshly-deployed source so it's usable as a DAB source.
        mutate((c) => { c.sourceRef = { kind: j.source.kind, server: j.source.server, database: j.source.database }; return c; });
        onDeployed();
      }
    } catch (e: any) { setResult({ ok: false, error: e?.message || String(e) }); }
    finally { setBusy(false); }
  }, [itemId, target, name, adminGroupSid, registerPurview, registerUc, mutate, onDeployed]);

  const adminOnly = caps?.code === 'admin_only' ? (caps.reason || caps.error) : null;
  const sqlGate = caps?.capabilities?.sql?.gate;
  const purviewConfigured = caps?.registration?.purview?.configured;
  const ucConfigured = caps?.registration?.unityCatalog?.configured;

  return (
    <div className={s.card}>
      <div className={mergeClasses(s.row, s.spaceBetween)}>
        <span className={s.cardHeader}><ServerLink20Regular /><Caption1>Deploy a new data source &amp; register it</Caption1></span>
        <Button size="small" appearance="subtle" onClick={onClose}>Close</Button>
      </div>
      <Body1>
        Provision a relational source and hand it to this DAB API. SQL Database is created in-product (real ARM);
        PostgreSQL and Cosmos provision through the deploy-planner bicep and surface the exact knob + command.
      </Body1>
      <div className={s.row}>
        <div className={s.field}>
          <Label>Source type</Label>
          <Dropdown value={target} selectedOptions={[target]} onOptionSelect={(_, d) => setTarget(d.optionValue as any)}>
            <Option value="sql">Azure SQL Database</Option>
            <Option value="postgresql">PostgreSQL Flexible Server</Option>
            <Option value="cosmos">Cosmos DB</Option>
          </Dropdown>
        </div>
        <div className={s.field}>
          <Label>New database / resource name</Label>
          <Input value={name} onChange={(_, d) => setName(d.value)} placeholder="myapidb" />
        </div>
      </div>
      {adminOnly && (
        <MessageBar intent="warning"><MessageBarBody>
          <MessageBarTitle>Tenant admin needed</MessageBarTitle>
          {adminOnly}
        </MessageBarBody></MessageBar>
      )}
      {target === 'sql' && !adminOnly && (
        <>
          {sqlGate && (
            <MessageBar intent="warning"><MessageBarBody>
              <MessageBarTitle>SQL deploy gated</MessageBarTitle>
              Needs <code>{sqlGate.missing}</code>.
            </MessageBarBody></MessageBar>
          )}
          <div className={s.field}>
            <EntraGroupPicker label="SQL admin group (optional)" value={adminGroupSid} onChange={setAdminGroupSid} />
            <Caption1>
              Applied only when the server has no Entra admin yet; Loom never replaces an existing one. Leave blank to
              use the deploying user ({caps?.deployer?.upn || 'you'}) in that case.
            </Caption1>
          </div>
          <div className={s.pillRow}>
            <Checkbox label={`Register in Purview${purviewConfigured ? '' : ' (gated — not configured)'}`} checked={registerPurview} onChange={(_, d) => setRegisterPurview(d.checked === true)} />
            <Checkbox label={`Create Unity Catalog${ucConfigured ? '' : ' (gated — not configured)'}`} checked={registerUc} onChange={(_, d) => setRegisterUc(d.checked === true)} />
          </div>
        </>
      )}
      <div className={s.row}>
        <Button appearance="primary" icon={<CloudAdd20Regular />} onClick={deploy} disabled={busy || !name.trim() || !!adminOnly}>
          {busy ? 'Deploying…' : 'Deploy & register'}
        </Button>
        {busy && <Spinner size="tiny" />}
      </div>

      {result && !result.ok && (
        <MessageBar intent="warning"><MessageBarBody>
          <MessageBarTitle>Deploy gated / failed</MessageBarTitle>
          {result.error}
          {result.remediation && (
            <Caption1 className={s.remediation}>
              {result.remediation.message}
              {result.remediation.module && <><br />Module: <code>{result.remediation.module}</code></>}
              {result.remediation.command && <><br /><code>{result.remediation.command}</code></>}
            </Caption1>
          )}
        </MessageBarBody></MessageBar>
      )}
      {result?.ok && result.steps && (
        <div className={s.card}>
          <Caption1>Source created — registered as <code>{result.source?.database}</code> on <code>{result.source?.fqdn}</code> and selected as this API&apos;s source.</Caption1>
          {result.steps.map((st, i) => (
            <div key={i}>
              <Badge size="small" color={st.state === 'done' ? 'success' : st.state === 'error' ? 'danger' : st.state === 'gated' ? 'warning' : 'informative'}>{st.state}</Badge>
              {' '}<strong>{st.step}</strong> — {st.detail}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
