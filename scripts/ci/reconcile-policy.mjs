/**
 * reconcile-policy.mjs — decision logic for the SCHEDULED reconcile of
 * deploy-fiab-commercial.yml, plus a FILE-FED CLI the workflow calls.
 *
 * Everything above the `CLI` banner at the bottom is pure: no Azure calls, no
 * network, no clock. The CLI reads files and argv that the workflow's own
 * `run:` blocks produced (they own the `az` / `gh` I/O and its exit codes) and
 * turns them into a verdict, so the decisions stay unit-testable end to end.
 *
 * WHY THIS EXISTS (refs #2775, refs #2860)
 * ---------------------------------------------------
 * deploy-fiab-commercial.yml is the ONLY workflow that runs
 * `az deployment sub create -f platform/fiab/bicep/main.bicep`, so it is the
 * only path that can apply Console configuration (LOOM_* env vars, role grants,
 * module wiring) to a running estate. #2881 fixed the topology guard that had
 * refused every scheduled run since the workflow was created.
 *
 * That unblocked the path — and the path, as it stood, had THREE ways to
 * destroy or duplicate the production estate the moment it first succeeded.
 * All three are the same defect class the repo keeps finding: a control that
 * was verified in isolation and never walked end to end.
 *
 *   1. TEARDOWN. The `Teardown` step's condition is
 *        always() && steps.provision.outcome == 'success'
 *        && (github.event_name == 'schedule' || ...)
 *      so a SUCCESSFUL scheduled run runs `.github/scripts/fiab-teardown.sh`,
 *      which deletes RG_NAME *and every other* `rg-csa-loom-*` resource group
 *      in the subscription. The nightly "reconcile" was a nightly `rm -rf` that
 *      had never reached its own last step. Fixed in the workflow; invariant I1
 *      in check-reconcile-safety.mjs keeps it fixed.
 *
 *   2. REGION. `AZURE_LOCATION: ${{ inputs.region || 'eastus2' }}`. A schedule
 *      carries no inputs, so the nightly reconcile targeted **eastus2** while
 *      the live estate is **centralus**. It would not have reconciled anything;
 *      it would have stamped a second estate in another region — and then torn
 *      both down, because (1) sweeps the whole subscription by prefix.
 *      resolveReconcileRegion() below derives the region from the hub that is
 *      actually there.
 *
 *   3. IMAGES. `appImageTags.console` defaults to 'v0.1' in BOTH bicep files
 *      and `commercial.bicepparam` never set it, while production runs a
 *      commit-SHA tag. So `deployAppsEnabled=true` — the flag that has to be
 *      true for Console env vars to apply at all — would have rewritten the
 *      running Console image to a tag that does not exist. That is why it was
 *      left false, and why the estate has been unable to receive configuration.
 *
 * THE INVARIANT THIS FILE EXISTS TO HOLD
 * --------------------------------------
 *   A scheduled reconcile must never change a RUNNING image.
 *
 * It is held by measurement, not by hope: the workflow reads the tag each
 * Container App is actually running (read-only `az containerapp list`), and
 * pins `appImageTags` to exactly those values via the `readEnvironmentVariable`
 * mechanism `gcc-high.bicepparam` / `commercial-full.bicepparam` already use.
 * The resulting ARM PUT is a no-op for the image and applies everything else.
 *
 * …AND THE WAY THAT MEASUREMENT WENT STALE (#3676, measured 2026-08-17)
 * --------------------------------------------------------------------
 * The measurement was correct. It was just taken SIXTEEN MINUTES before it was
 * used, and the roll lane writes the same field.
 *
 *   07:03:06  deploy-fiab-commercial starts (schedule)
 *   07:03:40  [reconcile] PIN console loom-console:587ac3b8…   <- true then
 *   07:04:36  loom-roll-and-validate starts for b9ca620b
 *   07:10:56  revision 0000755 — loom-console:b9ca620b…        <- the roll lands
 *   07:19:48  revision 0000756 — loom-console:587ac3b8…        <- the APPLY, stale
 *   07:27:26  deploy-fiab-commercial: success
 *
 * Both lanes reported success. Nothing anywhere compared the estate AFTER the
 * apply with what the roll had established, so a nine-minute-old security fix
 * (PR #3665, GHSA-v2g8-gp3r-rg4r) was reverted off production in silence.
 *
 * It had happened before. The 2026-08-15 scheduled run (31870181337) pinned
 * `8f8e569a` at 06:44:38, roll 31870718201 moved the console to `2dda97b4`
 * between 06:57 and 07:10, and the deploy's own outputs at 07:26:33 record
 * `"console": "8f8e569a…"` — the same revert, two days earlier, equally silent.
 *
 * SO THIS FILE NOW HOLDS TWO MORE INVARIANTS:
 *
 *   I-FRESH   The pin that is APPLIED was measured immediately before the
 *             apply, not at the top of the job. decidePinRefresh() re-reads and
 *             RE-PINS to whatever is running now; it refuses only when the
 *             estate could not be read at all, or when a key that was pinned
 *             has become UNKNOWN. Re-pinning (rather than refusing) is
 *             deliberate: a roll lands inside a scheduled deploy's window
 *             roughly one night in three, and a guard that refuses one night in
 *             three is a guard that gets switched off. Re-pinning to the tag
 *             that is RUNNING is also strictly safer than the tag that was
 *             running — a running image is a proven-pullable image.
 *
 *   I-BEHIND  After the apply, the console must be running what the most recent
 *             EFFECTIVE roll put there. decideEstateRegression() fails the run
 *             loudly when it is not, and fails CLOSED when either side of that
 *             comparison cannot be established. This is the half that matters:
 *             I-FRESH narrows the window, it does not close it (a roll can land
 *             while ARM is mid-apply), so something has to NOTICE.
 *
 * …AND THE WAY I-BEHIND FAILED TO NOTICE (#3676 REOPENED, 2026-08-19)
 * -------------------------------------------------------------------
 * I-BEHIND shipped, ran on the very next revert, and reported OK.
 *
 *   06:57:53  [repin] measured + pinned console 83e7cab6…
 *   07:04:56  revision 0000782 — loom-console:150d2937…   <- roll 32225337320
 *   07:10:19  revision 0000783 — loom-console:83e7cab6…   <- the apply, stale
 *   07:11:02  roll 32225337320 completes, SUCCESS
 *   07:14:52  [estate-vs-roll] "0 run(s) completed in that window"  -> OK
 *   07:14:18  deploy-fiab-commercial: SUCCESS
 *
 * The decision logic was correct; its POPULATION was empty. The gate built that
 * population from the GitHub Actions API, and at 07:14:52 that API's filtered
 * listing did not contain a run that had completed at 07:11:02. Replaying the
 * gate's exact query today returns that run and drives the same code straight
 * to `regression`, so nothing about the comparison needed fixing.
 *
 * WHY the API omitted it is NOT established and is not asserted anywhere in
 * this file. What IS established is the design error: the gate asked a
 * third-party, eventually-consistent index a question about OUR estate, while
 * the estate held a timestamped, lag-free answer the whole time.
 *
 *   I-ESTATE  The window is read from the Container App's OWN revision history
 *             (selectRevisionOverwrite), which needs no token, no Actions API
 *             and no consistency window. A revision exists the moment ARM
 *             creates it. It is consulted FIRST and is strictly additive — it
 *             can turn an OK into a regression, never a regression into an OK.
 *
 * …AND THE TWO WAYS I-ESTATE COULD STILL HAVE READ THE WRONG THING (2026-08-21)
 * ----------------------------------------------------------------------------
 * Both found in independent review of the change above (#3797, #3798), and both
 * are about which FACT the comparison rests on rather than about the comparison.
 *
 *   I-SERVING  "The live image" is the revision TAKING TRAFFIC, not the newest
 *              one. selectRevisionOverwrite read recency, which is true on this
 *              estate only because app-deployments.bicep pins
 *              `latestRevision: true` on an app running in Multiple mode
 *              expressly so traffic CAN be split (console-bluegreen-roll.yml).
 *              A roll landing at weight 0 while the deploy's revision keeps
 *              100% would have read as `ahead` — a false green in the exact
 *              class this gate exists to catch. selectServingRevision reads
 *              `properties.trafficWeight`, which the platform computes from
 *              whichever split is configured, and a payload that carries no
 *              weights at all is UNKNOWN rather than a quiet fall back to
 *              recency (#3798).
 *
 *   I-BLAME    'overwritten' is an ATTRIBUTION and is claimed ONLY when THIS
 *              apply's revision came AFTER the competing one. The first draft
 *              of I-SERVING dropped that precondition and accused this apply of
 *              overwriting revisions that landed after it — including, exactly,
 *              a blue-green green revision deployed at weight 0 and still being
 *              health-gated. With an auto-dispatch wired to that verdict the
 *              gate would have promoted an image another lane was validating.
 *              Later-than-ours is 'drifted': loud, exit 1, no direction, no
 *              roll-forward target (deploy-integrity R7).
 *
 *   I-DEFINITE An unreadable SECOND source must not discard a definite FIRST
 *              one. `revisionSelection === 'unknown'` used to return before the
 *              Actions-API comparison was consulted, throwing away an
 *              ESTABLISHED regression — and with it the roll-forward SHA — on
 *              the one run where a source that HAD answered could say what to
 *              do next. Only `regression` survives that path; an `ok` never
 *              does, so an unreadable estate still cannot be laundered green
 *              (#3797).
 *
 * AND DETECTION IS NOT RECOVERY (#3799)
 * -------------------------------------
 * On a definite `regression` carrying a 40-hex SHA the CLI writes that SHA to
 * the file named by `--heal-request`, and the deploy's auto-heal step dispatches
 * loom-roll-and-validate at it, then re-reads the estate to see whether the
 * image actually came back. The run still fails: healing must not convert a
 * detected regression into a green build, or this class goes invisible again.
 * Nothing is dispatched for `unknown` (nothing established) or `drifted` (no
 * direction claimed — rolling to a guessed SHA could move a HEALTHY estate
 * backwards).
 *
 * FAIL-CLOSED, AND NOT THE SAME WAY THE OLD BASH FAILED
 * -----------------------------------------------------
 * `deployAppsEnabled` starts at the SAFE value ('false', from
 * SCHEDULE_FLAG_DEFAULTS in deploy-trigger-policy.mjs) and is upgraded to
 * 'true' only when every running image has been positively identified. An
 * unreadable estate, a digest-pinned container, or two containers running the
 * same repo at different tags all resolve to UNKNOWN, and UNKNOWN keeps the old
 * (safe, infra-only) behaviour instead of guessing. UNKNOWN is never collapsed
 * into "absent" — that collapse is the exact bug #2881 removed from the hub
 * count, and the exact class recorded in the repo's own notes as "UNKNOWN
 * reported as NEGATIVE".
 *
 * Run: node --test scripts/ci/__tests__/reconcile-policy.test.mjs
 */
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';

/**
 * Every `appImageTags` key, the container-image REPOSITORY it names, and the
 * environment variable `commercial.bicepparam` reads it from.
 *
 * The repo column is the load-bearing one: it is what lets a running container
 * be matched back to the key that would rewrite it. check-reconcile-safety.mjs
 * re-derives this mapping from the bicep on every CI run and fails if the two
 * disagree, so this table cannot silently drift away from what ARM would do.
 *
 * The env-var names match gcc-high.bicepparam / commercial-full.bicepparam
 * one-for-one where those files already name one; the three that no boundary
 * param file had yet (dbtRunner, transformRunner, mapsTiles) follow the same
 * LOOM_<APP>_TAG convention.
 */
export const APP_IMAGE_TAGS = Object.freeze([
  { key: 'console', repo: 'loom-console', envVar: 'LOOM_CONSOLE_TAG' },
  { key: 'mcp', repo: 'loom-azmcp', envVar: 'LOOM_MCP_TAG' },
  { key: 'mcpBridge', repo: 'loom-mcp-bridge', envVar: 'LOOM_MCP_BRIDGE_TAG' },
  { key: 'orchestrator', repo: 'loom-orchestrator', envVar: 'LOOM_ORCHESTRATOR_TAG' },
  { key: 'activator', repo: 'loom-activator', envVar: 'LOOM_ACTIVATOR_TAG' },
  { key: 'mirroring', repo: 'loom-mirroring', envVar: 'LOOM_MIRRORING_TAG' },
  { key: 'directLake', repo: 'loom-direct-lake-shim', envVar: 'LOOM_DIRECTLAKE_TAG' },
  { key: 'maf', repo: 'loom-copilot-maf', envVar: 'LOOM_MAF_TAG' },
  { key: 'setupOrchestrator', repo: 'loom-setup-orchestrator', envVar: 'LOOM_SETUP_ORCHESTRATOR_TAG' },
  { key: 'scriptRunner', repo: 'loom-script-runner', envVar: 'LOOM_SCRIPT_RUNNER_TAG' },
  { key: 'wrangler', repo: 'loom-wrangler-host', envVar: 'LOOM_WRANGLER_TAG' },
  // dbtRunner is NEW (refs #2775). admin-plane/main.bicep passed
  // `imageTag: appImageTags.console` to integration/dbt-runner.bicep, which
  // builds `${acr}/loom-dbt-runner:${imageTag}` — so ONE key drove TWO
  // different repositories, running at two different tags in production
  // (loom-console at a commit SHA, loom-dbt-runner at v0.1). Pinning the key to
  // either running tag necessarily rewrites the other. It is also live already:
  // commercial-full.bicepparam pins `console: 'v2.1'`, which asks ACR for a
  // `loom-dbt-runner:v2.1` that no producer has ever pushed. Split into its own
  // key, read optionally so no existing param bag needs updating.
  { key: 'dbtRunner', repo: 'loom-dbt-runner', envVar: 'LOOM_DBT_RUNNER_TAG' },
  { key: 'transformRunner', repo: 'loom-transform-runner', envVar: 'LOOM_TRANSFORM_RUNNER_TAG' },
  { key: 'mapsTiles', repo: 'loom-maps-tileserver', envVar: 'LOOM_MAPS_TILES_TAG' },
  { key: 'duckdb', repo: 'loom-duckdb', envVar: 'LOOM_DUCKDB_TAG' },
  { key: 'loomMigrate', repo: 'loom-migrate', envVar: 'LOOM_MIGRATE_TAG' },
  // loom-prpt-renderer (#5524) — DEFAULT-ON paginated-report renderer.
  { key: 'prptRenderer', repo: 'loom-prpt-renderer', envVar: 'LOOM_PRPT_RENDERER_TAG' },
  { key: 'risingwave', repo: 'loom-risingwave', envVar: 'LOOM_RISINGWAVE_TAG' },
  // loom-unity (#2681). admin-plane/main.bicep now deploys the Unity-Catalog-
  // compatible OSS metastore DEFAULT-ON on every boundary and binds
  // LOOM_UNITY_URL, so its image became a hard prerequisite of the apps phase in
  // the same change. Before that it was produced only by gov-build-images.yml
  // and consumed only by a manual gov-uc-purview-wire.yml dispatch, so no
  // preflight covered it; now the Commercial lane's resolver picks it up
  // automatically from this table.
  //
  // canonicalApp (#4064). `iceberg-catalog` DELIBERATELY runs this SAME
  // loom-unity repository — admin-plane/main.bicep's `module icebergCatalog`
  // call hands data-plane/iceberg-catalog-aca.bicep the identical
  // `${acr}/loom-unity:${appImageTags.?unity ?? 'v0.1'}` image expression the
  // loomUnity module reads — and the data-plane roll updates the pair
  // sequentially, ~25s apart.
  // Bucketing by repo alone therefore reads "one repo at two tags" inside that
  // window and manufactures UNKNOWN out of a healthy mid-roll estate, which
  // made deploy-fiab-commercial's pin-refresh refuse (run 32819058867). The
  // key's pin FOLLOWS the canonical app alone; iceberg-catalog is a FOLLOWER
  // that runs the same image by design and CONVERGES to the key's tag on the
  // next apply — that convergence is this reconcile's declared model, not
  // drift. A separate appImageTags key is NOT the fix: two keys declaring the
  // same repo receive the identical hits array and both go UNKNOWN.
  { key: 'unity', repo: 'loom-unity', envVar: 'LOOM_UNITY_TAG', canonicalApp: 'loom-unity' },
  // loom-trino (#2678). The N7e Federated SQL engine is now DEFAULT-ON as a
  // scale-to-zero Container App (data-plane/loom-trino-aca.bicep) wired straight
  // from admin-plane/main.bicep, so `appImageTags.trino` is read on every
  // boundary and its image is a prerequisite of the apps phase. Without an entry
  // here a scheduled reconcile would redeploy it at the BICEP DEFAULT rather than
  // the tag actually running — the exact drift this table exists to prevent.
  { key: 'trino', repo: 'loom-trino', envVar: 'LOOM_TRINO_TAG' },
  // loom-directlake (#3291). The HYP-5 Direct Lake columnar scan/frame service
  // is now DEFAULT-ON via compute/loom-directlake-app.bicep, wired from
  // admin-plane/main.bicep, so `appImageTags.directLakeSvc` is read on every
  // boundary and its image is a prerequisite of the apps phase.
  //
  // NOTE THE KEY. `directLake` (above) pins loom-direct-lake-shim — a DIFFERENT
  // app in a DIFFERENT repo (apps/fiab-direct-lake-shim, C#/TOM). Reusing that
  // key here would have recreated the exact one-key-two-repos defect the
  // dbtRunner split was opened to fix (#2775), where pinning the key to either
  // running tag necessarily rewrote the other.
  { key: 'directLakeSvc', repo: 'loom-directlake', envVar: 'LOOM_DIRECTLAKE_SVC_TAG' },
]);

/** key -> entry, for callers that have a key in hand. */
export const APP_IMAGE_TAG_BY_KEY = Object.freeze(
  Object.fromEntries(APP_IMAGE_TAGS.map((e) => [e.key, e])),
);

/**
 * Parse a container image reference into its parts.
 *
 * Handles every shape that appears in this estate:
 *   acrxxxx.azurecr.io/loom-console:5f9edba7…   registry + repo + tag
 *   mcr.microsoft.com/azure-functions/python:4  multi-segment repo
 *   loom-console:v0.1                           registry-less (bicep-local)
 *   acr.azurecr.io/loom-console@sha256:…        digest pin (NOT a tag)
 *
 * @param {string} image
 * @returns {{registry:string, repo:string, tag:string|null, digest:string|null}|null}
 *          null when the reference cannot be parsed at all.
 */
export function parseImageRef(image) {
  const s = String(image ?? '').trim();
  if (!s) return null;

  // Split off a digest first: it is unambiguous and may coexist with a tag.
  let digest = null;
  let rest = s;
  const at = rest.indexOf('@');
  if (at !== -1) {
    digest = rest.slice(at + 1) || null;
    rest = rest.slice(0, at);
    if (!digest) return null;
  }

  // A registry is the first path segment ONLY when it looks like a host
  // (contains a dot or a port). `loom-console:v1` has no registry.
  const segments = rest.split('/');
  let registry = '';
  if (segments.length > 1 && (segments[0].includes('.') || segments[0].includes(':'))) {
    registry = segments.shift();
  }
  const pathPart = segments.join('/');
  if (!pathPart) return null;

  // The tag is after the LAST colon, and only if that colon is in the final
  // path segment (a registry port colon has already been removed above).
  let repo = pathPart;
  let tag = null;
  const colon = pathPart.lastIndexOf(':');
  if (colon !== -1) {
    repo = pathPart.slice(0, colon);
    tag = pathPart.slice(colon + 1) || null;
    if (!repo || !tag) return null;
  }
  return { registry, repo, tag, digest };
}

/**
 * Match every running container back to the `appImageTags` key that governs it,
 * and decide, per key, whether the running tag is KNOWN.
 *
 * SHARED-REPO ENTRIES (#4064). An entry may declare `canonicalApp`: several
 * Container Apps deliberately run that ONE repository, and the key's pin
 * follows the app named `canonicalApp` alone. Semantics, per shape:
 *
 *   canonical present, single tag  -> pinned to the canonical's tag. A
 *     follower mid-roll on the previous tag is NOT drift — it runs the same
 *     image by design and converges to the key's tag on the next apply — so
 *     its ~25s lag no longer manufactures UNKNOWN (deploy-fiab-commercial run
 *     32819058867 refused a healthy estate on exactly that).
 *   canonical present, running by digest -> UNKNOWN (unchanged: a tag cannot
 *     be derived from a digest without resolving it in ACR).
 *   canonical ABSENT while other apps DO run the repo -> UNKNOWN, naming the
 *     missing canonical and the apps that do run it. "Absent" would be a lie —
 *     the repo IS running, and deploying would rewrite the followers, not
 *     merely create an app (deploy-integrity R7).
 *   nothing runs the repo at all -> absent (unchanged).
 *
 * Entries WITHOUT `canonicalApp` behave exactly as before.
 *
 * FOLLOWER OBSERVABILITY (#4240). Converging a follower is the declared model,
 * but converging it SILENTLY makes two different estates look identical: the
 * benign ~25s mid-roll straddle, and a follower that has been stuck on the
 * wrong image for days because its own roll keeps failing. Both used to leave
 * no trace at all. So a divergence now emits a NOTE — an observation, never a
 * verdict: `notes` is not read by decideDeployApps(), decidePinRefresh(), or
 * any other consumer, and a key that pins with a diverged follower pins
 * identically to one whose followers agree. The note states only what was
 * MEASURED (which app runs which reference, versus the canonical's tag) and
 * does NOT claim which of the two estates it is — the read is a single instant
 * and cannot distinguish them (deploy-integrity R7).
 *
 * A note is emitted ONLY where the divergence is established: the canonical
 * resolved to exactly one tag, and a non-canonical container on the same
 * repository runs something else (a different tag, or a digest). When the
 * canonical itself is UNKNOWN there is no tag to differ FROM, so nothing is
 * claimed.
 *
 * @param {Array<{name?:string, image?:string}>|null} containers
 *        `az containerapp list` projection. null = the query FAILED (UNKNOWN),
 *        which is deliberately NOT the same as an empty estate.
 * @param {ReadonlyArray<{key:string, repo:string, envVar:string, canonicalApp?:string}>} [table]
 *        The policy table. Defaults to APP_IMAGE_TAGS; overridable so tests can
 *        prove a behaviour is caused by a declaration, not by a loosened
 *        predicate.
 * @returns {{
 *   probed: boolean,
 *   pinned: Record<string,string>,
 *   absent: string[],
 *   unknown: Array<{key:string, why:string}>,
 *   notes: Array<{key:string, note:string}>,
 * }}
 */
export function resolveRunningImageTags(containers, table = APP_IMAGE_TAGS) {
  if (containers === null || containers === undefined) {
    return {
      probed: false,
      pinned: {},
      absent: [],
      unknown: table.map((e) => ({
        key: e.key,
        why: 'the container-app query failed, so no running tag could be read',
      })),
      // Nothing was measured, so nothing can be observed about a follower.
      notes: [],
    };
  }

  // repo -> observed refs
  /** @type {Map<string, Array<{name:string, ref:ReturnType<typeof parseImageRef>, raw:string}>>} */
  const byRepo = new Map();
  for (const c of containers) {
    const raw = String(c?.image ?? '');
    const ref = parseImageRef(raw);
    if (!ref) continue;
    const list = byRepo.get(ref.repo) || [];
    list.push({ name: String(c?.name ?? ''), ref, raw });
    byRepo.set(ref.repo, list);
  }

  const pinned = {};
  const absent = [];
  const unknown = [];
  /** Observations only — never consulted by any verdict (#4240). */
  const notes = [];

  for (const entry of table) {
    let hits = byRepo.get(entry.repo) || [];
    /** Non-canonical containers on this repo, kept for the divergence note. */
    let followers = [];
    if (hits.length === 0) {
      // Nothing is running this repository. Deploying it CREATES an app; it
      // cannot change a running image, so the invariant is untouched.
      absent.push(entry.key);
      continue;
    }
    if (entry.canonicalApp) {
      // Shared-repo entry (#4064): the key's pin follows the canonical app
      // alone; the other apps on this repo are followers that converge to the
      // key's tag on the next apply. Restricting the hits BEFORE the
      // digest/tag logic is what stops a follower's transient mid-roll lag
      // from reading as "one repo at two tags".
      const canonical = hits.filter((h) => h.name === entry.canonicalApp);
      if (canonical.length === 0) {
        // The repo IS running — just not on the app the pin follows. Calling
        // that "absent" would be a lie: deploying would not merely create an
        // app, it would rewrite the followers. This is a strange estate; say
        // exactly what is missing and what is there.
        unknown.push({
          key: entry.key,
          why:
            `${entry.repo} is running on ${hits.map((h) => h.name).join(', ')} but its canonical app ` +
            `${entry.canonicalApp} — the app this key's pin follows — is not running it; ` +
            'no tag can be adopted from a follower alone',
        });
        continue;
      }
      followers = hits.filter((h) => h.name !== entry.canonicalApp);
      hits = canonical;
    }
    const digestPinned = hits.filter((h) => h.ref.digest);
    if (digestPinned.length) {
      unknown.push({
        key: entry.key,
        why: `running by digest (${digestPinned.map((h) => h.name).join(', ')}); a tag cannot be derived from a digest without resolving it in ACR`,
        digest: true,
      });
      continue;
    }
    const tags = [...new Set(hits.map((h) => h.ref.tag).filter(Boolean))];
    if (tags.length !== 1) {
      unknown.push({
        key: entry.key,
        why: `${hits.length} container(s) run ${entry.repo} at ${tags.length} different tags (${tags.join(', ') || 'none'}); one appImageTags key cannot preserve both`,
      });
      continue;
    }
    pinned[entry.key] = tags[0];

    // The key is pinned. If a follower on this repository is running something
    // OTHER than that tag, say so — the pin is unchanged either way (#4240).
    const diverged = followers.filter((h) => h.ref.digest || h.ref.tag !== tags[0]);
    if (diverged.length) {
      notes.push({
        key: entry.key,
        note:
          `${entry.key} pins to ${tags[0]} from its canonical app ${entry.canonicalApp}; ` +
          `${diverged.map((h) => `${h.name} runs ${h.ref.digest ? `${entry.repo}@${h.ref.digest}` : `${entry.repo}:${h.ref.tag}`}`).join(', ')}. ` +
          'These apps share one image by design, so the next apply writes the pinned tag to all of them. ' +
          'A single read cannot tell a mid-roll straddle (converges on the next apply) from a follower that is no longer converging at all — ' +
          'if this same divergence appears on the NEXT run too, it is the latter.',
      });
    }
  }

  return { probed: true, pinned, absent, unknown, notes };
}

/**
 * Decide the FINAL `deployAppsEnabled` for a run.
 *
 * Composition, deliberately: `baseValue` is whatever deploy-trigger-policy.mjs
 * already resolved (an operator's input on a dispatch, SCHEDULE_FLAG_DEFAULTS'
 * safe 'false' on a schedule). This function may only ever UPGRADE the
 * scheduled value to 'true', and only on positive evidence. It never touches an
 * operator's explicit dispatch choice — a human who typed `deploy_apps_enabled`
 * has taken responsibility for the image tags they are deploying.
 *
 * @param {object} a
 * @param {string} a.eventName
 * @param {string} a.baseValue              'true' | 'false' from the trigger policy
 * @param {ReturnType<typeof resolveRunningImageTags>} a.resolution
 * @returns {{value:'true'|'false', reason:string, upgraded:boolean}}
 */
export function decideDeployApps({ eventName, baseValue, resolution } = {}) {
  const base = String(baseValue) === 'true' ? 'true' : 'false';

  if (eventName !== 'schedule') {
    return {
      value: base,
      upgraded: false,
      reason: `operator dispatch — deploy_apps_enabled stays as supplied (${base}).`,
    };
  }
  if (base === 'true') {
    return { value: 'true', upgraded: false, reason: 'already enabled upstream.' };
  }
  if (!resolution || resolution.probed !== true) {
    return {
      value: 'false',
      upgraded: false,
      reason:
        'the running container images could not be read, so pinning appImageTags to them is impossible. ' +
        'Staying infra-only rather than deploying the bicep default (v0.1) over a running estate.',
    };
  }
  if (resolution.unknown.length) {
    return {
      value: 'false',
      upgraded: false,
      reason:
        'these image tags are UNKNOWN, not absent: ' +
        resolution.unknown.map((u) => `${u.key} (${u.why})`).join('; ') +
        '. Staying infra-only.',
    };
  }
  if (!resolution.pinned.console) {
    return {
      value: 'false',
      upgraded: false,
      reason:
        'no running loom-console image was found, so this is not a reconcile of a live Console. ' +
        'Bringing one up is an operator dispatch (run_mode=full), not an unattended job.',
    };
  }
  return {
    value: 'true',
    upgraded: true,
    reason:
      `every running image is pinned to its CURRENT tag (${Object.keys(resolution.pinned).length} resolved, ` +
      `${resolution.absent.length} not deployed), so app-deployments.bicep re-applies Console env with a ` +
      'no-op image. This is what makes a scheduled reconcile able to configure the estate.',
  };
}

/** `rg-csa-loom-admin-<region>` — the name admin-plane deploys under. */
const ADMIN_RG_RE = /^rg-csa-loom-admin-([a-z0-9]+)$/;

/**
 * Work out which region a run must target — ADOPT the estate, or REFUSE.
 *
 * The bug this replaces (refs #3029): `AZURE_LOCATION: ${{ inputs.region ||
 * 'eastus2' }}`, plus a resolver that honoured that default on every dispatch.
 * A schedule carries no inputs and a dispatch that leaves the blank field blank
 * carries none either, so BOTH aimed at eastus2 while the estate lives in
 * centralus. Run 31065425280 is the receipt: the guard printed
 * `PROCEED -- reconciling the existing hub` and the resolver then reported all
 * 18 apps "not deployed", because it was looking at the wrong region. A
 * `run_mode=full` on those inputs would have stamped a complete SECOND estate
 * and left the real one untouched.
 *
 * The region is not a tag: `rg-csa-loom-admin-<region>`, `vnet-csa-loom-hub-
 * <region>` and `uami-loom-console-<region>` are all derived from it, so a wrong
 * region does not fail — it SUCCEEDS against a different, empty estate.
 *
 * THERE IS THEREFORE NO DEFAULT REGION. Every outcome is one of:
 *   - adopt   the region of the single hub that exists (loudly stated), or
 *   - accept  an explicit input that MATCHES the estate, or
 *   - accept  an explicit input when the subscription provably holds no hub
 *             (a genuine first-run install), or
 *   - REFUSE.
 *
 * A mismatch between an explicit `region` and the hub that exists is a hard
 * refusal on every trigger. It cannot be overridden here: a second Console in
 * the same subscription is already forbidden by resolveTopologyGuard, so
 * "deploy to a different region of this sub" has no legitimate caller. A second
 * estate goes in a different subscription.
 *
 * @param {object} a
 * @param {string} a.eventName
 * @param {string} [a.requestedRegion]  the `region` input
 * @param {string[]|null} [a.adminRgNames] rg-csa-loom-admin-* names in the sub;
 *                                         null = the query FAILED (UNKNOWN)
 * @returns {{decision:'use'|'refuse', region?:string, source?:'input'|'adopted', reason:string}}
 */
export function resolveReconcileRegion({
  eventName,
  requestedRegion = '',
  adminRgNames = null,
} = {}) {
  const requested = String(requestedRegion || '').trim();
  const dispatchHint =
    'Dispatch with an explicit `region` input naming the region you mean (the workflow declares it required).';

  // UNKNOWN is not "no hub". A read that failed establishes nothing about the
  // estate, and "I could not look" must never be spent as "there is nothing
  // there" (deploy-integrity R7).
  if (adminRgNames === null || adminRgNames === undefined) {
    return {
      decision: 'refuse',
      reason:
        'could not list rg-csa-loom-admin-* resource groups, so it is UNKNOWN which region this ' +
        'subscription\'s estate is in — and therefore UNKNOWN whether ' +
        `${requested ? `the requested region (${requested})` : 'any region'} would reconcile it or ` +
        'build a second one beside it. Refusing. Re-run once `az group list` works.',
    };
  }

  const regions = [...new Set(
    adminRgNames
      .map((n) => ADMIN_RG_RE.exec(String(n).trim()))
      .filter(Boolean)
      .map((m) => m[1]),
  )];

  // ---- no hub in this subscription: a genuine first-run install -----------
  if (regions.length === 0) {
    if (requested) {
      return {
        decision: 'use',
        region: requested,
        source: 'input',
        reason:
          `no rg-csa-loom-admin-* exists in this subscription, so this is a first-run install at the ` +
          `region you named (${requested}). Nothing is being reconciled.`,
      };
    }
    return {
      decision: 'refuse',
      reason:
        'this subscription holds no CSA Loom hub, so there is no estate to derive a region from, and ' +
        'no region may be assumed — assuming one is exactly how a "reconcile" became a second estate ' +
        `in another region (#3029). ${dispatchHint}`,
    };
  }

  // ---- hubs exist: the estate decides, or an explicit input must match ----
  if (regions.length > 1) {
    if (requested && regions.includes(requested)) {
      return {
        decision: 'use',
        region: requested,
        source: 'input',
        reason:
          `this subscription holds hubs in ${regions.length} regions (${regions.join(', ')}); the ` +
          `explicit region input selects ${requested}, which is one of them.`,
      };
    }
    return {
      decision: 'refuse',
      reason:
        `this subscription holds hubs in ${regions.length} regions (${regions.join(', ')})` +
        (requested
          ? `, and the requested region (${requested}) is not one of them. Deploying there would build ` +
            'a THIRD estate rather than reconciling either existing one.'
          : ', and no region input was supplied to choose between them. ' + dispatchHint),
    };
  }

  const [only] = regions;
  if (!requested) {
    return {
      decision: 'use',
      region: only,
      source: 'adopted',
      reason:
        `no region input was supplied; ADOPTED ${only}, the region of the only CSA Loom hub in this ` +
        `subscription (rg-csa-loom-admin-${only}). No region was assumed — this one was measured.`,
    };
  }
  if (requested !== only) {
    return {
      decision: 'refuse',
      reason:
        `region=${requested} was requested, but the only CSA Loom hub in this subscription is in ` +
        `${only} (rg-csa-loom-admin-${only}). Deploying to ${requested} would NOT reconcile that hub — ` +
        `it would stand up a second, empty estate in ${requested} at full cost and leave the real one ` +
        `untouched, while every log line claimed a reconcile (#3029). Re-dispatch with ` +
        `region=${only}. If a second estate is genuinely intended it belongs in a different ` +
        'subscription (a second Console in this one is refused by the topology guard regardless).',
    };
  }
  return {
    decision: 'use',
    region: only,
    source: 'input',
    reason: `region=${only} matches the CSA Loom hub in this subscription (rg-csa-loom-admin-${only}).`,
  };
}

/**
 * The `NAME=value` lines to append to $GITHUB_ENV so `commercial.bicepparam`'s
 * `readEnvironmentVariable('LOOM_<APP>_TAG', 'v0.1')` calls resolve to the tags
 * that are actually running.
 *
 * Only PINNED keys are emitted. An absent key is left to the param file's
 * default on purpose: there is no running image to preserve, and inventing one
 * would be a guess.
 *
 * @param {Record<string,string>} pinned
 * @returns {string[]}
 */
export function tagEnvLines(pinned = {}) {
  const lines = [];
  for (const entry of APP_IMAGE_TAGS) {
    const tag = pinned?.[entry.key];
    if (!tag) continue;
    lines.push(`${entry.envVar}=${tag}`);
  }
  return lines;
}

// ===========================================================================
// I-FRESH — the pin that is APPLIED must have been measured just now (#3676)
// ===========================================================================

/** envVar -> appImageTags key, for reading pins back out of the environment. */
export const KEY_BY_TAG_ENV_VAR = Object.freeze(
  Object.fromEntries(APP_IMAGE_TAGS.map((e) => [e.envVar, e.key])),
);

/**
 * The pins a previous step exported, read back out of an environment bag.
 *
 * `reconcile-resolve.mjs` writes `LOOM_<APP>_TAG=<tag>` to $GITHUB_ENV, which
 * GitHub then injects into every later step. That environment IS the record of
 * what the apply will write, because `commercial.bicepparam` resolves
 * `readEnvironmentVariable('LOOM_CONSOLE_TAG', 'v0.1')` at bicep-compile time —
 * i.e. inside `az deployment sub create`, not when the args file was composed.
 * (That is also what makes re-pinning possible at all: a later $GITHUB_ENV
 * write reaches the apply without touching the sha256-locked args file.)
 *
 * @param {Record<string,string|undefined>} env
 * @returns {Record<string,string>} key -> tag
 */
export function pinsFromEnv(env = {}) {
  const out = {};
  for (const entry of APP_IMAGE_TAGS) {
    const v = env?.[entry.envVar];
    if (typeof v === 'string' && v.trim()) out[entry.key] = v.trim();
  }
  return out;
}

/**
 * Compare the pins already exported with a FRESH read of the estate.
 *
 * Four classes, deliberately kept apart:
 *   moved     pinned to X, now running Y — the roll race. RE-PIN to Y.
 *   appeared  not pinned, now running Y — an app came up under us and the
 *             param-file default would be written over it. RE-PIN to Y.
 *   vanished  pinned to X, no longer running anything. Not a revert (writing X
 *             CREATES the app), so it is reported, not refused.
 *   unknown   pinned to X, and the fresh read cannot say what it runs.
 *
 * @param {Record<string,string>} previous  key -> tag, from pinsFromEnv()
 * @param {ReturnType<typeof resolveRunningImageTags>} resolution fresh read
 */
export function comparePins(previous = {}, resolution = null) {
  const moved = [];
  const appeared = [];
  const vanished = [];
  const unknown = [];
  if (!resolution || resolution.probed !== true) {
    return { probed: false, moved, appeared, vanished, unknown };
  }
  const unknownWhy = new Map((resolution.unknown || []).map((u) => [u.key, u.why]));
  const absent = new Set(resolution.absent || []);
  const unknownDigest = new Set((resolution.unknown || []).filter((u) => u.digest === true).map((u) => u.key));
  for (const entry of APP_IMAGE_TAGS) {
    const was = previous?.[entry.key];
    const now = resolution.pinned?.[entry.key];
    if (was && unknownWhy.has(entry.key)) {
      unknown.push({ key: entry.key, repo: entry.repo, was, why: unknownWhy.get(entry.key), digest: unknownDigest.has(entry.key) });
      continue;
    }
    if (was && absent.has(entry.key)) {
      vanished.push({ key: entry.key, repo: entry.repo, was });
      continue;
    }
    if (was && now && was !== now) {
      moved.push({ key: entry.key, repo: entry.repo, was, now });
      continue;
    }
    if (!was && now) {
      appeared.push({ key: entry.key, repo: entry.repo, now });
    }
  }
  return { probed: true, moved, appeared, vanished, unknown };
}

/**
 * Decide what to do immediately before the apply.
 *
 * @param {object} a
 * @param {string} a.deployAppsEnabled  the FINAL value the az command carries
 * @param {Record<string,string>} a.previous  pins already exported
 * @param {ReturnType<typeof resolveRunningImageTags>|null} a.resolution fresh read
 * @param {string} [a.readError]  why the fresh read failed, when it did
 * @param {boolean} [a.acknowledgeDigestPinned] LOOM_ALLOW_IMAGE_TAG_REVERT=true. Covers ONLY apps that
 *        run by digest: the operator already told the revert gate that writing this deploy's tag over
 *        them is intended. Any other unknown still refuses.
 * @returns {{decision:'proceed'|'refuse', repin:Record<string,string>,
 *            comparison:ReturnType<typeof comparePins>, reason:string}}
 */
export function decidePinRefresh({ deployAppsEnabled, previous = {}, resolution = null, readError = '', acknowledgeDigestPinned = false } = {}) {
  const comparison = comparePins(previous, resolution);
  const none = { repin: {}, comparison };

  // A run that does not render the Container Apps writes no image, so there is
  // no pin to be stale. Saying this out loud beats a silent skip: the step is
  // still reached, still logs, and still cannot be mistaken for a check that
  // ran and found nothing.
  if (String(deployAppsEnabled) !== 'true') {
    return {
      ...none,
      decision: 'proceed',
      reason:
        `deployAppsEnabled=${String(deployAppsEnabled) || '(empty)'} — app-deployments.bicep does not run on this ` +
        'deploy, so no container image is written and no pin can go stale. Nothing to re-measure.',
    };
  }

  if (!resolution || resolution.probed !== true) {
    return {
      ...none,
      decision: 'refuse',
      reason:
        'the RUNNING container images could not be re-read immediately before the apply, so it is UNKNOWN ' +
        'whether the tags this deploy is about to write are still the tags that are running. They were measured ' +
        'minutes ago and the roll lane writes the same field (#3676). Refusing rather than applying a pin that ' +
        'cannot be shown to be current — an unreadable estate is not permission to proceed (deploy-integrity R7)' +
        (readError ? `. Detail: ${String(readError).slice(0, 400)}` : '.'),
    };
  }

  // The revert gate (assert-no-silent-image-tag-revert.mjs) accepts LOOM_ALLOW_IMAGE_TAG_REVERT=true as an
  // explicit, logged choice. Without honouring it HERE the acknowledgement is reachable and useless: this step
  // refuses the same digest-pinned app one step later (Gov run 41977484915). Only digest-pinned unknowns are
  // covered; an unreadable or ambiguous tag stays a refusal.
  const acknowledged = acknowledgeDigestPinned === true ? comparison.unknown.filter((u) => u.digest === true) : [];
  const stillUnknown = comparison.unknown.filter((u) => !acknowledged.includes(u));
  if (stillUnknown.length) {
    return {
      ...none,
      acknowledged: [],
      decision: 'refuse',
      reason:
        'these images were pinned by this run and the fresh read can no longer say what they are running: ' +
        stillUnknown.map((u) => `${u.key} (pinned ${u.was}; ${u.why})`).join('; ') +
        '. Applying the earlier pin might revert them and might not — UNKNOWN is not "unchanged". Refusing.',
    };
  }
  const ackNote = acknowledged.length
    ? ` ACKNOWLEDGED via LOOM_ALLOW_IMAGE_TAG_REVERT=true: ${acknowledged.map((u) => u.key).join(', ')} run by digest and this deploy writes its tag over them, as the operator chose.`
    : '';

  const repin = { ...(resolution.pinned || {}) };
  const drifted = comparison.moved.length + comparison.appeared.length;
  if (drifted === 0) {
    return {
      ...none,
      repin,
      acknowledged,
      decision: 'proceed',
      reason:
        `re-measured ${Object.keys(repin).length} running image(s) immediately before the apply; every one still ` +
        'matches the tag this deploy will write. The ARM PUT is a no-op for every image.' + ackNote,
    };
  }

  const parts = [];
  if (comparison.moved.length) {
    parts.push(
      'MOVED under this run: ' +
        comparison.moved.map((m) => `${m.repo} ${m.was} -> ${m.now}`).join(', '),
    );
  }
  if (comparison.appeared.length) {
    parts.push(
      'came up under this run: ' +
        comparison.appeared.map((m) => `${m.repo} now running ${m.now}`).join(', '),
    );
  }
  return {
    ...none,
    repin,
    acknowledged,
    decision: 'proceed',
    reason:
      ackNote.trimStart() + ` RE-PINNED ${drifted} image(s) to what is running RIGHT NOW — ${parts.join('; ')}. ` +
      'Applying the earlier measurement would have written the older tag back over the estate, which is exactly ' +
      'how PR #3665 was reverted nine minutes after it went live (#3676). The what-if above previewed the earlier ' +
      'tag for these image fields; every other argument is byte-identical, and the tags written are tags that are ' +
      'currently RUNNING, so they are known-pullable without a further registry read.',
  };
}

// ===========================================================================
// I-BEHIND — after the apply, the estate must not be behind the last roll
// ===========================================================================

/**
 * The lanes that legitimately write `loom-console`'s image, and how to read the
 * SHA each run actually shipped.
 *
 * WHY BOTH. Scanning only loom-roll-and-validate would make this gate cry wolf
 * the moment somebody uses full-app-deploy-commercial (which builds AND rolls
 * from its own head SHA): the estate would be ahead of the roll lane and the
 * gate would call that a regression. A guard that cries wolf is a guard that
 * gets switched off, so both writers are in the population.
 *
 * `job` is matched against the run's JOB names, not the run conclusion, because
 * a roll run can conclude SUCCESS having rolled NOTHING — measured 2026-08-17,
 * run 32006479915: `Should this roll proceed?` succeeded, `Roll image + validate
 * live URL` was SKIPPED (the console image had not built), and the run reports
 * `success`. Reading the run conclusion would have named 66bb26e7 as "the last
 * successful roll" when nothing of the sort had been deployed.
 *
 * `tagFrom` says where that run's shipped SHA lives:
 *   'title'    loom-roll-and-validate's `run-name` — `roll <sha> (…)`. Its
 *              `head_sha` is the DEFAULT-BRANCH HEAD at trigger time, NOT the
 *              SHA it rolls (#2963), so the title is the only honest source.
 *   'headSha'  full-app-deploy-commercial builds from its own checkout, so the
 *              run's head_sha IS the tag it pushes and rolls.
 */
export const CONSOLE_ROLL_SOURCES = Object.freeze([
  Object.freeze({
    workflow: 'loom-roll-and-validate.yml',
    jobPattern: 'Roll image + validate live URL',
    tagFrom: 'title',
  }),
  Object.freeze({
    workflow: 'full-app-deploy-commercial.yml',
    jobPattern: 'Roll Container Apps to new image',
    tagFrom: 'headSha',
  }),
]);

/** A 40-hex commit SHA — the only tag shape this gate can compare. */
export const SHA_TAG_RE = /^[0-9a-f]{40}$/;

/**
 * The `appImageTags` key that drives `loom-console`, DERIVED from the table
 * rather than spelled 'console' at each use site.
 *
 * The repo has already shipped one key whose name and repository disagreed
 * (`directLake` pins loom-direct-lake-shim, `directLakeSvc` pins loom-
 * directlake), so a literal 'console' here would be a second place that can
 * drift. If the table ever stops naming loom-console this throws at import,
 * which is the honest outcome: the gate cannot pin a repository it cannot find.
 */
export const CONSOLE_IMAGE_KEY = (() => {
  const e = APP_IMAGE_TAGS.find((x) => x.repo === 'loom-console');
  if (!e) throw new Error('reconcile-policy: APP_IMAGE_TAGS names no entry for the loom-console repository.');
  return e.key;
})();

/**
 * The Container App the CONSOLE_ROLL_SOURCES population is about.
 *
 * It is a literal because it is a literal in the lane it describes:
 * loom-roll-and-validate.yml hard-codes `env.APP_NAME: loom-console` and takes
 * no app input, so that workflow can only ever roll this one app. A contract
 * test in roll-race.test.mjs re-reads that line, so the literal cannot outlive
 * the fact it restates.
 */
export const CONSOLE_APP_NAME = 'loom-console';

/**
 * Which workflow can roll a given Container App FORWARD, and with what inputs.
 *
 * ── WHY THIS TABLE EXISTS (#3676) ──────────────────────────────────────────
 *
 * The auto-heal step (#3799) dispatched loom-roll-and-validate.yml
 * unconditionally, which is correct for exactly one app and wrong for every
 * other: that lane hard-codes `APP_NAME: loom-console`, so dispatching it to
 * repair an overwritten `loom-unity` would roll the CONSOLE and report a
 * successful heal of an app it never touched. A heal that names the wrong app
 * is worse than no heal, so the lane is looked up rather than assumed.
 *
 * ── WHAT IS DELIBERATELY ABSENT ────────────────────────────────────────────
 *
 * Most `APP_IMAGE_TAGS` repositories have NO automated roll lane in this repo
 * (measured 2026-09-03: the only workflows that run `az containerapp update`
 * against an admin-plane app are loom-roll-and-validate.yml — console only —
 * full-app-deploy-commercial.yml, and loom-dataplane-roll.yml). An app that is
 * not in this table therefore gets a REGRESSION REPORT and an explicit "no
 * automated roll lane exists for this app" — never a dispatch at a lane that
 * would roll something else. Detection without repair is a stated gap; a
 * mis-aimed repair is a new defect.
 *
 * full-app-deploy-commercial.yml is not offered as a heal lane even for the six
 * apps it rolls: it BUILDS from its own checkout, so dispatching it does not
 * roll the estate to the overwritten SHA — it rolls to whatever it builds.
 *
 * @type {Readonly<Record<string, {workflow:string, kind:'console'|'dataplane'}>>}
 */
export const ESTATE_ROLL_LANES = Object.freeze({
  [CONSOLE_APP_NAME]: Object.freeze({ workflow: 'loom-roll-and-validate.yml', kind: 'console' }),
  // loom-dataplane-roll.yml takes `apps` (a comma list of loom-unity,
  // iceberg-catalog, loom-trino), `tag`, `boundary` and `location`. Either
  // unity-pair member pulls in the other by design — they share one image.
  'loom-unity': Object.freeze({ workflow: 'loom-dataplane-roll.yml', kind: 'dataplane' }),
  'iceberg-catalog': Object.freeze({ workflow: 'loom-dataplane-roll.yml', kind: 'dataplane' }),
  'loom-trino': Object.freeze({ workflow: 'loom-dataplane-roll.yml', kind: 'dataplane' }),
});

/**
 * Pull the rolled SHA out of loom-roll-and-validate's `run-name`.
 *
 * The contract is that workflow's `run-name:` literal:
 *   roll <tag> (build-triggered)   |   roll <tag> (manual dispatch)
 *
 * A dispatch may name a floating tag ('latest', a prefix). That is a perfectly
 * normal roll and NOT an error — but the SHA it resolved to lives only inside
 * that run, so this returns `sha: null` and the caller must treat it as
 * UNKNOWN rather than comparing a floating name to a commit SHA.
 *
 * @param {string} title
 * @returns {{tag:string, sha:string|null, trigger:string}|null} null = unparseable
 */
export function parseRollRunTitle(title) {
  const m = /^roll\s+(\S+)\s+\((build-triggered|manual dispatch)\)\s*$/.exec(String(title ?? '').trim());
  if (!m) return null;
  const tag = m[1];
  return { tag, sha: SHA_TAG_RE.test(tag) ? tag : null, trigger: m[2] };
}

/**
 * Which console-writing run last actually shipped an image?
 *
 * @param {Array<{id:(number|string), workflow:string, title?:string, headSha?:string,
 *                completedAt:string, jobCompletedAt?:string, jobConclusion:(string|null)}>|null} runs
 *        Already filtered by the caller to runs that COMPLETED after the pin was
 *        measured. `jobConclusion: null` means the run's jobs could not be read.
 *        `runs: null` means the run list itself could not be read.
 *
 *        ORDERING USES `jobCompletedAt` WHEN PRESENT, and the honest reason is
 *        NOT the one this comment used to give. It claimed the run stamp trails
 *        the `az containerapp update` by "4m45s (update 07:10:44, run completed
 *        07:15:30)". Re-measured from the Actions API for run 32225337320 — the
 *        incident-night roll those numbers named — the record is:
 *
 *          step "Roll Container App to new image"  07:04:42Z → 07:05:14Z
 *          roll job `completed_at`                          07:11:01Z
 *          run `updated_at`                                 07:11:02Z
 *
 *        Neither 07:10:44 nor 07:15:30 appears in that run's run/job/step
 *        record. Job→run is ONE SECOND, not 4m45s, and on Gov (run 32260846293,
 *        a single job) it is zero — which is structural, not luck: the roll job
 *        is the LAST job of `loom-roll-and-validate` and the only job of
 *        `gov-console-roll`, so the run stamp cannot trail it by more than
 *        runner teardown. (#3822.)
 *
 *        What the record DOES show is a 5m47s gap between the image write
 *        (07:05:14Z) and the job's completion (07:11:01Z), spent in "Wait for
 *        revision health", "Purge Front Door", "Validate live URL" and
 *        "Gate — in-VNet UAT". So `jobCompletedAt` is not a tight proxy for the
 *        write either; it is simply the tightest stamp the caller already
 *        fetches, and it never PRECEDES the write, which is the property
 *        ordering needs. The stamp that actually brackets the write is the roll
 *        STEP's `completed_at`, free in the same jobs payload — use it if this
 *        ordering ever needs to be tighter than "after the write".
 *        `completedAt` remains the fallback so a caller that cannot supply the
 *        job time still gets an answer rather than an exception.
 * @returns {{status:'none'|'found'|'unknown', roll?:object, reason:string}}
 */
export function selectLastConsoleRoll(runs) {
  if (runs === null || runs === undefined) {
    return {
      status: 'unknown',
      reason:
        'the console-rolling workflow runs could not be listed, so it is UNKNOWN what the estate was last rolled ' +
        'to and therefore UNKNOWN whether this deploy moved it backwards.',
    };
  }
  const unreadable = runs.filter((r) => r && r.jobConclusion === null);
  if (unreadable.length) {
    return {
      status: 'unknown',
      reason:
        `${unreadable.length} console-rolling run(s) completed in this window but their jobs could not be read ` +
        `(${unreadable.map((r) => `${r.workflow}#${r.id}`).join(', ')}), so it is UNKNOWN whether any of them ` +
        'shipped an image. "I could not look" is not "nothing happened".',
    };
  }
  const shipped = runs.filter((r) => r && r.jobConclusion === 'success');
  if (!shipped.length) {
    return {
      status: 'none',
      reason:
        `the Actions API listed ${runs.length} completed console-rolling run(s) in that window and none of them ` +
        'had a successful roll job, so THE ACTIONS API shows nothing this deploy could have overwritten. That is ' +
        'a statement about the API listing, NOT about the estate: on 2026-08-19 this same clause read "0 run(s)" ' +
        'and went green while roll 32225337320 — completed 3m50s earlier — had in fact been overwritten. The ' +
        'estate itself is read by the revision-history check, which does not depend on this listing.',
    };
  }
  /** When the image write actually landed, as closely as this data allows. */
  const wroteAt = (r) => Date.parse(r?.jobCompletedAt || r?.completedAt || 0) || 0;
  const latest = shipped.reduce((a, b) => (wroteAt(b) > wroteAt(a) ? b : a));
  const source = CONSOLE_ROLL_SOURCES.find((s) => s.workflow === latest.workflow);
  if (!source) {
    return {
      status: 'unknown',
      reason:
        `run ${latest.id} came from '${latest.workflow}', which is not in CONSOLE_ROLL_SOURCES, so this file ` +
        'does not know how to read the SHA it shipped. An unrecognised writer is not a pass.',
    };
  }
  let sha = null;
  if (source.tagFrom === 'headSha') {
    const v = String(latest.headSha || '').trim();
    sha = SHA_TAG_RE.test(v) ? v : null;
  } else {
    const parsed = parseRollRunTitle(latest.title);
    sha = parsed ? parsed.sha : null;
  }
  if (!sha) {
    return {
      status: 'unknown',
      reason:
        `${latest.workflow} run ${latest.id} shipped an image at ${latest.completedAt}, but the SHA it shipped ` +
        `could not be read from ${source.tagFrom === 'headSha' ? `its head_sha ('${latest.headSha || ''}')` : `its run title (${JSON.stringify(latest.title || '')})`}` +
        ' — a floating tag, or a changed run-name. Comparing the estate to a SHA that was never established would ' +
        'assert something this code did not measure (deploy-integrity R7).',
    };
  }
  return {
    status: 'found',
    roll: { id: latest.id, workflow: latest.workflow, sha, completedAt: latest.completedAt },
    reason: `${latest.workflow} run ${latest.id} shipped loom-console:${sha} at ${latest.completedAt}.`,
  };
}

/**
 * WHICH revision is the estate actually SERVING? (#3798)
 *
 * ── WHY RECENCY WAS NOT AN ANSWER, ONLY A COINCIDENCE ───────────────────────
 *
 * selectRevisionOverwrite used to read "the newest revision in the window" as
 * "the live image". Measured on the Commercial estate 2026-08-21:
 *
 *   activeRevisionsMode : Multiple
 *   revisions           : 54, every one active
 *   trafficWeight       : 53 x 0, and exactly ONE at 100 (the newest)
 *   ingress traffic     : [{ latestRevision: true, weight: 100 }]
 *
 * So recency IS serving today — but only because app-deployments.bicep pins
 * `latestRevision: true` on an app whose mode is Multiple *specifically so that
 * traffic can be split imperatively* by console-bluegreen-roll.yml. The moment
 * that lane works, a roll can create revision N+1 carrying the new tag at
 * WEIGHT 0 while the deploy's revision keeps 100% of the traffic — and the
 * recency reading would report `ahead` ("this apply did not leave the estate
 * behind") about an estate that is serving the deploy's stale image. A false
 * green in the exact class #3676 exists to catch, produced by the gate written
 * to catch it.
 *
 * The platform computes `properties.trafficWeight` per revision from whatever
 * split is configured — including resolving `latestRevision: true` to an actual
 * revision — so reading the weights answers "what is serving" under BOTH split
 * styles, with no second API call and no assumption about the bicep.
 *
 * ── UNWEIGHTED IS ITS OWN STATUS, AND EVERY CALLER FAILS CLOSED ON IT ───────
 *
 * A payload where NO revision carries a weight is a projection that did not ask
 * for one. The first draft of this change fell back to RECENCY there and
 * claimed the fallback was disclosed in the verdict; it was not — on the path
 * that matters (`rollSelection.status === 'found'` and the estate on the roll's
 * SHA) the OK message never interpolates the revision reason at all, so the
 * fallback was silent, and flipping `trafficWeight` to null on an otherwise
 * identical incident payload turned `regression` + a heal SHA into a green
 * `ok`. There is also no caller it protected: `assert-estate-not-behind-roll`
 * has exactly ONE production call site (deploy-fiab-commercial.yml, three
 * invocations, all projecting `trafficWeight`), and the sovereign lanes do not
 * call it at all.
 *
 * So `unweighted` is reported as its own status and BOTH callers fail closed on
 * it: selectRevisionOverwrite returns UNKNOWN, and the `serving-tag` CLI exits
 * 1. Weights present and all ZERO, a digest-pinned serving revision, and
 * traffic split across two different IMAGES are equally UNKNOWN — the live
 * image is genuinely not a single comparable value.
 *
 * @param {Array<{name?:string, image?:string, trafficWeight?:(number|string|null)}>|null} revisions
 * @param {{app?:string}} [opts] `app` names the Container App this payload came
 *        from, so the reason cannot say "loom-console" about loom-unity
 *        (deploy-integrity R7). Defaults to the console for the single-app
 *        callers that predate #3676's estate-wide generalisation.
 * @returns {{status:'found'|'unweighted'|'unknown', tag?:string, name?:string,
 *            weight?:number, reason:string}}
 */
export function selectServingRevision(revisions, { app = CONSOLE_APP_NAME, templateImage = '' } = {}) {
  if (revisions === null || revisions === undefined || !Array.isArray(revisions)) {
    return {
      status: 'unknown',
      reason:
        'the revision history is not a readable array, so which revision is taking traffic could not be read from it.',
    };
  }
  /** A weight the platform actually reported. null = this revision reported none. */
  const weightOf = (r) => {
    const v = r?.trafficWeight;
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const weighted = revisions.map((raw) => ({ raw, w: weightOf(raw) })).filter((x) => x.w !== null);
  if (!weighted.length) {
    return {
      status: 'unweighted',
      reason:
        `none of the ${revisions.length} revision(s) in this payload carries a trafficWeight, so the traffic ` +
        'split was NOT read and which revision is serving is NOT established by this data.',
    };
  }
  const serving = weighted.filter((x) => x.w > 0);
  if (!serving.length) {
    // ── #5815 — NOTHING IS TAKING TRAFFIC, SO COMPARE WHAT IS CONFIGURED ────
    // An app that is stopped or scaled to zero (or carries no ingress traffic
    // config) has no revision at weight > 0. Whether ARM zeroes trafficWeight on
    // stop is NOT documented (Learn: trafficWeight is the weight assigned to the
    // revision, runningState is a separate field), so this does not claim the app
    // is stopped. It claims only what was read: no revision takes traffic, and
    // the TEMPLATE names this image. The template is the last WRITE, which is
    // exactly what an apply can leave behind and what the app runs when it
    // starts. That is weaker than "serving" and the reason says so. A template
    // that is absent or carries no tag stays UNKNOWN.
    const tref = parseImageRef(String(templateImage ?? ''));
    if (tref && tref.tag) {
      return {
        status: 'found',
        source: 'template',
        tag: tref.tag,
        name: '',
        weight: 0,
        reason:
          `all ${weighted.length} revision(s) of ${app} report traffic weight 0, so NO revision is taking traffic ` +
          `(stopped, scaled to zero or no ingress split — runningStatus was not read); the comparison uses the ` +
          `TEMPLATE image ${app}:${tref.tag} (properties.template.containers[0].image), which is what it will run, ` +
          'not an image that is being served.',
      };
    }
    return {
      status: 'unknown',
      reason:
        `all ${weighted.length} revision(s) that report a traffic weight report 0, so NO revision is taking ` +
        'traffic and the image the estate serves cannot be derived from the split, and the template image ' +
        `${JSON.stringify(String(templateImage ?? ''))} carries no tag this gate can compare either. That is not ` +
        '"the newest one" — it is an app that is serving nothing, which this gate will not guess past.',
    };
  }
  const tags = new Set();
  for (const { raw, w } of serving) {
    const ref = parseImageRef(String(raw?.image ?? ''));
    const tag = ref && ref.tag ? ref.tag : null;
    if (!tag) {
      return {
        status: 'unknown',
        reason:
          `revision ${JSON.stringify(String(raw?.name ?? ''))} is SERVING (${w}% of traffic) an image ` +
          `${JSON.stringify(String(raw?.image ?? ''))} that carries no tag this gate can compare ` +
          `${ref && ref.digest ? '(it is digest-pinned, and a digest does not name a commit)' : '(unparseable)'}.`,
      };
    }
    tags.add(tag);
  }
  if (tags.size > 1) {
    return {
      status: 'unknown',
      reason:
        `traffic is split across ${tags.size} different images (${[...tags].join(', ')}), so "the image the estate ` +
        'is running" is not a single value this gate can compare against the tag this deploy applied.',
    };
  }
  const top = serving.reduce((a, b) => (b.w > a.w ? b : a));
  return {
    status: 'found',
    tag: [...tags][0],
    name: String(top.raw?.name ?? ''),
    weight: top.w,
    reason:
      `revision ${String(top.raw?.name ?? '')} is serving ${app}:${[...tags][0]} (${top.w}% of traffic` +
      `${serving.length > 1 ? `, across ${serving.length} revisions of the same image` : ''}).`,
  };
}

/**
 * Did THIS apply overwrite a newer image that landed inside its own window —
 * according to the ESTATE, not according to GitHub?
 *
 * ── WHY THIS EXISTS, WHEN selectLastConsoleRoll ALREADY DID THIS (#3676) ────
 *
 * On 2026-08-19 the post-apply gate ran, reported OK, and the estate had gone
 * backwards while it did. Measured from the Container App itself:
 *
 *   0000781  2026-08-19T05:46:46Z  loom-console:83e7cab6…
 *   0000782  2026-08-19T07:04:56Z  loom-console:150d2937…   <- the roll
 *   0000783  2026-08-19T07:10:19Z  loom-console:83e7cab6…   <- the apply, stale
 *
 * The gate's own verdict at 07:14:52Z was:
 *
 *   "0 run(s) completed in that window, none with a successful roll job"
 *
 * Roll run 32225337320 had completed at 07:11:02Z — 3m50s earlier — with its
 * `Roll image + validate live URL` job `success`. Replaying the gate's exact
 * query (`/actions/workflows/loom-roll-and-validate.yml/runs?status=completed
 * &per_page=30`, then the same jq `select(.completedAt > $since)`) returns that
 * run as the single candidate, which drives decideEstateRegression() straight
 * to `regression`. So the DECISION logic was right and the POPULATION was
 * empty. Why the Actions API omitted a run that had completed 3m50s earlier is
 * NOT established here and is deliberately not asserted.
 *
 * What IS established is the design defect: the gate asked a third-party,
 * eventually-consistent index a question about OUR estate, and the estate held
 * the answer the whole time, timestamped, one `az containerapp revision list`
 * away. This function is that read. It needs no token, no Actions API, and no
 * consistency window — a revision exists the moment ARM creates it.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 *
 * Take every revision created at or after the moment this deploy MEASURED the
 * tags it was going to write (the same `measured_at` the re-pin step records),
 * oldest first. Establish which revision is SERVING from the traffic weights
 * (selectServingRevision — NOT from recency, #3798). Then:
 *
 *   the LIVE revision's tag != the tag we applied
 *       -> the image the estate serves is not the one this apply wrote.
 *          Whatever else happened, this apply did not leave the estate behind.
 *          'ahead'.
 *   the LIVE revision's tag == the tag we applied, and a revision carrying a
 *   DIFFERENT tag sits EARLIER in the window than our own revision
 *       -> another writer put that tag on the estate and we wrote after it.
 *          'overwritten' — this is the incident, and the roll-forward target is
 *          read off the estate, not inferred.
 *   the LIVE revision's tag == the tag we applied, and the competing revision
 *   is LATER than ours (or we wrote nothing in this window at all)
 *       -> something wrote after this apply and is not taking traffic. This
 *          apply displaced NOTHING, so 'overwritten' would be an attribution
 *          the history contradicts. 'drifted' — exit 1, no direction claimed,
 *          NO roll-forward target, and therefore no auto-dispatch. The
 *          realistic producer is a blue-green green revision deployed at weight
 *          0 and still being health-gated (console-bluegreen-roll.yml), which
 *          promoting would race.
 *   otherwise
 *       -> 'none'. Nothing in this window contradicts what we applied.
 *
 * UNKNOWN IS NOT 'none'. An unreadable list, an unparseable createdTime, a
 * revision in the window whose image carries no comparable tag (a digest pin),
 * a payload carrying no traffic weights at all, a traffic split across two
 * different images, and "every weight is 0" all resolve to 'unknown', which the
 * caller fails closed on. Spending "I could not look" as "nothing happened" is
 * the collapse that produced this issue's green run and the one
 * deploy-integrity R7 forbids.
 *
 * WINDOW BOUND IS INCLUSIVE (`>=`). `measured_at` has second resolution and is
 * recorded BEFORE the read it timestamps, so a revision created in that same
 * second is genuinely ambiguous. Over-inclusion costs one extra comparison;
 * under-inclusion hides the incident.
 *
 * @param {Array<{name?:string, createdTime?:string, image?:string,
 *                trafficWeight?:(number|string|null)}>|null} revisions
 *        `az containerapp revision list` projection. null/undefined = the query
 *        FAILED, which is deliberately NOT an empty history. `trafficWeight` is
 *        what makes "live" mean SERVING rather than NEWEST; a payload without it
 *        is UNKNOWN, never a silent fall back to recency.
 * @param {{measuredAt?:string, appliedTag?:string, app?:string}} opts
 *        `app` names the Container App the payload came from, so every sentence
 *        below is about the app it was actually read from (deploy-integrity R7).
 * @returns {{status:'none'|'ahead'|'overwritten'|'drifted'|'unknown', reason:string,
 *            overwrittenTag?:string, liveTag?:string, liveRevision?:string,
 *            liveFrom?:'traffic',
 *            window?:Array<{name:string,createdTime:string,tag:string}>}}
 */
export function selectRevisionOverwrite(revisions, { measuredAt = '', appliedTag = '', app = CONSOLE_APP_NAME, templateImage = '' } = {}) {
  const applied = String(appliedTag || '').trim();
  if (revisions === null || revisions === undefined) {
    return {
      status: 'unknown',
      reason:
        "the Container App's revision history could not be read, so it is UNKNOWN whether another writer moved " +
        "the estate inside this apply's window and this apply put it back. \"I could not look\" is not \"nothing happened\".",
    };
  }
  if (!Array.isArray(revisions)) {
    return {
      status: 'unknown',
      reason:
        'the revision history did not arrive as a JSON array, so the az projection has changed shape and no ' +
        'window can be built from it. Refusing to read a pass out of an unrecognised payload.',
    };
  }
  const since = Date.parse(String(measuredAt || ''));
  if (!Number.isFinite(since)) {
    return {
      status: 'unknown',
      reason:
        `the moment this deploy measured the tags it would apply is not established (measured-at ` +
        `${JSON.stringify(String(measuredAt || ''))}), so the window in which a competing write could have landed ` +
        'cannot be bounded, and an unbounded window proves nothing either way.',
    };
  }

  const inWindow = [];
  for (const r of revisions) {
    const created = Date.parse(String(r?.createdTime ?? ''));
    if (!Number.isFinite(created)) {
      return {
        status: 'unknown',
        reason:
          `revision ${JSON.stringify(String(r?.name ?? ''))} carries no readable createdTime ` +
          `(${JSON.stringify(String(r?.createdTime ?? ''))}), so it cannot be placed inside or outside this ` +
          "apply's window. An unplaceable revision is UNKNOWN, never \"outside\".",
      };
    }
    if (created >= since) inWindow.push({ raw: r, createdMs: created });
  }

  if (!inWindow.length) {
    return {
      status: 'none',
      reason:
        `no ${app} revision was created at or after ${measuredAt}, so nothing wrote this field during the ` +
        'apply — neither this deploy nor anyone else — and there is nothing that could have been overwritten.',
    };
  }

  inWindow.sort((a, b) => a.createdMs - b.createdMs || String(a.raw?.name ?? '').localeCompare(String(b.raw?.name ?? '')));

  /** @type {Array<{name:string, createdTime:string, tag:string}>} */
  const tagged = [];
  for (const { raw } of inWindow) {
    const image = String(raw?.image ?? '');
    const ref = parseImageRef(image);
    const tag = ref && ref.tag ? ref.tag : null;
    if (!tag) {
      return {
        status: 'unknown',
        reason:
          `revision ${JSON.stringify(String(raw?.name ?? ''))} was created at ${String(raw?.createdTime ?? '')} — ` +
          `inside this apply's window — running ${JSON.stringify(image)}, which carries no tag this gate can ` +
          `compare ${ref && ref.digest ? '(it is digest-pinned, and a digest does not name a commit)' : '(unparseable)'}. ` +
          'Whether it was a NEWER image this apply overwrote is therefore UNKNOWN.',
      };
    }
    tagged.push({ name: String(raw?.name ?? ''), createdTime: String(raw?.createdTime ?? ''), tag });
  }

  const render = (rs) => rs.map((r) => `${r.name}@${r.createdTime}=${r.tag}`).join(', ');

  // ── WHAT IS THE ESTATE SERVING? (#3798) ───────────────────────────────────
  // The live image is the revision TAKING TRAFFIC. A payload that carries no
  // traffic data at all cannot answer that, and this gate does not answer it
  // from recency instead: the one production caller projects `trafficWeight`
  // (contract-tested), so an unweighted payload means the projection changed
  // under us, which is UNKNOWN and fails closed.
  const servingSel = selectServingRevision(revisions, { app, templateImage });
  if (servingSel.status !== 'found') {
    return {
      status: 'unknown',
      window: tagged,
      reason:
        `${servingSel.reason} Which image the estate SERVES is therefore unestablished, and it is NOT read off ` +
        `recency instead — "the newest revision" is the live one only while the app's traffic split is ` +
        '`latestRevision: true`, which this payload did not show (#3798). ' +
        `Window: ${render(tagged)}.`,
    };
  }
  const live = { tag: servingSel.tag, name: servingSel.name, how: servingSel.reason };

  if (!applied || live.tag !== applied) {
    return {
      status: 'ahead',
      window: tagged,
      liveTag: live.tag,
      liveRevision: live.name,
      liveFrom: 'traffic',
      reason:
        `the live ${app} image is ${app}:${live.tag} (${live.how}), which is not the tag this deploy ` +
        `applied${applied ? ` ('${applied}')` : ' (this deploy applied none)'} — so the image the estate is serving ` +
        `is not the one this apply wrote, and this apply did not leave the estate behind. Window: ${render(tagged)}.`,
    };
  }

  // ── THE ESTATE IS SERVING OUR TAG. WHO WROTE LAST? ────────────────────────
  //
  // `overwritten` is an ATTRIBUTION — "this run replaced that image" — and it
  // is only a fact when OUR write came AFTER the other one. The first draft of
  // the #3798 fix dropped that precondition (it took the newest non-applied
  // revision in the window unconditionally), which made the gate accuse this
  // apply of overwriting a revision that landed AFTER it, and then auto-
  // dispatch a roll on that accusation.
  //
  // That is not hypothetical. console-bluegreen-roll.yml deploys its green
  // revision at WEIGHT 0 and health-gates it for minutes before shifting
  // traffic. Estate during that window: blue serving 100% on the tag this
  // deploy applied, and a NEWER green revision at weight 0 carrying the
  // candidate. The dropped precondition turns that into `regression` +
  // `rollForwardTo=<green>`, and the auto-heal step then promotes an image
  // another lane is still validating — racing its traffic shift and its
  // rollback path. The gate would cause the class of defect it exists to catch.
  //
  // So: `overwritten` requires our revision to be LATER in the window than the
  // competing one. When it is not, this is `drifted` — still exit 1, still
  // loud, but no direction asserted, no roll-forward target, and therefore no
  // auto-dispatch. Same reasoning decideEstateRegression already applies to an
  // unattributable estate tag (deploy-integrity R7).
  const oursIdx = tagged.map((r) => r.tag).lastIndexOf(applied);
  const otherIdx = tagged.map((r) => r.tag !== applied).lastIndexOf(true);
  if (otherIdx === -1) {
    return {
      status: 'none',
      window: tagged,
      liveTag: live.tag,
      liveRevision: live.name,
      liveFrom: 'traffic',
      reason:
        `every ${app} revision created since ${measuredAt} runs the tag this deploy applied ` +
        `('${applied}'), and that is also the live image (${live.how}), so no other writer's image was ` +
        `overwritten. Window: ${render(tagged)}.`,
    };
  }
  const other = tagged[otherIdx];
  if (oursIdx === -1 || otherIdx > oursIdx) {
    return {
      status: 'drifted',
      window: tagged,
      liveTag: live.tag,
      liveRevision: live.name,
      liveFrom: 'traffic',
      reason:
        `THE ESTATE IS SERVING THE TAG THIS DEPLOY APPLIED ('${applied}', ${live.how}) WHILE A DIFFERENT IMAGE SITS ` +
        `IN THIS WINDOW UNSERVED: revision ${other.name} was created at ${other.createdTime} running ` +
        `${app}:${other.tag}` +
        (oursIdx === -1
          ? ', and NO revision carrying this deploy\'s tag was created in this window at all — so this apply did ' +
            'not write the live image and cannot have displaced anything.'
          : ` — AFTER this deploy's own revision ${tagged[oursIdx].name} (${tagged[oursIdx].createdTime}). This ` +
            'apply therefore did not overwrite it; something wrote afterwards and is not taking traffic.') +
        ' NO DIRECTION IS BEING CLAIMED and no roll-forward target is named: a revision deployed at weight 0 and ' +
        'still being health-gated (console-bluegreen-roll.yml does exactly this) looks identical from here, and ' +
        'promoting it would race the lane that owns it. Read the container app and the in-flight runs before ' +
        `acting. Window: ${render(tagged)}.`,
    };
  }

  return {
    status: 'overwritten',
    overwrittenTag: other.tag,
    window: tagged,
    liveTag: live.tag,
    liveRevision: live.name,
    liveFrom: 'traffic',
    reason:
      `revision ${other.name} was created at ${other.createdTime} running ${app}:${other.tag} — after this ` +
      `deploy measured the tags it would write (${measuredAt}) — and this deploy's own revision ` +
      `${tagged[oursIdx].name} then followed it at ${tagged[oursIdx].createdTime}; the estate is SERVING ` +
      `'${live.tag}', the tag THIS DEPLOY applied (${live.how}). Window: ${render(tagged)}.`,
  };
}

/**
 * How to state what the estate is running when the two reads can DISAGREE.
 *
 * `az containerapp show` returns the app TEMPLATE's image — the last thing
 * written to the field — while the traffic split says what is actually being
 * SERVED. Under the weight-0 roll of #3798 those are two different images, and
 * a message naming only the template would assert the wrong one as "what the
 * estate is running" (deploy-integrity R7). When they agree, this reads exactly
 * as it did before.
 *
 * @param {string|null} estateTag        from `az containerapp show`
 * @param {ReturnType<typeof selectRevisionOverwrite>|null} revisionSelection
 * @param {string} [app] the Container App both reads are about.
 */
function describeLive(estateTag, revisionSelection, app = CONSOLE_APP_NAME) {
  const template = String(estateTag ?? '').trim();
  const live = String(revisionSelection?.liveTag ?? '').trim();
  if (!live || live === template) return `${app} is now running '${template}'.`;
  return (
    `${app} is SERVING '${live}' (revision ${revisionSelection?.liveRevision || 'unnamed'}), while the ` +
    `container app's template names '${template}'. The template is the last WRITE; the traffic split is what the ` +
    'estate actually serves, and on this run they disagree.'
  );
}

/**
 * Did this deploy leave the estate BEHIND the last thing that rolled it?
 *
 * THREE FAILING VERDICTS, NOT ONE, AND THE DIFFERENCE IS THE REMEDIATION.
 * An earlier draft returned `regression` — headline "THE ESTATE WENT
 * BACKWARDS" — for a state whose own explanatory text said "something else
 * moved it", and printed a remediation naming the last COMPLETED roll's SHA.
 * The realistic producer of that state is a roll whose `az containerapp update`
 * landed AFTER the apply but whose RUN has not finished yet, so it is not in
 * the population at all. On the incident night that window was 5m47s, measured
 * from run 32225337320: the image write finished at 07:05:14Z and the roll job
 * did not complete until 07:11:01Z, the interval spent in revision health, the
 * Front Door purge, the live-URL validation and the in-VNet UAT gate. (An
 * earlier revision of this sentence said 4m45s and attributed it to job-vs-run;
 * that pair of timestamps is in no record of that run, and job→run there is one
 * second — see `selectLastConsoleRoll` and #3822.) In that
 * case the estate is AHEAD, and rolling to the named SHA would move it
 * BACKWARDS — the gate causing the very defect it exists to catch.
 *
 * So: `regression` is claimed ONLY when this deploy's own applied tag is what
 * is live, which is the one case attribution is certain. Anything else that
 * fails to match is `drifted` — still exit 1, still loud, but it asserts no
 * direction and names no rollback target.
 *
 * @param {object} a
 * @param {string} a.appliedTag   the tag this deploy applied to `app` ('' = none)
 * @param {string|null} a.estateTag the tag `app` is running NOW (null = unreadable)
 * @param {string} [a.estateReadError]
 * @param {ReturnType<typeof selectLastConsoleRoll>} a.rollSelection
 * @param {string} [a.app] the Container App every sentence below is about.
 *        Defaults to the console so the single-app callers that predate #3676's
 *        estate-wide generalisation are unchanged. A `rollSelection.status` of
 *        'not-applicable' is how a NON-console app declares that no Actions-API
 *        writer table exists for it (see decideEstateRegressionAll) — the
 *        estate's own revision history is then the sole witness, which is the
 *        witness that caught the 2026-08-19 miss in the first place.
 * @param {ReturnType<typeof selectRevisionOverwrite>} [a.revisionSelection]
 *        The ESTATE's own account of the window, which does not depend on the
 *        Actions API. Consulted BEFORE rollSelection because it is the source
 *        that was available and unconsulted on the run this gate missed, and
 *        because its remediation SHA is read off the estate rather than
 *        inferred from a run title. It is STRICTLY ADDITIVE: it can turn an
 *        'ok' into a 'regression' or an 'unknown', and can never turn a failing
 *        Actions-API verdict green.
 * @returns {{verdict:'ok'|'regression'|'drifted'|'unknown', reason:string}}
 */
export function decideEstateRegression({ appliedTag = '', estateTag = null, estateReadError = '', rollSelection = null, revisionSelection = null, app = CONSOLE_APP_NAME } = {}) {
  const applied = String(appliedTag || '').trim();
  if (!applied) {
    return {
      verdict: 'ok',
      reason:
        `this run applied no ${app} image tag (app-deployments.bicep did not render the Container Apps), ` +
        'so it cannot have moved the estate backwards.',
    };
  }
  if (estateTag === null || estateTag === undefined || !String(estateTag).trim()) {
    return {
      verdict: 'unknown',
      reason:
        `the image ${app} is running could not be read after the apply, so it is NOT established that this ` +
        'deploy left the estate where the last roll put it. It is equally not established that it did not' +
        (estateReadError ? `. Detail: ${String(estateReadError).slice(0, 400)}` : '.'),
    };
  }
  // ── THE ESTATE'S OWN ACCOUNT FIRST (#3676, 2026-08-19) ────────────────────
  // This is consulted BEFORE the Actions API because on the run that produced
  // this issue's reopening the Actions API listing was empty and the revision
  // history was not. It can only ADD a failure: `ahead` and `none` fall through
  // to the comparison below unchanged, so no Actions-API red can be turned
  // green here.
  if (revisionSelection && revisionSelection.status === 'overwritten') {
    return {
      verdict: 'regression',
      reason:
        'THE ESTATE WENT BACKWARDS, AND ITS OWN REVISION HISTORY RECORDS IT. ' +
        `${revisionSelection.reason} ${describeLive(estateTag, revisionSelection, app)} This run overwrote that image. ` +
        'Every merge in that window is inert on the live estate until it is rolled again (deploy-integrity R2/R3).',
      rollForwardTo: revisionSelection.overwrittenTag,
    };
  }
  // A competing revision that landed AFTER ours is NOT something this apply
  // overwrote, and the estate's own timestamps say so. It fails the run — an
  // unserved image in our window is a state a human must look at — but it
  // names no roll-forward target, which is what keeps the auto-heal step from
  // promoting an image another lane is still health-gating (#3798 review).
  // This takes precedence over the Actions-API comparison below deliberately:
  // that comparison would report `regression` with a rollForwardTo on the same
  // state, and it is reasoning from a run listing while this is reasoning from
  // the estate's own ordered history. It cannot launder anything green — both
  // verdicts exit 1.
  if (revisionSelection && revisionSelection.status === 'drifted') {
    return {
      verdict: 'drifted',
      reason: `${revisionSelection.reason} ${describeLive(estateTag, revisionSelection, app)}`,
    };
  }
  if (revisionSelection && revisionSelection.status === 'unknown') {
    // ── #3797 — AN UNREADABLE SECOND SOURCE MUST NOT DISCARD A DEFINITE FIRST
    // ONE. This used to return UNKNOWN here unconditionally, which threw away
    // an Actions-API `regression` that had already been established — and with
    // it the roll-forward SHA the operator needs. Both paths exit 1, so nothing
    // unsafe shipped; what was lost was the next action, on the one run where
    // it was knowable from a source that HAD answered.
    //
    // Re-entering with the revision evidence removed is deliberate: it reuses
    // the Actions-API comparison below rather than restating it, and ONLY its
    // `regression` is taken. An 'ok' or a 'drifted' from that path is discarded
    // and stays UNKNOWN here, so an unreadable estate can never be laundered
    // green by a quiet Actions API.
    const actionsOnly = decideEstateRegression({
      appliedTag,
      estateTag,
      estateReadError,
      rollSelection,
      revisionSelection: null,
      app,
    });
    if (actionsOnly.verdict === 'regression') {
      return {
        ...actionsOnly,
        reason:
          `${actionsOnly.reason} The estate's own revision history — the independent second source, and the one ` +
          `that caught the 2026-08-19 miss — could NOT be used on this run: ${revisionSelection.reason} The ` +
          'regression above does not rest on it; it is established by the Actions API and by the tag the estate ' +
          'is running.',
      };
    }
    return {
      verdict: 'unknown',
      reason: `estate is running ${app}:${estateTag}, but ${revisionSelection.reason}`,
    };
  }

  // ── A NON-CONSOLE APP HAS NO ACTIONS-API WRITER TABLE (#3676) ─────────────
  // CONSOLE_ROLL_SOURCES matches runs by EXACT job name, and the only lane that
  // rolls a data-plane app names its job dynamically
  // (`Roll ${{ inputs.apps }} on ${{ inputs.boundary }}` in
  // loom-dataplane-roll.yml), so that population cannot be built for these apps
  // without inventing a matcher this file has never measured. It is therefore
  // declared ABSENT rather than faked: `not-applicable` means "there is no
  // second witness for this app", and the estate's own revision history above —
  // the witness that caught the 2026-08-19 miss, and the only one that can tell
  // "never moved" from "moved and was moved back" — is the whole verdict.
  //
  // This can only be reached when the revision witness returned `none` or
  // `ahead`; every failing revision status is handled above and returns first.
  // So it cannot launder a regression green.
  if (rollSelection && rollSelection.status === 'not-applicable') {
    return {
      verdict: 'ok',
      reason:
        `estate is running ${app}:${estateTag}, and its own revision history shows nothing this apply ` +
        `overwrote: ${revisionSelection ? revisionSelection.reason : '(no revision evidence was supplied)'} ` +
        `${rollSelection.reason}`,
    };
  }

  if (!rollSelection || rollSelection.status === 'unknown') {
    return {
      verdict: 'unknown',
      reason: `estate is running ${app}:${estateTag}, but ${rollSelection ? rollSelection.reason : 'no roll selection was supplied'}`,
    };
  }
  if (rollSelection.status === 'none') {
    return {
      verdict: 'ok',
      reason:
        `estate is running ${app}:${estateTag}; ${rollSelection.reason}` +
        `${revisionSelection ? ` And the estate's own revision history agrees: ${revisionSelection.reason}` : ''}`,
    };
  }
  const { sha, workflow, id, completedAt } = rollSelection.roll;
  if (String(estateTag).trim() === sha) {
    return {
      verdict: 'ok',
      reason:
        `estate is running ${app}:${sha}, which is exactly what ${workflow} run ${id} shipped at ` +
        `${completedAt}. This deploy did not overwrite it.`,
    };
  }
  if (String(estateTag).trim() === applied) {
    return {
      verdict: 'regression',
      reason:
        `THE ESTATE WENT BACKWARDS. ${workflow} run ${id} shipped ${app}:${sha} at ${completedAt} — after this ` +
        `deploy measured the tags it was going to write — and ${app} is now running '${estateTag}', which is ` +
        'the tag THIS DEPLOY applied. This run overwrote that roll. Every merge in that window is inert on the ' +
        'live estate until it is rolled again (deploy-integrity R2/R3).',
      rollForwardTo: sha,
    };
  }
  return {
    verdict: 'drifted',
    reason:
      `THE ESTATE IS ON AN IMAGE NOBODY IN THIS COMPARISON PUT THERE. ${app} is running '${estateTag}', which ` +
      `is neither the last shipped roll (${workflow} run ${id} shipped ${app}:${sha} at ${completedAt}) nor ` +
      `the tag this deploy applied ('${applied}'). The most likely benign explanation is a roll whose image write ` +
      'has landed but whose RUN has not completed, so it is not yet in the population — in which case the estate is ' +
      'AHEAD, not behind. NO DIRECTION IS BEING CLAIMED and no rollback target is named, because rolling to the SHA ' +
      'above could move a healthy estate backwards. Read the container app and the in-flight runs before acting.',
  };
}

// ===========================================================================
// #3676 — ESTATE-WIDE. ONE WATCHED APP WAS NINETEEN TOO FEW.
// ===========================================================================
//
// Everything above is a per-app decision, and until now exactly ONE app was
// ever fed into it: deploy-fiab-commercial.yml hard-coded `-n loom-console` at
// every witness (measured at head 2026-09-03: lines 2235, 2269, 2275, 2348,
// 2350 in the gate and 2507 in the auto-heal). APP_IMAGE_TAGS carries TWENTY
// entries, so nineteen image writers were unwatched: a roll of any of them
// landing inside the apply's ~11-minute window was overwritten with BOTH lanes
// green and no heal — which is this issue's original shape, verbatim, still
// live for 95% of the estate.
//
// The three functions below are what makes the gate estate-wide. They are pure
// and file-fed like everything else here, so the states a live run cannot
// cheaply reproduce (an unreadable app list, an app with no roll lane, two
// apps regressed to the same SHA) are all reachable from a test.

/**
 * WHICH Container Apps did this apply write an image tag for?
 *
 * Iteration is over the PINNED KEYS, not over the container list, and that
 * direction is the load-bearing choice: the pins are exactly the set of images
 * `az deployment sub create` was about to write, so an app outside them cannot
 * have been overwritten BY THIS RUN no matter what else is running in the
 * resource group. Walking the container list instead would put every unrelated
 * app (jobs, portal, anything a human deployed by hand) into the population and
 * make the gate answer a question it was not asked.
 *
 * A key whose repository is running on SEVERAL apps yields several watched apps
 * — the unity pair (`loom-unity` + `iceberg-catalog`) is exactly this, and both
 * genuinely receive the key's tag on the apply, so both are watched.
 *
 * @param {object} a
 * @param {Array<{name?:string, image?:string}>|null} a.containers
 *        `az containerapp list` projection taken AFTER the apply. null = the
 *        query FAILED, which is UNKNOWN and deliberately NOT an empty estate.
 * @param {Record<string,string>} a.pinned  key -> tag this run applied.
 * @param {ReadonlyArray<{key:string, repo:string}>} [a.table]
 * @returns {{status:'ok'|'unknown', reason:string,
 *            apps:Array<{app:string, key:string, repo:string, appliedTag:string}>,
 *            created:Array<{key:string, repo:string, appliedTag:string}>,
 *            unwatched:Array<{app:string, why:string}>}}
 */
export function selectWatchedApps({ containers = null, pinned = {}, table = APP_IMAGE_TAGS } = {}) {
  if (containers === null || containers === undefined || !Array.isArray(containers)) {
    return {
      status: 'unknown',
      apps: [],
      created: [],
      unwatched: [],
      reason:
        'the post-apply container-app list could not be read as a JSON array, so WHICH apps this run wrote an ' +
        'image to is unestablished — and therefore so is whether any of them went backwards. "I could not look" ' +
        'is not "nothing happened".',
    };
  }

  /** repo -> the apps running it, from the post-apply read. */
  const byRepo = new Map();
  /** app -> the image its TEMPLATE names (`properties.template.containers[0].image`), from the same read. */
  const templateImageByApp = new Map();
  /** Apps whose image names no repository this run pins — reported, not watched. */
  const unwatched = [];
  for (const c of containers) {
    const name = String(c?.name ?? '');
    const raw = String(c?.image ?? '');
    const ref = parseImageRef(raw);
    if (!ref) {
      unwatched.push({
        app: name,
        why: `its image reference ${JSON.stringify(raw)} could not be parsed, so it cannot be matched to an appImageTags key`,
      });
      continue;
    }
    const list = byRepo.get(ref.repo) || [];
    list.push(name);
    byRepo.set(ref.repo, list);
    templateImageByApp.set(name, raw);
  }

  const apps = [];
  const created = [];
  const pinnedRepos = new Set();
  for (const entry of table) {
    const tag = pinned?.[entry.key];
    if (!tag) continue;
    pinnedRepos.add(entry.repo);
    const hits = byRepo.get(entry.repo) || [];
    if (!hits.length) {
      // The apply wrote this tag but nothing is running the repository. Writing
      // it CREATES the app; a creation cannot have overwritten another writer.
      created.push({ key: entry.key, repo: entry.repo, appliedTag: tag });
      continue;
    }
    for (const app of hits) {
      apps.push({ app, key: entry.key, repo: entry.repo, appliedTag: tag, templateImage: templateImageByApp.get(app) ?? '' });
    }
  }

  // Anything running a repository this run did NOT pin is out of scope, and
  // says so with the repo it runs rather than being dropped silently.
  for (const [repo, names] of byRepo) {
    if (pinnedRepos.has(repo)) continue;
    for (const app of names) {
      unwatched.push({ app, why: `it runs '${repo}', which this run applied no appImageTags pin for` });
    }
  }
  apps.sort((a, b) => a.app.localeCompare(b.app));
  unwatched.sort((a, b) => a.app.localeCompare(b.app));

  return {
    status: 'ok',
    apps,
    created,
    unwatched,
    reason:
      `this apply wrote an image tag to ${apps.length} running Container App(s) ` +
      `(${apps.map((a) => a.app).join(', ') || 'none'})` +
      `${created.length ? `; ${created.length} pinned key(s) name a repository nothing is running yet, so the apply CREATES them (${created.map((c) => c.repo).join(', ')})` : ''}` +
      `${unwatched.length ? `; ${unwatched.length} running app(s) are out of scope (${unwatched.map((u) => u.app).join(', ')})` : ''}.`,
  };
}

/**
 * Say — precisely — WHY an app's revision history did not become a usable
 * array, without asserting anything the caller did not establish.
 *
 * WHY THIS IS A FUNCTION AND NOT A TERNARY (deploy-integrity R7)
 * -------------------------------------------------------------
 * The first cut of this branch had two arms: "az wrote a reason" and, for
 * everything else, "neither file exists, so the history was never read". The
 * gate step that feeds it writes
 *   az containerapp revision list ... > "$REVDIR/$APP.json" 2> "$REVDIR/$APP.err"
 * so whenever az RUNS, BOTH files exist. An az that exits 0 having written
 * empty, truncated or non-JSON stdout therefore landed on the second arm and
 * the run log said "this step never asked" about a step that asked and got an
 * answer it could not read. That is the 2026-08-05 collapse again — an
 * UNREADABLE answer rendered as an ABSENT question — and it points any reader
 * at the wrong half of the system.
 *
 * The states are kept apart because their next actions differ: unparseable
 * stdout is an az/query defect to inspect, a non-empty stderr is az's own
 * refusal to quote, and a genuinely absent pair is the DNS-label `continue`
 * branch upstream, which never invoked az at all.
 *
 * Every arm still yields an UNKNOWN verdict and exit 1 — this changes what the
 * log SAYS, never whether the gate fails closed.
 *
 * @param {object}  o
 * @param {string}  o.revDir     directory the two files live in
 * @param {string}  o.app        Container App name
 * @param {'absent'|'unreadable'|'unparseable'} o.jsonState  what `<app>.json` was
 * @param {number}  [o.jsonBytes]   size of `<app>.json` when it was read
 * @param {string}  [o.jsonDetail]  the parse / read error text
 * @param {'absent'|'unreadable'|'empty'|'text'} o.errState  what `<app>.err` was
 * @param {string}  [o.errText]     `<app>.err` contents when non-empty
 * @param {string}  [o.errDetail]   the read error text when `<app>.err` is unreadable
 * @returns {string} one sentence-group stating only established facts
 */
export function describeRevisionReadFailure({
  revDir = '',
  app = '',
  jsonState = 'absent',
  jsonBytes = 0,
  jsonDetail = '',
  errState = 'absent',
  errText = '',
  errDetail = '',
} = {}) {
  const jsonName = `${app}.json`;
  const errName = `${app}.err`;
  const detail = String(jsonDetail || '').slice(0, 120);
  // The discriminating clause is placed FIRST in every arm on purpose: the
  // composed verdict truncates this detail at 400 characters, and a sentence
  // whose distinguishing half can be cut off is a sentence that can still be
  // misread. Paths and supporting notes come after it.
  const stderrNote =
    errState === 'text'
      ? `az also wrote to stderr: ${String(errText).slice(0, 200)}.`
      : errState === 'empty'
        ? `${errName} is present and EMPTY.`
        : errState === 'unreadable'
          ? `${errName} could not be read (${String(errDetail || '').slice(0, 120)}).`
          : `${errName} is absent.`;

  if (jsonState === 'unparseable') {
    return (
      `${jsonName} EXISTS (${jsonBytes} byte(s)) and is not parseable JSON (${detail}) — the history WAS read ` +
      `and the answer was unusable, which is NOT "never asked". ${stderrNote} Directory: ${revDir}. Nothing ` +
      `about which image ${app} runs is established.`
    );
  }
  if (jsonState === 'unreadable') {
    return (
      `${jsonName} EXISTS but could not be read (${detail}) — the history was requested and could not be ` +
      `retrieved, which is NOT "never asked". ${stderrNote} Directory: ${revDir}. Nothing was established about ` +
      `this app.`
    );
  }
  // From here `<app>.json` is genuinely absent — either az failed and the gate
  // step removed the partial stdout, or az was never invoked for this app.
  if (errState === 'text') {
    return `az containerapp revision list for ${app} did not produce a readable history: ${String(errText).slice(0, 400)}`;
  }
  if (errState === 'empty') {
    return (
      `${jsonName} is ABSENT and ${errName} is present but EMPTY — neither a history nor a failure reason was ` +
      `recorded for ${app}. Directory: ${revDir}. Nothing was established about this app.`
    );
  }
  if (errState === 'unreadable') {
    return (
      `${jsonName} is ABSENT and ${errName} could not be read (${String(errDetail || '').slice(0, 120)}) — ` +
      `whether az was asked about ${app} at all is unestablished. Directory: ${revDir}.`
    );
  }
  return (
    `neither ${jsonName} nor ${errName} exists, so the revision history for ${app} was never read — this step ` +
    `never asked az about it. Directory: ${revDir}. Nothing was established about this app.`
  );
}

/**
 * The verdict for the WHOLE estate, from one per-app verdict each.
 *
 * PRECEDENCE IS regression > drifted > unknown > ok, and the reason it is not
 * "worst exit code wins" is that all four failing states exit 1 identically —
 * what differs is the NEXT ACTION. A `regression` carries a roll-forward SHA
 * that the heal step can act on; letting an unrelated app's `unknown` outrank
 * it would throw that away, which is exactly the defect #3797 fixed inside the
 * single-app decision. Every app's own verdict is carried out regardless, so
 * nothing is hidden by the headline.
 *
 * @param {Array<{app:string, verdict:string, reason:string, rollForwardTo?:string}>} perApp
 * @returns {{verdict:'ok'|'regression'|'drifted'|'unknown', reason:string,
 *            apps:Array<object>, failing:Array<object>}}
 */
export function decideEstateRegressionAll(perApp = []) {
  const apps = Array.isArray(perApp) ? perApp : [];
  if (!apps.length) {
    return {
      verdict: 'ok',
      apps: [],
      failing: [],
      reason:
        'no running Container App received an image tag from this apply, so this run cannot have moved any image ' +
        'backwards.',
    };
  }
  const order = ['regression', 'drifted', 'unknown', 'ok'];
  let worst = 'ok';
  for (const a of apps) {
    if (order.indexOf(a.verdict) !== -1 && order.indexOf(a.verdict) < order.indexOf(worst)) worst = a.verdict;
  }
  const failing = apps.filter((a) => a.verdict !== 'ok');
  const tally = order
    .map((v) => [v, apps.filter((a) => a.verdict === v).length])
    .filter(([, n]) => n > 0)
    .map(([v, n]) => `${n} ${v}`)
    .join(', ');
  return {
    verdict: worst,
    apps,
    failing,
    reason:
      `${apps.length} Container App(s) were compared against their own revision history: ${tally}.` +
      `${failing.length ? ` Failing: ${failing.map((f) => `${f.app} (${f.verdict})`).join(', ')}.` : ''}`,
  };
}

/**
 * Turn per-app regressions into the DISPATCHES that would repair them.
 *
 * ── WHY GROUPING (#3676) ────────────────────────────────────────────────────
 * loom-unity and iceberg-catalog run ONE image by design, so a single apply
 * overwrites both with the same tag and both regress to the same SHA. Two
 * separate `loom-dataplane-roll` dispatches would queue behind each other on
 * that lane's own `loom-dataplane-roll-<boundary>` concurrency group and roll
 * the pair twice; one dispatch carrying `apps=loom-unity,iceberg-catalog` is
 * what the lane is built to take ("Either unity-pair member pulls in the other
 * — they share one image").
 *
 * ── WHY AN APP WITH NO LANE PRODUCES A REQUEST ANYWAY ───────────────────────
 * It carries `workflow: null` and a reason, so the heal step reports the app,
 * the SHA and the absence of a lane. Emitting nothing would make an
 * unrepairable regression indistinguishable from a repaired one, which is the
 * silence this whole issue is about. A wrong dispatch is worse than none:
 * loom-roll-and-validate.yml hard-codes `APP_NAME: loom-console`, so aiming it
 * at loom-unity would roll the CONSOLE and then report a healed estate.
 *
 * @param {Array<{app:string, verdict:string, rollForwardTo?:string}>} perApp
 * @param {{boundary?:string, lanes?:Record<string,{workflow:string, kind:string}>}} [opts]
 * @returns {Array<{workflow:string|null, kind:string|null, sha:string, apps:string[], why:string}>}
 */
export function buildHealRequests(perApp = [], { boundary = 'commercial', lanes = ESTATE_ROLL_LANES } = {}) {
  /** @type {Map<string, {workflow:string|null, kind:string|null, sha:string, apps:string[], why:string}>} */
  const grouped = new Map();
  for (const a of Array.isArray(perApp) ? perApp : []) {
    if (!a || a.verdict !== 'regression') continue;
    const sha = String(a.rollForwardTo || '').trim();
    // Only a 40-hex commit SHA may ever reach a dispatch: the roll lanes
    // validate against a build marker and cannot check a floating tag (#2963).
    if (!SHA_TAG_RE.test(sha)) continue;
    const lane = lanes[a.app] || null;
    const key = `${lane ? lane.workflow : '(none)'}|${sha}|${boundary}`;
    const existing = grouped.get(key);
    if (existing) {
      if (!existing.apps.includes(a.app)) existing.apps.push(a.app);
      continue;
    }
    grouped.set(key, {
      workflow: lane ? lane.workflow : null,
      kind: lane ? lane.kind : null,
      sha,
      boundary,
      apps: [a.app],
      why: lane
        ? `${lane.workflow} rolls this app, and ${sha} is the image the apply overwrote — read off the app's own revision history.`
        : `NO automated roll lane exists in this repository for this app, so no dispatch is made. Only loom-roll-and-validate.yml (loom-console only) and loom-dataplane-roll.yml (loom-unity, iceberg-catalog, loom-trino) can roll an admin-plane app FORWARD to a named SHA; full-app-deploy-commercial.yml builds from its own checkout, so it rolls to what it builds, not to ${sha}.`,
    });
  }
  const out = [...grouped.values()];
  for (const g of out) g.apps.sort();
  out.sort((a, b) => String(a.workflow).localeCompare(String(b.workflow)) || a.sha.localeCompare(b.sha));
  return out;
}

// ===========================================================================
// THE ESTATE IMAGE-WRITE LEASE — #3676 acceptance bullet 1 (MUTUAL EXCLUSION)
// ===========================================================================
//
// WHAT WAS STILL OPEN. #4318 made the post-apply estate gate estate-wide, so a
// roll that lands inside the apply window is now SEEN and HEALED. It is still
// OVERWRITTEN. The issue's own acceptance opens with "the two writers cannot
// both win", and the 2026-09-07 re-measurement scored that bullet NOT DONE:
//
//   grep -c '^concurrency:' deploy-fiab-{commercial,gcc,gcch,il5}.yml  ->  0 0 0 0
//
// WHY NOT A `concurrency:` GROUP. deploy-fiab-commercial.yml states the reason
// where the gate lives, and it is not a style preference: GitHub keeps exactly
// ONE pending run per group and CANCELS the previously pending one, even with
// `cancel-in-progress: false`. Serialising the lanes that way converts a
// visible, self-healing revert into a SILENTLY DROPPED roll at a specific SHA —
// strictly worse than the bug. That comment ends "Elimination needs a LEASE,
// which does not cancel; detection + heal is what ships here." This is the
// lease it deferred.
//
// WHAT THE LEASE ARBITRATES. Exactly one field:
// `properties.template.containers[0].image` on the admin-plane Container Apps.
// Two writers take it: `az deployment sub create` (the deploy lane's apply,
// which re-renders every app from appImageTags) and `az containerapp update`
// (loom-roll-and-validate's image write). Between those two the orders are the
// only two outcomes: deploy-then-roll, or roll-then-deploy-that-re-pins-to-the-
// rolled-image.
//
// THAT IS THE INCIDENT PAIR, NOT THE POPULATION. An earlier revision of this
// header said the field "has precisely two writers". That was FALSE, and the
// design conclusion drawn from it — that the two orders are the only two
// outcomes, full stop — did not hold. Measured over `.github/workflows/*.yml`
// on 2026-09-08, these Commercial admin-plane image writers do NOT take this
// lease:
//
//   loom-dataplane-roll.yml            roll + rollback, over loom-unity /
//                                      iceberg-catalog / loom-trino. UNCOVERED
//                                      AND AUTOMATIC: it is triggered by the
//                                      SAME `workflow_run:` completion of
//                                      build-fiab-images-acr-tasks that fires
//                                      the leased roll lane, and the scheduled
//                                      apply re-renders those apps from
//                                      appImageTags. ESTATE_ROLL_LANES above is
//                                      this file's own authoritative roll
//                                      population and it names that lane for
//                                      three of the four apps.
//   full-app-deploy-commercial.yml     workflow_dispatch, loops every app.
//   console-bluegreen-roll.yml         workflow_dispatch, loom-console — the
//                                      same app the leased roll lane writes.
//   loom-roll-and-validate.yml         its `Rollback on validation failure`
//                                      write, disclosed at that step.
//
// So the #3676 shape SURVIVES on the data-plane trio and on the two dispatch
// lanes. #3676 stays open for them; nothing here closes it.
//
// AND THAT LIST IS THE CLI MECHANISM ONLY. The field has a SECOND writer
// mechanism — an ARM template deploy of anything that declares
// `Microsoft.App/containerApps` — and this apply is itself one of them. The
// tree holds an AUTOMATIC, COMMERCIAL, UNLEASED instance:
// `csa-loom-post-deploy-bootstrap.yml` deploys
// `platform/fiab/bicep/modules/data-plane/iceberg-catalog-aca.bicep` with the
// image inside `catalogConfig`, and deploy-fiab-commercial chains that whole
// workflow as `needs: deploy-validate` — i.e. AFTER this lane releases the
// lease — so it can write the field concurrently with a roll, with no mutex.
// `iceberg-catalog` is in ESTATE_ROLL_LANES above, so it is inside the
// population this lease is about. #3676 stays open for it too.
//
// THE POPULATION IS MEASURED, NOT LEFT AS PROSE, AND FOR BOTH MECHANISMS.
// roll-race.test.mjs reads the workflow directory and runs two scanners over
// it: `imageWriteSites` counts each file's `az containerapp (update|create|up|
// revision copy)` image-write sites, and `armImageWriteSites` counts each
// file's `az deployment <scope> create` sites whose template — transitively
// through its module chain — declares `Microsoft.App/containerApps`. Every file
// either takes this lease or carries a dated, reasoned, exactly-counted
// allowlist entry, in whichever list applies. A third scanner outcome is kept
// distinct on purpose: a deploy whose template cannot be resolved statically
// (`-f "$BICEP_PATH"`, a template-uri, flags hidden in a shell array) is
// recorded as UNRESOLVED and must be disclosed too, because "I could not
// resolve it" is not "it does not write" — that collapse is R7.
//
// WHAT IS STILL NOT MEASURED, stated rather than implied: a writer reached
// through a script this scan does not open (no shell under `scripts/` writes
// the image field today — `deploy-v2-synapse.sh:128` and
// `openlineage-pool-setup.sh` are `--set-env-vars` — so the indirection hole is
// currently theoretical), and anything an UNRESOLVED site turns out to deploy.
//
// WHY ITS OWN TAG KEYS AND NOT THE #2603 ACR FIREWALL LEASE. That mutex is held
// by PUSHERS — `az acr build` holds it for up to 120 minutes — and a push does
// not write a Container App's image field. Reusing it would block every roll
// behind every build for no safety gain, and a roll that fails after a 20-minute
// wait is a new outage introduced by a fix. Distinct keys, distinct mutex; the
// two never interact.
//
// WHERE THE RECORD LIVES, AND WHY IT IS NOT THE REGISTRY (#4448). The lease is
// four ARM tags on the SUBSCRIPTION that holds the admin-plane ACR,
// merge-patched with `az tag update --operation Merge`. ARM tags were already
// the repo's chosen store for a cross-lane mutex
// (acr-firewall-lease.sh) because the CONTROL plane is reachable from both
// lanes with no data-plane dependency and no eventual-consistency index in the
// way — the property whose absence made the Actions-API population come back
// empty three minutes fifty after the roll it was missing.
//
// The precondition is that an apply must not DELETE them, and the ACR CANNOT
// satisfy it. An ARM resource PUT writes the tag dictionary the template body
// hands it, and a body that hands it none writes NONE — so a template that
// declares the ACR at all erases that registry's tags on every apply, whether
// or not it declares `tags:`. #3681 removed `tags:` from the ACR in
// registry.bicep believing that closed the hole; it did not. Measured
// 2026-09-17 on the live Commercial estate: the ACR (declared WITHOUT `tags:`)
// carried only the four `loomAcrFw*` values a LATER lane had written back and
// zero compliance tags, while `pe-<acr>` (declared WITH `tags:
// complianceTags`, same module, same apply) carried all five. Six consecutive
// scheduled deploys, 2026-09-12 to 2026-09-17, died on the release step
// reporting that erasure, and every one of those reports was true.
//
// A subscription-scope deployment never PUTs the subscription, so the carrier
// moved there. It is derived from the registry's own resource id in the lease
// step, never taken as an input, so no lane can arbitrate against a different
// estate by passing a stale parameter.
//
// WHAT THIS DOES NOT ESTABLISH. Nothing here has been observed arbitrating two
// live runs; a genuine two-writer race cannot be manufactured off the estate.
// The decisions below are unit-tested, the shell that drives them is EXECUTED
// against a stubbed `az` in roll-race.test.mjs, and the live receipt is a
// scheduled Commercial run — which had not happened when this shipped, and has
// still not happened for the subscription carrier.

/**
 * The four ARM tags that ARE the lease. Deliberately NOT the `loomAcrFw*` set:
 * see the header above for why the firewall mutex is the wrong axis.
 */
export const ESTATE_IMAGE_LEASE_TAGS = Object.freeze({
  owner: 'loomEstateImgOwner',
  expires: 'loomEstateImgExpiresEpoch',
  since: 'loomEstateImgSinceUtc',
  holder: 'loomEstateImgHolderUrl',
});

/**
 * A holder id this file is willing to WRITE.
 *
 * `az tag update --tags k=v` splits on the first '=', so an owner carrying one
 * would be stored truncated and then never match itself on read-back — a lease
 * that can never be released, held by a name nobody can spell. The character
 * class is acr-firewall-lease.sh's `_lease_sanitize` set, so the two mutexes
 * agree on what a holder id may contain, and the shell that derives the id
 * sanitises with the same set before it gets here.
 */
const LEASE_OWNER_RE = /^[A-Za-z0-9._:@/-]{3,240}$/;

/** The value that means "free". Written on release rather than deleting keys. */
const LEASE_OWNER_NONE = 'none';

/**
 * Parse `az tag list --resource-id <acr> -o json` into the lease it records.
 *
 * AN UNEXPECTED SHAPE IS `shape`, NEVER "no lease". If the az projection ever
 * changes, reading a missing `properties.tags` as an empty tag bag would report
 * the mutex FREE to every lane simultaneously — a guard that fails open at the
 * exact moment it stopped working. `properties` must be present; `tags` may be
 * absent, because ARM genuinely omits it for an untagged resource.
 *
 * @param {unknown} doc
 * @returns {{status:'read', owner:string, expiresRaw:string, expiresEpoch:number|null,
 *            holderUrl:string, since:string} | {status:'shape', reason:string}}
 */
export function readEstateImageLease(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return {
      status: 'shape',
      reason: `the tag read did not parse as a JSON object (got ${Array.isArray(doc) ? 'an array' : typeof doc}), so the lease state was NOT established. This is unknown, not free.`,
    };
  }
  const props = /** @type {Record<string, unknown>} */ (doc).properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return {
      status: 'shape',
      reason: "the tag read carried no 'properties' object, so it is not the shape `az tag list --resource-id` returns. Treating that as an untagged resource would report the lease FREE to every lane at once; it is unknown.",
    };
  }
  const rawTags = /** @type {Record<string, unknown>} */ (props).tags;
  if (rawTags != null && (typeof rawTags !== 'object' || Array.isArray(rawTags))) {
    return {
      status: 'shape',
      reason: `'properties.tags' was present but is ${Array.isArray(rawTags) ? 'an array' : typeof rawTags}, not an object. The lease state was NOT established.`,
    };
  }
  const t = /** @type {Record<string, unknown>} */ (rawTags || {});
  const str = (k) => String(t[k] ?? '').trim();
  const expiresRaw = str(ESTATE_IMAGE_LEASE_TAGS.expires);
  return {
    status: 'read',
    owner: str(ESTATE_IMAGE_LEASE_TAGS.owner),
    expiresRaw,
    expiresEpoch: /^\d+$/.test(expiresRaw) ? Number(expiresRaw) : null,
    holderUrl: str(ESTATE_IMAGE_LEASE_TAGS.holder),
    since: str(ESTATE_IMAGE_LEASE_TAGS.since),
  };
}

/**
 * Should this run CLAIM the image-write lease, WAIT for it, or give up?
 *
 * Pure: the caller owns the `az tag list` and the clock. Every "cannot look"
 * lands on `unknown` and NONE of them lands on `claim` — an unreadable mutex
 * that reads as free is the same collapse deploy-integrity R7 forbids, and it
 * is how this whole issue's gate passed across a revert once already.
 *
 * @param {{doc?:unknown, readError?:string, me?:string, nowEpoch?:number,
 *          ttlSeconds?:number, waitDeadlineEpoch?:number}} [input]
 * @returns {{action:'claim'|'reentrant'|'wait'|'refuse'|'unknown'|'usage',
 *            reason:string, expiresEpoch:number|null, holder:string,
 *            holderUrl:string, remainingSeconds:number|null}}
 */
export function decideEstateImageLeaseAcquire({
  doc = null,
  readError = '',
  me = '',
  nowEpoch = 0,
  ttlSeconds = 0,
  waitDeadlineEpoch = 0,
} = {}) {
  const base = { expiresEpoch: null, holder: '', holderUrl: '', remainingSeconds: null };
  const owner = String(me || '').trim();
  if (!LEASE_OWNER_RE.test(owner)) {
    return {
      ...base,
      action: 'usage',
      reason: `--me ${JSON.stringify(owner)} is not a holder id this lease may record. It must be 3-240 characters of [A-Za-z0-9._:@/-] — '=' in particular is what 'az tag update --tags k=v' splits on, so an id carrying one would be stored truncated and could never match itself on read-back.`,
    };
  }
  if (!Number.isFinite(nowEpoch) || nowEpoch <= 0) {
    return { ...base, action: 'usage', reason: `--now ${JSON.stringify(String(nowEpoch))} is not a unix timestamp.` };
  }
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    return { ...base, action: 'usage', reason: `--ttl-seconds ${JSON.stringify(String(ttlSeconds))} must be a positive number of seconds; a lease with no expiry can never be taken over from a crashed holder.` };
  }
  const mine = { ...base, expiresEpoch: nowEpoch + ttlSeconds, holder: owner };

  if (readError) {
    return {
      ...base,
      action: 'unknown',
      reason: `the lease tags could NOT be read, so it is NOT established whether another lane is mid-write: ${String(readError).slice(0, 400)}`,
    };
  }
  const state = readEstateImageLease(doc);
  if (state.status !== 'read') {
    return { ...base, action: 'unknown', reason: state.reason };
  }
  const held = state.owner && state.owner !== LEASE_OWNER_NONE;

  if (held && state.owner === owner) {
    return {
      ...mine,
      action: 'reentrant',
      reason: `this run ('${owner}') already holds the estate image-write lease; refreshing its expiry to ${nowEpoch + ttlSeconds} rather than deadlocking against itself.`,
    };
  }
  if (!held) {
    return {
      ...mine,
      action: 'claim',
      reason: `the estate image-write lease is FREE (recorded owner: '${state.owner || '(unset)'}'). Claiming it for ${ttlSeconds}s as '${owner}'.`,
    };
  }
  if (state.expiresEpoch === null) {
    // A recorded owner whose expiry is unreadable cannot be established as
    // expired, and treating it as expired would let two writers in. It also
    // must not deadlock the estate forever, so it is UNKNOWN with an exact
    // clearing command rather than an unbounded wait.
    return {
      ...base,
      action: 'unknown',
      holder: state.owner,
      holderUrl: state.holderUrl,
      reason: `the lease records owner '${state.owner}' (${state.holderUrl || 'no holder url'}) but ${ESTATE_IMAGE_LEASE_TAGS.expires}=${JSON.stringify(state.expiresRaw)} is not a unix timestamp, so it CANNOT be established whether that holder is still live. Clear it once you have confirmed that run is finished: az tag update --resource-id <lease-carrier-resource-id> --operation Merge --tags ${ESTATE_IMAGE_LEASE_TAGS.owner}=${LEASE_OWNER_NONE} ${ESTATE_IMAGE_LEASE_TAGS.expires}=0`,
    };
  }
  if (state.expiresEpoch <= nowEpoch) {
    return {
      ...mine,
      action: 'claim',
      holderUrl: state.holderUrl,
      reason: `taking over a STALE estate image-write lease held by '${state.owner}' (${state.holderUrl || 'no holder url'}) — it expired ${nowEpoch - state.expiresEpoch}s ago without releasing. If that run is somehow still writing images, this is the window in which #3676 could recur; raise the TTL if legitimate work exceeds it.`,
    };
  }

  const remaining = state.expiresEpoch - nowEpoch;
  if (nowEpoch >= waitDeadlineEpoch) {
    return {
      ...base,
      action: 'refuse',
      holder: state.owner,
      holderUrl: state.holderUrl,
      remainingSeconds: remaining,
      reason: `TIMED OUT waiting for the estate image-write lease. It is held by '${state.owner}' (${state.holderUrl || 'no holder url'}) for another ${remaining}s, and that run is writing the same Container App image field this one is about to write. Refusing rather than repeating #3676 — this run wrote NOTHING. Wait for the holder to finish and re-run.`,
    };
  }
  return {
    ...base,
    action: 'wait',
    holder: state.owner,
    holderUrl: state.holderUrl,
    remainingSeconds: remaining,
    reason: `the estate image-write lease is held by '${state.owner}' (${state.holderUrl || 'no holder url'}) for another ${remaining}s — waiting (bounded, ${Math.max(0, waitDeadlineEpoch - nowEpoch)}s of this run's budget left).`,
  };
}

/**
 * What should a releasing run do with the lease it believes it holds?
 *
 * `stolen` and `erased` are separated on purpose. "Someone else's id is in the
 * tag" and "the tag is empty" have different causes and different remediations,
 * and collapsing them into one message is how the 2026-08-17 firewall-lease
 * erasure read as an ordinary release for the life of that script. Neither
 * message asserts WHO did it: this code cannot establish that, and R7 says it
 * therefore may not claim it.
 *
 * THREE INPUT STATES, NOT TWO. `held` is "the read-back CONFIRMED this run as
 * the holder". `claimed` is "the claim write returned 0 and the confirmation
 * could not be taken" — the lease carrier may therefore still carry this run's
 * owner id even though the run holds nothing. That state MUST reach this function: a
 * claim that lands and is never cleared strands the mutex for a full TTL and
 * every write on the other lane queues behind a run that has already exited,
 * which is the outage this lease exists to prevent. The two states differ in
 * what may be ASSERTED, not in whether the tags get cleaned up — a `claimed`
 * run never established exclusivity, so losing the tag to another run is the
 * ORDINARY outcome of a lost claim race and is not the `stolen` incident.
 *
 * @param {{doc?:unknown, readError?:string, me?:string, state?:string}} [input]
 * @returns {{action:'clear'|'noop'|'erased'|'stolen'|'unknown'|'usage', reason:string, holder:string}}
 */
export function decideEstateImageLeaseRelease({ doc = null, readError = '', me = '', state = '' } = {}) {
  const owner = String(me || '').trim();
  const heldState = String(state || '').trim();
  if (heldState !== 'held' && heldState !== 'claimed' && heldState !== 'none') {
    return { action: 'usage', holder: '', reason: `--state ${JSON.stringify(heldState)} must be 'held', 'claimed' or 'none' — what this run believes about its own lease is an INPUT, not something this file may guess.` };
  }
  if (heldState === 'none') {
    return { action: 'noop', holder: '', reason: 'this run never took the estate image-write lease, so it has nothing to release.' };
  }
  if (!LEASE_OWNER_RE.test(owner)) {
    return { action: 'usage', holder: '', reason: `--me ${JSON.stringify(owner)} is not a holder id this lease may record (see the acquire path for the character class).` };
  }
  const confirmed = heldState === 'held';
  if (readError) {
    return {
      action: 'unknown',
      holder: '',
      reason: confirmed
        ? `this run holds the estate image-write lease and the tags could NOT be read back, so it is NOT established whether it still holds it: ${String(readError).slice(0, 400)}`
        : `this run's claim write LANDED but it was never confirmed as the holder, and now the tags could NOT be read back either, so whether this run's owner id is still stranded in the lease carrier is NOT established: ${String(readError).slice(0, 400)}. If it is, the other image writer queues behind a run that has already exited until the lease expires. Clear it once this run is finished: az tag update --resource-id <lease-carrier-resource-id> --operation Merge --tags ${ESTATE_IMAGE_LEASE_TAGS.owner}=${LEASE_OWNER_NONE} ${ESTATE_IMAGE_LEASE_TAGS.expires}=0`,
    };
  }
  const parsed = readEstateImageLease(doc);
  if (parsed.status !== 'read') {
    return { action: 'unknown', holder: '', reason: parsed.reason };
  }
  if (parsed.owner === owner) {
    return {
      action: 'clear',
      holder: owner,
      reason: confirmed
        ? `this run ('${owner}') is the recorded holder — clearing the estate image-write lease.`
        : `this run ('${owner}') never CONFIRMED the estate image-write lease, but its claim write is what the lease carrier still records — clearing it, because leaving it would block the other image writer behind a run that has already exited. Nothing is asserted here about whether this run's write (if it made one) was exclusive; it was not established either way.`,
    };
  }
  if (!parsed.owner || parsed.owner === LEASE_OWNER_NONE) {
    if (!confirmed) {
      return {
        action: 'noop',
        holder: '',
        reason: `this run ('${owner}') wrote a claim it never confirmed, and the lease carrier now records ${ESTATE_IMAGE_LEASE_TAGS.owner}='${parsed.owner || '(unset)'}' — nothing of this run's is left stranded, so there is nothing to clear. This is NOT the erasure case: this run never established that it held the mutex, so no exclusivity was lost.`,
      };
    }
    return {
      action: 'erased',
      holder: '',
      reason: `THE ESTATE IMAGE-WRITE LEASE WAS ERASED WHILE THIS RUN ('${owner}') HELD IT: the lease carrier now records ${ESTATE_IMAGE_LEASE_TAGS.owner}='${parsed.owner || '(unset)'}' and no other holder took over. The mutex did NOT hold for this write, so another lane may have written the same image field concurrently. What removed the tags is NOT established here; the shapes to check are a deployment that PUTs the resource CARRYING the lease (an ARM PUT writes the tag dictionary the template body hands it, and a body that declares no tags writes none — that is why #4448 moved this lease off the ACR, which every apply PUTs, onto the subscription, which a subscription-scope deployment does not) and a manual 'az tag' write.`,
    };
  }
  if (!confirmed) {
    return {
      action: 'noop',
      holder: parsed.owner,
      reason: `this run ('${owner}') wrote a claim it never confirmed and the lease carrier now records '${parsed.owner}' (${parsed.holderUrl || 'no holder url'}) — that is what LOSING the claim race looks like, and those tags belong to that run. NOT clearing them. This run holds nothing to release and asserted no exclusivity.`,
    };
  }
  return {
    action: 'stolen',
    holder: parsed.owner,
    reason: `THE ESTATE IMAGE-WRITE LEASE THIS RUN ('${owner}') HELD IS NOW RECORDED TO '${parsed.owner}' (${parsed.holderUrl || 'no holder url'}). Two lanes believed they held the same mutex, so this run's image write was NOT exclusive. NOT clearing the tags — they name the current holder, and clearing them would strand that run. Re-check the estate against the last successful roll before trusting the running image.`,
  };
}

// ===========================================================================
// CLI — file-fed, so every verdict above stays unit-testable
// ===========================================================================
//
// The workflow owns the `az` / `gh` calls and their exit codes (it already
// captures rc explicitly rather than swallowing stderr, per #3090 / R7) and
// hands the RESULT in here. This file never shells out, so a test can drive
// exactly the states production hits — including the unreadable ones, which are
// the states a live run cannot cheaply reproduce.
//
//   node scripts/ci/reconcile-policy.mjs pin-refresh
//        --deploy-apps-enabled true|false
//        (--containers <file> | --read-error <text>)
//   node scripts/ci/reconcile-policy.mjs assert-estate-not-behind-roll
//        --applied-tag <tag>
//        --measured-at <rfc3339>
//        (--estate-image <ref> | --read-error <text>)
//        (--rolls <file>       | --rolls-error <text>)
//        (--revisions <file>   | --revisions-error <text>)
//        [--heal-request <file>]   where the roll-forward SHA is written when —
//                                  and ONLY when — the verdict is a definite
//                                  `regression` carrying a 40-hex SHA (#3799).
//                                  The auto-heal step reads THIS FILE rather
//                                  than a step output, so the hand-off does not
//                                  depend on how the runner treats the outputs
//                                  of a step that (by design) exits non-zero.
//   node scripts/ci/reconcile-policy.mjs assert-estate-not-behind-roll-all
//        --measured-at <rfc3339>
//        (--containers <file>  | --containers-error <text>)   POST-apply
//        --app-revisions <dir>       <dir>/<app>.json on success,
//                                    <dir>/<app>.err  when az failed. NEITHER
//                                    present is UNKNOWN for that app, never
//                                    "no revisions".
//        (--rolls <file>       | --rolls-error <text>)  loom-console only
//        [--heal-request <file>]     NDJSON, one dispatch per line (#3676).
//        [--boundary commercial]
//        The ESTATE-WIDE form. The applied tags are read from the ENVIRONMENT
//        (`pinsFromEnv`) — the same $GITHUB_ENV record commercial.bicepparam
//        resolves at bicep-compile time, so it IS what the apply wrote, not a
//        second copy of it.
//   node scripts/ci/reconcile-policy.mjs applied-tags --out <file>
//        Writes `<key>\t<tag>` for every pin in the environment, exit 0. The
//        gate step uses an EMPTY result to skip ~20 az calls on a run that
//        rendered no Container App — the same short-circuit the single-app
//        form has, expressed without restating the 20 env-var names in shell.
//   node scripts/ci/reconcile-policy.mjs watched-apps
//        (--containers <file> | --containers-error <text>) --out <file>
//        Writes one Container App NAME per line: the apps this apply wrote an
//        image tag to. Exit 0 even when the list was unreadable (the file is
//        left EMPTY and the assert above turns the same unreadable list into
//        UNKNOWN) — a read failure must be spent once, by the verdict, not
//        twice.
//   node scripts/ci/reconcile-policy.mjs serving-tag
//        --revisions <file> --out <file>
//        Writes the tag the estate is SERVING (traffic-derived, #3798) to
//        <file> and exits 0; exits 1 having written an empty file when the
//        serving image is not established. Used by the auto-heal step to VERIFY
//        recovery with the same logic the gate used to detect the regression,
//        rather than a second jq re-implementation of it.
//
//   node scripts/ci/reconcile-policy.mjs estate-image-lease-acquire
//        (--tags <file> | --tags-error <text>)
//        --me <holder-id> --now <unix> --ttl-seconds <n> --wait-deadline <unix>
//        --unknown-policy refuse|degrade
//        Decides whether this run may CLAIM the image-write mutex (#3676
//        bullet 1). Exit 0 = claim (the caller writes the tags and confirms),
//        3 = WAIT and ask again, 1 = refuse, 4 = degraded-proceed, 2 = usage.
//        `--unknown-policy` has NO default: the two lanes differ (the deploy
//        refuses a night, the roll must not be blocked by ARM tag flakiness)
//        and a default would let a lane inherit the other lane's risk appetite
//        by omission.
//   node scripts/ci/reconcile-policy.mjs estate-image-lease-confirm
//        (--tags <file> | --tags-error <text>) --me <holder-id> --now <unix>
//        The read-back after the claim write. ARM tags have no
//        compare-and-swap, so two claimants can both write; each re-reads and
//        at most one sees itself. Exit 0 = confirmed holder, 1 = not.
//   node scripts/ci/reconcile-policy.mjs estate-image-lease-release
//        (--tags <file> | --tags-error <text>) --me <holder-id>
//        --state held|claimed|none
//        Exit 0 = CLEAR the tags (this run is what the lease carrier records),
//        5 = nothing to clear and that is correct (this run never claimed, or
//        it claimed without confirming and lost the race — the tags belong to
//        another run and clearing them would strand IT), 1 = erased / stolen /
//        unreadable, each of which means the mutex did not hold for a run that
//        had CONFIRMED it held.
//        `--state` has no default: `held` (confirmed) and `claimed` (the write
//        landed, the read-back did not) differ in what may be asserted, and
//        guessing between them is how a stranded mutex reads as a clean release.
//
// Exit 0 = proceed / ok, 1 = refuse / regression / unknown, 2 = usage error.
// 3 and 4 are used ONLY by estate-image-lease-acquire, and mean "ask again"
// and "proceed unleased, loudly" respectively. 5 is used ONLY by
// estate-image-lease-release and means "ok, and do NOT write the clearing tags".

/** `--name value`, or '' when absent. Last occurrence wins. */
function cliArg(argv, name) {
  const i = argv.lastIndexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !String(argv[i + 1]).startsWith('--') ? String(argv[i + 1]) : '';
}

function cliHas(argv, name) {
  return argv.includes(`--${name}`);
}

/**
 * @param {string[]} argv        process.argv.slice(2)
 * @param {object} io            injected so the tests drive the real entrypoint
 * @param {(p:string)=>string} io.readFile
 * @param {(p:string, body:string)=>void} [io.writeFile]
 * @param {(line:string)=>void} io.writeEnv
 * @param {(line:string)=>void} io.writeOutput
 * @param {(s:string)=>void} io.log
 * @param {Record<string,string|undefined>} io.env
 * @returns {number} process exit code
 */
export function cliMain(argv, io) {
  const { readFile, writeEnv, writeOutput, log, env } = io;
  const writeFile = io.writeFile || (() => {});
  const cmd = argv[0] || '';

  const readJson = (file) => {
    const raw = readFile(file);
    const v = JSON.parse(raw);
    return v;
  };

  if (cmd === 'pin-refresh') {
    const deployAppsEnabled = cliArg(argv, 'deploy-apps-enabled');
    const containersFile = cliArg(argv, 'containers');
    const readError = cliArg(argv, 'read-error');
    if (!containersFile && !cliHas(argv, 'read-error')) {
      log('::error::reconcile-policy pin-refresh: exactly one of --containers <file> or --read-error <text> is required. Neither was supplied, and defaulting either way would invent a fact about the estate.');
      return 2;
    }
    let resolution = null;
    if (containersFile) {
      let containers;
      try {
        containers = readJson(containersFile);
      } catch (e) {
        log(`::error::reconcile-policy pin-refresh: --containers ${containersFile} could not be read or parsed (${String(e?.message || e).slice(0, 200)}). That is an UNREADABLE estate, not an empty one.`);
        return 1;
      }
      if (!Array.isArray(containers)) {
        log(`::error::reconcile-policy pin-refresh: --containers ${containersFile} did not contain a JSON array, so the az projection has changed shape. Refusing to read a pass out of it.`);
        return 1;
      }
      resolution = resolveRunningImageTags(containers);
    }

    const previous = pinsFromEnv(env);
    const verdict = decidePinRefresh({
      deployAppsEnabled,
      previous,
      resolution,
      readError,
      acknowledgeDigestPinned: String(env.LOOM_ALLOW_IMAGE_TAG_REVERT || '') === 'true',
    });

    for (const u of verdict.acknowledged || []) {
      log(`::warning::[pin-refresh] ACKNOWLEDGED ${u.repo}: pinned ${u.was}, running by digest — ${u.why}. LOOM_ALLOW_IMAGE_TAG_REVERT=true, so this deploy proceeds and writes the tag over it.`);
    }
    for (const m of verdict.comparison.moved) {
      log(`::warning::[pin-refresh] MOVED ${m.repo}: pinned ${m.was}, now running ${m.now} — re-pinning to the running tag (#3676).`);
    }
    for (const m of verdict.comparison.appeared) {
      log(`::warning::[pin-refresh] APPEARED ${m.repo}: not pinned by this run, now running ${m.now} — pinning it so the param-file default is not written over it.`);
    }
    for (const m of verdict.comparison.vanished) {
      log(`::notice::[pin-refresh] GONE ${m.repo}: was running ${m.was}, no longer deployed. The apply will CREATE it at that tag; that is not a revert.`);
    }
    // Shared-repo followers that are not on the canonical's tag (#4240). This
    // is printed AFTER the comparison and BEFORE the verdict deliberately: it
    // is an observation about an estate the resolution already converged, and
    // it must be readable whichever way the verdict goes. It changes nothing.
    for (const n of resolution?.notes || []) {
      log(`::notice::[pin-refresh] FOLLOWER ${n.note}`);
    }

    if (verdict.decision === 'refuse') {
      log(`::error::PIN REFRESH REFUSED — ${verdict.reason}`);
      return 1;
    }

    for (const line of tagEnvLines(verdict.repin)) writeEnv(line);
    const consoleTag = verdict.repin[CONSOLE_IMAGE_KEY] || '';
    writeOutput(`console_tag=${consoleTag}`);
    writeOutput(`drift_count=${verdict.comparison.moved.length + verdict.comparison.appeared.length}`);
    log(`[pin-refresh] ${verdict.reason}`);
    if (verdict.comparison.moved.length || verdict.comparison.appeared.length) {
      log(`::notice::PIN REFRESH — ${verdict.reason}`);
    }
    return 0;
  }

  if (cmd === 'assert-estate-not-behind-roll') {
    const appliedTag = cliArg(argv, 'applied-tag');
    const estateImage = cliArg(argv, 'estate-image');
    const estateReadError = cliArg(argv, 'read-error');
    const rollsFile = cliArg(argv, 'rolls');
    const rollsError = cliArg(argv, 'rolls-error');
    const revisionsFile = cliArg(argv, 'revisions');
    const revisionsError = cliArg(argv, 'revisions-error');
    const measuredAt = cliArg(argv, 'measured-at');
    if (!estateImage && !cliHas(argv, 'read-error')) {
      log('::error::reconcile-policy assert-estate-not-behind-roll: exactly one of --estate-image <ref> or --read-error <text> is required.');
      return 2;
    }
    if (!rollsFile && !cliHas(argv, 'rolls-error')) {
      log('::error::reconcile-policy assert-estate-not-behind-roll: exactly one of --rolls <file> or --rolls-error <text> is required.');
      return 2;
    }
    // The revision history is the source that was available and unread on the
    // 2026-08-19 miss. A caller that supplies NEITHER flag is not "a caller
    // without revision evidence" — it is a caller that would silently fall back
    // to the exact Actions-API-only comparison that went green on a revert. So
    // it is a usage error, loudly, rather than a default.
    if (!revisionsFile && !cliHas(argv, 'revisions-error')) {
      log('::error::reconcile-policy assert-estate-not-behind-roll: exactly one of --revisions <file> or --revisions-error <text> is required. Neither was supplied, and defaulting to "no revision evidence" would restore the Actions-API-only comparison that reported OK across the #3676 revert.');
      return 2;
    }

    let estateTag = null;
    if (estateImage) {
      const ref = parseImageRef(estateImage);
      estateTag = ref && ref.tag ? ref.tag : null;
      if (!estateTag) {
        return finishRegression(log, writeOutput, writeFile, cliArg(argv, 'heal-request'), {
          verdict: 'unknown',
          reason:
            `loom-console's image reference '${estateImage}' carries no tag this gate can compare ` +
            `${ref && ref.digest ? '(it is digest-pinned, and a digest does not name a commit)' : '(unparseable)'} — ` +
            'so whether the estate is behind the last roll is UNKNOWN.',
        });
      }
    }

    let rollSelection;
    if (!rollsFile) {
      rollSelection = selectLastConsoleRoll(null);
      if (rollsError) rollSelection = { ...rollSelection, reason: `${rollSelection.reason} Detail: ${rollsError.slice(0, 400)}` };
    } else {
      let runs;
      try {
        runs = readJson(rollsFile);
      } catch (e) {
        rollSelection = selectLastConsoleRoll(null);
        rollSelection = { ...rollSelection, reason: `${rollSelection.reason} Detail: --rolls ${rollsFile} could not be parsed (${String(e?.message || e).slice(0, 200)}).` };
        runs = undefined;
      }
      if (Array.isArray(runs)) rollSelection = selectLastConsoleRoll(runs);
      else if (runs !== undefined) rollSelection = selectLastConsoleRoll(null);
    }

    let revisionSelection;
    if (!revisionsFile) {
      revisionSelection = selectRevisionOverwrite(null, { measuredAt, appliedTag });
      if (revisionsError) {
        revisionSelection = { ...revisionSelection, reason: `${revisionSelection.reason} Detail: ${revisionsError.slice(0, 400)}` };
      }
    } else {
      let revs;
      let parseDetail = '';
      try {
        revs = readJson(revisionsFile);
      } catch (e) {
        parseDetail = ` Detail: --revisions ${revisionsFile} could not be parsed (${String(e?.message || e).slice(0, 200)}).`;
        revs = null;
      }
      revisionSelection = selectRevisionOverwrite(revs, { measuredAt, appliedTag });
      if (parseDetail) revisionSelection = { ...revisionSelection, reason: `${revisionSelection.reason}${parseDetail}` };
    }

    return finishRegression(log, writeOutput, writeFile, cliArg(argv, 'heal-request'), decideEstateRegression({
      appliedTag,
      estateTag,
      estateReadError,
      rollSelection,
      revisionSelection,
    }));
  }

  if (cmd === 'applied-tags') {
    const outFile = cliArg(argv, 'out');
    if (!outFile) {
      log('::error::reconcile-policy applied-tags: --out <file> is required.');
      return 2;
    }
    const pinned = pinsFromEnv(env);
    const keys = Object.keys(pinned);
    writeFile(outFile, keys.map((k) => `${k}\t${pinned[k]}`).join('\n') + (keys.length ? '\n' : ''));
    log(
      `[applied-tags] this run exported ${keys.length} appImageTags pin(s) to the environment` +
        `${keys.length ? `: ${keys.join(', ')}` : ', so it rendered no Container App image and nothing it wrote can have gone backwards'}.`,
    );
    return 0;
  }

  if (cmd === 'watched-apps') {
    const containersFile = cliArg(argv, 'containers');
    const containersError = cliArg(argv, 'containers-error');
    const outFile = cliArg(argv, 'out');
    if (!outFile) {
      log('::error::reconcile-policy watched-apps: --out <file> is required.');
      return 2;
    }
    if (!containersFile && !cliHas(argv, 'containers-error')) {
      log('::error::reconcile-policy watched-apps: exactly one of --containers <file> or --containers-error <text> is required.');
      return 2;
    }
    let containers = null;
    let parseDetail = '';
    if (containersFile) {
      try {
        containers = readJson(containersFile);
      } catch (e) {
        parseDetail = ` --containers ${containersFile} could not be read or parsed (${String(e?.message || e).slice(0, 200)}).`;
        containers = null;
      }
    }
    const sel = selectWatchedApps({ containers, pinned: pinsFromEnv(env) });
    // The file is ALWAYS written, so a caller that does not check anything gets
    // an empty list rather than a stale one from a previous step.
    writeFile(outFile, sel.apps.map((a) => a.app).join('\n') + (sel.apps.length ? '\n' : ''));
    if (sel.status !== 'ok') {
      // NOT an exit 1. The same unreadable list is handed to the assert below,
      // which spends it ONCE as UNKNOWN. Failing here too would report one
      // read failure as two defects and hide which verdict actually fired.
      log(`::warning::watched-apps: ${sel.reason}${parseDetail}${containersError ? ` Detail: ${containersError.slice(0, 400)}` : ''}`);
      return 0;
    }
    log(`[watched-apps] ${sel.reason}`);
    for (const c of sel.created) {
      log(`::notice::watched-apps: ${c.repo} is pinned to ${c.appliedTag} but nothing is running it — the apply CREATES it, which cannot overwrite another writer.`);
    }
    for (const u of sel.unwatched) {
      log(`::notice::watched-apps: ${u.app} is NOT watched by the estate-regression gate because ${u.why}.`);
    }
    return 0;
  }

  if (cmd === 'assert-estate-not-behind-roll-all') {
    const measuredAt = cliArg(argv, 'measured-at');
    const containersFile = cliArg(argv, 'containers');
    const containersError = cliArg(argv, 'containers-error');
    const revDir = cliArg(argv, 'app-revisions');
    const rollsFile = cliArg(argv, 'rolls');
    const rollsError = cliArg(argv, 'rolls-error');
    const healRequestFile = cliArg(argv, 'heal-request');
    const boundary = cliArg(argv, 'boundary') || 'commercial';

    if (!containersFile && !cliHas(argv, 'containers-error')) {
      log('::error::reconcile-policy assert-estate-not-behind-roll-all: exactly one of --containers <file> or --containers-error <text> is required. Neither was supplied, and defaulting either way would invent a fact about which apps this run wrote.');
      return 2;
    }
    if (!revDir) {
      log('::error::reconcile-policy assert-estate-not-behind-roll-all: --app-revisions <dir> is required. Without it there is no estate witness at all, and the Actions-API-only comparison it would fall back to is the one that reported OK across the #3676 revert.');
      return 2;
    }
    if (!rollsFile && !cliHas(argv, 'rolls-error')) {
      log('::error::reconcile-policy assert-estate-not-behind-roll-all: exactly one of --rolls <file> or --rolls-error <text> is required.');
      return 2;
    }

    // The heal request is truncated BEFORE any verdict, so a request can only
    // ever describe THIS run and the heal step's "nothing to do" branch is
    // reached by an empty file rather than by a missing one (#3799).
    if (healRequestFile) writeFile(healRequestFile, '');

    const pinned = pinsFromEnv(env);
    if (!Object.keys(pinned).length) {
      log('::notice::estate-vs-roll (all apps): OK — this run exported no appImageTags pin at all, so app-deployments.bicep rendered no Container App image and nothing it wrote can have moved backwards.');
      writeOutput('verdict=ok');
      writeOutput('apps_compared=0');
      return 0;
    }

    let containers = null;
    let containersDetail = containersError ? ` Detail: ${containersError.slice(0, 400)}` : '';
    if (containersFile) {
      try {
        containers = readJson(containersFile);
      } catch (e) {
        containersDetail = ` Detail: --containers ${containersFile} could not be read or parsed (${String(e?.message || e).slice(0, 200)}).`;
        containers = null;
      }
    }
    const watched = selectWatchedApps({ containers, pinned });
    if (watched.status !== 'ok') {
      log(`::error::estate-vs-roll (all apps): UNKNOWN, which fails closed — ${watched.reason}${containersDetail}`);
      writeOutput('verdict=unknown');
      writeOutput('apps_compared=0');
      return 1;
    }
    for (const c of watched.created) {
      log(`::notice::estate-vs-roll: ${c.repo} is pinned to ${c.appliedTag} and nothing is running it; the apply CREATES it, which cannot overwrite another writer.`);
    }
    for (const u of watched.unwatched) {
      log(`::notice::estate-vs-roll: ${u.app} is out of scope because ${u.why}.`);
    }

    // The Actions-API population is about loom-roll-and-validate.yml and
    // full-app-deploy-commercial.yml, both of which write loom-console. It is
    // therefore resolved ONCE and given to the console app alone.
    let consoleRollSelection;
    if (!rollsFile) {
      consoleRollSelection = selectLastConsoleRoll(null);
      if (rollsError) consoleRollSelection = { ...consoleRollSelection, reason: `${consoleRollSelection.reason} Detail: ${rollsError.slice(0, 400)}` };
    } else {
      let runs;
      try {
        runs = readJson(rollsFile);
      } catch (e) {
        consoleRollSelection = selectLastConsoleRoll(null);
        consoleRollSelection = { ...consoleRollSelection, reason: `${consoleRollSelection.reason} Detail: --rolls ${rollsFile} could not be parsed (${String(e?.message || e).slice(0, 200)}).` };
        runs = undefined;
      }
      if (Array.isArray(runs)) consoleRollSelection = selectLastConsoleRoll(runs);
      else if (runs !== undefined) consoleRollSelection = selectLastConsoleRoll(null);
    }

    const perApp = [];
    for (const w of watched.apps) {
      // Two files, two meanings, and their ABSENCE is a third: `<app>.json` is
      // a history az returned, `<app>.err` is az saying why it could not, and
      // neither present means this step never asked — which establishes
      // nothing and must not read as an empty history.
      //
      // The read is spelled out rather than routed through readJson() because
      // the DISTINCTION between "absent" (ENOENT), "present but unreadable"
      // and "present but unparseable" is the whole point: the gate step's own
      // redirection creates BOTH files whenever az runs, so collapsing them
      // would report an unreadable ANSWER as an unasked QUESTION
      // (deploy-integrity R7). See describeRevisionReadFailure().
      let revisions = null;
      let revisionsError = '';
      // 'ok' | 'absent' | 'unreadable' | 'unparseable'
      let jsonState = 'ok';
      let jsonBytes = 0;
      let jsonDetail = '';
      try {
        const raw = String(readFile(`${revDir}/${w.app}.json`) ?? '');
        jsonBytes = Buffer.byteLength(raw, 'utf8');
        try {
          revisions = JSON.parse(raw);
        } catch (e) {
          revisions = null;
          jsonState = 'unparseable';
          jsonDetail = String(e?.message || e);
        }
      } catch (e) {
        revisions = null;
        jsonState = e?.code === 'ENOENT' ? 'absent' : 'unreadable';
        jsonDetail = String(e?.message || e);
      }

      if (jsonState !== 'ok') {
        let errState = 'absent';
        let errText = '';
        let errDetail = '';
        try {
          errText = String(readFile(`${revDir}/${w.app}.err`) ?? '').trim();
          errState = errText ? 'text' : 'empty';
        } catch (e) {
          if (e?.code === 'ENOENT') {
            errState = 'absent';
          } else {
            errState = 'unreadable';
            errDetail = String(e?.message || e);
          }
        }
        revisionsError = describeRevisionReadFailure({
          revDir,
          app: w.app,
          jsonState,
          jsonBytes,
          jsonDetail,
          errState,
          errText,
          errDetail,
        });
      }
      let revisionSelection = selectRevisionOverwrite(revisions, {
        measuredAt,
        appliedTag: w.appliedTag,
        app: w.app,
        templateImage: w.templateImage,
      });
      if (revisionsError) {
        revisionSelection = { ...revisionSelection, reason: `${revisionSelection.reason} Detail: ${revisionsError}` };
      }

      // What the app is running NOW comes from the SERVING revision rather than
      // a second `az containerapp show` per app: the traffic split is already
      // in the payload that was fetched, and adding a second read per app would
      // both double the az calls and reintroduce the template-vs-serving
      // disagreement #3798 exists to resolve.
      const serving = selectServingRevision(revisions, { app: w.app, templateImage: w.templateImage });
      const estateTag = serving.status === 'found' ? serving.tag : null;
      const estateReadError =
        serving.status === 'found'
          ? ''
          : `the image ${w.app} is SERVING was not established from its revision history: ${serving.reason}${revisionsError ? ` ${revisionsError}` : ''}`;

      const isConsole = w.app === CONSOLE_APP_NAME;
      const rollSelection = isConsole
        ? consoleRollSelection
        : {
            status: 'not-applicable',
            reason:
              `No Actions-API writer table exists for ${w.app}: CONSOLE_ROLL_SOURCES matches roll runs by EXACT job ` +
              'name, and the only lane that rolls a data-plane app names its job dynamically ' +
              '(loom-dataplane-roll.yml: "Roll ${{ inputs.apps }} on ${{ inputs.boundary }}"), so that population is ' +
              'DECLARED ABSENT rather than faked. The verdict for this app rests entirely on its own revision ' +
              'history — the witness that caught the 2026-08-19 miss, and the only one that can tell "never moved" ' +
              'from "moved forward and was moved back".',
          };

      const verdict = decideEstateRegression({
        appliedTag: w.appliedTag,
        estateTag,
        estateReadError,
        rollSelection,
        revisionSelection,
        app: w.app,
      });
      // #5815: when the comparison basis was the TEMPLATE image (no revision takes
      // traffic), every verdict line says so, whichever branch produced it.
      if (serving.source === 'template') verdict.reason = `${verdict.reason} [basis: ${serving.reason}]`;
      perApp.push({ app: w.app, key: w.key, ...verdict });
    }

    const all = decideEstateRegressionAll(perApp);
    for (const a of perApp) {
      const level = a.verdict === 'ok' ? '::notice::' : '::error::';
      log(`${level}estate-vs-roll [${a.app}] ${a.verdict.toUpperCase()} — ${a.reason}`);
    }
    writeOutput(`verdict=${all.verdict}`);
    writeOutput(`apps_compared=${perApp.length}`);
    writeOutput(`apps_failing=${all.failing.map((f) => f.app).join(',')}`);

    const requests = buildHealRequests(perApp, { boundary });
    if (healRequestFile && requests.length) {
      writeFile(healRequestFile, requests.map((r) => JSON.stringify(r)).join('\n') + '\n');
      for (const r of requests) {
        if (r.workflow) {
          log(`::notice::estate-vs-roll: roll-forward requested — ${r.workflow} for ${r.apps.join(',')} at ${r.sha}; the auto-heal step (#3799) dispatches it.`);
        } else {
          log(`::error::estate-vs-roll: ${r.apps.join(',')} regressed to ${r.sha} and CANNOT be auto-healed. ${r.why}`);
        }
      }
    }

    if (all.verdict === 'ok') {
      log(`::notice::estate-vs-roll (all apps): OK — ${all.reason}`);
      return 0;
    }
    log(
      `::error::ESTATE ${all.verdict === 'regression' ? 'REGRESSION' : all.verdict.toUpperCase()} (#3676) — ${all.reason} ` +
        'Each app\'s own verdict is printed above; the roll-forward targets, where one is established, are read off ' +
        "that app's revision history and NOT inferred from a run listing.",
    );
    return 1;
  }

  if (cmd === 'serving-tag') {
    const revisionsFile = cliArg(argv, 'revisions');
    const outFile = cliArg(argv, 'out');
    if (!revisionsFile || !outFile) {
      log('::error::reconcile-policy serving-tag: both --revisions <file> and --out <file> are required.');
      return 2;
    }
    let revs = null;
    let parseDetail = '';
    try {
      revs = readJson(revisionsFile);
    } catch (e) {
      parseDetail = ` --revisions ${revisionsFile} could not be read or parsed (${String(e?.message || e).slice(0, 200)}).`;
      revs = null;
    }
    const sel = selectServingRevision(revs, { app: cliArg(argv, 'app') || CONSOLE_APP_NAME });
    if (sel.status !== 'found') {
      // The file is ALWAYS written, and written EMPTY here, so a caller that
      // reads it without checking the exit code gets nothing rather than a
      // stale value from a previous poll.
      writeFile(outFile, '');
      log(`::warning::serving-tag: the image the estate is SERVING is NOT established — ${sel.reason}${parseDetail}`);
      return 1;
    }
    writeFile(outFile, `${sel.tag}\n`);
    log(`[serving-tag] ${sel.reason}`);
    return 0;
  }

  if (cmd === 'estate-image-lease-acquire' || cmd === 'estate-image-lease-confirm' || cmd === 'estate-image-lease-release') {
    // ONE reader for all three, because "how did the tag read go" is the input
    // every one of them can get wrong in the same way. Exactly one of --tags /
    // --tags-error is required and there is no default: defaulting either way
    // invents a fact about a mutex, and the fact it would invent ("free") is
    // the one that lets both writers in.
    const tagsFile = cliArg(argv, 'tags');
    const tagsErrorGiven = cliHas(argv, 'tags-error');
    if ((!tagsFile && !tagsErrorGiven) || (tagsFile && tagsErrorGiven)) {
      log(`::error::reconcile-policy ${cmd}: exactly one of --tags <file> or --tags-error <text> is required. Neither state may be inferred — an unreadable mutex that defaults to FREE lets both writers in, which is the defect (#3676).`);
      return 2;
    }
    let readError = cliArg(argv, 'tags-error');
    let doc = null;
    if (tagsFile) {
      try {
        doc = readJson(tagsFile);
      } catch (e) {
        // A file that will not parse is an UNREADABLE lease, handled by the
        // same `unknown` path as an az failure — never a lease-free estate.
        readError = `--tags ${tagsFile} could not be read or parsed (${String(e?.message || e).slice(0, 200)})`;
        doc = null;
      }
    }
    const me = cliArg(argv, 'me');

    if (cmd === 'estate-image-lease-release') {
      const v = decideEstateImageLeaseRelease({ doc, readError, me, state: cliArg(argv, 'state') });
      writeOutput(`lease_release=${v.action}`);
      if (v.action === 'usage') {
        log(`::error::estate-image-lease: ${v.reason}`);
        return 2;
      }
      // `clear` and `noop` are BOTH fine outcomes and they are NOT the same
      // instruction. The caller writes `owner=none` on 0 and must not write it
      // on 5: on a lost claim race the tags name the OTHER run, and clearing
      // them would strand it — the erasure this lease exists to make impossible,
      // performed by the release path. A step output cannot carry that decision
      // (it is collected at step end, and the shell needs it on the next line),
      // so it is an exit code, like the acquire loop's.
      if (v.action === 'clear') {
        log(`::notice::estate-image-lease: ${v.reason}`);
        return 0;
      }
      if (v.action === 'noop') {
        log(`::notice::estate-image-lease: ${v.reason}`);
        return 5;
      }
      log(`::error::estate-image-lease: ${v.reason}`);
      return 1;
    }

    const now = Number(cliArg(argv, 'now'));
    if (cmd === 'estate-image-lease-confirm') {
      // The read-back. A confirmation is a CLAIM decision taken again against
      // fresh tags: if this run is still the recorded owner the acquire path
      // returns `reentrant`, and anything else means it lost the race or the
      // state stopped being readable. Reusing the decision rather than writing
      // a second comparison is deliberate — two implementations of "am I the
      // holder" is how they drift apart.
      const v = decideEstateImageLeaseAcquire({
        doc,
        readError,
        me,
        nowEpoch: now,
        // The confirmation asks only WHO owns the tag; the TTL it would write
        // is irrelevant here, so a fixed positive value keeps the shared usage
        // check satisfied without pretending this call renews anything.
        ttlSeconds: 1,
        waitDeadlineEpoch: 0,
      });
      if (v.action === 'usage') {
        log(`::error::estate-image-lease: ${v.reason}`);
        return 2;
      }
      if (v.action === 'reentrant') {
        log(`::notice::estate-image-lease: CONFIRMED — the lease carrier records '${me}' as the estate image-write lease holder. This run may write Container App images.`);
        return 0;
      }
      // R7: the acquire path's `reason` MAY NOT be forwarded from here. It is
      // written for a run that has not claimed yet, and on the ORDINARY
      // lost-claim race — the exact event the settle-and-read-back exists to
      // detect — it asserts three things THIS call did not establish:
      //   * "TIMED OUT waiting" — no wait happens here. `waitDeadlineEpoch` is
      //     hard-coded to 0 above, so the acquire path's timeout branch is
      //     taken unconditionally; nothing was waited for.
      //   * "this run wrote NOTHING" — false, and false in the same sentence as
      //     "after the claim write". The four claim tags WERE written; reading
      //     them back is the whole purpose of this call, and the `claimed`
      //     output exists precisely to record that they may still be there.
      //   * a remaining-TTL figure — the other run's hold, carried into a
      //     sentence where it means nothing.
      // So the confirmation states its own facts. What is true on every one of
      // these branches, and is the operator-actionable part, is factored out.
      const claimTagNote = 'This run has written NO Container App image. It HAS written its own claim tags, so the lease carrier may still record this run — the release step clears them (its `if:` reads `claimed`).';
      if (v.action === 'unknown') {
        log(`::warning::estate-image-lease: NOT confirmed — the claim read-back did not establish an owner: ${v.reason} — ${claimTagNote}`);
        return 1;
      }
      if (v.action === 'refuse' || v.action === 'wait') {
        // The tags name a LIVE holder that is not this run. That is all that is
        // established: this run is not the recorded holder. Who overwrote whom,
        // and in what order, is not readable from a single read-back.
        log(`::warning::estate-image-lease: NOT confirmed — the claim read-back names another run, '${v.holder}' (${v.holderUrl || 'no holder url'}), as the estate image-write lease holder, not '${me}'. This run did not win the claim. ${claimTagNote}`);
        return 1;
      }
      // `claim`: the read SUCCEEDED and records no live holder — neither this
      // run nor another. Why is not establishable from one read-back (the claim
      // write may not have landed, or the tag may have been cleared or expired
      // between that write and this read), so this says what it saw and stops.
      log(`::warning::estate-image-lease: NOT confirmed — the claim read-back succeeded and records no LIVE holder, so '${me}' is not recorded as the estate image-write lease holder. WHY is UNKNOWN from here: the claim write may not have landed, or the tag may have been cleared or expired between that write and this read. ${claimTagNote}`);
      return 1;
    }

    const unknownPolicy = cliArg(argv, 'unknown-policy');
    if (unknownPolicy !== 'refuse' && unknownPolicy !== 'degrade') {
      log("::error::reconcile-policy estate-image-lease-acquire: --unknown-policy must be given explicitly as 'refuse' or 'degrade'. It has no default on purpose: the deploy lane refuses a night rather than race, the roll lane must not be blocked by ARM tag flakiness, and a lane that inherited the other's risk appetite by omission would do so silently.");
      return 2;
    }
    const v = decideEstateImageLeaseAcquire({
      doc,
      readError,
      me,
      nowEpoch: now,
      ttlSeconds: Number(cliArg(argv, 'ttl-seconds')),
      waitDeadlineEpoch: Number(cliArg(argv, 'wait-deadline') || 0),
    });
    writeOutput(`lease_action=${v.action}`);
    if (v.action === 'usage') {
      log(`::error::estate-image-lease: ${v.reason}`);
      return 2;
    }
    if (v.action === 'claim' || v.action === 'reentrant') {
      writeOutput(`lease_expires=${v.expiresEpoch}`);
      const expiresOut = cliArg(argv, 'expires-out');
      // The expiry goes to a FILE as well as a step output, for the same reason
      // the heal request does (#3799): this command is called from inside a
      // shell loop in one step, and a value the loop needs on the very next
      // line cannot come from a step output that is collected at step end.
      if (expiresOut) writeFile(expiresOut, `${v.expiresEpoch}\n`);
      log(`::notice::estate-image-lease: ${v.reason}`);
      return 0;
    }
    if (v.action === 'wait') {
      log(`[estate-image-lease] ${v.reason}`);
      return 3;
    }
    if (v.action === 'refuse') {
      log(`::error::estate-image-lease: ${v.reason}`);
      return 1;
    }
    // UNKNOWN. Both outcomes are LOUD; they differ only in whether this lane
    // stops. `degrade` is not a pass — it says, in the run log, that this
    // write was NOT exclusive, and leaves the post-apply estate gate (#4318)
    // and its auto-heal (#3799) as the backstop that catches the overwrite.
    if (unknownPolicy === 'refuse') {
      log(`::error::estate-image-lease: ${v.reason} REFUSING: this lane does not write Container App images on an unestablished mutex — a skipped nightly reconcile costs a night, an unarbitrated write costs a rolled fix (#3676).`);
      return 1;
    }
    log(`::warning::estate-image-lease: ${v.reason} PROCEEDING UNLEASED: an emergency roll must not be blocked by an ARM tag read, so this run will write the image ANYWAY and its write is NOT mutually exclusive with a concurrent apply. If it is overwritten, the post-apply estate gate on deploy-fiab-commercial detects it and the auto-heal (#3799) re-rolls it.`);
    return 4;
  }

  log(`::error::reconcile-policy: unknown subcommand ${JSON.stringify(cmd)}. Expected 'pin-refresh', 'assert-estate-not-behind-roll', 'assert-estate-not-behind-roll-all', 'applied-tags', 'watched-apps', 'serving-tag', 'estate-image-lease-acquire', 'estate-image-lease-confirm' or 'estate-image-lease-release'.`);
  return 2;
}

/**
 * Print the verdict, publish it, and — on a definite regression — leave the
 * roll-forward SHA where the auto-heal step can find it (#3799).
 *
 * THE HEAL REQUEST IS A FILE, NOT ONLY A STEP OUTPUT. This step exits 1 on the
 * verdict that produces the request, and "are the outputs of a failed step
 * readable by a later step" is a property of the runner rather than of this
 * repo. A file in $RUNNER_TEMP is written by the time the process exits, full
 * stop, and the extracted-step tests can read exactly what CI would.
 *
 * IT IS WRITTEN ONLY FOR A 40-HEX SHA. `drifted` names no target by design,
 * `unknown` establishes nothing, and a floating tag ('latest', a prefix) would
 * dispatch a roll at something that is not a commit. Each of those leaves the
 * request EMPTY, and the heal step dispatches nothing when it is empty.
 */
function finishRegression(log, writeOutput, writeFile, healRequestFile, verdict) {
  // `verdict` / `roll_forward_to` are published for the RUN LOG and for a human
  // reading `steps.estate_behind.outputs.*` — they are deliberately NOT the
  // hand-off. Nothing consumes them, and that is stated here rather than left
  // to be discovered: the auto-heal step reads the request FILE, because
  // whether a step that exits non-zero still publishes its outputs is a
  // property of the runner rather than of this repo, and the one channel that
  // matters must not depend on it.
  const publish = (name, value) => {
    if (typeof writeOutput === 'function') writeOutput(`${name}=${value}`);
  };
  publish('verdict', verdict.verdict);

  if (verdict.verdict === 'ok') {
    log(`::notice::estate-vs-roll: OK — ${verdict.reason}`);
    return 0;
  }
  if (verdict.verdict === 'regression') {
    const sha = String(verdict.rollForwardTo || '').trim();
    const dispatchable = SHA_TAG_RE.test(sha);
    // The remediation is printed ONLY here, because this is the only verdict in
    // which the SHA to roll to is established: the estate is running the tag
    // this deploy applied, so the roll's SHA is provably newer. See `drifted`.
    log(
      `::error::ESTATE REGRESSION (#3676) — ${verdict.reason} REMEDIATION: dispatch ` +
        `loom-roll-and-validate.yml with image_tag=${sha}, then confirm with ` +
        '`az containerapp show -n loom-console -g rg-csa-loom-admin-<region> --query ' +
        '"properties.template.containers[0].image"` — the container app, not /build-marker.txt.',
    );
    if (dispatchable) {
      publish('roll_forward_to', sha);
      if (healRequestFile) {
        writeFile(healRequestFile, `${sha}\n`);
        log(`::notice::estate-vs-roll: roll-forward target ${sha} written to ${healRequestFile} — the auto-heal step (#3799) dispatches it.`);
      }
    } else {
      log(
        `::warning::estate-vs-roll: the overwritten image is '${sha || '(none)'}', which is not a 40-hex commit SHA, ` +
          'so NO automatic roll-forward is requested. A roll dispatched at a tag that does not name a commit cannot ' +
          'be validated against a build marker (#2963). Roll it by hand after establishing what that tag is.',
      );
    }
    return 1;
  }
  if (verdict.verdict === 'drifted') {
    log(`::error::ESTATE DRIFT (#3676) — ${verdict.reason}`);
    return 1;
  }
  log(`::error::estate-vs-roll: UNKNOWN, which fails closed — ${verdict.reason}`);
  return 1;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/ci/reconcile-policy.mjs')) {
  const append = (file, line) => {
    if (!file) { console.log(`[dry] ${line}`); return; }
    appendFileSync(file, `${line}\n`);
  };
  process.exit(cliMain(process.argv.slice(2), {
    readFile: (p) => readFileSync(p, 'utf8'),
    writeFile: (p, body) => writeFileSync(p, body),
    writeEnv: (line) => append(process.env.GITHUB_ENV, line),
    writeOutput: (line) => append(process.env.GITHUB_OUTPUT, line),
    log: (s) => console.log(s),
    env: process.env,
  }));
}
