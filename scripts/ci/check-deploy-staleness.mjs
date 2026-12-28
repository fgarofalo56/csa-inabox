#!/usr/bin/env node
/**
 * Deploy-staleness check — "merged ≠ deployed".
 *
 * WHY THIS EXISTS (#2775). The #2643 Gov security fix merged on 2026-07-31, but
 * the dispatch-only workflow that APPLIES it last ran on 2026-07-15 — so the
 * exposure stayed live while every signal we had read green: code on main, tests
 * passing, guardrails passing, PR closed, issue closed. A sweep then found THREE
 * deploy paths carrying code that had never been applied, one of which had never
 * executed at all.
 *
 * Nothing in CI asserted that a dispatch-only deploy workflow had actually run
 * since its own code changed. This does.
 *
 * It is the deployment sibling of the "gates that measure nothing" class: the
 * control exists, reads as green, and is not executing.
 *
 * DESIGN NOTES
 *  - Compares each watched workflow's newest SUCCESSFUL run against the most
 *    recent commit touching that workflow OR any path it deploys from (the bicep
 *    module / script it invokes), because a stale bicep module is the same bug.
 *  - Reports days of drift; fails only past a per-entry threshold so ordinary
 *    lag does not cry wolf. A workflow that has NEVER run always fails.
 *  - Read-only. Never dispatches anything: deciding to run a multi-hour Gov
 *    deploy is an operator call, not a CI side effect.
 *  - A path can be DECLARED deliberately dormant (#4144) in
 *    scripts/ci/deploy-path-dispositions.json. Such a row reports ACK — printed
 *    every run with its owner, reason and expiry — instead of failing. Only
 *    `never-run` and `drift` are declarable; a FAILING lane, a DISABLED one, an
 *    UNKNOWN workflow state and an UNREADABLE run history can never be signed
 *    off, and the register itself is audited so an entry that no longer
 *    describes reality is a finding rather than a shrug.
 *
 * Usage:  GITHUB_TOKEN=… node scripts/ci/check-deploy-staleness.mjs [--json]
 * Env:    GITHUB_REPOSITORY (owner/repo) — defaults to the CSA Loom repo.
 *
 * TESTABILITY. The drift comparison is the whole point of this control, so it
 * lives in PURE functions ({@link pickLastRealSuccess}, {@link classifyDrift},
 * {@link decide}) that the self-test drives with fixtures — no gh, no git, no
 * network. The IO (gh run-history, git log) and the reporting stay in main(),
 * which runs only on direct invocation. A guard that has never been SHOWN to
 * fail on real drift is itself the "gate that measures nothing" defect this file
 * exists to catch, so scripts/ci/__tests__/deploy-staleness.test.mjs proves the
 * teeth: run<code ⇒ STALE, run>code ⇒ ok, never-run ⇒ STALE, gh-query-failed ⇒
 * UNKNOWN (never a false green), and the maxDays boundary in both directions.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUD_ESTATES, parseBuildMarker } from './_estate-registry.mjs';
import { classifyPauseDeclaration, PAUSE_DECLARATION_PATH } from './_estate-pause-declaration.mjs';
import {
  auditDispositionRegister,
  classifyDisposition,
  DISPOSITION_PATH,
} from './_deploy-path-disposition.mjs';

/** Repo root, for resolving the estate-pause register. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const REPO = process.env.GITHUB_REPOSITORY || 'fgarofalo56/csa-inabox';

/**
 * Sources of the estate stand-down verdict (#5111), shared by every lane that
 * calls the reusable estate-pause-gate workflow. Editing any of them changes
 * whether a lane applies, so a commit to one without a later real deploy is drift.
 */
const ESTATE_STAND_DOWN_PATHS = [
  '.github/workflows/estate-pause-gate.yml',
  'scripts/ci/estate-pause-state.mjs',
  'scripts/estate-power/estate-power.mjs',
  'scripts/estate-power/token.mjs',
  'scripts/estate-power/contract.mjs',
  // imported by estate-power.mjs (#5691: the hourly-billed compute pass after a verified pause/resume)
  'scripts/estate-power/hourly-compute.mjs',
];

/**
 * Watched deploy paths. `paths` are the sources whose change should trigger a
 * redeploy — the workflow itself PLUS whatever it applies. `maxDays` is how much
 * drift is tolerable before this fails.
 */
export const WATCHED = [
  {
    workflow: 'gov-uc-purview-wire.yml',
    why: 'Deploys loom-unity + Purview wiring into Gov. Carried the #2643 authorization fix undeployed for 15 days.',
    // apps/loom-unity IS a deploy source of this workflow, not a bystander: the
    // `Build loom-unity image on the Gov ACR` step runs
    //   az acr build --file apps/loom-unity/Dockerfile apps/loom-unity
    // so the image the Gov catalog runs is built from that directory and reaches
    // production through this workflow and no other.
    //
    // It was MISSING here until #2775's follow-up, which is the sharpest possible
    // version of this bug: the watchdog written because a #2643 fix sat merged
    // and undeployed did not watch the directory the #2643 fix lives in. Commit
    // b4dcf1e4 (2026-08-04) changed apps/loom-unity for #2643/#2680 and could not
    // have registered as drift. check-deploy-paths-coverage.mjs now asserts this
    // list stays complete.
    paths: [
      '.github/workflows/gov-uc-purview-wire.yml',
      'platform/fiab/bicep/modules/compute/loom-unity-app.bicep',
      'apps/loom-unity/**',
      // refs #3117 — the :v0.1 existence proof after the build now delegates to
      // the shared three-state checker instead of asserting absence from any
      // non-zero `az`. It decides whether this lane wires a LIVE federal estate
      // at a tag it could not verify, so it is a deploy source of this lane.
      'scripts/ci/resolve-acr-digest.sh',
      // refs #3230 — the ACR data-plane token exchange has its own propagation
      // window after the firewall opens, so this lane retries `az acr login`
      // through a shared helper. Editing it changes whether the lane can
      // authenticate at all.
      // #4079 - the ACR data-plane gate. Same argument as acr-login-retry.sh
      // above: it decides whether this lane proceeds into a data-plane call,
      // so a commit here can change what the lane does. check-deploy-paths-
      // coverage flagged its absence the moment the bare `|| echo` call sites
      // adopted it - and neither entry declared acr-dataplane-ready.sh before
      // that either, so this closes a pre-existing gap as well as the new one.
      'scripts/ci/acr-dataplane-gate.sh',
      'scripts/ci/acr-login-retry.sh',
      // The loom-unity deploy step decides its registry pull identity (and may
      // grant AcrPull) through ensure-acr-pull-identity.sh, and waits on and
      // classifies the revision through containerapp-revision-check.sh. A
      // commit to either changes what this lane deploys or whether it stops.
      'scripts/csa-loom/ensure-acr-pull-identity.sh',
      'scripts/csa-loom/containerapp-revision-check.sh',
    ],
    maxDays: 14,
  },
  {
    workflow: 'gov-workspace-identity.yml',
    why: 'The ONLY lane proving workspace-scoped managed identity against real Gov endpoints. Commercial lanes cannot prove it.',
    // This lane APPLIES nothing — it exercises a running Gov Console and records
    // a receipt — so check-deploy-paths-coverage.mjs finds no executable deploy
    // source in it. That is not the same as "nothing to watch".
    //
    // Its `Derive the expected grant matrix from workspace-grants.ts` step does
    //   const SRC = 'apps/fiab-console/lib/azure/workspace-grants.ts';
    //   fs.readFileSync(SRC, 'utf-8')  →  WORKSPACE_GRANTS
    // and then asserts every backend in that matrix was evaluated against live
    // Gov RBAC. So the file IS what this lane certifies: add a backend to
    // WORKSPACE_GRANTS and the last run certified a DIFFERENT matrix — the new
    // backend has never been proven in Gov, which is consequence #2 of #2775.
    // Listed by hand because a readFileSync-of-a-const is not a mechanically
    // detectable deploy shape.
    paths: [
      '.github/workflows/gov-workspace-identity.yml',
      'apps/fiab-console/lib/azure/workspace-grants.ts',
    ],
    maxDays: 30,
  },
  {
    workflow: 'csa-loom-post-deploy-bootstrap.yml',
    why: 'Applies every post-deploy grant + the day-one service wiring (Iceberg catalog, posture Function, Graph app-roles).',
    // This entry watched exactly ONE path — its own YAML — while the workflow
    // executes ~28 scripts/csa-loom/*.sh, applies two bicep templates and
    // publishes two Function-App codebases. Every one of those is a way the
    // estate diverges from main without this entry noticing.
    //
    // Named explicitly rather than as a bare `scripts/csa-loom/**` glob: that
    // directory holds ~90 scripts, most of which this workflow never runs, and a
    // glob would mark this entry stale on edits it does not deploy — cry-wolf,
    // which trains people to ignore the signal (the failure mode of this whole
    // class). check-deploy-paths-coverage.mjs keeps the list honest in the other
    // direction, failing if a NEW source is executed but not listed here.
    //
    // iceberg-catalog-aca.bicep is the #2757 Iceberg deploy #2775 names as never
    // having executed; it was invisible to this watchdog until now.
    paths: [
      '.github/workflows/csa-loom-post-deploy-bootstrap.yml',
      'platform/fiab/bicep/modules/data-plane/iceberg-catalog-aca.bicep',
      'platform/fiab/grafana/**',
      'azure-functions/posture-refresh/**',
      'azure-functions/report-subscriptions/**',
      'scripts/csa-loom/bootstrap-msal-app-reg.sh',
      // #5163 — the bootstrap wires the LHDS control-plane Entra objects through this script.
      'scripts/csa-loom/bootstrap-health-cp-entra.mjs',
      // The bootstrap seeds the automation identity's health.tenant-admin grant through this script.
      'scripts/csa-loom/seed-automation-feature-grant.mjs',
      // ...and its imports (deploy-watched-completeness: every module a watched script imports is watched).
      'scripts/ci/resolve-automation-oid.mjs',
      'scripts/ci/_azure-redact.mjs',
      'scripts/csa-loom/bootstrap-weave-pg.sh',
      // #5748 — the SCIM step runs in-VNet through this driver, which ships the
      // container script and the 409 branch (lookup + entitlement PATCH) into the job.
      'scripts/csa-loom/databricks-scim-invnet-job.sh',
      'scripts/csa-loom/databricks-scim-container.sh',
      'scripts/csa-loom/databricks-scim-patch-existing-sp.sh',
      'scripts/csa-loom/dataverse-add-appuser.sh',
      'scripts/csa-loom/enable-all-diagnostics.sh',
      'scripts/csa-loom/enable-unity-catalog.sh',
      'scripts/csa-loom/ensure-ai-private-endpoints.sh',
      // #4876 — the bootstrap defines the Estate.Power app role + grants it to the
      // deploy SP, and persists the console URL/audience repo variables.
      'scripts/csa-loom/ensure-estate-power-role.mjs',
      'scripts/csa-loom/set-console-repo-vars.mjs',
      'scripts/csa-loom/ensure-search-index.sh',
      // #2929 — the bootstrap refreshes the `loom-docs` Copilot index through
      // this shared driver, so a change to it changes what the bootstrap does.
      'scripts/ci/reindex-loom-docs.sh',
      // Governance W3: the bootstrap reads the Purview scan grants back through this script.
      'scripts/measure/governance-permissions.mjs',
      // Its import chain (deploy-watched-completeness: every imported module is watched).
      'scripts/measure/measure.mjs',
      'scripts/measure/cmd-quote.mjs',
      'scripts/csa-loom/ensure-vpn-dns-resolver.sh',
      'scripts/csa-loom/fix-synapse-spark-storage-access.sh',
      'scripts/csa-loom/grant-console-rbac.sh',
      // #3374 — the bootstrap now INVOKES this script instead of carrying a
      // second, byte-divergent copy of the same five Graph app-role grants
      // inline. Two implementations of one grant list is a drift generator: add
      // a sixth role to the script and the inline copy silently keeps granting
      // five. Now that the workflow executes it, it is a deploy source of this
      // lane and check-deploy-paths-coverage requires this line.
      'scripts/csa-loom/grant-graph-approles.sh',
      'scripts/csa-loom/grant-identity-graph-approles.sh',
      'scripts/csa-loom/grant-purview-datamap-role.sh',
      'scripts/csa-loom/grant-purview-uc-role.sh',
      'scripts/csa-loom/grant-shortcut-graph-approles.sh',
      // #2681 — the bootstrap resolves the estate's Entra app registration
      // through this script when unsealing the DEFAULT-ON loom-unity catalog.
      'scripts/csa-loom/resolve-msal-client-id.sh',
      // #3143 — every DLZ-scoped coordinate the bootstrap uses (subscription,
      // resource group, Synapse + Databricks workspace names) now comes from
      // this resolver instead of from an assumed `single` domain. It was listed
      // BY HAND because extractDeploySources() recognised `bash X.sh` and not
      // `node X.mjs`, so it was invisible to the coverage guard; since #3787 the
      // extractor knows the `node` shape and this line is now MECHANICALLY
      // enforced rather than remembered.
      'scripts/csa-loom/resolve-dlz-coordinates.mjs',
      'scripts/csa-loom/grant-synapse-rbac-invnet-job.sh',
      'scripts/csa-loom/grant-uami-graph-roles.sh',
      'scripts/csa-loom/patch-navigator-env.sh',
      'scripts/csa-loom/provision-databricks-compute.sh',
      'scripts/csa-loom/provision-scc-labels-sidecar.sh',
      'scripts/csa-loom/run-spark-storage-fix-invnet-job.sh',
      'scripts/csa-loom/seed-governance.mjs',
      'scripts/csa-loom/upsert-hub-dns-arecords.sh',
      'scripts/csa-loom/wire-spark-telemetry.sh',
    ],
    maxDays: 21,
  },
  {
    workflow: 'deploy-copilot-evaluator.yml',
    // An undeployed evaluator does not fail — it scores. The nightly
    // copilot-quality-evals gate runs against whatever image the job happens to
    // be on, so stale evaluator code means every nightly run reports quality
    // measured by old logic, in green. #2799's probeErrors/rowsAttempted
    // diagnostic is inert until this runs. Before #2814 the deploy path was a
    // local shell script no workflow executed, which is why it could not appear
    // here at all: this watchdog can only see deploy paths that are workflows.
    why: 'Builds + rolls the loom-copilot-evaluator image. Stale here means the nightly Copilot quality gate scores production with old evaluator logic and still reads green — a gate measuring the wrong thing, not a red X.',
    paths: [
      '.github/workflows/deploy-copilot-evaluator.yml',
      'azure-functions/copilot-evaluator/**',
      'scripts/csa-loom/deploy-copilot-evaluator-job.sh',
    ],
    // Tighter than the 21/30-day entries: this is a single image build plus a
    // job update against one already-provisioned estate — minutes, not a
    // multi-hour Gov deploy — so there is no cost argument for tolerating long
    // drift. Matched to the 14 days of the gov-uc-purview-wire entry, which was
    // set by how long an undeployed fix stayed live unnoticed.
    maxDays: 14,
  },
  // ── The other four deploy-*-job.sh paths (#2816) ─────────────────────────
  // #2815 gave the copilot-evaluator a workflow. It was one of FIVE scripts in
  // the same state; the remaining four were reachable only from a workstation
  // with `az` write access, so they could not appear here at all — this
  // watchdog can only see deploy paths that are workflows. Same 14-day bound
  // as the evaluator, for the same reason: one image build plus a job update
  // against an already-provisioned estate is minutes of work.
  {
    workflow: 'deploy-lineage-extractor.yml',
    why: 'Builds + rolls the loom-lineage-extractor image. bicep creates the JOB but never builds the IMAGE, so stale here means the scheduled extractor keeps running old logic (or no image at all) while every execution still reports Succeeded and lineage quietly stops updating.',
    paths: [
      '.github/workflows/deploy-lineage-extractor.yml',
      'azure-functions/lineage-extractor/**',
      'scripts/csa-loom/deploy-lineage-extractor-job.sh',
    ],
    maxDays: 14,
  },
  {
    workflow: 'deploy-report-subscriptions.yml',
    why: 'Builds + rolls the loom-report-subscriptions image — the delivery runtime for scheduled report subscriptions (WS-C2). bicep creates the JOB but never builds the IMAGE. Stale here is invisible from the outside: subscriptions keep SAVING to Cosmos and the editor keeps showing them as enabled while nothing is delivered, which is exactly how the retired Y1 Function failed for months (its host indexed zero functions, so the timer never fired at all).',
    paths: [
      '.github/workflows/deploy-report-subscriptions.yml',
      'azure-functions/report-subscriptions/**',
      'scripts/csa-loom/deploy-report-subscriptions-job.sh',
    ],
    maxDays: 14,
  },
  {
    workflow: 'deploy-secret-expiry.yml',
    why: 'Builds + rolls the loom-secret-expiry-monitor image — the job that warns BEFORE an MSAL/Key Vault credential expires. Stale here is what the 2026-07-19 sign-in outage looked like from the inside: the credential lapsed, and the thing that should have said so was not running current code.',
    paths: [
      '.github/workflows/deploy-secret-expiry.yml',
      'azure-functions/secret-expiry-monitor/**',
      'scripts/csa-loom/deploy-secret-expiry-job.sh',
    ],
    maxDays: 14,
  },
  {
    workflow: 'deploy-loom-uat.yml',
    // The sharpest of the four: a VALIDATION capability that was itself
    // undeployable. When the job is absent or stale, loom-roll-and-validate
    // either SKIPS its UAT gate outright or grades the roll with an old suite —
    // green either way.
    why: 'Builds + rolls the loom-uat image (the in-VNet Playwright UAT harness). Stale here means loom-roll-and-validate grades every roll with an out-of-date suite, or skips the gate entirely — a roll gate reading green on tests that no longer match the app.',
    paths: [
      '.github/workflows/deploy-loom-uat.yml',
      'apps/fiab-console/Dockerfile.uat',
      'apps/fiab-console/e2e/**',
      'scripts/csa-loom/deploy-loom-uat-job.sh',
      // #3787 — this lane writes LOOM_AUTOMATION_OID into the DEPLOYED job's env
      // YAML, and this script is what produces that value (repo var → carried
      // value from the live job → refuse). It is not a run-shaping helper: the
      // value it resolves is baked into the Container App Job, and a wrong one is
      // an automation identity the console will never accept as tenant admin, so
      // the UAT suite signs in as nobody and the roll gate grades a dead session.
      // Newly VISIBLE to check-deploy-paths-coverage now that it understands
      // `node <path>.mjs`; it was undeclared here purely because nothing could see
      // it.
      'scripts/ci/resolve-automation-oid.mjs',
    ],
    maxDays: 14,
  },
  {
    workflow: 'deploy-loom-verify.yml',
    why: 'Refreshes the loom-verify job. scripts/csa-loom/loom-verify.js is base64-embedded into the job at deploy time, so THIS workflow is the only way that file reaches production — stale here means the API verifier is probing production with a route list that no longer matches it, and passing.',
    paths: [
      '.github/workflows/deploy-loom-verify.yml',
      'scripts/csa-loom/loom-verify.js',
      'scripts/csa-loom/deploy-loom-verify-job.sh',
      // #3787 — same shape as the deploy-loom-uat entry above: the resolved OID
      // is written into the deployed job's env, so this script decides which
      // identity the production verifier authenticates as.
      'scripts/ci/resolve-automation-oid.mjs',
    ],
    maxDays: 14,
  },
  // ── The loom-sharing IMAGE (#2619) ───────────────────────────────────────
  // A rung below the deploy-script class: there, deploy scripts no workflow ran;
  // here, an app IMAGE no workflow built. LU-9 shipped a Dockerfile, a bicep
  // module, a threat model and an entrypoint unit-test job — and nothing ever
  // produced the artifact, so the Container App could not have been created
  // (MANIFEST_UNKNOWN) and every merged byte of the sharing BFF was inert.
  //
  // NOTE ON THE DRY-RUN FILTER: this workflow has no dry-run mode to skip. All
  // three `apply` modes build and push a real image; `build-only` is the mode
  // that closes the prerequisite, not a no-op. So a successful run here always
  // means an artifact was produced, which is exactly what this watchdog should
  // be measuring.
  {
    workflow: 'deploy-loom-sharing.yml',
    why: 'The ONLY thing that builds the loom-sharing image (the OSS Delta Sharing server that gives Azure Government an open-protocol endpoint). Stale here means the deployed sharing server is running packaging that no longer matches the entrypoint/Dockerfile on main — including its fail-closed bearer handling, which is the sole thing standing between a VNet-reachable port and every published share.',
    paths: [
      '.github/workflows/deploy-loom-sharing.yml',
      'apps/loom-sharing/**',
      'platform/fiab/bicep/modules/compute/loom-sharing-app.bicep',
      // refs #3230 — same ACR token-exchange retry as the sibling lanes.
      // #4079 - the ACR data-plane gate. Same argument as acr-login-retry.sh
      // above: it decides whether this lane proceeds into a data-plane call,
      // so a commit here can change what the lane does. check-deploy-paths-
      // coverage flagged its absence the moment the bare `|| echo` call sites
      // adopted it - and neither entry declared acr-dataplane-ready.sh before
      // that either, so this closes a pre-existing gap as well as the new one.
      'scripts/ci/acr-dataplane-gate.sh',
      'scripts/ci/acr-login-retry.sh',
    ],
    maxDays: 14,
  },
  // ── The estate reconcile ITSELF (refs #2775) ─────────────────────────────
  // Every entry above watches one app or job. This one watches the thing that
  // applies the TEMPLATE: deploy-fiab-commercial.yml is the only workflow that
  // runs `az deployment sub create -f platform/fiab/bicep/main.bicep`.
  // full-app-deploy-commercial.yml states in-line that it deliberately does not
  // run the bicep, and console-bluegreen-roll.yml only swaps `--image`. So when
  // this path stops applying, NOTHING is reconciling the estate against main --
  // every bicep change merged since then is inert, and the only visible symptom
  // is a nightly red X that looks identical to the previous night's.
  //
  // That is what happened: the workflow carries a daily `cron: '0 6 * * *'`, and
  // every scheduled run it has ever had failed inside the topology guard in
  // ~30-80s, because the guard tested `inputs.allow_existing_hub` -- an input
  // that does not exist on a schedule event. The last actual application of the
  // admin-plane template was 2026-07-23, and that deployment Failed.
  //
  // WHY 7 DAYS. The other entries are dispatch-only lanes where a couple of
  // weeks of lag is ordinary. This one is SCHEDULED DAILY: if the schedule is
  // working at all, a successful run exists every day and drift sits near zero.
  // 7 days is therefore not a tolerance for normal lag -- it is the assertion
  // that the daily reconcile is running. A week of drift means the cron is dead
  // again, which is precisely the condition that went unnoticed here.
  //
  // NOTE ON THE DRY-RUN FILTER: this workflow's `Provision (idempotent)` step is
  // gated `if: github.event_name == 'schedule' || inputs.run_mode == 'full'`, and
  // run_mode DEFAULTS to whatif-only. So a default dispatch succeeds having
  // applied nothing. Without a marker such a run would clear this entry while
  // deploying nothing -- the exact "green on nothing" shape this file exists to
  // catch. deploy-fiab-commercial.yml therefore sets a `run-name` carrying
  // DRY_RUN_MARKER on whatif-only dispatches, so only real applies count here.
  {
    workflow: 'deploy-fiab-commercial.yml',
    boundary: 'Commercial',
    why: 'The ONLY workflow that applies platform/fiab/bicep/main.bicep to the Commercial estate — every env var, role grant and module the Console depends on reaches production through this path and no other. Stale here means main and the running estate have silently diverged: merged bicep is inert, and the daily cron that should be reconciling it is failing in a way that looks like yesterday.',
    paths: [
      '.github/workflows/deploy-fiab-commercial.yml',
      ...ESTATE_STAND_DOWN_PATHS,
      'platform/fiab/bicep/main.bicep',
      'platform/fiab/bicep/modules/admin-plane/**',
      'platform/fiab/bicep/params/commercial.bicepparam',
      // refs #2958 — the image preflight this lane now runs before applying.
      // Both are genuine deploy sources: assert-acr-image-tags.sh decides
      // whether the apply proceeds at all, and resolve-image-preflight-refs.mjs
      // decides WHICH tags it proves. A change to either can flip this lane from
      // applying to refusing (or, worse, from refusing to applying), so a commit
      // that touches them without a subsequent successful run IS drift.
      'scripts/ci/assert-acr-image-tags.sh',
      'scripts/ci/resolve-image-preflight-refs.mjs',
      // The DLZ adoption pass. These two decide which lake/Databricks/Event Hubs
      // the apply BINDS the Console to, by emitting LOOM_ADOPT_JSON before the
      // param file is expanded. If discovery starts returning nothing, the apply
      // silently reverts to the single-sub convention — which on a multi-sub
      // estate means loomStorageAccount = '' and LOOM_ADLS_ACCOUNT blank again,
      // re-blocking svc-adls, medallion Silver/Gold, sample-data, RTI-export,
      // CSV-imports and the S3 gateway. That is exactly the drift this watchdog
      // exists to catch, so a commit touching either without a subsequent
      // successful run IS drift.
      'scripts/csa-loom/discover-dlz-adopt-plan.sh',
      'scripts/csa-loom/resolve-dlz-coordinates.mjs',
      // #2681 — this lane now resolves the estate's existing Entra app
      // registration into LOOM_MSAL_CLIENT_ID before applying, because that id is
      // both the sign-in client AND the audience admin-plane/main.bicep pins on
      // the DEFAULT-ON loom-unity catalog. If this script starts returning
      // nothing, the apply blanks sign-in and RE-SEALS a working catalog — so a
      // commit touching it without a subsequent successful run is drift.
      'scripts/csa-loom/resolve-msal-client-id.sh',
      // #3056 — the same shape as resolve-msal-client-id.sh above, for the
      // shared internal trust token. This lane now resolves the estate's LIVE
      // `loom-internal-token` and passes it as `loomInternalTokenValue` so the
      // apply ADOPTS it. If this script starts returning nothing, the apply
      // MINTS a fresh token instead (bicep derives it from loomGeneratedSecretSeed,
      // whose ARM default is newGuid()), stranding every consumer job and the
      // LOOM_INTERNAL_TOKEN Actions secret — which is exactly how 153/153 eval
      // probes 401'd on 2026-08-06. A commit touching it without a subsequent
      // successful run IS drift.
      'scripts/csa-loom/resolve-internal-token.sh',
      // #3203 — the Front Door -> ACA env private-endpoint approval. It moved out
      // of an ARM deploymentScript (which could not run under a policy denying
      // shared-key storage, and whose az command does not support
      // Microsoft.App/managedEnvironments anyway) into this lane. Front Door
      // answers 504 while that connection is Pending, so a change here changes
      // whether the deployed estate is reachable at all.
      'scripts/csa-loom/approve-cae-private-endpoints.sh',
      // #3714 — the ACR compliance tags moved OUT of the template and into this
      // lane. They cannot be declared in bicep at all: `tags:` on the registry
      // PUT-replaces the dictionary and erases the `loomAcrFw*` firewall-lease
      // mutex mid-apply (#3676), and a declarative `Microsoft.Resources/tags`
      // resource has to read its own id, which ARM rejects as a circular
      // dependency (#3714). So this script is now the ONLY thing that tags the
      // registry, and a commit touching it without a subsequent successful run
      // leaves the estate's compliance tagging diverged from what the repo says
      // it should be — exactly the drift this watchdog exists to catch.
      'scripts/csa-loom/apply-acr-compliance-tags.sh',
      // refs #3230 — the ACR data-plane token exchange has its own propagation
      // window after the firewall opens, so this lane retries `az acr login`
      // through a shared helper. Editing it changes whether the lane can
      // authenticate at all.
      'scripts/ci/acr-login-retry.sh',
      // ── #3787: the `node <path>.mjs` sources this lane has always executed ──
      // Every one of these was invisible to check-deploy-paths-coverage, because
      // its extractor knew `bash X.sh` and not `node X.mjs`. They are NOT a new
      // dependency — the workflow has been running them — they were simply
      // undeclared, so a commit to any of them could never register as drift on
      // the ONLY lane that applies main.bicep to Commercial.
      //
      // Each is here because it DECIDES SOMETHING THE APPLY DOES, not because it
      // is executed. The three node sources on this lane that do NOT are named
      // CI_PLUMBING in the coverage guard instead — deploy-retry.mjs and
      // deploy-classify.mjs (they shape how a FAILING run behaves, not what a
      // successful one deploys) and preflight-policy-restrictions.mjs (invoked
      // `--advisory`; it prints which policies govern the scope and cannot refuse
      // the apply). Each of those loans states the boundary it does not cross.
      //
      //   deploy-fiab-guard.mjs        decides deploy_apps_enabled + deploy_sub —
      //                                the deploy's most consequential outputs.
      //   reconcile-resolve.mjs        decides the reconcile REGION and upgrades
      //                                deployAppsEnabled after pinning appImageTags.
      //   reconcile-policy.mjs         the scheduled reconcile's decision logic,
      //                                including the teardown invariant.
      //   deploy-input-safety.mjs      REFUSES inputs that would tear down or
      //                                mis-target the estate.
      //   bootstrap-admin-principal.mjs REFUSES a bootstrap tenant-admin binding
      //                                that matches no human.
      //   assert-lake-binding.mjs      REFUSES an apply that would DELETE the live
      //                                lake env vars (#3701).
      //   probe-lake-grant-rights.mjs  decides whether the cross-sub lake grant
      //                                pass is armed at all.
      //   preflight-brownfield-adopt.mjs emits existingVpnGatewayName /
      //                                apimGatewayDnsLinkName — template PARAMS.
      //   preflight-private-dns-links.mjs adopt-or-fail on the hub VNet's zone
      //                                links; it can stop the apply.
      'scripts/ci/deploy-fiab-guard.mjs',
      'scripts/ci/reconcile-resolve.mjs',
      'scripts/ci/reconcile-policy.mjs',
      'scripts/ci/deploy-input-safety.mjs',
      'scripts/ci/bootstrap-admin-principal.mjs',
      'scripts/ci/assert-lake-binding.mjs',
      'scripts/csa-loom/probe-lake-grant-rights.mjs',
      'scripts/csa-loom/preflight-brownfield-adopt.mjs',
      'scripts/csa-loom/preflight-private-dns-links.mjs',
      // ── #3786 (routed from PR #3888) — the estate preflights come to COMMERCIAL
      // #3786 is the finding that Commercial carries the same latent stopped-ADX
      // and DNS-immutability exposure that broke GCC-High for nine consecutive
      // runs. PR #3888 ports the three GCC-High controls onto this lane, and they
      // are the same class already watched there: one MUTATES the estate (starts a
      // stopped ADX cluster), one decides `dnsResolverInboundStaticIp` — a value
      // ARM treats as IMMUTABLE — and one REFUSES an apply that would move a live
      // Container App onto a tag nobody asked for.
      //
      // WORTH RECORDING: the routed patch that surfaced #3888's other new sources
      // did not mention this lane at all, and the guard could not have prompted
      // anyone — all three are `node`-invoked, so the pre-#3787 extractor saw NONE
      // of them and reported no GAP for Commercial. Two independent misses of the
      // same blind spot, in one change.
      'scripts/ci/ensure-adx-cluster-running.mjs',
      'scripts/ci/resolve-dns-inbound-allocation.mjs',
      'scripts/ci/assert-no-silent-image-tag-revert.mjs',
      // ── #4253 — the program budget's IMMUTABLE start date ─────────────────
      // The exact class of resolve-dns-inbound-allocation.mjs above, and watched
      // for the same stated reason: it DECIDES a value ARM treats as IMMUTABLE.
      // `timePeriod.startDate` on Microsoft.Consumption/budgets cannot be
      // updated after creation, so what this script resolves determines whether
      // the apply succeeds or dies on a 400 — and it died on exactly that for
      // eight consecutive days once `utcNow('yyyy-MM-01')` crossed a month
      // boundary. main.bicep declares the budget ONLY when this script produced
      // a value, so editing it can also silently remove a resource from the
      // deployment.
      //
      // It is NOT CI_PLUMBING, by the boundary the plumbing loans state: those
      // are "shapes how a run behaves, deploys nothing". This one decides a
      // property value that reaches Azure, and decides whether a resource is
      // declared at all. A commit touching it without a subsequent successful
      // run IS drift.
      'scripts/ci/resolve-program-budget-start-date.mjs',
      // #5346 - resolves the console health binding the *.bicepparam files read; it decides what the apply renders.
      'scripts/csa-loom/resolve-health-console-binding.sh',
      // ── #3948 — the AAS preflight, the ADX preflight's exact sibling ──────
      // Same class as ensure-adx-cluster-running.mjs above and watched for the
      // same reason: it MUTATES the estate. It resumes a Paused Analysis
      // Services server so `admin-plane` can write its asAdministrators, and it
      // can REFUSE the apply outright on a state no resume resolves. Either
      // half changes what this lane does to Azure, so a commit touching it
      // without a subsequent successful run IS drift.
      //
      // It is NOT CI_PLUMBING. The plumbing loans in the coverage guard are all
      // "shapes how a run behaves, deploys nothing" (deploy-retry.mjs,
      // deploy-classify.mjs, preflight-policy-restrictions.mjs). This one
      // issues `az resource invoke-action --action resume` against a live
      // server and gates the workflow's re-suspend step — it crosses exactly
      // the boundary those loans state they do not.
      'scripts/ci/ensure-aas-server-settled.mjs',
      // The shared absence rule the two preflights import. Hand-listed for the
      // same reason as on the sovereign lanes: an imported module is invisible to
      // every execution shape, #3787 included.
      'scripts/ci/_arm-absence.mjs',
      // Same import edge, second module (#3786): the shared az-failure classifier
      // that decides whether a failed read is transient (retry), denied, capacity
      // or unknown. It gates whether the preflight retries or fails the deploy.
      'scripts/ci/_az-failure-class.mjs',
      // Same import edge, third module: the estate-pause register reader the ADX
      // preflight imports to tell a DELIBERATELY stopped cluster from a broken
      // one. It is the strongest of the three — the other two decide how the
      // preflight REACTS to a failure; this one decides whether the lane stands
      // down and applies NOTHING at all. Editing it changes what reaches Azure,
      // so a commit touching it without a subsequent successful run IS drift,
      // for exactly the reason the two above are watched.
      'scripts/ci/_estate-pause-declaration.mjs',
      // #4672 - the pre-apply step that deletes VMs on a retired marketplace image
      // (Azure refuses an in-place imageReference change). It decides whether the
      // apply can succeed on a brownfield estate, so it is a deploy source.
      'scripts/csa-loom/replace-retired-image-vms.mjs',
      'scripts/ci/retired-vm-images.json',
    ],
    maxDays: 7,
  },
  // ── THE SOVEREIGN RECONCILES (cloud-parity.md) ───────────────────────────
  // The entry above watches the Commercial half of `az deployment sub create -f
  // platform/fiab/bicep/main.bicep`. The GCC-High and GCC halves were watched by
  // NOTHING, which made this file's own output a cloud-parity violation: on
  // 2026-08-11 run 31503308453 printed thirteen rows, `ok` against
  // deploy-fiab-commercial.yml, and NOT ONE sovereign lane — while
  // deploy-fiab-gcch.yml had failed six times that same day (14:42, 12:17,
  // 10:41, 07:26, 06:25, 02:59; the newest, 31503034931, inside the topology
  // guard) and deploy-fiab-gcc.yml had been `disabled_manually` since
  // 2026-08-08. Commercial drift was measured; sovereign drift was not
  // measurable at all, so "the sovereign estates are fine" and "nothing is
  // looking at the sovereign estates" produced the identical output.
  //
  // WHY THIS IS THE LOUDEST GAP IN THE TABLE, not merely the widest. When these
  // rows were written, ESTATES below probed Commercial's /build-marker.txt and
  // said out loud that it could not see Gov (private ingress, no public
  // marker), so for a sovereign boundary these rows were the ONLY automated
  // statement that merged bicep had reached the estate.
  //
  // THAT PARENTHESIS WAS FALSE, and #3730 is what it cost. The Gov console's
  // marker answers 200 unauthenticated; the estate was 251 commits and seven
  // days behind while this file asserted it was unmeasurable. ESTATES now
  // carries BOTH clouds, so these rows are no longer the only sovereign signal
  // — they are the "did the lane run" half, and the estate probe is the "did it
  // land" half. Keep both: a lane can succeed having deployed nothing (that is
  // R1's silently-broken case), and an estate can be current because someone
  // rolled it by hand. Neither implies the other.
  //
  // THE DEFERRAL RATIONALE THAT CAME WITH THIS WORK DOES NOT SURVIVE THE TREE.
  // It said adding these entries "makes loom-guardrails permanently red on every
  // PR". Measured: nothing but .github/workflows/deploy-staleness.yml invokes
  // check-deploy-staleness.mjs, that workflow's own header states "Deliberately
  // NOT a required PR check", it is schedule (`47 13 * * *`) + dispatch, and it
  // had already exited 1 on each of its last five daily runs. Registering these
  // adds no PR blocking whatsoever; it adds two rows to a report that was
  // already red for Commercial reasons. A row that reads STALE from its first
  // day is the intended reading here, exactly as it was for
  // loom-dataplane-roll.yml above — deploy-integrity R3: a deploy path that has
  // never run, or that is switched off, is the loudest case of drift and never a
  // silent pass.
  //
  // WHY 7 DAYS, both entries. Same argument as deploy-fiab-commercial: these are
  // SCHEDULED DAILY (10:00 UTC / 08:00 UTC). If the schedule works at all a
  // successful run exists every day and drift sits near zero, so 7 is not a
  // tolerance for ordinary lag — it is the assertion that the daily sovereign
  // reconcile is running.
  //
  // WHAT IS DELIBERATELY *NOT* IN EITHER PATH LIST:
  //   * the reusable workflows these lanes call (`gov-provision-streaming-
  //     migrate.yml` on gcch, `csa-loom-post-deploy-bootstrap.yml` on both).
  //     The bootstrap already has its own WATCHED entry, and both are dispatched
  //     independently — listing a callee's YAML here would mark this lane stale
  //     on a change another run already applied, i.e. cry-wolf, the failure mode
  //     this whole file is about. That gov-provision-streaming-migrate.yml is
  //     itself unwatched is a real and separate gap; it is named here rather
  //     than papered over from this entry.
  //   * scripts/ci/deploy-retry.mjs and scripts/ci/deploy-classify.mjs. They
  //     shape how a failing run behaves, not what a successful run deploys, and
  //     deploy-fiab-commercial.yml — which executes both — does not list them
  //     either. One rule, three lanes. Since #3787 that position is no longer
  //     prose in this comment: both are named CI_PLUMBING entries in
  //     check-deploy-paths-coverage.mjs, each carrying the boundary the loan does
  //     NOT cross, so the reasoning is asserted rather than restated.
  {
    workflow: 'deploy-fiab-gcch.yml',
    boundary: 'GCC-High',
    why: 'The ONLY workflow that applies platform/fiab/bicep/main.bicep to the GCC-High (Azure Government) estate — every env var, role grant and module the sovereign Console depends on reaches production through this path and no other. Databricks Unity Catalog has no Gov endpoint, so this is also the lane that adopts and re-points the loom-unity catalog that IS the sovereign catalog story (cloud-parity.md). Stale, failing or disabled here means merged bicep is inert in the boundary that can least afford it. This row is the "did the deploy lane RUN" half of the sovereign signal; the ESTATES probe of the Gov console\'s live /build-marker.txt is the "did it LAND" half (#3730). Neither implies the other: a lane can succeed having deployed nothing, and an estate can be current because someone rolled it by hand.',
    paths: [
      '.github/workflows/deploy-fiab-gcch.yml',
      ...ESTATE_STAND_DOWN_PATHS,
      'platform/fiab/bicep/main.bicep',
      // Same reasoning as the Commercial entry: main.bicep composes the admin
      // plane, and a module change there is applied by this lane and no other.
      'platform/fiab/bicep/modules/admin-plane/**',
      // The param file is a deploy source, and an invisible one: the detector in
      // check-deploy-paths-coverage.mjs recognises `--template-file`, not
      // `--parameters`, so this has to be listed by hand. It decides what the
      // apply actually deploys into GCC-High (deployAppsEnabled, the backend
      // set, the image tags), so a commit here with no subsequent successful run
      // IS drift — the same reason params/commercial.bicepparam is listed above.
      'platform/fiab/bicep/params/gcc-high.bicepparam',
      // The NON-dlz-attach branch of this lane does not run `az deployment sub
      // create` at all — it runs `azd provision` from platform/fiab/azd, and
      // azure.yaml is what tells azd which template (`infra.path: ../bicep`,
      // `module: main`) and which services to provision. `azd provision` is not
      // a detected shape, so this is hand-listed. It is load-bearing, not
      // decorative: wrong service paths in this file killed gcch run 31490493159
      // before ARM was ever reached.
      'platform/fiab/azd/azure.yaml',
      // Both preflights are gates that decide whether the apply proceeds at all
      // — and on this lane refusing is the SAFE outcome, because the deploy
      // ADOPTS live federal Container Apps and re-points them at a tag. A change
      // that flips either from refusing to applying is a change to what reaches
      // the estate.
      'scripts/ci/assert-acr-image-tags.sh',
      'scripts/csa-loom/preflight-image-tags.sh',
      // #3754 — the two ESTATE preflights, listed for exactly the reason the two
      // above are: they are gates that decide whether the apply proceeds at all.
      // One additionally decides a parameter VALUE that reaches the estate —
      // `dnsResolverInboundStaticIp`, on a property ARM treats as IMMUTABLE, so a
      // change to how it classifies a read changes what is deployed, not merely
      // whether. The other MUTATES the estate (it starts a stopped ADX cluster)
      // before the apply.
      //
      // THEY WERE HAND-LISTED BECAUSE THE COVERAGE GUARD COULD NOT SEE THEM — AND
      // THAT IS NO LONGER TRUE (#3787, fixed). The note that stood here read:
      //
      //     "Measured with the repo's own extractDeploySources() over this
      //      workflow: 8 sources detected, neither of these among them. Its
      //      shapes are `.sh`, `-f/--template-file`, `--file <dockerfile>`, an
      //      `az acr build` context line, and `--definition "@path"` — `node
      //      <path>.mjs` is not one of them, so check-deploy-paths-coverage
      //      passes VACUOUSLY here rather than catching the omission."
      //
      // It was accurate when written and it is the reason the omission could
      // exist. extractDeploySources() now recognises `node <path>.(mjs|cjs|js)`,
      // so these two are DETECTED and the coverage guard would fail if either
      // were dropped from this list. The hazard the note described — someone
      // widening ABSENCE_CODES so an RBAC denial reads as greenfield, with the
      // watchdog reporting no GCC-High drift — is now mechanically closed rather
      // than closed by whoever remembered to add a line here.
      'scripts/ci/resolve-dns-inbound-allocation.mjs',
      'scripts/ci/ensure-adx-cluster-running.mjs',
      // #4253, ported to this lane for the reason cloud-parity.md gives: the
      // program budget's `timePeriod.startDate` is IMMUTABLE on EVERY boundary,
      // and programBudgetEnabled defaults true, so this lane carries the same
      // bomb on its own month boundary. This script decides that value — and
      // whether main.bicep declares the budget at all — so it is watched here
      // exactly as resolve-dns-inbound-allocation.mjs is.
      'scripts/ci/resolve-program-budget-start-date.mjs',
      // #5346 - resolves the console health binding the *.bicepparam files read; it decides what the apply renders.
      'scripts/csa-loom/resolve-health-console-binding.sh',
      // The shared rule BOTH of the above import to tell "definitely absent"
      // from "I could not read it". Editing it changes both preflights at once,
      // which is the point of sharing it — and the reason it has to be watched
      // alongside them rather than trusted to ride along.
      'scripts/ci/_arm-absence.mjs',
      // Same import edge, second module (#3786): the shared az-failure classifier
      // that decides whether a failed read is transient (retry), denied, capacity
      // or unknown. It gates whether the preflight retries or fails the deploy.
      'scripts/ci/_az-failure-class.mjs',
      // Same import edge, third module: the estate-pause register reader the ADX
      // preflight imports to tell a DELIBERATELY stopped cluster from a broken
      // one. It is the strongest of the three — the other two decide how the
      // preflight REACTS to a failure; this one decides whether the lane stands
      // down and applies NOTHING at all. Editing it changes what reaches Azure,
      // so a commit touching it without a subsequent successful run IS drift,
      // for exactly the reason the two above are watched.
      'scripts/ci/_estate-pause-declaration.mjs',
      // #4233 round 2 — the JOB-level half of that same register read. The ADX
      // preflight's `estate_paused` is only reachable inside `deploy-validate`,
      // behind the gcc-high-deploy approval gate; `build-gov-images` runs BEFORE
      // it and MUTATES the estate (it acquires the sovereign ACR's firewall
      // lease at publicNetworkAccess=Enabled and `az acr build`s loom-migrate +
      // loom-risingwave into the GCC-High registry — measured on runs
      // 34138038567 and 33111419147). This script is what lets that job stand
      // down with no Azure credential, so editing it decides whether two images
      // reach the sovereign registry: a deploy source by the same argument as
      // the four above, not merely a gate on one.
      'scripts/ci/estate-pause-declared.mjs',
      // #3203 — Front Door answers 504 while the ACA private-endpoint connection
      // is Pending, so this decides whether the deployed sovereign estate is
      // reachable at all.
      'scripts/csa-loom/approve-cae-private-endpoints.sh',
      // #3714 — the ACR compliance tags moved OUT of the template and into this
      // lane. They cannot be declared in bicep at all: `tags:` on the registry
      // PUT-replaces the dictionary and erases the `loomAcrFw*` firewall-lease
      // mutex mid-apply (#3676), and a declarative `Microsoft.Resources/tags`
      // resource has to read its own id, which ARM rejects as a circular
      // dependency (#3714). So this script is now the ONLY thing that tags the
      // registry, and a commit touching it without a subsequent successful run
      // leaves the estate's compliance tagging diverged from what the repo says
      // it should be — exactly the drift this watchdog exists to catch.
      'scripts/csa-loom/apply-acr-compliance-tags.sh',
      // #3056 / #2681 — the two adoption resolvers. If either starts returning
      // nothing, this apply re-mints the internal trust token (stranding every
      // holder) or blanks LOOM_MSAL_CLIENT_ID (taking sovereign sign-in dark),
      // which is precisely what the ACA template-rewrite drop did to GCC-High
      // before they were wired.
      'scripts/csa-loom/resolve-internal-token.sh',
      'scripts/csa-loom/resolve-msal-client-id.sh',
      // #5533 - the bootstrap admin OID is now PRODUCED on this lane (resolver)
      // and refused unless it classifies as a human (bootstrap-admin-principal).
      // The resolver decides loomTenantAdminOid, i.e. who can open /admin/* on the
      // console this lane renders; its two imports decide what it reads and prints.
      'scripts/ci/resolve-bootstrap-admin-oid.mjs',
      'scripts/ci/bootstrap-admin-principal.mjs',
      'scripts/ci/resolve-automation-oid.mjs',
      'scripts/ci/_azure-redact.mjs',
      // #3787 — the two image-tag decisions on this lane, newly VISIBLE now that
      // the coverage guard understands `node <path>.mjs`. Both are the same class
      // as the preflights above: they decide WHAT reaches the sovereign estate.
      //   adopt-image-tags.mjs  resolves every appImageTags entry FROM THE RUNNING
      //                         estate and exports it into $GITHUB_ENV, so it is
      //                         literally the source of the tags this apply writes.
      //   assert-no-silent-image-tag-revert.mjs  REFUSES an apply that would move a
      //                         live Container App onto a tag nobody asked for.
      //                         Weakening it re-opens #3161: a full Gov deploy that
      //                         succeeds while flattening SHA-pinned apps to v0.1.
      'scripts/ci/adopt-image-tags.mjs',
      'scripts/ci/assert-no-silent-image-tag-revert.mjs',
      // ── #3380 (routed from PR #3888) — brownfield adopt discovery ──────────
      // The Batch A change ports adopt-discovery into the sovereign lanes, which
      // gives this entry three new deploy sources. They are listed HERE, ahead of
      // that merge, because the file they belong in is owned by this lane and a
      // shared-file edit has to be sequenced, never parallelised.
      //
      // These are deploy sources in the strongest sense: discover-dlz-adopt-plan
      // composes LOOM_ADOPT_JSON, which gcc-high.bicepparam reads at bicep-COMPILE
      // time, so it decides parameter VALUES that reach the estate — including
      // loomStorageAccount, whose emptiness does not leave the running console
      // alone but REMOVES seven LOOM_*_URL env vars from it (#3701).
      // resolve-dlz-coordinates supplies the coordinates that discovery runs
      // against, and reconcile-policy decides which image tag the apply writes.
      //
      // MEASURED, and worth recording because only ONE of the three was visible:
      // check-deploy-paths-coverage flagged discover-dlz-adopt-plan.sh and said
      // NOTHING about the two `.mjs` files — the #3787 blindness this same PR
      // fixes. Fixing only what went red would have left two deploy-critical
      // scripts silently unwatched, which is the vacuous-pass class the guard
      // exists to catch, one rung down.
      'scripts/csa-loom/discover-dlz-adopt-plan.sh',
      'scripts/csa-loom/resolve-dlz-coordinates.mjs',
      'scripts/ci/reconcile-policy.mjs',
      // #4672 - the pre-apply step that deletes VMs on a retired marketplace image
      // (Azure refuses an in-place imageReference change). It decides whether the
      // apply can succeed on a brownfield estate, so it is a deploy source.
      'scripts/csa-loom/replace-retired-image-vms.mjs',
      'scripts/ci/retired-vm-images.json',
    ],
    maxDays: 7,
  },
  {
    workflow: 'deploy-fiab-gcc.yml',
    boundary: 'GCC',
    why: 'The ONLY workflow that applies platform/fiab/bicep/main.bicep to the GCC estate (Azure public cloud under GCC M365 identity). It is `disabled_manually` as of 2026-08-08 — its 08:00 UTC cron therefore cannot fire, so GCC accrues drift forever and nothing anywhere said so. Registering it is what turns "switched off" from an invisible state into a named row: classifyWorkflowState reports the disablement separately from the drift, because "the reconcile is off" and "the reconcile is behind" have different fixes.',
    paths: [
      ...ESTATE_STAND_DOWN_PATHS,
      // #4224 - this lane now resolves the estate's existing Entra app-reg
      // client id BEFORE rendering the console template, like the three sibling
      // console lanes already did. That makes the resolver a deploy source of
      // THIS entry: a commit to it changes whether gcc renders a real client id
      // or an empty one, and an empty one takes sign-in dark. check-deploy-paths-
      // coverage flagged its absence the moment the step was added.
      'scripts/csa-loom/resolve-msal-client-id.sh',
      // #5533 - the bootstrap admin OID is now PRODUCED on this lane (resolver)
      // and refused unless it classifies as a human (bootstrap-admin-principal).
      // The resolver decides loomTenantAdminOid, i.e. who can open /admin/* on the
      // console this lane renders; its two imports decide what it reads and prints.
      'scripts/ci/resolve-bootstrap-admin-oid.mjs',
      'scripts/ci/bootstrap-admin-principal.mjs',
      'scripts/ci/resolve-automation-oid.mjs',
      'scripts/ci/_azure-redact.mjs',
      '.github/workflows/deploy-fiab-gcc.yml',
      'platform/fiab/bicep/main.bicep',
      'platform/fiab/bicep/modules/admin-plane/**',
      // Hand-listed for the same reason as gcc-high.bicepparam above:
      // `--parameters` is not a detected deploy shape.
      'platform/fiab/bicep/params/gcc.bicepparam',
      // The azd branch of this lane provisions from platform/fiab/azd — see the
      // gcch entry for why azure.yaml is a deploy source and why it has to be
      // hand-listed.
      'platform/fiab/azd/azure.yaml',
      'scripts/csa-loom/approve-cae-private-endpoints.sh',
      // #3714 — the ACR compliance tags moved OUT of the template and into this
      // lane. They cannot be declared in bicep at all: `tags:` on the registry
      // PUT-replaces the dictionary and erases the `loomAcrFw*` firewall-lease
      // mutex mid-apply (#3676), and a declarative `Microsoft.Resources/tags`
      // resource has to read its own id, which ARM rejects as a circular
      // dependency (#3714). So this script is now the ONLY thing that tags the
      // registry, and a commit touching it without a subsequent successful run
      // leaves the estate's compliance tagging diverged from what the repo says
      // it should be — exactly the drift this watchdog exists to catch.
      'scripts/csa-loom/apply-acr-compliance-tags.sh',
      'scripts/csa-loom/resolve-internal-token.sh',
      // ── #3380 / #3449 (routed from PR #3888) ──────────────────────────────
      // Same adopt-discovery pair as the gcch entry above, for the same reason.
      'scripts/csa-loom/discover-dlz-adopt-plan.sh',
      'scripts/csa-loom/resolve-dlz-coordinates.mjs',
      // The ADX preflight MUTATES the estate (it starts a stopped cluster) and
      // gates whether the apply proceeds at all — the #3449 defect, ported to
      // this lane so GCC does not carry it unmitigated (cloud-parity.md).
      'scripts/ci/ensure-adx-cluster-running.mjs',
      // #4253, ported here for the same cloud-parity reason. The program
      // budget's `timePeriod.startDate` is IMMUTABLE, this script decides it,
      // and main.bicep declares the budget only when it produced a value. GCC
      // is supported-in-code and never exercised, so the failure would fire on
      // the FIRST run after re-enablement — the worst moment to find it, and
      // the same argument gcc.bicepparam already records for its MSAL wiring.
      'scripts/ci/resolve-program-budget-start-date.mjs',
      // #5346 - resolves the console health binding the *.bicepparam files read; it decides what the apply renders.
      'scripts/csa-loom/resolve-health-console-binding.sh',
      // ── #3948, ported to this lane by #4098 ───────────────────────────────
      // The AAS preflight, watched here for exactly the reason the Commercial
      // entry gives: it MUTATES the estate. It resumes a Paused Analysis
      // Services server so `admin-plane` can write its asAdministrators, it can
      // REFUSE the apply outright on a state no resume resolves, and its
      // `aas_resumed` output gates this lane's always() re-suspend — so a
      // change to it can also leave an S1 billing after the job ends. It is NOT
      // CI_PLUMBING (the plumbing loans are all "shapes how a run behaves,
      // deploys nothing"); this one issues `az resource invoke-action --action
      // resume` against a live server.
      //
      // GCC needs it BECAUSE it is exposed by default, not by choice:
      // main.bicep defaults `aasEnabled` true and params/gcc.bicepparam sets it
      // nowhere, while gcc-high/il5 set it false. Its only repo-relative import,
      // scripts/ci/_az-failure-class.mjs, is already listed below.
      'scripts/ci/ensure-aas-server-settled.mjs',
      // The shared rule it imports to tell "definitely absent" from "I could not
      // read it". HAND-LISTED, and the distinction matters: it is `import`ed, not
      // `node`-invoked, so it is NOT a mechanically-detected source even with the
      // #3787 fix in place. (The routed patch listed it as a #3787 blind spot;
      // measured, it is a different and narrower gap — an imported module, which
      // no execution shape can see.) Editing it changes the preflight's verdict
      // on both lanes at once, which is exactly why it is watched beside them
      // rather than trusted to ride along — the same argument the gcch entry
      // already makes for this file.
      'scripts/ci/_arm-absence.mjs',
      // Same import edge, second module (#3786): the shared az-failure classifier
      // that decides whether a failed read is transient (retry), denied, capacity
      // or unknown. It gates whether the preflight retries or fails the deploy.
      'scripts/ci/_az-failure-class.mjs',
      // Same import edge, third module: the estate-pause register reader the ADX
      // preflight imports to tell a DELIBERATELY stopped cluster from a broken
      // one. It is the strongest of the three — the other two decide how the
      // preflight REACTS to a failure; this one decides whether the lane stands
      // down and applies NOTHING at all. Editing it changes what reaches Azure,
      // so a commit touching it without a subsequent successful run IS drift,
      // for exactly the reason the two above are watched.
      'scripts/ci/_estate-pause-declaration.mjs',
    ],
    maxDays: 7,
  },
  // ── IL5: THE LANE NOTHING WAS WATCHING ───────────────────────────────────
  // Found while routing PR #3888's new deploy sources: adding a source to
  // deploy-fiab-il5.yml produced NO gap from check-deploy-paths-coverage. Not
  // because IL5 was covered — because IL5 WAS NOT IN THIS TABLE AT ALL. Fifteen
  // entries, and the DoD boundary was not one of them, so for that estate
  // "everything is fine" and "nothing is looking" produced identical output.
  //
  // Same shape, and the same argument, as the note above the two sovereign
  // reconciles: on 2026-08-11 this file printed thirteen rows and not one
  // sovereign lane while GCC-High had failed six times that day. GCC-High and GCC
  // were added then; IL5 was missed, and it is the boundary with the least margin
  // (cloud-parity.md: a capability that works in Commercial and not in a
  // sovereign boundary is INCOMPLETE, not "Commercial-first"). Every other
  // IL5-aware control in this repo already enumerates it —
  // check-tenant-admin-binding.mjs, check-appimagetags-coverage.mjs,
  // check-teardown-not-on-schedule.mjs, roll-plan.mjs,
  // __tests__/bicepparam-env-reaches-deploy.test.mjs — so the omission was
  // inconsistency with an established convention, not a design choice.
  //
  // WHY THIS ENTRY AND ITS `run-name:` LANDED IN ONE COMMIT. They are a single
  // atomic change split across two lanes' files, and either half alone reddens
  // main. Registering IL5 while the workflow had no run-name fails the
  // DRY_RUN_MARKER contract (a default `whatif-only` dispatch succeeds having
  // applied nothing, and would clear a drift it did not close). Adding the
  // run-name while IL5 stays unregistered expires the completeness suite's
  // exclusion predicate and fails THAT. Ordering cannot fix a deadlock, so
  // .github/workflows/deploy-fiab-il5.yml was transferred to this lane for that
  // ONE line, under the OMNIBUS master's §6 cross-lane procedure. The line is
  // byte-identical to the one authored on #3888 (transplanted, not retyped — it
  // carries an em dash, and this repo has an incident where such a needle
  // silently stopped matching after a cp1252 round-trip).
  //
  // THIS ROW READS "NEVER RUN" FROM ITS FIRST DAY, AND THAT IS THE POINT.
  // deploy-integrity.md R3: a deploy path that has never run is the LOUDEST case
  // of drift, never a silent pass. Same rationale that registered
  // loom-dataplane-roll.yml and deploy-fiab-gcc.yml (`disabled_manually`). It
  // blocks no pull request: deploy-staleness.yml is schedule + dispatch and its
  // own header states it is deliberately not a required check.
  //
  // WHY maxDays: 30 AND NOT 7. The other three reconciles are SCHEDULED DAILY, so
  // 7 days is not a lag tolerance there — it is the assertion that the cron ran.
  // IL5 has NO cron at all (workflow_dispatch only) and sits behind an
  // `il5-deploy` environment approval, so a 7-day bound would assert a cadence
  // this lane has never claimed to have. The row fails today on NEVER RUN, which
  // is the true statement; maxDays only governs once a first real run exists.
  //
  // THE PATHS ARE THE UNION OF TWO TREE STATES, deliberately. Measured: IL5
  // executes 11 sources on this branch and 15 once #3888 lands. main has to be
  // green after EACH merge, so the four #3888 introduces are declared here now —
  // they are inert until that PR lands and correct the moment it does.
  {
    workflow: 'deploy-fiab-il5.yml',
    boundary: 'IL5',
    why: 'The ONLY workflow that applies platform/fiab/bicep/main.bicep to the DoD IL5 estate, and it was in no watchdog anywhere: not this table, and therefore not the report an operator reads. It has NEVER run. It also carries an `az deployment sub what-if` with adxEnabled=true and, before #3888, no ADX preflight — the identical #3449 shape that failed GCC-High nine consecutive times — so the boundary with the least margin was the one carrying a known unmitigated defect with nothing measuring it (cloud-parity.md).',
    paths: [
      '.github/workflows/deploy-fiab-il5.yml',
      ...ESTATE_STAND_DOWN_PATHS,
      'platform/fiab/bicep/main.bicep',
      'platform/fiab/bicep/modules/admin-plane/**',
      // `--parameters` / `--param-file` are not detected deploy shapes, so the
      // param file is hand-listed — the same reason gcc-high.bicepparam and
      // gcc.bicepparam are. It decides what the apply deploys into IL5.
      'platform/fiab/bicep/params/il5.bicepparam',
      // The orchestration this lane's `full` mode delegates to wholesale.
      'scripts/csa-loom/redeploy-gov.sh',
      // The image preflights. On a lane that ADOPTS live federal Container Apps
      // and re-points them at a tag, refusing is the SAFE outcome, so a change
      // that flips any of these from refusing to applying changes what reaches
      // the estate.
      'scripts/ci/assert-acr-image-tags.sh',
      'scripts/ci/adopt-image-tags.mjs',
      'scripts/ci/assert-no-silent-image-tag-revert.mjs',
      // The ONLY thing that tags the registry (#3714) — it cannot be declared in
      // bicep without erasing the firewall-lease mutex mid-apply.
      'scripts/csa-loom/apply-acr-compliance-tags.sh',
      // The two adoption resolvers: if either starts returning nothing, the apply
      // re-mints the internal trust token or blanks sovereign sign-in.
      'scripts/csa-loom/resolve-internal-token.sh',
      'scripts/csa-loom/resolve-msal-client-id.sh',
      // #5533 - the bootstrap admin OID is now PRODUCED on this lane (resolver)
      // and refused unless it classifies as a human (bootstrap-admin-principal).
      // The resolver decides loomTenantAdminOid, i.e. who can open /admin/* on the
      // console this lane renders; its two imports decide what it reads and prints.
      'scripts/ci/resolve-bootstrap-admin-oid.mjs',
      'scripts/ci/bootstrap-admin-principal.mjs',
      'scripts/ci/resolve-automation-oid.mjs',
      'scripts/ci/_azure-redact.mjs',
      // ── Introduced by PR #3888, declared ahead of it (see the note above) ──
      // The ADX preflight MUTATES the estate (it starts a stopped cluster) and
      // gates whether the apply proceeds — #3449, ported so IL5 does not carry it
      // unmitigated. reconcile-policy decides which image tag the apply writes.
      // discover-dlz-adopt-plan composes LOOM_ADOPT_JSON, which il5.bicepparam
      // reads at bicep-COMPILE time, so it decides parameter VALUES that reach the
      // estate; resolve-dlz-coordinates supplies what discovery runs against.
      'scripts/ci/ensure-adx-cluster-running.mjs',
      'scripts/ci/reconcile-policy.mjs',
      'scripts/csa-loom/discover-dlz-adopt-plan.sh',
      'scripts/csa-loom/resolve-dlz-coordinates.mjs',
      // #4253, ported here per cloud-parity.md. Same class as the entries above
      // that decide parameter VALUES reaching the estate: the program budget's
      // `timePeriod.startDate` is IMMUTABLE, this script resolves it, and
      // main.bicep declares the budget only when it produced one. IL5 has no
      // recorded deploy receipt at all, so like GCC this would first bite on a
      // run nobody has made yet.
      'scripts/ci/resolve-program-budget-start-date.mjs',
      // #5346 - resolves the console health binding the *.bicepparam files read; it decides what the apply renders.
      'scripts/csa-loom/resolve-health-console-binding.sh',
      // THE IMPORT EDGE. `_arm-absence.mjs` is the shared rule
      // ensure-adx-cluster-running.mjs imports to tell "definitely absent" from
      // "I could not read it". It is `import`ed and NEVER argv, so NO execution
      // shape can see it — not the `.sh` matcher, not the `node` matcher #3787
      // added. That makes hand-listing it permanent rather than a stopgap, and it
      // is the one class a coverage guard keyed on execution can never close.
      // Widening an execution matcher to try would be the wrong fix twice over.
      'scripts/ci/_arm-absence.mjs',
      // Same import edge, second module (#3786): the shared az-failure classifier
      // that decides whether a failed read is transient (retry), denied, capacity
      // or unknown. It gates whether the preflight retries or fails the deploy.
      'scripts/ci/_az-failure-class.mjs',
      // Same import edge, third module: the estate-pause register reader the ADX
      // preflight imports to tell a DELIBERATELY stopped cluster from a broken
      // one. It is the strongest of the three — the other two decide how the
      // preflight REACTS to a failure; this one decides whether the lane stands
      // down and applies NOTHING at all. Editing it changes what reaches Azure,
      // so a commit touching it without a subsequent successful run IS drift,
      // for exactly the reason the two above are watched.
      'scripts/ci/_estate-pause-declaration.mjs',
      // DELIBERATELY ABSENT, and named so the omission is a decision rather than
      // an oversight: deploy-classify.mjs, deploy-retry.mjs and
      // gov-verify-evidence.sh are CI_PLUMBING (see check-deploy-paths-coverage),
      // and so, transitively, are deploy-retry's own imports _azure-redact.mjs and
      // deploy-arm-errors.mjs — a module imported by something that cannot change
      // the estate cannot change it either.
    ],
    maxDays: 30,
  },
  // ── The APP-IMAGE path (the second silently-broken lane) ─────────────────
  // no-vaporware.md names the canonical from-scratch Commercial path as THREE
  // phases: (1) `az deployment sub create` with deployAppsEnabled=false, (2)
  // full-app-deploy-commercial.yml to build every app image and roll the
  // Container Apps onto them, (3) the post-deploy bootstrap. Phase 1 is the
  // deploy-fiab-commercial entry above. Phase 2 was watched by NOTHING.
  //
  // Its state on 2026-08-05, which no signal anywhere surfaced: last success
  // 2026-06-19, then SIX consecutive failures (2026-07-16, 07-20, 07-28 ×2,
  // 07-31 ×2) plus a startup_failure. Six weeks of a red from-scratch app path,
  // invisible. It is also the ONLY producer of five images —
  // loom-wrangler-host, loom-dbt-runner, loom-transform-runner, loom-duckdb and
  // loom-uat — because build-fiab-images-acr-tasks.yml's `all` matrix carries
  // eleven apps and not those. loom-duckdb:v0.1 is absent from the Commercial
  // ACR today for exactly that reason, which in turn blocks the phase-1 image
  // preflight: the two lanes deadlock, and neither said so.
  //
  // WHY THESE PATHS. Deliberately NOT `apps/**`: the eleven images in the
  // push-triggered builder are rebuilt on every merge, so listing them here
  // would mark this entry stale on changes another lane already deployed —
  // cry-wolf, which trains people to ignore the signal (the failure mode of
  // this whole class). Listed instead are exactly the sources this lane and no
  // other applies: the five orphan image contexts (minus loom-uat, already
  // covered by its own deploy-loom-uat entry), the corpus-staging script that
  // bakes the Copilot RAG index INTO the console image, and main.bicep — which
  // this workflow compiles and PUBLISHES as main.json to the admin storage
  // account, wiring LOOM_DLZ_TEMPLATE_URI. A stale published main.json is the
  // day-one "Add landing zone" deploy running a template that is not main.
  {
    workflow: 'full-app-deploy-commercial.yml',
    why: 'Phase 2 of the documented from-scratch Commercial path — the ONLY lane that builds every app image and rolls the Container Apps onto them, and the ONLY producer of loom-wrangler-host / loom-dbt-runner / loom-transform-runner / loom-duckdb / loom-uat. It is also the Commercial half of the #2682 upstream-image mirror. Stale or failing here means a from-scratch deploy CANNOT complete, and the images those five apps run — plus every mirrored third-party image — are whatever was last pushed, with no signal anywhere that the path is red.',
    paths: [
      '.github/workflows/full-app-deploy-commercial.yml',
      ...ESTATE_STAND_DOWN_PATHS,
      'scripts/csa-loom/stage-copilot-corpus.sh',
      'platform/fiab/bicep/main.bicep',
      // refs #2958/#3001 — this lane now runs the same ACR image preflight the
      // phase-1 reconcile does, so the script that decides whether the deploy
      // proceeds is a deploy source of THIS lane too. check-deploy-paths-coverage
      // caught its absence the moment #3001 landed underneath this entry.
      'scripts/ci/assert-acr-image-tags.sh',
      // The keyless SIGNER. Editing it changes whether a signature lands beside
      // each image, and the roll gates REFUSE an unsigned image — so a commit
      // here can decide whether this lane deploys at all. Not run-shaping: it
      // leaves an artifact in ACR. check-deploy-paths-coverage flagged its
      // absence the moment the four bare `cosign sign` sites adopted it.
      'scripts/ci/cosign-sign-retry.sh',
      // Sets the key the Console and loom-duckdb share before the apps roll. If
      // it fails, nothing rolls.
      'scripts/csa-loom/ensure-flight-ticket-secret.mjs',
      // #5524 — the roll names an immutable commit-SHA tag and refuses a mutable
      // one (--assert-tag), resolves the per-app digest, and the BLOCKING
      // post-roll health gate fails the roll when a newly-rolled app is
      // unhealthy. Each can decide whether this lane deploys or goes red.
      'scripts/ci/check-container-app-image-immutable.mjs',
      'scripts/ci/resolve-acr-digest.sh',
      'scripts/ci/post-roll-health-gate.mjs',
      // #5876 — the roll stops a dormant app (loom-mirroring) after updating it;
      // a commit here decides whether the roll goes red on a running replica.
      'scripts/ci/hold-dormant-apps.mjs',
      // Decides whether the roll updates loom-risingwave, holds it, or goes red.
      'scripts/ci/risingwave-roll-guard.mjs',
      // Sets the Console's address of the streaming engine before the roll.
      'scripts/csa-loom/ensure-risingwave-address.mjs',
      // The INSTALLER for that same signer (#4156). Same argument one step
      // earlier: if cosign is not on the runner, nothing is signed and nothing
      // is verified — so a commit here can decide whether this lane deploys at
      // all, exactly as one to cosign-sign-retry.sh can. It also pins the cosign
      // VERSION, which is the signature format the roll gates later verify
      // against. check-deploy-paths-coverage flagged its absence the moment the
      // seven bare `sigstore/cosign-installer` sites adopted it — the same way
      // it caught the signer above.
      'scripts/ci/cosign-install-retry.sh',
      // refs #2682 — the upstream-image ACR mirror. BOTH halves are deploy
      // sources of this lane and BOTH must be watched:
      //   * the SCRIPT is what the workflow executes (check-deploy-paths-coverage
      //     detects this one mechanically, and did — it flagged the gap the
      //     moment the mirror moved out of the inline bash array);
      //   * the MANIFEST is the data that decides WHAT lands in the ACR. A digest
      //     or tag bump there changes the deployed bits without touching a single
      //     line of executable code, so it is invisible to mechanical detection
      //     and has to be listed by hand. Omitting it would let a mirror bump sit
      //     undeployed while this entry read green — the exact "cannot ever
      //     register as drift" hole this file exists to close.
      'scripts/ci/mirror-upstream-images.sh',
      'platform/fiab/images/upstream-images.json',
      // refs #3210 — this lane waits for the ACR firewall open to reach the DATA
      // plane before it builds or verifies anything, and that wait is now this
      // script rather than `az acr login` (which returns 0 against a registry
      // still denying by IP). Editing it changes whether this lane proceeds into
      // a denied registry, so it is a deploy source of this lane.
      'scripts/ci/acr-dataplane-ready.sh',
      'apps/fiab-wrangler-host/**',
      'apps/fiab-dbt-runner/**',
      'apps/loom-transform-runner/**',
      'apps/loom-duckdb/**',
      // refs #3230 — the ACR data-plane token exchange has its own propagation
      // window after the firewall opens, so this lane retries `az acr login`
      // through a shared helper. Editing it changes whether the lane can
      // authenticate at all.
      'scripts/ci/acr-login-retry.sh',
      // #5885 — every Azure login in this lane runs through this bounded-retry
      // helper; editing it changes whether any job can authenticate.
      'scripts/ci/az-login-retry.sh',
      // refs #3439 — the AcrPull probe-before-create helper. This lane used to
      // carry that logic inline; consolidating it into one tested place (after a
      // reviewer found the SAME fail-open duplicated into two workflows) made the
      // helper a deploy source of this lane, and check-deploy-paths-coverage
      // flagged the gap on the very next push. NOT CI_PLUMBING: it decides
      // whether an AcrPull grant is CREATED, so editing it plainly changes the
      // deployed estate — a bug here leaves a Container App unable to pull its
      // image. That is the opposite of "cannot change the estate".
      'scripts/csa-loom/_grant-role-if-absent.sh',
      // #3787 — two more decisions on this lane that `node <path>.mjs` blindness
      // had kept undeclared.
      //   deploy-image-roles.mjs  decides WHICH images may block the roll. It is
      //       the fix for a hand-maintained 17-name array whose comment asserted
      //       something false about what the roll job actually rolls; weakening
      //       it lets an UNSIGNED image reach the estate, which is precisely what
      //       the SC1 verify-before-roll gate exists to stop.
      //   resolve-image-preflight-refs.mjs  decides WHICH tags the ACR preflight
      //       proves. Already watched on deploy-fiab-commercial.yml for exactly
      //       this reason (see that entry); this lane runs the same preflight and
      //       simply had no way to declare it.
      'scripts/ci/deploy-image-roles.mjs',
      'scripts/ci/resolve-image-preflight-refs.mjs',
      // #4586 — the post-deploy eval re-baseline. This lane used to carry it as
      // a 633-line inline `run:` block; that block is why GitHub refused to LOAD
      // the whole workflow, so it was extracted verbatim to this script and the
      // step now calls it. The extraction moved a deploy source OUT of a watched
      // path and into an unwatched one — check-deploy-paths-coverage flagged it
      // on the very next run, which is the hole that check working. NOT
      // CI_PLUMBING: the script STARTS a Container App job execution against the
      // live estate and re-baselines the Copilot quality corpus, so editing it
      // plainly changes what this lane does to the deployment.
      'scripts/csa-loom/start-copilot-evaluator-rebaseline.sh',
    ],
    maxDays: 21,
  },
  // ── The data-plane catalog roll (loom-unity / iceberg-catalog / loom-trino) ─
  // Registered here the day the lane was authored, deliberately, because R3
  // says a deploy path that has NEVER run is the loudest case of drift and not
  // a silent pass. This entry therefore reads NEVER RUN from its first commit
  // until an operator dispatches it. That is the intended reading, not a
  // regression: before this lane existed those three apps had no roll path at
  // all and nothing anywhere said so.
  //
  // It blocks no pull request — deploy-staleness.yml is schedule + dispatch and
  // is deliberately not a required check (see its header).
  //
  // WHY THESE PATHS, and why NOT apps/loom-unity/** or apps/loom-trino/**:
  // this lane does not BUILD an image, it rolls an already-published tag onto
  // the Container Apps. A commit under apps/loom-unity is drift for the lane
  // that builds it (gov-uc-purview-wire.yml, which watches that directory), not
  // for this one. Listing it here would mark this entry stale on a change
  // another lane already deployed — cry-wolf, the failure mode this whole file
  // is about.
  //
  // roll-plan.mjs IS listed and has to be listed BY HAND: it is the registry
  // that decides WHICH apps roll and from WHICH image repository, and it is
  // read as a module rather than executed as a script, so no mechanical shape
  // detects it (the same reason platform/fiab/images/upstream-images.json is
  // listed by hand above). Add a fourth app to ROLL_TARGETS and the last
  // successful run rolled a DIFFERENT set of apps than main describes — drift
  // that would otherwise be invisible.
  // #5905 - the single-sub DLZ unit. Dispatch-only; a default dispatch is whatif-only and its run-name
  // carries DRY_RUN_MARKER, so only a `full` apply clears this entry.
  {
    workflow: 'deploy-single-sub.yml',
    why: 'The ONLY path that deploys the in-subscription single-sub Data Landing Zone and the deploy-planner modules (platform/fiab/bicep/single-sub.bicep). They left main.bicep in #5905, so a merged fix to any of them reaches the estate only through this lane.',
    paths: [
      '.github/workflows/deploy-single-sub.yml',
      'platform/fiab/bicep/single-sub.bicep',
      'platform/fiab/bicep/single-sub-params/**',
      'platform/fiab/bicep/modules/landing-zone/**',
      'platform/fiab/bicep/modules/deploy-planner/**',
      'scripts/ci/estate-pause-declared.mjs',
      'scripts/ci/_estate-pause-declaration.mjs',
    ],
    maxDays: 30,
  },
  {
    workflow: 'loom-dataplane-roll.yml',
    why: 'The ONLY roll path for loom-unity, iceberg-catalog and loom-trino — the Loom Unity catalog, its Iceberg REST endpoint and the Trino federation engine. Databricks Unity Catalog does not exist in Azure Government, so in a sovereign boundary these three ARE the catalog and federation story (cloud-parity.md). Before this lane they had no automated roll at all: full-app-deploy-commercial.yml builds the loom-unity and loom-trino images but rolls neither, and loom-roll-and-validate.yml is hard-wired to a single fixed APP_NAME. Stale here means a fix merged into the catalog image cannot reach the estate, which is exactly the state PR #3150 (the Iceberg warehouse auto-bind, which lives in the loom-unity entrypoint) was in.',
    paths: [
      '.github/workflows/loom-dataplane-roll.yml',
      ...ESTATE_STAND_DOWN_PATHS,
      'scripts/ci/resolve-acr-digest.sh',
      // #5524 — the run-time --assert-tag refusal of a mutable tag.
      'scripts/ci/check-container-app-image-immutable.mjs',
      'scripts/ci/roll-plan.mjs',
      // #4240 — roll-plan.mjs IMPORTS this to derive the consequence of an
      // atomic-closure split from the reconcile's own key table (whether the
      // repository names a canonicalApp) instead of stating it as a conditional
      // the reader has to resolve. An imported module is invisible to every
      // execution-based coverage guard, so it must be listed wherever its
      // importer is — deploy-watched-completeness.test.mjs enforces exactly
      // that, and dropping `canonicalApp` from APP_IMAGE_TAGS now changes what
      // this lane prints.
      'scripts/ci/reconcile-policy.mjs',
      // refs #3230 — the ACR data-plane token exchange has its own propagation
      // window after the firewall opens, so this lane retries `az acr login`
      // through a shared helper. Editing it changes whether the lane can
      // authenticate at all.
      'scripts/ci/acr-login-retry.sh',
      // #4823 — every lease acquire in this lane waits only for what is left
      // of the deadline this module computes, and it decides what a failed
      // acquire and a timeout-cancel report (and whether the timeout files an
      // issue). Editing it changes how long the lane waits and what it says,
      // so it is not CI plumbing. It is executed by the workflow, which is how
      // check-deploy-paths-coverage found it missing here.
      'scripts/ci/roll-lease-budget.mjs',
      // roll-lease-budget.mjs IMPORTS this, the publication boundary for every
      // line it prints; listed with its importer for the same reason
      // reconcile-policy.mjs is listed with roll-plan.mjs above.
      'scripts/ci/_azure-redact.mjs',
    ],
    maxDays: 14,
  },
];

/**
 * Live estates whose RUNNING build this check compares against main.
 *
 * WHY THIS EXISTS (the operator, 2026-08-05): "nothing surfaces 'the estate is
 * N commits behind'". Every entry in WATCHED above compares a workflow's RUN
 * HISTORY against GIT — it never looks at what is actually serving traffic. So
 * a lane could be green while the estate ran a six-week-old image, and the two
 * facts never met.
 *
 * `/build-marker.txt` is the console's own build fingerprint, written by the
 * Dockerfile from the LOOM_BUILD_SHA build-arg and served from Next's public/
 * dir. loom-roll-and-validate already probes it, so it is a load-bearing,
 * deliberately-unauthenticated artifact — which is what makes this check
 * possible with no credentials, no `az`, and no Azure login on the lane.
 *
 * BOTH CLOUDS ARE NOW MEASURED, AND THE NOTE THAT SAID OTHERWISE WAS WRONG.
 * Until #3730 this list held ONE entry and carried this sentence:
 *
 *     "GOV IS NOT LISTED, AND THAT IS REPORTED, NOT SILENT. The Gov console has
 *      no publicly-reachable marker (private ingress), so this check cannot see
 *      it."
 *
 * The premise is false. Measured 2026-08-18, unauthenticated, from a
 * workstation with no Gov access at all:
 *
 *     $ curl -s https://loom-console-dcmt6cqoezlgs-agg6h9e5cjamh5h2.z01.azurefd.us/build-marker.txt
 *     loom-build-marker sha=28de89fb stamp=2026-08-11T09:23:46Z token=LOOM_LIVE_BUILD
 *
 * That estate was 251 commits and seven days behind main, and this file's own
 * disclaimer is a large part of why nobody had looked: the omission was
 * disclosed, which made it read as a considered limit rather than an untested
 * assumption. Disclosing an unmeasured thing does not measure it, and a
 * disclosure nobody re-checks ages into a false statement
 * (`stale_audit_items_propagate`). Both entries now live in the shared registry
 * scripts/ci/_estate-registry.mjs, alongside the parser that handles the two
 * clouds' differing marker shapes (40-hex vs 8-hex sha).
 *
 * THERE IS NO COMMIT-COUNT TOLERANCE on either entry, and the first cut of the
 * Commercial one having had one is the point: it shipped `maxCommitsBehind: 20`
 * while the live estate was 13 behind, so the control written because "nothing
 * surfaces 'the estate is N commits behind'" classified the actual estate `ok`.
 * See the registry for the full rationale and for the per-cloud roll-in-flight
 * windows.
 *
 * The DEDICATED cross-cloud alarm is scripts/ci/check-cross-cloud-drift.mjs —
 * a lane whose red means only "an estate is not running main", because this
 * one's fifteen deploy-lane rows keep it red for unrelated reasons and a signal
 * buried in a permanently-red report is a signal nobody reads.
 *
 * Re-exported (rather than `export ... from`) because main() below reads this
 * binding directly, and a bare re-export creates no local one.
 */
export const ESTATES = CLOUD_ESTATES;

/**
 * Marker a deploy workflow puts in its `run-name` when dispatched with
 * dry_run=true. A dry run resolves coordinates and touches nothing, so counting
 * one as a deploy would let this watchdog be silenced by a run that deployed
 * NOTHING — the precise "green on nothing" shape this file exists to catch.
 *
 * EXPORTED so the self-test can assert the CONTRACT rather than re-type the
 * literal: every WATCHED lane whose apply step is gated behind
 * `inputs.run_mode == 'full'` (i.e. whose DEFAULT dispatch succeeds having
 * applied nothing) must emit this marker in its `run-name`. Both sovereign
 * reconciles failed that contract when they were registered — gcch had no
 * `run-name` at all, and gcc's said "(whatif-only)", which this filter does not
 * match — so a single default dispatch would have cleared a GCC-High deploy gap
 * it had not closed.
 */
export const DRY_RUN_MARKER = 'DRY RUN';

/**
 * Consecutive completed failures that make a deploy path "failing".
 *
 * WHY A STREAK AND NOT ONE. A single red run is ordinary (a transient ACR agent
 * hiccup, a lease collision). Three in a row is a broken path, not weather.
 *
 * WHY THIS IS SEPARATE FROM DRIFT AT ALL. classifyDrift only ever asked "when
 * did this last SUCCEED?", so a lane that succeeded yesterday and has failed on
 * every run since reads `ok` — the last-success timestamp is recent and nothing
 * looks at the failures. That is precisely how full-app-deploy-commercial went
 * six weeks and deploy-fiab-commercial eight consecutive nights unnoticed.
 */
export const FAILING_STREAK = 3;

export const DAY_MS = 86_400_000;

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Pick the newest run that actually DEPLOYED from `gh run list` JSON rows
 * (already filtered to `--status success`, newest first). PURE — no IO — so the
 * self-test can prove the dry-run filter without shelling gh.
 *
 * Runs whose display title carries the DRY_RUN_MARKER are SKIPPED. Those runs
 * succeed having deployed NOTHING; treating one as a deploy would let a dry run
 * clear the drift it did not fix — the exact "green on nothing" shape this file
 * exists to catch. A history of ONLY dry runs therefore returns { at: null }
 * (never ran for real), NOT the dry run's timestamp.
 *
 * RUNS AGAINST A DECLARED-PAUSED ESTATE ARE SKIPPED FOR THE SAME REASON, and
 * this is not a hypothetical. The deploy lanes stand down when
 * scripts/ci/estate-pause-declaration.json declares their boundary paused: the
 * what-if, the apply and the post-deploy bootstrap are all gated off, and the
 * job then SUCCEEDS having deployed nothing. Without this filter the first such
 * scheduled run would reset "last success" to today and this row would flip from
 * `STALE … 17 consecutive FAILURE(s)` to `ok` — converting a loud, true red into
 * a silent, false green, which is precisely what the paragraph above says this
 * file exists to prevent. The stand-down cannot be detected from the run TITLE
 * (`run-name` is fixed before any step executes and cannot read a file), so it
 * is detected from the declaration's own `declaredOn` date instead.
 *
 * WHICH MAKES `declaredOn` A SWITCH FOR THIS WHOLE CHECK (#4121). Two ways of
 * moving it forward make the filter keep everything, so the newest STOOD-DOWN
 * success becomes "last success" and this file reports 0 days of drift on a
 * lane that has not deployed in months:
 *
 *   - a FUTURE-dated `declaredOn`. Now REFUSED by classifyPauseDeclaration, so
 *     `declaredPauseSince` returns null and nothing is filtered — the drift
 *     stays loud rather than being hidden by a date that cannot be true.
 *   - RE-DATING it at renewal, which is the documented lifecycle being followed
 *     rather than any kind of mistake. The register's rule is therefore that
 *     `declaredOn` is when the pause BEGAN and is never moved; a renewal bumps
 *     `reviewBy` and records its fresh read in `renewedOn`, a field nothing
 *     here reads. See scripts/ci/_estate-pause-declaration.mjs.
 *
 * @param {{createdAt?:string, displayTitle?:string}[]} rows
 * @param {string|null} pausedSince ISO date from the boundary's declaration, or
 *   null when the boundary is not declared paused.
 * @returns {{at:string|null, dryRunsSkipped:number, pausedRunsSkipped:number}}
 */
export function pickLastRealSuccess(rows, pausedSince = null, isStoodDown = null) {
  const notDry = rows.filter((r) => !String(r.displayTitle || '').includes(DRY_RUN_MARKER));
  // Lexical compare is valid because both sides are ISO-8601 and `createdAt` is
  // a full timestamp while `declaredOn` is a date — so a run ON the declaration
  // day sorts AFTER it and is correctly treated as stood down.
  const real = pausedSince
    ? notDry.filter((r) => String(r.createdAt || '') < pausedSince)
    : notDry;
  // DYNAMIC stand-down (#5111): a run that stood down because the estate was
  // paused SUCCEEDED having deployed nothing, exactly like a dry run, so it is
  // skipped too. `isStoodDown` is evaluated lazily, newest first, and stops at the
  // first run that really deployed, so a healthy lane costs one lookup.
  let standDownRunsSkipped = 0;
  let pick = null;
  for (const r of real) {
    if (isStoodDown && isStoodDown(r)) { standDownRunsSkipped += 1; continue; }
    pick = r;
    break;
  }
  return {
    at: pick?.createdAt || null,
    dryRunsSkipped: rows.length - notDry.length,
    pausedRunsSkipped: notDry.length - real.length,
    standDownRunsSkipped,
  };
}

/**
 * The job-name marker the reusable estate-pause-gate workflow's `stood-down` job
 * carries, and ONLY on a stand-down. Keep in step with
 * .github/workflows/estate-pause-gate.yml.
 */
export const STOOD_DOWN_JOB_MARKER = 'Stood down - estate paused';

/**
 * The second marker: a SCHEDULED run that stood down fail-closed because the
 * estate state could not be established (the gate's `stood-down-unknown` job).
 * Such a run can still conclude `success` (script read UNKNOWN), so without this
 * marker it would be read as a deployed SHA.
 */
export const STOOD_DOWN_UNKNOWN_JOB_MARKER = 'Stood down - estate state unknown';

/**
 * Does this workflow file call the reusable estate-pause gate? An unreadable file
 * answers true: the safe direction is to look at the jobs rather than skip it.
 */
function usesEstatePauseGate(workflow) {
  try {
    return readFileSync(path.join(REPO_ROOT, '.github', 'workflows', workflow), 'utf8')
      .includes('estate-pause-gate.yml');
  } catch {
    return true;
  }
}

/** PURE. Did this run's job list include a SUCCESSFUL stand-down marker job? */
export function isStoodDownJobs(jobs) {
  return Array.isArray(jobs)
    && jobs.some((j) => j?.conclusion === 'success'
      && [STOOD_DOWN_JOB_MARKER, STOOD_DOWN_UNKNOWN_JOB_MARKER].some((m) => String(j?.name ?? '').includes(m)));
}

/**
 * Newest SUCCESSFUL run that actually DEPLOYED.
 *   { at: ISO }           — ran successfully
 *   { at: null }          — query worked; the workflow has genuinely never run
 *   { queryFailed: true } — gh/auth/network broke; we do NOT know
 *
 * The third case is kept DISTINCT on purpose. Reporting a broken query as
 * "never run" would send someone chasing a deploy that already happened — and
 * the whole point of this check is that a control must not claim something it
 * did not actually measure. Both still fail (never silently green), but they
 * say different things.
 *
 * Runs whose display title carries the DRY_RUN_MARKER are SKIPPED. Those runs
 * succeed having deployed nothing; treating one as a deploy would let a dry run
 * clear the drift it did not fix. Hence `--limit 20` and a client-side filter
 * rather than `--limit 1` — the newest success may well be a dry run.
 */
function lastSuccessfulRun(workflow, pausedSince = null) {
  try {
    const out = gh([
      'run', 'list', '--workflow', workflow, '--status', 'success',
      '--limit', '20', '--json', 'createdAt,displayTitle,databaseId', '--repo', REPO,
    ]);
    // Only lanes that call the estate-pause gate can have stood down; reading
    // their jobs costs one `gh run view` per candidate run, so other lanes pay 0.
    const gated = usesEstatePauseGate(workflow);
    const isStoodDown = gated
      ? (r) => isStoodDownJobs(JSON.parse(gh(['run', 'view', String(r.databaseId), '--json', 'jobs', '--repo', REPO]) || '{}').jobs)
      : null;
    return pickLastRealSuccess(JSON.parse(out || '[]'), pausedSince, isStoodDown);
  } catch (e) {
    return { queryFailed: true, error: String(e?.stderr || e?.message || e).slice(0, 160) };
  }
}

/**
 * `declaredOn` for a lane's boundary, when that boundary is declared paused.
 *
 * Returns null for every uncertain outcome — an unreadable register, an entry
 * that fails a rule, an expired declaration — which means NOTHING is filtered
 * and the lane is measured exactly as it was before. The asymmetry runs the
 * same way here as everywhere else in this mechanism: the DANGEROUS direction
 * is discarding evidence of a successful deploy, so it takes a valid, owned,
 * unexpired declaration to do it.
 */
function declaredPauseSince(boundary) {
  if (!boundary) return null;
  let register = null;
  try {
    register = JSON.parse(readFileSync(path.join(REPO_ROOT, PAUSE_DECLARATION_PATH), 'utf8'));
  } catch {
    return null;
  }
  const verdict = classifyPauseDeclaration({
    register, boundary, today: new Date().toISOString().slice(0, 10),
  });
  return verdict.declared ? (verdict.entry?.declaredOn ?? null) : null;
}

/** ISO timestamp of the most recent commit touching any of `paths`. */
function lastCodeChange(paths) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI', '--', ...paths], { encoding: 'utf8' });
    return out.trim() || null;
  } catch {
    return null;
  }
}

// ── "has this deploy path been FAILING?" ────────────────────────────────────
// classifyDrift asks only "when did this last succeed?". A lane that succeeded
// recently and has failed on every run since therefore reads `ok`. These two
// pure functions close that blind spot.

/**
 * Consecutive completed FAILURES at the head of a run history. PURE.
 *
 * `rows` are `gh run list` rows, newest first, UNFILTERED by status.
 *
 * WHAT COUNTS. Only a COMPLETED run with conclusion `failure` / `timed_out` /
 * `startup_failure` extends the streak; a `success` ends it. `cancelled`,
 * `skipped`, `action_required`, `neutral` and any still-running row (conclusion
 * null) are SKIPPED — they are not evidence either way, and counting an
 * in-flight run as a failure is the mirror of the 2026-08-02 trap where an
 * in-progress check was read as "not found". Skipping, rather than terminating
 * the streak, is deliberate: a cancelled run in the middle of six failures does
 * not make the path healthy.
 *
 * `queryFailed` is NOT modelled here — an unknown history cannot show a streak,
 * and classifyDrift already fails that case loudly. Inventing a streak from a
 * broken query would be an UNKNOWN reported as a NEGATIVE.
 *
 * @param {{conclusion?:string|null}[]} rows newest-first run rows
 * @param {number} threshold consecutive failures that mean "failing"
 * @returns {{failureStreak:number, lastConclusion:string|null, failing:boolean}}
 */
export function classifyRunHealth(rows, threshold = FAILING_STREAK) {
  const FAIL = new Set(['failure', 'timed_out', 'startup_failure']);
  let streak = 0;
  let lastConclusion = null;
  for (const r of rows || []) {
    const c = r?.conclusion || null;
    if (c === 'success') { lastConclusion ??= c; break; }
    if (!FAIL.has(c)) continue; // cancelled / skipped / in-flight → no evidence
    lastConclusion ??= c;
    streak += 1;
  }
  return { failureStreak: streak, lastConclusion, failing: streak >= threshold };
}

/**
 * Is a watched deploy workflow switched OFF? PURE.
 *
 * WHY THIS MATTERS SEPARATELY FROM DRIFT. deploy-fiab-commercial.yml — the ONLY
 * lane that applies main.bicep to the Commercial estate — is
 * `disabled_manually` today. Its daily cron therefore cannot fire at all, so it
 * will accrue drift forever and the drift row alone reads like ordinary lag.
 * "The reconcile is switched off" is a different fact with a different fix, and
 * it has to be said out loud.
 *
 * `state === undefined` means the workflow was not in the listing we fetched.
 * That is UNKNOWN, not active: `gh workflow list` defaults to 50 rows and this
 * repo has 117 workflows, so a truncated page silently omitted
 * full-app-deploy-commercial.yml when this was first written. Reporting that
 * omission as "active" would be a false green produced by pagination — the
 * per_page truncation trap, again.
 *
 * @param {string|undefined} state gh workflow `state` field
 * @returns {{state:string, disabled:boolean, unknown:boolean}}
 */
export function classifyWorkflowState(state) {
  if (state === undefined || state === null || state === '') {
    return { state: 'unknown', disabled: false, unknown: true };
  }
  return { state, disabled: state !== 'active', unknown: false };
}

// ── "is the LIVE estate behind main?" ───────────────────────────────────────

/**
 * Estate-drift verdict for one live deployment. PURE.
 *
 * Inputs are already-measured facts: the sha the estate reports serving, how
 * many commits main is ahead of it, how old that build's commit is, and how long
 * the OLDEST commit it is missing has been waiting.
 *
 *   error / liveSha null / commitsBehind null  → UNKNOWN, and UNKNOWN IS STALE.
 *       We could not measure the estate, so we must not report it current. This
 *       repo has been burned three separate times by an unmeasured thing
 *       rendering as a negative result; the fix is always the same — give the
 *       unknown its own state and let it fail.
 *   commitsBehind === 0                        → current (stale only if the
 *       running image is older than maxAgeDays, i.e. nothing has built in a
 *       week — a dead build lane a quiet branch would otherwise hide).
 *   behind, oldest missing commit within the
 *       grace                                  → behind but tolerated (ok).
 *   behind, past the grace                     → STALE.
 *   behind, grace UNMEASURABLE                 → STALE. An unmeasured wait is
 *       not a short wait; the allowance exists for a roll that is demonstrably
 *       in flight, and with no date there is nothing demonstrating it.
 *
 * THERE IS NO COMMIT-COUNT THRESHOLD — see the ESTATES entry for why the
 * 20-commit band was removed (it classified a 13-behind live estate as `ok`,
 * i.e. it could not fire on the condition this control exists for).
 *
 * `ancestor:false` is called out separately: a live sha that is not an ancestor
 * of main is not "behind", it is a DIVERGENT build (a force-push, a revert, or
 * an image built off a branch). Reporting a commit distance for it would be
 * arithmetic on two unrelated histories.
 *
 * ── `rollInFlight` — WHY THE PAST-GRACE MESSAGE HAS THREE FORMS (#4143) ─────
 * Past the allowance this used to state, as fact, that "the roll path has
 * stopped applying main to this estate" — computed from
 * `behindForMinutes > behindGraceMinutes` and NOTHING ELSE. No caller looked for
 * a roll that was executing at that moment, so the sentence asserted a cause the
 * code had never established: deploy-integrity.md R7, the same shape as the
 * 2026-08-05 "the tag does not exist" claim that was really "I could not reach
 * the registry".
 *
 * The caller now supplies what it measured, and the message says only that:
 *
 *   rollInFlight === false  a roll workflow query RAN and found nothing running
 *                           → the stopped-roll-path claim is ESTABLISHED, and is
 *                             the only branch entitled to make it.
 *   rollInFlight === true   a run was observed queued/in_progress → the claim is
 *                           FALSE and is not made; the run is named instead.
 *   rollInFlight nullish    nobody looked → the message says nobody looked.
 *
 * `stale` is IDENTICAL in all three. The defect was the stated cause, not the
 * verdict — and making an in-flight roll suppress the verdict would convert an
 * R7 fix into a gate a long roll can silence, which is this repo's most-repeated
 * defect wearing the fix's clothes.
 *
 * @param {{name:string, liveSha?:string|null, commitsBehind?:number|null,
 *          ageDays?:number|null, ancestor?:boolean, error?:string|null,
 *          behindSince?:string|null, behindForMinutes?:number|null,
 *          rollInFlight?:boolean|null, rollDetail?:string|null,
 *          behindGraceMinutes:number, maxAgeDays:number}} a
 */
export function classifyEstate({
  name, liveSha, commitsBehind, ageDays, ancestor, aheadOfRef, error,
  behindSince, behindForMinutes, rollInFlight, rollDetail,
  behindGraceMinutes, maxAgeDays,
}) {
  if (error || !liveSha) {
    return {
      name, state: 'unknown', stale: true, liveSha: liveSha || null,
      commitsBehind: null, ageDays: null, behindSince: null, behindForMinutes: null,
      detail: `could not measure the live estate — ${error || 'no build sha in the marker'}`,
    };
  }
  if (ancestor === false) {
    // WHY THIS BRANCH NO LONGER ENUMERATES CAUSES (deploy-integrity R7, #3730).
    // It used to read: "it was built from a branch, a revert, or a force-pushed
    // history". The code knows only that `git merge-base --is-ancestor <sha>
    // <ref>` returned non-zero — it verified NONE of those three, and the cause
    // that actually fires most often was missing from the list entirely.
    //
    // Measured during review: the Commercial estate reported `[divergent] … a
    // branch, a revert, or a force-pushed history` while running origin/main's
    // EXACT TIP. The truth was that the ref it was compared against had not been
    // fetched yet, i.e. the estate was AHEAD. A false accusation, produced by a
    // control whose entire thesis is that errors must be true.
    //
    // `aheadOfRef` is the answer to the other direction of the same cheap
    // question, so the two are now distinguished; when the caller does not
    // supply it the message states only what was established and stops.
    if (aheadOfRef === true) {
      return {
        name, state: 'ahead', stale: true, liveSha, commitsBehind: null, ageDays: ageDays ?? null,
        behindSince: null, behindForMinutes: null,
        detail: `the running build ${liveSha.slice(0, 8)} is AHEAD of the compared ref — it contains commits the ref does not. `
          + 'That is either a roll from a commit that has not reached the ref being compared (a fetch behind, benign), '
          + 'or code deployed that was never merged. Both are worth knowing; neither is "running main".',
      };
    }
    return {
      name, state: 'divergent', stale: true, liveSha, commitsBehind: null, ageDays: ageDays ?? null,
      behindSince: null, behindForMinutes: null,
      detail: `the running build ${liveSha.slice(0, 8)} is not an ancestor of the compared ref`
        + (aheadOfRef === false ? ', and the ref is not an ancestor of it — the two histories have genuinely diverged' : '')
        + '. A commit distance between unrelated histories would be arithmetic on two timelines, so none is reported.',
    };
  }
  if (commitsBehind === null || commitsBehind === undefined) {
    return {
      name, state: 'unknown', stale: true, liveSha, commitsBehind: null, ageDays: ageDays ?? null,
      behindSince: null, behindForMinutes: null,
      detail: `the running build ${liveSha.slice(0, 8)} is not in this checkout — the commit distance to main could not be computed`,
    };
  }

  const overAge = (ageDays ?? 0) > maxAgeDays;
  const shell = {
    name, liveSha, commitsBehind, ageDays: ageDays ?? null,
    behindSince: behindSince ?? null, behindForMinutes: behindForMinutes ?? null,
  };

  if (commitsBehind === 0) {
    return {
      ...shell,
      state: 'current',
      stale: overAge,
      detail: overAge
        ? `on main, but the running image is ${ageDays}d old (limit ${maxAgeDays}d) — nothing has built for a week`
        : `on main (0 commits behind), build ${ageDays ?? '?'}d old`,
    };
  }

  // Behind at all. The ONLY thing that can tolerate it is a demonstrably
  // in-flight roll, and that has to be demonstrated with a timestamp.
  if (behindForMinutes === null || behindForMinutes === undefined) {
    return {
      ...shell,
      state: 'behind',
      stale: true,
      detail: `${commitsBehind} commit(s) behind main, and HOW LONG they have been waiting could not be measured `
        + `— the ${behindGraceMinutes}min roll-in-flight allowance cannot apply. Unmeasured is not "recent"`,
    };
  }
  const pastGrace = behindForMinutes > behindGraceMinutes;
  const behindFor = `${commitsBehind} commit(s) behind main, oldest unapplied for ${behindForMinutes}min `
    + `(allowance ${behindGraceMinutes}min)`;
  return {
    ...shell,
    // Carried on the row so a --json consumer can tell the three states apart
    // without re-parsing prose: true / false / null-for-unmeasured.
    rollInFlight: rollInFlight === true || rollInFlight === false ? rollInFlight : null,
    state: 'behind',
    // UNCHANGED IN ALL THREE BRANCHES, deliberately. #4143 is about the stated
    // CAUSE being unestablished, not about the verdict being wrong: an estate
    // past its roll window is a real drift condition whether or not something is
    // currently rolling. Suppressing `stale` on an in-flight roll would have
    // turned an R7 fix into a gate that a long-running roll can silence.
    stale: pastGrace || overAge,
    detail: pastGrace
      ? (rollInFlight === true
        // MEASURED, and it contradicts the old sentence. Say what was seen and
        // stop; why THIS roll has outrun the allowance is a further question
        // this function did not ask and must not answer.
        ? `${behindFor} — but a roll IS in flight (${rollDetail || 'an in-flight run was found'}), `
          + 'so the roll path has NOT stopped; this is a roll that has not landed yet. Past the allowance either way'
        // MEASURED, and it ESTABLISHES the claim. This is the only branch
        // entitled to say the roll path has stopped, and it now says so on the
        // strength of a run-history query, not of a clock.
        : rollInFlight === false
          ? `${behindFor} — longer than a build and roll take, and no roll is in flight `
            + `(${rollDetail || 'the roll workflows were queried and none was queued or running'}), `
            + 'so the roll path has stopped applying main to this estate'
          // NOT MEASURED. The pre-#4143 default, and the one that used to assert
          // the cause anyway. It now states only what it established.
          : `${behindFor} — past the allowance. Whether a roll is in flight was NOT measured`
            + `${rollDetail ? ` (${rollDetail})` : ''}, so WHY main has not landed is not established here`)
      : overAge
        ? `${commitsBehind} commit(s) behind main and the running image is ${ageDays}d old (limit ${maxAgeDays}d)`
        : `${commitsBehind} commit(s) behind main, oldest unapplied only ${behindForMinutes}min ago — inside the `
          + `${behindGraceMinutes}min allowance for a roll in flight`,
  };
}

/**
 * Which run statuses mean "this workflow is executing RIGHT NOW".
 *
 * `completed` is the only terminal status the Actions API reports; everything
 * else is a stage of not-yet-finished. Enumerated positively rather than as
 * `status !== 'completed'` so a status GitHub adds later reads as unrecognised
 * (and therefore not in-flight) instead of silently becoming evidence.
 */
export const IN_FLIGHT_STATUSES = Object.freeze([
  'queued', 'in_progress', 'waiting', 'requested', 'pending',
]);

/**
 * Is a roll executing right now? PURE, over already-fetched run rows (#4143).
 *
 * THREE STATES, NEVER TWO — the same discipline check-cross-cloud-drift.mjs
 * applies to the estate itself, applied here to the question ABOUT the estate:
 *
 *   true   at least one run of a roll workflow is queued/in_progress/…
 *   false  every roll workflow was queried successfully and none is running
 *   null   we could not look — the query failed, or nothing was configured to
 *          query. NOT "no roll": absence of a query is not absence of a roll,
 *          and collapsing those two is exactly the R7 error #4143 is about.
 *
 * A failed query on one workflow does NOT erase a positive finding on another:
 * an in-flight run that was actually observed is established fact regardless of
 * what else could not be read. It is only the NEGATIVE answer that requires
 * every probe to have succeeded, because "none found" is only meaningful when
 * everything was looked at.
 *
 * @param {{workflow:string, rows?:{status?:string, createdAt?:string, databaseId?:number}[],
 *          queryFailed?:boolean, error?:string}[]} probes
 * @returns {{inFlight:boolean|null, detail:string}}
 */
export function classifyRollInFlight(probes) {
  const list = Array.isArray(probes) ? probes : [];
  if (list.length === 0) {
    return {
      inFlight: null,
      detail: 'no roll workflow is registered for this estate, so the question was never asked',
    };
  }
  const running = [];
  for (const p of list) {
    for (const r of p.rows || []) {
      if (IN_FLIGHT_STATUSES.includes(String(r?.status || ''))) {
        running.push(`${p.workflow} run ${r.databaseId ?? '?'} is ${r.status}`
          + `${r.createdAt ? `, started ${String(r.createdAt).slice(0, 16).replace('T', ' ')}Z` : ''}`);
      }
    }
  }
  if (running.length) return { inFlight: true, detail: running.join('; ') };

  const failed = list.filter((p) => p.queryFailed);
  if (failed.length) {
    return {
      inFlight: null,
      detail: `the run-history query failed for ${failed.map((p) => p.workflow).join(', ')} `
        + `— ${failed[0].error || 'no reason reported'}`,
    };
  }
  return {
    inFlight: false,
    detail: `queried ${list.map((p) => p.workflow).join(' + ')}; none queued or running`,
  };
}

/**
 * The IO half of {@link classifyRollInFlight}: ask gh for each roll workflow's
 * unfinished runs.
 *
 * `--status` is NOT used to filter server-side. gh accepts one status per
 * invocation, so five statuses would be five round trips per workflow, and a
 * status this repo has not enumerated would be invisible rather than merely
 * unrecognised. Fetching the newest runs and filtering locally keeps the
 * enumeration in ONE place (IN_FLIGHT_STATUSES) where a test can drive it.
 */
function probeRollWorkflows(workflows) {
  const probes = [];
  for (const workflow of workflows || []) {
    try {
      const out = gh([
        'run', 'list', '--workflow', workflow, '--limit', '20',
        '--json', 'databaseId,status,createdAt', '--repo', REPO,
      ]);
      probes.push({ workflow, rows: JSON.parse(out || '[]') });
    } catch (e) {
      probes.push({
        workflow,
        rows: [],
        queryFailed: true,
        error: String(e?.stderr || e?.message || e).slice(0, 160),
      });
    }
  }
  return probes;
}

/** Recent runs of `workflow`, ANY conclusion, newest first. RUN-level only: a red JOB inside a green run is invisible here — tracked as #4726, deliberately not changed in this PR. */
function recentRuns(workflow) {
  try {
    const out = gh([
      'run', 'list', '--workflow', workflow, '--limit', '30',
      '--json', 'conclusion,status,createdAt', '--repo', REPO,
    ]);
    return { rows: JSON.parse(out || '[]') };
  } catch (e) {
    return { rows: [], queryFailed: true, error: String(e?.stderr || e?.message || e).slice(0, 160) };
  }
}

/**
 * path → state for every workflow in the repo.
 *
 * `--limit 300` is load-bearing, not padding: the default is 50 and this repo
 * has 117 workflows, so the default silently omitted the lane this check was
 * extended to cover. An omitted workflow becomes UNKNOWN downstream, never
 * "active".
 */
function workflowStates() {
  try {
    const out = gh(['workflow', 'list', '--all', '--limit', '300', '--json', 'path,state', '--repo', REPO]);
    const map = new Map();
    for (const w of JSON.parse(out || '[]')) map.set(String(w.path || '').split('/').pop(), w.state);
    return map;
  } catch {
    return new Map(); // every lookup → undefined → UNKNOWN, which fails loudly
  }
}

/**
 * Measure one live estate: fetch its /build-marker.txt, then ask GIT how far
 * main is ahead of the sha it reports AND how long the oldest commit it is
 * missing has been waiting.
 *
 * No credentials, no `az`, no Azure login. The marker is served unauthenticated
 * because loom-roll-and-validate already probes it.
 */
async function probeEstate(estate) {
  let liveSha = null;
  try {
    const res = await fetch(estate.markerUrl, { redirect: 'follow' });
    if (!res.ok) {
      return classifyEstate({ ...estate, error: `marker fetch HTTP ${res.status}` });
    }
    const txt = await res.text();
    // The SHARED parser (scripts/ci/_estate-registry.mjs), not an inline regex.
    // The two clouds serve different marker shapes — a 40-hex Commercial sha and
    // an 8-hex Gov one — and a rejection here carries a reason naming what was
    // actually served, so an ingress error page answering 200 reports as an
    // ingress error page rather than as a nondescript missing field.
    const marker = parseBuildMarker(txt);
    if (marker.error) return classifyEstate({ ...estate, error: marker.error });
    liveSha = marker.sha;
  } catch (e) {
    return classifyEstate({ ...estate, error: `marker unreachable — ${String(e?.message || e).slice(0, 120)}` });
  }

  const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  let ancestor;
  let commitsBehind = null;
  let ageDays = null;
  let behindSince = null;
  let behindForMinutes = null;
  try {
    git(['cat-file', '-e', `${liveSha}^{commit}`]);
    ancestor = (() => {
      try { git(['merge-base', '--is-ancestor', liveSha, 'HEAD']); return true; } catch { return false; }
    })();
    if (ancestor) {
      commitsBehind = Number(git(['rev-list', '--count', `${liveSha}..HEAD`]));
      if (commitsBehind > 0) {
        // The OLDEST unapplied commit's date — "how long has merged code been
        // sitting undeployed". Reduced rather than indexed so it does not depend
        // on git's output ordering, and reduced rather than Math.min(...spread)
        // so a badly-behind estate cannot blow the argument limit.
        const oldest = git(['log', '--format=%cI', `${liveSha}..HEAD`])
          // PHYSICAL-LINES-OK: this splits `git log` OUTPUT, not a shell body. Command
        // output has no backslash continuations (#3420).
          .split('\n')
          .map((s) => Date.parse(s.trim()))
          .reduce((min, t) => (Number.isFinite(t) && t < min ? t : min), Number.POSITIVE_INFINITY);
        if (Number.isFinite(oldest)) {
          behindSince = new Date(oldest).toISOString();
          behindForMinutes = Math.max(0, Math.round((Date.now() - oldest) / 60_000));
        }
        // A null behindForMinutes here is left null on purpose: classifyEstate
        // treats an unmeasurable wait as stale, never as a fresh one.
      }
    }
    ageDays = Math.max(0, Math.round((Date.now() - Date.parse(git(['log', '-1', '--format=%cI', liveSha]))) / DAY_MS));
  } catch {
    // The sha is not in this checkout (shallow clone, or a build off a deleted
    // branch). UNKNOWN — classifyEstate turns that into a loud stale, not a green.
    return classifyEstate({ ...estate, liveSha, commitsBehind: null, ageDays: null });
  }
  // #4143 — ASK, rather than assert. Only asked when the estate is actually
  // behind: a current estate's message says nothing about the roll path, so a
  // query there would be two gh round trips buying no sentence. When it is
  // behind, the answer is what entitles (or disentitles) the "the roll path has
  // stopped" claim below.
  let roll = { inFlight: null, detail: 'the estate is not behind, so no roll query was made' };
  if (commitsBehind > 0) roll = classifyRollInFlight(probeRollWorkflows(estate.rollWorkflows));
  return classifyEstate({
    ...estate, liveSha, commitsBehind, ageDays, ancestor, behindSince, behindForMinutes,
    rollInFlight: roll.inFlight, rollDetail: roll.detail,
  });
}

/**
 * Classify one watched entry. PURE — the entire drift decision lives here so the
 * self-test drives every branch with fixtures. `run` is the shape
 * {@link lastSuccessfulRun} returns.
 *
 *   queryFailed  — gh/auth/network broke: we do NOT know → ALWAYS stale, never a
 *                  false green (the 2026-08-02 "UNKNOWN reported as fresh" trap).
 *   neverRan     — the workflow has genuinely never run for real → ALWAYS stale.
 *   otherwise    — stale iff code is newer than the last real run AND the drift
 *                  exceeds this entry's maxDays tolerance (ordinary lag is ok).
 *
 * `maxDays` is BOTH the fail threshold and the acknowledgment mechanism: raising
 * it for an entry (with a reason, in the WATCHED table) is how a known-pending
 * deploy is signed off — a deployment review, not a silent allowlist.
 *
 * @param {{codeAt:string, run:{at?:string|null, queryFailed?:boolean, error?:string, dryRunsSkipped?:number}, maxDays:number}} args
 */
export function classifyDrift({ codeAt, run, maxDays }) {
  const queryFailed = run.queryFailed === true;
  const runAt = run.at || null;
  const neverRan = !queryFailed && !runAt;
  const driftDays = (queryFailed || neverRan)
    ? Infinity
    : Math.max(0, Math.round((Date.parse(codeAt) - Date.parse(runAt)) / DAY_MS));
  const stale = queryFailed || neverRan
    || (Date.parse(codeAt) > Date.parse(runAt) && driftDays > maxDays);
  return { runAt, driftDays, neverRan, queryFailed, queryError: run.error, dryRunsSkipped: run.dryRunsSkipped || 0, pausedRunsSkipped: run.pausedRunsSkipped || 0, stale };
}

/**
 * Everything WRONG with one row, as machine-readable condition names. PURE.
 *
 * The report has always printed these as prose (`reasonsFor`), and the exit
 * decision has always folded them into one boolean. Naming them is what lets a
 * disposition acknowledge ONE of them without acknowledging the rest — and, more
 * importantly, what lets {@link applyDisposition} refuse to acknowledge the
 * three that must never be signed off.
 *
 * The order mirrors reasonsFor(): the drift family is mutually exclusive
 * (query-failed OR never-run OR drift), and the workflow-state facts stack on
 * top of it because a lane can be both behind AND switched off, with different
 * fixes for each.
 *
 * @param {{queryFailed?:boolean, neverRan?:boolean, stale?:boolean, driftDays?:number}} drift
 * @param {{failing?:boolean}} health
 * @param {{disabled?:boolean, unknown?:boolean}} wf
 * @returns {string[]} condition names, [] when the row is genuinely clean
 */
export function conditionsOf(drift, health, wf) {
  const out = [];
  if (drift?.queryFailed) out.push('query-failed');
  else if (drift?.neverRan) out.push('never-run');
  else if (drift?.stale) out.push('drift');
  if (health?.failing) out.push('failing');
  if (wf?.disabled) out.push('disabled');
  if (wf?.unknown) out.push('state-unknown');
  return out;
}

/**
 * Fold a declared disposition into one row's conditions. PURE (#4144).
 *
 * THE ASYMMETRY THAT MATTERS. A row is stale iff it has at least one condition
 * the disposition does NOT acknowledge. So:
 *
 *   - no disposition          → unchanged behaviour, byte for byte.
 *   - acknowledges everything → `stale: false`, `acknowledged: true`. The row is
 *                               still PRINTED, with its owner, reason and
 *                               expiry — reported, never omitted, never "ok".
 *   - acknowledges SOME       → still stale, on the remainder. A `never-run`
 *                               sign-off cannot cover a failure streak that
 *                               appears beside it.
 *
 * The forbidden conditions (`failing` / `disabled` / `state-unknown` /
 * `query-failed`) are already unreachable one layer down — classifyDisposition
 * refuses an entry that names one — so this function needs no special case for
 * them, and a test drives BOTH layers rather than trusting either alone.
 *
 * @param {{conditions:string[], disposition:{declared?:boolean, acknowledges?:string[]}}} p
 * @returns {{stale:boolean, acknowledged:boolean, acknowledgedConditions:string[], unacknowledged:string[]}}
 */
export function applyDisposition({ conditions, disposition }) {
  const all = Array.isArray(conditions) ? conditions : [];
  const acks = disposition?.declared === true && Array.isArray(disposition.acknowledges)
    ? disposition.acknowledges
    : [];
  const acknowledgedConditions = all.filter((c) => acks.includes(c));
  const unacknowledged = all.filter((c) => !acks.includes(c));
  return {
    stale: unacknowledged.length > 0,
    // "Acknowledged" means EVERY condition this row has was signed off — not
    // that an entry exists. A row with an entry that covers half of what is
    // wrong is a stale row, and calling it acknowledged would be the report
    // asserting more than it established (R7).
    acknowledged: all.length > 0 && unacknowledged.length === 0,
    acknowledgedConditions,
    unacknowledged,
  };
}

/**
 * The exit decision over classified rows. PURE. Any stale row ⇒ exit 1.
 *
 * `stale` is the union of ALL the ways a deploy path can be broken, not just
 * undeployed-code drift: a lane whose recent runs are a failure streak, a lane
 * that has been switched off, and an estate running a build too far behind main
 * are each set stale by their own classifier before they reach here. One exit
 * decision over every signal means no signal can be added and then forgotten to
 * be wired into the exit code — a control that computes a verdict and discards
 * it is the "gate that cannot fail" shape.
 *
 * `findings` (#4144) is that same rule applied to the disposition register
 * itself. An entry for an unwatched lane, a duplicate, or a `never-run`
 * sign-off on a lane that has since run, describes a world that no longer
 * exists — and a register nobody drains stops describing reality
 * (`stale_audit_items_propagate`). Folding them in HERE rather than beside
 * main()'s console.error is deliberate: this is the one place the exit code is
 * decided, so a signal cannot be added and then forgotten to be wired to it.
 *
 * @param {{stale:boolean}[]} rows
 * @param {{kind:string, subject:string, why:string}[]} [findings]
 * @returns {{stale:object[], findings:object[], code:number}}
 */
export function decide(rows, findings = []) {
  const stale = rows.filter((r) => r.stale);
  const bad = Array.isArray(findings) ? findings : [];
  return { stale, findings: bad, code: stale.length || bad.length ? 1 : 0 };
}

/**
 * The declared-dormancy register (#4144), or null when it is absent/unreadable.
 *
 * Null is not an error — the common case is a repo where nothing is dormant.
 * classifyDisposition treats null as "nothing is declared", so an unreadable
 * register acknowledges nothing and every row is judged exactly as it was
 * before the register existed.
 *
 * ABSENT AND CORRUPT ARE DIFFERENT FACTS, so they are returned separately. Both
 * yield `register: null` and therefore the same fail-closed suppression
 * behaviour, but only one of them is a defect somebody has to fix: a file that
 * is not there declares nothing, while a file that is there and does not parse
 * declares things nobody is honouring. Collapsing them into one silent `null`
 * meant a bad merge into the JSON produced no signal in any channel.
 *
 * @returns {{register: unknown, parseError: string|null}}
 */
function loadDispositions() {
  let raw;
  try {
    raw = readFileSync(path.join(REPO_ROOT, DISPOSITION_PATH), 'utf8');
  } catch (e) {
    // ENOENT is the ordinary "nothing is dormant" case. Anything else — a
    // permission denial, a directory where the file should be — is NOT an
    // absence, and per deploy-integrity R7 must not be reported as one.
    if (e && e.code === 'ENOENT') return { register: null, parseError: null };
    return { register: null, parseError: `${e?.code || 'read failed'}: ${e?.message || String(e)}` };
  }
  try {
    return { register: JSON.parse(raw), parseError: null };
  } catch (e) {
    return { register: null, parseError: e?.message || String(e) };
  }
}

/**
 * Build the classified rows from the live IO (gh run-history + git log), plus
 * the disposition register's own findings.
 */
function buildRows() {
  const states = workflowStates();
  const { register, parseError: registerParseError } = loadDispositions();
  const today = new Date().toISOString().slice(0, 10);
  const rows = [];
  for (const entry of WATCHED) {
    const run = lastSuccessfulRun(entry.workflow, declaredPauseSince(entry.boundary));
    const codeAt = lastCodeChange(entry.paths);
    if (!codeAt) continue; // path removed from the tree — nothing to compare.
    const drift = classifyDrift({ codeAt, run, maxDays: entry.maxDays });
    const history = recentRuns(entry.workflow);
    const health = classifyRunHealth(history.rows, entry.maxFailureStreak || FAILING_STREAK);
    const wf = classifyWorkflowState(states.get(entry.workflow));
    // Any ONE of these is enough to fail. Drift already had teeth; the workflow
    // -state ones are what six weeks of red full-app-deploy-commercial and eight
    // consecutive red nightly reconciles needed and did not have.
    const conditions = conditionsOf(drift, health, wf);
    const disposition = classifyDisposition({ register, workflow: entry.workflow, today });
    const verdict = applyDisposition({ conditions, disposition });
    rows.push({
      ...entry,
      codeAt,
      ...drift,
      ...health,
      workflowState: wf.state,
      disabled: wf.disabled,
      stateUnknown: wf.unknown,
      conditions,
      // Carried on the row so a --json consumer can tell a signed-off row from a
      // clean one without re-parsing prose, and so the REASON a declaration was
      // refused travels with the row that is still red because of it.
      dispositionDeclared: disposition.declared,
      dispositionHasEntry: disposition.hasEntry === true,
      dispositionReason: disposition.reason,
      disposition: disposition.entry,
      acknowledged: verdict.acknowledged,
      acknowledgedConditions: verdict.acknowledgedConditions,
      unacknowledged: verdict.unacknowledged,
      stale: verdict.stale,
    });
  }
  const findings = auditDispositionRegister({
    register,
    parseError: registerParseError,
    rows: rows.map((r) => ({ workflow: r.workflow, conditions: r.conditions })),
  });
  return { rows, findings };
}

/** One line per row, for both the ok and the fail report. */
function describeRow(r) {
  const when = r.queryFailed ? 'UNKNOWN (run-history query failed)'
    : r.neverRan ? 'NEVER RUN'
      : `last success ${r.runAt.slice(0, 10)}`;
  const drift = (r.queryFailed || r.neverRan) ? '' : `, code ${r.codeAt.slice(0, 10)} (+${r.driftDays}d)`;
  // Named, not silent: a dry run that was skipped is the difference between
  // "nobody dispatched this" and "somebody dispatched it and it deployed
  // nothing", and those need different responses.
  const dry = r.dryRunsSkipped ? `  [${r.dryRunsSkipped} dry run(s) ignored]` : '';
  // Named separately from dry runs, because the CAUSE is different and the fix
  // is different: a dry run was asked for, a stood-down run was refused. Silence
  // here would make a declared-paused lane indistinguishable from one nobody
  // has dispatched.
  const paused = r.pausedRunsSkipped
    ? `  [${r.pausedRunsSkipped} run(s) ignored — estate DECLARED paused, they deployed nothing]`
    : '';
  const fail = r.failureStreak ? `  [${r.failureStreak} consecutive FAILURE(s) since]` : '';
  const off = r.stateUnknown ? '  [workflow state UNKNOWN]' : r.disabled ? `  [workflow ${r.workflowState}]` : '';
  // #4144 — a signed-off row must never read as a clean one. The verdict column
  // says ACK rather than ok, and this says by whom and until when, on the same
  // line, every run.
  const ack = r.acknowledged
    ? `  [ACKNOWLEDGED ${r.acknowledgedConditions.join('+')} by ${r.disposition?.owner ?? '?'} until ${r.disposition?.reviewBy ?? '?'}]`
    : '';
  return `${when}${drift}${dry}${paused}${fail}${off}${ack}`;
}

/** Everything wrong with one row, as operator-readable lines. */
function reasonsFor(r) {
  const out = [];
  if (r.queryFailed) out.push(`run history UNKNOWN — the gh query failed: ${r.queryError}`);
  else if (r.neverRan) out.push(`has NEVER run${r.dryRunsSkipped ? ` for real (${r.dryRunsSkipped} dry run(s) ignored — a dry run deploys nothing)` : ''}`);
  else if (r.stale && r.driftDays > r.maxDays) out.push(`${r.driftDays} days of undeployed code (limit ${r.maxDays})`);
  if (r.failing) out.push(`THE DEPLOY PATH IS FAILING — ${r.failureStreak} consecutive failed run(s), newest conclusion "${r.lastConclusion}". A recent last-success does NOT mean this path works.`);
  if (r.disabled) out.push(`THE WORKFLOW IS SWITCHED OFF (state "${r.workflowState}") — it cannot run on its schedule or on dispatch until re-enabled: gh workflow enable ${r.workflow}`);
  if (r.stateUnknown) out.push('workflow state UNKNOWN — it was not in the `gh workflow list` page we read, so we cannot say whether it is enabled. Not the same as active.');
  // A REFUSED declaration is printed beside the red row it failed to cover.
  // Silence here would be the worst of both: the operator believes the path is
  // signed off in the register and cannot see why the report is still red
  // (deploy-integrity R7 — say what was actually established).
  if (r.dispositionHasEntry && !r.dispositionDeclared) {
    out.push(`its ${DISPOSITION_PATH} entry was REFUSED and acknowledges NOTHING — ${r.dispositionReason}`);
  } else if (r.dispositionDeclared && r.unacknowledged?.length) {
    out.push(
      `its ${DISPOSITION_PATH} entry acknowledges ${r.acknowledgedConditions.join(', ') || 'nothing here'} `
      + `but NOT ${r.unacknowledged.join(', ')} — a disposition covers only what it names.`,
    );
  }
  return out;
}

async function main() {
  const { rows, findings } = buildRows();
  const estates = [];
  for (const e of ESTATES) estates.push(await probeEstate(e));

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ rows, estates, dispositionFindings: findings }, null, 2));
  }

  // ── the LIVE estate, first: it is the fact the operator was missing ───────
  console.log('[deploy-staleness] live estate vs main:');
  for (const e of estates) {
    // The verdict word is STALE/ok, not BEHIND/ok: an estate can be exactly on
    // main and still stale (nothing has built for a week), and one that is
    // behind by a few minutes is not. Printing the classifier's own state next
    // to it keeps the two facts from being conflated.
    const verdict = e.stale ? 'STALE' : 'ok   ';
    console.log(`  ${verdict}  ${e.name.padEnd(12)} ${e.liveSha ? e.liveSha.slice(0, 8) : '????????'}  [${e.state}] ${e.detail}`);
  }
  // An estate we cannot see must never read as an estate that is current.
  // Until #3730 these two lines asserted that Azure Government had no publicly
  // reachable marker and was therefore unmeasurable. It does, and it was not —
  // it was merely unmeasured, 251 commits behind, for seven days. Both clouds
  // are now in ESTATES and both are probed above; the dedicated single-purpose
  // alarm is .github/workflows/cross-cloud-drift-alarm.yml.
  console.log('  note: every estate above was PROBED. An estate that could not be read reports');
  console.log('        [unknown] and fails — its drift is UNKNOWN, never zero.');

  console.log('[deploy-staleness] watched deploy paths:');
  for (const r of rows) {
    // THREE words, not two. `ACK` is a declared, owned, expiring decision that
    // this path is deliberately dormant — it is NOT `ok`, and conflating them
    // would make the register the allowlist it refuses to be (#4144).
    const verdict = r.stale ? 'STALE' : r.acknowledged ? 'ACK  ' : 'ok   ';
    console.log(`  ${verdict}  ${r.workflow.padEnd(38)} ${describeRow(r)}`);
  }

  const { stale, code } = decide(rows, findings);
  const badEstates = estates.filter((e) => e.stale);
  const acked = rows.filter((r) => r.acknowledged);

  // The acknowledged block prints on EVERY run — before the pass/fail branch —
  // so a deliberately dormant deploy path can never become invisible. That is
  // the whole difference between this and an allowlist: an allowlisted row
  // disappears, an acknowledged one is restated, with its owner and its expiry,
  // until somebody drains it or the review lapses.
  if (acked.length) {
    console.log(`\n[deploy-staleness] ${acked.length} deploy path(s) are DECLARED deliberately dormant `
      + `(${DISPOSITION_PATH}) — reported, not failed:\n`);
    for (const r of acked) {
      console.log(`  ${r.workflow}  [${r.disposition?.disposition}]  owner ${r.disposition?.owner}  review by ${r.disposition?.reviewBy}`);
      console.log(`    acknowledges: ${r.acknowledgedConditions.join(', ')}`);
      console.log(`    ${r.disposition?.reason}\n`);
    }
  }

  if (findings.length) {
    console.error(`\n[deploy-staleness] FAIL — ${findings.length} disposition-register finding(s). `
      + 'A register nobody drains stops describing reality.\n');
    for (const f of findings) {
      console.error(`  ${f.subject}  [${f.kind}]`);
      console.error(`      ${f.why}\n`);
    }
  }

  if (stale.length === 0 && badEstates.length === 0 && findings.length === 0) {
    console.log('[deploy-staleness] OK — every watched deploy path has run since its code last');
    console.log('  changed, none is failing or disabled, every measured estate is current, and');
    console.log(`  every dormant path is declared in ${DISPOSITION_PATH}.`);
    return 0;
  }

  if (badEstates.length) {
    console.error(`\n[deploy-staleness] FAIL — ${badEstates.length} live estate(s) are not running main.\n`);
    for (const e of badEstates) {
      console.error(`  ${e.name} — ${e.detail}`);
      console.error(`    running: ${e.liveSha ? e.liveSha.slice(0, 12) : 'unknown'}   marker: ${ESTATES.find((x) => x.name === e.name)?.markerUrl}`);
      console.error('    roll it: gh workflow run loom-roll-and-validate.yml --ref main\n');
    }
  }

  if (stale.length) {
    console.error(`\n[deploy-staleness] FAIL — ${stale.length} deploy path(s) are stale, failing or disabled.\n`);
    for (const r of stale) {
      console.error(`  ${r.workflow}`);
      for (const reason of reasonsFor(r)) console.error(`    ${reason}`);
      console.error(`    why it matters: ${r.why}`);
      console.error(`    dispatch: gh workflow run ${r.workflow} --ref main\n`);
    }
    console.error('  A merged fix is not a deployed fix. If the drift is intentional, raise maxDays');
    console.error('  for that entry WITH a reason — that is a deployment review, not a config tweak.');
    console.error(`  If the path is DELIBERATELY dormant, declare it in ${DISPOSITION_PATH}`);
    console.error('  with an owner, a measured reason and an expiring reviewBy; it then reports as');
    console.error('  ACK rather than failing. Only `never-run` and `drift` can be declared that way.');
    console.error('  A FAILING or DISABLED path is never signed off at all: fix or re-enable it.\n');
  }
  return code || 1;
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then((c) => process.exit(c));
}
