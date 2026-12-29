#!/usr/bin/env node
/**
 * GUARDRAIL: owner-only-workspace-guard  (merge-blocker, RATCHETING — #2947)
 * ---------------------------------------------------------------------------
 * RULE: a workspace authorization decision goes through the canonical ladder in
 *   `lib/auth/workspace-guard.ts` (`authorizeWorkspace` / `authorizeItemWorkspace`
 *   / `resolveAdminWorkspace`), NEVER an owner-only point read.
 *
 * THE DEFECT THIS RATCHETS. `workspacesContainer().item(<workspaceId>, <callerOid>)`
 *   is a PARTITION point read. The `workspaces` container is partitioned on
 *   `/tenantId` and `Workspace.tenantId` stores the workspace CREATOR's Entra oid
 *   (`lib/auth/workspace-access.ts`), so a workspace document exists ONLY in its
 *   creator's partition. That read can therefore only answer
 *
 *       "did this caller CREATE this workspace?"
 *
 *   and never "may this caller ACCESS it?". A tenant admin, a shared-ACL member,
 *   or any non-creator is refused. Two live editors shipped broken on exactly
 *   this (#2941 semantic-model — "Column metadata load failed"; #2942 pipeline
 *   canvas), and #2947 migrated 87 call sites off the shared `assertOwner`
 *   helper, which was then DELETED so tsc stops its return.
 *
 * WHY A RATCHET AND NOT A HARD ZERO. Deleting `assertOwner` does not stop the
 *   next author RE-INLINING its four-line body under a new name — which is
 *   precisely what five routes had already done before #2947
 *   (admin/workspaces/{connections,spark/environment,spark/pools},
 *   workspaces/{permissions,scm} each carried a private copy). This guard
 *   detects the SHAPE, not the name. A residual population of the same shape
 *   still exists on other route families (apps/, data-products/,
 *   deployment-pipelines/, external-shares/, …) — those are real candidates for
 *   the same bug but were deliberately OUT of #2947's scope, so they are
 *   baselined here rather than silently ignored or noisily failed.
 *
 * DETECTION — a file scores one violation per line that BOTH
 *   1. point-reads a container resolved from `workspacesContainer()` with a
 *      caller-oid / tenantId partition key, AND
 *   2. is in a file that also compares `.tenantId ===` / `.tenantId !==`
 *      (the "and it's mine" half of the owner-only idiom),
 *   plus one violation for any `assertOwner` identifier (the deleted helper).
 *
 * RATCHET SEMANTICS (shared mechanic — scripts/ci/_ratchet-count.mjs):
 *   1. per-key rise → FAIL (a net-new owner-only guard).
 *   2. touched-file (boy-scout) → a baselined file this PR MODIFIES must be
 *      migrated to the canonical ladder while you're there. Escape hatch:
 *      TOUCH_EXEMPT below, with a one-line reason.
 *
 * Baseline: scripts/ci/owner-only-workspace-guard-baseline.json (shrink-only;
 * regen with --update-baseline and a one-line justification in the PR body).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runRatchet, gitTouchedFiles } from './_ratchet-count.mjs';
import { codeOnly } from './_code-only.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_ROOT = path.join(REPO_ROOT, 'apps', 'fiab-console');
const BASELINE_FILE = path.join(__dirname, 'owner-only-workspace-guard-baseline.json');

/** The canonical guard module itself documents the deleted helper by name. */
const SELF = 'apps/fiab-console/lib/auth/workspace-guard.ts';

/**
 * Touched-file escape hatch: repo-relative path → one-line reason a PR may
 * modify a baselined file without migrating it. Keep SHORT.
 */
const TOUCH_EXEMPT = new Map([
  ['apps/fiab-console/app/api/deployment-pipelines/loom/_lib/pipeline-store.ts',
   'the change limits which accounts the CI token may act as; ownedWorkspace is untouched. Moving it to authorizeWorkspace would WIDEN who may bind a workspace to a pipeline stage, from its owner to its editors, and the promote routes still read by owner'],
  // #3549/#3551 touched this route ONLY inside Phase-1 item creation, to backfill
  // the bundle definition onto a name-matched EXISTING item that carries none.
  // It reads and replaces THAT ITEM through the already-resolved `items`
  // container and `workspaceId`; it adds no workspace-ownership decision, and the
  // baselined occurrence (the install's own workspace check) is untouched.
  // Migrating this route's workspace gate to `authorizeWorkspace` WIDENS who may
  // install an app into a workspace — a deliberate access change that belongs in
  // its own PR, not inside a content-reachability fix.
  // #5321: DELETE gained a health-tenant destroy hook; the owner-only read
  // (`loadOwned`) is unchanged. Migrating to authorizeItemWorkspace changes who may
  // GET/PATCH/DELETE every item type - tracked separately in #5324.
  ['apps/fiab-console/app/api/workspaces/[id]/items/[itemId]/route.ts',
   '#5321: DELETE destroy hook only, owner-only read unchanged; authz migration tracked in #5324'],
  ['apps/fiab-console/app/api/apps/[id]/install/route.ts',
   '#3549/#3551: Phase-1 content backfill only; migrating the install workspace gate WIDENS who may install — separate PR'],
  // #3549/#3551 split `loadContentBackedItem` into `readContentBackedItem`
  // (three outcomes) + a compatible wrapper, so a caller can tell "no such owned
  // item" from "the Cosmos read FAILED". Without that distinction a transient
  // 429/403 while opening a LOOM-NATIVE model read as "no Loom item here" and
  // fell through to Power BI, rendering "Select a Power BI workspace" over an
  // item that has nothing to do with Power BI (no-fabric-dependency.md, reached
  // through UNKNOWN-reported-as-NEGATIVE).
  //
  // The baselined occurrence is the `resource.tenantId !== tenantId` check, which
  // MOVED but is otherwise byte-identical — the ratchet still counts it, and the
  // total is unchanged at 69. It is deliberately still owner-only: this helper
  // backs ~40 bundle-content read sites, and `authorizeWorkspace` would newly
  // admit tenant admins and shared-ACL members to every one of them.
  ['apps/fiab-console/app/api/items/_lib/pbi-content-fallback.ts',
   '#3549/#3551: ownership check moved verbatim, count unchanged; widening it would newly admit admins/ACL to ~40 read sites — separate PR'],
  // #3549/#3551 touched this file for ONE pure function, `specFromItem`, which
  // performs no I/O and takes no authorization decision: it reads the MLV
  // definition out of an ALREADY-LOADED item, and the change adds the
  // `state.content.spec` / `state.content.mlv` keys the install-time provisioner
  // writes (materialized-lake-view.ts:29) so a bundle-installed MLV does not
  // open with an empty definition. `loadMlvItem` — the baselined owner-only
  // point read, and the only authorization code in the file — is untouched, and
  // migrating it to `authorizeItemWorkspace` WIDENS access (it would newly admit
  // tenant admins and shared-ACL members) across the six `/api/items/
  // materialized-lake-view/*` routes that depend on it. That is a real
  // authorization change and needs its own review and tests, not a drive-by
  // inside a content-reachability fix.
  ['apps/fiab-console/app/api/items/materialized-lake-view/_lib/load.ts',
   '#3549/#3551: pure specFromItem only; migrating loadMlvItem WIDENS access for 6 MLV routes — separate PR'],
  // GHSA-v2g8-gp3r-rg4r touched this file for +10 LOC that are UNRELATED to the
  // baselined line: `createDatabase` now reports whether ARM returned 201
  // (created) or 200 (updated), so a caller cannot bind a database that already
  // existed. The baselined occurrence is `loadKustoItem`'s owner-only point
  // read, which 13 `/api/adx/*` routes depend on; migrating it to
  // `authorizeItemWorkspace` WIDENS access (it would newly admit tenant admins
  // and shared-ACL members) and so needs its own review and its own tests, not
  // a drive-by inside a security fix.
  ['apps/fiab-console/lib/azure/kusto-client.ts',
   'GHSA-v2g8-gp3r-rg4r: +10 LOC on createDatabase only; migrating loadKustoItem WIDENS access for 13 /api/adx routes — separate PR'],
  // #3891 touched `assertWorkspaceAccess` in the direction THIS RATCHET WANTS,
  // on the OTHER branch. The baselined occurrence is the owner point-read
  // (`ws.item(id, oid).read()` + `resource.tenantId === oid`); it is BYTE-
  // IDENTICAL after this change and the file's count is unchanged. What moved is
  // the ADMIN branch below it, which coerced an unfiltered cross-partition read
  // into the verdict (`return !!(await readWorkspaceById(id))`) and so let a
  // tenant admin in tenant A reach tenant B's folder tree over all four verbs.
  // It now requires `sameTenantConfirmed(...)` — the one comparison in
  // lib/auth/tenant-boundary.ts — which strictly NARROWS.
  //
  // Migrating the owner read to `authorizeWorkspace` would WIDEN access here:
  // the resolver newly admits shared-ACL members to the folder tree, which is a
  // real access change with its own review and tests, and doing it inside a
  // cross-tenant security fix is how a narrowing turns into a widening nobody
  // noticed. Section 8i of check-tid-boundary-chokepoint.mjs is the compensating
  // control: it fails the build if this function (or any admin-granting
  // function) reaches a workspace read with no tenant comparison.
  ['apps/fiab-console/app/api/workspaces/[id]/folders/route.ts',
   '#3891: ADMIN branch narrowed to sameTenantConfirmed; the baselined OWNER point-read is byte-identical and the count is unchanged. Migrating it WIDENS the folder tree to shared-ACL members — separate PR'],
  // #3697/#3698 touched this file ONLY to fix `accessOptsFor`, which is itself a
  // correction IN THIS GUARD'S DIRECTION: the helper hand-built the
  // workspace-access options and DROPPED `tenantAdmin`, so the ~345 routes behind
  // `loadOwnedItem` / `listOwnedItems` / `listAllOwnedItems` refused a tenant
  // admin who did not personally CREATE the workspace — the #2941/#2942 defect
  // this ratchet exists for, reached through the shared helper rather than an
  // inline point read. It now delegates to `ambientAccessOptsFor`, and (after
  // review) applies the SAME principal match that helper does.
  //
  // NONE OF THE FOUR BASELINED OCCURRENCES IS IN THIS PR'S DIFF. That is
  // measured — re-run the detector's own predicate over this file and it names
  // the four sites — and it is stated by FUNCTION rather than by line number on
  // purpose: an earlier revision of this entry cited line numbers inside a
  // sentence claiming "measured, not assumed", and adding comments to the file
  // immediately falsified them. The functions do not move:
  //   mirrorGovernanceDoc    reads the workspace NAME/domain to label an AI
  //                          Search doc. Not an authorization decision at all;
  //                          the read is try/catch'd and falls back to the raw
  //                          workspace id. Shape-detector false positive.
  //   applyLabelInheritance  confirms an upstream SOURCE item's workspace is in
  //                          the caller's own partition before inheriting its
  //                          sensitivity label. Owner-only, and CONSERVATIVE: it
  //                          under-inherits for a shared or admin-reached
  //                          source. A governance-completeness gap, not an
  //                          access hole.
  //   createOwnedItem        this is the OWNER FAST PATH, and it already falls
  //                          through to the canonical ladder: the branch below
  //                          it re-resolves the workspace cross-partition and
  //                          authorizes with `authorizeWorkspace(session,
  //                          workspaceId)` (write-scoped).
  //   loadRecycledItem       MIGRATED by #4692 (operator decision 2026-09-24):
  //                          recycle-bin restore/purge now go through the same
  //                          canonical ladder as every other item verb, so this
  //                          is no longer one of the exempted shapes — see the
  //                          item-crud.ts baselined-count note below.
  //
  // The PR's edits (#3697/#3698 + #3753) were confined to `accessOptsFor` and the
  // five call sites that await it; none of them was one of the four above.
  //
  // #3753 ALSO touches this file, for a second reason that leaves the same four
  // sites alone: `resolveDomainName` (the data-product marketplace mirror's
  // domain DISPLAY-NAME lookup) inlined `c.item(`domains:${tenantId}`, tenantId)`
  // against `tenant-settings` — a different container, not `workspaces` — and so
  // read a per-user copy of the tenant domain list ever since #3282 re-keyed that
  // document. It now reads through `loadTenantDomains`. Re-measured with this
  // guard's OWN predicate against the current tree AS OF #3697/#3698 + #3753,
  // the four detected sites were at `mirrorGovernanceDoc`, `applyLabelInheritance`,
  // `createOwnedItem` and `loadRecycledItem`; #3753's hunks were the import line
  // plus `resolveDomainName`/`domainScopeFor`, and contained none of them.
  // `loadRecycledItem` is NO LONGER one of them — #4692 migrated it onto the
  // canonical ladder (see that function's docblock in item-crud.ts), so the
  // guard's own predicate now finds only THREE sites in this file; update the
  // count via `--update-baseline` rather than trust either number quoted above.
  ['apps/fiab-console/app/api/items/_lib/item-crud.ts',
   "#3697/#3698 + #3753 confined their diffs to helpers that are NOT the (then four, now three) baselined sites. mirrorGovernanceDoc is a name lookup, applyLabelInheritance fails closed, createOwnedItem already falls through to authorizeWorkspace. loadRecycledItem is RETRACTED from this exemption by #4692 (operator decision 2026-09-24): it now calls the canonical ladder like every other item verb, enforced by recycle-bin-verbs-authz.test.ts, not by this guard"],
  // REMOVED 2026-09-07 (#3941): `items/[type]/[id]/access-mode/route.ts`. The
  // deferral this entry recorded — "migrating it would WIDEN who can change an
  // item's data-access mode — separate PR" — is DONE. That route's `loadItem`
  // now calls `authorizeItemWorkspace` write-scoped, so there is nothing left to
  // exempt and the file is out of the baseline entirely.
  // #3823 tightened `resolveWorkspaceAccessByOid` STEP 6 (the tenant-admin
  // bypass), which granted `role:'Admin', canWrite:true` whenever the tid
  // comparison in step 4 decided nothing — i.e. whenever EITHER the workspace
  // doc or the caller session lacked a `tid`, both documented pre-rel-T11
  // states. That is a correction in THIS GUARD'S OWN DIRECTION (it narrows a
  // cross-tenant grant); it does not add an ownership decision.
  //
  // MIGRATING THIS FILE IS CIRCULAR, WHICH IS WHY IT NEEDS AN EXEMPTION RATHER
  // THAN A FIX. `workspace-guard.ts:169` — `authorizeWorkspace`, the canonical
  // ladder this guard names as the migration target — is itself implemented by
  // calling `resolveWorkspaceAccessByOid` in this file. There is no ladder above
  // this one to move to.
  //
  // THE SINGLE BASELINED OCCURRENCE IS NOT IN THIS PR'S DIFF — measured with
  // this guard's own two predicates against the current tree, not assumed. It is
  // the pair `await ws.item(workspaceId, oid).read<Workspace>()` +
  // `resource.tenantId === oid`: STEP 1, the OWNER FAST PATH, which the module
  // header documents as deliberate and which already falls through to the ACL
  // (step 5) and admin (step 6) resolution below it — the shape-detector hit is
  // the owner branch of the canonical ladder, not an owner-only guard. Stated by
  // FUNCTION and not by line number on purpose (the item-crud entry above records
  // why): it lives at the top of `resolveWorkspaceAccessByOid`, and this PR's
  // hunks are the module header, the `logSafe` import, the new
  // `WorkspaceAccessDenial`/`WorkspaceAccessDiagnostics` types, the `diag`
  // parameter, step 6's body, and the new `tenantUnconfirmedDenial` helper.
  ['apps/fiab-console/lib/auth/workspace-access.ts',
   '#3823: narrows the step-6 tenant-admin bypass (a correction in this guard’s direction). The baselined occurrence is step 1, the OWNER FAST PATH of the canonical ladder itself — and `authorizeWorkspace`, the prescribed migration target, is implemented by calling this very function, so there is nothing to migrate to.'],
  // REMOVED 2026-09-07 (#3941): `items/[type]/[id]/route.ts`. That entry deferred
  // the widening with "needs its own review and its own tests, not a drive-by";
  // #3941 IS that PR. GET/PATCH/DELETE now go through `authorizeItemWorkspace`
  // (read-scoped / write-scoped respectively), so the file carries no owner-only
  // point read and is out of the baseline.
  // 2026-09-07 · #3878/#4183: this PR touched the route for TWO things, neither
  // of which is an authorization decision — (a) the create response now reports
  // `ok:false, created:true` with a `gateId` when the Unity-Catalog → Synapse
  // pairing fails, instead of a silent config-doc-only `ok:true`, and (b) GET
  // and POST moved onto the `withSession` route-toolkit wrapper. `withSession`
  // (lib/api/route-toolkit.ts:89-100) runs the SAME `getSession()` + 401
  // prologue the hand-rolled handlers ran and adds a try/catch →
  // `apiServerError`; it is auth-neutral plus one restriction, and admits
  // nobody the old code refused.
  //
  // THE SINGLE BASELINED OCCURRENCE IS NOT IN THIS PR'S DIFF. Measured, not
  // assumed: of the 127 changed lines in this file (85 added / 42 removed in
  // `git diff --numstat origin/main...HEAD`), ZERO match either of this guard's
  // own two predicates (`POINT_READ_RE`, `OWNER_CMP_RE`). That zero is a LIVE
  // negative rather than a dead check — run both REs over the file as it stands
  // and they match exactly one line each, `:49` and `:50`, which is the
  // baselined pair itself. Stated by FUNCTION and not by line number for the
  // reason the item-crud entry above records: it is `loadWs`, the
  // `c.item(id, tenantId).read<Workspace>()` + `resource?.tenantId === tenantId`
  // pair, and the one hunk whose header names `loadWs` carries its closing two
  // lines as unchanged CONTEXT only.
  //
  // Migrating it WIDENS access, which is why this is an exemption and not a
  // fix. `loadWs` is called from GET `:88` and POST `:127`. The GET could take
  // `authorizeItemWorkspace(..., { allowReadRoles: true })`, but the POST could
  // not: it CREATES a mirrored-databricks item AND a paired
  // synapse-serverless-sql-pool item, so `authorizeWorkspace` would newly admit
  // tenant admins and shared-ACL write members to mount a Unity Catalog into a
  // workspace they did not create. Widening who may create a mirror is a real
  // access change needing its own review and its own tests — not a drive-by
  // inside a PR whose subject is the create response ENVELOPE. The current
  // check fails CLOSED, so deferring it leaks nothing.
  ['apps/fiab-console/app/api/items/mirrored-databricks/route.ts',
   '2026-09-07 · #3878/#4183: pairing-failure envelope + an auth-neutral withSession migration; loadWs’s baselined owner-only point read is untouched (0 of 127 changed lines match either detector predicate, and both predicates still match exactly 1 line each in the file — a live negative, not a dead check), and migrating it would WIDEN who may CREATE a mirror to admins + shared-ACL members — separate PR'],
  // #4692 touched this route's POST/DELETE handlers ONLY to thread `{ session: s }`
  // through to `restoreOwnedItem`/`purgeRecycledItem`, which now authorize via
  // `loadRecycledItem`'s canonical-ladder delegation (item-crud.ts). The
  // baselined owner-only occurrence is the GET handler's per-workspace list
  // filter (`ws.item(it.workspaceId, s.claims.oid).read()` + `resource.tenantId
  // === s.claims.oid`, cached per workspaceId) — a DIFFERENT, untouched surface.
  // #4692 decided only the restore/purge VERBS; widening what the recycle-bin
  // LIST shows is a separate question, not opened here.
  ['apps/fiab-console/app/api/onelake/recycle/route.ts',
   "#4692: POST/DELETE now thread `{ session }` to the canonical-ladder-backed restore/purge; the baselined occurrence is the GET list filter's owner-only cache, untouched — widening the LIST surface is a separate, undecided question"],
  // The model item functions of this file use resolveItemAccessByOid. The one
  // baselined occurrence is `loadModelItem`, which only the report routes call.
  ['apps/fiab-console/lib/azure/model-binding.ts',
   'the baselined occurrence is loadModelItem, the item lookup of the report routes; opening those to shared readers and editors is a separate change with its own tests'],
]);

/** Owner-partition point read: `.item(<x>, <oid-ish>)` on a workspaces handle. */
const POINT_READ_RE =
  /\.item\(\s*[A-Za-z0-9_.[\]]+\s*,\s*(?:[A-Za-z0-9_]*\.)*(?:claims\.oid|oid|tenantId|ownerOid)\s*\)/;
/** The "…and it's mine" comparison that makes the read an OWNERSHIP test. */
const OWNER_CMP_RE = /\.tenantId\s*[!=]==/;
/** The deleted helper, by name (identifier use, not prose). */
const ASSERT_OWNER_RE = /(?:^|[^\w.])assertOwner\s*[(=:]/;

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.next' || e.name === '__tests__') continue;
      walk(p, acc);
    } else if (/\.tsx?$/.test(e.name)) {
      acc.push(p);
    }
  }
  return acc;
}

/**
 * Strip comments so documentation of the deleted helper is not a hit.
 *
 * SHARED with check-route-toolkit.mjs via ./_code-only.mjs (#4467). This used to
 * be a local line-PREFIX filter (`trim().startsWith('//','*','/*')`), which is
 * wrong in BOTH directions and this guard's arms are INCLUDE arms, so both
 * directions land here:
 *   - a TRAILING comment mentioning `assertOwner(` survived the filter and was
 *     counted, inflating the ratchet on prose;
 *   - a genuine code line beginning with `*` (a continuation such as
 *     `  * factor;`) was DROPPED as if it were a comment, so a real hit on that
 *     line could not be seen.
 * The scanner preserves OFFSETS (comments become spaces, newlines kept), so the
 * per-line loop below stays aligned with the file it is reporting on.
 */
const current = {};
for (const abs of [...walk(path.join(APP_ROOT, 'app')), ...walk(path.join(APP_ROOT, 'lib'))]) {
  const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, '/');
  if (rel === SELF) continue;
  const raw = fs.readFileSync(abs, 'utf8');
  const code = codeOnly(raw);
  // `/\r?\n/`, not `'\n'`: codeOnly preserves offsets EXACTLY and does not
  // normalise line endings, and this working tree is CRLF — splitting on '\n'
  // alone would leave a trailing '\r' on every line.
  const lines = code.split(/\r?\n/);
  const usesWorkspaces = /workspacesContainer\s*\(/.test(code);
  const comparesOwner = OWNER_CMP_RE.test(code);
  let n = 0;
  for (const l of lines) {
    if (usesWorkspaces && comparesOwner && POINT_READ_RE.test(l)) n++;
    if (ASSERT_OWNER_RE.test(l)) n++;
  }
  if (n > 0) current[rel] = n;
}

process.exit(
  runRatchet({
    name: 'owner-only-workspace-guard',
    baselineFile: BASELINE_FILE,
    meta: {
      owner: 'CSA Loom platform / security',
      why:
        'An owner-only workspace point read answers "did you CREATE this workspace", ' +
        'not "may you ACCESS it" — it refuses tenant admins and shared-ACL members ' +
        '(#2941/#2942/#2947). Use authorizeWorkspace / authorizeItemWorkspace / ' +
        'resolveAdminWorkspace from lib/auth/workspace-guard.ts, read/write scoped.',
      unblock:
        'node scripts/ci/check-owner-only-workspace-guard.mjs --update-baseline ' +
        '(run in the blocked PR with a one-line justification)',
    },
    current,
    touched: {
      files: gitTouchedFiles({ cwd: REPO_ROOT }),
      exempt: TOUCH_EXEMPT,
      message: () =>
        'migrate this file to authorizeWorkspace / authorizeItemWorkspace / resolveAdminWorkspace ' +
        '(read-only handlers pass { allowReadRoles: true }; mutating handlers MUST NOT)',
    },
  }),
);
