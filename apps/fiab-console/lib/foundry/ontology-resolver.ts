/**
 * Ontology-Over-Everything (WS-6 / BTB-1) — the resolver service.
 *
 * Given an `OntologyBinding`, resolve the bound source's rows as TYPED INSTANCES
 * of the ontology object type — the substrate join. This is the I/O half of the
 * feature (the pure mapping + query builders live in ontology-binding.ts). Every
 * read hits a REAL Azure backend (no mocks, no `return []`); an unconfigured
 * backend returns an honest `{ gated, code, hint }` naming the exact env var to
 * set (per .claude/rules/no-vaporware.md).
 *
 * Wired source kinds → backend:
 *   - lakehouse-table  → Synapse Serverless SQL over Delta   (executeQuery)
 *   - warehouse-table  → Synapse Dedicated SQL pool          (executeQuery)
 *   - kql              → Azure Data Explorer (ADX)           (kustoExecute)
 *   - semantic-measure → Azure-native DAX (loom-native/AAS)  (evalDax)
 *   - shortcut         → WS-3.2 zero-copy engineObject (Synapse Serverless view /
 *                        Databricks UC table) resolved from the lakehouse-shortcuts
 *                        registry
 *   - azure-sql        → honest-gated this slice (named)
 *
 * The acceptance vertical: a lakehouse table, a KQL stream, and a semantic
 * measure all resolve as typed instances of ONE ontology object type via
 * resolveBindingInstances; resolveOntologyObjectInstances merges bindings from
 * MANY items onto one object type; resolveOntologyObjectForGrounding is the seam
 * the copilot/data-agent grounds through (object → bound sources → query → rows).
 *
 * Azure-native + sovereign (Synapse/ADX/AAS/AGE/UC) — no Fabric, no Power BI.
 */
import { contextlessDatabaseRefusal } from '@/lib/azure/kql-workspace-db';
import type { OntoObjectType } from '@/lib/editors/ontology-model';
import { objectTypeByName, objectTypeNames } from '@/lib/editors/ontology-model';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { resolveWorkspaceAccessByOid } from '@/lib/auth/workspace-access';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  serverlessTarget, dedicatedTarget, executeQuery as synapseExecute,
} from '@/lib/azure/synapse-sql-client';
import {
  executeQuery as kustoExecute, defaultDatabase, kustoConfigGate,
} from '@/lib/azure/kusto-client';
import { evalDax, TabularError } from '@/lib/azure/tabular-eval-client';
import { getShortcut } from '@/lib/azure/lakehouse-shortcuts';
// #3959 — the ONE definition of the shortcut engine-object name-space policy.
// Imported, never re-implemented: a second predicate would drift from the mints.
import { isMintedEngineObject, EngineObjectNamespaceError } from '@/lib/azure/shortcut-engines';
import {
  type OntologyBinding, type OntologyBindingSourceKind, type ResolvedInstance,
  type SourceRows, normalizeOntologyBinding, mapRowsToInstances,
  buildSqlSelect, buildKql, buildDax, clampTop, sourceKindLabel,
  ontologySqlRefViolation,
} from './ontology-binding';
import {
  LIVE, isLive, resolveTimeTravel, backendForOntologySourceKind,
  type AsOfSpec, type TimeTravelResolution,
} from '@/lib/time-machine/time-machine';

/** An honest-gate outcome — the resolver ran, but a backend/config is missing. */
export interface ResolveGate {
  gated: true;
  code: string;
  hint: string;
  sourceKind: OntologyBindingSourceKind;
}

/** A successful resolution — typed instances from one bound source. */
export interface ResolveSuccess {
  gated: false;
  instances: ResolvedInstance[];
  rowCount: number;
  executedQuery: string;
  sourceKind: OntologyBindingSourceKind;
}

export type ResolveOutcome = ResolveSuccess | ResolveGate;

function gate(sourceKind: OntologyBindingSourceKind, code: string, hint: string): ResolveGate {
  return { gated: true, code, hint, sourceKind };
}

/** Human phrase for an asOf spec used in honest-gate messages. */
function asOfDesc(asOf: AsOfSpec): string {
  if (asOf.kind === 'version') return `Delta version ${asOf.version}`;
  if (asOf.kind === 'timestamp') return asOf.iso;
  return 'the requested time';
}

// ===========================================================================
// #4219 — AUTHORIZING THE TWO SQL SINKS
//
// `case 'shortcut'` refuses an engine object outside the name-space Loom mints
// into (`isMintedEngineObject`, #3959). `case 'lakehouse-table'` and
// `case 'warehouse-table'` reach the SAME `buildSqlSelect` → `synapseExecute`
// sink and had NO equivalent check: the only validation on `binding.source.ref`
// was `SQL_REF_RE`, a shape regex that `master.sys.sql_logins` satisfies
// character for character. The Console UAMI is a Synapse SQL admin, so the
// engine served whatever the ref named.
//
// WHAT LANDED: the NAME-SPACE half — `ontologySqlRefViolation` (pure, in
// ontology-binding.ts). Every ref that reaches `buildSqlSelect` now carries an
// EXPLICIT schema, that schema is not engine metadata (`sys`,
// `INFORMATION_SCHEMA`, `guest`, the nine fixed-role schemas), and a 3-part ref
// names no database other than the one the binding declares. That refuses the
// read the issue names — `master.sys.sql_logins`, and its bare `sys.`, cased
// and bracketed spellings — before a query is built.
//
// THE ONE-PART HOLE, AND WHY THE FIX IS A SHAPE. The first cut put the schema
// test behind `parts.length >= 2`, so an unqualified ref got no schema test at
// all. Independent review measured four spellings reaching this sink with
// `gated=false`, one `synapseExecute` call each, `db = master`; re-measuring
// before the fix with six more the first author never tried found all ten
// reached it: `syslogins`, `sysobjects`, `sysdatabases`, `sysusers`,
// `sysaltfiles`, `spt_values`, `MSreplication_options`, `[syslogins]`,
// `[[sysobjects]]`, `sys`. Two of those do not begin with `sys`, so the obvious
// narrow fix (refuse names starting with `sys`) would have closed eight of ten
// and read as a closed class — the failure mode this repo keeps re-finding. The
// rule that landed instead is a SHAPE: a ref with no schema in it is a ref
// whose schema the SERVER picks, which this pure function cannot see and
// therefore cannot judge, so it FAILS CLOSED regardless of the name. Measured
// after: all ten `gated=true`, zero `synapseExecute` calls. Still no Synapse
// endpoint was reached, so nothing here claims what the engine would have done
// with those strings — only that they no longer reach it.
//
// WHAT THE DATABASE HALF ACTUALLY BINDS, SINCE "cross-database" OVERSTATES IT.
// `ownDatabase` for `case 'lakehouse-table'` is `binding.source.database` — a
// caller-supplied string off the request (`normalizeOntologyBinding`) — and it
// is the SAME value passed to `serverlessTarget(lhDb)`. So on that sink the
// 3-part test enforces internal consistency between `ref` and `database`, not
// isolation: a caller who wants another database declares it. Only
// `case 'warehouse-table'` gets a real restriction, because `dedicatedTarget()`
// ignores the binding and reads `LOOM_SYNAPSE_DEDICATED_POOL`. Both halves are
// pinned in `ontology-resolver-sql-sink-authz.test.ts` so the asymmetry cannot
// be described away.
//
// WHAT DID NOT LAND, STATED PLAINLY RATHER THAN IMPLIED AWAY: the LIVE half —
// "is this ref actually one of the objects the binding's catalog EXPOSES?",
// enumerated via `scanLakehouseTables()` / `listTables()`. It was written and
// then removed, because it changes the resolver's contract for every existing
// caller: `lib/foundry/__tests__/ontology-resolver.test.ts` resolves
// `dbo.Customer` and `dbo.Cust` with no catalog mocked, so enumeration turned
// four of its cases red and made the warehouse case attempt a real network
// call. Teaching that spec the two new mocks is the right change and it is
// outside this change's file ownership, so the enumeration half is DEFERRED,
// not silently dropped.
//
// SO BE PRECISE ABOUT WHAT IS AND IS NOT TRUE NOW. CLOSED: the engine-metadata
// class, for every ref shape this sink accepts — qualified, bracketed, cased,
// and unqualified — and the cross-database class on the DEDICATED sink. NOT
// CLOSED: a ref naming a real user table in the binding's own database that the
// caller was never meant to read is STILL resolved, and on the Serverless sink
// the binding's own database is caller-declared, so it is not an isolation
// boundary. Anything more would be a claim this code does not support.
// ===========================================================================

/**
 * Refuse a SQL ontology binding's ref on the NAME-SPACE policy, or return null
 * to let it proceed to `buildSqlSelect`.
 */
function sqlRefGate(
  kind: OntologyBindingSourceKind,
  ref: string,
  ownDatabase: string | undefined,
): ResolveGate | null {
  const shape = ontologySqlRefViolation(ref, ownDatabase);
  if (!shape) return null;
  return gate(kind, 'ontology_sql_ref_namespace', shape);
}

/**
 * Resolve ONE binding to typed instances of its object type against the real
 * backend for its source kind. `ot` is the object type's effective schema (for
 * the column→property coercion); `opts.tenantId` (the caller oid) is required for
 * the owner-scoped semantic-measure (DAX) path.
 */
export async function resolveBindingInstances(
  binding: OntologyBinding,
  ot: OntoObjectType | null,
  opts: { top?: number; tenantId?: string; asOf?: AsOfSpec } = {},
): Promise<ResolveOutcome> {
  const top = clampTop(opts.top);
  const { kind } = binding.source;
  const asOf = opts.asOf ?? LIVE;

  // WS-10.3 Time-Machine: resolve the ONE asOf to this source's backend clause.
  // A live/no-op resolution keeps every query byte-identical; a non-live asOf on
  // a backend without inline time-travel (Serverless Delta snapshot / DAX) is an
  // HONEST GATE naming the as-of-capable backend (no silently-live "as of T").
  const tt: TimeTravelResolution = resolveTimeTravel(backendForOntologySourceKind(kind), asOf);
  if (!isLive(asOf) && !tt.supported) {
    return gate(kind, tt.code, `${sourceKindLabel(kind)} cannot be queried as of ${asOfDesc(asOf)}: ${tt.reason}`);
  }

  try {
    switch (kind) {
      case 'lakehouse-table': {
        if (!process.env.LOOM_SYNAPSE_WORKSPACE) {
          return gate(kind, 'serverless_not_configured',
            'Lakehouse-table resolution reads Delta via the Synapse Serverless SQL endpoint. Set ' +
            'LOOM_SYNAPSE_WORKSPACE (its -ondemand endpoint) and grant the Console UAMI Storage Blob Data Reader.');
        }
        const lhDb = binding.source.database || 'master';
        const refused = sqlRefGate(kind, binding.source.ref, lhDb);
        if (refused) return refused;
        const sql = buildSqlSelect(binding.source.ref, top, tt);
        const res = await synapseExecute(serverlessTarget(lhDb), sql);
        return ok(binding, ot, res, sql, kind);
      }
      case 'warehouse-table': {
        if (!process.env.LOOM_SYNAPSE_WORKSPACE || !process.env.LOOM_SYNAPSE_DEDICATED_POOL) {
          return gate(kind, 'warehouse_not_configured',
            'Warehouse-table resolution reads the Synapse Dedicated SQL pool. Set LOOM_SYNAPSE_WORKSPACE + ' +
            'LOOM_SYNAPSE_DEDICATED_POOL and grant the Console UAMI db_datareader.');
        }
        const refused = sqlRefGate(kind, binding.source.ref, dedicatedTarget().database);
        if (refused) return refused;
        const sql = buildSqlSelect(binding.source.ref, top, tt);
        const res = await synapseExecute(dedicatedTarget(), sql);
        return ok(binding, ot, res, sql, kind);
      }
      case 'kql': {
        const kgate = kustoConfigGate();
        if (kgate) {
          return gate(kind, 'adx_not_configured',
            `KQL-stream resolution reads Azure Data Explorer. Set ${kgate.missing} and grant the Console UAMI ` +
            'AllDatabasesViewer on the ADX cluster.');
        }
        const db = binding.source.database || defaultDatabase();
        // #5614g: no workspace context, so no workspace or platform database is queried.
        const refusedDb = contextlessDatabaseRefusal(db);
        if (refusedDb) return gate(kind, 'database_not_resolvable', refusedDb);
        const kql = buildKql(binding.source.ref, top, tt);
        const res = await kustoExecute(db, kql);
        return ok(binding, ot, { columns: res.columns, rows: res.rows }, kql, kind);
      }
      case 'semantic-measure': {
        if (!opts.tenantId) {
          return gate(kind, 'no_owner_context',
            'Semantic-measure resolution runs Azure-native DAX owner-scoped; this call lacked the signed-in ' +
            'owner context. Resolve it through an authenticated route (the resolve route / data-agent chat).');
        }
        const modelId = binding.source.sourceItemId || binding.source.ref;
        const dax = buildDax(binding.source.ref, top, binding.source.measure);
        try {
          const res = await evalDax(modelId, dax, opts.tenantId, binding.source.database, true);
          const columns = res.columns;
          const rows = res.rows.map((r) => columns.map((c) => (r as Record<string, unknown>)[c] ?? null));
          return ok(binding, ot, { columns, rows }, dax, kind);
        } catch (e) {
          if (e instanceof TabularError) {
            return gate(kind, 'dax_backend', `Semantic-measure DAX not executed (${e.backend}): ${e.message}`);
          }
          throw e;
        }
      }
      case 'shortcut': {
        // WS-3.2 zero-copy: resolve the engineObject from the registry (or use a
        // literal ref), then SELECT from it on the Synapse Serverless engine.
        let engineObject = binding.source.ref;
        let engine: string | undefined = 'synapse';
        if (binding.source.lakehouseId && binding.source.shortcutId) {
          const sc = await getShortcut(binding.source.lakehouseId, binding.source.shortcutId);
          if (!sc) {
            return gate(kind, 'shortcut_not_found',
              `Shortcut '${binding.source.shortcutId}' was not found in lakehouse '${binding.source.lakehouseId}'. ` +
              'Create the Tables shortcut first (WS-3.2 lakehouse shortcuts).');
          }
          if (!sc.engineObject) {
            return gate(kind, 'shortcut_no_engine',
              `Shortcut '${sc.name}' has no queryable engine object yet (status: ${sc.status}). ` +
              'Only Tables shortcuts registered on a configured engine (Synapse Serverless / Databricks UC) resolve.');
          }
          engineObject = sc.engineObject;
          engine = sc.engine;
        }
        if (engine === 'databricks') {
          return gate(kind, 'shortcut_databricks_unwired',
            'Zero-copy resolution over a Databricks-UC-backed shortcut is not wired this slice; the Synapse ' +
            'Serverless engine (LOOM_SYNAPSE_WORKSPACE) resolves today. Re-create the shortcut on the Synapse engine, ' +
            'or query the UC table via a lakehouse-table binding.');
        }
        if (!process.env.LOOM_SYNAPSE_WORKSPACE) {
          return gate(kind, 'serverless_not_configured',
            'Shortcut resolution queries the Synapse Serverless engine object. Set LOOM_SYNAPSE_WORKSPACE.');
        }
        // ── #3959 — NAME-SPACE, not shape ────────────────────────────────────
        // `engineObject` is either `binding.source.ref` (a caller-authored
        // literal: `ref` is not in SERVER_OWNED_STATE_KEYS and `createOwnedItem`
        // passes `state` through wholesale) or the registry's `sc.engineObject`.
        // `buildSqlSelect` validates it against SQL_REF_RE, which is a SHAPE
        // check — `master.sys.sql_logins` and `finance_db.dbo.payroll` are both
        // well-formed references and both passed. The query runs as the Console
        // UAMI, a Synapse SQL admin, so a shape check bought nothing about WHICH
        // object was read.
        //
        // This is the sink PR #3925 left uncovered: 9 of the 10 sites that reach
        // SQL with an `engineObject` go through `dropShortcutObject` /
        // `testEngineObject` (which assert internally) or the lakehouse-shortcut
        // route's own check. Routed through the SAME predicate — the single
        // definition of the name-space policy — rather than a second shape rule,
        // so a new mint added to SYNAPSE_MINTED_SCHEMAS reaches this sink too.
        //
        // A binding that legitimately names an object OUTSIDE the shortcut
        // name-space is refused here with the predicate's own words. That is the
        // honest outcome, not a silent narrowing: `lakehouse-table` /
        // `warehouse-table` are the binding kinds for objects Loom did not mint,
        // and they take a different branch above.
        if (!isMintedEngineObject(engineObject, engine)) {
          return gate(kind, 'shortcut_engine_object_namespace',
            new EngineObjectNamespaceError(engineObject).message);
        }
        const sql = buildSqlSelect(engineObject, top, tt);
        const res = await synapseExecute(serverlessTarget('master'), sql);
        return ok(binding, ot, res, sql, kind);
      }
      case 'azure-sql':
        return gate(kind, 'azure_sql_unwired',
          'Azure SQL Database resolution is not wired this slice. Bind the table via a lakehouse-table (Synapse ' +
          'Serverless) or warehouse-table (Synapse Dedicated) source instead — both resolve today.');
      default:
        return gate(kind, 'unknown_kind', `Unknown ontology binding source kind '${kind}'.`);
    }
  } catch (e) {
    // A real backend error (not a documented gate) — surface a sanitized gate so
    // the caller sees an actionable message without leaking driver internals.
    const msg = e instanceof Error ? e.message : String(e);
    return gate(kind, 'resolve_failed',
      `${sourceKindLabel(kind)} resolution failed: ${msg.replace(/\s+/g, ' ').slice(0, 300)}`);
  }
}

function ok(
  binding: OntologyBinding,
  ot: OntoObjectType | null,
  res: SourceRows,
  executedQuery: string,
  sourceKind: OntologyBindingSourceKind,
): ResolveSuccess {
  const instances = mapRowsToInstances(binding, ot, res);
  return { gated: false, instances, rowCount: instances.length, executedQuery, sourceKind };
}

// ============================================================
// Multi-source resolution onto ONE object type
// ============================================================

/** Per-source resolution result for the resolve route + grounding. */
export interface ResolvedSourceResult {
  /** The bound item id (or 'ontology-datasource' for the ontology's own binding). */
  itemId: string;
  itemName?: string;
  sourceKind: OntologyBindingSourceKind;
  resolved: boolean;
  rowCount: number;
  /** Present when resolved. */
  instances?: ResolvedInstance[];
  /** Present when the source honest-gated. */
  gate?: { code: string; hint: string };
}

/**
 * Resolve MANY bindings (from many items) onto ONE object type and return each
 * source's result plus a merged instance list — the acceptance shape: a
 * lakehouse table, a KQL stream, and a semantic measure all resolve as typed
 * instances of one object. Bindings for OTHER object types are ignored.
 */
export async function resolveOntologyObjectInstances(
  bindings: Array<{ itemId: string; itemName?: string; binding: OntologyBinding }>,
  objectType: string,
  ot: OntoObjectType | null,
  opts: { top?: number; tenantId?: string; asOf?: AsOfSpec } = {},
): Promise<{ sources: ResolvedSourceResult[]; instances: ResolvedInstance[] }> {
  const sources: ResolvedSourceResult[] = [];
  const merged: ResolvedInstance[] = [];
  for (const { itemId, itemName, binding } of bindings) {
    if (binding.objectType !== objectType) continue;
    const outcome = await resolveBindingInstances(binding, ot, opts);
    if (outcome.gated) {
      sources.push({ itemId, itemName, sourceKind: outcome.sourceKind, resolved: false, rowCount: 0, gate: { code: outcome.code, hint: outcome.hint } });
    } else {
      sources.push({ itemId, itemName, sourceKind: outcome.sourceKind, resolved: true, rowCount: outcome.rowCount, instances: outcome.instances });
      merged.push(...outcome.instances);
    }
  }
  return { sources, instances: merged };
}

// ============================================================
// Discovery — which items bind to an ontology object type
// ============================================================

/**
 * All items in the ontology's workspace whose `state.ontologyBinding` targets
 * this ontology, PLUS the ontology's own per-object-type datasource (surfaced as
 * a virtual binding). Read-only, tenant-scoped. Returns [] when the caller can't
 * see the ontology's workspace.
 */
export async function discoverOntologyBindings(
  ontology: WorkspaceItem,
): Promise<Array<{ itemId: string; itemName?: string; binding: OntologyBinding }>> {
  const out: Array<{ itemId: string; itemName?: string; binding: OntologyBinding }> = [];
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>(
      {
        query: 'SELECT * FROM c WHERE c.workspaceId = @w AND IS_DEFINED(c.state.ontologyBinding) AND c.state.ontologyBinding.ontologyId = @oid',
        parameters: [
          { name: '@w', value: ontology.workspaceId },
          { name: '@oid', value: ontology.id },
        ],
      },
      { partitionKey: ontology.workspaceId },
    )
    .fetchAll();
  for (const it of resources) {
    const binding = normalizeOntologyBinding((it.state as Record<string, unknown> | undefined)?.ontologyBinding);
    if (binding) out.push({ itemId: it.id, itemName: it.displayName, binding });
  }
  return out;
}

// ============================================================
// Copilot / data-agent grounding seam
// ============================================================

/**
 * Ground a copilot / data-agent turn THROUGH the ontology graph: resolve an
 * ontology object type to its bound sources, query them, and return the typed
 * instances as a flat tabular result the model re-prompts over. This is what
 * "a copilot query grounds through the ontology" means — the model reasons over
 * typed object instances, not raw tables.
 *
 * `tenantId` is the caller oid; the ontology is loaded owner/ACL-scoped (a caller
 * who can't see it gets an honest gate, never another tenant's data).
 */
export async function resolveOntologyObjectForGrounding(
  ontologyId: string,
  objectType: string,
  tenantId: string,
  top = 25,
  asOf: AsOfSpec = LIVE,
): Promise<{ columns: string[]; rows: unknown[][]; rowCount: number; sources: ResolvedSourceResult[] } | { gate: string }> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.id = @id AND c.itemType = @t',
      parameters: [{ name: '@id', value: ontologyId }, { name: '@t', value: 'ontology' }],
    })
    .fetchAll();
  const ontology = resources[0];
  if (!ontology) return { gate: `Ontology '${ontologyId}' was not found.` };
  const access = await resolveWorkspaceAccessByOid(tenantId, ontology.workspaceId, {
    // #2703 — `tenantId` here is the caller's oid and this seam is reached from
    // a request handler, so the resolver recovers the caller's tid from the
    // ambient session for THIS oid and applies the cross-tenant boundary.
    callerTid: undefined,
  });
  if (!access) return { gate: `You do not have access to ontology '${ontologyId}'.` };

  const state = (ontology.state || {}) as Record<string, unknown>;
  if (!objectTypeNames(state).has(objectType)) {
    return { gate: `'${objectType}' is not a declared object type on this ontology.` };
  }
  const ot = objectTypeByName(state, objectType);
  const bindings = await discoverOntologyBindings(ontology);
  if (bindings.filter((b) => b.binding.objectType === objectType).length === 0) {
    return { gate: `No item binds to the object type '${objectType}' yet — use the "Bind to ontology" Weave on a lakehouse/KQL/semantic-model to make its rows resolve as ${objectType} instances.` };
  }
  const { sources, instances } = await resolveOntologyObjectInstances(bindings, objectType, ot, { top, tenantId, asOf });

  // Flatten typed instances to a stable column set (the declared properties, or
  // the union of resolved property keys when the type declares none).
  const declared = (ot?.properties || []).map((p) => p.apiName);
  const cols = declared.length
    ? ['id', ...declared]
    : ['id', ...Array.from(new Set(instances.flatMap((i) => Object.keys(i.properties))))];
  const rows = instances.map((i) => cols.map((c) => (c === 'id' ? i.id : i.properties[c] ?? null)));
  return { columns: cols, rows, rowCount: instances.length, sources };
}
