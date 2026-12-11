/**
 * POST /api/spark-environment/[id]/publish
 *   body: { target?: 'session' | 'dedicated', poolName?: string, applyCompute?: boolean }
 *
 * Azure-native equivalent of Fabric's "Publish environment" (#5614).
 *
 * target 'session' (DEFAULT) — the environment applies at SESSION level:
 *   - The spec is validated and recorded as the item's published environment
 *     in the server-owned receipt `state.provisioning.sparkEnvironment`
 *     (`state.provisioning` is in SERVER_DERIVED_SCOPE_KEYS, so no request
 *     body can forge or drop it). Notebooks and Spark job definitions the
 *     environment is attached to fold it into their Livy session / batch conf
 *     at run time (lib/spark/spark-environment-session.ts).
 *   - NO pool is reconfigured. The shared Synapse Spark pool every workspace
 *     runs on is never given this environment's libraries, conf or compute.
 *   - The ONE permitted pool write: when the environment carries packages and
 *     the pool's `sessionLevelPackagesEnabled` is false, it is flipped to true
 *     once — additively, by sending the pool's own document back with only
 *     that flag changed (`enableSessionLevelPackages`). The write is recorded
 *     in the response and in the receipt.
 *
 * target 'dedicated' (opt-in, cost-bearing) — the environment gets its OWN
 * pool, `envp<first 11 alphanumerics of the item id>` (Synapse pool names are
 * letters/digits, start with a letter, <= 15 chars). Libraries, Spark conf and
 * (with applyCompute, default true) compute are baked into THAT pool only. A
 * pool of that name that does not carry this item's `loom-spark-environment`
 * tag is refused, never overwritten.
 *
 * An earlier version of this header claimed publish "never shrinks the pool".
 * It did: it deleted the shared pool's libraryRequirements / sparkConfigProperties
 * whenever the item had none, replaced its customLibraries wholesale, and
 * overwrote its compute — for every workspace on that pool.
 *
 * No Microsoft Fabric capacity or workspace is required.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import {
  enableSessionLevelPackages,
  getSparkPool,
  upsertSparkPool,
  SPARK_ENVIRONMENT_POOL_TAG,
  type SparkPool,
} from '@/lib/azure/synapse-dev-client';
import { loadOwnedItem, jerr } from '@/app/api/items/_lib/item-crud';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  dedicatedPoolNameFor,
  PUBLISHED_ENVIRONMENT_RECEIPT_KEY,
  sessionAdditionsFor,
  SPARK_CONF_KEY_RE,
  SYNAPSE_SPARK_POOL_NAME_RE,
  type EnvironmentPublishTarget,
  type PublishedCustomLibrary,
  type PublishedSparkEnvironment,
} from '@/lib/spark/spark-environment-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'spark-environment';
const LIB_CONTAINER = 'landing';
const LIB_ROOT = 'spark-env-libs';
const LIB_NAME_RE = /^[A-Za-z0-9._-]{1,255}$/;
const MAX_CONF_KEYS = 200;
const MAX_CONF_VALUE = 4096;
const MAX_REQUIREMENTS_BYTES = 256 * 1024;

class SpecError extends Error {}

/** Validate the item's draft spec into the shape that gets published. Throws SpecError. */
function validateSpec(s: Record<string, any>, idForms: string[]): {
  sparkConfigProperties: Record<string, string>;
  requirements: PublishedSparkEnvironment['requirements'];
  customLibraries: PublishedCustomLibrary[];
} {
  const props = s.sparkProperties;
  if (props != null && (typeof props !== 'object' || Array.isArray(props))) {
    throw new SpecError('sparkProperties must be an object of key/value pairs');
  }
  const conf: Record<string, string> = {};
  const entries = Object.entries((props || {}) as Record<string, unknown>).filter(([k]) => k && k.trim());
  if (entries.length > MAX_CONF_KEYS) throw new SpecError(`at most ${MAX_CONF_KEYS} Spark properties may be published`);
  for (const [rawK, v] of entries) {
    const k = rawK.trim();
    if (!SPARK_CONF_KEY_RE.test(k)) throw new SpecError(`Spark property "${k}" is not a valid key (letters, digits, ".", "_" or "-")`);
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw new SpecError(`Spark property "${k}" must have a string, number or boolean value`);
    }
    const sv = String(v);
    if (sv.length > MAX_CONF_VALUE) throw new SpecError(`Spark property "${k}" is longer than ${MAX_CONF_VALUE} characters`);
    conf[k] = sv;
  }

  const reqContent = typeof s.requirementsContent === 'string' ? s.requirementsContent : '';
  if (Buffer.byteLength(reqContent, 'utf8') > MAX_REQUIREMENTS_BYTES) {
    throw new SpecError(`requirements are larger than ${MAX_REQUIREMENTS_BYTES / 1024} KB`);
  }
  const requirements = reqContent.trim()
    ? { type: (s.requirementsType === 'conda' ? 'conda' : 'pip') as 'pip' | 'conda', content: reqContent }
    : null;

  // Custom libraries are item state, which is not a trusted storage location:
  // each entry must name exactly where the libraries route staged it
  // (`landing/spark-env-libs/<this environment's id>/<name>`), mirroring the
  // DELETE scope in ../libraries/route.ts.
  const libs: PublishedCustomLibrary[] = [];
  for (const l of Array.isArray(s.customLibraries) ? s.customLibraries : []) {
    const name = typeof l?.name === 'string' ? l.name : '';
    if (!LIB_NAME_RE.test(name)) throw new SpecError(`custom library "${String(l?.name)}" has an invalid file name`);
    const container = l?.containerName || LIB_CONTAINER;
    const allowed = idForms.map((i) => `${LIB_ROOT}/${i}/${name}`);
    if (container !== LIB_CONTAINER || !allowed.includes(l?.path)) {
      throw new SpecError(`custom library "${name}" does not point at this environment's staged upload; re-upload it`);
    }
    libs.push({
      name,
      path: l.path,
      containerName: LIB_CONTAINER,
      type: l?.type === 'jar' || name.toLowerCase().endsWith('.jar') ? 'jar' : 'whl',
    });
  }
  return { sparkConfigProperties: conf, requirements, customLibraries: libs };
}

/** Compute settings from the item spec, for a DEDICATED pool only. */
function computeProperties(s: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s.sparkVersion) out.sparkVersion = s.sparkVersion;
  out.nodeSizeFamily = s.nodeSizeFamily || 'MemoryOptimized';
  out.nodeSize = s.nodeSize || 'Small';
  const min = Math.max(3, Number(s.minNodeCount) || 3);
  if (s.autoscaleEnabled !== false) {
    out.autoScale = { enabled: true, minNodeCount: min, maxNodeCount: Math.max(Number(s.maxNodeCount) || 10, min) };
  } else {
    out.nodeCount = Math.max(3, Number(s.nodeCount) || 3);
    out.autoScale = { enabled: false, minNodeCount: 3, maxNodeCount: 3 };
  }
  out.autoPause = { enabled: s.autoPauseEnabled !== false, delayInMinutes: Math.max(5, Number(s.autoPauseDelay) || 15) };
  return out;
}

function errStatus(e: any): number | undefined {
  return typeof e?.status === 'number' ? e.status : undefined;
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = getSession();
  if (!session) return jerr('unauthenticated', 401);
  const id = (await ctx.params).id;
  const body = await req.json().catch(() => ({}));
  const rawTarget = body?.target ?? 'session';
  if (rawTarget !== 'session' && rawTarget !== 'dedicated') return jerr("target must be 'session' or 'dedicated'", 400);
  const target: EnvironmentPublishTarget = rawTarget;
  const requestedPool = (body?.poolName || '').toString().trim();
  const applyCompute = body?.applyCompute !== false; // dedicated only

  try {
    const item = await loadOwnedItem(id, ITEM_TYPE, session.claims.oid);
    if (!item) return jerr('not found', 404);
    const s: Record<string, any> = (item.state as Record<string, any>) || {};

    let spec: ReturnType<typeof validateSpec>;
    try {
      spec = validateSpec(s, Array.from(new Set([id, item.id])));
    } catch (e) {
      if (e instanceof SpecError) return jerr(e.message, 400);
      throw e;
    }
    const hasPackages = !!spec.requirements || spec.customLibraries.length > 0;
    const now = new Date().toISOString();

    let poolName = '';
    let sessionLevelWrite: { pool: string; at: string } | null = null;
    let provisioningState = 'Succeeded';

    if (target === 'session') {
      // Session-level packages (spark.jars, %pip) need the flag on the pool the
      // sessions run on. Only an environment that carries packages needs it, so
      // a conf-only environment touches no pool at all.
      if (hasPackages) {
        const { resolveSparkPoolOrThrow } = await import('@/lib/azure/spark-pool-resolver');
        poolName = (await resolveSparkPoolOrThrow(requestedPool || null)).pool;
        const pool = await getSparkPool(poolName);
        if (pool.properties?.sessionLevelPackagesEnabled !== true) {
          await enableSessionLevelPackages(poolName, pool);
          sessionLevelWrite = { pool: poolName, at: now };
        }
      }
    } else {
      poolName = dedicatedPoolNameFor(item.id);
      if (!SYNAPSE_SPARK_POOL_NAME_RE.test(poolName)) return jerr(`derived pool name "${poolName}" is not a valid Synapse pool name`, 500);
      let existing: SparkPool | null = null;
      try {
        existing = await getSparkPool(poolName);
      } catch (e: any) {
        if (errStatus(e) !== 404) throw e;
      }
      if (existing && existing.tags?.[SPARK_ENVIRONMENT_POOL_TAG] !== item.id) {
        return NextResponse.json({
          ok: false,
          error: `A Spark pool named "${poolName}" already exists and was not created by this environment, so it was not modified.`,
          hint: `Its "${SPARK_ENVIRONMENT_POOL_TAG}" tag does not name this environment (${item.id}). Publish with target "session", or remove that pool.`,
        }, { status: 409 });
      }
      let location = existing?.location;
      if (!location) {
        const { resolveDefaultSparkPool } = await import('@/lib/azure/spark-pool-resolver');
        location = (await getSparkPool(await resolveDefaultSparkPool())).location;
      }
      // This pool belongs to the environment, so its library/config state is
      // set to exactly the environment's — including clearing what it no
      // longer has.
      const properties: Record<string, unknown> = { ...(existing?.properties || {}) };
      properties.sessionLevelPackagesEnabled = true;
      if (spec.requirements) {
        properties.libraryRequirements = {
          content: spec.requirements.content,
          filename: spec.requirements.type === 'conda' ? 'environment.yml' : 'requirements.txt',
        };
      } else delete properties.libraryRequirements;
      const confLines = Object.entries(spec.sparkConfigProperties).map(([k, v]) => `${k} ${v}`);
      if (confLines.length) properties.sparkConfigProperties = { content: confLines.join('\n'), filename: 'spark-defaults.conf' };
      else delete properties.sparkConfigProperties;
      properties.customLibraries = spec.customLibraries.map((l) => ({
        name: l.name, path: l.path, containerName: l.containerName, type: l.type,
      }));
      if (applyCompute || !existing) Object.assign(properties, computeProperties(s));
      const result = await upsertSparkPool(poolName, {
        location,
        tags: { ...(existing?.tags || {}), [SPARK_ENVIRONMENT_POOL_TAG]: item.id },
        properties: properties as SparkPool['properties'],
      });
      provisioningState = (result?.properties?.provisioningState as string) || 'Provisioning';
    }

    const receipt: PublishedSparkEnvironment = {
      version: 1,
      publishedAt: now,
      target,
      shared: target === 'session',
      pool: poolName,
      sparkConfigProperties: spec.sparkConfigProperties,
      requirements: spec.requirements,
      customLibraries: spec.customLibraries,
      sessionLevelPackagesEnabledWrite: sessionLevelWrite
        ?? ((s.provisioning as any)?.[PUBLISHED_ENVIRONMENT_RECEIPT_KEY]?.sessionLevelPackagesEnabledWrite || null),
    };
    const publishStatus = provisioningState === 'Succeeded' ? 'succeeded' : 'in_progress';

    // `state.provisioning` is server-owned, so it is written with a direct,
    // ETag-conditional replace (updateOwnedItem refuses a provisioning change
    // by design). Top-level publish* keys are display-only.
    const prov = (s.provisioning && typeof s.provisioning === 'object') ? s.provisioning : {};
    const nextState: Record<string, unknown> = {
      ...s,
      provisioning: { ...prov, [PUBLISHED_ENVIRONMENT_RECEIPT_KEY]: receipt },
      publishedAt: now,
      publishStatus,
      publishTarget: target,
    };
    if (target === 'dedicated') nextState.publishedToPool = poolName;
    else delete nextState.publishedToPool;
    const items = await itemsContainer();
    const etag = (item as { _etag?: unknown })._etag;
    await items.item(item.id, item.workspaceId).replace<WorkspaceItem>(
      { ...item, state: nextState, updatedAt: now },
      typeof etag === 'string' && etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : undefined,
    );

    const { notApplied } = sessionAdditionsFor(receipt);
    return NextResponse.json({
      ok: true,
      target,
      shared: receipt.shared,
      pool: poolName || null,
      poolName: target === 'dedicated' ? poolName : null,
      publishedAt: now,
      provisioningState,
      publishStatus,
      libraryCount: spec.customLibraries.length,
      requirementsApplied: target === 'dedicated' && !!spec.requirements,
      sessionLevelPackagesEnabledWrite: sessionLevelWrite,
      ...(target === 'session' && notApplied.length ? { notAppliedAtSessionLevel: notApplied } : {}),
      hint: target === 'dedicated'
        ? (provisioningState === 'Succeeded'
          ? undefined
          : `Dedicated pool "${poolName}" is provisioning and installing libraries asynchronously (can take several minutes).`)
        : 'Published at session level: attached notebooks and Spark job definitions apply this environment when their next Spark session starts. No shared pool was reconfigured.',
    });
  } catch (e: any) {
    return jerr(e?.message || String(e), typeof e?.status === 'number' && e.status >= 400 ? e.status : 502);
  }
}
