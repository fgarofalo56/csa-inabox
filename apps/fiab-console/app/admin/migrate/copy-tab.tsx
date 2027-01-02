'use client';

/** The Copy in tab: plan preview, start, then the live monitor. */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Badge, Body1, Button, Caption1, Checkbox, MessageBar, MessageBarBody, MessageBarTitle, Spinner, Subtitle2,
  Table, TableBody, TableCell, TableHeader, TableHeaderCell, TableRow,
} from '@fluentui/react-components';
import { ArrowSync20Regular, DatabaseArrowRight20Regular, TableSimple20Regular } from '@fluentui/react-icons';
import { clientFetch } from '@/lib/client-fetch';
import { TileGrid } from '@/lib/components/ui/tile-grid';
import { EmptyState } from '@/lib/components/empty-state';
import type { SavedConnection } from '@/lib/components/connections/use-connections';
import { MIGRATION_SOURCE_LABELS, type ReadinessReport } from '@/lib/migrate/assessment';
import { buildCopyInPlan, type CopyInPlan } from '@/lib/migrate/copy-plan';
import type { CopyJobDoc, CopyObjectResult, CopyObjectStatus, CopyJobStatus } from '@/lib/migrate/copy-job-model';
import { SnowflakeConnectionField } from './snowflake-connection-field';
import { useStyles } from './styles';
import { GATE_REGISTRY_HREF, inAppHref } from './in-app-href';

// ── Copy-in tab: plan preview → start → live monitor ────────────────────────

const COPY_STATUS_COLOR: Record<CopyObjectStatus, 'success' | 'warning' | 'danger' | 'informative' | 'subtle'> = {
  succeeded: 'success', running: 'informative', pending: 'subtle', failed: 'danger', skipped: 'warning',
};
const JOB_STATUS_COLOR: Record<CopyJobStatus, 'success' | 'warning' | 'danger' | 'informative'> = {
  succeeded: 'success', partial: 'warning', running: 'informative', failed: 'danger', gated: 'warning',
};

async function postCopy(bodyObj: Record<string, unknown>) {
  const res = await clientFetch('/api/migrate/copy', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bodyObj),
  }, 90_000);
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

export function CopyInTab({ report, assessError, onGoAssess, connection, onSelectConnection, assessedWith }: {
  report?: ReadinessReport;
  /** Why the last assessment failed, if it did. */
  assessError?: string;
  onGoAssess: () => void;
  /** The Snowflake connection picked on either tab. */
  connection: SavedConnection | null;
  onSelectConnection: (conn: SavedConnection | null) => void;
  /** The connection the report was read with. */
  assessedWith?: SavedConnection | null;
}) {
  const styles = useStyles();
  const [busy, setBusy] = useState(false);
  const [gate, setGate] = useState<{ remediation: string; missing: string[]; fixItHref: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sourceNote, setSourceNote] = useState<string | null>(null);
  const [job, setJob] = useState<CopyJobDoc | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const plan: CopyInPlan | null = report ? buildCopyInPlan(report) : null;

  // The plan can be copied through another connection than the one it was read
  // with (a loader role, say), but that can also be another account with tables
  // of the same names. So it takes a confirmation naming both, and the
  // confirmation holds for this report and this pair only.
  const mismatch = report?.sourceType === 'snowflake' && assessedWith && connection && assessedWith.id !== connection.id
    ? { read: assessedWith, copy: connection, key: `${report.generatedAt}|${assessedWith.id}|${connection.id}` }
    : null;
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const unconfirmed = !!mismatch && confirmedKey !== mismatch.key;

  const poll = useCallback(async (migrationId: string) => {
    try {
      const res = await clientFetch(`/api/migrate/copy?migrationId=${encodeURIComponent(migrationId)}`, { method: 'GET' }, 90_000);
      const json = await res.json().catch(() => ({}));
      if (json?.job) setJob(json.job as CopyJobDoc);
    } catch { /* transient — keep last known state */ }
  }, []);

  // Poll while the job is still running; stop when it settles.
  useEffect(() => {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
    if (job && job.status === 'running' && job.migrationId) {
      pollRef.current = setInterval(() => poll(job.migrationId), 5000);
    }
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [job, poll]);

  async function start() {
    if (!report || unconfirmed) return;
    setBusy(true); setError(null); setGate(null); setSourceNote(null);
    try {
      const { status, json } = await postCopy({
        action: 'start', report,
        ...(report.sourceType === 'snowflake' && connection ? { connectionId: connection.id } : {}),
      });
      if (status === 503) { setError(json?.error || 'Copy-in is turned off.'); return; }
      if (json?.ok === false && json?.gated && json?.gate) {
        setGate({ remediation: json.gate.remediation, missing: json.gate.missing || [], fixItHref: inAppHref(json.gate.fixItHref, GATE_REGISTRY_HREF) });
        return;
      }
      if (json?.job) {
        setJob(json.job as CopyJobDoc);
        setSourceNote(typeof json.sourceNote === 'string' ? json.sourceNote : null);
        return;
      }
      setError(json?.error || `Copy-in failed to start (${status}).`);
    } catch (e) { setError((e as Error)?.message || 'Copy-in failed to start.'); }
    finally { setBusy(false); }
  }

  async function materialize(source: string) {
    if (!job) return;
    setBusy(true); setError(null);
    try {
      const { json } = await postCopy({ action: 'materialize', migrationId: job.migrationId, source });
      if (json?.job) setJob(json.job as CopyJobDoc);
      else setError(json?.error || 'Materialize failed.');
    } catch (e) { setError((e as Error)?.message || 'Materialize failed.'); }
    finally { setBusy(false); }
  }

  if (!report && assessError) {
    return (
      <>
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>The last assessment failed</MessageBarTitle>
            {assessError} There is no plan to copy until an assessment succeeds.
          </MessageBarBody>
        </MessageBar>
        <div><Button appearance="primary" onClick={onGoAssess}>Go to Assess</Button></div>
      </>
    );
  }

  if (!report) {
    return (
      <EmptyState
        icon={<DatabaseArrowRight20Regular />}
        title="Assess a source estate first"
        body="Copy-in works from a migration-readiness report. Run an assessment on the Assess tab, then return here to land its tables into your lake."
        primaryAction={{ label: 'Go to Assess', onClick: onGoAssess }}
      />
    );
  }

  return (
    <>
      {gate && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>Copy-in prerequisite required</MessageBarTitle>
            {gate.remediation}
            {gate.missing.length > 0 && <> Provide: <span className={styles.mono}>{gate.missing.join(', ')}</span>.</>}{' '}
            <Link href={gate.fixItHref}>
              {gate.fixItHref === '/connections' ? 'Open Connections →' : 'Fix it in the gate registry →'}
            </Link>
          </MessageBarBody>
        </MessageBar>
      )}
      {error && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody><MessageBarTitle>Copy-in error</MessageBarTitle>{error}</MessageBarBody>
        </MessageBar>
      )}

      {sourceNote && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody><MessageBarTitle>Where the rows come from</MessageBarTitle>{sourceNote}</MessageBarBody>
        </MessageBar>
      )}

      {!job && report.sourceType === 'snowflake' && (
        <div className={styles.section}>
          <div className={styles.badgeRow}><Subtitle2>Copy from</Subtitle2></div>
          <SnowflakeConnectionField value={connection} onSelect={onSelectConnection} use="copy" />
          {mismatch && (
            <>
              <MessageBar intent="warning" layout="multiline">
                <MessageBarBody>
                  <MessageBarTitle>A different connection</MessageBarTitle>
                  This plan was read with connection &quot;{mismatch.read.name}&quot;, not &quot;{mismatch.copy.name}&quot;.
                  The rows come from whatever &quot;{mismatch.copy.name}&quot; reaches. Confirm below, or assess the
                  source again.
                </MessageBarBody>
              </MessageBar>
              <Checkbox
                checked={!unconfirmed}
                onChange={(_, d) => setConfirmedKey(d.checked ? mismatch.key : null)}
                label={`Copy through "${mismatch.copy.name}" a plan that was read with "${mismatch.read.name}"`}
              />
            </>
          )}
        </div>
      )}

      {/* Plan KPIs */}
      {plan && (
        <TileGrid minTileWidth={220}>
          <div className={styles.tile}>
            <Caption1 className={styles.tileLabel}>Tables to copy</Caption1>
            <div className={styles.tileValue}>{plan.totals.copyable.toLocaleString()}</div>
            <div className={styles.badgeRow}>
              <Badge appearance="tint" color="brand">lakehouse: {plan.totals.byTargetKind.lakehouse}</Badge>
              <Badge appearance="tint" color="brand">warehouse: {plan.totals.byTargetKind.warehouse}</Badge>
            </div>
          </div>
          <div className={styles.tile}>
            <Caption1 className={styles.tileLabel}>Handled elsewhere</Caption1>
            <div className={styles.tileValue}>{plan.totals.skipped.toLocaleString()}</div>
            <Caption1 className={styles.tileLabel}>views / models / notebooks → M3 &amp; item migrators</Caption1>
          </div>
          <div className={styles.tile}>
            <Caption1 className={styles.tileLabel}>Source</Caption1>
            <Subtitle2 block className={styles.tileSubject}>{plan.sourceLabel || MIGRATION_SOURCE_LABELS[plan.sourceType]}</Subtitle2>
            <Caption1 className={styles.tileLabel}>Lands as managed Delta in ADLS Bronze (no Fabric)</Caption1>
          </div>
        </TileGrid>
      )}

      {/* Either the plan preview (pre-start) or the live monitor (post-start). */}
      {!job && plan && (
        <div className={styles.section}>
          <div className={styles.badgeRow}>
            <TableSimple20Regular />
            <Subtitle2>Copy plan</Subtitle2>
            <Button appearance="primary" icon={busy ? <Spinner size="tiny" /> : <DatabaseArrowRight20Regular />}
              onClick={start} disabled={busy || unconfirmed || plan.totals.copyable === 0} className={styles.pushEnd}>
              {busy ? 'Starting…' : 'Start copy-in'}
            </Button>
          </div>
          {plan.totals.copyable === 0
            ? <Body1>No copyable tables in this assessment — every object is handled by M3 (code translation) or an item migrator.</Body1>
            : (
              <div className={styles.scroll}>
                <Table aria-label="Copy-in plan" size="small">
                  <TableHeader>
                    <TableRow>
                      <TableHeaderCell>Source table</TableHeaderCell>
                      <TableHeaderCell>Target table</TableHeaderCell>
                      <TableHeaderCell>Target</TableHeaderCell>
                      <TableHeaderCell>Column mapping</TableHeaderCell>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {plan.objects.map((o) => (
                      <TableRow key={o.landingSegment}>
                        <TableCell><span className={styles.mono}>{o.landingSegment}</span></TableCell>
                        <TableCell><span className={styles.mono}>{o.targetTable}</span></TableCell>
                        <TableCell><Badge appearance="tint" color="brand">{o.targetKind}</Badge></TableCell>
                        <TableCell><Badge appearance="outline">{o.columnMapping}</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          <Caption1 className={styles.tileLabel}>
            Start lands each table as Parquet in ADLS Bronze, then you can materialize managed Delta into the target Loom lakehouse. Where the deployment has a staging account, an Azure Data Factory Copy pipeline does the copy (a table&apos;s previous copy is removed only after the new one succeeds). On a private deployment Loom&apos;s internal reader copies each table into a new run folder, through a Snowflake connection that signs in with a key pair. Views, stored procedures, semantic models, and reports are migrated by M3 / their own item migrators, not this data copy.
          </Caption1>
        </div>
      )}

      {job && <MonitorView job={job} busy={busy} onMaterialize={materialize} onRefresh={() => poll(job.migrationId)} />}
    </>
  );
}

function MonitorView({ job, busy, onMaterialize, onRefresh }: {
  job: CopyJobDoc; busy: boolean; onMaterialize: (source: string) => void; onRefresh: () => void;
}) {
  const styles = useStyles();
  return (
    <div className={styles.section}>
      <div className={styles.badgeRow}>
        <TableSimple20Regular />
        <Subtitle2>Copy progress</Subtitle2>
        <Badge appearance="tint" color={JOB_STATUS_COLOR[job.status]}>{job.status}</Badge>
        <Badge appearance="outline">{job.totals.rows.toLocaleString()} rows</Badge>
        <Button appearance="subtle" size="small" icon={<ArrowSync20Regular />} onClick={onRefresh} disabled={busy}
          className={styles.pushEnd}>Refresh</Button>
      </div>
      <Caption1 className={styles.tileLabel}>
        Migration <span className={styles.mono}>{job.migrationId}</span>
        {job.pipelineName && <> · ADF pipeline <span className={styles.mono}>{job.pipelineName}</span></>}
        {job.adfRunId && <> · run <span className={styles.mono}>{job.adfRunId}</span></>}
        {job.route === 'pull' && <> · copied by Loom&apos;s internal reader (no Data Factory pipeline)</>}
      </Caption1>
      {job.error && <MessageBar intent="error"><MessageBarBody>{job.error}</MessageBarBody></MessageBar>}
      {job.paused && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody><MessageBarTitle>Paused</MessageBarTitle>{job.paused}</MessageBarBody>
        </MessageBar>
      )}
      <div className={styles.scroll}>
        <Table aria-label="Copy progress" size="small">
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Source table</TableHeaderCell>
              <TableHeaderCell>Target table</TableHeaderCell>
              <TableHeaderCell>Status</TableHeaderCell>
              <TableHeaderCell>Rows</TableHeaderCell>
              <TableHeaderCell>Notes / actions</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {job.objects.map((o: CopyObjectResult) => (
              <TableRow key={o.source}>
                <TableCell><span className={styles.mono}>{o.source}</span></TableCell>
                <TableCell><span className={styles.mono}>{o.targetTable}</span> <Badge appearance="tint" color="brand">{o.targetKind}</Badge></TableCell>
                <TableCell><Badge appearance="tint" color={COPY_STATUS_COLOR[o.status]}>{o.status}</Badge></TableCell>
                <TableCell>
                  {typeof o.rows === 'number' ? o.rows.toLocaleString() : '—'}
                  {o.status === 'running' && typeof o.totalRows === 'number' && ` of ${o.totalRows.toLocaleString()}`}
                </TableCell>
                <TableCell>
                  <div className={styles.rowActions}>
                    {o.status === 'succeeded' && (
                      <Button appearance="secondary" size="small" icon={<TableSimple20Regular />} disabled={busy}
                        onClick={() => onMaterialize(o.source)}>Materialize Delta</Button>
                    )}
                    {o.note && <span className={styles.reason}>{o.note}</span>}
                  </div>
                  {o.notes && o.notes.length > 0 && (
                    <ul className={styles.list} aria-label={`Conversion notes for ${o.source}`}>
                      {o.notes.map((n) => <li key={n} className={styles.reason}>{n}</li>)}
                    </ul>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <Caption1 className={styles.tileLabel}>
        {job.route === 'pull'
          ? 'Loom’s internal reader writes each table as Parquet into its own run folder in ADLS Bronze; the counts are the rows it wrote. The copy runs on the server. If the console restarts, it resumes when the person who started it next reads its status here. '
          : 'Rows are landed in ADLS Bronze by the ADF Copy pipeline (real row counts from the Copy activity). '}
        &quot;Materialize Delta&quot; runs a Synapse Spark job that writes a managed Delta table into the target Loom lakehouse so it opens in the lakehouse editor with a real count.
      </Caption1>
    </div>
  );
}
