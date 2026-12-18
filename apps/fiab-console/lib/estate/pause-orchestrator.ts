/**
 * ESTATE PAUSE / RESUME — the orchestrator (PRP §10b W2).
 *
 * This is the composition layer between W1's safety-critical inventory
 * (`./pause-inventory`) / state model (`./pause-state`) and the ARM actuators
 * that already exist in `lib/azure/*`. It contains NO new pause verb: every
 * mutation is delegated to a client that already ships and is already exercised
 * by an `/api/admin/scaling/*` route.
 *
 * ── WHAT THIS SLICE DOES, AND WHAT IT DELIBERATELY DOES NOT ────────────────
 * IN:  the PAUSE tier only — native pause/stop/suspend. NOTHING is deleted.
 * OUT: HIBERNATE (delete + redeploy), the invariant reconciler, idle
 *      auto-pause, the Gov dispatch path, and fallback-SKU AUTOMATION. Those
 *      are PRP work items W6/W7/W8; this file surfaces the declared fallback
 *      (R-CAP-1/3) but never applies it on its own.
 *
 * ── WHY EVERYTHING IS INJECTED ─────────────────────────────────────────────
 * The pure half (`planPause`, `startPause`, `pollPause`, `startResume`,
 * `pollResume`) takes an `EstateActuator` and never imports an Azure client at
 * module scope. That is what makes the scope-safety rules TESTABLE: a unit test
 * hands in an actuator that records what it was asked to touch, and the test
 * asserts a non-Loom resource never appears in that recording. A module that
 * reached for `armPost` directly could only be tested by mocking the network.
 *
 * `createArmActuator()` is the real one. It `await import`s its clients lazily
 * so this module stays import-light for the pure tests.
 *
 * ── FIVE INVARIANTS THIS FILE IS RESPONSIBLE FOR ───────────────────────────
 *
 *  1. R-SCOPE-3, re-verify before acting. `startPause` calls
 *     `reverifyBeforeAct` for EVERY candidate, immediately before the mutation,
 *     and a non-`loom-owned` verdict leaves the resource RUNNING. There is no
 *     branch that acts on a candidate without that call returning `proceed`.
 *
 *  2. No pause without a recorded pre-pause state. If the AUTHORITATIVE ARM
 *     read fails, we do not pause. Pausing something whose prior SKU/power
 *     state we could not record makes resume a guess, and §6 of the PRP is
 *     explicit that the snapshot is the record resume restores from.
 *
 *  3. PAUSED is never claimed on a dispatch. Every pause verb in Azure is a
 *     202 long-running operation, so `startPause` leaves the estate `PAUSING`
 *     and `pollPause` promotes it to `PAUSED` only after a fresh authoritative
 *     ARM read shows every resource stopped. (PRP §3c: Resource Graph is a
 *     replicated index and was MEASURED reporting a Synapse pool `Online` after
 *     a pause had already succeeded — so state comes from ARM, and only ARM.)
 *
 *  4. RUNNING requires a SERVABLE probe, not a status field. Microsoft's own
 *     docs say a resumed Synapse pool reports `ONLINE` 2-3 minutes before it
 *     can serve a query. `pollResume` therefore downgrades a `confirmed-running`
 *     ARM outcome to `unknown` when the data-plane probe fails, which
 *     `deriveResumeState` turns into RESUME_FAILED. This is the same
 *     recency-vs-serving error as #3676 — the fix is to probe the thing, not to
 *     trust the field that describes it.
 *
 *  5. The console cannot pause itself out of existence: every Container App
 *     passes `containerAppPauseGuard` (see ./pause-guards) at plan time and in
 *     `startPause`, failing safe. No-op stops come back as `noop` -> `no-op`.
 */

import {
  assertTransition,
  armPowerReading,
  capturePrePauseState,
  confirmResume,
  deriveResumeState,
  isPausedState,
  isRunningState,
  newPauseSnapshot,
  type ArmPowerReading,
  type EstatePauseSnapshot,
  type EstatePauseState,
  type PauseFailure,
  type EstatePowerState,
  type EstateSkuSnapshot,
  type PausedResourceSnapshot,
  type ResumeHold,
  type ResumeOutcome,
} from './pause-state';
import {
  buildPauseInventory,
  dryRunPause,
  reverifyBeforeAct,
  LOOM_ESTATE_TAG_KEY,
  LOOM_ITEM_TAG_KEY,
  type DeployManifest,
  type DiscoveredResource,
  type DryRunResult,
  type PauseCandidate,
  type PauseInventory,
  type PauseScope,
} from './pause-inventory';
import { isStillStopped, mergeCarriedChildren } from './pause-carry-forward';
import { acaStateSuffix, type AcaFacts } from './pause-aca-stop';
import { assertNoFalseGreen } from './capacity-preflight';
import { holdStateForThrottle, throttledDetail, throttleHoldReason } from './pause-throttle';
import { CONSUMPTION_PLAN_REASON, dbActGuard, guardedTierType, isConsumerType, isDbTierType, tierPauseGuard } from './pause-guards';
import { applySetGuards, type OutOfTierRow } from './pause-set-guards';
import { ESTATE_PAUSE_TIER, OUT_OF_TIER_REASONS, TYPICAL_RESUME_SECONDS, orderForResume, resumeRank } from './pause-tier';

// Re-exported with `export ... from` (not `import {X}; export {X}`): istanbul coverage
// instrumentation leaves the latter form undefined at first read (CI shards run with it).
export { ESTATE_PAUSE_TIER, OUT_OF_TIER_REASONS, TYPICAL_RESUME_SECONDS, orderForResume, resumeRank } from './pause-tier';

export { containerAppPauseGuard, aksPauseGuard } from './pause-guards';

// #5099 phase C: the resume path lives in ./pause-resume (file-size ratchet); same public surface.
export {
  applyResumePoll,
  confirmConsumersStopped,
  pollResume,
  startResume,
  type ResumeDispatch,
  type ResumePollResult,
  type ResumeRunResult,
} from './pause-resume';
import { CONSUMER_DRAIN_BUDGET_MS, confirmConsumersStopped } from './pause-resume';
import type {
  ActuatorResult,
  EstateActuator,
  PowerRead,
  ServabilityProbe,
} from './pause-actuator';


// ---------------------------------------------------------------------------
// The injected actuator
//
// The types AND the real ARM implementation now live in `./pause-actuator`
// (extracted 2026-08-23 to get this file back under the 1500-LOC monolith
// ceiling). They are re-exported here verbatim so every existing importer —
// the three BFF routes, and every `vi.mock('.../pause-orchestrator')` in the
// suite — keeps working unchanged.
// ---------------------------------------------------------------------------

export {
  armTypeFromId,
  assertActuationTarget,
  createArmActuator,
  normalizePowerState,
} from './pause-actuator';
export type { ActuatorResult, EstateActuator, PowerRead, ServabilityProbe };


// ---------------------------------------------------------------------------
// Planning — R-SCOPE-4
// ---------------------------------------------------------------------------

export interface EstatePlan {
  inventory: PauseInventory;
  dryRun: DryRunResult;
  /** Loom-owned + pausable, but held out of THIS tier, with the reason. */
  outOfTier: OutOfTierRow[];
  /**
   * THE POPULATION REPORT. What the ownership resolver actually found, and by
   * which evidence.
   *
   * This exists because a guard with a zero population passes silently. The
   * ownership tag `loom-estate-id` that PRP §3b calls the preferred signal is
   * stamped by NOTHING today — a grep of `platform/`, `deploy/`, `.github/` and
   * `scripts/` returns zero occurrences. On a deployment where the tag is absent
   * AND no deploy manifest resolves, `wouldPause` is legitimately EMPTY, and an
   * empty list rendered next to an enabled Pause button is the exact vaporware
   * shape this repo keeps removing.
   *
   * So the population travels with the plan, the UI states it, and
   * `pausable === 0` disables the button and explains itself instead of
   * pretending to be ready.
   */
  population: {
    /** Every resource the resolver was asked about. */
    examined: number;
    /** In-tier, Loom-owned, would be acted on. */
    pausable: number;
    /** How each pausable row's ownership was established. */
    byEvidence: { ownershipTag: number; deployManifest: number };
    /** Tag read failed — left running, and an error worth surfacing. */
    indeterminate: number;
    /** Read fine, positively not Loom's. The blog, Sentinel, Atlas, … */
    notLoomOwned: number;
    /** True when there is genuinely nothing to pause. */
    empty: boolean;
    /**
     * THE TAG CENSUS — the ownership tags counted SEPARATELY.
     *
     * Separately, and never summed into one "tagged" number, because they do
     * not mean the same thing and only ONE of them can decide this question:
     *
     *   loomEstateId  DECIDES. Its VALUE is the estate id, so it can tell this
     *                 estate from another one sharing the subscription. With
     *                 the deploy manifest, it is one of exactly TWO membership
     *                 sources.
     *   loomItemId    NOT a membership source. W1 removed it: it names an ITEM,
     *                 not an ESTATE, so it cannot answer "which estate". Counted
     *                 here only so a resource carrying it is not mistaken for
     *                 untagged. Its two writers stamp `Microsoft.Logic/workflows`
     *                 and `Microsoft.Insights/scheduledQueryRules`, neither of
     *                 which is a pausable type, so removing it cost nothing.
     *   loomManaged   REPORTED, NEVER USED. It is a BOOLEAN. It says "some Loom
     *                 deployment made this" and cannot say WHICH — so a resolver
     *                 keyed to it works fine in a single-estate subscription and
     *                 silently pauses a SIBLING estate's resources in a shared
     *                 one. Measured: 11 files stamp it, including aas-client.ts
     *                 (Analysis Services, ~$1,796/mo). Reaching for it would
     *                 make this feature look alive today and cause exactly the
     *                 cross-estate outage the whole scope design exists to
     *                 prevent. It is counted here so the gap is VISIBLE, and
     *                 there is no code path that consults it. See #3922.
     */
    tagCensus: { loomEstateId: number; loomItemId: number; loomManaged: number; untagged: number };
    /** False when `LOOM_ESTATE_PAUSE_ENABLED` is unset — the surface is inert. */
    armed: boolean;
    /** Present only when NOT armed. Explains the opt-in, verbatim, in the UI. */
    gateReason?: string;
    /** How many resources the deploy env NAMES, whether armed or not. */
    namedByDeploy: number;
    /** Plain-English statement of the above, shown verbatim in the UI. */
    statement: string;
  };
}

/** Observed and reported, never consulted. See `tagCensus`. */
export const LOOM_MANAGED_TAG_KEY = 'loom-managed';

/** Case-insensitive tag presence, as ARM compares tag keys. */
function hasTag(tags: Readonly<Record<string, string>> | null, key: string): boolean {
  if (!tags) return false;
  const wanted = key.toLowerCase();
  return Object.keys(tags).some((k) => k.toLowerCase() === wanted);
}

/**
 * Count the ownership tags across the discovered set, SEPARATELY.
 *
 * A single "tagged: N" would be the defect. Two signals folded into one number
 * is how a resolver ends up with two methods for one decision — the shape this
 * repo has removed repeatedly — and it would hide the fact that the ONLY
 * estate-discriminating tag has zero population while weaker ones do not.
 *
 * Only `loomEstateId` is a membership source here. The other two are counted so
 * the GAP is visible and named, never so a caller can fall back to them.
 */
export function censusTags(discovered: readonly DiscoveredResource[]): {
  loomEstateId: number;
  loomItemId: number;
  loomManaged: number;
  untagged: number;
} {
  let loomEstateId = 0;
  let loomItemId = 0;
  let loomManaged = 0;
  let untagged = 0;
  for (const r of discovered) {
    const estate = hasTag(r.tags, LOOM_ESTATE_TAG_KEY);
    const item = hasTag(r.tags, LOOM_ITEM_TAG_KEY);
    const managed = hasTag(r.tags, LOOM_MANAGED_TAG_KEY);
    if (estate) loomEstateId += 1;
    if (item) loomItemId += 1;
    if (managed) loomManaged += 1;
    if (!estate && !item && !managed) untagged += 1;
  }
  return { loomEstateId, loomItemId, loomManaged, untagged };
}

/**
 * The dry run. Pure: no Azure call, nothing mutated.
 *
 * `buildPauseInventory` does the ownership work (per RESOURCE, never per
 * subscription and never per resource-group name). This function then applies
 * the tier filter and moves anything out-of-tier into its own list so it is
 * still visible in the preview rather than silently dropped.
 */
export function planPause(
  discovered: readonly DiscoveredResource[],
  ctx: {
    scope: PauseScope;
    manifest?: DeployManifest;
    now?: string;
    /** Set when the deploy names resources but `LOOM_ESTATE_PAUSE_ENABLED` is unset. */
    gateReason?: string;
    /** How many resources the deploy env NAMES, armed or not. */
    namedByDeploy?: number;
    /** This process's own Container App name; defaults to CONTAINER_APP_NAME. */
    selfAppName?: string;
    /** Resources held out by an async guard (App Gateway backend read): lower-cased id -> reason. */
    holds?: ReadonlyMap<string, string>;
  },
): EstatePlan {
  const full = buildPauseInventory(discovered, ctx);

  const inTier: PauseCandidate[] = [];
  const outOfTier: EstatePlan['outOfTier'] = [];
  for (const c of full.pausable) {
    const type = c.resource.resourceType.toLowerCase();
    if (ESTATE_PAUSE_TIER.includes(type)) {
      // Container Apps and AKS clusters can host the console: per-resource guard (#5099).
      const guard = tierPauseGuard(c.resource, ctx.selfAppName ?? process.env.CONTAINER_APP_NAME);
      if (!guard.eligible) {
        outOfTier.push({ resourceId: c.resource.resourceId, name: c.resource.name, resourceType: c.resource.resourceType, reason: guard.reason });
        continue;
      }
      inTier.push(c);
      continue;
    }
    outOfTier.push({
      resourceId: c.resource.resourceId,
      name: c.resource.name,
      resourceType: c.resource.resourceType,
      reason:
        OUT_OF_TIER_REASONS[type]
        ?? `${c.resource.name} is Loom-owned and pausable, but ${type} is not in this PAUSE tier.`,
    });
  }

  // #5099 phase B: set-level guards (gateway holds; a database needs its consumers in the set).
  inTier.splice(0, inTier.length, ...applySetGuards(inTier, outOfTier, ctx.holds));
  const inventory: PauseInventory = { ...full, pausable: inTier };
  const dryRun = dryRunPause(inventory);

  const byEvidence = {
    ownershipTag: inTier.filter((c) => c.ownership.source === 'ownership-tag').length,
    deployManifest: inTier.filter((c) => c.ownership.source === 'deploy-manifest').length,
  };
  const indeterminate = full.excluded.filter((e) => e.kind === 'ownership-indeterminate').length;
  const notLoomOwned = full.excluded.filter((e) => e.kind === 'not-loom-owned').length;
  const tagCensus = censusTags(discovered);
  const empty = inTier.length === 0;

  return {
    inventory,
    dryRun,
    outOfTier,
    population: {
      examined: discovered.length,
      pausable: inTier.length,
      byEvidence,
      indeterminate,
      notLoomOwned,
      empty,
      tagCensus,
      armed: !ctx.gateReason,
      ...(ctx.gateReason ? { gateReason: ctx.gateReason } : {}),
      namedByDeploy: ctx.namedByDeploy ?? 0,
      statement: populationStatement({
        examined: discovered.length,
        pausable: inTier.length,
        byEvidence,
        indeterminate,
        notLoomOwned,
        tagCensus,
        outOfTier: outOfTier.length,
        ...(ctx.gateReason ? { gateReason: ctx.gateReason } : {}),
        namedByDeploy: ctx.namedByDeploy ?? 0,
      }),
    },
  };
}

/**
 * The sentence the UI shows above the preview. Written to be USEFUL when the
 * answer is zero, because zero is the answer on an untagged estate and an
 * unexplained empty list is indistinguishable from a broken feature.
 */
function populationStatement(p: {
  examined: number;
  pausable: number;
  byEvidence: { ownershipTag: number; deployManifest: number };
  indeterminate: number;
  notLoomOwned: number;
  tagCensus: { loomEstateId: number; loomItemId: number; loomManaged: number; untagged: number };
  outOfTier: number;
  /** Set when the deploy NAMES resources but the opt-in is unset. */
  gateReason?: string;
  namedByDeploy: number;
}): string {
  const evidence =
    `${p.byEvidence.ownershipTag} by the ${LOOM_ESTATE_TAG_KEY} tag, `
    + `${p.byEvidence.deployManifest} by the deploy manifest`;

  if (p.pausable > 0) {
    return (
      `${p.pausable} of ${p.examined} examined resource(s) would be paused (${evidence}). `
      + `${p.notLoomOwned} are positively not this estate's, ${p.indeterminate} could not be `
      + `established and are left running, and ${p.outOfTier} are held out of this PAUSE tier.`
    );
  }

  // ZERO. The reason matters enormously and there are two DIFFERENT ones. The
  // first version of this function asserted "Neither is stamped by the platform
  // today", which was true of the tag and FALSE of the manifest — the deploy
  // sets every env var the manifest is built from. Stating the wrong reason here
  // is what made the whole PR misreport its own merge risk.
  if (p.gateReason) {
    return (
      `NOTHING would be paused, because the pause path is NOT ARMED. ${p.gateReason} `
      + `For the record, ${p.tagCensus.loomEstateId} resource(s) carry the '${LOOM_ESTATE_TAG_KEY}' `
      + `tag; the ${p.namedByDeploy} named by the deploy would otherwise be in scope.`
    );
  }

  const managedNote =
    p.tagCensus.loomManaged > 0
      ? ` ${p.tagCensus.loomManaged} resource(s) do carry the boolean '${LOOM_MANAGED_TAG_KEY}' tag, but `
        + 'pause deliberately does NOT accept it: a boolean cannot tell this estate from another one '
        + "sharing the subscription, so acting on it could stop a sibling estate's resources."
      : '';
  const itemNote =
    p.tagCensus.loomItemId > 0
      ? ` ${p.tagCensus.loomItemId} carry '${LOOM_ITEM_TAG_KEY}', which names an ITEM rather than an `
        + 'ESTATE and is likewise not a membership source.'
      : '';

  return (
    `NOTHING would be paused, and that is the correct fail-safe answer — not a failure. `
    + `${p.examined} resource(s) were examined and none is positively owned by this estate. Pause `
    + `accepts exactly TWO ownership signals: the '${LOOM_ESTATE_TAG_KEY}' tag (found on `
    + `${p.tagCensus.loomEstateId}) and a deploy-emitted manifest (resolved `
    + `${p.byEvidence.deployManifest}). Tagging the estate is tracked as #3922.`
    + managedNote
    + itemNote
  );
}

// ---------------------------------------------------------------------------
// Pause
// ---------------------------------------------------------------------------

/** What happened to ONE resource during a pause dispatch. */
export type PauseActionStatus =
  /** The ARM pause verb was accepted (202/200). Not yet CONFIRMED stopped. */
  | 'dispatched'
  /** ARM already reported it stopped; nothing was sent. */
  | 'already-paused'
  /**
   * The actuator established that stopping would change nothing (e.g. a Y1
   * Consumption site that bills $0 at idle). Nothing was sent, no saving is
   * claimed, and the resource is NOT recorded in the snapshot.
   */
  | 'no-op'
  /** Left RUNNING on purpose — ownership or the ARM read did not establish enough. */
  | 'skipped'
  /** The ARM verb was rejected. */
  | 'failed';

export interface PauseActionResult {
  resourceId: string;
  name: string;
  resourceType: string;
  status: PauseActionStatus;
  /** States what was ESTABLISHED — never a cause the code did not verify (R7). */
  detail: string;
  error?: string;
}

export interface PauseRunResult {
  snapshot: EstatePauseSnapshot;
  actions: PauseActionResult[];
  /** True when at least one resource was actually asked to stop. */
  dispatchedAny: boolean;
  /**
   * True when the run captured NO resources at all — every candidate was
   * skipped, or there were none.
   *
   * This is called out because of a sharp edge in the state model:
   * `deriveResumeState` returns RUNNING for an EMPTY snapshot (correctly — there
   * is nothing to resume), so a snapshot that captured nothing would later
   * "resume successfully" and the whole no-op would render as a success. The
   * defence is not to special-case the resume; it is to refuse to record a
   * PAUSING estate that paused nothing. When this is true the state stays
   * RUNNING and the caller reports the per-resource skip reasons.
   */
  capturedNone: boolean;
}

/**
 * Dispatch the pause. Leaves the estate in `PAUSING` — never `PAUSED`.
 *
 * The order inside the loop is the safety argument, so read it as one:
 *
 *   re-verify ownership  ->  read authoritative power state  ->  snapshot  ->  act
 *
 * Ownership first, so an ARM read is never even issued against a resource we
 * have no business touching. The power read second, so a resource whose prior
 * state we cannot record is never paused (invariant 2). The snapshot third, so
 * the record resume restores from exists BEFORE the mutation rather than after
 * it. Only then the mutation.
 */
export async function startPause(
  plan: EstatePlan,
  actuator: EstateActuator,
  ctx: {
    snapshotId: string;
    tenantId: string;
    estateId: string;
    /**
     * Re-reads the deploy manifest AT ACT TIME (W1 made this a callback so a
     * pre-fetched manifest cannot be replayed). Omitting it is a valid,
     * fail-safe choice: manifest-sourced ownership then cannot be re-verified,
     * so the `loom-estate-id` tag becomes mandatory for the final go/no-go.
     */
    readManifest?: () => Promise<DeployManifest | null>;
    createdBy?: string;
    now?: string;
    /** This process's own Container App name; defaults to CONTAINER_APP_NAME. */
    selfAppName?: string;
    /**
     * Bounded wait for a database's consumers to drain after their scale-to-zero
     * was accepted (#5099 phase C). Default 6 reads, 5s apart.
     */
    consumerDrain?: { attempts?: number; delayMs?: number; budgetMs?: number };
    /**
     * Entries of a previous RESUME_FAILED snapshot that are STILL stopped (see
     * `reconcilePreviousSnapshot`, #5348). They are used in place of a fresh capture, which
     * would record `Paused` and make the next resume leave the resource off for good.
     */
    carried?: readonly PausedResourceSnapshot[];
  },
): Promise<PauseRunResult> {
  const snapshot = newPauseSnapshot({
    id: ctx.snapshotId,
    tenantId: ctx.tenantId,
    estateId: ctx.estateId,
    createdBy: ctx.createdBy,
    now: ctx.now,
  });
  const actions: PauseActionResult[] = [];
  let dispatchedAny = false;
  const carriedById = new Map((ctx.carried ?? []).map((e) => [e.resourceId.toLowerCase(), e]));

  // One shared read-back deadline for the whole request (see CONSUMER_DRAIN_BUDGET_MS), started at first use.
  let drainDeadline: number | undefined;
  const drainDeadlineAt = (): number => {
    drainDeadline ??= Date.now() + Math.max(0, ctx.consumerDrain?.budgetMs ?? CONSUMER_DRAIN_BUDGET_MS);
    return drainDeadline;
  };
  for (const candidate of plan.inventory.pausable) {
    const { resource } = candidate;
    const base = {
      resourceId: resource.resourceId,
      name: resource.name,
      resourceType: resource.resourceType,
    };

    // (1) R-SCOPE-3 — re-verify membership IMMEDIATELY before acting. A tag can
    //     be removed, or a resource re-created under different ownership,
    //     between the preview the operator confirmed and this line.
    //
    //     `readManifest` is a CALLBACK, invoked here at act time — W1 removed
    //     the ability to hand it a pre-fetched value on purpose, so stale
    //     ownership data cannot be replayed against a live mutation. We pass the
    //     same env resolver the plan used, so it is genuinely re-read.
    const recheck = await reverifyBeforeAct(candidate, actuator.readTags, {
      estateId: ctx.estateId,
      ...(ctx.readManifest ? { readManifest: ctx.readManifest } : {}),
    });
    if (!recheck.proceed) {
      actions.push({ ...base, status: 'skipped', detail: recheck.reason });
      continue;
    }

    // (1b) Guarded types (the console's Container App / AKS / gateway; databases
    //      with consumers): re-check against FRESH tags, so a tag added since the
    //      preview (an exemption) is honoured and an unreadable tag set fails safe.
    let consumers: string[] | undefined;
    if (guardedTierType(resource.resourceType)) {
      let freshTags: Readonly<Record<string, string>> | null = null;
      try {
        freshTags = await actuator.readTags(resource.resourceId);
      } catch {
        freshTags = null;
      }
      const guard = tierPauseGuard(
        { resourceType: resource.resourceType, name: resource.name, tags: freshTags },
        ctx.selfAppName ?? process.env.CONTAINER_APP_NAME,
      );
      // A database is judged against what this run ACTUALLY did to its consumers (they pause first).
      const dep = isDbTierType(resource.resourceType) ? dbActGuard({ name: resource.name, tags: freshTags }, actions) : null;
      if (!guard.eligible || (dep && !dep.eligible)) {
        actions.push({ ...base, status: 'skipped', detail: guard.eligible ? dep!.reason : guard.reason });
        continue;
      }
      // ARM accepts a scale-to-zero before the replicas drain, so `dispatched` is
      // not `stopped`: read each consumer back before the database goes down.
      if (dep && dep.consumers.length) {
        const drained = await confirmConsumersStopped(dep.consumers, actions, actuator, ctx.consumerDrain, drainDeadlineAt());
        if (!drained.ok) {
          actions.push({
            ...base,
            status: 'skipped',
            detail:
              `${resource.name} is held out: ${drained.reason} Stopping the server underneath a running app `
              + 'would break it. Left RUNNING.',
          });
          continue;
        }
      }
      consumers = dep?.consumers;
    }

    // (2) Authoritative ARM power read. No reading -> no snapshot -> no pause.
    const power = await actuator.readPower(resource);
    if (!power.reading) {
      actions.push({
        ...base,
        status: 'skipped',
        detail:
          `Could not read the authoritative ARM power state of ${resource.name}`
          + `${power.error ? `: ${power.error}` : ''}. Its pre-pause state could not be recorded, so `
          + 'pausing it would leave resume guessing. Left RUNNING.',
        ...(power.error ? { error: power.error } : {}),
      });
      continue;
    }

    // (2b) #5348: a resource the failed resume never brought back keeps its ORIGINAL
    //      restore entry. Capturing it fresh would record it as already stopped.
    const carry = carriedById.get(resource.resourceId.toLowerCase());
    if (carry && isStillStopped(resource.resourceType, power)) {
      snapshot.resources.push(carry);
      actions.push({
        ...base,
        status: 'already-paused',
        detail:
          `${resource.name} is still stopped from the earlier pause (the failed resume did not bring it back). `
          + `Its ORIGINAL pre-pause state (${carry.prePausePowerState}) is kept, so a resume restores it.`,
      });
      continue;
    }

    // (3) Snapshot BEFORE the mutation. `capturePrePauseState` itself refuses a
    //     non-`loom-owned` verdict, so this is a second, independent gate on the
    //     same fact — belt and braces on the one decision that can cause an
    //     outage in somebody else's estate.
    const entry = mergeCarriedChildren(capturePrePauseState({
      resourceId: resource.resourceId,
      resourceType: resource.resourceType,
      name: resource.name,
      resourceGroup: resource.resourceGroup,
      subscriptionId: resource.subscriptionId,
      location: resource.location,
      reading: power.reading,
      sku: power.sku,
      replicaCount: power.replicaCount,
      scale: power.scale,
      children: power.children,
      consumers,
      fallbackSku: candidate.fallbackSku,
      ownership: recheck.ownership,
    }), carry);
    snapshot.resources.push(entry);

    // (4) Already stopped? Record it and send nothing. Resume will restore it TO
    //     stopped, because `prePausePowerState` says that is where it started.
    if (isPausedState(power.reading.powerState)) {
      actions.push({
        ...base,
        status: 'already-paused',
        detail:
          `ARM reports ${resource.name} is already ${power.reading.powerState}; no pause was sent. `
          + 'Resume will leave it in this state, because that is what it was before Loom looked.',
      });
      continue;
    }

    // (5) The mutation.
    const result = await actuator.pause(candidate, entry);
    if (result.held || (result.ok && result.noop)) {
      // The actuator established that stopping changes nothing (noop), or re-checked
      // a guard at act time and held the resource out (held, reported 'skipped').
      // Un-record it: there is nothing to restore, and keeping it would leave the
      // estate in PAUSING forever waiting for a state change that was never requested.
      const at = snapshot.resources.indexOf(entry);
      if (at >= 0) snapshot.resources.splice(at, 1);
      actions.push({ ...base, status: result.held ? 'skipped' : 'no-op', detail: result.detail });
      continue;
    }
    dispatchedAny = dispatchedAny || result.ok;
    actions.push({
      ...base,
      status: result.ok ? 'dispatched' : 'failed',
      detail: result.detail,
      ...(result.error ? { error: result.error } : {}),
    });
  }

  // #5348: previous entries that were not met in the loop (not in this population, or held
  // out of it) are still stopped and still need their restore state. Appended only when the
  // run did capture something; a run that captured nothing is discarded by the handler, which
  // puts the previous snapshot back.
  const capturedNone = snapshot.resources.length === 0;
  if (!capturedNone) {
    const have = new Set(snapshot.resources.map((r) => r.resourceId.toLowerCase()));
    for (const [id, entry] of carriedById) {
      if (!have.has(id)) snapshot.resources.push(entry);
    }
  }

  snapshot.updatedAt = ctx.now ?? new Date().toISOString();

  // A pause that captured NOTHING is not a paused estate. Record it as RUNNING
  // rather than as PAUSING-with-zero-resources, so a later resume cannot report
  // a vacuous success over a snapshot that never held anything.
  if (capturedNone) {
    assertTransition(snapshot.state, 'RUNNING');
    snapshot.state = 'RUNNING';
  }

  return { snapshot, actions, dispatchedAny, capturedNone };
}

/** Per-resource live progress, as the UI renders it. */
export interface ResourceProgress {
  resourceId: string;
  name: string;
  resourceType: string;
  /** What ARM says right now. `Unknown` when the read failed — never defaulted. */
  powerState: EstatePowerState;
  /**
   * Where this resource is SUPPOSED to end up, from its pre-pause state.
   *
   * The UI branches on this + `powerState`, and NEVER on a `ResumeConfirmation`
   * string. W1 renamed the success members precisely because a hand-rolled
   * comparison gets this wrong in BOTH directions: the old single
   * `confirmed-running` painted a correctly-still-stopped resource green, and
   * comparing against `confirmed-running` alone under the new names would paint
   * a correctly-restored-paused one RED. Where a confirmation verdict is
   * genuinely needed, `isResumeSuccess()` is the only sanctioned reader.
   */
  expectation: 'running' | 'stopped';
  /** Derived from `powerState` vs `expectation` — not from a confirmation enum. */
  atExpectedState: boolean;
  /** 'done' | 'in-flight' | 'unknown' | 'failed'. */
  phase: 'done' | 'in-flight' | 'unknown' | 'failed';
  detail: string;
  /** Pause only (#5111): settled as a no-op - nothing was stopped, so it must not read "Stopped". */
  noop?: boolean;
  /** Container Apps (#5348): the runningStatus / failed-revision facts behind `powerState`. */
  aca?: AcaFacts;
  /**
   * Resume only (#5348): ARM POSITIVELY reports the resource does not exist
   * (`confirmed-absent`). It is dropped from the verdict, so `phase` is 'done' (nothing
   * more to wait for) while `atExpectedState` stays false (it is neither running nor
   * stopped). Render it as "does not exist", never as running and never as success.
   */
  absent?: boolean;
  /** Resume only: whether a real data-plane round-trip succeeded. */
  servable?: boolean;
  /** Resume only: false when no probe is wired for this type. */
  probed?: boolean;
  /** Typical seconds for this type's resume, for the progress bar only. */
  typicalResumeSeconds?: number;
}

export interface PausePollResult {
  state: EstatePauseState;
  progress: ResourceProgress[];
  /** Count of snapshot resources CONFIRMED stopped by a fresh ARM read. */
  confirmed: number;
  total: number;
  /** True when a PAUSED estate has resources that came back up out of band. */
  drifted: boolean;
  /** Which ones. Empty unless `drifted`. */
  driftedResources: string[];
  reason: string;
  /** How many resources' power reads were throttled (429) in this poll. */
  throttled: number;
  /**
   * #5818: set only when `state` is PAUSE_FAILED: each resource that missed its target, with the
   * ARM error recorded when its pause write was rejected.
   */
  failures?: PauseFailure[];
  /** #5818: the progress evidence to persist (see EstatePauseSnapshot.pauseProgress). */
  pauseProgress?: { confirmed: number; at: string };
}

/**
 * A PAUSING estate whose confirmed count has not increased for this long is PAUSE_FAILED (#5818).
 * The slowest legitimate pause verb (a dedicated SQL pool, an ADX stop) confirms inside a few
 * minutes, so 30 minutes without ANY resource progressing is not a slow pause. A pause that is
 * still progressing never reaches it: each increase restarts the clock.
 */
export const PAUSE_STALE_AFTER_MS = 30 * 60 * 1000;

export interface PollPauseOptions {
  /** Test seam: the clock, ms since epoch. */
  nowMs?: number;
  staleAfterMs?: number;
}

/**
 * Re-read authoritative ARM and decide whether the estate has actually reached
 * PAUSED. This is the ONLY promoter of `PAUSING -> PAUSED`.
 *
 * A resource whose read fails counts as NOT confirmed. That is the whole point:
 * `Unknown != Paused`, exactly as `Unknown != Online` on the resume side.
 */
export async function pollPause(
  snapshot: EstatePauseSnapshot,
  actuator: EstateActuator,
  opts: PollPauseOptions = {},
): Promise<PausePollResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const staleAfterMs = opts.staleAfterMs ?? PAUSE_STALE_AFTER_MS;
  const progress: ResourceProgress[] = [];
  const driftedResources: string[] = [];
  let confirmed = 0;
  let throttled = 0;

  for (const entry of snapshot.resources) {
    const power = await actuator.readPower(entry);
    const state = power.reading?.powerState ?? 'Unknown';

    // A resource that was ALREADY stopped before the pause counts as settled —
    // there was nothing to stop.
    const wasRunning = isRunningState(entry.prePausePowerState);
    // #5111: `expectation` is where the resource goes on RESUME, i.e. its recorded
    // pre-pause state - the same meaning pause-resume gives it. It used to be a
    // hard-coded 'stopped', so the panel labelled EVERY row "was stopped before the
    // pause", Online-before-pause resources included.
    const expectation: 'running' | 'stopped' = wasRunning ? 'running' : 'stopped';
    // A site on a Consumption plan (plan READ, not assumed) has nothing to stop and no
    // idle charge. If one is in the snapshot (recorded before it was held out), it is a
    // confirmed NO-OP rather than a resource the estate waits on forever.
    const consumptionNoop = entry.resourceType === 'microsoft.web/sites' && power.consumptionPlan === true && wasRunning;
    const settled = consumptionNoop || (wasRunning ? isPausedState(state) : !isRunningState(state));
    if (settled) confirmed += 1;

    // DRIFT — a resource that came back up under a PAUSED estate. PRP §5 lists
    // four mechanisms that do this unprompted: PostgreSQL auto-restarts after 7
    // days, Event Hubs auto-inflate never scales down, the Commercial estate
    // rolls itself on every merge to main, and ANY ARM PUT resumes App
    // Gateway/Firewall. Detecting it is this slice's job; RE-ASSERTING the
    // paused state is the reconciler's (W6), which does not exist yet.
    const drifted = snapshot.state === 'PAUSED' && isRunningState(state) && !consumptionNoop;
    if (drifted) driftedResources.push(entry.resourceId);

    progress.push({
      resourceId: entry.resourceId,
      name: entry.name,
      resourceType: entry.resourceType,
      powerState: state,
      expectation,
      atExpectedState: settled,
      phase: settled ? 'done' : state === 'Unknown' ? 'unknown' : 'in-flight',
      ...(consumptionNoop ? { noop: true } : {}),
      ...(power.aca ? { aca: power.aca } : {}),
      detail: power.reading
        ? consumptionNoop
          // R7: say what is true. It is NOT stopped - it reads `state` and was never stopped.
          ? `no-op (Consumption plan): ${entry.name} reads ${state} and was never stopped - ${CONSUMPTION_PLAN_REASON}`
          : drifted
          ? `ARM reports ${entry.name} is ${state}, but this estate is PAUSED. Something restarted it `
            + 'out of band. Loom has NOT re-paused it — the invariant reconciler that would (PRP W6) '
            + 'is not built yet.'
          : `ARM reports ${entry.name} is ${state}.${acaStateSuffix(entry.name, power.aca, Date.now(), entry.nativeStoppedAt)}`
        : power.throttled
          ? throttledDetail(entry.name, power.error, 'it stopped')
          : `Could not read the ARM power state of ${entry.name}`
            + `${power.error ? `: ${power.error}` : ''}. Whether it stopped was NOT established.`,
    });
    if (power.throttled) throttled += 1;
  }

  const total = snapshot.resources.length;
  const allConfirmed = total > 0 && confirmed === total;
  if (allConfirmed && (snapshot.state === 'PAUSING' || snapshot.state === 'PAUSE_FAILED')) {
    assertTransition(snapshot.state, 'PAUSED');
  }

  // #5818 - a pause that cannot finish must say so instead of holding the estate in PAUSING.
  // Two independent evidences, whichever comes first:
  //   (a) every resource still short of its target is one whose pause write was REJECTED (recorded
  //       as `pauseFailed` at dispatch) - nothing is left in flight that could still settle;
  //   (b) the confirmed count has not INCREASED for the stale window (and no read was throttled,
  //       because a throttled read says nothing about progress).
  let pauseProgress: { confirmed: number; at: string } | undefined;
  let failures: PauseFailure[] | undefined;
  const inPausePhase = snapshot.state === 'PAUSING' || snapshot.state === 'PAUSE_FAILED';
  if (inPausePhase && !allConfirmed) {
    const prior = snapshot.pauseProgress
      ?? { confirmed, at: snapshot.updatedAt ?? snapshot.createdAt };
    pauseProgress = confirmed > prior.confirmed
      ? { confirmed, at: new Date(nowMs).toISOString() }
      : { confirmed, at: prior.at };
    const atMs = Date.parse(pauseProgress.at);
    const stale = Number.isFinite(atMs) && nowMs - atMs >= staleAfterMs && throttled === 0;
    const byId = new Map(snapshot.resources.map((r) => [r.resourceId.toLowerCase(), r]));
    const unsettled = progress.filter((p) => !p.atExpectedState);
    const onlyRejectedLeft = unsettled.length > 0
      && unsettled.every((p) => Boolean(byId.get(p.resourceId.toLowerCase())?.pauseFailed));
    if (snapshot.state === 'PAUSE_FAILED' || onlyRejectedLeft || stale) {
      failures = unsettled.map((p) => {
        const error = byId.get(p.resourceId.toLowerCase())?.pauseFailed;
        return {
          resourceId: p.resourceId,
          name: p.name,
          powerState: p.powerState,
          ...(error ? { error } : {}),
          detail: `${p.name} did not reach its pause target (reads ${p.powerState}; `
            + (error ? `ARM error recorded when the pause was sent: ${error}` : 'no pause error was recorded, so the pause was accepted but never took effect')
            + ').',
        };
      });
    }
  }

  // The reason must match the STATE it is describing. The first version always
  // said "still PAUSING", which contradicted itself on a PAUSED estate whose
  // resources had drifted back up — and PAUSED is where drift actually happens.
  // `LEGAL_TRANSITIONS.PAUSED` is `['RESUMING']`, with no PAUSED -> PAUSING
  // edge, so drift is deliberately not representable as a state change; it is
  // reported as a FACT about a PAUSED estate instead.
  let reason: string;
  if (allConfirmed) {
    reason = `All ${total} resource(s) confirmed stopped from authoritative ARM reads.`;
  } else if (failures) {
    reason =
      `The pause FAILED: ${failures.length} of ${total} resource(s) missed their target and nothing is still in flight. `
      + failures.map((f) => f.detail).join(' ')
      + ' This is not an in-flight pause: press Pause again to retry exactly these.';
  } else if (driftedResources.length > 0) {
    reason =
      `The estate is PAUSED, but ${driftedResources.length} of ${total} resource(s) are RUNNING `
      + 'again — they were restarted outside Loom. Nothing has been re-paused: the invariant '
      + 'reconciler (PRP W6) is not built yet, so this is a report, not a correction. Press Pause '
      + 'again to re-assert the paused state.';
  } else {
    reason =
      `${confirmed} of ${total} resource(s) confirmed stopped. The estate is still ${snapshot.state} — `
      + 'a resource whose state could not be read counts as NOT confirmed.'
      + (throttled > 0 ? ` ${throttleHoldReason(throttled, total)}` : '');
  }

  return {
    state: allConfirmed ? 'PAUSED' : failures ? 'PAUSE_FAILED' : snapshot.state,
    ...(failures ? { failures } : {}),
    ...(pauseProgress ? { pauseProgress } : {}),
    progress,
    confirmed,
    total,
    drifted: driftedResources.length > 0,
    driftedResources,
    reason,
    throttled,
  };
}

/** Fold a pause poll back into the snapshot document for persistence. */
export function applyPausePoll(
  snapshot: EstatePauseSnapshot,
  poll: PausePollResult,
  now = new Date().toISOString(),
): EstatePauseSnapshot {
  if (snapshot.state !== poll.state) assertTransition(snapshot.state, poll.state);
  return {
    ...snapshot,
    state: poll.state,
    updatedAt: now,
    ...(poll.state === 'PAUSED' ? { pausedAt: now } : {}),
    ...(poll.pauseProgress ? { pauseProgress: poll.pauseProgress } : {}),
    ...(poll.state === 'PAUSE_FAILED'
      ? { pauseFailedAt: snapshot.pauseFailedAt ?? now, pauseFailures: poll.failures ?? snapshot.pauseFailures ?? [] }
      : {}),
  };
}

// ===========================================================================
// The REAL side: estate id, the deploy-emitted manifest, and the ARM actuator.
//
// Everything below this line touches env and Azure. Everything above it is
// pure. The pure tests never reach past this comment.
// ===========================================================================

/**
 * The estate id. `LOOM_ESTATE_ID` when the deploy set one; otherwise derived
 * DETERMINISTICALLY from the subscription + admin RG the console is bound to.
 *
 * The derivation is not a guess about ownership — ownership still comes from the
 * manifest below. It only needs to be stable, so two snapshots of the same
 * estate carry the same key.
 */
export function resolveEstateId(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.LOOM_ESTATE_ID || '').trim();
  if (explicit) return explicit;
  const sub = (env.LOOM_SUBSCRIPTION_ID || '').trim();
  const rg = (env.LOOM_ADMIN_RG || env.LOOM_ACA_RG || env.LOOM_DLZ_RG || '').trim();
  if (sub && rg) return `loom:${sub.slice(0, 8)}:${rg}`;
  return 'loom:unbound';
}

/**
 * THE ARMING SWITCH. Unset by default, in every cloud.
 *
 * ── WHY THIS EXISTS (independent review, 2026-08-23) ───────────────────────
 * The first version of this PR claimed the button was inert on the live estate
 * because "the `loom-estate-id` tag is stamped by nothing". That was true of the
 * TAG and FALSE of the whole feature, and the difference is roughly $3,000/mo of
 * compute.
 *
 * `resolveOwnership` grants `loom-owned` from the deploy manifest with **no tag
 * involved** — correctly, because R-SCOPE-3 sanctions a deploy-emitted manifest
 * as a membership source and those resources genuinely are this install's. And
 * `resolveDeployManifest` builds that manifest purely from console env vars,
 * every one of which the platform bicep DOES set:
 *
 *     LOOM_SYNAPSE_DEDICATED_POOL   admin-plane/main.bicep:4138
 *     LOOM_PURVIEW_SHIR_VMSS_NAME   admin-plane/main.bicep:4374
 *     LOOM_KUSTO_CLUSTER_NAME       admin-plane/main.bicep:4769
 *     LOOM_SYNAPSE_WORKSPACE (6 files) · LOOM_AAS_SERVER_NAME (2)
 *     LOOM_SUBSCRIPTION_ID (5)      · LOOM_DLZ_RG (6)
 *
 * `LOOM_ESTATE_ID` is the only one nothing sets — and `resolveEstateId()`
 * SYNTHESIZES it deterministically from subscription + RG, so the manifest
 * resolves anyway. So `population.empty` was false, `canPause` was true, and
 * merging would have armed a one-click pause of the Synapse dedicated pool
 * (~$1,102/mo), Analysis Services (~$1,796/mo), ADX and possibly the SHIR VMSS
 * — on an estate that **auto-rolls on every merge to main**, with no live
 * receipt that resume works, and with R-CAP-2 (automatic fallback SKU) NOT
 * implemented, so a capacity-failed resume is manual recovery. That is the
 * precise shape of the ADX incident this PRP exists to prevent.
 *
 * This is not a scope-safety hole and the manifest path is not being removed.
 * It is held behind an explicit opt-in until a live receipt exists, per
 * `auto-bind-by-default.md`'s narrow allowance for a cost-material opt-in the
 * operator has deliberately chosen to keep opt-in, and PRP §2 decision 5
 * (pause Commercial only after Wave 0 validates).
 *
 * REMOVE THIS GATE once a live pause + resume receipt exists and R-CAP-2 lands.
 * It should not become permanent furniture — a gate with no expiry is how a
 * feature quietly stays off forever.
 */
export const ESTATE_PAUSE_ENABLED_ENV = 'LOOM_ESTATE_PAUSE_ENABLED';

/** True only for an explicit, affirmative opt-in. Anything else is OFF. */
export function estatePauseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[ESTATE_PAUSE_ENABLED_ENV] || '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

/** One entry of the deploy-emitted manifest, before any ARM read. */
export interface ManifestEntry {  resourceId: string;
  resourceType: string;
  name: string;
  resourceGroup: string;
  subscriptionId: string;
  /** The env vars that produced this entry — shown in the UI so it is auditable. */
  fromEnv: string[];
}

/**
 * R-SCOPE-3 — resolve the pause set from the DEPLOY-EMITTED MANIFEST.
 *
 * The manifest is the console's own environment. `LOOM_SYNAPSE_WORKSPACE`,
 * `LOOM_KUSTO_CLUSTER_NAME`, `LOOM_AAS_SERVER_NAME` and friends are written by
 * the platform bicep at deploy time and name the EXACT resources this Loom
 * install is bound to. That makes them a per-resource ownership record with
 * precisely the property R-SCOPE-2b demands: it resolves ownership at the
 * RESOURCE, so a mixed resource group is not a problem — we never ask what else
 * is in the group.
 *
 * Read the two things this deliberately does NOT do:
 *
 *   • It does not enumerate a subscription. There is no `list resources` call
 *     anywhere in this file. 12 of the 23 pausable resources in these
 *     subscriptions belong to ten unrelated projects, and the only reliable way
 *     not to touch them is never to ask for them.
 *   • It does not enumerate a resource group. `rg-dlz-aiml-stack-dev` is
 *     measured to hold both Loom and non-Loom resources, so "everything in the
 *     Loom RGs" is wrong in exactly the same way as a name regex.
 *
 * A missing env var yields NO entry — an unnamed resource is simply not in the
 * pause set. Fail-safe means "leave it running".
 */
export function resolveDeployManifest(env: NodeJS.ProcessEnv = process.env): {
  manifest: DeployManifest;
  entries: ManifestEntry[];
  /** Types that could have been in the tier but had no env var naming them. */
  unresolved: Array<{ label: string; needs: string[] }>;
  /** True when the manifest resolved names but the opt-in is unset. */
  manifestGated: boolean;
  /** How many resources the env NAMES, whether or not the gate lets them through. */
  namedByDeploy: number;
  gateReason?: string;
} {
  const estateId = resolveEstateId(env);
  const gated = !estatePauseEnabled(env);
  const entries: ManifestEntry[] = [];
  const unresolved: Array<{ label: string; needs: string[] }> = [];
  const v = (k: string) => (env[k] || '').trim();

  // --- Synapse dedicated SQL pool -----------------------------------------
  const synSub = v('LOOM_SYNAPSE_SUB') || v('LOOM_SUBSCRIPTION_ID');
  const synRg = v('LOOM_SYNAPSE_RG') || v('LOOM_DLZ_RG');
  const synWs = v('LOOM_SYNAPSE_WORKSPACE');
  const synPool = v('LOOM_SYNAPSE_DEDICATED_POOL');
  if (synSub && synRg && synWs && synPool) {
    entries.push({
      resourceId:
        `/subscriptions/${synSub}/resourceGroups/${synRg}/providers/Microsoft.Synapse`
        + `/workspaces/${synWs}/sqlPools/${synPool}`,
      resourceType: 'microsoft.synapse/workspaces/sqlpools',
      name: synPool,
      resourceGroup: synRg,
      subscriptionId: synSub,
      fromEnv: ['LOOM_SYNAPSE_SUB', 'LOOM_SYNAPSE_RG', 'LOOM_SYNAPSE_WORKSPACE', 'LOOM_SYNAPSE_DEDICATED_POOL'],
    });
  } else {
    unresolved.push({
      label: 'Synapse dedicated SQL pool',
      needs: ['LOOM_SYNAPSE_SUB (or LOOM_SUBSCRIPTION_ID)', 'LOOM_SYNAPSE_RG (or LOOM_DLZ_RG)', 'LOOM_SYNAPSE_WORKSPACE', 'LOOM_SYNAPSE_DEDICATED_POOL'],
    });
  }

  // --- ADX cluster ---------------------------------------------------------
  const adxSub = v('LOOM_KUSTO_SUB') || v('LOOM_SUBSCRIPTION_ID');
  const adxRg = v('LOOM_KUSTO_RG') || v('LOOM_DLZ_RG');
  const adxName = v('LOOM_KUSTO_CLUSTER_NAME');
  if (adxSub && adxRg && adxName) {
    entries.push({
      resourceId: `/subscriptions/${adxSub}/resourceGroups/${adxRg}/providers/Microsoft.Kusto/clusters/${adxName}`,
      resourceType: 'microsoft.kusto/clusters',
      name: adxName,
      resourceGroup: adxRg,
      subscriptionId: adxSub,
      fromEnv: ['LOOM_KUSTO_SUB', 'LOOM_KUSTO_RG', 'LOOM_KUSTO_CLUSTER_NAME'],
    });
  } else {
    unresolved.push({
      label: 'Azure Data Explorer cluster',
      needs: ['LOOM_KUSTO_SUB (or LOOM_SUBSCRIPTION_ID)', 'LOOM_KUSTO_RG (or LOOM_DLZ_RG)', 'LOOM_KUSTO_CLUSTER_NAME'],
    });
  }

  // --- Analysis Services server -------------------------------------------
  const aasSub = v('LOOM_AAS_SUB') || v('LOOM_SUBSCRIPTION_ID');
  const aasRg = v('LOOM_AAS_RG') || v('LOOM_DLZ_RG') || v('LOOM_ADMIN_RG');
  const aasName = v('LOOM_AAS_SERVER_NAME') || v('LOOM_AAS_SERVER');
  if (aasSub && aasRg && aasName) {
    entries.push({
      resourceId: `/subscriptions/${aasSub}/resourceGroups/${aasRg}/providers/Microsoft.AnalysisServices/servers/${aasName}`,
      resourceType: 'microsoft.analysisservices/servers',
      name: aasName,
      resourceGroup: aasRg,
      subscriptionId: aasSub,
      fromEnv: ['LOOM_AAS_SUB', 'LOOM_AAS_RG', 'LOOM_AAS_SERVER_NAME'],
    });
  } else {
    unresolved.push({
      label: 'Azure Analysis Services server',
      needs: ['LOOM_SUBSCRIPTION_ID', 'LOOM_AAS_RG (or LOOM_DLZ_RG / LOOM_ADMIN_RG)', 'LOOM_AAS_SERVER_NAME'],
    });
  }

  // --- SHIR VM scale set ---------------------------------------------------
  //
  // ── #4243 — COORDINATES TRAVEL TOGETHER, OR NOT AT ALL ────────────────────
  // The first version composed the NAME from one VMSS (Purview SHIR, falling
  // back to the DLZ ADF SHIR) with an RG chain that preferred the OTHER one's
  // home (`LOOM_DLZ_RG` before `LOOM_ADMIN_RG`) and a subscription pinned to
  // the admin sub with no fallback at all. On the live estate that manufactured
  // an id under `rg-csa-loom-admin-centralus` in the admin sub — MEASURED as an
  // ARM 404; the real VMSS lives in the DLZ RG in the DLZ sub. Every plan then
  // wasted a guaranteed-404 tag read and carried a permanently indeterminate
  // row.
  //
  // The two SHIRs are DIFFERENT machines with different homes (a Purview SHIR
  // cannot share a VMSS with the ADF SHIR — Microsoft constraint, see
  // purview-shir.bicep): the Purview SHIR is deployed in the ADMIN RG of the
  // admin sub; the DLZ ADF SHIR lives in the DLZ RG of the DLZ sub. So each
  // candidate resolves with ITS OWN coordinates, and the subscription gets the
  // same fallback pattern the Synapse entry has (`LOOM_SHIR_SUB`, then the
  // canonical DLZ sub vars emitted by dlz-attach, then the admin sub).
  const pvwShirName = v('LOOM_PURVIEW_SHIR_VMSS_NAME');
  const dlzShirName = v('LOOM_SHIR_VMSS_NAME');
  const shirName = pvwShirName || dlzShirName;
  const shirRg = pvwShirName
    ? v('LOOM_PURVIEW_SHIR_RG') || v('LOOM_ADMIN_RG')
    : v('LOOM_DLZ_RG') || v('LOOM_ADMIN_RG');
  const shirSub = pvwShirName
    ? v('LOOM_SHIR_SUB') || v('LOOM_SUBSCRIPTION_ID')
    : v('LOOM_SHIR_SUB') || v('LOOM_DLZ_SUBSCRIPTION_ID') || v('LOOM_DLZ_SUB') || v('LOOM_SUBSCRIPTION_ID');
  if (shirSub && shirRg && shirName) {
    entries.push({
      resourceId: `/subscriptions/${shirSub}/resourceGroups/${shirRg}/providers/Microsoft.Compute/virtualMachineScaleSets/${shirName}`,
      resourceType: 'microsoft.compute/virtualmachinescalesets',
      name: shirName,
      resourceGroup: shirRg,
      subscriptionId: shirSub,
      fromEnv: pvwShirName
        ? ['LOOM_SHIR_SUB (or LOOM_SUBSCRIPTION_ID)', 'LOOM_PURVIEW_SHIR_RG (or LOOM_ADMIN_RG)', 'LOOM_PURVIEW_SHIR_VMSS_NAME']
        : ['LOOM_SHIR_SUB (or LOOM_DLZ_SUBSCRIPTION_ID / LOOM_SUBSCRIPTION_ID)', 'LOOM_DLZ_RG (or LOOM_ADMIN_RG)', 'LOOM_SHIR_VMSS_NAME'],
    });
  } else {
    unresolved.push({
      label: 'Self-hosted integration runtime (VMSS)',
      needs: [
        'LOOM_SHIR_SUB (or LOOM_DLZ_SUBSCRIPTION_ID / LOOM_SUBSCRIPTION_ID)',
        'LOOM_PURVIEW_SHIR_RG for the Purview SHIR, LOOM_DLZ_RG for the ADF SHIR (or LOOM_ADMIN_RG)',
        'LOOM_PURVIEW_SHIR_VMSS_NAME (or LOOM_SHIR_VMSS_NAME)',
      ],
    });
  }

  return {
    manifest: {
      estateId,
      // THE OPT-IN GATE. See ESTATE_PAUSE_ENABLED_ENV.
      resourceIds: gated ? [] : entries.map((e) => e.resourceId),
    },
    entries,
    unresolved,
    manifestGated: gated,
    namedByDeploy: entries.length,
    ...(gated
      ? {
          gateReason:
            `The deploy environment NAMES ${entries.length} resource(s) this Loom install is bound `
            + `to, and manifest ownership alone would be enough to pause them. That path is held `
            + `behind ${ESTATE_PAUSE_ENABLED_ENV}, which is not set, so nothing can be paused. `
            + 'This is a deliberate safety opt-in, not a missing feature: no pause has ever been '
            + 'run against a live Azure resource from this code, and PRP §2 decision 5 says '
            + 'Commercial is paused only after Wave 0 validates. Set '
            + `${ESTATE_PAUSE_ENABLED_ENV}=true on the console to arm it.`,
        }
      : {}),
  };
}

/**
 * Turn manifest entries into `DiscoveredResource` rows by reading each one's
 * tags from ARM.
 *
 * `discoverySource: 'deploy-manifest'` is the truthful label — these rows came
 * from the deploy's own environment, not from a Resource Graph sweep. And per
 * `DiscoveredResource`'s type, they carry NO power state: that is read
 * separately, from authoritative ARM, by the actuator.
 *
 * A tag read that FAILS produces `tags: null` + `tagsError`, which
 * `resolveOwnership` turns into `indeterminate` — non-pausable. The resource
 * stays running. That is the SHIR idle-stop contract: never act on uncertainty.
 */
export async function discoverFromManifest(
  entries: readonly ManifestEntry[],
  readTags: (resourceId: string) => Promise<Readonly<Record<string, string>> | null>,
): Promise<DiscoveredResource[]> {
  const out: DiscoveredResource[] = [];
  for (const e of entries) {
    let tags: Readonly<Record<string, string>> | null = null;
    let tagsError: string | undefined;
    try {
      tags = await readTags(e.resourceId);
      if (tags == null) tagsError = 'the ARM read returned no tags collection';
    } catch (err) {
      tags = null;
      tagsError = err instanceof Error ? err.message : String(err);
    }
    out.push({
      resourceId: e.resourceId,
      resourceType: e.resourceType,
      name: e.name,
      resourceGroup: e.resourceGroup,
      subscriptionId: e.subscriptionId,
      tags,
      ...(tagsError ? { tagsError } : {}),
      discoverySource: 'deploy-manifest',
    });
  }
  return out;
}



// ---------------------------------------------------------------------------
// Persistence — the snapshot document
// ---------------------------------------------------------------------------

/**
 * The Cosmos discriminator + document id. ONE live snapshot per tenant: the
 * estate has one pause state, so a second concurrent snapshot would be two
 * competing claims about the same resources.
 *
 * The document lives in the existing `maintenance-jobs` container (PK
 * `/tenantId`), which is already a multi-kind sink — `lib/azure/
 * spark-telemetry-audit.ts` stores its `spark-telemetry-audit` doc there the
 * same way, with the same fixed-id + point-read pattern. Reusing it means this
 * feature needs no new Cosmos container and therefore no bicep change to work
 * on an existing deployment.
 */
export const ESTATE_PAUSE_DOC_KIND = 'estate-pause-snapshot';
export const ESTATE_PAUSE_DOC_ID = 'estate-pause:current';

interface EstatePauseDoc {
  id: string;
  tenantId: string;
  kind: typeof ESTATE_PAUSE_DOC_KIND;
  snapshot: EstatePauseSnapshot;
  updatedAt: string;
}

/** Read the current pause snapshot for a tenant, or null when none exists. */
export async function loadPauseSnapshot(tenantId: string): Promise<EstatePauseSnapshot | null> {
  if (!tenantId) return null;
  const { maintenanceJobsContainer } = await import('@/lib/azure/cosmos-client');
  const c = await maintenanceJobsContainer();
  const { resource } = await c.item(ESTATE_PAUSE_DOC_ID, tenantId).read<EstatePauseDoc>();
  if (!resource || resource.kind !== ESTATE_PAUSE_DOC_KIND) return null;
  // Validate on the way IN, not on the way out: `deserializePauseSnapshot`
  // refuses a document whose power state did not come from ARM, and a snapshot
  // we cannot establish the meaning of must not silently drive a resume.
  const { deserializePauseSnapshot } = await import('./pause-state');
  return deserializePauseSnapshot(resource.snapshot);
}

/** Persist (upsert) the current pause snapshot. */
export async function savePauseSnapshot(snapshot: EstatePauseSnapshot): Promise<void> {
  const { maintenanceJobsContainer } = await import('@/lib/azure/cosmos-client');
  const c = await maintenanceJobsContainer();
  const doc: EstatePauseDoc = {
    id: ESTATE_PAUSE_DOC_ID,
    tenantId: snapshot.tenantId,
    kind: ESTATE_PAUSE_DOC_KIND,
    snapshot,
    updatedAt: new Date().toISOString(),
  };
  await c.items.upsert(doc);
}


// ---------------------------------------------------------------------------
// Small helpers shared by the three BFF routes
// ---------------------------------------------------------------------------

// #4243 (+ review round 1) — the drift-token comparator and the discovery
// classification layer live in their own bounded contexts, extracted
// 2026-08-31 when this file crossed the 1500-LOC monolith ceiling
// (scripts/ci/check-file-size.mjs) — the same seam treatment as
// './pause-actuator'. Re-exported verbatim so the three BFF routes and every
// `vi.mock('.../pause-orchestrator')` in the suite keep working unchanged.
export { previewToken, parsePreviewToken, evaluateDrift } from './pause-drift-token';
export type { PreviewTokenInput, ParsedPreviewToken, DriftVerdict } from './pause-drift-token';
export { classifyTagReadFailure, partitionDiscovery } from './pause-discovery-classify';
export type {
  AbsentManifestResource,
  DiscoveryPartition,
  DiscoveryReadFailure,
  TagReadObservationKind,
} from './pause-discovery-classify';

export { createManifestTagReader } from './pause-manifest-tag-reader';

/**
 * Name what is missing rather than echoing a raw failure.
 *
 * deploy-integrity R7: an error must not assert a cause the code did not
 * establish. "ARM threw" is not the same claim as "ARM is not configured", and
 * on 2026-08-05 exactly that substitution ("the tag does not exist" for "I could
 * not reach the registry") sent two investigations down the wrong path. So this
 * states what happened, states what is required, and quotes the raw text.
 */
export function armGateMessage(e: unknown): string {
  const detail = e instanceof Error ? e.message : String(e);
  return (
    'The estate pause surface could not reach the Azure control plane, so no state was read. '
    + 'The Console UAMI (LOOM_UAMI_CLIENT_ID) must be able to acquire an ARM token for this '
    + `deployment. This is NOT a statement that the estate is running or paused. Raw: ${detail.slice(0, 300)}`
  );
}
