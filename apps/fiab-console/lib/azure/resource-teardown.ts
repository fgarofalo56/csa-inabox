/**
 * Workspace-delete CASCADE — Azure backend teardown.
 *
 * When a workspace (or a bulk selection) is deleted with `?cascade=true`, the
 * user has chosen to DELETE the underlying Azure data/services the workspace's
 * items provisioned — not just de-catalog them. This module maps each item type
 * to the EXISTING teardown client for its Azure-native backend and calls it,
 * best-effort, per resource.
 *
 * Design invariants:
 *   - Best-effort, NEVER throws. Every per-resource delete is wrapped in a
 *     try/catch and classified (deleted / not_found / skipped / error) so one
 *     failing resource can't sink the workspace delete or its siblings.
 *   - SERIAL iteration (not Promise.all) so we don't hammer ARM/Kusto/ADLS with
 *     a burst of concurrent deletes (throttling → false errors).
 *   - Azure-native by DEFAULT (.claude/rules/no-fabric-dependency.md). Fabric /
 *     Power BI-backed items (backend==='fabric'/'powerbi', or a bound
 *     fabricWorkspaceId/powerbiWorkspaceId) are SKIPPED with an honest note —
 *     their objects live in the opt-in Fabric/PBI workspace, not in the
 *     Azure-native estate this cascade owns.
 *
 * Backend refs are read ONLY from the server-owned `state.provisioning`
 * receipt (`{ status, resourceId, secondaryIds }`, stamped by the install
 * engine). #5624: top-level state keys (transportHub, warehouseId, databaseName,
 * rules[], ...) are user-editable and are never a delete target, and no target is
 * derived from the display name or item id. With no record the resource is
 * SKIPPED with a reason ("retained"): a leak for the reviewed orphan cleanup
 * (#5615), never a loss.
 */

import { deletePath } from '@/lib/azure/adls-client';
import { adfRef, itemOwnsAdfObject } from '@/lib/api/adf-ownership';
import { forgetObject, itemOwnsArtifact, itemRecords, objectRef } from '@/lib/azure/created-objects';
import {
  deleteDedicatedSqlPool,
  deletePipeline as synapseDeletePipeline,
} from '@/lib/azure/synapse-dev-client';
import { deleteKustoDatabase } from '@/lib/azure/kusto-arm-client';
import { deleteEventHub, deleteConsumerGroup } from '@/lib/azure/eventhubs-client';
import { resolveTeardownNamespace } from '@/lib/azure/shared-hub-teardown';
import { isSharedWorkspaceHubName, sharedWorkspaceHubOrdinal, eventstreamConsumerGroupSlice } from '@/lib/azure/backing-name';

export { teardownWorkspaceSharedHubs } from '@/lib/azure/shared-hub-teardown';
import { deleteStreamingJob, getJobTags, readAsaConfig } from '@/lib/azure/stream-analytics-client';
import { asaJobNameForItem } from '@/lib/azure/asa-job-name';
import { deleteMonitorActivatorRule, LOOM_RULE_TAG_ITEM_ID } from '@/lib/azure/activator-monitor';
import { deletePipeline as adfDeletePipelineRaw, deleteAdfCdc } from '@/lib/azure/adf-client';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import {
  deleteJob as dbxDeleteJob,
  deleteWarehouse as dbxDeleteWarehouse,
  permanentDeleteCluster,
  deleteWorkspaceObject,
  deleteRegisteredModel,
  deleteServingEndpoint,
} from '@/lib/azure/databricks-client';
import { deleteNotebook as synapseDeleteNotebook } from '@/lib/azure/synapse-artifacts-client';
import { deleteIndex } from '@/lib/azure/search-index-client';
import { isLoomInternalIndex, LOOM_INTERNAL_INDEX_REFUSAL } from '@/lib/azure/loom-internal-indexes';
import { deletePromptFlow } from '@/lib/azure/foundry-client';
import { executeQuery as synapseExec, serverlessTarget } from '@/lib/azure/synapse-sql-client';
import { escapeSqlLiteral } from '@/lib/sql/quoting';
import { decodeIdList } from '@/lib/install/secondary-id-list'; // #3920 — list-valued secondaryIds decoder.
import { SPARK_ENVIRONMENT_POOL_TAG } from '@/lib/azure/synapse-spark-pool-ops';
import { dedicatedPoolNameFor, PUBLISHED_ENVIRONMENT_RECEIPT_KEY } from '@/lib/spark/spark-environment-session';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type TeardownResourceStatus = 'deleted' | 'not_found' | 'skipped' | 'error';

export interface TeardownResourceResult {
  /** What kind of Azure resource (e.g. 'adls-path', 'adx-database'). */
  kind: string;
  /** Human-readable ref for the resource (name / path / id). */
  ref: string;
  result: TeardownResourceStatus;
  /** Error message (result==='error') or the reason a resource was skipped. */
  error?: string;
  /** True when the resource was RETAINED only because a safety check could not run (fail closed). */
  unverified?: boolean;
  /** True when the resource was RETAINED because the item has no record of it. */
  unowned?: boolean;
}

export interface TeardownOutcome {
  itemId: string;
  itemType: string;
  displayName: string;
  resources: TeardownResourceResult[];
}

export interface TeardownOptions {
  /**
   * RECORDED-ONLY mode (the generic item-delete route, #5046). On top of the
   * receipt-only target selection that applies in EVERY mode (#5624: no
   * display-name / item-id derived names, no user-editable top-level state), it
   * requires a non-empty receipt and a cross-item `sharedCheck` before any
   * delete. The shared-object protection (#5622) is UNCONDITIONAL as well. The
   * workspace-delete cascade (`?cascade=true`, default `false`) therefore has the
   * same target selection but no cross-item lookup.
   */
  recordedOnly?: boolean;
  /**
   * Recorded-only cross-item lookup: does any OTHER item record one of these
   * values as its backing resource? Returns that item, or null when none does.
   * Throwing means "could not check" and the delete is retained (fail closed).
   * REQUIRED for recorded-only deletes to run at all.
   */
  sharedCheck?: (selfItemId: string, values: string[]) => Promise<{ id: string; workspaceId: string; itemType: string } | null>;
}

/** Minimal item shape the teardown needs (a full Cosmos item doc, state included). */
export interface TeardownItem {
  id: string;
  workspaceId: string;
  itemType: string;
  displayName?: string;
  state?: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// State-reading helpers
// ---------------------------------------------------------------------------

interface ProvRecord {
  status?: string;
  resourceId?: string;
  secondaryIds?: Record<string, string>;
}

function provRecord(item: TeardownItem): ProvRecord {
  const p = (item.state as any)?.provisioning;
  return p && typeof p === 'object' ? (p as ProvRecord) : {};
}

/** A provisioning secondaryId value (trimmed) or undefined. */
function sid(item: TeardownItem, key: string): string | undefined {
  const v = provRecord(item).secondaryIds?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** A top-level state key value (string, trimmed) or undefined. */
function stField(item: TeardownItem, key: string): string | undefined {
  const v = (item.state as any)?.[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function resourceId(item: TeardownItem): string | undefined {
  const v = provRecord(item).resourceId;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function backendOf(item: TeardownItem): string | undefined {
  return sid(item, 'backend') || stField(item, 'backend');
}

/** Reproduce the provisioners' safe path/name sanitiser (adls safeRelPath). */
function safeName(s: string | undefined): string {
  return String(s || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

/** Parse an abfss URL (abfss://container@host/path) into {container, path}. */
function parseAbfss(url: string): { container: string; path: string } | null {
  const m = /^abfss:\/\/([^@/]+)@[^/]+\/(.*)$/i.exec(url.trim());
  if (!m) return null;
  return { container: m[1], path: m[2].replace(/\/+$/, '') };
}

// ---------------------------------------------------------------------------
// #5614 - shared backing objects (one Event Hub per workspace, one ADX DB per DLZ)
// ---------------------------------------------------------------------------

/**
 * The receipt a provider stamps for a binding onto a SHARED backing object. It
 * names the shared object (retained by teardown) and ONLY this item's slice of
 * it (deleted by teardown). Persisted inside `state.provisioning.secondaryIds`,
 * which is a string map: the auto-bind engine encodes `shared` as `'true'` and
 * arrays with `encodeIdList`; the readers below accept both the encoded and the
 * raw form.
 */
export interface SharedEventHubReceipt {
  shared: true;
  eventHub: string;
  eventHubNamespace: string;
  consumerGroups: string[];
}
export interface SharedAdxReceipt {
  shared: true;
  database: string;
  tablePrefix: string;
  folder: string;
}
export type SharedBackingReceipt = SharedEventHubReceipt | SharedAdxReceipt;

export type SharedBackingKind = 'adx-database' | 'event-hub';

/** Minimum length of a shared ADX `tablePrefix`; a shorter one is refused (it could match a sibling's tables). */
export const MIN_SHARED_TABLE_PREFIX = 3;

/** The receipt's explicit sharing marker: true / false, or undefined for a legacy receipt with no `shared` key. */
export function receiptSharedFlag(receipt?: Record<string, unknown> | null): boolean | undefined {
  const v = receipt?.shared;
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return undefined;
}

/**
 * Is `name` a backing object other items also use, so deleting it would destroy
 * their data? A `shared: true` receipt always says yes. Beyond that:
 *   - event-hub: ONLY the receipt marker. Hub names carry no reserved shape, so
 *     a name pattern would either miss shared hubs or retain dedicated ones.
 *   - adx-database: the workspace-monitor DB (LOOM_WORKSPACE_MONITOR_DB, default
 *     `loomdb_workspace_monitor`), the platform default DB (LOOM_KUSTO_DEFAULT_DB),
 *     both spellings `loomdb_default` / `loomdb-default`, bare `loomdb`, and every per-DLZ DB
 *     bicep `landing-zone/adx.bicep` creates (`loomdb_<domain>`). These are
 *     retained whatever the receipt says, including an explicit `shared: false`.
 *     Comparison is case-insensitive: a false "shared" is a leak (the #5615
 *     orphan cleanup finds it), a false "dedicated" is data loss.
 * NOTE: a per-item DB whose display name sanitises to `loomdb_<x>` (the ADX
 * rules in backing-name.ts keep `[A-Za-z0-9_]`) matches the per-DLZ shape and
 * is retained too - deliberately, since a name alone cannot tell them apart.
 */
export function isSharedBacking(
  kind: SharedBackingKind,
  name: string,
  receipt?: Record<string, unknown> | null,
): boolean {
  if (receiptSharedFlag(receipt) === true) return true;
  if (kind === 'event-hub') return false;
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  const monitor = (process.env.LOOM_WORKSPACE_MONITOR_DB || 'loomdb_workspace_monitor').trim().toLowerCase();
  if (n === monitor) return true;
  const def = (process.env.LOOM_KUSTO_DEFAULT_DB || '').trim().toLowerCase();
  if (def && n === def) return true;
  // Bare `loomdb`: admin-plane/monitor-ops-agent-aca.bicep defaults
  // `kustoDefaultDb = 'loomdb'`, so that literal is a shared DB on any estate.
  if (n === 'loomdb' || n === 'loomdb_default' || n === 'loomdb-default') return true;
  return /^loomdb_[a-z0-9_]+$/.test(n);
}

/**
 * Is `name` a SHARED Synapse Spark pool (#5614)? The env hints the resolver
 * reads (spark-pool-resolver.ts ENV_HINTS: LOOM_SYNAPSE_SPARK_POOL,
 * LOOM_SPARK_POOL, LOOM_DEFAULT_SPARK_POOL), the open-mirror pool
 * (LOOM_OPEN_MIRROR_POOL), and the platform's literal pools `loompool`,
 * `loometl`, `loombatch` plus their numbered drift (`loompool2`).
 * Case-insensitive: Synapse pool names are.
 */
export function isSharedSparkPool(name: string): boolean {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  for (const v of ['LOOM_SYNAPSE_SPARK_POOL', 'LOOM_SPARK_POOL', 'LOOM_DEFAULT_SPARK_POOL', 'LOOM_OPEN_MIRROR_POOL']) {
    const e = (process.env[v] || '').trim().toLowerCase();
    if (e && n === e) return true;
  }
  return /^loom(pool|etl|batch)\d*$/.test(n);
}

/** The raw receipt map (values may be encoded strings or, from fixtures / older writers, raw arrays and booleans). */
function rawReceipt(item: TeardownItem): Record<string, unknown> {
  const s = (provRecord(item) as { secondaryIds?: unknown }).secondaryIds;
  return s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
}

/**
 * Delete the Stream Analytics job whose name was DERIVED from the item id
 * (no `asaJobName` recorded), but only after PROVING the job is this item's.
 *
 * `standUpEventstreamAzure` stamps the ARM tag `loomItemId=<item id>` on every
 * job it creates. The derived name is only 8 chars of the id, so the name alone
 * cannot establish ownership; the tag can. Outcomes, each stating only what was
 * established (deploy-integrity.md R7):
 *   - ASA not configured          -> null (nothing to look for, no row)
 *   - job absent (404)            -> not_found
 *   - tag === item id             -> delete it
 *   - tag absent / different      -> skipped (NOT deleted), reason names the tag seen
 *   - tag read failed             -> error, "could not verify ownership"
 * Jobs created before the tag existed carry no tag and are skipped here; they
 * are removed by the approval-gated leftover cleanup, not guessed at.
 */
async function deriveOwnedAsaJob(itemId: string, candidate?: string): Promise<TeardownResourceResult | null> {
  try { readAsaConfig(); } catch { return null; }
  // `candidate` is an UNTRUSTED top-level `state.asaJobName` (any Member can
  // PATCH it, and asa-sync/sql-operator write operator-chosen job names there);
  // it is only a name to look at, and the tag decides whether it is ours.
  const name = candidate || asaJobNameForItem(itemId);
  let tags: Record<string, string> | null;
  try {
    tags = await getJobTags(name);
  } catch (e: any) {
    return {
      kind: 'stream-analytics-job',
      ref: name,
      result: 'error',
      error: `Could not verify ownership of Stream Analytics job '${name}' (tag read failed: ${(e?.message || String(e)).slice(0, 200)}); it was NOT deleted.`,
    };
  }
  if (tags === null) return { kind: 'stream-analytics-job', ref: name, result: 'not_found' };
  if (tags.loomItemId !== itemId) {
    return skip(
      'stream-analytics-job',
      name,
      `Job '${name}' exists but its loomItemId tag is ${tags.loomItemId ? `'${tags.loomItemId}'` : 'absent'}, not this item's id, and no job name is recorded in the item's server-owned provisioning receipt; not deleted.`,
    );
  }
  return attemptDelete('stream-analytics-job', name, () => deleteStreamingJob(name));
}

/**
 * Run one delete, classifying the outcome. Never throws. A 404 / "not found" /
 * "does not exist" is reported as `not_found` (already gone — an idempotent
 * success for teardown), any other failure as `error` with the message.
 */
async function attemptDelete(
  kind: string,
  ref: string,
  fn: () => Promise<unknown>,
): Promise<TeardownResourceResult> {
  try {
    await fn();
    return { kind, ref, result: 'deleted' };
  } catch (e: any) {
    const msg = e?.message || String(e);
    if (/\b404\b|not[\s_-]?found|does not exist|no such/i.test(msg)) {
      return { kind, ref, result: 'not_found' };
    }
    return { kind, ref, result: 'error', error: msg.slice(0, 300) };
  }
}

/**
 * Run `work` in the factory the receipt recorded (#5624): auto-bind may create
 * the pipeline in a discovered factory that is not the env default, and a
 * same-named pipeline in the default factory is not this item's.
 */
function inReceiptFactory<T>(item: TeardownItem, work: () => Promise<T>): Promise<T> {
  const factoryName = sid(item, 'factoryName');
  const subscriptionId = sid(item, 'factorySubscriptionId');
  const resourceGroup = sid(item, 'factoryResourceGroup');
  return factoryName && subscriptionId && resourceGroup ? withFactoryOverride({ factoryName, subscriptionId, resourceGroup }, work) : work();
}

function skip(kind: string, ref: string, reason: string): TeardownResourceResult {
  return { kind, ref, result: 'skipped', error: reason };
}

type Attempt = (
  kind: string,
  ref: string,
  fn: () => Promise<unknown>,
  sharedValues?: string[],
) => Promise<TeardownResourceResult>;

/**
 * ADX database teardown for one item (#5614). Dedicated -> delete the DB.
 * Shared (receipt `shared: true`, or a known shared name) -> retain the DB; a
 * `shared: true` receipt additionally drops ONLY the tables whose name starts
 * with the recorded `tablePrefix` (>= MIN_SHARED_TABLE_PREFIX chars, else
 * refused). A Kusto folder is only a grouping label on those tables, so
 * dropping them empties the item's folder; it is not a separate entity.
 */
async function teardownAdxBacking(item: TeardownItem, db: string, attempt: Attempt): Promise<TeardownResourceResult[]> {
  const receipt = rawReceipt(item);
  if (!isSharedBacking('adx-database', db, receipt)) {
    return [await attempt('adx-database', db, () => deleteKustoDatabase(db))];
  }
  const out: TeardownResourceResult[] = [];
  const marked = receiptSharedFlag(receipt) === true;
  out.push(skip('adx-database', db, marked
    ? "The recorded ADX database is SHARED (receipt shared: true) by other items; database retained, only this item's prefixed tables are dropped."
    : 'The recorded ADX database is a shared database (workspace monitor, platform default, or a per-landing-zone loomdb_* database); retained.'));
  if (!marked) return out;
  const prefix = typeof receipt.tablePrefix === 'string' ? receipt.tablePrefix.trim() : '';
  const folder = typeof receipt.folder === 'string' ? receipt.folder.trim() : '';
  if (prefix.length < MIN_SHARED_TABLE_PREFIX) {
    out.push(skip('adx-table', `${db}.(prefix '${prefix}')`, `The shared receipt's tablePrefix '${prefix}' is shorter than ${MIN_SHARED_TABLE_PREFIX} characters, so it could match a sibling item's tables; no table was dropped.`));
    return out;
  }
  let tables: string[];
  try {
    const { listTables } = await import('@/lib/azure/kusto-client');
    tables = (await listTables(db)).map((t) => t.name).filter((n) => typeof n === 'string' && n.startsWith(prefix));
  } catch (e: any) {
    out.push({ kind: 'adx-table', ref: `${db}.${prefix}*`, result: 'error', error: `Could not list tables in '${db}' (${(e?.message || String(e)).slice(0, 200)}); no table was dropped.` });
    return out;
  }
  if (tables.length === 0) {
    out.push({ kind: 'adx-table', ref: `${db}.${prefix}*${folder ? ` (folder ${folder})` : ''}`, result: 'not_found' });
    return out;
  }
  for (const t of tables) {
    out.push(await attempt('adx-table', `${db}.${t}`, async () => {
      const { executeMgmtCommand, qName } = await import('@/lib/azure/kusto-client');
      return executeMgmtCommand(db, `.drop table ${qName(t)} ifexists`);
    }, [`${db}.${t}`]));
  }
  return out;
}

/**
 * Shared Event Hub slice teardown (#5614): delete ONLY the consumer groups the
 * receipt records for this item. `$Default` is never deleted, and a receipt
 * naming a namespace other than the configured one is refused
 * (deleteConsumerGroup targets the configured namespace, where a same-named hub
 * is not this item's).
 */
async function teardownSharedHubSlice(item: TeardownItem, hub: string, attempt: Attempt): Promise<TeardownResourceResult[]> {
  const receipt = rawReceipt(item);
  const cgs = decodeIdList(receipt.consumerGroups);
  const recorded = typeof receipt.eventHubNamespace === 'string' ? receipt.eventHubNamespace.trim() : '';
  if (cgs.length === 0) {
    return [skip('event-hub-consumer-group', `${hub}/(none)`, 'The shared receipt records no consumer groups for this item; nothing was deleted.')];
  }
  // Delete in the RECORDED namespace (main or a configured spill namespace); anything else is a classified skip.
  const target = resolveTeardownNamespace(recorded);
  if (!target.ok) return [skip('event-hub-consumer-group', `${recorded}/${hub}`, target.message)];
  // The receipt/state fields are user-writable: BOTH checks must hold before any delete.
  // (a) the hub is one of THIS item's workspace's shared hubs (one `-out` stripped).
  if (sharedWorkspaceHubOrdinal(hub.replace(/-out$/i, ''), item.workspaceId) === null) {
    return [skip('event-hub-consumer-group', `${hub}/(all)`, `Event Hub '${hub}' is not one of this item's own workspace's shared hubs; consumer groups left in place.`)];
  }
  // (b) each group starts with this item's own slice.
  let slice = '';
  try { slice = eventstreamConsumerGroupSlice(item.id); } catch { /* no id -> nothing can match */ }
  const out: TeardownResourceResult[] = [];
  for (const cg of cgs) {
    if (!slice || !cg.toLowerCase().startsWith(slice)) {
      out.push(skip('event-hub-consumer-group', `${hub}/${cg}`, `Consumer group '${cg}' does not belong to this item; left in place.`));
      continue;
    }
    if (cg.toLowerCase() === '$default') {
      out.push(skip('event-hub-consumer-group', `${hub}/${cg}`, 'The $Default consumer group belongs to the hub, not to an item; not deleted.'));
      continue;
    }
    out.push(await attempt('event-hub-consumer-group', `${hub}/${cg}`, () => (target.cfg ? deleteConsumerGroup(hub, cg, target.cfg) : deleteConsumerGroup(hub, cg)), [`${hub}/${cg}`]));
  }
  return out;
}

/**
 * Spark environment teardown (#5614): delete ONLY the dedicated pool this
 * environment's own publish created. The source is the server-owned receipt
 * `state.provisioning.sparkEnvironment` (publish route). Deletes only when
 * every check holds, each failure a classified, retained row:
 *   - receipt absent                     -> skipped, no Synapse call
 *   - receipt has no `shared` key        -> skipped (legacy)
 *   - `shared: true` (session-level)     -> skipped, the shared pool is never touched
 *   - a shared pool name                 -> skipped
 *   - name != envp<id> derivation        -> skipped
 *   - GET 404                            -> not_found
 *   - GET failed                         -> error, "could not verify ownership"
 *   - tag `loom-spark-environment` != id -> skipped
 */
async function teardownSparkEnvironment(item: TeardownItem, attempt: Attempt): Promise<TeardownResourceResult> {
  const kind = 'synapse-spark-pool';
  const r = (provRecord(item) as Record<string, unknown>)[PUBLISHED_ENVIRONMENT_RECEIPT_KEY];
  if (!r || typeof r !== 'object') {
    return skip(kind, '(none)', 'No published-environment receipt (state.provisioning.sparkEnvironment); the environment owns no pool and nothing was deleted.');
  }
  const receipt = r as Record<string, unknown>;
  const pool = typeof receipt.pool === 'string' ? receipt.pool.trim() : '';
  const flag = receiptSharedFlag(receipt);
  if (flag === undefined) {
    return skip(kind, pool || '(unknown)', 'The published-environment receipt is a legacy one with no shared/dedicated marker, so pool ownership cannot be established; retained.');
  }
  if (flag === true || receipt.target !== 'dedicated') {
    return skip(kind, pool || '(session)', 'The environment is published at session level on a SHARED Spark pool; the pool is retained.');
  }
  if (!pool) return skip(kind, '(unknown)', 'The dedicated receipt records no pool name; nothing was deleted.');
  if (isSharedSparkPool(pool)) {
    return skip(kind, pool, `'${pool}' is a shared Spark pool (an env-named or platform pool); it is never deleted for one item.`);
  }
  let expected = '';
  try { expected = dedicatedPoolNameFor(item.id); } catch { /* no alphanumerics -> no match */ }
  if (pool.toLowerCase() !== expected) {
    return skip(kind, pool, `The recorded pool '${pool}' is not this environment's derived dedicated pool name '${expected || '(none)'}'; retained.`);
  }
  const { getSparkPool, deleteSparkPool } = await import('@/lib/azure/synapse-dev-client');
  let tag: string | undefined;
  try {
    tag = (await getSparkPool(pool)).tags?.[SPARK_ENVIRONMENT_POOL_TAG];
  } catch (e: any) {
    if (e?.status === 404) return { kind, ref: pool, result: 'not_found' };
    return { kind, ref: pool, result: 'error', error: `Could not verify ownership of Spark pool '${pool}' (read failed: ${(e?.message || String(e)).slice(0, 200)}); it was NOT deleted.` };
  }
  if (tag !== item.id) {
    return skip(kind, pool, `Pool '${pool}' exists but its ${SPARK_ENVIRONMENT_POOL_TAG} tag is ${tag ? `'${tag}'` : 'absent'}, not this environment's id; not deleted.`);
  }
  return attempt(kind, pool, () => deleteSparkPool(pool));
}

// ---------------------------------------------------------------------------
// Per-item teardown
// ---------------------------------------------------------------------------

/**
 * Tear down the Azure backend(s) a single item provisioned. Returns a per-item
 * receipt of every resource touched. Never throws.
 */
export async function teardownItemBackend(
  item: TeardownItem,
  tenantId: string,
  opts: TeardownOptions = {},
): Promise<TeardownOutcome> {
  const recordedOnly = opts.recordedOnly === true;
  const type = item.itemType;
  const displayName = item.displayName || item.id;
  const resources: TeardownResourceResult[] = [];
  const push = (r: TeardownResourceResult) => resources.push(r);

  // #5046 review blocker 2 / #5624 - in EVERY mode ONLY the server-owned
  // `state.provisioning` receipt is trusted. Every plain top-level state key
  // (transportHub, asaJobName, databaseName, pipelineName, notebookPath,
  // indexName, rules[], ...) is writable by any Member who can PATCH the item,
  // so reading one would let that Member aim a delete at another workspace's
  // resource. No case below reads one; routing uses the receipt's backend.
  // `provisioning` itself is in SERVER_DERIVED_SCOPE_KEYS: PATCH can neither set
  // nor drop it. (`state.autoBind` is NOT protected, so it is not read either.)
  // #5624 - the CASCADE selects targets the same way: only the receipt names a
  // delete target, in every mode. `recordedOnly` additionally requires the
  // cross-item `sharedCheck` and a non-empty receipt; it no longer governs which
  // fields are trusted. A missing record is a leak (skip + orphan), never a loss.
  if (recordedOnly && Object.keys(provRecord(item)).length === 0) {
    push(skip(type, '(none)', 'The item has no server-owned provisioning receipt (state.provisioning), so there is no trustworthy record of a backing resource; nothing was deleted.'));
    return { itemId: item.id, itemType: type, displayName, resources };
  }

  // Every delete goes through here. In recorded-only mode it first proves no
  // OTHER item records the same backing resource (two items can share a name:
  // e.g. same-named KQL databases in two workspaces), and fails CLOSED when the
  // lookup is unavailable or was not supplied.
  const attempt = async (
    kind: string,
    ref: string,
    fn: () => Promise<unknown>,
    sharedValues: string[] = [ref],
  ): Promise<TeardownResourceResult> => {
    // #5635 - the cascade passes a sharedCheck too, so the shared-name lookup
    // runs whenever one is supplied; recorded-only additionally REQUIRES it.
    if (recordedOnly || opts.sharedCheck) {
      if (!opts.sharedCheck) {
        return { ...skip(kind, ref, 'No cross-item lookup is available, so it could not be verified that no other item records this resource; not deleted.'), unverified: true };
      }
      try {
        const other = await opts.sharedCheck(item.id, sharedValues);
        if (other) {
          return skip(kind, ref, `Shared by another item (${other.itemType} ${other.id} in workspace ${other.workspaceId}) that records the same backing resource; not deleted.`);
        }
      } catch (e: any) {
        return {
          ...skip(kind, ref, `Could not verify that no other item records this resource (cross-item lookup failed: ${(e?.message || String(e)).slice(0, 200)}); not deleted.`),
          unverified: true,
        };
      }
    }
    return attemptDelete(kind, ref, fn);
  };
  const removeSynapseArtifact = async (
    kind: 'synapse-pipeline' | 'synapse-notebook', name: string, remove: (name: string) => Promise<unknown>,
  ): Promise<TeardownResourceResult> =>
    (await itemOwnsArtifact(item, kind, name)
      ? attempt(kind, name, async () => {
        await remove(name);
        await forgetObject(objectRef(kind, name));
      })
      : { ...skip(kind, name, 'Loom has no record that this item created it, so it is retained.'), unowned: true });
  /** The same for an object of the Data Factory that the receipt names. */
  const removeAdfObject = (
    label: string, kind: 'pipeline' | 'cdc', name: string, remove: (name: string) => Promise<unknown>,
  ): Promise<TeardownResourceResult> => inReceiptFactory(item, async () => (
    (await itemOwnsAdfObject(item, kind, name))
      ? attempt(label, name, async () => {
        await remove(name);
        await forgetObject(adfRef(kind, name));
      })
      : { ...skip(label, name, 'Loom has no record that this item created it, so it is retained.'), unowned: true }));
  /** Delete an object only when this item records creating it. */
  const removeRecorded = async (
    kind: string, recordKind: 'dbx-model' | 'dbx-endpoint', name: string, remove: (name: string) => Promise<unknown>,
  ): Promise<TeardownResourceResult> =>
    (itemRecords(item, objectRef(recordKind, name))
      ? attempt(kind, name, async () => {
        await remove(name);
        await forgetObject(objectRef(recordKind, name));
      })
      : skip(kind, name, 'Loom has no record that this item created it, so it is retained.'));
  const be = backendOf(item);
  const routeBe = sid(item, 'backend'); // receipt-only: top-level state.backend is user-editable
  const sids = provRecord(item).secondaryIds || {};

  // Fabric / Power BI-backed (opt-in) items: their backend object lives in the
  // Fabric/PBI workspace — the Azure-native cascade does not own it. Skip with
  // an honest note (no-fabric-dependency.md: never REQUIRE Fabric to run).
  if (
    be === 'fabric' ||
    be === 'powerbi' ||
    be === 'powerbi-push' ||
    sids.fabricWorkspaceId ||
    sids.powerbiWorkspaceId
  ) {
    push(
      skip(
        type,
        resourceId(item) || sids.fabricWorkspaceId || sids.powerbiWorkspaceId || '(fabric/powerbi)',
        'Fabric / Power BI-backed (opt-in) item — its backend object lives in the Fabric / Power BI workspace and is not torn down by the Azure-native cascade. Remove it in that workspace if desired.',
      ),
    );
    return { itemId: item.id, itemType: type, displayName, resources };
  }

  switch (type) {
    // --- Lakehouse → ADLS Gen2 Delta tree (+ Synapse OPENROWSET views) --------
    case 'lakehouse': {
      const rid = resourceId(item); // "<container>/<root>" on the azure-native path
      const container =
        sid(item, 'container') || (rid && rid.includes('/') ? rid.split('/')[0] : undefined);
      const recordedRoot =
        sid(item, 'rootPath') ||
        (rid && rid.includes('/') ? rid.split('/').slice(1).join('/') : undefined);
      // Recorded-only never falls back to `lakehouses/<displayName>`: a recursive
      // ADLS delete on a name guessed from the display name is the exact blind
      // delete #5046 forbids. An empty root would also be the container itself.
      const rawRoot = recordedRoot || '';
      // The value handed to deletePath is the SANITISED one: `safeName` drops
      // '', '.' and '..' segments, and a root that tried traversal is refused
      // outright rather than quietly rewritten to a different (shallower) path.
      const rootPath = safeName(rawRoot);
      const rootSegments = rootPath ? rootPath.split('/').length : 0;
      if (rawRoot.replace(/\\/g, '/').split('/').some((s) => s.trim() === '..')) {
        push(skip('adls-path', `${container || '(unknown)'}/${rawRoot}`, 'The recorded ADLS root contains a ".." segment; refused, data left in place.'));
      } else if (rootSegments < 2) {
        // A single segment is a top-level folder shared by the container, and an
        // empty root is the container itself.
        push(skip('adls-path', container || '(unknown)', rootSegments === 0
          ? 'No ADLS root path is recorded in the server-owned provisioning receipt; data left in place (a path is never derived from the display name).'
          : `The recorded ADLS root '${rootPath}' has fewer than 2 path segments (it could be a shared top-level folder); data left in place.`));
      } else if (container && /[/\\]/.test(container)) {
        push(skip('adls-path', container, 'The recorded ADLS container name contains a path separator; refused.'));
      } else if (container) {
        push(
          await attempt('adls-path', `${container}/${rootPath}`, () => deletePath(container, `${rootPath}/`, true),
            [rootPath, `${container}/${rootPath}`]),
        );
      } else {
        push(skip('adls-path', rootPath, 'No ADLS container recorded on the item state; data left in place.'));
      }
      // Best-effort: drop the Synapse serverless OPENROWSET views this lakehouse
      // registered (state.provisioning.secondaryIds.synapseViews). #3920 — that
      // value is now a JSON array; `decodeIdList` reads both it and the legacy
      // `"a,b,c"` form still persisted on pre-#3920 items. Reading it with a
      // bare `split(',')` after the encoding change would hand `["lakehouse` to
      // the `DROP VIEW ${v}` interpolation below and orphan every real view.
      const views = decodeIdList(sid(item, 'synapseViews')).filter((v) => /^\w+\.\w+$/.test(v));
      if (views.length && process.env.LOOM_SYNAPSE_WORKSPACE) {
        const db = (process.env.LOOM_SYNAPSE_LAKEHOUSE_DB || 'loom_lakehouse').replace(/[^A-Za-z0-9_]/g, '_');
        const target = serverlessTarget(db);
        for (const v of views) {
          push(
            await attempt('synapse-view', `${db}.${v}`, () =>
              synapseExec(target, `IF OBJECT_ID('${escapeSqlLiteral(v)}','V') IS NOT NULL DROP VIEW [${v.replace('.', '].[')}];`),
            ),
          );
        }
      }
      break;
    }

    // --- Warehouse → Synapse dedicated SQL pool -------------------------------
    // The warehouse's tables live INSIDE the shared dedicated SQL pool
    // (LOOM_SYNAPSE_DEDICATED_POOL). Deleting that pool would destroy every
    // sibling warehouse, so when the recorded database IS the shared pool we
    // retain it (honest skip). A per-item dedicated pool (name != shared pool)
    // is deleted outright.
    case 'warehouse': {
      const db = sid(item, 'database');
      const shared = process.env.LOOM_SYNAPSE_DEDICATED_POOL;
      if (!db) {
        push(skip('synapse-dedicated-sql-pool', '(unknown)', 'No dedicated SQL pool recorded on the item state.'));
      } else if (!shared) {
        // The shared-pool env is the only way to tell a per-item pool from the
        // shared one. Unset means "cannot tell", and unknown is not deletable.
        push(skip('synapse-dedicated-sql-pool', db, 'LOOM_SYNAPSE_DEDICATED_POOL is not set, so it cannot be verified that the recorded pool is not the shared one; pool retained.'));
      } else if (shared && db.toLowerCase() === shared.toLowerCase()) {
        push(
          skip(
            'synapse-dedicated-sql-pool',
            db,
            'Warehouse tables live in the SHARED dedicated SQL pool (LOOM_SYNAPSE_DEDICATED_POOL); deleting the pool would destroy sibling warehouses. Pool retained.',
          ),
        );
      } else {
        push(await attempt('synapse-dedicated-sql-pool', db, () => deleteDedicatedSqlPool(db)));
      }
      break;
    }

    // --- KQL database / Eventhouse → ADX database -----------------------------
    case 'kql-database':
    case 'eventhouse': {
      const db = sid(item, 'database') || resourceId(item);
      if (db) {
        // Dedicated: deleting the ADX database drops its tables + data connections.
        // Shared (#5614): the database is retained and only this item's slice goes.
        for (const r of await teardownAdxBacking(item, db, attempt)) push(r);
      } else {
        push(skip('adx-database', '(unknown)', 'No ADX database recorded on the item state.'));
      }
      break;
    }

    // --- Eventstream → Event Hub (+ Stream Analytics transform job) -----------
    case 'eventstream': {
      const hub = sid(item, 'eventHub') || resourceId(item);
      if (hub) {
        // transportHub / eventHub are the hub NAME; ehId is the ARM id — take the leaf.
        const hubName = (hub.includes('/') ? hub.split('/').pop()! : hub).trim();
        // Name fail-safe: a loom-ws-* hub (base, -N spill, -out sink) is NEVER deleted on item
        // delete, whatever the receipt says (shared:false, or no receipt at all).
        if (hubName && (isSharedWorkspaceHubName(hubName) || isSharedBacking('event-hub', hubName, rawReceipt(item)))) {
          // #5614 - one hub per workspace: retain it, delete only this item's consumer groups.
          push(skip('event-hub', hubName, "The recorded Event Hub is SHARED (receipt shared: true, or a loom-ws-* shared workspace hub name) by other items in the workspace; hub retained, only this item's consumer groups are deleted."));
          for (const r of await teardownSharedHubSlice(item, hubName, attempt)) push(r);
        } else if (hubName && !itemRecords(item, objectRef('hub', hubName))) {
          push(skip('event-hub', hubName, 'Loom has no record that this item created the Event Hub, so it is retained. A tenant admin can delete it from the Event Hubs editor.'));
        } else if (hubName) {
          push(await attempt('event-hub', hubName, async () => { await deleteEventHub(hubName); await forgetObject(objectRef('hub', hubName)); }));
        } else {
          push(skip('event-hub', hub, 'The recorded Event Hub reference has an empty name segment; nothing was deleted.'));
        }
      } else {
        push(skip('event-hub', '(unknown)', 'No Event Hub recorded on the item state.'));
      }
      // The job name is a pure function of the item id, so a missing
      // `asaJobName` ref (the auto-bind seed path never records it) does not
      // strand the job. The derived name is only tried when ASA is configured,
      // and deleteStreamingJob treats 404 as already-gone, so an eventstream
      // that never had a transform job costs one idempotent DELETE, not an error.
      // Ownership proof is the SERVER-OWNED receipt only. A top-level
      // `state.asaJobName` is user-editable (PATCH) and is also where
      // asa-sync / sql-operator store an operator-chosen job that this item did
      // not create, so it is only a candidate NAME: the loomItemId tag decides.
      const trustedJob = sid(item, 'asaJobName');
      if (trustedJob) {
        push(await attempt('stream-analytics-job', trustedJob, () => deleteStreamingJob(trustedJob)));
      } else {
        const derived = await deriveOwnedAsaJob(item.id, stField(item, 'asaJobName'));
        if (derived) push(derived);
      }
      break;
    }

    // --- Activator → Azure Monitor scheduled-query alert rule(s) --------------
    case 'activator': {
      // `state.rules[].azureRuleName` is a top-level, user-editable key: never
      // read, in any mode. Targets are (1) the receipt's last authored rule and,
      // in the cascade, (2) every LIVE rule whose ARM tag `loom-item-id` equals
      // this item's id. The tag is stamped server-side at authoring time and is
      // conclusive both ways (a name is only a label), so a user cannot aim this
      // at another item's rule. #5624.
      const names: string[] = [];
      const rid = resourceId(item); // last authored azureRuleName
      if (rid) names.push(rid);
      if (!recordedOnly) {
        try {
          const { listScheduledQueryRules } = await import('@/lib/azure/monitor-client');
          for (const r of await listScheduledQueryRules()) {
            if (r?.name && r.tags?.[LOOM_RULE_TAG_ITEM_ID] === item.id && !names.includes(r.name)) names.push(r.name);
          }
        } catch (e: any) {
          push({
            kind: 'monitor-alert-rule',
            ref: '(listing)',
            result: 'error',
            error: `Could not list Azure Monitor rules to find this activator's tagged rules (${(e?.message || String(e)).slice(0, 200)}); none were deleted by tag.`,
          });
        }
      }
      if (names.length === 0) {
        push(skip('monitor-alert-rule', '(unknown)', 'No Azure Monitor alert rule is recorded or tagged for this item; retained.'));
      }
      for (const name of names) {
        push(await attempt('monitor-alert-rule', name, () => deleteMonitorActivatorRule(name)));
      }
      break;
    }

    // --- Pipelines → Synapse / ADF pipeline -----------------------------------
    case 'synapse-pipeline': {
      const name = sid(item, 'pipelineName') || resourceId(item);
      if (name) push(await removeSynapseArtifact('synapse-pipeline', name, synapseDeletePipeline));
      else push(skip('synapse-pipeline', '(unknown)', 'No pipeline name recorded on the item state.'));
      break;
    }
    case 'adf-pipeline': {
      const name = sid(item, 'pipelineName') || resourceId(item);
      if (name) push(await removeAdfObject('adf-pipeline', 'pipeline', name, adfDeletePipelineRaw));
      else push(skip('adf-pipeline', '(unknown)', 'No pipeline name recorded on the item state.'));
      break;
    }
    case 'data-pipeline': {
      const name = sid(item, 'pipelineName') || resourceId(item);
      if (!name) {
        push(skip('data-pipeline', '(unknown)', 'No pipeline name recorded on the item state.'));
      } else if (routeBe === 'adf') {
        push(await removeAdfObject('adf-pipeline', 'pipeline', name, adfDeletePipelineRaw));
      } else {
        push(await removeSynapseArtifact('synapse-pipeline', name, synapseDeletePipeline));
      }
      break;
    }

    // --- Mirrored database → ADF CDC pipeline + Bronze Delta tree --------------
    case 'mirrored-database': {
      const pipeline = sid(item, 'pipeline') || resourceId(item);
      if (pipeline) push(await removeAdfObject('adf-cdc-pipeline', 'cdc', pipeline, deleteAdfCdc));
      else push(skip('adf-cdc-pipeline', '(unknown)', 'No CDC pipeline recorded on the item state.'));
      // The mirror engine lands each table under bronze/mirrors/<ws>/<itemId>/…
      {
        // The provisioner records that root as `secondaryIds.adlsRoot` (abfss).
        // Recorded-only deletes THAT, not a path rebuilt from ids.
        const root = parseAbfss(sid(item, 'adlsRoot') || '');
        // The ref encodes the item's own scope (mirrors/<workspaceId>/<itemId>);
        // a root that is not exactly that item's is retained, not deleted.
        const expected = `mirrors/${item.workspaceId}/${item.id}`;
        if (root && root.path && root.path !== expected) {
          push(skip('adls-path', `${root.container}/${root.path}`, `The recorded Bronze root is not this item's own mirror root ('${expected}'); retained.`));
        } else if (root && root.path) {
          push(await attempt('adls-path', `${root.container}/${root.path}`, () => deletePath(root.container, `${root.path}/`, true),
            [root.path, `${root.container}/${root.path}`]));
        } else {
          push(skip('adls-path', '(unknown)', 'No Bronze mirror root (adlsRoot) is recorded on the item state; landed data left in place.'));
        }
      }
      break;
    }

    // --- Mirrored Databricks → Unity Catalog catalog --------------------------
    case 'mirrored-databricks': {
      const cat = resourceId(item) || sid(item, 'catalog') || sid(item, 'catalogName');
      // MOUNTED, not owned (#5622 review): the provisioner attaches a user-picked EXISTING
      // Unity Catalog and only validates it + self-grants Loom read privileges. Force-dropping
      // it would destroy the customer's source catalog and every table in it. Never deleted.
      if (cat) push(skip('databricks-uc-catalog', cat, 'The Unity Catalog is mounted, not owned by Loom (the provisioner attaches an existing catalog); it was NOT deleted.'));
      else push(skip('databricks-uc-catalog', '(unknown)', 'No UC catalog recorded on the item state.'));
      break;
    }

    // --- Databricks job -------------------------------------------------------
    case 'databricks-job': {
      const jobId = sid(item, 'jobId') || resourceId(item);
      if (jobId && /^\d+$/.test(jobId)) {
        push(await attempt('databricks-job', jobId, () => dbxDeleteJob(Number(jobId))));
      } else {
        push(skip('databricks-job', jobId || '(unknown)', 'No numeric Databricks job id recorded on the item state.'));
      }
      break;
    }

    // --- Databricks SQL warehouse ---------------------------------------------
    case 'databricks-sql-warehouse': {
      const id = sid(item, 'warehouseId') || resourceId(item);
      if (id) push(await attempt('databricks-sql-warehouse', id, () => dbxDeleteWarehouse(id)));
      else push(skip('databricks-sql-warehouse', '(unknown)', 'No SQL warehouse id recorded on the item state.'));
      break;
    }

    // --- Databricks cluster ---------------------------------------------------
    case 'databricks-cluster': {
      const cid = sid(item, 'clusterId') || resourceId(item);
      if (cid) push(await attempt('databricks-cluster', cid, () => permanentDeleteCluster(cid)));
      else push(skip('databricks-cluster', '(unknown)', 'No cluster id recorded on the item state.'));
      break;
    }

    // --- Databricks notebook --------------------------------------------------
    case 'databricks-notebook': {
      const path = sid(item, 'notebookPath') || resourceId(item);
      if (path && !/^\d+$/.test(path)) {
        push(await attempt('databricks-notebook', path, () => deleteWorkspaceObject(path, true)));
      } else {
        push(skip('databricks-notebook', path || '(unknown)', 'No Databricks notebook path recorded on the item state.'));
      }
      break;
    }

    // --- Notebook (synapse or databricks backend) -----------------------------
    case 'notebook': {
      if (routeBe === 'synapse') {
        const name = sid(item, 'synapseNotebook');
        if (name) push(await removeSynapseArtifact('synapse-notebook', name, synapseDeleteNotebook));
        else push(skip('synapse-notebook', '(unknown)', 'No Synapse notebook name recorded on the item state.'));
      } else if (routeBe === 'databricks') {
        const path = sid(item, 'databricksPath');
        if (path) push(await attempt('databricks-notebook', path, () => deleteWorkspaceObject(path, true)));
        else push(skip('databricks-notebook', '(unknown)', 'No Databricks notebook path recorded on the item state.'));
      } else {
        push(skip('notebook', resourceId(item) || '(none)', 'Notebook has no recorded Azure backend (catalog-only).'));
      }
      break;
    }

    // --- ML model → UC/MLflow registered model (+ serving endpoint) -----------
    case 'ml-model': {
      const recordedModel = sid(item, 'modelName');
      if (!recordedModel) {
        // ml-model.ts records the notebook path / run id, never the registered
        // model name, so a display-name-derived delete would be a blind one.
        push(skip('databricks-registered-model', '(unknown)', 'No registered model name is recorded on the item state; the model and any serving endpoint are left in place.'));
        break;
      }
      const model = recordedModel;
      push(await removeRecorded('databricks-registered-model', 'dbx-model', model, deleteRegisteredModel));
      push(await removeRecorded('databricks-serving-endpoint', 'dbx-endpoint', model, deleteServingEndpoint));
      break;
    }

    // --- Materialized lake view → Delta tree ----------------------------------
    case 'materialized-lake-view': {
      const deltaUrl = sid(item, 'deltaUrl') || resourceId(item);
      const parsed = deltaUrl ? parseAbfss(deltaUrl) : null;
      const mlvSegs = parsed ? parsed.path.split('/') : [];
      if (parsed && mlvSegs.some((s) => s === '..' || s === '.' || s === '')) {
        push(skip('adls-path', `${parsed.container}/${parsed.path}`, 'The recorded Delta path has an empty, "." or ".." segment; refused, data left in place.'));
      } else if (parsed && mlvSegs.length < 2) {
        push(skip('adls-path', `${parsed.container}/${parsed.path}`, 'The recorded Delta path has fewer than 2 segments (could be a shared top-level folder); data left in place.'));
      } else if (parsed) {
        push(
          await attempt('adls-path', `${parsed.container}/${parsed.path}`, () =>
            deletePath(parsed.container, `${parsed.path}/`, true),
            [parsed.path, `${parsed.container}/${parsed.path}`],
          ),
        );
      } else {
        push(skip('adls-path', deltaUrl || '(unknown)', 'Could not resolve the MLV Delta path from the item state.'));
      }
      break;
    }

    // --- AI Search index ------------------------------------------------------
    case 'ai-search-index': {
      const idx = resourceId(item) || sid(item, 'index');
      const svc = sid(item, 'service');
      if (idx && isLoomInternalIndex(idx)) push(skip('ai-search-index', idx, LOOM_INTERNAL_INDEX_REFUSAL));
      else if (idx) push(await attempt('ai-search-index', idx, () => deleteIndex(idx, svc)));
      else push(skip('ai-search-index', '(unknown)', 'No AI Search index recorded on the item state.'));
      break;
    }

    // --- Prompt flow → AI Foundry flow ----------------------------------------
    case 'prompt-flow': {
      const project = sid(item, 'project');
      const flowId = resourceId(item);
      if (project && flowId) push(await attempt('prompt-flow', flowId, () => deletePromptFlow(project, flowId)));
      else push(skip('prompt-flow', flowId || '(unknown)', 'No AI Foundry project/flow recorded on the item state.'));
      break;
    }

    // --- Workspace monitor → ADX usage/perf database --------------------------
    case 'workspace-monitor': {
      const db = sid(item, 'database') || resourceId(item);
      // The monitor DB is a platform-wide constant (workspace-monitor.ts
      // MONITOR_DB), not per item: isSharedBacking retains it, like every other
      // shared ADX database (#5614).
      if (db) for (const r of await teardownAdxBacking(item, db, attempt)) push(r);
      else push(skip('adx-database', '(unknown)', 'No ADX database recorded on the item state.'));
      break;
    }

    // --- Spark environment → its OWN dedicated Synapse Spark pool (#5614) ----
    case 'spark-environment': {
      push(await teardownSparkEnvironment(item, attempt));
      break;
    }

    // --- Catalog-only item types (no dedicated Azure backend to delete) --------
    // kql-dashboard (tiles query a sibling's ADX DB), kql-queryset (rides the
    // parent DB), semantic-model / report (Loom-native tabular over the
    // warehouse/lakehouse), dataset, data-product (Purview metadata GC'd by
    // lineage-gc), evaluation (a run record), logic-app (no teardown client),
    // synapse-serverless-sql-pool (views over the lake removed with the lake).
    default: {
      push(skip(type, resourceId(item) || '(none)', 'No dedicated Azure backend to delete for this item type (catalog record only).'));
      break;
    }
  }

  return { itemId: item.id, itemType: type, displayName, resources };
}

/**
 * Tear down every item's Azure backend, SERIALLY (never in parallel), returning
 * a per-item receipt. Best-effort — a failing item can't stop the rest. Called
 * BEFORE the Cosmos item docs are deleted, so item.state (with its backend refs)
 * is still available.
 */
export async function teardownWorkspaceBackends(
  items: TeardownItem[],
  tenantId: string,
  sharedCheck?: TeardownOptions['sharedCheck'],
): Promise<TeardownOutcome[]> {
  const out: TeardownOutcome[] = [];
  for (const item of items) {
    try {
      out.push(await teardownItemBackend(item, tenantId, sharedCheck ? { sharedCheck } : {}));
    } catch (e: any) {
      // teardownItemBackend never throws, but belt-and-braces: record it.
      out.push({
        itemId: item.id,
        itemType: item.itemType,
        displayName: item.displayName || item.id,
        resources: [{ kind: item.itemType, ref: '(item)', result: 'error', error: (e?.message || String(e)).slice(0, 300) }],
      });
    }
  }
  return out;
}
