'use client';

import { clientFetch } from '@/lib/client-fetch';
import { typePropertiesOf } from '@/lib/pipeline/linked-service-fields';
/**
 * ManagePanel — the ADF "Manage" hub surfaced as a dialog from the data
 * pipeline editor ribbon (ADF only).
 *
 * Three tabs mirroring the Azure Data Factory Manage hub:
 *   - Linked services      — connection definitions (AzureBlobStorage,
 *                            AzureSqlDatabase, or an advanced JSON typeProperties)
 *   - Datasets             — typed views over a linked service
 *   - Integration runtimes — the compute (Managed | SelfHosted) with start/stop
 *
 * Every list/create/delete/lifecycle call hits the real factory-level BFF
 * routes (/api/adf/linked-services | /datasets | /integration-runtimes) which
 * call ARM REST. When the factory env isn't configured those routes 503 with
 * `code:'not_configured'` + `missing` and we render an honest infra-gate
 * MessageBar naming the exact env var. No mocks.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Dialog, DialogSurface, DialogTitle, DialogBody, DialogContent, DialogActions,
  Tab, TabList, Button, Input, Field, Dropdown, Option, Switch,
  Table, TableHeader, TableRow, TableHeaderCell, TableBody, TableCell,
  Badge, Caption1, Subtitle2, Spinner,
  MessageBar, MessageBarBody, MessageBarTitle,
  tokens,
} from '@fluentui/react-components';
import {
  Add20Regular, Delete20Regular, ArrowSync20Regular, Play20Regular, Stop20Regular,
} from '@fluentui/react-icons';
import {
  DS_TYPES, FILE_DS_TYPES, TABLE_DS_TYPES, buildDatasetTypeProperties,
} from '@/lib/azure/adf-dataset-builder';

type ManageTab = 'linked-services' | 'datasets' | 'integration-runtimes';

// ADF GET returns nested `properties.type`; Synapse GET returns a flat `type`.
// Rows tolerate both so the Type column renders on either backend.
interface LinkedServiceRow { name: string; type?: string; properties?: { type?: string; description?: string } }
interface DatasetRow { name: string; type?: string; properties?: { type?: string; linkedServiceName?: { referenceName?: string } } }
interface RuntimeRow { name: string; type?: string; description?: string; state?: string }

interface GateState { missing: string }

// Backend-aware routes. ADF exposes linked services + datasets + integration
// runtimes (factory-scoped); Synapse exposes the same, with workspace-scoped
// integration runtimes (Microsoft.Synapse/workspaces/integrationRuntimes via
// /api/synapse/integration-runtimes). The scaled self-hosted IR VMSS card below
// is ADF-specific and stays ADF-only.
const ROUTES = {
  adf: {
    ls: '/api/adf/linked-services',
    ds: '/api/adf/datasets',
    ir: '/api/adf/integration-runtimes',
  },
  synapse: {
    ls: '/api/synapse/linkedservices',
    ds: '/api/synapse/datasets',
    ir: '/api/synapse/integration-runtimes',
  },
} as const;

export type ManageBackend = 'adf' | 'synapse';

// Guided linked-service connectors (no raw JSON — see loom_no_freeform_config).
// `typePropertiesOf` turns the fields into ADF/Synapse `typeProperties`. The CUSTOM option lets an
// advanced user add any connector via a structured key/value table (still no
// freeform JSON blob).
interface LsField { key: string; label: string; placeholder?: string; hint?: string; secret?: boolean; required?: boolean }
interface LsForm { value: string; label: string; fields: LsField[] }

const CUSTOM_LS = '__custom__';

const PASSWORD: LsField = { key: 'password', label: 'Password', secret: true, hint: 'Leave blank for a sign-in with an identity, which needs the Scale role.' };
const ACCOUNT_KEY: LsField = { key: 'accountKey', label: 'Account key', secret: true };
/** Azure SQL and the dedicated pool of Synapse take the same settings. */
const AZURE_SQL: LsField[] = [
  { key: 'connectionString', label: 'Connection string', required: true, placeholder: 'Server=tcp:…;Database=…;User ID=…;', hint: 'Without the password or key, which goes in its own field.' },
  PASSWORD,
];

const LS_FORMS: LsForm[] = [
  { value: 'AzureBlobStorage', label: 'Azure Blob Storage', fields: [
    { key: 'connectionString', label: 'Connection string', required: true, placeholder: 'DefaultEndpointsProtocol=https;AccountName=…', hint: 'Without the password or key, which goes in its own field.' },
    ACCOUNT_KEY ] },
  { value: 'AzureBlobFS', label: 'ADLS Gen2 (Data Lake Storage)', fields: [
    { key: 'url', label: 'Endpoint URL', required: true, placeholder: 'https://<account>.dfs.core.windows.net' },
    { ...ACCOUNT_KEY, hint: 'Leave blank to use the Console managed identity (recommended).' } ] },
  { value: 'AzureSqlDatabase', label: 'Azure SQL Database', fields: AZURE_SQL },
  { value: 'AzureSqlDW', label: 'Azure Synapse (dedicated SQL)', fields: AZURE_SQL },
  { value: 'CosmosDb', label: 'Azure Cosmos DB', fields: [
    { key: 'connectionString', label: 'Connection string', required: true, placeholder: 'AccountEndpoint=…;Database=…', hint: 'Without the password or key, which goes in its own field.' },
    ACCOUNT_KEY ] },
  { value: 'AzurePostgreSql', label: 'Azure Database for PostgreSQL', fields: [
    { key: 'connectionString', label: 'Connection string', required: true, placeholder: 'host=…;port=5432;database=…;user=…;sslmode=require', hint: 'Without the password or key, which goes in its own field.' },
    PASSWORD ] },
  { value: 'AzureKeyVault', label: 'Azure Key Vault', fields: [
    { key: 'baseUrl', label: 'Vault base URL', required: true, placeholder: 'https://<vault>.vault.azure.net/' } ] },
  { value: 'AzureDatabricks', label: 'Azure Databricks', fields: [
    { key: 'domain', label: 'Workspace URL', required: true, placeholder: 'https://adb-….azuredatabricks.net' },
    { key: 'accessToken', label: 'Access token', secret: true, required: true },
    { key: 'existingClusterId', label: 'Existing cluster ID', hint: 'Optional — leave blank to use job clusters.' } ] },
  { value: 'RestService', label: 'REST endpoint', fields: [
    { key: 'url', label: 'Base URL', required: true, placeholder: 'https://api.example.com' } ] },
  { value: 'Snowflake', label: 'Snowflake', fields: [
    { key: 'connectionString', label: 'Connection string', secret: true, required: true, placeholder: 'jdbc:snowflake://<account>.snowflakecomputing.com/?user=…&db=…&warehouse=…' } ] },
  { value: 'AmazonS3', label: 'Amazon S3', fields: [
    { key: 'accessKeyId', label: 'Access key ID', required: true },
    { key: 'secretAccessKey', label: 'Secret access key', secret: true, required: true } ] },
];

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  try { return text ? JSON.parse(text) : {}; } catch { return { ok: false, error: text || `HTTP ${res.status}` }; }
}

export function ManagePanel({ open, onOpenChange, backend = 'adf' }: { open: boolean; onOpenChange: (open: boolean) => void; backend?: ManageBackend }) {
  const LS_ROUTE = ROUTES[backend].ls;
  const DS_ROUTE = ROUTES[backend].ds;
  const IR_ROUTE = ROUTES[backend].ir;
  // Integration runtimes are now wired for BOTH backends (ADF factory-scoped,
  // Synapse workspace-scoped). The scaled self-hosted IR VMSS card is ADF-only.
  const showIr = true;
  const showScaledShir = backend === 'adf';
  const backendLabel = backend === 'adf' ? 'Data Factory' : 'Synapse workspace';
  const [tab, setTab] = useState<ManageTab>('linked-services');

  // Shared infra-gate (set whenever any route returns 503 not_configured).
  const [gate, setGate] = useState<GateState | null>(null);

  // ---- Linked services ----
  const [lsList, setLsList] = useState<LinkedServiceRow[]>([]);
  const [lsLoading, setLsLoading] = useState(false);
  const [lsError, setLsError] = useState<string | null>(null);
  const [lsName, setLsName] = useState('');
  const [lsType, setLsType] = useState('AzureBlobStorage');
  // Field values for the selected connector form, keyed by field.key.
  const [lsFields, setLsFields] = useState<Record<string, string>>({});
  // Custom connector (structured, no JSON): a type token + key/value rows.
  const [lsCustomType, setLsCustomType] = useState('');
  const [lsKv, setLsKv] = useState<{ key: string; value: string }[]>([{ key: '', value: '' }]);
  const [lsBusy, setLsBusy] = useState(false);

  // ---- Datasets ----
  const [dsList, setDsList] = useState<DatasetRow[]>([]);
  const [dsLoading, setDsLoading] = useState(false);
  const [dsError, setDsError] = useState<string | null>(null);
  const [dsName, setDsName] = useState('');
  const [dsType, setDsType] = useState('DelimitedText');
  const [dsLinkedService, setDsLinkedService] = useState('');
  // Guided dataset config (no raw typeProperties JSON — loom_no_freeform_config).
  const [dsContainer, setDsContainer] = useState('');
  const [dsFolder, setDsFolder] = useState('');
  const [dsFile, setDsFile] = useState('');
  const [dsColumnDelimiter, setDsColumnDelimiter] = useState(',');
  const [dsFirstRowHeader, setDsFirstRowHeader] = useState(true);
  const [dsQuoteChar, setDsQuoteChar] = useState('"');
  const [dsEscapeChar, setDsEscapeChar] = useState('\\');
  const [dsCompression, setDsCompression] = useState('none');
  const [dsSchema, setDsSchema] = useState('');
  const [dsTable, setDsTable] = useState('');
  const [dsBusy, setDsBusy] = useState(false);

  // ---- Integration runtimes ----
  const [irList, setIrList] = useState<RuntimeRow[]>([]);
  const [irLoading, setIrLoading] = useState(false);
  const [irError, setIrError] = useState<string | null>(null);
  const [irName, setIrName] = useState('');
  const [irType, setIrType] = useState<'Managed' | 'SelfHosted'>('SelfHosted');
  const [irBusy, setIrBusy] = useState(false);

  // ---- Scaled self-hosted IR (VMSS, scale-to-0) ----
  interface ShirStatus { name: string; capacity: number; nodeCount: number; runningNodes: number; state: string; provisioningState?: string }
  const [shir, setShir] = useState<ShirStatus | null>(null);
  const [shirGate, setShirGate] = useState<string | null>(null);
  const [shirBusy, setShirBusy] = useState(false);
  const [shirError, setShirError] = useState<string | null>(null);

  function applyGate(body: any): boolean {
    if (body?.code === 'not_configured' && body?.missing) {
      setGate({ missing: body.missing });
      return true;
    }
    return false;
  }

  // -------------------- loaders --------------------
  const loadLs = useCallback(async () => {
    setLsLoading(true); setLsError(null);
    try {
      const res = await clientFetch(LS_ROUTE);
      const body = await readJson(res);
      if (applyGate(body)) { setLsList([]); return; }
      if (!body.ok) { setLsError(body?.reason || body?.error || 'failed to list linked services'); setLsList([]); return; }
      setGate(null);
      setLsList(Array.isArray(body.linkedServices) ? body.linkedServices : []);
    } catch (e: any) { setLsError(e?.message || String(e)); }
    finally { setLsLoading(false); }
  }, []);

  const loadDs = useCallback(async () => {
    setDsLoading(true); setDsError(null);
    try {
      const res = await clientFetch(DS_ROUTE);
      const body = await readJson(res);
      if (applyGate(body)) { setDsList([]); return; }
      if (!body.ok) { setDsError(body?.reason || body?.error || 'failed to list datasets'); setDsList([]); return; }
      setGate(null);
      setDsList(Array.isArray(body.datasets) ? body.datasets : []);
    } catch (e: any) { setDsError(e?.message || String(e)); }
    finally { setDsLoading(false); }
  }, []);

  const loadIr = useCallback(async () => {
    setIrLoading(true); setIrError(null);
    try {
      const res = await clientFetch(IR_ROUTE);
      const body = await readJson(res);
      if (applyGate(body)) { setIrList([]); return; }
      if (!body.ok) { setIrError(body?.reason || body?.error || 'failed to list integration runtimes'); setIrList([]); return; }
      setGate(null);
      setIrList(Array.isArray(body.runtimes) ? body.runtimes : []);
    } catch (e: any) { setIrError(e?.message || String(e)); }
    finally { setIrLoading(false); }
  }, []);

  // Load the active tab's data when opened / tab switched.
  useEffect(() => {
    if (!open) return;
    if (tab === 'linked-services') loadLs();
    else if (tab === 'datasets') { loadDs(); if (!lsList.length) loadLs(); }
    else if (showIr) { loadIr(); if (showScaledShir) loadShir(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  // -------------------- linked service create / delete --------------------
  const createLs = useCallback(async () => {
    if (!lsName.trim()) return;
    setLsBusy(true); setLsError(null);
    try {
      let type: string;
      let typeProperties: Record<string, unknown>;
      if (lsType === CUSTOM_LS) {
        type = lsCustomType.trim();
        if (!type) { setLsError('Connector type is required.'); setLsBusy(false); return; }
        typeProperties = typePropertiesOf(type, lsKv.filter((r) => r.key.trim()).map((r) => ({ key: r.key.trim(), value: r.value })));
      } else {
        const form = LS_FORMS.find((f) => f.value === lsType);
        if (!form) { setLsError('Select a connector type.'); setLsBusy(false); return; }
        type = form.value;
        const filled = form.fields.filter((f) => (lsFields[f.key] || '').trim());
        const missing = form.fields.find((f) => f.required && !filled.includes(f));
        if (missing) { setLsError(`${missing.label} is required.`); setLsBusy(false); return; }
        // A password may start or end with a space.
        typeProperties = typePropertiesOf(type, filled.map((f) => ({ key: f.key, secret: f.secret, value: f === PASSWORD ? lsFields[f.key] : lsFields[f.key].trim() })));
        // REST linked services require an authenticationType; default to Anonymous
        // when the user didn't specify one (matches ADF's "Anonymous" preset).
        if (type === 'RestService' && !('authenticationType' in typeProperties)) {
          typeProperties.authenticationType = 'Anonymous';
        }
      }
      const properties = { type, typeProperties };
      const res = await clientFetch(LS_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: lsName.trim(), properties }),
      });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setLsError(body?.reason || body?.error || 'create failed'); return; }
      setLsName(''); setLsFields({}); setLsCustomType(''); setLsKv([{ key: '', value: '' }]);
      await loadLs();
    } catch (e: any) { setLsError(e?.message || String(e)); }
    finally { setLsBusy(false); }
  }, [lsName, lsType, lsFields, lsCustomType, lsKv, LS_ROUTE, loadLs]);

  const deleteLs = useCallback(async (name: string) => {
    setLsBusy(true); setLsError(null);
    try {
      const res = await clientFetch(`${LS_ROUTE}?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setLsError(body?.reason || body?.error || 'delete failed'); return; }
      await loadLs();
    } catch (e: any) { setLsError(e?.message || String(e)); }
    finally { setLsBusy(false); }
  }, [loadLs]);

  // -------------------- dataset create / delete --------------------
  const createDs = useCallback(async () => {
    if (!dsName.trim() || !dsLinkedService) { setDsError('Name and a linked service are required.'); return; }
    setDsBusy(true); setDsError(null);
    try {
      // Build typeProperties from the guided fields — never raw JSON.
      const typeProperties = buildDatasetTypeProperties({
        type: dsType,
        linkedServiceType: lsList.find((l) => l.name === dsLinkedService)?.type,
        container: dsContainer,
        folder: dsFolder,
        file: dsFile,
        compression: dsCompression,
        columnDelimiter: dsColumnDelimiter,
        firstRowAsHeader: dsFirstRowHeader,
        quoteChar: dsQuoteChar,
        escapeChar: dsEscapeChar,
        schema: dsSchema,
        table: dsTable,
      });
      const properties = {
        type: dsType,
        linkedServiceName: { referenceName: dsLinkedService, type: 'LinkedServiceReference' as const },
        typeProperties,
      };
      const res = await clientFetch(DS_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: dsName.trim(), properties }),
      });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setDsError(body?.reason || body?.error || 'create failed'); return; }
      setDsName(''); setDsContainer(''); setDsFolder(''); setDsFile('');
      await loadDs();
    } catch (e: any) { setDsError(e?.message || String(e)); }
    finally { setDsBusy(false); }
  }, [dsName, dsType, dsLinkedService, lsList, dsContainer, dsFolder, dsFile,
      dsColumnDelimiter, dsFirstRowHeader, dsQuoteChar, dsEscapeChar, dsCompression, dsSchema, dsTable, loadDs]);

  const deleteDs = useCallback(async (name: string) => {
    setDsBusy(true); setDsError(null);
    try {
      const res = await clientFetch(`${DS_ROUTE}?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setDsError(body?.reason || body?.error || 'delete failed'); return; }
      await loadDs();
    } catch (e: any) { setDsError(e?.message || String(e)); }
    finally { setDsBusy(false); }
  }, [loadDs]);

  // -------------------- IR create / delete / lifecycle --------------------
  const createIr = useCallback(async () => {
    if (!irName.trim()) return;
    setIrBusy(true); setIrError(null);
    try {
      const properties = irType === 'Managed'
        ? { type: 'Managed' as const, typeProperties: { computeProperties: { location: 'AutoResolve' } } }
        : { type: 'SelfHosted' as const, typeProperties: {} };
      const res = await clientFetch(IR_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: irName.trim(), properties }),
      });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setIrError(body?.reason || body?.error || 'create failed'); return; }
      setIrName('');
      await loadIr();
    } catch (e: any) { setIrError(e?.message || String(e)); }
    finally { setIrBusy(false); }
  }, [irName, irType, loadIr]);

  const irLifecycle = useCallback(async (name: string, action: 'start' | 'stop') => {
    setIrBusy(true); setIrError(null);
    try {
      const res = await clientFetch(IR_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, action }),
      });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setIrError(body?.reason || body?.error || `${action} failed`); return; }
      await loadIr();
    } catch (e: any) { setIrError(e?.message || String(e)); }
    finally { setIrBusy(false); }
  }, [loadIr]);

  const deleteIr = useCallback(async (name: string) => {
    setIrBusy(true); setIrError(null);
    try {
      const res = await clientFetch(`${IR_ROUTE}?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
      const body = await readJson(res);
      if (applyGate(body)) return;
      if (!body.ok) { setIrError(body?.reason || body?.error || 'delete failed'); return; }
      await loadIr();
    } catch (e: any) { setIrError(e?.message || String(e)); }
    finally { setIrBusy(false); }
  }, [loadIr]);

  // -------------------- scaled self-hosted IR (VMSS) --------------------
  const loadShir = useCallback(async () => {
    setShirError(null);
    try {
      const res = await clientFetch('/api/loom/shir');
      const body = await readJson(res);
      if (body?.code === 'not_configured') { setShirGate(body?.reason || body?.error || 'SHIR not deployed'); setShir(null); return; }
      if (!body.ok) { setShirError(body?.reason || body?.error || 'failed to read SHIR'); setShir(null); return; }
      setShirGate(null);
      setShir(body as ShirStatus);
    } catch (e: any) { setShirError(e?.message || String(e)); }
  }, []);

  const scaleShir = useCallback(async (capacity: number) => {
    setShirBusy(true); setShirError(null);
    try {
      const res = await clientFetch('/api/loom/shir', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capacity }),
      });
      const body = await readJson(res);
      if (!body.ok) { setShirError(body?.reason || body?.error || 'scale failed'); return; }
      // Capacity change takes a moment to reflect; re-read after a short beat.
      setTimeout(() => { void loadShir(); }, 1500);
      await loadShir();
    } catch (e: any) { setShirError(e?.message || String(e)); }
    finally { setShirBusy(false); }
  }, [loadShir]);

  const gateBar = gate && (
    <MessageBar intent="warning">
      <MessageBarBody>
        <MessageBarTitle>{backendLabel} not configured</MessageBarTitle>
        Set <code>{gate.missing}</code> so the Loom console can reach a real {backendLabel}. The Manage
        surface stays here; resources appear once the {backend === 'adf' ? 'factory' : 'workspace'} is reachable.
      </MessageBarBody>
    </MessageBar>
  );

  const stateColor = (st?: string): 'success' | 'warning' | 'informative' | 'danger' => {
    if (!st) return 'informative';
    if (['Started', 'Online'].includes(st)) return 'success';
    if (['Starting', 'Stopping', 'Limited', 'NeedRegistration'].includes(st)) return 'warning';
    if (['Offline', 'AccessDenied'].includes(st)) return 'danger';
    return 'informative';
  };

  return (
    <Dialog open={open} onOpenChange={(_, d) => onOpenChange(d.open)}>
      <DialogSurface style={{ maxWidth: '920px', width: '92vw' }}>
        <DialogBody>
          <DialogTitle>Manage — {backendLabel} resources</DialogTitle>
          <DialogContent>
            <Caption1 style={{ display: 'block', marginBottom: tokens.spacingVerticalS, color: tokens.colorNeutralForeground3 }}>
              {backend === 'adf' ? 'Factory-level' : 'Workspace-level'} resources your pipeline activities
              reference. Every action below hits real{' '}
              {backend === 'adf' ? 'Azure Data Factory REST (api-version 2018-06-01).' : 'Synapse workspace dev REST.'}
            </Caption1>

            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as ManageTab)}
              style={{ borderBottom: `1px solid ${tokens.colorNeutralStroke2}`, marginBottom: tokens.spacingVerticalM }}>
              <Tab value="linked-services">Linked services</Tab>
              <Tab value="datasets">Datasets</Tab>
              {showIr && <Tab value="integration-runtimes">Integration runtimes</Tab>}
            </TabList>

            {gateBar}

            {/* ---------------- Linked services ---------------- */}
            {tab === 'linked-services' && !gate && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, marginBottom: tokens.spacingVerticalS }}>
                  <Subtitle2>Linked services ({lsList.length})</Subtitle2>
                  <Button size="small" appearance="subtle" icon={<ArrowSync20Regular />} onClick={loadLs} disabled={lsLoading}>Refresh</Button>
                  {lsLoading && <Spinner size="tiny" />}
                </div>
                <div style={{ overflow: 'auto', maxHeight: 200, marginBottom: tokens.spacingVerticalM }}>
                  <Table size="small" aria-label="Linked services">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Name</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Actions</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {lsList.length === 0 && <TableRow><TableCell colSpan={3}><Caption1>{lsLoading ? 'Loading…' : 'No linked services.'}</Caption1></TableCell></TableRow>}
                      {lsList.map((l) => (
                        <TableRow key={l.name}>
                          <TableCell><strong>{l.name}</strong></TableCell>
                          <TableCell><code>{l.properties?.type || l.type || '—'}</code></TableCell>
                          <TableCell>
                            <Button size="small" appearance="subtle" icon={<Delete20Regular />} disabled={lsBusy} onClick={() => deleteLs(l.name)}>Delete</Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Subtitle2>New linked service</Subtitle2>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
                  <Field label="Name"><Input value={lsName} onChange={(_, d) => setLsName(d.value)} placeholder="blob_landing" /></Field>
                  <Field label="Connector type">
                    <Dropdown
                      value={lsType === CUSTOM_LS ? 'Custom connector…' : (LS_FORMS.find((t) => t.value === lsType)?.label || '')}
                      selectedOptions={[lsType]}
                      onOptionSelect={(_, d) => { setLsType(d.optionValue || 'AzureBlobStorage'); setLsError(null); }}>
                      {LS_FORMS.map((t) => <Option key={t.value} value={t.value} text={t.label}>{t.label}</Option>)}
                      <Option key={CUSTOM_LS} value={CUSTOM_LS} text="Custom connector…">Custom connector…</Option>
                    </Dropdown>
                  </Field>
                </div>

                {lsType === CUSTOM_LS ? (
                  <div style={{ marginTop: tokens.spacingVerticalS }}>
                    <Field label="Connector type identifier" hint="The ADF/Synapse linked-service type, e.g. ServiceNow, Oracle, SapHana.">
                      <Input value={lsCustomType} onChange={(_, d) => setLsCustomType(d.value)} placeholder="ServiceNow" />
                    </Field>
                    <Caption1 style={{ display: 'block', marginTop: tokens.spacingVerticalS, marginBottom: tokens.spacingVerticalXS }}>Properties (key / value)</Caption1>
                    {lsKv.map((row, i) => (
                      <div key={i} style={{ display: 'flex', gap: tokens.spacingHorizontalS, marginBottom: tokens.spacingVerticalSNudge }}>
                        <Input style={{ flex: 1 }} placeholder="key (e.g. endpoint)" value={row.key}
                          onChange={(_, d) => setLsKv((rows) => rows.map((r, j) => (j === i ? { ...r, key: d.value } : r)))} />
                        <Input style={{ flex: 2 }} placeholder="value" value={row.value}
                          onChange={(_, d) => setLsKv((rows) => rows.map((r, j) => (j === i ? { ...r, value: d.value } : r)))} />
                        <Button size="small" appearance="subtle" icon={<Delete20Regular />} title="Remove property"
                          onClick={() => setLsKv((rows) => (rows.length > 1 ? rows.filter((_, j) => j !== i) : rows))} />
                      </div>
                    ))}
                    <Button size="small" appearance="subtle" icon={<Add20Regular />}
                      onClick={() => setLsKv((rows) => [...rows, { key: '', value: '' }])}>Add property</Button>
                  </div>
                ) : (
                  <div style={{ marginTop: tokens.spacingVerticalS, display: 'flex', flexDirection: 'column', gap: tokens.spacingHorizontalS }}>
                    {(LS_FORMS.find((f) => f.value === lsType)?.fields || []).map((f) => (
                      <Field key={f.key} label={f.required ? f.label : `${f.label} (optional)`} hint={f.hint}>
                        <Input
                          type={f.secret ? 'password' : 'text'}
                          value={lsFields[f.key] || ''}
                          placeholder={f.placeholder}
                          onChange={(_, d) => setLsFields((prev) => ({ ...prev, [f.key]: d.value }))}
                        />
                      </Field>
                    ))}
                  </div>
                )}

                <div style={{ marginTop: tokens.spacingVerticalM }}>
                  <Button appearance="primary" icon={<Add20Regular />} disabled={lsBusy || !lsName.trim()} onClick={createLs}>
                    {lsBusy ? 'Saving…' : 'Create linked service'}
                  </Button>
                </div>
                {lsError && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalM }}><MessageBarBody><MessageBarTitle>Linked service error</MessageBarTitle>{lsError}</MessageBarBody></MessageBar>}
              </>
            )}

            {/* ---------------- Datasets ---------------- */}
            {tab === 'datasets' && !gate && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, marginBottom: tokens.spacingVerticalS }}>
                  <Subtitle2>Datasets ({dsList.length})</Subtitle2>
                  <Button size="small" appearance="subtle" icon={<ArrowSync20Regular />} onClick={loadDs} disabled={dsLoading}>Refresh</Button>
                  {dsLoading && <Spinner size="tiny" />}
                </div>
                <div style={{ overflow: 'auto', maxHeight: 200, marginBottom: tokens.spacingVerticalM }}>
                  <Table size="small" aria-label="Datasets">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Name</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>Linked service</TableHeaderCell>
                      <TableHeaderCell>Actions</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {dsList.length === 0 && <TableRow><TableCell colSpan={4}><Caption1>{dsLoading ? 'Loading…' : 'No datasets.'}</Caption1></TableCell></TableRow>}
                      {dsList.map((d) => (
                        <TableRow key={d.name}>
                          <TableCell><strong>{d.name}</strong></TableCell>
                          <TableCell><code>{d.properties?.type || d.type || '—'}</code></TableCell>
                          <TableCell>{d.properties?.linkedServiceName?.referenceName || '—'}</TableCell>
                          <TableCell>
                            <Button size="small" appearance="subtle" icon={<Delete20Regular />} disabled={dsBusy} onClick={() => deleteDs(d.name)}>Delete</Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <Subtitle2>New dataset</Subtitle2>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
                  <Field label="Name"><Input value={dsName} onChange={(_, d) => setDsName(d.value)} placeholder="orders_csv" /></Field>
                  <Field label="Type">
                    <Dropdown value={dsType} selectedOptions={[dsType]} onOptionSelect={(_, d) => setDsType(d.optionValue || 'DelimitedText')}>
                      {DS_TYPES.map((t) => <Option key={t} value={t} text={t}>{t}</Option>)}
                    </Dropdown>
                  </Field>
                  <Field label="Linked service">
                    <Dropdown placeholder={lsList.length ? 'Select' : 'No linked services'} value={dsLinkedService}
                      selectedOptions={dsLinkedService ? [dsLinkedService] : []}
                      onOptionSelect={(_, d) => setDsLinkedService(d.optionValue || '')} disabled={!lsList.length}>
                      {lsList.map((l) => <Option key={l.name} value={l.name} text={l.name}>{l.name}</Option>)}
                    </Dropdown>
                  </Field>
                </div>
                {FILE_DS_TYPES.has(dsType) && (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
                      <Field label="Container / file system" hint="Top-level container or ADLS file system.">
                        <Input value={dsContainer} onChange={(_, d) => setDsContainer(d.value)} placeholder="raw" />
                      </Field>
                      <Field label="Folder path" hint="Directory within the container (optional).">
                        <Input value={dsFolder} onChange={(_, d) => setDsFolder(d.value)} placeholder="orders/2026" />
                      </Field>
                      <Field label="File name" hint="Single file, or blank for a folder dataset.">
                        <Input value={dsFile} onChange={(_, d) => setDsFile(d.value)} placeholder="orders.csv" />
                      </Field>
                    </div>
                    {dsType === 'DelimitedText' && (
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS, alignItems: 'end' }}>
                        <Field label="Column delimiter">
                          <Dropdown value={dsColumnDelimiter} selectedOptions={[dsColumnDelimiter]}
                            onOptionSelect={(_, d) => d.optionValue && setDsColumnDelimiter(d.optionValue)}>
                            <Option value=",">Comma (,)</Option>
                            <Option value={'\t'}>Tab</Option>
                            <Option value="|">Pipe (|)</Option>
                            <Option value=";">Semicolon (;)</Option>
                          </Dropdown>
                        </Field>
                        <Field label="Quote char"><Input value={dsQuoteChar} onChange={(_, d) => setDsQuoteChar(d.value)} /></Field>
                        <Field label="Escape char"><Input value={dsEscapeChar} onChange={(_, d) => setDsEscapeChar(d.value)} /></Field>
                        <Switch label="First row as header" checked={dsFirstRowHeader}
                          onChange={(_, d) => setDsFirstRowHeader(d.checked)} />
                      </div>
                    )}
                    <Field label="Compression" style={{ marginTop: tokens.spacingVerticalS, maxWidth: 240 }}>
                      <Dropdown value={dsCompression} selectedOptions={[dsCompression]}
                        onOptionSelect={(_, d) => d.optionValue && setDsCompression(d.optionValue)}>
                        <Option value="none">None</Option>
                        <Option value="gzip">gzip</Option>
                        <Option value="snappy">snappy</Option>
                        <Option value="bzip2">bzip2</Option>
                        <Option value="deflate">deflate</Option>
                      </Dropdown>
                    </Field>
                  </>
                )}
                {TABLE_DS_TYPES.has(dsType) && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
                    <Field label="Schema" hint="Database schema (e.g. dbo).">
                      <Input value={dsSchema} onChange={(_, d) => setDsSchema(d.value)} placeholder="dbo" />
                    </Field>
                    <Field label="Table">
                      <Input value={dsTable} onChange={(_, d) => setDsTable(d.value)} placeholder="orders" />
                    </Field>
                  </div>
                )}
                <div style={{ marginTop: tokens.spacingVerticalS }}>
                  <Button appearance="primary" icon={<Add20Regular />} disabled={dsBusy || !dsName.trim() || !dsLinkedService} onClick={createDs}>
                    {dsBusy ? 'Saving…' : 'Create dataset'}
                  </Button>
                </div>
                {dsError && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalM }}><MessageBarBody><MessageBarTitle>Dataset error</MessageBarTitle>{dsError}</MessageBarBody></MessageBar>}
              </>
            )}

            {/* ---------------- Integration runtimes ---------------- */}
            {tab === 'integration-runtimes' && !gate && (
              <>
                {/* Loom scaled self-hosted IR (VMSS, scale-to-0) — ADF-only */}
                {showScaledShir && (shirGate ? (
                  <MessageBar intent="info" style={{ marginBottom: tokens.spacingVerticalM }}>
                    <MessageBarBody><MessageBarTitle>Scaled self-hosted IR</MessageBarTitle>{shirGate}</MessageBarBody>
                  </MessageBar>
                ) : shir ? (
                  <div style={{ border: `1px solid ${tokens.colorNeutralStroke2}`, borderRadius: 6, padding: tokens.spacingVerticalM, marginBottom: tokens.spacingVerticalM, backgroundColor: tokens.colorNeutralBackground2 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, flexWrap: 'wrap' }}>
                      <Subtitle2>Scaled self-hosted IR</Subtitle2>
                      <Badge appearance="filled" color={shir.capacity === 0 ? 'informative' : (shir.runningNodes >= shir.capacity ? 'success' : 'warning')}>{shir.state}</Badge>
                      <Caption1>· {shir.name}</Caption1>
                      <Button size="small" appearance="subtle" icon={<ArrowSync20Regular />} onClick={loadShir} disabled={shirBusy} title="Refresh" />
                    </div>
                    <Caption1 style={{ display: 'block', marginTop: tokens.spacingVerticalXS, color: tokens.colorNeutralForeground3 }}>
                      A 4-node cluster that costs nothing while idle — start it before a run, stop it after. {shir.runningNodes}/{shir.capacity} node(s) online.
                    </Caption1>
                    <div style={{ display: 'flex', gap: tokens.spacingHorizontalS, marginTop: tokens.spacingVerticalS }}>
                      <Button size="small" appearance="primary" icon={<Play20Regular />} disabled={shirBusy || shir.capacity > 0} onClick={() => scaleShir(4)}>
                        {shirBusy ? 'Working…' : 'Start (scale to 4)'}
                      </Button>
                      <Button size="small" icon={<Stop20Regular />} disabled={shirBusy || shir.capacity === 0} onClick={() => scaleShir(0)}>Stop (scale to 0)</Button>
                    </div>
                    {shirError && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalS }}><MessageBarBody>{shirError}</MessageBarBody></MessageBar>}
                  </div>
                ) : null)}
                <div style={{ display: 'flex', alignItems: 'center', gap: tokens.spacingHorizontalS, marginBottom: tokens.spacingVerticalS }}>
                  <Subtitle2>Integration runtimes ({irList.length})</Subtitle2>
                  <Button size="small" appearance="subtle" icon={<ArrowSync20Regular />} onClick={loadIr} disabled={irLoading}>Refresh</Button>
                  {irLoading && <Spinner size="tiny" />}
                </div>
                <div style={{ overflow: 'auto', maxHeight: 220, marginBottom: tokens.spacingVerticalM }}>
                  <Table size="small" aria-label="Integration runtimes">
                    <TableHeader><TableRow>
                      <TableHeaderCell>Name</TableHeaderCell>
                      <TableHeaderCell>Type</TableHeaderCell>
                      <TableHeaderCell>State</TableHeaderCell>
                      <TableHeaderCell>Actions</TableHeaderCell>
                    </TableRow></TableHeader>
                    <TableBody>
                      {irList.length === 0 && <TableRow><TableCell colSpan={4}><Caption1>{irLoading ? 'Loading…' : 'No integration runtimes.'}</Caption1></TableCell></TableRow>}
                      {irList.map((r) => {
                        const isSelfHosted = r.type === 'SelfHosted';
                        return (
                          <TableRow key={r.name}>
                            <TableCell><strong>{r.name}</strong></TableCell>
                            <TableCell><code>{r.type || '—'}</code></TableCell>
                            <TableCell><Badge appearance="filled" color={stateColor(r.state)}>{r.state || '—'}</Badge></TableCell>
                            <TableCell>
                              <div style={{ display: 'flex', gap: tokens.spacingHorizontalXS }}>
                                <Button size="small" icon={<Play20Regular />} disabled={irBusy || !isSelfHosted} title={isSelfHosted ? 'Start node set' : 'Start only applies to Self-Hosted IRs'} onClick={() => irLifecycle(r.name, 'start')}>Start</Button>
                                <Button size="small" icon={<Stop20Regular />} disabled={irBusy || !isSelfHosted} title={isSelfHosted ? 'Stop node set' : 'Stop only applies to Self-Hosted IRs'} onClick={() => irLifecycle(r.name, 'stop')}>Stop</Button>
                                <Button size="small" appearance="subtle" icon={<Delete20Regular />} disabled={irBusy || r.name === 'AutoResolveIntegrationRuntime'} title={r.name === 'AutoResolveIntegrationRuntime' ? 'The default Azure IR cannot be deleted' : undefined} onClick={() => deleteIr(r.name)}>Delete</Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
                <Subtitle2>New integration runtime</Subtitle2>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: tokens.spacingHorizontalM, marginTop: tokens.spacingVerticalS }}>
                  <Field label="Name"><Input value={irName} onChange={(_, d) => setIrName(d.value)} placeholder="selfhosted-onprem" /></Field>
                  <Field label="Type">
                    <Dropdown value={irType} selectedOptions={[irType]} onOptionSelect={(_, d) => setIrType((d.optionValue as 'Managed' | 'SelfHosted') || 'SelfHosted')}>
                      <Option value="SelfHosted" text="SelfHosted">SelfHosted (on-prem / VM gateway)</Option>
                      <Option value="Managed" text="Managed">Managed (Azure-hosted)</Option>
                    </Dropdown>
                  </Field>
                </div>
                <Caption1 style={{ display: 'block', marginTop: tokens.spacingVerticalXS, color: tokens.colorNeutralForeground3 }}>
                  Self-Hosted IRs are created in a NeedRegistration state — install the gateway on a node and
                  register it with the auth key. Start/Stop control the node set once registered.
                </Caption1>
                <div style={{ marginTop: tokens.spacingVerticalS }}>
                  <Button appearance="primary" icon={<Add20Regular />} disabled={irBusy || !irName.trim()} onClick={createIr}>
                    {irBusy ? 'Saving…' : 'Create integration runtime'}
                  </Button>
                </div>
                {irError && <MessageBar intent="error" style={{ marginTop: tokens.spacingVerticalM }}><MessageBarBody><MessageBarTitle>Integration runtime error</MessageBarTitle>{irError}</MessageBarBody></MessageBar>}
              </>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={() => onOpenChange(false)}>Close</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
