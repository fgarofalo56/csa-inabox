import { defineConfig } from '@playwright/test';

/**
 * UAT harness against live CSA Loom (v3.18+).
 *
 * Driven by tests/uat/* specs. Each spec walks one slice of the console
 * (editor type, app install, nav page) and emits structured JSON to
 * test-results/uat/ describing what worked, what crashed, what's vaporware.
 *
 * Auth: tests mint a session cookie via SESSION_SECRET (from KV) — no
 * MSAL flow required, same trick the .mjs smokes use.
 *
 * Run:  SESSION_SECRET=<from-KV> pnpm exec playwright test --project=uat
 *
 * Unattended verify project (no MFA, no user creds):
 *   SESSION_SECRET=<from-KV> LOOM_URL=<url> pnpm exec playwright test --project=verify
 */
export default defineConfig({
  testDir: '.',
  fullyParallel: false,           // serial — shared workspaces, ordered cleanup
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: [['list'], ['json', { outputFile: 'test-results/uat/report.json' }]],
  outputDir: 'test-results/uat/artifacts',
  use: {
    // Default is the VANITY URL, which is live. The previous default,
    // `loom-console-fvbbctd4eehqbkcs.b02.azurefd.net`, answers 404 on every path
    // (measured 2026-08-07) — a dead host as the fallback means a local run with
    // no LOOM_URL silently walks nothing and reports whatever a 404 page yields.
    // CI is unaffected either way: loom-ui-verify always exports LOOM_URL.
    baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://csa-loom.limitlessdata.ai',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
    // 30s, not 15s: actionTimeout also caps page.request.* API calls, and the
    // live console under a serial 29-app install sweep routinely takes >15s to
    // answer POST /api/workspaces or accept an Install click while a previous
    // app's provisioning is still running. 15s produced a 16-test false-fail
    // band on run loom-uat-a0cz4b8 (2026-07-09) with realFails=0.
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
    // #5691: the unattended runner tags the run so it can cancel the Spark work it started.
    extraHTTPHeaders: process.env.UAT_SPARK_TAG ? { 'x-loom-uat-run': process.env.UAT_SPARK_TAG } : {},
    // Auth: prefer storageState from `pnpm uat` launcher; falls back to
    // SESSION_SECRET cookie-mint trick if running headless in CI.
    storageState: process.env.LOOM_STORAGE_STATE || undefined,
  },
  projects: [
    {
      name: 'uat',
      testDir: './e2e',
      testMatch: /.*\.uat\.ts/,
    },
    {
      // Per-family walkthroughs (tests/e2e/<slug>.spec.ts) — lighter than
      // the full UAT. Just renders each editor, checks h1 + no crash +
      // no console errors + a primary action button is clickable. Wired
      // for the Data Engineering family sweep (2026-05-27).
      name: 'family-walkthrough',
      testDir: './tests/e2e',
      testMatch: /.*\.spec\.ts/,
    },

    // ------------------------------------------------------------------
    // Unattended verify harness — mints a session from SESSION_SECRET;
    // no MSAL flow, no MFA, no user credentials required.
    //
    // Run:  SESSION_SECRET=<kv> LOOM_URL=<url> pnpm exec playwright test --project=verify
    // CI:   .github/workflows/loom-ui-verify.yml (fetches secret via OIDC + az kv)
    // ------------------------------------------------------------------
    {
      // Setup project: mints the storageState and writes e2e/.auth/loom-state.json.
      // Playwright auth-setup pattern (1.48+): a regular test file depended on by
      // the verify project — no browser required, just Node crypto + fs.
      name: 'mint',
      testDir: './e2e/auth',
      testMatch: /global-setup\.ts/,
    },
    {
      // Verify project: smoke-tests admin health page + API endpoints
      name: 'verify',
      testDir: './e2e',
      testMatch: /admin-verify\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // Publish-version project (task #7): live front-end version-history +
      // restore across publishing object types, driven with the SAME minted
      // session as `verify`. Kept as its own project so its heavier per-type
      // create/save flow does not widen the core `verify` smoke gate.
      // Run: pnpm exec playwright test --project=publish-version
      name: 'publish-version',
      testDir: './e2e',
      testMatch: /publish-version\.spec\.ts/,
      dependencies: ['mint'],
      // Same reasoning as route-smoke below, reached the same way (refs #2875).
      // The workflow step wrapped this project in continue-on-error and so
      // reported "1 failed, 6 passed" as a GREEN run (run 30824614880). The
      // reflex fix — delete the flag — would have been wrong on its own: with
      // the global `retries: 0` an intermittent failure is indistinguishable
      // from a regression, and that ambiguity is what someone was reaching for
      // the flag to escape. This project is MORE exposed to it than route-smoke,
      // not less: every test creates a real workspace and item, PATCHes them
      // twice through the live save path, then drives the chrome drawer — all
      // under a 30s actionTimeout against a shared console that is
      // simultaneously running the other projects' sweeps.
      //
      // Retries restore the distinction Playwright already models: fail-then-
      // pass is reported FLAKY and exits 0; fail-every-attempt stays FAILED and
      // exits non-zero. Only then is dropping continue-on-error honest.
      //
      // Safe to retry: each attempt runs in a fresh worker and pushes its own
      // workspace id onto createdWorkspaces, and Playwright runs the outgoing
      // worker's afterAll (cleanupWorkspaces) at teardown — so a retry leaves no
      // orphaned workspace behind, it just cleans up one more.
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },

    // ------------------------------------------------------------------
    // loom-next-level test-projects batch (Phase 1, round-3 F2): ALL
    // planned Playwright projects are stubbed here in ONE PR so the items
    // that fill them in (V1/V2/V4/A5/A13/L5/U0/U6) only add spec files and
    // never touch this config — killing the playwright.config.ts
    // serialization chain. A project whose testMatch has no files yet is
    // inert unless explicitly selected with --project.
    // All reuse the minted-session auth (mint dependency + storageState).
    // ------------------------------------------------------------------
    {
      // V1 — six synthetic user journeys (incl. the TRUE MSAL login probe).
      // Scheduled in-VNet via the loom-synthetic-monitor Container Apps job.
      name: 'journey',
      testDir: './e2e',
      testMatch: /synthetic-journeys\.uat\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // V2 — visual regression, wide viewport (light+dark handled in-spec).
      name: 'visual-wide',
      testDir: './e2e',
      testMatch: /visual-regression\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1200 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // V2 — visual regression, narrow viewport (badge-wrap / overflow gate).
      name: 'visual-narrow',
      testDir: './e2e',
      testMatch: /visual-regression\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 900, height: 1200 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // V4 — page.tsx route-smoke coverage ratchet.
      name: 'route-smoke',
      testDir: './e2e',
      testMatch: /route-smoke\.spec\.ts/,
      dependencies: ['mint'],
      // This project mounts ~129 pages in one pass against a live in-VNet
      // console, and roughly one per run times out on first paint — a DIFFERENT
      // route each time (/admin/tenant-settings on one run, /browse on the next,
      // 13s and 30s). With the global `retries: 0` that intermittent timeout is
      // indistinguishable from a real regression, which is why the workflow step
      // wrapped the whole sweep in continue-on-error and stopped reporting
      // anything at all (#2787).
      //
      // Retries restore the distinction Playwright already models: a test that
      // fails then passes is reported FLAKY, while one that fails every attempt
      // stays FAILED. That lets the workflow drop continue-on-error and fail
      // honestly on a genuine break.
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // U0 — automated grip drag+reload receipts. NOTE for the spec author:
      // pace mouse moves across frames (slow mouse.move steps) — CDP-fast
      // drags outrun both drag state machines (SplitPane React-state
      // `dragging`; resizable-canvas rAF-batched commit) and false-fail
      // (proven live 2026-07-22, see DONE ledger U0 row).
      name: 'u0-grip',
      testDir: './e2e',
      testMatch: /u0-grip-verify\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // U6 — Monaco query↔results divider receipts across the 11 editors.
      name: 'monaco-divider',
      testDir: './e2e',
      testMatch: /u6-monaco-divider\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // A5 — DAX golden numeric harness vs the seeded reference models.
      name: 'dax-golden',
      testDir: './e2e',
      testMatch: /dax-golden\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // A13 — Spark reliability chaos drill (kill sessions / FAULTED pool).
      name: 'spark-chaos',
      testDir: './e2e',
      testMatch: /a13-spark-chaos\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // #2648/#2649 — semantic-model tab CLICK-WALK. Real `locator.click()` on
      // every tab of every strip in the editor, with an elementFromPoint hit
      // test at each tab's own centre (the 9px-scroller defect made tabs
      // visible but pointer-dead, which only a browser can catch), plus the
      // #2649 request assertions (opened-item binding, no Power BI groupId on
      // a Loom item route, zero 404s). Deliberately NOT in route-smoke and NOT
      // a required check: it is the G1 receipt for those two issues.
      name: 'sm-tab-clickwalk',
      testDir: './e2e',
      testMatch: /sm-tab-clickwalk\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        // Wide enough that a 26-tab strip has somewhere to scroll rather than
        // wrapping into a different layout than the one #2648 was measured in.
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // L5 — column fan-out canvas + impact analysis receipts.
      name: 'lineage-columns',
      testDir: './e2e',
      testMatch: /l5-column-canvas\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the UC system-tables pane (#2624). Creates a real
      // sql-warehouse item + PATCHes it, so retry to keep an intermittent
      // timeout under the shared-console sweep from reading as a regression.
      name: 'uc-system-tables-clickwalk',
      testDir: './e2e',
      testMatch: /uc-system-tables-clickwalk\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the health-check Logic App notification picker (#3541).
      // The CODE fix landed in #4314; what kept the issue open is that no
      // producer in this repo could take its second acceptance criterion — the
      // `target_route` receipt (scripts/csa-loom/e2e-receipt.mjs) is goto +
      // screenshot with NO click, and the picker is not mounted until "Add
      // Logic App" is clicked (health-check-editor.tsx:642/820). This project
      // is that producer. Creates a real health-check item + upserts a real
      // Azure Monitor action group, so retry to keep an intermittent timeout
      // under the shared-console sweep from reading as a regression.
      //
      // LENIENT: an estate that legitimately gates (no ARM read, zero Logic
      // Apps, monitor gate) records `skip` and the run stays green. Use the
      // `-receipt` sibling below when you are dispatching FOR the receipt.
      name: 'health-check-logic-app-picker',
      testDir: './e2e',
      testMatch: /health-check-logic-app-picker\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // STRICT sibling of the project above — same spec, same testMatch. The
      // spec reads `testInfo.project.name` and is strict on DISCOVERY ONLY: it
      // FAILS when discovery fails or lists zero Logic Apps, and is green once
      // the picker lists at least one. Operator decision (#3541): the WIRING
      // half is an operator receipt — the unattended session holds no
      // delegated Azure token by design, and binding resolves its secret under
      // the signed-in user's own permissions, never the platform identity.
      //
      // WHY A PROJECT AND NOT AN ENV VAR: this started as `HC_REQUIRE_RECEIPT=1`,
      // which could never fire through a dispatch. `loom-ui-verify.yml` has
      // seven workflow_dispatch inputs (none of them `require_receipt`) and its
      // extra-projects step forwards a fixed six-entry `env:` list, so nothing
      // carried the variable into the process — the mitigation was documented
      // as active while being structurally unable to fire. A project name
      // arms through `extra_projects`, an input the workflow ALREADY has, and
      // needs no change to a deploy-path workflow:
      //
      //   gh workflow run loom-ui-verify.yml --ref main \
      //     -f extra_projects="health-check-logic-app-picker-receipt"
      //
      // `retries` is deliberately the SAME as the lenient project: the strict
      // check fails the TEST (not an afterAll hook), so Playwright's own retry
      // machinery applies — a `wired` retry after a flaky first attempt is
      // flaky-but-green, while every attempt failing is a red run.
      name: 'health-check-logic-app-picker-receipt',
      testDir: './e2e',
      testMatch: /health-check-logic-app-picker\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // LHDS W01b G1 receipts: creates a REAL synthetic health tenant on the
      // stamp the console is wired to, reads it back, screenshots the editor
      // (light/dark/narrow), then DELETEs the item and verifies tenant.destroy
      // (every ARM id deleted, key shredded). Arm it through the dispatch input:
      //
      //   gh workflow run loom-ui-verify.yml --ref main -f extra_projects="health-tenant-g1"
      //
      // retries: 0 on purpose - a retry would create a SECOND tenant. Needs PR
      // #5321 (DELETE returns destroyJobId) and GET /api/health/jobs/{id}.
      name: 'health-tenant-g1',
      testDir: './e2e',
      testMatch: /health-tenant-g1\.spec\.ts/,
      dependencies: ['mint'],
      retries: 0,
      timeout: 40 * 60_000,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // The locator proof behind the #3541 walk. Renders the real
      // azure-resource-picker composition to static HTML and queries it with
      // the SAME locator module the walk imports, so the proof cannot drift
      // from what it claims to prove. No estate, no session, no network —
      // `page.setContent()` only, so it is safe to run anywhere Chromium is
      // installed and needs no `mint` dependency.
      name: 'logic-app-locator-proof',
      testDir: './e2e/fixtures/logic-app-picker',
      testMatch: /locator-proof\.spec\.ts/,
      use: { viewport: { width: 1600, height: 1000 } },
    },
    {
      // G1 receipt for the U7/U8/U13 Help Center guides (#2573). Walkthroughs
      // are client-bundled (no backend) — a missing/empty guide is a real fail.
      name: 'help-center-guides',
      testDir: './e2e',
      testMatch: /help-center-guides\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the UC effective-permissions resolver (#2623). Drives the
      // live BFF + authz probe-guard; retry for the shared-console sweep.
      name: 'uc-effective-permissions',
      testDir: './e2e',
      testMatch: /uc-effective-permissions\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the Delta Sharing protocol + control plane (#2619).
      // Creates real Cosmos share/recipient records → retry for the sweep.
      name: 'delta-sharing',
      testDir: './e2e',
      testMatch: /delta-sharing-protocol\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the OpenLineage emitters (#2626). Read-only discovery of
      // pipeline/Spark runs + their lineage receipts — no workspace creation.
      name: 'openlineage-emitters',
      testDir: './e2e',
      testMatch: /openlineage-emitters\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the three decomposed semantic-model tabs (#2581 / B-R10).
      // Drives the CONTROLS inside Aggregations / Incremental refresh / Direct
      // Lake — sm-tab-clickwalk covers the strip and explicitly disclaims this.
      // Creates a scratch workspace + model and cleans it up in afterAll.
      name: 'sm-deep-functional',
      testDir: './e2e',
      testMatch: /sm-deep-functional\.spec\.ts/,
      dependencies: ['mint'],
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the audited Unity Catalog exits (#2622). Drives a UC
      // operation + polls the audit trail; retry for the shared-console sweep.
      name: 'unity-audit-exit',
      testDir: './e2e',
      testMatch: /unity-audit-exit-receipt\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // G1 receipt for the AOAI target-resolution path (#2583 / #2557 / #2568).
      // Drives copilot status + orchestrate; retry for the shared-console sweep.
      name: 'aoai-target-resolution',
      testDir: './e2e',
      testMatch: /aoai-target-resolution\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://loom-console-fvbbctd4eehqbkcs.b02.azurefd.net',
      },
    },
    {
      // #3334 — G1 receipt for the sign-in CIRCUIT BREAKER. Drives the loop in
      // a real browser (real cookie store, real cross-site top-level
      // navigations) and asserts it reaches the terminal /auth/blocked page.
      //
      // Deliberately has NO `mint` dependency and an EMPTY storageState: the
      // breaker only ever counts UNAUTHENTICATED round trips, and a minted
      // session turns /auth/sign-in into an account switch — the one path that
      // must never trip. Depending on `mint` here would make the spec assert
      // the opposite of what it is for.
      //
      // Entra is never actually reached: the authorize hop is intercepted and
      // answered locally, so this runs unattended with no credentials and no
      // MFA. `trace: 'on'` because this project's whole output is the receipt.
      name: 'auth-loop-breaker',
      testDir: './e2e',
      testMatch: /auth-loop-breaker\.spec\.ts/,
      use: {
        storageState: { cookies: [], origins: [] },
        trace: 'on',
        video: 'retain-on-failure',
        viewport: { width: 1400, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://csa-loom.limitlessdata.ai',
      },
    },
    {
      // F1 — the external-engine federation deep dive (Iceberg REST Catalog +
      // Trino + Unity). Drives the live federation data path AND the browser
      // surfaces, and writes measured timings to
      // test-results/receipts/external-engine-federation-timings.json.
      //
      // Retries for the same reason route-smoke carries them: the engines are
      // scale-to-zero Container Apps, so the FIRST call of a run can cold-start
      // for tens of seconds while later calls answer in ~200ms. Without retries
      // an intermittent cold-start timeout is indistinguishable from a real
      // regression — which is exactly the ambiguity that gets "fixed" by
      // wrapping a step in continue-on-error and reporting nothing.
      name: 'external-engine-federation',
      testDir: './e2e',
      testMatch: /external-engine-federation\.spec\.ts/,
      dependencies: ['mint'],
      retries: 2,
      use: {
        storageState: 'e2e/.auth/loom-state.json',
        viewport: { width: 1600, height: 1000 },
        baseURL: process.env.LOOM_UAT_BASE_URL || process.env.LOOM_URL || 'https://csa-loom.limitlessdata.ai',
      },
    },
  ],
});
