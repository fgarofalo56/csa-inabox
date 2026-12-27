/**
 * run-adapters — the per-JobKind adapters that let the unified scheduler
 * (rel-T81) TRIGGER a REAL Azure-native backend run and capture its outcome.
 *
 * Each adapter reuses the EXISTING data-plane client (no new backend code, no
 * mocks): ADF `runPipeline`, ADX `executeMgmtCommand`/`executeQuery`, AML
 * serverless-Spark `submitAmlSparkCell`, Synapse Livy `createLivySession` +
 * `submitLivyStatement`. Clients are lazily imported so this module stays light
 * and only pulls the SDK for the backend actually invoked — the same pattern the
 * notebook execute-spark route uses.
 *
 * Contract:  triggerRun(schedule) → { status, runId?, exitValue?, error? }
 *   • status 'succeeded' | 'failed' — a terminal result was captured
 *   • status 'running'             — the backend accepted the run; the runId is
 *                                    the poll handle (ADF runId / AML jobName /
 *                                    Livy session id). Honest: the job really
 *                                    started; a terminal state wasn't reached in
 *                                    the request's bounded poll budget.
 *   • error is a SAFE, genericized message (never a raw stack / connection string)
 *
 * gateFor(kind) → { missing } | null  — the honest infra gate for a job kind, so
 *   the UI can render a precise MessageBar (env var / role to provision) and a
 *   scheduled tick can skip a not-configured backend without throwing.
 */

import { isForeignWorkspaceDatabase, isMonitorDatabase } from '@/lib/azure/kql-workspace-db';
import { isKqlCommand } from '@/lib/azure/kql-external-sources';
import { otherDatabaseReference } from '@/lib/azure/kql-database-reference';
import type { SessionPayload } from '@/lib/auth/session';
import type { JobKind, ScheduleDoc } from '@/lib/azure/scheduler-store';
import { mayRunJob, ownerNotConfirmed, scheduleOwner } from '@/lib/scheduler/schedule-access';

export interface TriggerResult {
  status: 'running' | 'succeeded' | 'failed';
  runId?: string;
  exitValue?: string;
  error?: string;
  /** The runner may not start this job; nothing was sent. */
  denied?: true;
  /** Nothing was sent, because the service was busy with other changes. */
  busy?: true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Genericize any thrown value into a short, client-safe message. */
function safeMessage(e: unknown, fallback: string): string {
  const raw = e instanceof Error ? e.message : String(e ?? '');
  // strip anything that looks like a URL / token / connection string
  const cleaned = raw.replace(/https?:\/\/\S+/g, '').replace(/[A-Za-z0-9_-]{40,}/g, '').trim();
  return (cleaned || fallback).slice(0, 400);
}

/**
 * Honest per-kind config gate. Returns the first missing env var (or a role
 * hint) when the backend isn't configured in this deployment, else null.
 */
export async function gateFor(kind: JobKind): Promise<{ missing: string } | null> {
  if ((kind as string) === GOVERNANCE_SCAN_KIND) return process.env.LOOM_PURVIEW_ACCOUNT ? null : { missing: 'LOOM_PURVIEW_ACCOUNT' };
  switch (kind) {
    case 'adf-pipeline': {
      const { adfConfigGate } = await import('@/lib/azure/adf-client');
      return adfConfigGate();
    }
    case 'adx-command': {
      const { kustoConfigGate } = await import('@/lib/azure/kusto-client');
      return kustoConfigGate();
    }
    case 'aml-spark': {
      const { isAmlSparkConfigured } = await import('@/lib/azure/aml-spark-client');
      return isAmlSparkConfigured() ? null : { missing: 'LOOM_AML_SPARK' };
    }
    case 'synapse-livy': {
      const hasPool =
        process.env.LOOM_SYNAPSE_SPARK_POOL ||
        process.env.LOOM_SPARK_POOL ||
        process.env.LOOM_DEFAULT_SPARK_POOL;
      const hasWs = process.env.LOOM_SYNAPSE_WORKSPACE;
      if (!hasWs) return { missing: 'LOOM_SYNAPSE_WORKSPACE' };
      if (!hasPool) return { missing: 'LOOM_SYNAPSE_SPARK_POOL' };
      return null;
    }
    default:
      return { missing: 'unknown job kind' };
  }
}

// ── Governance scan (GES W4) ─────────────────────────────────────────────────
export const GOVERNANCE_SCAN_KIND = 'governance-scan';

/** itemRef.id is the governance binding id; the schedule's tenant is the binding partition key. */
async function runGovernanceScan(s: ScheduleDoc): Promise<TriggerResult> {
  try {
    const { runGovernanceScanJob } = await import('@/lib/governance/enrollment/scans/job');
    return await runGovernanceScanJob(s.tenantId, s.itemRef?.id ?? '');
  } catch (e) {
    return { status: 'failed', error: safeMessage(e, 'Governance scan failed') };
  }
}

// ── ADF pipeline ─────────────────────────────────────────────────────────────
async function runAdf(s: ScheduleDoc, runner: SessionPayload | null): Promise<TriggerResult> {
  const name = s.jobConfig.pipelineName?.trim();
  if (!name) return { status: 'failed', error: 'pipelineName is required for an ADF pipeline job' };
  try {
    const { pipelineRunAccess } = await import('@/lib/auth/pipeline-access');
    const right = runner ? await pipelineRunAccess(runner, s.itemRef, name) : null;
    if (!right?.allowed) return { status: 'failed', denied: true, error: ownerNotConfirmed(s) };
    const { withFactoryOverride } = await import('@/lib/azure/adf-factory-context');
    return await withFactoryOverride(right.factory, () => startAdfRun(s, name, runner!));
  } catch (e) {
    return { status: 'failed', error: safeMessage(e, 'ADF pipeline run failed') };
  }
}

async function startAdfRun(s: ScheduleDoc, name: string, runner: SessionPayload): Promise<TriggerResult> {
  const { runPipeline, listPipelineRuns } = await import('@/lib/azure/adf-client');
  const { FactoryBusyError, runAdfPipelineOrThrow } = await import('@/lib/api/adf-definition-access');
  try {
    const { runId } = await runAdfPipelineOrThrow(runner, name, () => runPipeline(name, s.jobConfig.pipelineParameters || {}));
    // ONE status lookup so the run history shows an immediate state, not just
    // "accepted". ADF pipeline runs are async — running is the truthful outcome.
    let status: TriggerResult['status'] = 'running';
    try {
      const runs = await listPipelineRuns(name, 1);
      const hit = runs.find((r: any) => r.runId === runId) || runs[0];
      const st = String(hit?.status || '').toLowerCase();
      if (st === 'succeeded') status = 'succeeded';
      else if (st === 'failed' || st === 'cancelled') status = 'failed';
    } catch { /* status lookup best-effort */ }
    return { status, runId, exitValue: `runId ${runId}` };
  } catch (e) {
    return { status: 'failed', error: safeMessage(e, 'ADF pipeline run failed'), ...(e instanceof FactoryBusyError ? { busy: true } : {}) };
  }
}

// ── ADX command / query (synchronous) ────────────────────────────────────────
/** The command acts for the schedule's owner, also when someone else starts it. */
async function runAdx(s: ScheduleDoc, runner: SessionPayload): Promise<TriggerResult> {
  const { executeMgmtCommand, executeQuery, KustoError } = await import('@/lib/azure/kusto-client');
  const db = s.jobConfig.database?.trim();
  const cmd = s.jobConfig.command?.trim();
  if (!db) return { status: 'failed', error: 'database is required for an ADX command job' };
  if (!cmd) return { status: 'failed', error: 'command is required for an ADX command job' };
  // #5614: the job's database is schedule config; another workspace's database,
  // or a platform database, is never run against, and the text names no other.
  if (isForeignWorkspaceDatabase(db, s.itemRef?.workspaceId) || isMonitorDatabase(db)) {
    return { status: 'failed', error: `The database "${db}" belongs to another workspace or is a platform database, so the job was not run.` };
  }
  const otherRef = otherDatabaseReference(cmd, db);
  if (otherRef) return { status: 'failed', error: `The command refers to ${otherRef}, which is not the job's database ("${db}").` };
  try {
    const reader = runner.claims.oid === (s.savedBy ?? s.createdBy) ? runner : await scheduleOwner(s);
    if (!reader || (reader !== runner && !(await mayRunJob(reader, s)))) return { status: 'failed', error: ownerNotConfirmed(s) };
    const { admitCallerCommand } = await import('@/lib/azure/kql-source-guard');
    await admitCallerCommand(cmd, reader);
    const isMgmt = isKqlCommand(cmd);
    const result = isMgmt ? await executeMgmtCommand(db, cmd, { reader }) : await executeQuery(db, cmd, { reader });
    return {
      status: 'succeeded',
      exitValue: `${result.rowCount} row(s), ${result.executionMs}ms`,
    };
  } catch (e) {
    const status = e instanceof KustoError ? e.status : undefined;
    return { status: 'failed', error: safeMessage(e, `ADX command failed${status ? ` (${status})` : ''}`) };
  }
}

// ── AML serverless Spark ─────────────────────────────────────────────────────
async function runAmlSpark(s: ScheduleDoc): Promise<TriggerResult> {
  const { submitAmlSparkCell, getAmlSparkJob, AmlSparkNotConfiguredError } = await import(
    '@/lib/azure/aml-spark-client'
  );
  const code = s.jobConfig.code?.trim();
  if (!code) return { status: 'failed', error: 'code is required for an AML Spark job' };
  try {
    const { jobName } = await submitAmlSparkCell(code, s.id);
    // Bounded poll — try to capture a terminal state without stalling the request.
    let status: TriggerResult['status'] = 'running';
    for (let i = 0; i < 6; i++) {
      await sleep(3000);
      try {
        const job = await getAmlSparkJob(jobName);
        if (job.terminal) { status = job.succeeded ? 'succeeded' : 'failed'; break; }
      } catch { /* keep polling */ }
    }
    return { status, runId: jobName, exitValue: `job ${jobName}` };
  } catch (e) {
    if (e instanceof AmlSparkNotConfiguredError) {
      return { status: 'failed', error: `Azure ML serverless Spark not configured: ${e.missing?.join(', ')}` };
    }
    return { status: 'failed', error: safeMessage(e, 'AML Spark job submission failed') };
  }
}

// ── Synapse Livy (Spark) ─────────────────────────────────────────────────────
async function runSynapseLivy(s: ScheduleDoc): Promise<TriggerResult> {
  const { createLivySession, getLivySession, submitLivyStatement, getLivyStatement } =
    await import('@/lib/azure/synapse-livy-client');
  const { resolveSparkPoolOrThrow } = await import('@/lib/azure/spark-pool-resolver');
  const code = s.jobConfig.code?.trim();
  if (!code) return { status: 'failed', error: 'code is required for a Synapse Spark job' };
  try {
    // #5534 - a configured pool (or the env hint) is resolved against the workspace's ARM list.
    const pool = (await resolveSparkPoolOrThrow(s.jobConfig.sparkPoolName?.trim() || null)).pool;
    const sess = await createLivySession(pool, { kind: 'pyspark', name: `loom-sched-${s.id}-${Date.now()}` });
    const sessionId = sess.id;
    // Bounded wait for the session to reach 'idle' before submitting the code.
    let idle = false;
    for (let i = 0; i < 8; i++) {
      await sleep(3000);
      try {
        const cur = await getLivySession(pool, sessionId);
        if (cur.state === 'idle') { idle = true; break; }
        if (cur.state === 'error' || cur.state === 'dead' || cur.state === 'killed') {
          return { status: 'failed', runId: `session ${sessionId}`, error: `Spark session ${cur.state}` };
        }
      } catch { /* keep waiting */ }
    }
    if (!idle) {
      // Honest: the Spark session really started but wasn't ready inside the
      // request budget. The run is recorded as running with the session handle.
      return { status: 'running', runId: `session ${sessionId}`, exitValue: `Spark session ${sessionId} starting` };
    }
    const stmt = await submitLivyStatement(pool, sessionId, code, 'pyspark');
    let stmtId = stmt.id;
    for (let i = 0; i < 10; i++) {
      await sleep(2000);
      const cur = await getLivyStatement(pool, sessionId, stmtId);
      if (cur.state === 'available') {
        const ok = (cur.output as any)?.status !== 'error';
        return {
          status: ok ? 'succeeded' : 'failed',
          runId: `session ${sessionId} / stmt ${stmtId}`,
          exitValue: ok ? 'statement available' : undefined,
          error: ok ? undefined : safeMessage((cur.output as any)?.evalue, 'Spark statement error'),
        };
      }
      if (cur.state === 'error' || cur.state === 'cancelled') {
        return { status: 'failed', runId: `session ${sessionId} / stmt ${stmtId}`, error: `statement ${cur.state}` };
      }
    }
    return { status: 'running', runId: `session ${sessionId} / stmt ${stmtId}`, exitValue: 'statement still running' };
  } catch (e) {
    return { status: 'failed', error: safeMessage(e, 'Synapse Spark job failed') };
  }
}

/**
 * Trigger the REAL backend run for a schedule. The caller (run-now route or the
 * tick evaluator) records the returned {@link TriggerResult} as a run history
 * doc — no mock arrays, no placeholder returns. `runner` is who the run acts for:
 * the caller, or the schedule's owner on a tick. The job needs their run right.
 */
export async function triggerRun(schedule: ScheduleDoc, runner: SessionPayload | null = null): Promise<TriggerResult> {
  // `governance-scan` (GES W4). The JobKind union lives in scheduler-store.ts (outside this
  // PRP's Owns), so it is matched as a string until that union is widened by its owner.
  if ((schedule.jobKind as string) === GOVERNANCE_SCAN_KIND) return runGovernanceScan(schedule);
  if (schedule.jobKind === 'adf-pipeline') return runAdf(schedule, runner);
  try {
    if (!runner || !(await mayRunJob(runner, schedule))) return { status: 'failed', denied: true, error: ownerNotConfirmed(schedule) };
  } catch (e) {
    return { status: 'failed', error: safeMessage(e, 'The job was not started: its access check failed') };
  }
  switch (schedule.jobKind) {
    case 'adx-command':
      return runAdx(schedule, runner);
    case 'aml-spark':
      return runAmlSpark(schedule);
    case 'synapse-livy':
      return runSynapseLivy(schedule);
    default:
      return { status: 'failed', error: `unsupported job kind: ${schedule.jobKind}` };
  }
}
