/**
 * Plan engine - design note and `plan()` (W2-1, ADR-002 / ADR-003; design lineage Mosaic ADR 0010/0011/0017/0024, MIT).
 *
 * MODULE CONTRACT
 *   plan.ts      plan(input) -> { steps, warnings, digest }          PURE; createPlan(deps, req) reads + stores
 *   digest.ts    planDigest(...)                                      SHA-256 of facets + environment fingerprint + applied version
 *   apply.ts     apply(deps, req) -> ApplyOutcome                     the only code that writes a gateway
 *   rollback.ts  rollback(deps, ...) -> RollbackReport                deletes ONLY what a given run created
 *   lease.ts     acquire/renew/release the per-gateway write lock
 *   recovery.ts  recoverInterruptedRun(...)                           operator-confirmed unlock of an interrupted run
 *   registry.ts  StepRegistry: step types (rank + handler), contributors, policy renderers, ApimClientLike
 *
 * STEP RESULT SHAPE   { stepId, resourceId: "<type>:<name>", outcome: created | found | updated | deleted | skipped | failed, runId }
 *   `created` is the ONLY outcome rollback may delete, and only when `runId` is the run being rolled back.
 *   `found` = existed already (planned noop, or an unchanged owned resource). Never deleted by rollback.
 *
 * ACTIONS (per desired resource, decided from the latest read of the gateway)
 *   missing                                  -> create
 *   exists, owned, content digest differs    -> update        (owned = in priorOwnership; XML-bearing types only)
 *   exists, owned, same / no content digest  -> noop (found)
 *   exists, NOT owned                        -> noop (found) + warning: used as-is, never modified or deleted
 *   absent requested, exists, owned          -> delete
 *   absent requested, exists, not owned      -> noop (found) + warning
 *   Order: non-delete steps by rank ascending; delete steps after, by rank descending. Fragments reference backends,
 *   so backends rank first (Mosaic shipped the reverse once and failed on a real gateway).
 *
 * APPLY (ordered)
 *   1. LOOM_APIPLANE_ENABLED=false -> refused (503 disabled).    2. no plan id -> 409 planRequired.
 *   3. gateway in `observe` -> 409 observeMode; canWrite false -> 403.    4. write lock; held -> 409 locked
 *      (interrupted lease -> 409 locked + interrupted:true, recovery required).
 *   5. DIGEST CHECK: re-read every addressed resource, re-plan from the stored desired state, compare digests;
 *      different -> 409 stalePlan (nothing written).
 *   6. per step: re-read; a `create` whose resource now exists is REFUSED (409 existsRefused), not overwritten;
 *      write (LRO polled inside apim-client); READ BACK after settle delay, twice. A fragment PUT can answer 201 and
 *      then 404 (async drop, W0-RECEIPT section 2), so a write is trusted only when both reads show the expected
 *      resource and content digest.
 *   7. failure -> rollback of this run's creations (reverse order); report what remains. Ownership is MERGED
 *      (prior + created - deleted), never replaced, and returned for the caller to persist on its entity.
 *   Errors are bounded: ApimError -> "APIM <status>: <message cut to 300 chars>", never the response body.
 *
 * MUTATION TABLE (TEST-STRATEGY section 1; each arm is run in a sandbox copy, see the PR)
 *   plan      swap fragment/backend order in sort           -> ordering test RED
 *   plan      treat an existing resource as create          -> found test RED
 *   digest    hash only the step count                      -> facet-change test RED
 *   apply     skip the per-step existence re-read           -> existsRefused test RED
 *   apply     skip the digest re-check                      -> stalePlan test RED
 *   apply     skip the observe-mode refusal                 -> observe test RED
 *   apply     trust the PUT status (no read-back)           -> async-drop tests RED
 *   rollback  delete by name instead of created-by-run      -> ownership test RED
 *   renderer  drop the `-` trace default                    -> renderer test RED
 */
import type { ApiplaneRepo, DesiredResource, PlanDoc, PlanKind, PlanStep } from '../types';
import { planDigest } from './digest';
import { observeResources, type ObservedResource, type StepRegistry } from './registry';

export interface PlanInput {
  gatewayId: string;
  kind: PlanKind;
  /** Publication / deployment id that owns the ownership list. */
  ownerKey: string;
  desired: DesiredResource[];
  /** Latest read of every resource `desired` addresses; key "<type>:<name>". Absent key = not found. */
  observed: Record<string, ObservedResource>;
  priorOwnership: string[];
  environmentFingerprint: string;
  appliedVersion: number;
}

export interface PlanContent {
  steps: PlanStep[];
  warnings: string[];
  digest: string;
}

export const resourceKey = (type: string, name: string): string => `${type}:${name}`;

export function plan(input: PlanInput, registry: StepRegistry): PlanContent {
  const owned = new Set(input.priorOwnership);
  const seen = new Set<string>();
  const warnings: string[] = [];
  const steps: PlanStep[] = [];

  for (const d of input.desired) {
    const key = resourceKey(d.resourceType, d.name);
    if (seen.has(key)) throw new Error(`The plan addresses ${key} twice`);
    seen.add(key);
    registry.rankOf(d.resourceType); // unknown type throws before anything is planned
    const obs = input.observed[key];
    const exists = !!obs?.exists;
    const isOwned = owned.has(key);
    const step = (action: PlanStep['action'], found: boolean, extra: string[] = []): PlanStep => ({
      id: key,
      resourceType: d.resourceType,
      name: d.name,
      action,
      found,
      facets: d.facets,
      displayName: d.displayName,
      payload: d.payload,
      warnings: [...(d.warnings ?? []), ...extra],
    });
    const foreign = (verb: string) => `${key} already exists and is not owned by this plane; it is used as-is and never ${verb}.`;

    if ((d.mode ?? 'present') === 'absent') {
      if (exists && isOwned) steps.push(step('delete', true));
      else if (exists) steps.push(step('noop', true, [foreign('deleted')]));
      else steps.push(step('noop', false));
      continue;
    }
    if (!exists) { steps.push(step('create', false)); continue; }
    const want = d.facets['contentSha256'];
    const differs = typeof want === 'string' && obs?.contentSha256 !== want;
    if (isOwned && differs) steps.push(step('update', true));
    else if (!isOwned && differs) steps.push(step('noop', true, [foreign('modified')]));
    else steps.push(step('noop', true, isOwned ? [] : [foreign('modified or deleted')]));
  }

  const rank = (s: PlanStep) => registry.rankOf(s.resourceType);
  const forward = steps.filter((s) => s.action !== 'delete').sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const deletes = steps.filter((s) => s.action === 'delete').sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name));
  const ordered = [...forward, ...deletes];
  for (const s of ordered) for (const w of s.warnings ?? []) warnings.push(w);

  const digest = planDigest({
    gatewayId: input.gatewayId,
    kind: input.kind,
    ownerKey: input.ownerKey,
    steps: ordered,
    environmentFingerprint: input.environmentFingerprint,
    appliedVersion: input.appliedVersion,
  });
  return { steps: ordered, warnings, digest };
}

export interface CreatePlanRequest {
  tenantId: string;
  gatewayId: string;
  kind: PlanKind;
  ownerKey: string;
  desired: DesiredResource[];
  priorOwnership: string[];
  environmentFingerprint: string;
  appliedVersion: number;
  actor: string;
}

export interface CreatePlanDeps {
  repo: ApiplaneRepo<PlanDoc>;
  registry: StepRegistry;
  client: import('./registry').ApimClientLike;
  now: () => number;
  newId: () => string;
}

const PLAN_DOC_TYPE: Record<PlanKind, PlanDoc['docType']> = {
  publish: 'publishPlan',
  unpublish: 'unpublishPlan',
  deployment: 'deploymentPlan',
};

/** Read the gateway, run plan(), store the result. Writes nothing to Azure. */
export async function createPlan(deps: CreatePlanDeps, req: CreatePlanRequest): Promise<PlanDoc> {
  const observed = await observeResources(deps.client, deps.registry, req.desired);
  const content = plan({ ...req, observed }, deps.registry);
  const doc: PlanDoc = {
    id: `plan-${deps.newId()}`,
    tenantId: req.tenantId,
    docType: PLAN_DOC_TYPE[req.kind],
    kind: req.kind,
    gatewayId: req.gatewayId,
    ownerKey: req.ownerKey,
    steps: content.steps,
    desired: req.desired,
    priorOwnership: req.priorOwnership,
    environmentFingerprint: req.environmentFingerprint,
    appliedVersion: req.appliedVersion,
    digest: content.digest,
    warnings: content.warnings,
    status: 'planned',
    createdAt: new Date(deps.now()).toISOString(),
    createdBy: req.actor,
  };
  await deps.repo.upsert(doc);
  return doc;
}
