/**
 * Spark environments applied at SESSION level (#5614).
 *
 * A published `spark-environment` no longer bakes itself into the SHARED
 * Synapse Spark pool every workspace runs on. Publish records the validated
 * spec on the environment item under the server-owned
 * `state.provisioning.sparkEnvironment` receipt (see
 * {@link PUBLISHED_ENVIRONMENT_RECEIPT_KEY}), and a notebook run / Spark job
 * definition submit that the environment is ATTACHED to (the attach route
 * stamps `state.environmentId` on the target) folds that receipt into the Livy
 * session / batch `conf` here.
 *
 * WHY `state.provisioning`. It is in `SERVER_DERIVED_SCOPE_KEYS`
 * (app/api/items/_lib/server-derived-scope.ts), so no request body can
 * introduce, change or drop it through any of the wholesale state writers that
 * module enumerates. The client-editable top-level `state.sparkProperties` /
 * `state.requirementsContent` are the DRAFT; only the published receipt is
 * applied to a session.
 *
 * MERGE RULE. The caller's explicit `sessionConfig` / `%%configure` values WIN
 * over the environment, key by key (`mergeSessionConf`), and the environment
 * wins over the platform's Log Analytics diagnostic defaults
 * (`computeEffectiveSizing` in lib/spark/spark-sizing.ts).
 *
 * WHAT APPLIES AT SESSION LEVEL, and what does not (disclosed in
 * `notApplied`, never silently dropped):
 *   - `sparkConfigProperties`  -> Livy `conf` keys, verbatim.
 *   - custom `.jar` libraries  -> `spark.jars` (comma-separated abfss URLs) —
 *     Synapse's documented session-scoped JAR mechanism, which needs the pool's
 *     `sessionLevelPackagesEnabled=true` (publish sets it once, additively).
 *   - custom `.whl` libraries and pip/conda requirements -> NOT applicable as
 *     session conf on Synapse. They are reported in `notApplied`; a workload
 *     that needs them either `%pip install`s in the session or publishes the
 *     environment to a DEDICATED pool (`target: 'dedicated'`).
 *
 * WORKSPACE SCOPING. The environment must live in the SAME workspace as the
 * notebook / SJD it is applied to. The default loader reads it from the
 * notebook's own workspace partition AND re-checks `workspaceId` on what it
 * read, so a loader that ignored the partition still could not apply another
 * workspace's environment. A refusal applies nothing (fail closed) and says why.
 */

import type { WorkspaceItem } from '@/lib/types/workspace';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';

export const SPARK_ENVIRONMENT_ITEM_TYPE = 'spark-environment';

/** Key under `state.provisioning` that carries the published environment. */
export const PUBLISHED_ENVIRONMENT_RECEIPT_KEY = 'sparkEnvironment';

export type EnvironmentPublishTarget = 'session' | 'dedicated';

export interface PublishedCustomLibrary {
  name: string;
  /** Container-relative path, re-derived by the server at publish time. */
  path: string;
  containerName: string;
  type: 'whl' | 'jar';
}

/** The server-owned receipt publish writes to `state.provisioning.sparkEnvironment`. */
export interface PublishedSparkEnvironment {
  version: 1;
  publishedAt: string;
  target: EnvironmentPublishTarget;
  /** false only when the environment owns a dedicated pool. */
  shared: boolean;
  /** session: the pool session-level packages were checked on; dedicated: `envp…`. */
  pool: string;
  sparkConfigProperties: Record<string, string>;
  requirements: { type: 'pip' | 'conda'; content: string } | null;
  customLibraries: PublishedCustomLibrary[];
  /** Set when publish flipped `sessionLevelPackagesEnabled` false -> true on a pool. */
  sessionLevelPackagesEnabledWrite?: { pool: string; at: string } | null;
}

export interface SessionEnvironmentResolution {
  /** The attached environment id read from the item's STORED state (null = none attached). */
  environmentId: string | null;
  /** True when at least one conf key / jar was produced. */
  applied: boolean;
  /** Livy session conf additions (sparkConfigProperties + `spark.jars`). */
  conf: Record<string, string>;
  /** abfss URLs of the environment's custom JARs (a batch puts these in `jars`). */
  jars: string[];
  /** Parts of the environment that cannot apply as session conf, each with the reason. */
  notApplied: string[];
  /** Why nothing was applied, when an environment was attached but not used. */
  reason?: string;
  /** True when the environment was REFUSED (cross-workspace / wrong type), not merely absent. */
  refused?: boolean;
}

/** Spark conf key shape accepted from a published environment. */
export const SPARK_CONF_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Read the published environment receipt off an environment item's state, or null. */
export function readPublishedEnvironment(state: unknown): PublishedSparkEnvironment | null {
  const prov = asRecord(asRecord(state).provisioning);
  const raw = asRecord(prov[PUBLISHED_ENVIRONMENT_RECEIPT_KEY]);
  if (raw.version !== 1) return null;
  const conf: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(raw.sparkConfigProperties))) {
    if (SPARK_CONF_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      conf[k] = String(v);
    }
  }
  const libs: PublishedCustomLibrary[] = Array.isArray(raw.customLibraries)
    ? (raw.customLibraries as unknown[]).flatMap((l) => {
        const r = asRecord(l);
        if (typeof r.name !== 'string' || typeof r.path !== 'string' || typeof r.containerName !== 'string') return [];
        return [{ name: r.name, path: r.path, containerName: r.containerName, type: r.type === 'jar' ? 'jar' : 'whl' } as PublishedCustomLibrary];
      })
    : [];
  const req = asRecord(raw.requirements);
  return {
    version: 1,
    publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : '',
    target: raw.target === 'dedicated' ? 'dedicated' : 'session',
    shared: raw.shared !== false,
    pool: typeof raw.pool === 'string' ? raw.pool : '',
    sparkConfigProperties: conf,
    requirements: typeof req.content === 'string' && req.content.trim()
      ? { type: req.type === 'conda' ? 'conda' : 'pip', content: req.content }
      : null,
    customLibraries: libs,
    sessionLevelPackagesEnabledWrite: raw.sessionLevelPackagesEnabledWrite
      ? (raw.sessionLevelPackagesEnabledWrite as { pool: string; at: string })
      : null,
  };
}

/**
 * Deterministic DEDICATED pool name for an environment item.
 *
 * Synapse Big Data pool names: letters and digits only, must start with a
 * letter, at most 15 characters. `envp` + the first 11 alphanumerics of the
 * item id (lower-cased; `loom:` prefix and hyphens dropped) = 15 characters.
 */
export function dedicatedPoolNameFor(itemId: string): string {
  const raw = String(itemId || '').replace(/^loom:/i, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!raw) throw new Error('dedicatedPoolNameFor: item id has no alphanumeric characters');
  return `envp${raw.slice(0, 11)}`;
}

/** Synapse Big Data pool name rule (letters/digits, starts with a letter, <= 15). */
export const SYNAPSE_SPARK_POOL_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,14}$/;

/** abfss URL of a landing-container library, or null when the landing account is not configured. */
export function libraryAbfssUrl(lib: PublishedCustomLibrary): string | null {
  const landing = process.env.LOOM_LANDING_URL || '';
  const m = landing.match(/^https:\/\/([^.]+)\./i);
  if (!m) return null;
  return `abfss://${lib.containerName}@${m[1]}.${dfsSuffix()}/${lib.path}`;
}

/** Caller values WIN over the environment, key by key. */
export function mergeSessionConf(
  envConf: Record<string, string> | null | undefined,
  callerConf: Record<string, string> | null | undefined,
): Record<string, string> {
  return { ...(envConf || {}), ...(callerConf || {}) };
}

/** Project a published environment into session conf additions. */
export function sessionAdditionsFor(env: PublishedSparkEnvironment): Pick<SessionEnvironmentResolution, 'conf' | 'jars' | 'notApplied'> {
  const conf: Record<string, string> = { ...env.sparkConfigProperties };
  const jars: string[] = [];
  const notApplied: string[] = [];
  for (const lib of env.customLibraries) {
    if (lib.type === 'jar') {
      const url = libraryAbfssUrl(lib);
      if (url) jars.push(url);
      else notApplied.push(`${lib.name}: LOOM_LANDING_URL is not set, so the JAR's abfss location cannot be derived`);
    } else {
      notApplied.push(`${lib.name}: Python wheels cannot be applied as Spark session conf on Synapse; publish to a dedicated pool or %pip install it in the session`);
    }
  }
  if (env.requirements) {
    notApplied.push(`${env.requirements.type === 'conda' ? 'environment.yml' : 'requirements.txt'}: package requirements cannot be applied as Spark session conf on Synapse; publish to a dedicated pool or %pip install them in the session`);
  }
  if (jars.length && !('spark.jars' in conf)) conf['spark.jars'] = jars.join(',');
  return { conf, jars, notApplied };
}

export type EnvironmentLoader = (environmentId: string, workspaceId: string) => Promise<WorkspaceItem | null>;

/** Default loader: a point read in the TARGET item's own workspace partition. */
async function defaultLoader(environmentId: string, workspaceId: string): Promise<WorkspaceItem | null> {
  const { itemsContainer } = await import('@/lib/azure/cosmos-client');
  const items = await itemsContainer();
  try {
    const { resource } = await items.item(environmentId, workspaceId).read<WorkspaceItem>();
    return resource ?? null;
  } catch (e: any) {
    if (e?.code === 404 || e?.statusCode === 404) return null;
    throw e;
  }
}

const NONE = (environmentId: string | null, reason?: string, refused?: boolean): SessionEnvironmentResolution => ({
  environmentId, applied: false, conf: {}, jars: [], notApplied: [],
  ...(reason ? { reason } : {}),
  ...(refused ? { refused: true } : {}),
});

/**
 * Resolve the session conf additions for a notebook / SJD from the environment
 * ATTACHED to it. `item` is the item as STORED server-side; the request body is
 * never consulted. Never throws: a load failure applies nothing and says so.
 */
export async function resolveSessionEnvironment(
  item: Pick<WorkspaceItem, 'id' | 'workspaceId' | 'state'>,
  deps: { loadEnvironment?: EnvironmentLoader } = {},
): Promise<SessionEnvironmentResolution> {
  const rawId = asRecord(item.state).environmentId;
  if (typeof rawId !== 'string' || !rawId.trim()) return NONE(null);
  const environmentId = rawId.trim();
  const cosmosId = environmentId.replace(/^loom:/, '');
  let env: WorkspaceItem | null;
  try {
    env = await (deps.loadEnvironment || defaultLoader)(cosmosId, item.workspaceId);
  } catch (e: any) {
    return NONE(environmentId, `The attached environment could not be read (${e?.message || String(e)}); the session runs without it.`);
  }
  if (!env) {
    return NONE(environmentId, `The attached environment ${environmentId} was not found in this item's workspace; the session runs without it.`);
  }
  if (env.workspaceId !== item.workspaceId) {
    return NONE(environmentId, `The attached environment ${environmentId} belongs to a different workspace and was not applied.`, true);
  }
  if (env.itemType !== SPARK_ENVIRONMENT_ITEM_TYPE) {
    return NONE(environmentId, `Item ${environmentId} is a ${env.itemType}, not a Spark environment, and was not applied.`, true);
  }
  if (asRecord(env.state)._recycled) {
    return NONE(environmentId, `The attached environment "${env.displayName}" is in the recycle bin and was not applied.`);
  }
  const published = readPublishedEnvironment(env.state);
  if (!published) {
    return NONE(environmentId, `The attached environment "${env.displayName}" has not been published yet; publish it to apply it to sessions.`);
  }
  const { conf, jars, notApplied } = sessionAdditionsFor(published);
  return { environmentId, applied: Object.keys(conf).length > 0, conf, jars, notApplied };
}
