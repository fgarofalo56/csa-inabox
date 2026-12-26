/**
 * Governance-as-Code — the reconcile loop (WS-10.2 / BTB-8).
 *
 * `reconcilePolicyCode(set, { apply })`:
 *   1. compiles the set to every backend in one pass (`compileAll`);
 *   2. reads the CURRENT live state per backend (real reads where cheap — ADX
 *      database principals, Synapse RLS policies, the api-scope registry doc —
 *      else the last-applied snapshot);
 *   3. diffs desired-vs-live (`diffOps`, pure) → toApply / toRevoke / inSync;
 *   4. when `apply`, executes the delta with REAL backend calls (Synapse SQL,
 *      Databricks/OSS-UC, ADX mgmt commands, Purview classification, the
 *      api-scope registry doc) — self-healing drift (a grant removed out-of-band
 *      re-applies; a statement dropped from the policy revokes);
 *   5. persists the applied snapshot + writes an audit receipt.
 *
 * Honest-gated per backend (`no-vaporware.md`): an unconfigured backend returns
 * `status:'gated'` naming the exact env var, never a silent no-op. The OSS-UC
 * path (`LOOM_UC_BACKEND=oss`, no Databricks/Fabric) applies grants via the UC
 * permissions REST (`no-fabric-dependency.md`).
 *
 * The diff (`diffOps`) is a PURE function factored out for unit tests — no Azure
 * import on that path.
 */

import { statementFilterProblem, type PolicyBackend, type PolicyCodeSet } from './dsl';
import { compileAll, type CompileOptions } from './compile';
import type { CompiledArtifact, CompiledOp } from './compilers/types';
import { SQL_BATCH_SEP } from './compilers/synapse';
import { UC_STMT_SEP } from './compilers/unity-catalog';
import { splitSchemaTable } from '@/lib/azure/rls-compiler';
import { rowPolicyNames } from '@/lib/sql/security-names';
import { toApiScopeEntries, type ApiScopeEntry } from './compilers/api-scope';

// ── PURE: desired-vs-live diff ────────────────────────────────────────────────
export interface OpDiff {
  toApply: CompiledOp[];
  toRevoke: CompiledOp[];
  inSync: CompiledOp[];
}

/**
 * Pure diff. `desired` = compiled ops for the policy; `liveKeys` = keys actually
 * present in the backend right now; `priorApplied` = ops we applied last time
 * (so a statement removed from the policy is revoked). A desired op missing from
 * `liveKeys` is (re-)applied — that is the drift self-heal. So is one whose SQL
 * is not the SQL that was applied last time.
 */
export function diffOps(desired: CompiledOp[], liveKeys: Set<string>, priorApplied: CompiledOp[]): OpDiff {
  const desiredKeys = new Set(desired.map((o) => o.key));
  const applied = new Map(priorApplied.map((o) => [o.key, o.statement]));
  const same = (o: CompiledOp) => liveKeys.has(o.key) && (applied.get(o.key) ?? o.statement) === o.statement;
  const toApply = desired.filter((o) => !same(o));
  const inSync = desired.filter(same);
  const toRevoke = priorApplied.filter((o) => !desiredKeys.has(o.key) && !!o.undo);
  return { toApply, toRevoke, inSync };
}

// ── Receipts + snapshot ───────────────────────────────────────────────────────
export type BackendReconcileStatus = 'converged' | 'applied' | 'drift' | 'gated' | 'partial' | 'skipped';

export interface BackendReconcileReceipt {
  backend: PolicyBackend;
  status: BackendReconcileStatus;
  desired: number;
  inSync: number;
  applied: number;
  revoked: number;
  /** Pending delta on a dry run (toApply + toRevoke). */
  drift: number;
  errors: number;
  gate?: string;
  detail: string[];
}

export interface PolicyReconcileReceipt {
  ok: boolean;
  mode: 'dry-run' | 'apply';
  policySetName: string;
  compiledBackends: PolicyBackend[];
  backends: BackendReconcileReceipt[];
  totalDrift: number;
  at: string;
}

interface PolicyCodeSnapshotDoc {
  id: string;
  tenantId: string;
  kind: 'policy-code-state';
  applied: Partial<Record<PolicyBackend, CompiledOp[]>>;
  lastReceipt?: PolicyReconcileReceipt;
  updatedAt: string;
}

interface ApiScopeRegistryDoc {
  id: string;
  tenantId: string;
  kind: 'api-scope-registry';
  entries: ApiScopeEntry[];
  updatedAt: string;
}

const snapshotId = (tenantId: string) => `policy-code-state:${tenantId}`;
const registryId = (tenantId: string) => `api-scope-registry:${tenantId}`;

/** The stored set cannot be applied; the route answers 422 with the message. */
export class PolicySetRefusedError extends Error {}

export interface ReconcileOptions {
  apply: boolean;
  tenantId: string;
  updatedBy: string;
}

// ── Entry point ───────────────────────────────────────────────────────────────
export async function reconcilePolicyCode(
  set: PolicyCodeSet,
  opts: ReconcileOptions,
): Promise<PolicyReconcileReceipt> {
  const at = new Date().toISOString();
  const mode: PolicyReconcileReceipt['mode'] = opts.apply ? 'apply' : 'dry-run';

  // A row filter that cannot be compiled stops the whole run: leaving its rule out
  // would revoke a policy that is in place, or grant without the filter.
  for (const s of set.statements) {
    const problem = statementFilterProblem(s);
    if (problem) throw new PolicySetRefusedError(`Statement "${s.id}": ${problem} Nothing was changed; the rules already in place stay.`);
  }

  // Backend-resolution options for the one-pass compile, from the SHARED
  // reader every compile call site now uses — never a hand-copied literal.
  // `compile-options.ts` records the three defects this shape caused.
  //
  // `trinoDefaultCatalog` is the sharp edge: a 2-part `schema.table` resource
  // resolves against the deployment's lake catalog, so omitting it here made
  // reconcile compile `iceberg.sales.orders` (the code default) while the route
  // — reading LOOM_TRINO_ICEBERG_CATALOG — served `lake.sales.orders`. That
  // re-armed the version divergence the enforcement receipt exists to detect
  // (permanent `stale`, never `applied`, and the hedged detail resolving to the
  // false "the engine cannot reach the Console" claim), AND it meant the engine
  // governed one table while the document an admin inspects named another. The
  // knob is optional and no bicep module sets it today, which is exactly why it
  // would have sat there undetected.
  //
  // `trinoGroupProvider` is the second one, and it is why this is now resolved
  // BEFORE the compile rather than inside `reconcileTrino`: it is OBSERVED from
  // the published group file, and it must reach the COMPILER — the only thing
  // that reads it, and the only producer of `artifact.warnings`. Handing it only
  // to the document builders (which do not read it) made the reconcile-path
  // artifact warn that every group-keyed rule "will not match" even when a group
  // file WAS published — asserting a state the code never established.
  const { resolveCompileOptions } = await import('./compile-options');
  const compileOpts: CompileOptions = await resolveCompileOptions(opts.tenantId);
  const compiled = compileAll(set, compileOpts);

  const snapshot = await loadSnapshot(opts.tenantId);
  const prior = snapshot?.applied || {};

  const receipts: BackendReconcileReceipt[] = [];
  const newApplied: Partial<Record<PolicyBackend, CompiledOp[]>> = { ...prior };

  for (const artifact of compiled.artifacts) {
    // Reconcile a backend when it has desired ops OR when it had prior ops that
    // may now need revoking.
    const priorOps = prior[artifact.backend] || [];
    if (!artifact.applicable && priorOps.length === 0) continue;

    const receipt = await reconcileBackend(set, artifact, priorOps, opts, at);
    receipts.push(receipt.receipt);
    if (opts.apply && receipt.receipt.status !== 'gated') {
      newApplied[artifact.backend] = receipt.nowApplied;
    }
  }

  const totalDrift = receipts.reduce((n, r) => n + r.drift, 0);
  const result: PolicyReconcileReceipt = {
    ok: receipts.every((r) => r.status !== 'partial'),
    mode,
    policySetName: set.name,
    compiledBackends: compiled.compiledBackends,
    backends: receipts,
    totalDrift,
    at,
  };

  if (opts.apply) {
    await saveSnapshot(opts.tenantId, newApplied, result);
  }
  await writeAudit(opts, result);
  return result;
}

// ── Per-backend reconcile ─────────────────────────────────────────────────────
async function reconcileBackend(
  set: PolicyCodeSet,
  artifact: CompiledArtifact,
  priorOps: CompiledOp[],
  opts: ReconcileOptions,
  at: string,
): Promise<{ receipt: BackendReconcileReceipt; nowApplied: CompiledOp[] }> {
  const base: BackendReconcileReceipt = {
    backend: artifact.backend,
    status: 'converged',
    desired: artifact.ops.length,
    inSync: 0,
    applied: 0,
    revoked: 0,
    drift: 0,
    errors: 0,
    detail: [],
  };

  // api-scope is a whole-doc registry — special-cased (no per-op backend call).
  if (artifact.backend === 'api-scope') {
    return reconcileApiScope(artifact, opts, base);
  }
  // trino is a whole-DOCUMENT publication the engine PULLS — special-cased for
  // the same reason, plus its "applied" claim is gated on an engine fetch
  // receipt rather than on the write succeeding (deploy-integrity R2).
  if (artifact.backend === 'trino') {
    return reconcileTrino(set, artifact, opts, base);
  }

  // Config gate — honest, names the missing env var.
  const gate = await backendGate(artifact.backend);
  if (gate) {
    return { receipt: { ...base, status: 'gated', gate }, nowApplied: priorOps };
  }

  let liveKeys: Set<string>;
  try {
    liveKeys = await readLiveKeys(artifact, priorOps, opts);
  } catch (e: any) {
    return {
      receipt: { ...base, status: 'gated', gate: `Could not read live ${artifact.backend} state: ${String(e?.message || e).slice(0, 160)}` },
      nowApplied: priorOps,
    };
  }

  const diff = diffOps(artifact.ops, liveKeys, priorOps);
  base.inSync = diff.inSync.length;
  base.drift = diff.toApply.length + diff.toRevoke.length;

  if (!opts.apply) {
    if (base.drift > 0) {
      base.status = 'drift';
      base.detail.push(`${diff.toApply.length} to apply, ${diff.toRevoke.length} to revoke`);
    }
    return { receipt: base, nowApplied: priorOps };
  }

  // Apply the delta with real backend calls.
  const run = backendRunner(artifact.backend);
  const failed = new Set<string>();
  for (const op of diff.toApply) {
    try {
      await run.apply(op, opts);
      base.applied++;
    } catch (e: any) {
      base.errors++;
      failed.add(op.key);
      base.detail.push(`apply ${op.key} failed: ${String(e?.message || e).slice(0, 160)}`);
    }
  }
  for (const op of diff.toRevoke) {
    try {
      await run.revoke(op, opts);
      base.revoked++;
    } catch (e: any) {
      base.errors++;
      base.detail.push(`revoke ${op.key} failed: ${String(e?.message || e).slice(0, 160)}`);
    }
  }
  base.status = base.errors ? 'partial' : base.applied || base.revoked ? 'applied' : 'converged';
  // What failed keeps its earlier SQL on record, so the next run tries it again.
  const earlier = new Map(priorOps.map((o) => [o.key, o]));
  return { receipt: base, nowApplied: artifact.ops.map((o) => (failed.has(o.key) && earlier.get(o.key)) || o) };
}

// ── api-scope registry (whole-doc replace) ────────────────────────────────────
async function reconcileApiScope(
  artifact: CompiledArtifact,
  opts: ReconcileOptions,
  base: BackendReconcileReceipt,
): Promise<{ receipt: BackendReconcileReceipt; nowApplied: CompiledOp[] }> {
  const desired = toApiScopeEntries(artifact);
  const entryKey = (e: ApiScopeEntry) => `${e.action}:${e.route}:${e.principalId}`;
  const desiredKeys = new Set(desired.map(entryKey));

  let liveEntries: ApiScopeEntry[] = [];
  try {
    const { tenantSettingsContainer } = await import('@/lib/azure/cosmos-client');
    const c = await tenantSettingsContainer();
    const { resource } = await c.item(registryId(opts.tenantId), opts.tenantId).read<ApiScopeRegistryDoc>().catch(() => ({ resource: undefined }));
    liveEntries = resource?.entries || [];
  } catch {
    liveEntries = [];
  }
  const liveKeys = new Set(liveEntries.map(entryKey));
  const toAdd = desired.filter((e) => !liveKeys.has(entryKey(e)));
  const toRemove = liveEntries.filter((e) => !desiredKeys.has(entryKey(e)));
  base.inSync = desired.length - toAdd.length;
  base.drift = toAdd.length + toRemove.length;

  if (!opts.apply) {
    if (base.drift > 0) {
      base.status = 'drift';
      base.detail.push(`${toAdd.length} scope entr(y|ies) to add, ${toRemove.length} to remove`);
    }
    return { receipt: base, nowApplied: artifact.ops };
  }

  try {
    const { tenantSettingsContainer } = await import('@/lib/azure/cosmos-client');
    const c = await tenantSettingsContainer();
    const doc: ApiScopeRegistryDoc = {
      id: registryId(opts.tenantId),
      tenantId: opts.tenantId,
      kind: 'api-scope-registry',
      entries: desired,
      updatedAt: new Date().toISOString(),
    };
    await c.items.upsert(doc);
    base.applied = toAdd.length;
    base.revoked = toRemove.length;
    base.status = base.applied || base.revoked ? 'applied' : 'converged';
  } catch (e: any) {
    base.status = 'partial';
    base.errors = 1;
    base.detail.push(`persist api-scope registry failed: ${String(e?.message || e).slice(0, 160)}`);
  }
  return { receipt: base, nowApplied: artifact.ops };
}

// ── Honest config gates ───────────────────────────────────────────────────────

/**
 * LU-7 — Trino engine authorization: compile the policy set to the file-based
 * access-control document (plus the equivalent OPA module and the group file),
 * publish it, and report what the ENGINE is actually enforcing.
 *
 * The "applied" claim is deliberately conservative. Persisting the document is
 * a WRITE, not an enforcement change — the engine pulls on its refresh period.
 * So a publish whose version the engine has not yet fetched reports `drift`
 * with the honest reason, and only a confirmed engine fetch of the published
 * version reports `converged`/`applied` (deploy-integrity.md R2 applied to a
 * control plane rather than a deploy).
 */
async function reconcileTrino(
  set: PolicyCodeSet,
  artifact: CompiledArtifact,
  opts: ReconcileOptions,
  base: BackendReconcileReceipt,
): Promise<{ receipt: BackendReconcileReceipt; nowApplied: CompiledOp[] }> {
  const gate = await backendGate('trino');
  if (gate) return { receipt: { ...base, status: 'gated', gate }, nowApplied: [] };

  const {
    publishTrinoEngineRules,
    readTrinoEngineRules,
    resolveTrinoGroupMemberships,
    trinoEnforcementStatus,
  } = await import('./trino-engine-rules');
  const { buildTrinoRulesDocument, rulesVersion, trinoCompileOptionsFromEnv } = await import('./compilers/trino');

  let published: Awaited<ReturnType<typeof readTrinoEngineRules>> = null;
  try {
    published = await readTrinoEngineRules(opts.tenantId);
  } catch (e: any) {
    return {
      receipt: { ...base, status: 'gated', gate: `Could not read the published Trino rules document: ${String(e?.message || e).slice(0, 160)}` },
      nowApplied: [],
    };
  }

  // OBSERVED, never asserted. The engine can only resolve a caller's groups
  // when a group file with actual members has been published; hardcoding
  // `true` here would suppress the very warning that tells an operator their
  // group-keyed denies and masks are inert.
  const docOptions = {
    ...trinoCompileOptionsFromEnv(),
    trinoGroupProvider: Boolean(published?.groupFile?.trim()),
  };

  const desiredVersion = rulesVersion(buildTrinoRulesDocument(artifact, docOptions));
  const status = trinoEnforcementStatus(published);
  const inSyncDoc = published?.version === desiredVersion;
  base.inSync = inSyncDoc ? artifact.ops.length : 0;
  base.drift = inSyncDoc && status.state === 'enforcing' ? 0 : artifact.ops.length || 1;

  if (!opts.apply) {
    if (base.drift > 0) {
      base.status = 'drift';
      base.detail.push(
        inSyncDoc
          ? `rules version ${desiredVersion} is published but not yet enforced — ${status.detail}`
          : `rules version ${desiredVersion} differs from the published ${published?.version ?? '(none)'}`,
      );
    }
    return { receipt: base, nowApplied: artifact.ops };
  }

  const { memberships, warnings } = await resolveTrinoGroupMemberships(set);
  warnings.forEach((w) => base.detail.push(w));

  try {
    const doc = await publishTrinoEngineRules({
      set,
      artifact,
      tenantId: opts.tenantId,
      publishedBy: opts.updatedBy,
      memberships,
      docOptions,
    });
    const after = trinoEnforcementStatus(doc);
    base.applied = inSyncDoc ? 0 : artifact.ops.length;
    if (after.state === 'enforcing') {
      base.status = base.applied ? 'applied' : 'converged';
      base.detail.push(after.detail);
    } else {
      // Published, NOT yet enforced. Never report this as applied.
      base.status = 'drift';
      base.drift = artifact.ops.length || 1;
      base.detail.push(
        `published rules version ${doc.version}; NOT yet enforced by the engine — ${after.detail}`,
      );
    }
  } catch (e: any) {
    base.status = 'partial';
    base.errors = 1;
    base.detail.push(`publish Trino engine rules failed: ${String(e?.message || e).slice(0, 160)}`);
  }
  return { receipt: base, nowApplied: artifact.ops };
}

async function backendGate(backend: PolicyBackend): Promise<string | null> {
  switch (backend) {
    case 'synapse':
      if (!process.env.LOOM_SYNAPSE_WORKSPACE || !process.env.LOOM_SYNAPSE_DEDICATED_POOL) {
        return 'Synapse dedicated SQL is not configured — set LOOM_SYNAPSE_WORKSPACE and LOOM_SYNAPSE_DEDICATED_POOL to apply SQL DENY/RLS.';
      }
      return null;
    case 'adx': {
      try {
        const { kustoConfigGate } = await import('@/lib/azure/kusto-client');
        const g = kustoConfigGate();
        return g ? `Azure Data Explorer is not configured — set ${g.missing}.` : null;
      } catch (e: any) {
        return `ADX client unavailable: ${String(e?.message || e).slice(0, 120)}`;
      }
    }
    case 'unity-catalog': {
      try {
        const { isOssUc, ossUcBase } = await import('@/lib/azure/uc-backend');
        if (isOssUc()) {
          try {
            ossUcBase();
            return null;
          } catch {
            return 'OSS Unity Catalog is selected but not deployed — set LOOM_UNITY_URL (the loom-unity Container App).';
          }
        }
        if (!process.env.LOOM_DATABRICKS_HOSTNAME) {
          return 'Databricks Unity Catalog is not configured — set LOOM_DATABRICKS_HOSTNAME (or LOOM_UC_BACKEND=oss + LOOM_UNITY_URL for the no-capacity OSS path).';
        }
        return null;
      } catch (e: any) {
        return `Unity Catalog client unavailable: ${String(e?.message || e).slice(0, 120)}`;
      }
    }
    case 'purview': {
      try {
        const { isPurviewConfigured } = await import('@/lib/azure/purview-client');
        return isPurviewConfigured() ? null : 'Microsoft Purview is not configured — set LOOM_PURVIEW_ACCOUNT to apply classifications/markings.';
      } catch (e: any) {
        return `Purview client unavailable: ${String(e?.message || e).slice(0, 120)}`;
      }
    }
    case 'trino': {
      try {
        const { trinoConfigGate, isTrinoSealed } = await import('@/lib/azure/trino-client');
        const g = trinoConfigGate();
        if (g) {
          return 'The Federated SQL (Trino) engine is not present in this environment (LOOM_TRINO_URL is unset), '
            + 'so engine-level rules have nothing to enforce them. It is DEFAULT-ON — re-run the admin-plane '
            + 'deployment, which stands up data-plane/loom-trino-aca.bicep and wires this var.';
        }
        if (isTrinoSealed()) {
          return 'The Trino engine is deployed SEALED (JWT audience pinned to the sentinel), so it accepts no '
            + 'caller and no query can be governed. Run the sign-in bootstrap so an Entra app registration '
            + 'exists, then redeploy with LOOM_MSAL_CLIENT_ID set. Rules still compile and publish.';
        }
        return null;
      } catch (e: any) {
        return `Trino client unavailable: ${String(e?.message || e).slice(0, 120)}`;
      }
    }
    default:
      return null;
  }
}

// ── Live-state reads (real where cheap; else the prior snapshot) ──────────────
async function readLiveKeys(artifact: CompiledArtifact, priorOps: CompiledOp[], opts: ReconcileOptions): Promise<Set<string>> {
  const keys = new Set(priorOps.map((o) => o.key));

  if (artifact.backend === 'adx') {
    // Real read: database principals. Replace all `adx:add:*` keys with reality.
    const dbs = new Set(
      [...artifact.ops, ...priorOps].filter((o) => o.kind === 'principal').map((o) => o.target),
    );
    for (const k of [...keys]) if (k.startsWith('adx:add:')) keys.delete(k);
    if (dbs.size) {
      const { showDatabasePrincipals } = await import('@/lib/azure/kusto-client');
      for (const db of dbs) {
        const rows = await showDatabasePrincipals(db).catch(() => [] as Array<{ role: string; objectId: string }>);
        for (const r of rows) {
          if (r.objectId) keys.add(`adx:add:${db}:${r.role}:${r.objectId}`);
        }
      }
    }
  } else if (artifact.backend === 'synapse') {
    // Real read: RLS policies. Replace `synapse:rls:*` keys with reality.
    const rlsOps = [...artifact.ops, ...priorOps].filter((o) => o.kind === 'rls');
    if (rlsOps.length) {
      for (const k of [...keys]) if (k.startsWith('synapse:rls:')) keys.delete(k);
      try {
        const { dedicatedTargetResolved, listRlsPolicies } = await import('@/lib/azure/synapse-sql-client').then(
          async (sql) => ({ dedicatedTargetResolved: sql.dedicatedTargetResolved, listRlsPolicies: (await import('@/lib/azure/synapse-permissions-client')).listRlsPolicies }),
        );
        const target = await dedicatedTargetResolved(opts.tenantId);
        const live = await listRlsPolicies(target).catch(() => [] as Array<{ policyName: string }>);
        const liveNames = new Set(live.map((p) => p.policyName));
        // A desired/prior rls op is live iff its policy name is present.
        for (const op of rlsOps) {
          const m = /^synapse:rls:(.+):(.+)$/.exec(op.key);
          if (!m) continue;
          const name = synapseRlsPolicyName(op);
          if (name && liveNames.has(name)) keys.add(op.key);
        }
      } catch {
        // Fall back to prior belief for RLS keys.
        for (const op of rlsOps) keys.add(op.key);
      }
    }
  }
  // unity-catalog / purview: prior-snapshot belief (grants/classifications are
  // idempotent; policy-driven deltas still converge). Real UC/Purview drift
  // reads are a follow-up (documented in the parity doc).
  return keys;
}

/** Recompute the Synapse RLS policy name for a compiled rls op (matches synapse.ts). */
function synapseRlsPolicyName(op: CompiledOp): string | null {
  // key: synapse:rls:<schema.table>:<stmtId>
  const m = /^synapse:rls:([^:]+):(.+)$/.exec(op.key);
  if (!m) return null;
  const { schema, table } = splitSchemaTable(m[1]);
  return rowPolicyNames('pc', schema, table, [m[2]]).polName;
}

// ── Backend apply/revoke runners (real calls, lazy Azure imports) ─────────────
interface Runner {
  apply(op: CompiledOp, opts: ReconcileOptions): Promise<void>;
  revoke(op: CompiledOp, opts: ReconcileOptions): Promise<void>;
}

function backendRunner(backend: PolicyBackend): Runner {
  switch (backend) {
    case 'synapse':
      return synapseRunner();
    case 'unity-catalog':
      return unityRunner();
    case 'adx':
      return adxRunner();
    case 'purview':
      return purviewRunner();
    default:
      return {
        async apply() {
          /* handled elsewhere */
        },
        async revoke() {
          /* handled elsewhere */
        },
      };
  }
}

function synapseRunner(): Runner {
  const exec = async (sql: string, tenantId: string) => {
    const { dedicatedTargetResolved, executeQuery } = await import('@/lib/azure/synapse-sql-client');
    const target = await dedicatedTargetResolved(tenantId);
    for (const batch of sql.split(SQL_BATCH_SEP)) {
      const t = batch.trim();
      if (t) await executeQuery(target, t);
    }
  };
  return {
    apply: (op, opts) => exec(op.statement, opts.tenantId),
    revoke: (op, opts) => (op.undo ? exec(op.undo, opts.tenantId) : Promise.resolve()),
  };
}

function adxRunner(): Runner {
  const dbOf = (op: CompiledOp) => (op.target.includes('/') ? op.target.split('/')[0] : op.target);
  const exec = async (op: CompiledOp, statement: string) => {
    const { executeMgmtCommand } = await import('@/lib/azure/kusto-client');
    await executeMgmtCommand(dbOf(op), statement);
  };
  return {
    apply: (op) => exec(op, op.statement),
    revoke: (op) => (op.undo ? exec(op, op.undo) : Promise.resolve()),
  };
}

function unityRunner(): Runner {
  const runSql = async (sql: string) => {
    const { listWarehouses, executeStatement } = await import('@/lib/azure/databricks-client');
    const whs = await listWarehouses();
    const wh = whs.find((w: any) => String(w.state).toUpperCase() === 'RUNNING') || whs[0];
    if (!wh) throw new Error('no Databricks SQL warehouse available to execute the grant');
    for (const s of sql.split(UC_STMT_SEP)) {
      const t = s.trim();
      if (t) await executeStatement(wh.id, t);
    }
  };
  const runRest = async (op: CompiledOp, remove: boolean) => {
    if (!op.rest) throw new Error('OSS Unity Catalog cannot apply a row filter / column mask (no policy surface) — enforce at the serving engine.');
    const { resolveWorkspaceHostnames } = await import('@/lib/azure/unity-catalog-client');
    const { updatePermissions } = await import('@/lib/azure/unity-catalog-client');
    const hosts = await resolveWorkspaceHostnames();
    const host = hosts[0];
    const changes = remove
      ? { remove: [{ principal: op.rest.principal, privileges: op.rest.remove || op.rest.add || [] }] }
      : { add: [{ principal: op.rest.principal, privileges: op.rest.add || [] }] };
    await updatePermissions(host, op.rest.securableType as any, op.rest.securableName, changes as any);
  };
  const isOss = async () => {
    try {
      const { isOssUc } = await import('@/lib/azure/uc-backend');
      return isOssUc();
    } catch {
      return false;
    }
  };
  return {
    apply: async (op) => ((await isOss()) ? runRest(op, false) : runSql(op.statement)),
    revoke: async (op) => {
      if (await isOss()) return runRest(op, true);
      if (op.undo) return runSql(op.undo);
    },
  };
}

function purviewRunner(): Runner {
  const parse = (statement: string) => {
    const m = /CLASSIFICATION\s+("(?:[^"\\]|\\.)*")\s+TO\s+ASSET\s+("(?:[^"\\]|\\.)*")/.exec(statement);
    if (!m) return null;
    return { marking: JSON.parse(m[1]) as string, asset: JSON.parse(m[2]) as string };
  };
  const resolveGuid = async (asset: string): Promise<string | null> => {
    const { searchPurview } = await import('@/lib/azure/purview-client');
    const hits = await searchPurview(asset, 5).catch(() => [] as Array<{ id?: string; qualifiedName?: string; name?: string }>);
    const exact = hits.find((h) => h.qualifiedName === asset || h.name === asset) || hits[0];
    return exact?.id || null;
  };
  return {
    apply: async (op) => {
      const p = parse(op.statement);
      if (!p) return;
      const guid = await resolveGuid(p.asset);
      if (!guid) throw new Error(`asset "${p.asset}" not found in the Purview Data Map`);
      const { addAssetClassification } = await import('@/lib/azure/purview-client');
      await addAssetClassification(guid, [p.marking]);
    },
    revoke: async (op) => {
      // Best-effort: classification removal is optional (leaving a marking is
      // safe). Skipped when the client has no removal path.
      const p = parse(op.statement);
      if (!p) return;
      try {
        const mod: any = await import('@/lib/azure/purview-client');
        if (typeof mod.removeAssetClassification === 'function') {
          const guid = await resolveGuid(p.asset);
          if (guid) await mod.removeAssetClassification(guid, p.marking);
        }
      } catch {
        /* leaving a marking is safe */
      }
    },
  };
}

// ── Snapshot + audit persistence ──────────────────────────────────────────────
async function loadSnapshot(tenantId: string): Promise<PolicyCodeSnapshotDoc | null> {
  try {
    const { tenantSettingsContainer } = await import('@/lib/azure/cosmos-client');
    const c = await tenantSettingsContainer();
    const { resource } = await c.item(snapshotId(tenantId), tenantId).read<PolicyCodeSnapshotDoc>();
    return resource ?? null;
  } catch (e: any) {
    if (e?.code === 404) return null;
    return null;
  }
}

async function saveSnapshot(
  tenantId: string,
  applied: Partial<Record<PolicyBackend, CompiledOp[]>>,
  lastReceipt: PolicyReconcileReceipt,
): Promise<void> {
  try {
    const { tenantSettingsContainer } = await import('@/lib/azure/cosmos-client');
    const c = await tenantSettingsContainer();
    const doc: PolicyCodeSnapshotDoc = {
      id: snapshotId(tenantId),
      tenantId,
      kind: 'policy-code-state',
      applied,
      lastReceipt,
      updatedAt: new Date().toISOString(),
    };
    await c.items.upsert(doc);
  } catch {
    /* snapshot is best-effort — reconcile is still idempotent without it */
  }
}

async function writeAudit(opts: ReconcileOptions, result: PolicyReconcileReceipt): Promise<void> {
  try {
    const { auditLogContainer } = await import('@/lib/azure/cosmos-client');
    const aud = await auditLogContainer();
    await aud.items.upsert({
      id: `policy-code-reconcile:${opts.tenantId}:${result.at}`,
      itemId: opts.tenantId,
      tenantId: opts.tenantId,
      kind: 'policy-code-reconcile',
      by: opts.updatedBy,
      ...result,
    });
  } catch {
    /* audit best-effort */
  }
}
