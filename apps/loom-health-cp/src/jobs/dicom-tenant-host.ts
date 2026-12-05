// Production DicomEngineHost (LHDS W3-4): delivers the per-tenant dcm4chee engine to the PRIVATE stamp AKS through ARM
// managedClusters/runCommand, kubectl running as the control-plane UAMI, namespaced objects only (ClusterRole `edit` in
// `loom-health`). PostgreSQL work goes through the one shared PgSqlRunner (a Job as the stamp PG administrator).
// Every result is read back and every message states only what was established (deploy-integrity R6/R7).

import { loadEnginePlacement, type EnginePlacement } from './engine-placement.js';
import { randomBytes } from 'node:crypto';
import { DefaultAzureCredential } from '@azure/identity';
import { ConfigError, type Cloud } from '../config.js';
import type { StampDoc, TenantDoc } from '../registry/types.js';
import type { Collection } from '../store/types.js';
import { RestAksRunCommand, type AksRunCommand, type AksTarget, type RunCommandResult } from './aks-run-command.js';
import type { TenantArmConfig } from './tenant-arm-config.js';
import type { TenantArm } from './tenant-arm.js';
import {
  archiveRolloutBudgetSeconds,
  ARCHIVE_PORT,
  ARCHIVE_PROBE_PATH,
  archiveSchemaSteps,
  DESCRIPTOR_JOB_DEADLINE_SECONDS,
  dicomNames,
  hashGrantSteps,
  readArchiveSchemaSteps,
  readHashGrantSteps,
  renderDicomManifest,
  type ArchiveSchemaReadback,
  type DicomAccessReadback,
  type DicomEngineHost,
  type DicomEngineImages,
  type DicomEngineRead,
  type DicomEngineSpec,
} from './dicom-tenant-engine.js';
import { gatewayApplyScript, renderGatewayManifest } from './dicom-tenant-gateway.js';
import { armEngineTarget, armStampTarget, ENGINE_NAMESPACE, ensurePrincipalSteps, excerpt, readPrincipalSteps, removePrincipalSteps, type EngineTarget, type PgSqlRunner } from './fhir-engine-host.js';
import { JobFailure } from './types.js';
import { captureRolloutDiagnostics, redactTail, type DiagnosticsFocus } from './rollout-diagnostics.js';
import { describeRolloutOutcome, endedOnWaitTimer, ROLLOUT_CHUNK_SECONDS, waitForRollout } from './rollout-wait.js';


const IMAGE_BY_DIGEST = /^[a-z0-9][a-z0-9.\-/:_]{0,200}@sha256:[0-9a-f]{64}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
const DEFAULT_ROLLOUT_SECONDS = 420;
const DEFAULT_GATEWAY_ROLLOUT_SECONDS = 180;

export interface DicomHostOptions {
  run: AksRunCommand;
  target: (tenantId: string) => Promise<EngineTarget>;
  pg: PgSqlRunner;
  images: DicomEngineImages;
  /** In-cluster PDP BASE url the gateways authorize against: the same value the FHIR engines are given (LOOM_HEALTH_CP_PDP_URL). */
  pdpUrl: string;
  /** Bound on the gateway readiness wait. */
  gatewayRolloutSeconds?: number;
  namespace?: string;
  sleep?: (ms: number) => Promise<void>;
  jobPollMs?: number;
  jobMaxPolls?: number;
  rolloutSeconds?: number;
  /** Engines node pool selector and toleration (#5627); undefined on a stamp without the pool. */
  placement?: EnginePlacement;
  /** The stamp's AKS, for listGatewayPlacements (the placement reconciler). */
  stampTarget?: (stampId: string) => Promise<AksTarget>;
  log?: (event: string, fields: Record<string, string | number>) => void;
}

/** `kubectl apply -f -` of an inline manifest, after the one-time creation of the LDAP admin secret, then the LDAP store's rollout. */
export function applyScript(manifest: string, o: { namespace: string; ldapSecret: string; ldap: string; rolloutSeconds: number }): string {
  const delim = 'LOOM_MANIFEST_EOF';
  if (manifest.includes(delim)) throw new JobFailure('manifest_unsafe', 'the rendered manifest contains the heredoc delimiter; nothing was sent');
  return [
    'set -e',
    // Generated INSIDE the command pod: the password never travels in the command text, never reaches ARM or a job message.
    // Created only if absent: rotating it under a live LDAP volume would lock the archive out of its own configuration store.
    `if [ -z "$(kubectl get secret/${o.ldapSecret} -n ${o.namespace} --ignore-not-found -o name)" ]; then`,
    "  P=$(head -c 512 /dev/urandom | tr -dc 'A-Za-z0-9' | head -c 32)",
    '  [ "${#P}" -eq 32 ] || { echo LOOM_ERR=no_entropy; exit 21; }',
    `  kubectl create secret generic ${o.ldapSecret} -n ${o.namespace} --from-literal=rootpass="$P" > /dev/null`,
    '  echo LOOM_SECRET_CREATED=1',
    'fi',
    `kubectl apply -f - <<'${delim}'`,
    manifest,
    delim,
    'echo LOOM_APPLIED=1',
    `kubectl rollout status statefulset/${o.ldap} -n ${o.namespace} --timeout=${o.rolloutSeconds}s`,
  ].join('\n');
}

/** Per pod, the bytes of log kept. The END of a pod's log explains a failure; the head is init-container progress noise. */
export const POD_LOG_TAIL_BYTES = 4096;
const MESSAGE_TAIL_CHARS = 1500;

/**
 * One shell command that prints, for EVERY pod of the Job (a failed attempt and its retry are separate pods, and
 * `kubectl logs job/X` shows only one of them), a `=== POD <name> PHASE <phase>` header and that pod's last 4 KB across all
 * containers, init containers included, each line prefixed with pod/container. An unreadable pod says so instead of vanishing.
 */
export function podLogsCommand(ns: string, jobName: string): string {
  return [
    `for p in $(kubectl get pods -n ${ns} -l job-name=${jobName} -o name); do`,
    '  p=${p#pod/}',
    `  echo "=== POD $p PHASE $(kubectl get pod/$p -n ${ns} -o jsonpath='{.status.phase}')"`,
    `  L=$(kubectl logs -n ${ns} pod/$p --all-containers --prefix --tail=200 2>&1) || echo "LOOM_LOGS_UNREADABLE pod=$p"`,
    `  printf '%s\n' "$L" | tail -c ${POD_LOG_TAIL_BYTES}`,
    'done',
  ].join('\n');
}

export interface PodLog {
  name: string;
  phase: string;
  text: string;
}

export function parsePodLogs(logs: string): PodLog[] {
  const out: PodLog[] = [];
  let cur: PodLog | undefined;
  for (const line of logs.split('\n')) {
    const h = /^=== POD (\S+) PHASE (\S*)\s*$/.exec(line);
    if (h) {
      cur = { name: h[1] as string, phase: h[2] as string, text: '' };
      out.push(cur);
    } else if (cur) cur.text += `${line}\n`;
  }
  return out;
}

export { redactTail };

export class RunCommandDicomEngineHost implements DicomEngineHost {
  private readonly ns: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (event: string, fields: Record<string, string | number>) => void;

  constructor(private readonly o: DicomHostOptions) {
    for (const [k, v] of Object.entries(o.images)) {
      if (!IMAGE_BY_DIGEST.test(v)) throw new JobFailure('dicom_image_unpinned', `the DICOM ${k} image must be pinned by digest (name@sha256:<64 hex>)`);
    }
    this.ns = o.namespace ?? ENGINE_NAMESPACE;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = o.log ?? (() => {});
  }

  private async resolve(tenantId: string): Promise<EngineTarget> {
    if (!SLUG.test(tenantId)) throw new JobFailure('bad_tenant_id', 'refusing a malformed tenant id; nothing was sent');
    return this.o.target(tenantId);
  }

  private failure(code: string, what: string, r: RunCommandResult): JobFailure {
    const forbidden = /forbidden|unauthorized/i.test(r.logs);
    return new JobFailure(
      forbidden ? 'permission' : code,
      `${what} (kubectl exit ${r.exitCode}): ${excerpt(r.logs) || 'no output'}.${forbidden ? ' Kubernetes refused it. The control plane holds only the ClusterRole edit in namespace loom-health; the refused verb and resource are named above.' : ''}`,
    );
  }

  // PostgreSQL ────────────────────────────────────────────────────────────────

  async ensureDatabaseAccess(i: { tenantId: string; databaseName: string; roleName: string; principalId: string }): Promise<void> {
    await this.o.pg.runPgJob(i.tenantId, [...ensurePrincipalSteps(i.roleName, i.databaseName, i.principalId), ...hashGrantSteps(i.databaseName, i.roleName)]);
  }

  async readDatabaseAccess(tenantId: string, roleName: string, databaseName: string): Promise<DicomAccessReadback> {
    const logs = await this.o.pg.runPgJob(tenantId, [...readPrincipalSteps(roleName, databaseName), ...readHashGrantSteps(databaseName, roleName)]);
    const ex = /^LOOM_ROLE_EXISTS=([tf])$/m.exec(logs);
    if (!ex) throw new JobFailure('pg_job_unproven', 'the PostgreSQL read-back job completed but printed no LOOM_ROLE_EXISTS line, so whether the principal exists is NOT established');
    const dbx = /^LOOM_DB_EXISTS=([tf])$/m.exec(logs);
    const all = (re: RegExp): string[] => [...logs.matchAll(re)].map((m) => m[1] as string);
    return {
      roleExists: ex[1] === 't',
      ...(dbx ? { databaseExists: dbx[1] === 't' } : {}),
      connectableDatabases: all(/^LOOM_ROLE_DB=(\S+)$/gm),
      tablePrivileges: all(/^LOOM_PRIV=(\S+)$/gm),
      updatableColumns: all(/^LOOM_COLUPD=(\S+)$/gm),
    };
  }

  async removeDatabaseAccess(tenantId: string, roleName: string, databaseName: string): Promise<void> {
    await this.o.pg.runPgJob(tenantId, removePrincipalSteps(roleName, databaseName));
  }

  async ensureArchiveSchema(i: { tenantId: string; databaseName: string; roleName: string }): Promise<void> {
    const logs = await this.o.pg.runPgJob(i.tenantId, archiveSchemaSteps(i.databaseName, i.roleName));
    const st = /^LOOM_ARC_SCHEMA=(applied|present|conflict|legacy_public)$/m.exec(logs)?.[1];
    if (!st) throw new JobFailure('pg_job_unproven', 'the archive schema job completed but printed no LOOM_ARC_SCHEMA line, so whether the schema was applied is NOT established');
    // The Job never alters a conflicting schema and makes no grant; failing here keeps the message true.
    if (st === 'legacy_public') throw new JobFailure('archive_schema_legacy_public', 'the tenant database holds the dcm4chee archive tables in the public schema (an earlier release); the Job changed nothing and granted nothing. Destroy and recreate a synthetic/dev tenant, or migrate the tables with ALTER TABLE ... SET SCHEMA dcm4chee. The engine was NOT delivered.');
    if (st === 'conflict') throw new JobFailure('archive_schema_conflict', 'the tenant database holds tables that are not the dcm4chee-arc schema of this version; the Job changed nothing and granted nothing. The engine was NOT delivered.');
  }

  async readArchiveSchema(tenantId: string, roleName: string, databaseName: string): Promise<ArchiveSchemaReadback> {
    const logs = await this.o.pg.runPgJob(tenantId, readArchiveSchemaSteps(databaseName, roleName));
    if (!/^LOOM_ARC_READ=1$/m.test(logs)) throw new JobFailure('pg_job_unproven', 'the archive schema read-back printed no LOOM_ARC_READ marker (the database was absent or the step did not run), so the schema state is NOT established');
    const all = (re: RegExp): string[] => [...logs.matchAll(re)].map((m) => m[1] as string);
    return {
      tables: all(/^LOOM_ARC_TABLE=(\S+)$/gm),
      legacyPublicTables: all(/^LOOM_ARC_LEGACY=(\S+)$/gm),
      privilegeGaps: all(/^LOOM_ARC_PRIV_GAP=(\S+)$/gm),
      excess: all(/^LOOM_ARC_EXCESS=(\S+)$/gm),
      sequenceGaps: all(/^LOOM_ARC_SEQ_GAP=(\S+)$/gm),
    };
  }

  // The engine ────────────────────────────────────────────────────────────────

  private images(): DicomEngineImages {
    return this.o.images;
  }

  async applyEngine(spec: DicomEngineSpec): Promise<void> {
    const t = await this.resolve(spec.tenantId);
    if (!t.postgresFqdn) throw new JobFailure('stamp_manifest_incomplete', 'the stamp manifest has no postgresFqdn; the DICOM engine cannot be delivered');
    const n = dicomNames(spec.tenantId);
    const secs = this.o.rolloutSeconds ?? DEFAULT_ROLLOUT_SECONDS;
    const manifest = renderDicomManifest({ spec, images: this.images(), namespace: this.ns, postgresFqdn: t.postgresFqdn, placement: this.o.placement });
    // The wait inside the apply command is at most one chunk, so the command can never outlive the client's poll budget; the rest of
    // the budget, if the first chunk ended on kubectl's own timer, is spent in bounded rollout-status commands.
    const first = Math.min(secs, ROLLOUT_CHUNK_SECONDS);
    const r = await this.o.run.run(t, applyScript(manifest, { namespace: this.ns, ldapSecret: n.ldapSecret, ldap: n.ldap, rolloutSeconds: first }), { timeoutSeconds: first });
    if (r.exitCode === 0) return;
    if (!r.logs.includes('LOOM_APPLIED=1')) throw this.failure('dicom_apply_failed', `applying the DICOM engine manifest for ${spec.tenantId} failed`, r);
    if (endedOnWaitTimer(r) && secs > first) {
      await this.awaitRollout(t, `statefulset/${n.ldap}`, secs - first, 'dicom_ldap_rollout_failed', `the DICOM manifest for ${spec.tenantId} was applied but`, `the cause is NOT established`);
      return;
    }
    throw await this.withDiagnostics(t, `statefulset/${n.ldap}`, this.failure('dicom_ldap_rollout_failed', `the DICOM manifest for ${spec.tenantId} was applied but statefulset/${n.ldap} did not finish rolling out within ${first} s; the cause is NOT established`, r));
  }

  /** Bounded chunked wait for one workload; throws a JobFailure whose text says whether it was merely incomplete or reported failed. */
  private async awaitRollout(t: AksTarget, resource: string, totalSeconds: number, code: string, prefix: string, suffix: string, focus?: DiagnosticsFocus): Promise<void> {
    const res = await waitForRollout(this.o.run, t, resource, this.ns, totalSeconds);
    if (res.state === 'ready') return;
    throw await this.withDiagnostics(t, resource, this.failure(code, `${prefix} ${resource} ${describeRolloutOutcome(res, totalSeconds)}; ${suffix}`, res.last), focus);
  }

  /**
   * A stalled or failed rollout: one more bounded command reads the pods, events and log tails and the digest is appended. A refused
   * command (permission) is returned as is: the capture would be refused too. The capture never throws and never replaces the message.
   */
  private async withDiagnostics(t: AksTarget, resource: string, base: JobFailure, focus?: DiagnosticsFocus): Promise<JobFailure> {
    if (base.code === 'permission') return base;
    const digest = await captureRolloutDiagnostics({ run: this.o.run, target: t, namespace: this.ns, resource, event: 'dicom_engine.rollout_stalled_detail', log: this.log, ...(focus ? { focus } : {}) });
    return new JobFailure(base.code, `${base.message} ${digest}`);
  }

  /**
   * Poll a Job to a TERMINAL state and return the bounded log tail of EVERY pod it ran. Always deletes the Job.
   * Terminal = status.succeeded=1, or the Job's own `Failed` condition (backoffLimit exhausted or deadline). One failed pod
   * (status.failed>=1) is NOT terminal: the Job controller is about to start the retry, and treating it as final deleted the Job
   * under that retry (#5555 first live run: "Found 2 pods").
   */
  private async runJobToCompletion(target: AksTarget, jobName: string): Promise<{ ok: boolean; logs: string }> {
    // Derived from the Job's own activeDeadlineSeconds (+60 s for status-read latency), never a constant that can be shorter than it.
    const maxPolls = this.o.jobMaxPolls ?? descriptorJobPolls(this.o.jobPollMs ?? 6000);
    try {
      for (let k = 0; k < maxPolls; k++) {
        await this.sleep(this.o.jobPollMs ?? 6000);
        const st = await this.o.run.run(target, `kubectl get job/${jobName} -n ${this.ns} -o jsonpath='SUCCEEDED={.status.succeeded} FAILED={.status.failed} JOBFAILED={.status.conditions[?(@.type=="Failed")].status}'`);
        if (st.exitCode !== 0) throw this.failure('dicom_job_status_failed', `reading the status of job ${jobName} failed`, st);
        const done = /SUCCEEDED=1\b/.test(st.logs);
        const failed = /JOBFAILED=True\b/.test(st.logs);
        if (!done && !failed) continue;
        const out = await this.o.run.run(target, podLogsCommand(this.ns, jobName));
        if (out.exitCode !== 0) throw this.failure('dicom_job_logs_failed', `reading the output of job ${jobName} failed`, out);
        return { ok: done, logs: out.logs };
      }
      throw new JobFailure('dicom_job_timeout', `job ${jobName} did not finish within ${maxPolls} status polls; whether it wrote the descriptor is NOT established (it is idempotent: retry is safe)`);
    } finally {
      try {
        const del = await this.o.run.run(target, `kubectl delete job/${jobName} -n ${this.ns} --ignore-not-found --wait=false`);
        if (del.exitCode !== 0) this.log('dicom_engine.job_cleanup_failed', { job: jobName, exit: del.exitCode });
      } catch {
        this.log('dicom_engine.job_cleanup_failed', { job: jobName, exit: -1 });
      }
    }
  }

  async syncDescriptor(spec: DicomEngineSpec): Promise<{ mode: 'created' | 'refreshed' }> {
    const t = await this.resolve(spec.tenantId);
    const n = dicomNames(spec.tenantId);
    const jobName = `${n.refresher}-${randomBytes(3).toString('hex')}`;
    const created = await this.o.run.run(t, `kubectl create job ${jobName} --from=cronjob/${n.delivery} -n ${this.ns}`);
    if (created.exitCode !== 0) throw this.failure('dicom_descriptor_job_failed', `creating the descriptor job ${jobName} from cronjob/${n.delivery} failed`, created);
    const { ok, logs } = await this.runJobToCompletion(t, jobName);
    const pods = parsePodLogs(logs);
    // Markers count only from a pod that SUCCEEDED: an earlier failed attempt that printed markers before dying proves nothing.
    const proof = pods.filter((p) => p.phase === 'Succeeded').map((p) => p.text).join('\n');
    const mode = /^(?:\[[^\]\n]*\] )?LOOM_DESCRIPTOR=(created|refreshed)$/m.exec(proof)?.[1] as 'created' | 'refreshed' | undefined;
    const readback = /^(?:\[[^\]\n]*\] )?LOOM_CREDENTIAL_READBACK=1$/m.test(proof) && /^(?:\[[^\]\n]*\] )?LOOM_AE_BOUND=1$/m.test(proof);
    if (!ok || !mode || !readback) {
      const tail = redactTail(logs);
      // Each pod gets its own share of the message, so a long first attempt cannot push the retry's (or its own) cause out.
      const per = Math.floor(MESSAGE_TAIL_CHARS / Math.max(1, pods.length));
      const messageTail = pods.length > 0 ? pods.map((p) => `[${p.name}] ${redactTail(p.text).slice(-per)}`).join(' // ') : tail.slice(-MESSAGE_TAIL_CHARS);
      this.log('dicom_engine.descriptor_failed', { job: jobName, jobSucceeded: ok ? 'true' : 'false', pods: pods.map((p) => `${p.name}:${p.phase}`).join(','), tail });
      throw new JobFailure(
        'dicom_descriptor_unproven',
        `the descriptor job ${jobName} ${ok ? 'finished' : 'failed'} but ${readback ? 'printed no LOOM_DESCRIPTOR marker' : 'did not print both read-back markers (credential, AE binding)'}, so the Blob descriptor is NOT established. Pods: ${pods.map((p) => `${p.name}=${p.phase || '?'}`).join(', ') || 'none found'}. Log tail per pod (secrets redacted): ${messageTail || 'none'}`,
      );
    }
    return { mode };
  }

  async rolloutArchive(spec: DicomEngineSpec, restart: boolean): Promise<void> {
    const t = await this.resolve(spec.tenantId);
    const n = dicomNames(spec.tenantId);
    // The wait is DERIVED from the rendered startupProbe window (+ margin), never a separate constant: a CP that stops at 420 s while the
    // pod's own startup window is 600 s abandons a slow-but-healthy boot (probe 47468267688). A smaller configured value cannot undercut it.
    const rendered = renderDicomManifest({ spec, images: this.images(), namespace: this.ns, postgresFqdn: t.postgresFqdn, placement: this.o.placement });
    const secs = Math.max(this.o.rolloutSeconds ?? 0, archiveRolloutBudgetSeconds(rendered));
    // The restart is its own command (sent once); the wait is a bounded loop of short commands, because a first dcm4chee JVM boot
    // can outlive one runCommand (#5555, run 47251417420: 420 s wait vs a 300 s client budget).
    if (restart) {
      const rs = await this.o.run.run(t, `kubectl rollout restart deployment/${n.archive} -n ${this.ns}`);
      if (rs.exitCode !== 0) throw this.failure('dicom_archive_rollout_failed', `restarting deployment/${n.archive} failed`, rs);
    }
    await this.awaitRollout(t, `deployment/${n.archive}`, secs, 'dicom_archive_rollout_failed', '', 'whether the archive serves is NOT established (the usual causes are the image lacking the PostgreSQL Entra datasource plugin, or the descriptor)', { container: 'arc', probeUrl: `http://localhost:${ARCHIVE_PORT}${ARCHIVE_PROBE_PATH}` });
  }

  async applyGateway(spec: DicomEngineSpec): Promise<void> {
    const t = await this.resolve(spec.tenantId);
    const manifest = renderGatewayManifest({ tenantId: spec.tenantId, image: this.o.images.gateway, namespace: this.ns, pdpUrl: this.o.pdpUrl, stampBaseUrl: spec.stampBaseUrl, placement: this.o.placement });
    const r = await this.o.run.run(t, gatewayApplyScript(manifest));
    if (r.exitCode !== 0 || !r.logs.includes('LOOM_GATEWAY_APPLIED=1')) throw this.failure('dicom_gateway_apply_failed', `applying the DICOMweb gateway manifest for ${spec.tenantId} failed`, r);
  }

  async rolloutGateway(spec: DicomEngineSpec): Promise<void> {
    const t = await this.resolve(spec.tenantId);
    const n = dicomNames(spec.tenantId);
    const secs = this.o.gatewayRolloutSeconds ?? DEFAULT_GATEWAY_ROLLOUT_SECONDS;
    await this.awaitRollout(t, `deployment/${n.gateway}`, secs, 'dicom_gateway_rollout_failed', '', 'whether the gateway serves is NOT established (the usual causes are the image pull or a rejected environment value)');
  }

  async removeGateway(tenantId: string): Promise<void> {
    const t = await this.resolve(tenantId);
    const n = dicomNames(tenantId);
    const named = `deployment/${n.gateway} service/${n.gateway} networkpolicy/${n.gateway}`;
    const del = await this.o.run.run(t, `set -e\nkubectl delete ${named} -n ${this.ns} --ignore-not-found --wait=true --timeout=120s`);
    if (del.exitCode !== 0) throw this.failure('dicom_gateway_remove_failed', `removing the DICOMweb gateway of ${tenantId} failed`, del);
  }

  /** The placement this host renders: the reconciler compares it with what each gateway Deployment carries (#5627). */
  get enginePlacement(): EnginePlacement | undefined {
    return this.o.placement;
  }

  /** One entry per tenant gateway Deployment on the stamp: tenant and the placement term it was applied with ('' = no annotation). */
  async listGatewayPlacements(stampId: string): Promise<Array<{ tenantId: string; placement: string }>> {
    if (!this.o.stampTarget) throw new JobFailure('engine_list_unavailable', 'this DICOM host was built without a stamp target, so the gateways of a stamp cannot be listed');
    const t = await this.o.stampTarget(stampId);
    const sel = "loom.health/component=gateway,app.kubernetes.io/managed-by=loom-health-cp";
    const jp = `'{range .items[*]}LOOM_GW={.metadata.labels.loom\\.health/tenant}{"\\t"}PLC={.metadata.annotations.loom\\.health/placement}{"\\n"}{end}'`;
    const r = await this.o.run.run(t, `set -e\nkubectl get deployments -n ${this.ns} -l ${sel} -o jsonpath=${jp}\necho LOOM_LIST_DONE=1`);
    if (r.exitCode !== 0) throw this.failure('dicom_engine_read_failed', `listing the DICOM gateways of stamp ${stampId} failed`, r);
    if (!/^LOOM_LIST_DONE=1$/m.test(r.logs)) throw new JobFailure('engine_list_unproven', `listing the DICOM gateways of stamp ${stampId} printed no completion marker, so which gateways exist is NOT established`);
    const out: Array<{ tenantId: string; placement: string }> = [];
    for (const line of r.logs.split('\n')) {
      const m = /^LOOM_GW=([a-z0-9-]+)\tPLC=(.*)$/.exec(line.replace(/\r$/, ''));
      if (m && SLUG.test(m[1] as string)) out.push({ tenantId: m[1] as string, placement: (m[2] as string).trim() });
    }
    return out;
  }

  async readEngine(tenantId: string): Promise<DicomEngineRead> {
    const t = await this.resolve(tenantId);
    const n = dicomNames(tenantId);
    const r = await this.o.run.run(t, `kubectl get deployment/${n.archive} statefulset/${n.ldap} cronjob/${n.refresher} deployment/${n.gateway} -n ${this.ns} --ignore-not-found -o name`);
    if (r.exitCode !== 0) throw this.failure('dicom_engine_read_failed', `reading the DICOM engine objects of ${tenantId} failed`, r);
    const has = (name: string): boolean => r.logs.split('\n').some((l) => l.trim().endsWith(`/${name}`));
    return { archivePresent: has(n.archive), ldapPresent: has(n.ldap), refresherPresent: has(n.refresher), gatewayPresent: has(n.gateway) };
  }

  async removeEngine(tenantId: string): Promise<void> {
    const t = await this.resolve(tenantId);
    const n = dicomNames(tenantId);
    const named = `cronjob/${n.refresher} cronjob/${n.delivery} statefulset/${n.ldap} deployment/${n.archive} service/${n.ldap} service/${n.archive} serviceaccount/${n.archive} networkpolicy/${n.archive} networkpolicy/${n.ldap} secret/${n.ldapSecret} pvc/${n.storageClaim}`;
    // The StatefulSet's PVCs are not deleted with it; they carry the labels the template gave them. Jobs made from the CronJob go with it (ownerReferences).
    const sel = `loom.health/tenant=${tenantId},loom.health/component=ldap`;
    const del = await this.o.run.run(t, `set -e\nkubectl delete ${named} -n ${this.ns} --ignore-not-found --wait=true --timeout=120s\nkubectl delete pvc -n ${this.ns} -l ${sel} --ignore-not-found --wait=true --timeout=120s\nkubectl delete job -n ${this.ns} -l loom.health/tenant=${tenantId},loom.health/component=refresher --ignore-not-found --wait=false`);
    if (del.exitCode !== 0) throw this.failure('dicom_engine_remove_failed', `removing the DICOM engine of ${tenantId} failed`, del);
    const left = await this.o.run.run(t, `kubectl get ${named} -n ${this.ns} --ignore-not-found -o name\nkubectl get pvc -n ${this.ns} -l ${sel} --ignore-not-found -o name`);
    if (left.exitCode !== 0) throw this.failure('dicom_engine_remove_failed', `reading back the removal of the DICOM engine of ${tenantId} failed`, left);
    if (left.logs.trim() !== '') throw new JobFailure('teardown_incomplete', `after removal ${excerpt(left.logs, 200)} is still present in ${this.ns}; the tenant database was NOT touched. Retry the job.`);
  }
}

// ── configuration ────────────────────────────────────────────────────────────

/** Production wiring: the same ARM runCommand client as the FHIR host, the FHIR host's PgSqlRunner, and the stamp target lookup. */
export function dicomEngineHostFromConfig(
  c: DicomEngineConfig,
  pgClientImage: string,
  t: TenantArmConfig,
  authorityHost: string,
  pdpUrl: string,
  d: { stamps: Collection<StampDoc>; tenants: Collection<TenantDoc>; arm: TenantArm },
  pg: PgSqlRunner,
): RunCommandDicomEngineHost {
  const credential = new DefaultAzureCredential({ authorityHost: `https://${authorityHost}` });
  const run = new RestAksRunCommand({
    armEndpoint: t.armEndpoint,
    subscriptionId: t.subscriptionId,
    token: async (scope) => (await credential.getToken(scope)).token,
  });
  return new RunCommandDicomEngineHost({
    run,
    target: armEngineTarget(d),
    pg,
    images: { archive: c.archiveImage, ldap: c.ldapImage, pgClient: pgClientImage, gateway: c.gatewayImage },
    pdpUrl,
    placement: c.placement,
    stampTarget: armStampTarget(d),
    log: (event, fields) => process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n'),
  });
}

export interface DicomEngineConfig {
  archiveImage: string;
  ldapImage: string;
  gatewayImage: string;
  /** Engines node pool selector and toleration (#5627); undefined when the stamp has no engines pool. */
  placement?: EnginePlacement;
}

/**
 * OFF unless ALL THREE images are set (archive, LDAP config store, per-tenant gateway), each digest-pinned. One or two set, or a
 * malformed one, refuses to start and names the variable, like the FHIR loader. The deploy sets them only after the archive image
 * carries the PostgreSQL Entra datasource plugin (see the PR for #5555).
 */
export function loadDicomEngineConfig(_cloud: Cloud, env: NodeJS.ProcessEnv = process.env): DicomEngineConfig | undefined {
  const vars = ['LOOM_HEALTH_CP_DICOM_IMAGE', 'LOOM_HEALTH_CP_DICOM_LDAP_IMAGE', 'LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE'] as const;
  const [archiveImage, ldapImage, gatewayImage] = vars.map((k) => (env[k] ?? '').trim()) as [string, string, string];
  if (!archiveImage && !ldapImage && !gatewayImage) return undefined;
  const missing = vars.filter((k) => !(env[k] ?? '').trim());
  if (missing.length > 0) throw new ConfigError(`the DICOM engine host needs all three images; missing: ${missing.join(', ')}`);
  for (const [k, v] of [[vars[0], archiveImage], [vars[1], ldapImage], [vars[2], gatewayImage]] as const) {
    if (!IMAGE_BY_DIGEST.test(v)) throw new ConfigError(`${k} must be pinned by digest (name@sha256:<64 hex>)`);
  }
  return { archiveImage, ldapImage, gatewayImage, placement: loadEnginePlacement(env) };
}

/** Status polls needed to outlast the descriptor Job's activeDeadlineSeconds (+60 s). At the default 6 s that is 110 (was a fixed 60 = 360 s against a 600 s Job). */
export function descriptorJobPolls(pollMs: number): number {
  return Math.ceil(((DESCRIPTOR_JOB_DEADLINE_SECONDS + 60) * 1000) / Math.max(1, pollMs));
}
