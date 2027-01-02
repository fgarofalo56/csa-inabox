/**
 * mirror-adf-copy — the ADF **Copy** runtime for `mirrored-database`.
 *
 * The no-Fabric backend for sources that authenticate with their own runtime
 * and that ADF reads through its Copy connector (Snowflake today; BigQuery and
 * Oracle extend here). Split out of `mirror-engine.ts` when that file crossed
 * its 1700-LOC ceiling; the seam is the one the engine already marked with its
 * own banner comment, so this module is that section unchanged plus its imports.
 *
 * The engine dispatches INTO here, so nothing here may value-import the engine:
 * the four shared primitives live in `mirror-adf-shared.ts` and the types come
 * through `import type`, which TypeScript erases. That keeps the edge one-way.
 */
import {
  adfCdcConfigGate, upsertDataset, upsertPipeline, runPipeline, upsertTrigger, startTrigger,
  getLinkedService, getPipeline, getTrigger, stopTrigger, upsertLinkedService, getDefaultFactory,
} from './adf-client';
import { pathToHttpsUrl, generateContainerWriteSasUri } from './adls-client';
import {
  BRONZE, MAX_TABLES, adfSafeName, ensureMirrorAdlsLinkedService,
  ADF_RUN_TIMEOUT_MS, adfCopyCounters, adfCopyRunGate, awaitAdfRun, describeAdfCopyRunFailure,
  type AdfRunOutcome,
} from './mirror-adf-shared';
// The Snowflake backend: auto-binds its ADF linked service from the mirror's
// Loom Connection and enumerates the source through the same runtime that
// replicates it, so the table list can never disagree with what Copy can read.
import { resolveSnowflakeLinkedService, snowflakeDatasetKind, listSnowflakeTables } from './snowflake-adf';
import { statusToken } from './status-token';
import { loadConnection } from './connections-store';
import type { MirrorSource, MirrorTableSpec, MirrorTableResult, MirrorRunResult } from './mirror-engine';

// ============================================================
// ADF Copy runtime path (opt-in) — the no-Fabric backend for sources that
// authenticate with their own runtime and that ADF reads via its Copy connector
// (Snowflake today; BigQuery / Oracle extend later). Each selected table gets a
// **copy-then-swap** full-refresh pipeline (Copy lands fresh Parquet, then a
// Delete conditional on that Copy having SUCCEEDED removes the previous
// generation) and, unless syncMode='snapshot', a schedule trigger that re-runs
// the pipeline on a cadence. Real ARM (upsertDataset + upsertPipeline +
// runPipeline + upsertTrigger/startTrigger). No Microsoft Fabric.
//   https://learn.microsoft.com/azure/data-factory/connector-snowflake
//   https://learn.microsoft.com/azure/data-factory/connector-azure-data-lake-storage
//   https://learn.microsoft.com/azure/data-factory/delete-activity
// ============================================================

/** Container + prefix ADF stages a Snowflake unload through before Bronze. */
const STAGING_PATH_ROOT = 'loom-mirror-staging';

/**
 * Name of the staging linked service Loom binds for itself. Fixed by convention
 * so the console and the factory agree with no operator step — the same reason
 * `dataflow-run.ts` hard-names `loom-adls-mi`. An operator MAY still pin their
 * own with LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE (brownfield estates have
 * hand-tuned linked services); that name then wins.
 */
const STAGING_LS_CONVENTION_NAME = 'loom_mirror_staging_blob';

/**
 * SAS lifetime. Azure caps a user-delegation SAS at 7 days from the delegation
 * key's start and we take all of it, because this credential is not refreshed by
 * the pipeline that uses it.
 *
 * DISCLOSED LIMITATION (deploy-integrity.md R7). The staging SAS is minted at
 * mirror Start. A schedule trigger keeps firing after it expires, and those runs
 * FAIL to stage until the mirror is Started again — they do not silently copy
 * nothing, and they cannot destroy Bronze (the Delete is gated on a successful
 * Copy), but a mirror left running for more than a week will stop refreshing.
 * The durable fix is a Snowflake `storageIntegration`, which removes the SAS
 * from the loop entirely at the cost of a one-time object created in Snowflake
 * by the customer — tracked separately, NOT claimed here.
 *   https://learn.microsoft.com/azure/data-factory/connector-snowflake
 */
const STAGING_SAS_TTL_HOURS = 7 * 24;

/**
 * The dedicated Blob SCRATCH account the platform deployed for staged Snowflake
 * unloads (modules/landing-zone/mirror-staging.bicep), or null when this
 * deployment predates it.
 */
function mirrorStagingAccount(): string | null {
  const v = process.env.LOOM_MIRROR_STAGING_ACCOUNT;
  return v && v.trim() ? v.trim() : null;
}

/**
 * The interim Azure **Blob Storage** linked service ADF stages a Snowflake
 * unload through, or null when this deployment has none.
 *
 * This is a genuine infra prerequisite, not a tuning knob. Snowflake's
 * `COPY INTO <location>` unload — which `SnowflakeExportCopyCommand` delegates
 * to Snowflake to execute — can only write to an Azure **Blob** endpoint, so
 * ADF refuses the payload up front when the sink linked service is
 * `AzureBlobFS` (the ADLS Gen2 `dfs` endpoint):
 *
 *   ErrorCode=UnsupportPayloadForExternalCommand, ... Snowflake Export Copy
 *   Command validation failed: 'Snowflake copy command not support Connector
 *   type as 'not Azure Blob Storage'
 *
 * Learn documents exactly two supported shapes for a Snowflake source, and BOTH
 * require a Blob-typed linked service:
 *   - direct copy → the SINK linked service is Azure Blob Storage with shared
 *     access signature auth (it MAY point at a Gen2 account's blob endpoint);
 *   - staged copy → an interim Azure Blob Storage linked service, SAS auth
 *     absent a Snowflake `storageIntegration`.
 * Loom takes the staged shape because it preserves the ADLS Gen2 Bronze sink
 * the rest of the platform reads from (the paired Synapse Serverless endpoint
 * is provisioned over it).
 *   https://learn.microsoft.com/azure/data-factory/connector-snowflake
 */
function mirrorStagingBlobLinkedService(): string | null {
  const v = process.env.LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE;
  return v && v.trim() ? v.trim() : null;
}

/**
 * The `properties.type` of a linked service as the FACTORY reports it, or null
 * when it could not be read.
 *
 * Null means UNKNOWN — the linked service is absent, or unreadable by this
 * identity — and callers must not collapse that into "wrong type" or into
 * "fine". The same read-back-rather-than-assume pattern the source linked
 * service uses (`snowflake-adf.snowflakeDatasetKind`).
 */
async function readLinkedServiceType(name: string): Promise<string | null> {
  try {
    const ls = await getLinkedService(name);
    const t = ls?.properties?.type;
    return typeof t === 'string' && t ? t : null;
  } catch {
    return null;
  }
}

/**
 * How a Snowflake table can be moved into Bronze on this deployment.
 *
 * Split out as a pure function so the pairing is validated at CONSTRUCTION
 * time. Before #4083 the engine authored a `SnowflakeExportCopyCommand` source
 * against an `AzureBlobFS` sink unconditionally; ADF accepted the pipeline and
 * rejected every RUN, after the unconditional Delete had already cleared
 * Bronze. Deciding here means an unsupported pairing is never authored at all.
 */
export type SnowflakeCopyTransferPlan =
  | { kind: 'staged'; stagingLinkedService: string }
  | { kind: 'unsupported'; missing: string; message: string };

/** The ONE linked-service type Snowflake's COPY-unload can write to. */
const STAGING_REQUIRED_TYPE = 'AzureBlobStorage';

/**
 * Decide the transfer shape.
 *
 * `observedType` is the `properties.type` READ BACK from the factory for
 * `stagingLinkedService` — `null` when the linked service could not be read at
 * all. It is passed in rather than fetched here so this stays a pure function
 * that can be tested against every type ADF can return.
 *
 * WHY THE TYPE IS CHECKED AND NOT JUST THE NAME: a non-empty string proves only
 * that somebody set the variable. The first thing an operator does when a gate
 * says "point LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE at a Blob linked service"
 * is point it at the linked service they already have — which on every Loom
 * deployment is `loom_mirror_sink_adls`, an `AzureBlobFS` (ADLS Gen2) linked
 * service. That passed the name-only check, authored the pipeline, and
 * reproduced the exact #4083 failure the gate exists to prevent. Reading the
 * type is what makes the gate mean what it says.
 */
export function planSnowflakeCopyTransfer(
  stagingLinkedService: string | null,
  observedType: string | null,
): SnowflakeCopyTransferPlan {
  if (!stagingLinkedService) {
    return {
      kind: 'unsupported',
      missing: 'LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE',
      message:
        "Snowflake's COPY INTO unload can only write to an Azure Blob endpoint, so Azure Data Factory rejects a " +
        'Snowflake source paired with an ADLS Gen2 (AzureBlobFS) sink: "Snowflake copy command not support ' +
        'Connector type as \'not Azure Blob Storage\'". The documented path is a staged copy through an interim ' +
        'Azure Blob Storage linked service using shared access signature authentication. ' +
        'Loom BINDS that linked service for you once the deploy has provisioned the staging account it needs ' +
        '(platform/fiab/bicep/modules/landing-zone/mirror-staging.bicep, surfaced as LOOM_MIRROR_STAGING_ACCOUNT). ' +
        'Neither value is set here, so this deployment predates that module — re-run the infra deploy. Until then ' +
        'this mirror is gated rather than authoring a pipeline ADF would reject on every run (issue #4086).',
    };
  }

  if (observedType === STAGING_REQUIRED_TYPE) {
    return { kind: 'staged', stagingLinkedService };
  }

  // Read it back and it was something else — name the type actually found, so
  // the operator is not left guessing which of their linked services is wrong.
  if (observedType) {
    return {
      kind: 'unsupported',
      missing: 'LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE',
      message:
        `LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE points at "${stagingLinkedService}", which is a ` +
        `${observedType} linked service. Snowflake's COPY INTO unload can only write to an Azure Blob ` +
        `endpoint, so the staging linked service must be ${STAGING_REQUIRED_TYPE} with shared access ` +
        'signature authentication. An AzureBlobFS (ADLS Gen2 / dfs endpoint) linked service — including the ' +
        'Bronze sink this mirror writes to — is rejected by ADF with "Snowflake copy command not support ' +
        'Connector type as \'not Azure Blob Storage\'", which is the failure this gate exists to prevent. ' +
        'Unset LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE to let Loom bind a correctly typed one against the ' +
        'staging account the deploy provisioned, or point it at a real AzureBlobStorage linked service — but ' +
        'not at the Bronze sink.',
    };
  }

  // UNKNOWN is not "wrong type" and it is not "fine" (memory:
  // csa_loom_unknown_as_negative_class). Say precisely what happened — the
  // linked service could not be READ — and fail closed, because authoring on an
  // unverified pairing is what produced #4083.
  return {
    kind: 'unsupported',
    missing: 'staging-linked-service-unreadable',
    message:
      `LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE names "${stagingLinkedService}", but Loom could not READ that ` +
      'linked service from the data factory, so its type is unknown — this is NOT a report that the type is ' +
      'wrong. Either the linked service does not exist in this factory, or the Console identity lacks Data ' +
      'Factory read access to it. Loom is gating rather than authoring a pipeline whose source/sink pairing it ' +
      `could not verify. Confirm "${stagingLinkedService}" exists in the factory and that the Console UAMI holds ` +
      'Data Factory Contributor on it.',
  };
}

/**
 * Bind the interim Blob staging linked service — CREATING it when the platform
 * has deployed a staging account for it.
 *
 * This is the `auto-bind-by-default.md` §5 half of #4083. The gate that
 * preceded it told the operator to go set
 * LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE at "a Blob linked service", which is
 * a plumbing job Loom holds every value for and can therefore do itself.
 *
 * WHY THE LINKED SERVICE IS NOT IN BICEP. It must carry a SAS — Snowflake's COPY
 * unload runs in Snowflake's cloud and cannot use a managed identity, and Learn
 * requires SAS auth on the staging linked service for exactly that reason. The
 * only SAS bicep can mint is `listAccountSas`/`listServiceSas`, both of which
 * need `allowSharedKeyAccess: true`, which this estate's Azure Policy denies. So
 * bicep deploys the ACCOUNT (hardened, keyless) and the console mints an Entra
 * USER-DELEGATION SAS against it here — no account key exists to leak.
 *
 * Re-bound on every Start, so a linked service deleted or edited out-of-band
 * self-heals and the SAS is refreshed (auto-bind-by-default.md §3).
 */
type StagingBinding =
  | { ok: true; name: string; stagingPath: string; autoBound: boolean; expiresAt: string | null }
  | { ok: false; missing: string; message: string };

async function bindStagingLinkedService(mirrorId: string): Promise<StagingBinding> {
  const pinned = mirrorStagingBlobLinkedService();
  const account = mirrorStagingAccount();

  // No staging account deployed → nothing to auto-bind. A pinned name is still
  // honoured (brownfield); otherwise planSnowflakeCopyTransfer gates below.
  if (!account) {
    return pinned
      ? { ok: true, name: pinned, stagingPath: `${STAGING_PATH_ROOT}/${mirrorId}`, autoBound: false, expiresAt: null }
      : { ok: false, missing: 'LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE', message: '' };
  }

  const name = pinned || STAGING_LS_CONVENTION_NAME;
  try {
    const sas = await generateContainerWriteSasUri(STAGING_PATH_ROOT, STAGING_SAS_TTL_HOURS, account);
    await upsertLinkedService(name, {
      name,
      properties: {
        type: 'AzureBlobStorage',
        description:
          'Loom Snowflake mirror staging (scratch). Container-scoped Entra user-delegation SAS, ' +
          'refreshed on every mirror Start. Not a data store — purged daily by lifecycle policy.',
        typeProperties: {
          // ADF stores this encrypted and never reads it back out.
          sasUri: { type: 'SecureString', value: sas.containerSasUri },
        },
      },
    } as any);
    // The SAS URI is CONTAINER-scoped, so the staging path is relative to that
    // container — prefixing it with the container name again would resolve to
    // `loom-mirror-staging/loom-mirror-staging/<id>`.
    return { ok: true, name, stagingPath: mirrorId, autoBound: true, expiresAt: sas.expiresAt };
  } catch (e: any) {
    return {
      ok: false,
      missing: 'staging-linked-service-bind-failed',
      message:
        `Loom could not bind the Snowflake staging linked service "${name}" against staging account ` +
        `"${account}": ${e?.message || String(e)}. The account is deployed by ` +
        'platform/fiab/bicep/modules/landing-zone/mirror-staging.bicep, which also grants the Console UAMI ' +
        'Storage Blob Delegator (to mint the SAS) and Storage Blob Data Contributor on it. If this deployment ' +
        'predates that module, or those grants have not propagated yet, re-run Start.',
    };
  }
}

/**
 * Snowflake source linked service to bind.
 *
 * An operator MAY pin their own with `LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE`
 * (brownfield estates have hand-tuned linked services with private endpoints we
 * must not clobber). When they have not, the platform builds one from the
 * mirror's Loom connection — see `snowflake-adf.resolveSnowflakeLinkedService`.
 * The env var is an OVERRIDE, never a prerequisite: requiring it was an
 * `auto-bind-by-default.md` §5 violation, since Loom holds every value the
 * linked service needs.
 */
function mirrorSnowflakeLinkedService(): string | null {
  const v = process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE || process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE;
  return v && v.trim() ? v.trim() : null;
}

/**
 * Is the ADF Copy path usable?
 *
 * The FACTORY is the only genuine infra prerequisite (bicep deploys it). Neither
 * linked service is one any more: the SOURCE is auto-bound from the mirror's
 * connection (`snowflake-adf.resolveSnowflakeLinkedService`) and the ADLS SINK is
 * auto-created from `LOOM_BRONZE_URL`
 * (`mirror-adf-shared.ensureMirrorAdlsLinkedService`). This used to also require
 * `LOOM_MIRROR_ADLS_LINKED_SERVICE`, which no shipped deployment sets — so the
 * Snowflake path was gated shut on every estate by a value the platform could
 * compose itself (auto-bind-by-default.md §5).
 *
 * The Bronze binding is checked by the caller (`mirror-engine`'s
 * `bronzeConfigured()`), and again inside the sink ensure, so a lake-less
 * deployment still gets one honest gate naming LOOM_BRONZE_URL.
 */
export function adfCopyConfigured(): boolean {
  return !!process.env.LOOM_ADF_NAME
    && !adfCdcConfigGate();
}


/** ADF Copy pipeline name — stable + safe ([A-Za-z0-9_], first char a letter). */
function adfCopyName(mirrorId: string): string {
  const safe = (mirrorId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'mirror';
  return `loom_copy_${safe}`;
}

/** The schedule/tumbling trigger that re-runs a mirror's Copy pipeline. */
function adfCopyTriggerName(pipelineName: string): string {
  return adfSafeName(`${pipelineName}_trg`);
}

/**
 * Is this Delete activity gated behind a Copy that SUCCEEDED?
 *
 * That single property is what separates the safe copy-then-swap shape from the
 * delete-first shape that empties Bronze whenever the Copy fails. A Delete with
 * `dependsOn: []` is a ROOT activity: ADF runs it unconditionally, before
 * anything has been written.
 *
 * Keyed to the SHAPE (does a successful Copy dominate this Delete?), never to a
 * name or an authoring version — a mutation that renames the activities, adds a
 * decoy dependency on a non-Copy activity, or depends on a Copy with a
 * `Completed`/`Failed`/`Skipped` condition is still delete-first and is still
 * caught here.
 */
function deleteIsGatedOnCopySuccess(act: any, byName: Map<string, any>): boolean {
  const deps = Array.isArray(act?.dependsOn) ? act.dependsOn : [];
  return deps.some((d: any) => {
    const conds = Array.isArray(d?.dependencyConditions) ? d.dependencyConditions : [];
    if (!conds.includes('Succeeded')) return false;
    return byName.get(String(d?.activity ?? ''))?.type === 'Copy';
  });
}

/**
 * What `disarmExistingCopyPipeline` ACTUALLY did. Every field is an observation,
 * not an intention — `summary` is built from these and must never assert
 * something the calls did not establish (deploy-integrity.md R7).
 */
export interface CopyDisarmOutcome {
  /**
   * `stopped` is read back from the factory. `stop-requested` is an accepted
   * request nobody waited on; `unconfirmed` is one that was waited on and never
   * read back as `Stopped`.
   */
  trigger:
    | 'stopped' | 'already-stopped' | 'absent' | 'stop-requested' | 'unconfirmed'
    | 'stop-failed' | 'unreadable' | 'not-checked';
  pipeline: 'absent' | 'already-safe' | 'rewritten' | 'rewrite-failed' | 'unreadable' | 'not-checked';
  /** Delete-first activities actually removed from the STORED definition. */
  deletesRemoved: number;
  summary: string;
}

/**
 * How long a caller that must KNOW the schedule is off is prepared to wait.
 * Only Stop passes this. The refusal paths of Start do not: they report nothing
 * as stopped that they did not read, so waiting would only slow Start down.
 */
export interface CopyDisarmConfirm {
  /** Longest wait for any one Data Factory call. */
  callCapMs: number;
  /** Pause between read-backs of the trigger. */
  pollMs: number;
  /** From the start of the disarm: give up on seeing `Stopped`. */
  confirmWithinMs: number;
  /** From the start of the disarm: wait on no Data Factory call past this. */
  finishWithinMs: number;
}

/** No answer in time. The request may still be applied by Data Factory. */
class AdfNoAnswer extends Error {}

/** `work`, or a rejection once `ms` has passed. `work` itself is not cancelled. */
export function answerWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AdfNoAnswer(`Data Factory did not answer within ${Math.round(ms / 1000)}s`)), ms,
    );
    work.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/**
 * Repair a mirror's ALREADY-PROVISIONED ADF artifacts when this deployment
 * cannot run the copy correctly.
 *
 * WHY THIS EXISTS. Gating only stops Loom from authoring a NEW bad pipeline. It
 * does nothing about one that is already in the factory: the gate returns long
 * before `upsertPipeline`, so a delete-first definition provisioned by an older
 * build survives untouched, and its ScheduleTrigger keeps firing on cadence.
 * Measured on `loom_copy_1ac5d678` (2026-08-26): trigger `runtimeState: Started`,
 * hourly, 14 triggered runs that day; every one of the three Delete activities
 * `Succeeded` and every Copy `Failed`. Those Deletes removed nothing only
 * because the Copy had never once succeeded, so the Bronze prefix they sweep had
 * never been populated (`foldersDeleted: 0`, no `filesDeleted`, on every run
 * sampled). That is luck, not safety: the first time a Copy succeeds the prefix
 * IS populated, and the next run's Delete — which runs first and unconditionally
 * — empties it whenever that run's Copy fails.
 *
 * Which makes shipping a Copy fix while leaving the old pipeline armed strictly
 * MORE dangerous than the broken state it replaces. Hence: repair, don't just
 * gate (auto-bind-by-default.md §3 — a stale binding is a bug to fix
 * automatically, not a message to show the user).
 *
 * ── ORDER: STOP THE TRIGGER FIRST, THEN REWRITE THE DEFINITION ──────────────
 * This order is chosen for what it leaves behind when it dies HALFWAY, which is
 * the only interesting case:
 *
 *   stop → rewrite  (chosen). If the rewrite fails or the process dies after the
 *     stop, the definition is still delete-first but it can no longer FIRE on a
 *     schedule. The hazard is inert.
 *   rewrite → stop  (rejected). If the REWRITE fails — the likelier failure, as
 *     it is a full PUT of a document that must first be read, versus a
 *     parameterless POST — we abort with a delete-first pipeline still on a live
 *     trigger. That is exactly the state this function exists to eliminate, and
 *     we would have spent our one attempt getting nowhere.
 *
 * The rule generalises: perform the action that REMOVES REACHABILITY before the
 * action that removes the hazard itself, so every prefix of the sequence is safe.
 *
 * What this canNOT do: a run already in flight when the trigger stops keeps
 * going, and a stopped trigger does not prevent a manual run of a pipeline that
 * is still delete-first. That is why the rewrite is still attempted after the
 * stop, and why a failed rewrite is REPORTED rather than swallowed.
 */
export async function disarmExistingCopyPipeline(
  mirrorId: string, confirm?: CopyDisarmConfirm,
): Promise<CopyDisarmOutcome> {
  const pipelineName = adfCopyName(mirrorId);
  const triggerName = adfCopyTriggerName(pipelineName);

  // No factory configured means there is nothing to reach and nothing we can
  // claim about. Say "not checked" rather than "nothing to disarm" — those are
  // different facts (memory: csa_loom_unknown_as_negative_class).
  if (adfCdcConfigGate()) {
    return {
      trigger: 'not-checked', pipeline: 'not-checked', deletesRemoved: 0,
      summary:
        `Loom did NOT check whether a previously provisioned pipeline (${pipelineName}) is still armed, because no ` +
        'data factory is configured in this deployment. If this mirror was provisioned by an earlier deployment, ' +
        'its trigger may still be running.',
    };
  }

  const began = Date.now();
  const left = (within: number) => began + within - Date.now();
  /** One Data Factory call, waited on no longer than `confirm` allows. */
  const ask = <T>(call: () => Promise<T>): Promise<T> => {
    if (!confirm) return call();
    const ms = Math.min(confirm.callCapMs, left(confirm.finishWithinMs));
    if (ms <= 0) return Promise.reject(new AdfNoAnswer('Loom ran out of time before asking Data Factory'));
    return answerWithin(call(), ms);
  };
  const message = (e: any): string => e?.message || String(e);

  // ── 1. Remove reachability: stop the schedule ─────────────────────────────
  /** Read `runtimeState` back until it is `Stopped` or the time is up. */
  const readBack = async (c: CopyDisarmConfirm): Promise<{ off: boolean; seen: string }> => {
    let seen = 'there was no time left to read the trigger back';
    while (left(c.confirmWithinMs) > 0) {
      try {
        const trg = await answerWithin(getTrigger(triggerName), Math.min(c.callCapMs, left(c.confirmWithinMs)));
        const state = trg?.properties?.runtimeState;
        if (state === 'Stopped') return { off: true, seen: state };
        seen = state ? `it still read ${state}` : 'it was read back with no runtimeState';
      } catch (e: any) {
        seen = `it could not be read back: ${message(e)}`;
      }
      if (left(c.confirmWithinMs) <= c.pollMs) break;
      await new Promise((resolve) => setTimeout(resolve, c.pollMs));
    }
    return { off: false, seen };
  };

  let trigger: CopyDisarmOutcome['trigger'] = 'absent';
  let triggerDetail = '';
  /**
   * Ask for the stop. Data Factory may accept it (200 or 202) before the trigger
   * is off, so acceptance alone is never reported as `stopped`.
   */
  const requestStop = async (): Promise<void> => {
    try {
      await ask(() => stopTrigger(triggerName));
    } catch (e: any) {
      // With `confirm`, no answer is not a refusal: the read-back decides.
      if (!(e instanceof AdfNoAnswer)) {
        trigger = 'stop-failed';
        triggerDetail = message(e);
        return;
      }
    }
    if (!confirm) {
      trigger = 'stop-requested';
      return;
    }
    const result = await readBack(confirm);
    trigger = result.off ? 'stopped' : 'unconfirmed';
    if (!result.off) triggerDetail = result.seen;
  };

  /** Set when a 404 could not be told apart from an unreachable factory. */
  let factoryUnreachable = '';
  let trg: Awaited<ReturnType<typeof getTrigger>> | null = null;
  let readError: any = null;
  try {
    trg = await ask(() => getTrigger(triggerName));
  } catch (e: any) {
    readError = e;
  }
  if (readError?.status === 404) {
    // ARM also answers 404 for a factory, resource group or subscription that is
    // not there. The trigger is absent only if the factory itself answers and
    // the trigger is still missing when read again.
    try {
      await ask(() => getDefaultFactory());
    } catch (e: any) {
      factoryUnreachable = message(e);
    }
    if (!factoryUnreachable) {
      try {
        trg = await ask(() => getTrigger(triggerName));
        readError = null;
      } catch (e: any) {
        readError = e;
      }
    }
  }

  if (factoryUnreachable) {
    trigger = 'unreadable';
    triggerDetail =
      'Data Factory answered 404 for the trigger, and Loom could not read the factory itself to tell a missing ' +
      `trigger from a wrong factory address: ${factoryUnreachable}`;
  } else if (!readError) {
    const state = trg?.properties?.runtimeState;
    // Stopping an already-stopped trigger is a no-op in ADF, so when the state is
    // UNKNOWN the safe move is to stop it rather than to assume it is idle.
    // A caller waiting for proof accepts only the two states that are off.
    const off = confirm ? state === 'Stopped' || state === 'Disabled' : !!state && state !== 'Started';
    if (off) trigger = 'already-stopped';
    else await requestStop();
  } else if (readError.status !== 404) {
    // Could not READ the trigger. That is not evidence it is idle, so attempt
    // the stop regardless rather than leave a possibly-armed schedule running.
    await requestStop();
    if ((trigger as CopyDisarmOutcome['trigger']) === 'stop-failed') {
      trigger = 'unreadable';
      triggerDetail = message(readError);
    }
  }

  // ── 2. Remove the hazard: strip the delete-first activities ───────────────
  // Only Deletes that are NOT gated on a successful Copy are removed. A Delete
  // from the corrected shape is load-bearing — it retires the previous
  // generation — and stripping it would trade data loss for unbounded duplicate
  // accumulation, a different defect.
  let pipeline: CopyDisarmOutcome['pipeline'] = 'absent';
  let deletesRemoved = 0;
  let pipelineDetail = '';
  let rewriteUnanswered = false;
  let existing: any = null;
  if (factoryUnreachable) {
    // A 404 from an unreachable factory would read as "no pipeline".
    pipeline = 'unreadable';
    pipelineDetail = 'the factory could not be read';
  } else {
    try {
      existing = await ask(() => getPipeline(pipelineName));
    } catch (e: any) {
      existing = null;
      // When the trigger read failed with anything but a 404, nothing has shown
      // that the factory address is right, so a 404 here is not proof of absence.
      const factoryAnswered = !readError || readError.status === 404;
      pipeline = e?.status === 404 && factoryAnswered ? 'absent' : 'unreadable';
      if (pipeline === 'unreadable') pipelineDetail = message(e);
    }
  }
  if (existing) {
    const acts: any[] = Array.isArray(existing?.properties?.activities) ? existing.properties.activities : [];
    const byName = new Map<string, any>(acts.map((a) => [String(a?.name ?? ''), a]));
    const armed = acts.filter((a) => a?.type === 'Delete' && !deleteIsGatedOnCopySuccess(a, byName));
    if (!armed.length) {
      pipeline = 'already-safe';
    } else {
      const armedNames = new Set(armed.map((a) => String(a?.name ?? '')));
      const kept = acts
        .filter((a) => !armedNames.has(String(a?.name ?? '')))
        .map((a) => {
          const deps = Array.isArray(a?.dependsOn) ? a.dependsOn : [];
          const pruned = deps.filter((d: any) => !armedNames.has(String(d?.activity ?? '')));
          return pruned.length === deps.length ? a : { ...a, dependsOn: pruned };
        });
      try {
        await ask(() => upsertPipeline(pipelineName, {
          name: pipelineName,
          properties: { ...existing.properties, activities: kept },
        } as any));
        deletesRemoved = armed.length;
        pipeline = 'rewritten';
      } catch (e: any) {
        pipeline = 'rewrite-failed';
        rewriteUnanswered = e instanceof AdfNoAnswer;
        pipelineDetail = message(e);
      }
    }
  }

  // ── 3. Report exactly what happened ───────────────────────────────────────
  const triggerPhrase = {
    'stopped': `its schedule trigger ${triggerName} was STOPPED`,
    'already-stopped': `its schedule trigger ${triggerName} was already stopped`,
    'stop-requested':
      `a stop was requested for its schedule trigger ${triggerName}; Loom did not wait to confirm that it is off`,
    'unconfirmed':
      `a stop was requested for its schedule trigger ${triggerName} but not confirmed (${triggerDetail}), ` +
      'so it may still be firing',
    'absent': 'it has no schedule trigger',
    'stop-failed': `its schedule trigger ${triggerName} could NOT be stopped (${triggerDetail}) and may still be firing`,
    'unreadable': `its schedule trigger ${triggerName} could NOT be read or stopped (${triggerDetail}), so whether it is still firing is UNKNOWN`,
    'not-checked': 'its schedule trigger was not checked',
  }[trigger];
  const pipelinePhrase = {
    'absent': 'no previously provisioned pipeline exists in the factory',
    'already-safe': 'the stored pipeline has no delete-first activity',
    'rewritten': `${deletesRemoved} delete-first activit${deletesRemoved === 1 ? 'y was' : 'ies were'} REMOVED from the stored pipeline`,
    'rewrite-failed': rewriteUnanswered
      ? `a rewrite removing delete-first activities from the stored pipeline was not confirmed (${pipelineDetail})`
      : `the stored pipeline still holds delete-first activities and could NOT be rewritten (${pipelineDetail})`,
    'unreadable': `the stored pipeline could NOT be read (${pipelineDetail}), so whether it holds a delete-first activity is UNKNOWN`,
    'not-checked': 'the stored pipeline was not checked',
  }[pipeline];

  return {
    trigger, pipeline, deletesRemoved,
    summary: `Existing ADF artifacts for this mirror (${pipelineName}): ${pipelinePhrase}, and ${triggerPhrase}.`,
  };
}

/** Refresh cadence → ADF schedule-trigger recurrence. 'on-demand' = no trigger. */
function copyRecurrence(cadence: string): { frequency: string; interval: number } | null {
  switch (cadence) {
    case '15min': return { frequency: 'Minute', interval: 15 };
    case '1h': return { frequency: 'Hour', interval: 1 };
    case '4h': return { frequency: 'Hour', interval: 4 };
    case 'daily': return { frequency: 'Day', interval: 1 };
    default: return null; // 'on-demand'
  }
}

/**
 * What each sync mode ACTUALLY produces on the ADF Copy runtime.
 *
 * The three modes have to be observably different or the selector is decoration.
 * On this backend they are three different sets of ADF artifacts:
 *
 *   snapshot    → the pipeline runs ONCE. No trigger is registered at all.
 *   incremental → a ScheduleTrigger at the deployment cadence
 *                 (LOOM_MIRROR_COPY_CADENCE, default 1h).
 *   continuous  → a TumblingWindowTrigger at the 15-minute floor with
 *                 maxConcurrency 1, so windows queue rather than overlap.
 *
 * HONESTY NOTE (deploy-integrity.md R7): on this backend `incremental` means
 * "re-copied on a schedule", not row-level change capture — the ADF Snowflake
 * connector has no CDC source, so each run is a full refresh: a fresh copy
 * followed by a delete of the previous generation.
 * Snowflake CHANGES/stream-based row-level deltas are a disclosed follow-up, and
 * the wizard's per-source note says exactly this rather than implying more.
 */
export type CopyTriggerPlan =
  | { kind: 'none'; reason: string }
  | { kind: 'schedule'; cadence: string; recurrence: { frequency: string; interval: number } }
  | { kind: 'tumbling'; cadence: string; recurrence: { frequency: string; interval: number } };

export function planCopyTrigger(
  syncMode: MirrorSource['syncMode'],
  cadence: string,
): CopyTriggerPlan {
  if (syncMode === 'snapshot') {
    return { kind: 'none', reason: 'One-time full load (sync mode: snapshot); no ongoing trigger was registered.' };
  }
  if (syncMode === 'continuous') {
    return { kind: 'tumbling', cadence: '15min', recurrence: { frequency: 'Minute', interval: 15 } };
  }
  const recurrence = copyRecurrence(cadence);
  if (!recurrence) {
    return { kind: 'none', reason: `One-time full load (LOOM_MIRROR_COPY_CADENCE=${cadence} means on-demand); no ongoing trigger was registered.` };
  }
  return { kind: 'schedule', cadence, recurrence };
}


/**
 * Return a Gated result — and first REPAIR whatever this mirror already has in
 * the factory.
 *
 * Every gate in `runMirrorAdfCopy` returns before `upsertPipeline`, so without
 * this a gate is purely advisory for an already-provisioned mirror: it stops the
 * next bad pipeline being written and leaves the existing one running. Routing
 * all of them through here makes "Loom cannot run this correctly" and "so Loom
 * has made sure it is not running" the same event.
 *
 * The disarm's own account of what it did is appended to the gate message, so
 * the operator is told the true post-state — including when the repair itself
 * failed or could not be verified — rather than being left to assume the gate
 * made things safe (deploy-integrity.md R7).
 */
async function gatedRun(
  mirrorId: string, missing: string, message: string, note: string,
): Promise<MirrorRunResult> {
  const disarm = await disarmExistingCopyPipeline(mirrorId);
  return {
    ok: false, status: 'Gated', backend: 'azure-native-cdc', engine: 'adf-copy', tables: [],
    gate: { missing, message: `${message} ${disarm.summary}` },
    note,
  };
}

/**
 * POSITIVE evidence that ADF REFUSED the trigger call, or `null` when nothing
 * establishes it.
 *
 * The sibling of the Snowflake R7 defect, in the same file's blast radius: the
 * trigger-start `catch` used to append "re-run Start or grant the Console UAMI
 * Data Factory Contributor" to EVERY failure, whatever ADF said. A missing
 * pipeline reference, a 409 on a concurrent update, a 429, an ARM outage — all
 * of them told the operator to go check an RBAC grant that was, in every one of
 * those cases, already correct.
 *
 * So the grant is named only on evidence of a refusal:
 *   - a STRUCTURED status: `adf-client`'s `jsonOrThrow` rides `status` along on
 *     the thrown error precisely "so a BFF route can classify … without regexing
 *     the message". Reading the field beats parsing prose, so it is read first.
 *   - failing that, ARM's own denial CODES in the message. `startTrigger` throws
 *     a bare Error with the status interpolated into the string, so the prose
 *     path is not dead code — it is the only path for that call.
 *
 * The `40[13]` alternation is ANCHORED (`status-token.ts`). Unanchored, it
 * matches inside a factory or trigger name — `loom_copy_403abc_trg` — which is
 * exactly how `_az-failure-class.mjs` once classified `rg-loom-503` as transient.
 */
export function adfDenialEvidence(e: unknown): string | null {
  const err = (e ?? null) as { status?: unknown; statusCode?: unknown; message?: unknown } | null;
  const raw = err?.status ?? err?.statusCode;
  const status = Number(raw ?? 0);
  if (status === 401 || status === 403) return `ARM answered ${status}`;
  const msg = typeof err?.message === 'string' ? err.message : String(e ?? '');
  const DENIED = new RegExp(
    [
      'AuthorizationFailed',
      'LinkedAuthorizationFailed',
      'does not have authorization',
      'Forbidden',
      'Unauthorized',
      statusToken('40[13]'),
    ].join('|'),
    'i',
  );
  const m = DENIED.exec(msg);
  return m ? `ARM refused the call (${m[0]})` : null;
}

/**
 * The run note for a trigger that would not start. The initial load DID run —
 * that part is established and is stated first — and the cause of the trigger
 * failure is named only when `adfDenialEvidence` found it.
 *
 * Exported so it is directly testable: inline, it could be reverted to the
 * unconditional string with the whole suite still green.
 */
export function describeTriggerStartFailure(
  kind: CopyTriggerPlan['kind'],
  e: unknown,
): string {
  const label = kind === 'tumbling' ? 'tumbling-window' : 'schedule';
  const detail = (e as { message?: string } | null)?.message || String(e ?? '');
  const denial = adfDenialEvidence(e);
  if (denial) {
    return (
      ` Initial load ran; the ongoing ${label} trigger could NOT be started — ${denial}: ${detail}. ` +
      'This one IS a permission problem and ARM named it: grant the Console UAMI "Data Factory Contributor" ' +
      'on the factory, then re-run Start.'
    );
  }
  return (
    ` Initial load ran; the ongoing ${label} trigger could NOT be started: ${detail}. ` +
    'Loom did NOT establish why — this was not shown to be a permission problem, so do not start by changing ' +
    'role assignments. Re-run Start to try again; if it fails the same way, the ADF message above is the whole ' +
    'of what is known.'
  );
}


/**
 * The database a Snowflake name resolves to, for comparison.
 *
 * Snowflake folds an unquoted identifier to upper case and keeps a
 * double-quoted one exactly. The listing query interpolates `src.database`
 * unquoted, and the linked service hands its value to the connector as typed.
 * So `sales`, `Sales`, `SALES` and `"SALES"` are one database, while `"sales"`
 * is another. A name that cannot be written unquoted (`my-db`) is compared
 * exactly: folding it could merge two databases.
 */
function snowflakeDatabaseKey(name: string): string {
  const n = name.trim();
  const quoted = /^"((?:[^"]|"")*)"$/.exec(n);
  if (quoted) return quoted[1].replace(/""/g, '"');
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(n) ? n.toUpperCase() : n;
}

/**
 * The database an operator-pinned linked service names, or null when it cannot
 * be established (unreadable, absent, or parameterised). V2 carries `database`;
 * the legacy V1 connector carries `db=` in its connection string, which is never
 * echoed because it can hold other values.
 */
async function pinnedSnowflakeDatabase(linkedServiceName: string): Promise<string | null> {
  try {
    const props: any = (await getLinkedService(linkedServiceName))?.properties?.typeProperties;
    let db: unknown = props?.database;
    if (db === undefined && typeof props?.connectionString === 'string') {
      const hit = /[?&;]db=([^&;]*)/i.exec(props.connectionString);
      db = hit ? decodeURIComponent(hit[1]) : undefined;
    }
    if (typeof db !== 'string' || !db.trim() || db.trim().startsWith('@')) return null;
    return db.trim();
  } catch {
    return null;
  }
}

/**
 * Compare the mirror's database with the one the Copy will actually read.
 *
 * Tables are listed from `src.database`, but the source dataset carries only
 * schema + table, so the linked service's database is what gets copied. When the
 * two differ, a same-named table in the other database is copied and reported as
 * success.
 *
 * A missing database or a missing / non-Snowflake connection is not judged here:
 * `ensureSnowflakeBinding` already gates each of those with its own message.
 */
async function checkSnowflakeDatabase(src: MirrorSource): Promise<{ mismatch?: string; note: string }> {
  const wanted = (src.database || '').trim();
  if (!wanted) return { note: '' };
  // Same variable as `resolveSnowflakeLinkedService`, which ignores the connection when it is set.
  const pinned = (process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE || '').trim();
  let actual: string;
  let source: string;
  let fix: string;
  if (pinned) {
    const db = await pinnedSnowflakeDatabase(pinned);
    if (!db) {
      return {
        note:
          `Loom could not read a database name from the linked service ${pinned} (pinned by ` +
          `LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE), so it has NOT confirmed that it matches this mirror's database ` +
          `${wanted}. The copy reads whichever database that linked service connects to.`,
      };
    }
    actual = db;
    source = `the linked service ${pinned} (pinned by LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE)`;
    fix = `point that linked service at ${wanted}`;
  } else {
    if (!src.connectionId) return { note: '' };
    const conn = await loadConnection(src.tenantId || '', src.connectionId);
    if (!conn || conn.type !== 'snowflake' || !conn.database?.trim()) return { note: '' };
    actual = conn.database.trim();
    source = `connection "${conn.name}"`;
    fix = `bind a Snowflake connection for database ${wanted}`;
  }
  if (snowflakeDatabaseKey(actual) === snowflakeDatabaseKey(wanted)) return { note: '' };
  return {
    note: '',
    mismatch:
      `This mirror is set to Snowflake database ${wanted}, but ${source} names database ${actual}, and the copy ` +
      `would read ${actual}. Loom did not start it. Change the mirror's database to ${actual} if that is the ` +
      `data you want, or ${fix}.`,
  };
}

/**
 * Provision + run an ADF Copy pipeline that lands each selected table as Parquet
 * in ADLS Bronze (copy-then-swap full refresh), and — unless syncMode is
 * 'snapshot' — register a schedule trigger that re-runs the copy on a cadence
 * (LOOM_MIRROR_COPY_CADENCE, default '1h'). Returns a MirrorRunResult carrying the
 * pipeline name (the ADF run-id receipt) + per-table Parquet landing paths. The
 * Snowflake source and the AzureBlobFS sink are BOTH auto-bound — the source from
 * the mirror's Loom Connection, the sink from the deployment's Bronze account —
 * so neither is an env var the operator has to discover. Real ARM calls; failures
 * surface verbatim (no fake success).
 */
export async function runMirrorAdfCopy(
  mirrorId: string, workspaceId: string, src: MirrorSource, tableSpecs: MirrorTableSpec[], note: string,
  /**
   * Bounds for the initial-load poll (#4025). Optional, defaulting to
   * `ADF_RUN_TIMEOUT_MS` / `ADF_RUN_POLL_MS`, and present so the STILL-RUNNING
   * arm is reachable from a spec in milliseconds. Without it the only way to
   * exercise that branch would be to let a test wait two minutes — which is how
   * a timeout branch ends up with no coverage at all.
   */
  runBounds?: { runTimeoutMs?: number; runPollMs?: number },
): Promise<MirrorRunResult> {
  const adfGate = adfCdcConfigGate();
  if (adfGate) {
    return gatedRun(
      mirrorId,
      adfGate.missing,
      'Snowflake mirroring runs on an ADF Copy runtime (no Microsoft Fabric). This deployment has no Data ' +
        `Factory bound: ${adfGate.missing}. platform/fiab/bicep deploys it. Neither linked service is a ` +
        "prerequisite — Loom builds the Snowflake source from the mirror's connection and the ADLS sink from " +
        'the deployment’s Bronze account.',
      note,
    );
  }

  // ── Refuse a database mismatch BEFORE anything is written ─────────────────
  // Every bind below writes to ADF, so this has to come first.
  const database = await checkSnowflakeDatabase(src);
  if (database.mismatch) {
    return gatedRun(mirrorId, 'snowflake-database-mismatch', database.mismatch, note);
  }
  // Carried on every later outcome: `note` on gates and errors, `adfNote` on runs.
  if (database.note) note = `${note} ${database.note}`;

  // ── Validate the source/sink pairing BEFORE authoring anything ────────────
  // Cheapest gate first: if this deployment cannot move a Snowflake row into
  // Bronze at all, say so now rather than binding a linked service, enumerating
  // the source, and authoring a pipeline whose every run ADF will reject.
  //
  // The staging linked service's TYPE is read back from the factory, not
  // inferred from the variable being set — see planSnowflakeCopyTransfer for
  // why a name-only check is not a gate. This mirrors what the SOURCE linked
  // service already does via snowflakeDatasetKind().
  const stagingLs = mirrorStagingBlobLinkedService();
  const staging = await bindStagingLinkedService(mirrorId);
  if (!staging.ok && staging.missing === 'staging-linked-service-bind-failed') {
    return gatedRun(mirrorId, staging.missing, staging.message, note);
  }
  const stagingName = staging.ok ? staging.name : stagingLs;
  const transfer = planSnowflakeCopyTransfer(
    stagingName,
    stagingName ? await readLinkedServiceType(stagingName) : null,
  );
  if (transfer.kind === 'unsupported') {
    return gatedRun(mirrorId, transfer.missing, transfer.message, note);
  }

  // ── Auto-bind the ADLS Bronze sink (auto-bind-by-default.md §5) ────────────
  // Created here rather than demanded via LOOM_MIRROR_ADLS_LINKED_SERVICE, which
  // no shipped deployment sets. Re-upserted every Start, so a sink deleted
  // out-of-band self-heals (§3). An operator-pinned name still wins.
  const sink = await ensureMirrorAdlsLinkedService();
  if ('gate' in sink) {
    return gatedRun(mirrorId, sink.gate.missing, sink.gate.message, note);
  }
  const adlsLs = sink.linkedServiceName;

  // ── Auto-bind the Snowflake linked service (auto-bind-by-default.md §5) ────
  // Built from the mirror's Loom Connection, named after it, and re-upserted on
  // every Start so a linked service deleted or edited out-of-band self-heals.
  const bound = await resolveSnowflakeLinkedService(src.tenantId || '', src.connectionId);
  if ('gate' in bound) {
    return gatedRun(mirrorId, bound.gate.missing, bound.gate.message, note);
  }
  const sourceLs = bound.binding.linkedServiceName;
  // A pinned linked service may be the LEGACY V1 connector; read its type rather
  // than assuming, because a V2 dataset on a V1 linked service is rejected.
  const kind = await snowflakeDatasetKind(sourceLs);

  // ── Resolve WHICH tables replicate, and honour the Iceberg toggle ──────────
  // No explicit subset means "mirror everything", which on this backend requires
  // a real enumeration — a Copy pipeline needs a dataset per table. This is also
  // where `includeIcebergTables` becomes load-bearing: Snowflake-managed Iceberg
  // tables are excluded unless the mirror asked for them.
  let specs = tableSpecs;
  let tableNote = '';
  // Null when no enumeration ran (an explicit subset was pinned) or the probe
  // could not be read — never conflated with "the role sees zero schemas".
  let visibleSchemas: number | null = null;
  if (!specs.length) {
    const listed = await listSnowflakeTables(src.tenantId || '', src.connectionId, src.database);
    if ('gate' in listed) {
      return gatedRun(mirrorId, listed.gate.missing, listed.gate.message, note);
    }
    const all = listed.tables;
    visibleSchemas = listed.visibleSchemas;
    const kept = src.includeIcebergTables ? all : all.filter((t) => !t.isIceberg);
    const dropped = all.length - kept.length;
    specs = kept.slice(0, MAX_TABLES).map((t) => ({ schema: t.schema, table: t.table }));
    if (!listed.icebergKnown) {
      tableNote = ` Enumerated ${all.length} tables (this Snowflake edition does not expose IS_ICEBERG, so no table could be classified as Iceberg).`;
    } else if (src.includeIcebergTables) {
      const ice = all.filter((t) => t.isIceberg).length;
      tableNote = ` Enumerated ${all.length} tables, including ${ice} Snowflake-managed Iceberg table${ice === 1 ? '' : 's'}.`;
    } else {
      tableNote = ` Enumerated ${all.length} tables${dropped ? `; excluded ${dropped} Snowflake-managed Iceberg table${dropped === 1 ? '' : 's'} (turn on "Include Iceberg tables" to mirror them)` : ''}.`;
    }
  }
  if (!specs.length) {
    // Zero tables has TWO causes and they send the operator to different
    // places. The visibility probe (see snowflake-adf) distinguishes them, so
    // this names the one that actually happened instead of guessing.
    const noVisibility = visibleSchemas === 0;
    const base = noVisibility
      ? `The connection's role cannot see ANY schema in Snowflake database ${src.database}, so no table list could be built. ` +
        'This is a grants problem, not an empty database: grant the role USAGE on the database and its schemas, and SELECT on the tables to mirror.'
      : `No tables were found in Snowflake database ${src.database}` +
        (visibleSchemas === null
          ? ' (Loom could not determine whether the role can see its schemas, so a missing grant is still possible).'
          : ` across the ${visibleSchemas} schema(s) the role can see.`);
    return gatedRun(
      mirrorId,
      noVisibility ? 'snowflake-grants' : 'tables',
      src.includeIcebergTables || noVisibility
        ? base
        : `${base} If its tables are Snowflake-managed Iceberg tables, turn on "Include Iceberg tables" on the mirror.`,
      note,
    );
  }
  const tableSpecsResolved = specs;


  const pipelineName = adfCopyName(mirrorId);
  const basePath = `mirrors/${workspaceId}/${mirrorId}`;
  const cadence = (process.env.LOOM_MIRROR_COPY_CADENCE || '1h').trim();
  const triggerPlan = planCopyTrigger(src.syncMode, cadence);

  // One source dataset + one Parquet sink dataset + a copy-then-swap activity
  // pair per selected table. Datasets named off the pipeline + table (safe).
  const activities: unknown[] = [];
  try {
    for (const t of tableSpecsResolved) {
      const srcDs = adfSafeName(`${pipelineName}_s_${t.schema}_${t.table}`);
      const sinkDs = adfSafeName(`${pipelineName}_k_${t.schema}_${t.table}`);
      const folderPath = `${basePath}/${t.schema}.${t.table}`;
      await upsertDataset(srcDs, {
        name: srcDs,
        properties: {
          type: kind.dataset,
          linkedServiceName: { referenceName: sourceLs, type: 'LinkedServiceReference' },
          schema: [],
          typeProperties: { schema: t.schema, table: t.table },
        },
      } as any);

      await upsertDataset(sinkDs, {
        name: sinkDs,
        properties: {
          type: 'Parquet',
          linkedServiceName: { referenceName: adlsLs, type: 'LinkedServiceReference' },
          typeProperties: {
            location: { type: 'AzureBlobFSLocation', fileSystem: BRONZE, folderPath },
          },
        },
      } as any);
      const delName = adfSafeName(`DeletePrev_${t.schema}_${t.table}`);
      const copyName = adfSafeName(`Copy_${t.schema}_${t.table}`);
      // ── Copy FIRST; delete the PREVIOUS generation only once it succeeded ──
      // The Delete used to run first with `dependsOn: []`, which made the full
      // refresh non-transactional: the Delete succeeded, the Copy failed, and
      // Bronze was left EMPTY. That is silent data loss on any copy failure,
      // transient or not. Measured on pipeline `loom_copy_1ac5d678` — four
      // consecutive runs, every Delete Succeeded, every Copy Failed,
      // `rowsCopied: null` throughout (issue #4083).
      //
      // Copy now has no dependency and the Delete is conditional on it having
      // SUCCEEDED, so a failed copy leaves the previous snapshot intact. The
      // Delete removes only files last modified BEFORE this run started
      // (`@pipeline().TriggerTime`), which is the previous generation — the
      // rows this run just wrote are newer and are not matched. Chaining a
      // Delete behind a Copy this way is the shape Learn documents for moving
      // data; `wildcardFileName` is required whenever a modifiedDatetime filter
      // is used, a documented limitation of the Delete activity.
      //   https://learn.microsoft.com/azure/data-factory/delete-activity
      //
      // WHAT THIS SHAPE COSTS — both windows, stated (deploy-integrity.md R7).
      // Copy-then-delete is not transactional. There is no instant at which
      // Bronze is guaranteed to hold exactly one generation, so a concurrent
      // reader (Synapse Serverless OPENROWSET over this folder, which is how
      // the rest of the platform reads Bronze) can observe two wrong states:
      //
      //   1. DURING every healthy run, between the Copy completing and the
      //      Delete completing, Bronze holds BOTH the previous generation and
      //      the fresh one, so a read in that window returns EVERY ROW TWICE.
      //      This is the dangerous one because it is SILENT: no error, no empty
      //      folder, nothing anomalous in the data — just doubled counts and
      //      doubled sums, for as long as the Delete takes.
      //   2. AFTER a run whose Copy SUCCEEDED and whose Delete FAILED, Bronze
      //      holds both generations persistently — duplicate rows until the
      //      next successful run repairs it.
      //
      // Both are recoverable and neither destroys data, which is why this shape
      // was chosen over the pre-#4083 delete-first shape (that one emptied
      // Bronze on ANY copy failure) and over write-then-swap (4 activities per
      // table would breach ADF's 120-activity pipeline ceiling at MAX_TABLES=50
      // and force a regression from 50 tables to 30). This is a real
      // correctness limit of the ADF Copy backend, not something reordering
      // fixes: closing window 1 needs an atomic publish (swapping a pointer the
      // reader follows), which is tracked separately. Do NOT describe this
      // backend as giving readers a consistent snapshot — it does not.
      activities.push({
        name: copyName,
        type: 'Copy',
        dependsOn: [],
        inputs: [{ referenceName: srcDs, type: 'DatasetReference' }],
        outputs: [{ referenceName: sinkDs, type: 'DatasetReference' }],
        typeProperties: {
          source: { type: kind.source, exportSettings: { type: 'SnowflakeExportCopyCommand' } },
          // MergeFiles is required on a staged Snowflake copy: without it only
          // the last partitioned file of the unload is copied to the sink.
          //   https://learn.microsoft.com/azure/data-factory/connector-snowflake
          sink: {
            type: 'ParquetSink',
            storeSettings: { type: 'AzureBlobFSWriteSettings', copyBehavior: 'MergeFiles' },
          },
          enableStaging: true,
          stagingSettings: {
            linkedServiceName: { referenceName: transfer.stagingLinkedService, type: 'LinkedServiceReference' },
            path: staging.ok ? staging.stagingPath : `${STAGING_PATH_ROOT}/${mirrorId}`,
          },
        },
      });
      activities.push({
        name: delName,
        type: 'Delete',
        dependsOn: [{ activity: copyName, dependencyConditions: ['Succeeded'] }],
        typeProperties: {
          dataset: { referenceName: sinkDs, type: 'DatasetReference' },
          recursive: true,
          enableLogging: false,
          storeSettings: {
            type: 'AzureBlobFSReadSettings',
            recursive: true,
            wildcardFileName: '*',
            modifiedDatetimeEnd: { value: '@pipeline().TriggerTime', type: 'Expression' },
          },
        },
      });
    }

    await upsertPipeline(pipelineName, {
      name: pipelineName,
      properties: { activities, annotations: ['loom-mirror', mirrorId], folder: { name: 'loom-mirrors' } },
    } as any);
  } catch (e: any) {
    return {
      ok: false, status: 'Error', backend: 'azure-native-cdc', engine: 'adf-copy', cdcName: pipelineName, tables: [],
      basePath: pathToHttpsUrl(BRONZE, `${basePath}/`), note,
      error: `ADF Copy pipeline authoring failed: ${e?.message || String(e)}`,
    };
  }

  // Fire the initial full load, then WAIT FOR IT (#4025). Auth-to-source/sink
  // failures are surfaced verbatim.
  //
  // This used to be `await runPipeline(pipelineName);` with the response — which
  // carries the runId — DISCARDED, followed by `ok: true, status: 'Running'`.
  // The pipeline was SUBMITTED and Loom reported that as success, so every
  // run-time failure on this path (factory MI without Key Vault Secrets User, a
  // role without CREATE STAGE, a suspended warehouse, an unreachable source)
  // surfaced as a green badge over a Bronze container with nothing in it.
  let outcome: AdfRunOutcome;
  try {
    const submitted = await runPipeline(pipelineName);
    outcome = await awaitAdfRun(submitted.runId, {
      timeoutMs: runBounds?.runTimeoutMs,
      pollMs: runBounds?.runPollMs,
    });
  } catch (e: any) {
    return {
      ok: false, status: 'Error', backend: 'azure-native-cdc', engine: 'adf-copy', cdcName: pipelineName, tables: [],
      basePath: pathToHttpsUrl(BRONZE, `${basePath}/`), note,
      error: `ADF Copy initial run failed: ${e?.message || String(e)}`,
    };
  }

  // A TERMINAL FAILURE IS A FAILURE. The ADF message is carried verbatim and the
  // remediation is derived from it — never appended unconditionally (R6/R7).
  if (outcome.terminal && !outcome.succeeded) {
    const detail = outcome.message || `the run ended as ${outcome.status}`;
    return {
      ok: false, status: 'Error', backend: 'azure-native-cdc', engine: 'adf-copy', cdcName: pipelineName, tables: [],
      basePath: pathToHttpsUrl(BRONZE, `${basePath}/`), note,
      error: describeAdfCopyRunFailure(detail, src.database),
      gate: { missing: adfCopyRunGate(detail), message: describeAdfCopyRunFailure(detail, src.database) },
    };
  }

  // Register + start the ongoing trigger. Which trigger — and whether there is
  // one at all — is what makes the three sync modes observably different in the
  // factory (see planCopyTrigger). Best-effort: a trigger failure does not fail
  // the initial load, and the reason is stated rather than swallowed.
  let triggerNote = '';
  const triggerName = adfCopyTriggerName(pipelineName);
  if (triggerPlan.kind === 'none') {
    // A mode with NO ongoing trigger must also retire one a previous Start left
    // behind. Switching a mirror from incremental to snapshot otherwise leaves
    // the old ScheduleTrigger firing the pipeline on the old cadence forever,
    // which makes the sync-mode selector a lie — the same stale-binding class as
    // the delete-first pipeline (auto-bind-by-default.md §3).
    let stopped = '';
    try {
      const trg = await getTrigger(triggerName);
      if (trg?.properties?.runtimeState === 'Started') {
        await stopTrigger(triggerName);
        stopped = ` A stop was requested for a trigger left by a previous sync mode (${triggerName}).`;
      }
    } catch (e: any) {
      // 404 = there was never a trigger, which is the expected case. Anything
      // else means Loom does NOT know whether one is still firing, and says so
      // rather than implying the one-time load is the only thing that will run.
      if (e?.status !== 404) {
        stopped =
          ` Loom could NOT confirm whether a trigger from a previous sync mode (${triggerName}) is still running ` +
          `(${e?.message || String(e)}).`;
      }
    }
    triggerNote = ` ${triggerPlan.reason}${stopped}`;
  } else {
    const startTime = new Date().toISOString();
    try {
      if (triggerPlan.kind === 'tumbling') {
        // Continuous → a tumbling window at the 15-minute floor. maxConcurrency 1
        // makes windows queue instead of overlapping, so a slow full refresh can
        // never stack copies on top of each other.
        await upsertTrigger(triggerName, {
          name: triggerName,
          properties: {
            type: 'TumblingWindowTrigger',
            pipeline: { pipelineReference: { referenceName: pipelineName, type: 'PipelineReference' } },
            typeProperties: {
              frequency: triggerPlan.recurrence.frequency,
              interval: triggerPlan.recurrence.interval,
              startTime,
              maxConcurrency: 1,
              retryPolicy: { count: 2, intervalInSeconds: 60 },
            },
          },
        } as any);
      } else {
        await upsertTrigger(triggerName, {
          name: triggerName,
          properties: {
            type: 'ScheduleTrigger',
            pipelines: [{ pipelineReference: { referenceName: pipelineName, type: 'PipelineReference' } }],
            typeProperties: { recurrence: { ...triggerPlan.recurrence, startTime, timeZone: 'UTC' } },
          },
        } as any);
      }
      await startTrigger(triggerName);
      triggerNote = triggerPlan.kind === 'tumbling'
        ? ` Continuous sync: tumbling-window trigger ${triggerName} every ${triggerPlan.cadence} (max 1 concurrent window).`
        : ` Incremental sync: schedule trigger ${triggerName} re-copies every ${triggerPlan.cadence}.`;
    } catch (e: any) {
      triggerNote = describeTriggerStartFailure(triggerPlan.kind, e);
    }
  }

  const credNote = bound.binding.credential === 'key-vault-reference'
    ? ' Credential read by the factory from Key Vault by reference (never copied into the linked service).'
    : bound.binding.credential === 'inline-secure-string'
      ? ' Credential stored in the linked service as an encrypted SecureString (no Key Vault linked service is bound in this deployment).'
      : '';
  // Say when the staging credential runs out. A trigger keeps firing past that
  // point and those runs fail to stage — stating the date is the difference
  // between a known limit and a mystery outage (deploy-integrity.md R7).
  const stagingNote = staging.ok && staging.autoBound && staging.expiresAt
    ? ` Staging linked service ${staging.name} was bound automatically with a container-scoped Entra ` +
      `user-delegation SAS valid until ${staging.expiresAt}; Start the mirror again before then to refresh it.`
    : '';
  const adfNote =
    'Azure-native mirror via ADF Copy runtime (no Microsoft Fabric): each selected Snowflake table is ' +
    `copied as Parquet into ADLS Bronze, staged through ${transfer.stagingLinkedService}, and the previous ` +
    `generation deleted only after that copy succeeded. Pipeline: ${pipelineName}. ` +
    `Snowflake linked service: ${sourceLs}. ADLS sink linked service: ${adlsLs}` +
    `${sink.pinned ? ' (pinned by LOOM_MIRROR_ADLS_LINKED_SERVICE)' : ' (auto-bound by Loom)'}.` +
    `${credNote}${stagingNote}${tableNote}${triggerNote}` +
    (database.note ? ` ${database.note}` : '');
  const lastSync = new Date().toISOString();

  // #4025 — PER-TABLE STATE COMES FROM THE RUN, NOT FROM A TEMPLATE.
  //
  // Every row used to be synthesised as `status: 'replicated', rows: 0,
  // bytes: 0` with the note "full load running. Row/byte metrics populate in the
  // ADF monitor." — asserted before the run had produced anything, and identical
  // whether the copy moved a million rows or failed to start. `rows: 0` is a
  // CLAIM that nothing was copied; when it is not measured it must not be made.
  // The counters now come from the Copy activity's own ARM output, and stay
  // `undefined` when Loom did not read one.
  const tables: MirrorTableResult[] = tableSpecsResolved.map((t) => {
    const folderUrl = pathToHttpsUrl(BRONZE, `${basePath}/${t.schema}.${t.table}/`);
    const openrowset = `SELECT TOP 100 * FROM OPENROWSET(BULK N'${folderUrl}', FORMAT = 'PARQUET') AS rows`;
    const counters = adfCopyCounters(outcome.activities, adfSafeName(`Copy_${t.schema}_${t.table}`));

    // The per-activity status is the truth for THIS table. A run can succeed
    // overall while one table's Copy was skipped, and the old shape reported
    // every table as `replicated` regardless.
    const failedHere = counters.status === 'Failed' || counters.status === 'Cancelled';
    const status: MirrorTableResult['status'] = failedHere
      ? 'error'
      : outcome.succeeded ? 'replicated' : 'pending';

    let tableNote: string;
    if (failedHere) {
      tableNote = `ADF Copy: this table's Copy activity ended as ${counters.status}.`;
    } else if (outcome.succeeded) {
      tableNote = counters.rows === null
        ? 'ADF Copy: the run succeeded; ADF reported no row counter for this table.'
        : 'ADF Copy: initial full load complete.';
    } else if (outcome.timedOut) {
      tableNote =
        'ADF Copy: the initial load was STILL RUNNING when Loom stopped waiting — ' +
        'this table is NOT yet known to have landed. Watch the ADF monitor.';
    } else {
      tableNote = `ADF Copy: the run ended as ${outcome.status}; this table's outcome is not established.`;
    }

    return {
      schema: t.schema, table: t.table, status, mode: 'snapshot',
      ...(counters.rows !== null ? { rows: counters.rows } : {}),
      ...(counters.bytes !== null ? { bytes: counters.bytes } : {}),
      truncated: false, lastSync, path: folderUrl, openrowset,
      note: tableNote,
      ...(counters.error ? { error: counters.error } : {}),
    };
  });

  // STILL RUNNING AT THE DEADLINE IS NOT SUCCESS (R6: "never report success on
  // an unverified outcome"). It is reported as exactly what it is — the run was
  // submitted, it has not finished, and Loom does not know whether it will.
  if (!outcome.terminal) {
    return {
      ok: true, status: 'Running', backend: 'azure-native-cdc', engine: 'adf-copy', cdcName: pipelineName, tables,
      basePath: pathToHttpsUrl(BRONZE, `${basePath}/`),
      note:
        `${adfNote} The initial load (run ${outcome.runId}) was still ${outcome.status} after ` +
        `${Math.round((runBounds?.runTimeoutMs ?? ADF_RUN_TIMEOUT_MS) / 1000)}s and Loom stopped waiting, so ` +
        `whether it SUCCEEDS is NOT ` +
        `established here — watch the ADF monitor for pipeline ${pipelineName}.` +
        (outcome.message ? ` Last message from ADF: ${outcome.message}` : ''),
    };
  }

  // Succeeded. `Running` remains the status when an ongoing trigger is
  // registered — the mirror keeps going — and the note states that the INITIAL
  // load is the part that is now established.
  return {
    ok: true, status: 'Running', backend: 'azure-native-cdc', engine: 'adf-copy', cdcName: pipelineName, tables,
    basePath: pathToHttpsUrl(BRONZE, `${basePath}/`),
    note:
      `${adfNote} Initial full load (run ${outcome.runId}) SUCCEEDED` +
      (triggerPlan.kind === 'none'
        ? '; this sync mode registers no ongoing trigger, so nothing further will run until the next Start.'
        : '; the ongoing trigger is registered.'),
  };
}
