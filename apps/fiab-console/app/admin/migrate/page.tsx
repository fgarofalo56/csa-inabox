'use client';

/**
 * /admin/migrate — the inbound-migration ON-RAMP. Two tabs:
 *
 *   • Assess (M1) — point Loom at a Snowflake / Databricks Unity Catalog /
 *     Microsoft Fabric / Power BI estate, enumerate it, and render a
 *     MIGRATION-READINESS REPORT (per-object → Loom item type + effort). Real
 *     data via the audited BFF (/api/migrate/assess).
 *   • Copy in (M2) — build a copy plan from that report and land each assessed
 *     table into ADLS Bronze via a REAL Azure Data Factory Copy pipeline (the
 *     mirror substrate IN REVERSE), then materialize managed Delta in the target
 *     Loom lakehouse. Real data + a live progress monitor via /api/migrate/copy.
 *
 * A Fabric / Power BI estate is only ever a migration SOURCE — Loom itself has
 * no Fabric dependency; the default path reaches no Fabric host. Every
 * non-functional state is an HONEST gate (no fabricated counts) per no-vaporware.
 *
 * Snowflake is read through one of the caller's saved Loom connections, so the
 * page asks for no account URL and no token for it.
 *
 * UX baseline: guided empty states (no red on first open), Fluent v9 + Loom
 * tokens only, TileGrid / EmptyState primitives, flexWrap badge rows.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  Button, Caption1, Dropdown, Field, Input, MessageBar, MessageBarBody, MessageBarTitle, Option, Spinner,
  Subtitle2, Tab, TabList,
} from '@fluentui/react-components';
import { ArrowSwap24Regular, DatabaseArrowRight20Regular, Search20Regular } from '@fluentui/react-icons';
import { clientFetch } from '@/lib/client-fetch';
import { AdminShell } from '@/lib/components/admin-shell';
import { EmptyState } from '@/lib/components/empty-state';
import type { SavedConnection } from '@/lib/components/connections/use-connections';
import { MIGRATION_SOURCE_LABELS, type MigrationSourceType, type ReadinessReport } from '@/lib/migrate/assessment';
import { TranslatePanel } from './translate-panel';
import { ReportView } from './report-view';
import { CopyInTab } from './copy-tab';
import { SnowflakeConnectionField, assessSignInProblem } from './snowflake-connection-field';
import { useStyles } from './styles';
import { GATE_REGISTRY_HREF, inAppHref } from './in-app-href';

const SOURCE_TYPES: MigrationSourceType[] = ['snowflake', 'databricks-uc', 'fabric', 'powerbi'];

// ── Assess tab state ────────────────────────────────────────────────────────

interface AssessState {
  loading: boolean;
  report?: ReadinessReport;
  infraGate?: { title: string; remediation: string; fixItHref: string };
  connectorGate?: { message: string; prerequisite: string[]; fixItHref?: string };
  error?: string;
}

async function assess(body: Record<string, unknown>) {
  const res = await clientFetch('/api/migrate/assess', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, 90_000);
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

export default function MigratePage() {
  const styles = useStyles();
  const [tab, setTab] = useState<'assess' | 'copy' | 'translate'>('assess');

  // Assess state
  const [sourceType, setSourceType] = useState<MigrationSourceType>('snowflake');
  const [host, setHost] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [catalog, setCatalog] = useState('');
  const [token, setToken] = useState('');
  const [state, setState] = useState<AssessState>({ loading: false });

  // Snowflake: a saved connection, shared by the Assess and Copy in tabs.
  const [sfConnection, setSfConnection] = useState<SavedConnection | null>(null);
  const [sfDatabase, setSfDatabase] = useState('');
  const [assessedWith, setAssessedWith] = useState<SavedConnection | null>(null);
  const isSnowflake = sourceType === 'snowflake';
  const signInProblem = isSnowflake && sfConnection ? assessSignInProblem(sfConnection) : null;

  // ── Databricks workspace DISCOVERY (#3586) ───────────────────────────────
  //
  // The Workspace-URL field used to be free text. For DATABRICKS that was wrong: `lib/azure/databricks-discovery.ts`
  // walks every target subscription for Microsoft.Databricks/workspaces and
  // returns `properties.workspaceUrl` for each, and two BFF routes already
  // consume it. auto-bind-by-default.md says the platform supplies what it can
  // enumerate, which is exactly why setup-identity-step.tsx was DECLINED in
  // #3579 for asking the user to type a GUID it could have discovered.
  //
  // BUT A MIGRATION SOURCE MAY LEGITIMATELY BE UNREACHABLE — another tenant,
  // another cloud, an estate this deployment's identity has no Reader on. So
  // this is the hybrid the repo already ships twice (api-marketplace's APIM
  // dropdown + paste-your-own, workspace-egress-pane's service tags): a picker
  // over real discovery PLUS an explicit "Other / not in this estate" that
  // reveals the free-text box. Discovery returning nothing or erroring falls
  // back to free text rather than dead-ending (ux-baseline.md G2).
  const [dbxWorkspaces, setDbxWorkspaces] = useState<
    { name: string; workspaceUrl: string; location?: string }[] | null
  >(null);
  const [dbxDiscoveryError, setDbxDiscoveryError] = useState<string | null>(null);
  const [dbxDiscovering, setDbxDiscovering] = useState(false);
  /** true = the user chose "Other / not in this estate", so `host` is free text. */
  const [dbxManual, setDbxManual] = useState(false);

  async function runAssess() {
    setState({ loading: true });
    try {
      let body: Record<string, unknown>;
      if (isSnowflake) {
        body = {
          sourceType, connectionId: sfConnection?.id,
          ...(sfDatabase.trim() ? { database: sfDatabase.trim() } : {}),
        };
      } else {
        const connection: Record<string, string> = {};
        if (host.trim()) connection.host = host.trim();
        if (workspaceId.trim()) connection.workspaceId = workspaceId.trim();
        if (catalog.trim()) connection.catalog = catalog.trim();
        if (token.trim()) connection.token = token.trim();
        body = { sourceType, connection };
      }
      const usedConnection = isSnowflake ? sfConnection : null;
      const { status, json } = await assess(body);
      if (status === 503 && json?.gate) {
        setState({ loading: false, infraGate: { title: json.gate.title, remediation: json.gate.remediation, fixItHref: inAppHref(json.gate.fixItHref, GATE_REGISTRY_HREF) } });
        return;
      }
      if (json?.ok === false && json?.gated && json?.gate) {
        setState({
          loading: false,
          connectorGate: {
            message: json.gate.remediation || json.gate.message,
            prerequisite: json.gate.missing || json.gate.prerequisite || [],
            fixItHref: json.gate.fixItHref,
          },
        });
        return;
      }
      if (json?.report) {
        setAssessedWith(usedConnection);
        setState({ loading: false, report: json.report as ReadinessReport });
        return;
      }
      setState({ loading: false, error: json?.error || `Assessment failed (${status}).` });
    } catch (e) {
      setState({ loading: false, error: (e as Error)?.message || 'Assessment failed.' });
    }
  }

  const showHost = sourceType === 'databricks-uc';
  const showWorkspace = sourceType === 'fabric' || sourceType === 'powerbi';
  const showCatalog = sourceType === 'databricks-uc';

  // Discover once, lazily, the first time Databricks is selected. The route is
  // the one two other surfaces already use; `discoverableWorkspaces` is a REAL
  // listDatabricksWorkspaces() result (no mock array), and `discoveryError` is
  // the soft-fail reason when the identity cannot read ARM.
  useEffect(() => {
    if (sourceType !== 'databricks-uc' || dbxWorkspaces !== null || dbxDiscovering) return;
    let cancelled = false;
    setDbxDiscovering(true);
    (async () => {
      try {
        const res = await clientFetch('/api/catalog/metastores');
        const json = await res.json().catch(() => null);
        if (cancelled) return;
        const rows = Array.isArray(json?.discoverableWorkspaces) ? json.discoverableWorkspaces : [];
        setDbxWorkspaces(rows);
        // R7 — report what was established. "No workspaces" and "could not
        // look" are different facts and only one of them is the estate's.
        setDbxDiscoveryError(
          json?.discoveryError
            ? String(json.discoveryError)
            : (!res.ok ? `Workspace discovery returned HTTP ${res.status}.` : null),
        );
        if (rows.length === 0) setDbxManual(true);
      } catch (e) {
        if (cancelled) return;
        setDbxWorkspaces([]);
        setDbxDiscoveryError((e as Error)?.message || 'Workspace discovery could not be reached.');
        setDbxManual(true);
      } finally {
        if (!cancelled) setDbxDiscovering(false);
      }
    })();
    return () => { cancelled = true; };
  }, [sourceType, dbxWorkspaces, dbxDiscovering]);

  /** The Databricks branch shows a picker only when discovery actually found some. */
  const dbxPickable = sourceType === 'databricks-uc' && !dbxManual && (dbxWorkspaces?.length ?? 0) > 0;
  const OTHER_WORKSPACE = '__other__';

  return (
    <AdminShell
      sectionTitle="Migrate"
      learn={{
        title: 'Estate migration on-ramp',
        content:
          'Point Loom at a Snowflake, Databricks Unity Catalog, Microsoft Fabric, or Power BI estate. Assess produces a migration-readiness report (every object mapped to a Loom item type). Copy in lands the assessed tables into your lake via a real Azure Data Factory Copy pipeline and materializes managed Delta — no Microsoft Fabric required. A Fabric or Power BI estate is only ever a migration SOURCE.',
      }}
    >
      <div className={styles.root}>
        <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as 'assess' | 'copy' | 'translate')}>
          <Tab value="assess" icon={<ArrowSwap24Regular />}>Assess</Tab>
          <Tab value="copy" icon={<DatabaseArrowRight20Regular />}>Copy in</Tab>
          <Tab value="translate">Translate</Tab>
        </TabList>

        {tab === 'assess' && (
          <>
            {/* Source connection picker */}
            <div className={styles.section}>
              <div className={styles.badgeRow}>
                <ArrowSwap24Regular />
                <Subtitle2>Connect a source estate</Subtitle2>
              </div>
              {isSnowflake && (
                <SnowflakeConnectionField
                  value={sfConnection}
                  onSelect={(c) => { setSfConnection(c); setSfDatabase(''); }}
                />
              )}
              {signInProblem && (
                <MessageBar intent="warning" layout="multiline">
                  <MessageBarBody>
                    <MessageBarTitle>This connection cannot be used to assess</MessageBarTitle>
                    {signInProblem}
                  </MessageBarBody>
                </MessageBar>
              )}
              <div className={styles.toolbar}>
                <Field label="Source type" className={styles.sourceType}>
                  <Dropdown
                    value={MIGRATION_SOURCE_LABELS[sourceType]}
                    selectedOptions={[sourceType]}
                    aria-label="Source type"
                    onOptionSelect={(_, d) => setSourceType((d.optionValue as MigrationSourceType) || 'snowflake')}
                  >
                    {SOURCE_TYPES.map((s) => <Option key={s} value={s}>{MIGRATION_SOURCE_LABELS[s]}</Option>)}
                  </Dropdown>
                </Field>
                <div className={styles.formGrid}>
                  {showHost && (dbxPickable ? (
                    /* #3586 — real discovery, plus an escape hatch. */
                    <Field
                      label="Workspace URL"
                      hint={`${dbxWorkspaces!.length} Databricks workspace(s) discovered in this estate.`}
                    >
                      <Dropdown
                        value={host || 'Select a workspace'}
                        selectedOptions={host ? [host] : []}
                        aria-label="Databricks workspace"
                        onOptionSelect={(_, d) => {
                          if (d.optionValue === OTHER_WORKSPACE) { setDbxManual(true); setHost(''); return; }
                          setHost(d.optionValue || '');
                        }}
                      >
                        {dbxWorkspaces!.map((w) => (
                          <Option key={w.workspaceUrl} value={`https://${w.workspaceUrl}`}>
                            {`${w.name} — ${w.workspaceUrl}${w.location ? ` (${w.location})` : ''}`}
                          </Option>
                        ))}
                        <Option value={OTHER_WORKSPACE}>Other / not in this estate…</Option>
                      </Dropdown>
                    </Field>
                  ) : (
                    <Field
                      label="Workspace URL"
                      hint={
                        dbxDiscovering
                          ? 'Looking for Databricks workspaces in this estate…'
                          : dbxDiscoveryError
                            ? `Discovery could not run: ${dbxDiscoveryError} Enter the workspace URL directly.`
                            : dbxWorkspaces && dbxWorkspaces.length === 0
                              ? 'No Databricks workspaces are readable from this deployment — a source in another tenant or cloud is entered here.'
                              : undefined
                      }
                    >
                      <Input value={host} onChange={(_, d) => setHost(d.value)} placeholder="https://adb-<id>.azuredatabricks.net" />
                    </Field>
                  ))}
                  {showWorkspace && (
                    <Field label="Workspace / group id">
                      <Input value={workspaceId} onChange={(_, d) => setWorkspaceId(d.value)} placeholder="00000000-0000-0000-0000-000000000000" />
                    </Field>
                  )}
                  {showCatalog && (
                    <Field label="Catalog">
                      <Input value={catalog} onChange={(_, d) => setCatalog(d.value)} placeholder="main" />
                    </Field>
                  )}
                  {isSnowflake && (
                    <Field label="Database" hint="Leave empty to use the connection's database. Use double quotes to keep letter case.">
                      <Input value={sfDatabase} onChange={(_, d) => setSfDatabase(d.value)}
                        placeholder={sfConnection?.database || 'ANALYTICS_DB'} />
                    </Field>
                  )}
                  {!isSnowflake && (
                    <Field label="Access token / PAT (Key Vault ref)" hint="Stored + resolved server-side; never rendered back.">
                      <Input type="password" value={token} onChange={(_, d) => setToken(d.value)} placeholder="@Microsoft.KeyVault(SecretUri=…) or a PAT" />
                    </Field>
                  )}
                </div>
                <Button appearance="primary" icon={<Search20Regular />} onClick={runAssess}
                  disabled={state.loading || (isSnowflake && (!sfConnection || !!signInProblem))}>
                  {state.loading ? <Spinner size="tiny" /> : 'Assess'}
                </Button>
              </div>
              <Caption1 className={styles.tileLabel}>
                The reader runs in-boundary. A source whose connection isn&apos;t provided yet is honestly gated — you&apos;ll see exactly what to supply, never a fabricated count.
              </Caption1>
            </div>

            {state.infraGate && (
              <MessageBar intent="warning" layout="multiline">
                <MessageBarBody>
                  <MessageBarTitle>Estate reader not configured</MessageBarTitle>
                  {state.infraGate.remediation}{' '}
                  <Link href={state.infraGate.fixItHref}>Fix it in the gate registry →</Link>
                </MessageBarBody>
              </MessageBar>
            )}
            {state.connectorGate && (
              <MessageBar intent="warning" layout="multiline">
                <MessageBarBody>
                  <MessageBarTitle>Source connection required</MessageBarTitle>
                  {state.connectorGate.message}
                  {state.connectorGate.fixItHref === '/connections' && <> <Link href="/connections">Open Connections →</Link></>}
                  {state.connectorGate.prerequisite.length > 0 && (
                    <> Provide: <span className={styles.mono}>{state.connectorGate.prerequisite.join(', ')}</span>.</>
                  )}
                </MessageBarBody>
              </MessageBar>
            )}
            {state.error && (
              <MessageBar intent="error" layout="multiline">
                <MessageBarBody><MessageBarTitle>Assessment failed</MessageBarTitle>{state.error}</MessageBarBody>
              </MessageBar>
            )}

            {state.loading && <Spinner label="Enumerating the source estate…" />}
            {state.report && <ReportView key={state.report.generatedAt} report={state.report} onCopyIn={() => setTab('copy')} />}

            {/* With no Snowflake connection picked, the picker is the guide. */}
            {(!isSnowflake || sfConnection) && !state.loading && !state.report && !state.infraGate && !state.connectorGate && !state.error && (
              <EmptyState
                icon={<DatabaseArrowRight20Regular />}
                title="Assess a source estate to begin"
                body="Pick a source type above, provide its connection, and select Assess. Loom enumerates the estate and produces a migration-readiness report — every object mapped to a Loom item type with a 1:1 / needs-review effort flag."
              />
            )}
          </>
        )}

        {tab === 'copy' && (
          <CopyInTab
            report={state.report}
            assessError={state.error}
            onGoAssess={() => setTab('assess')}
            connection={sfConnection}
            onSelectConnection={setSfConnection}
            assessedWith={assessedWith}
          />
        )}
        {tab === 'translate' && <TranslatePanel />}
      </div>
    </AdminShell>
  );
}
