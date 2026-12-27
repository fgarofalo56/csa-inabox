#!/usr/bin/env node
/**
 * GUARDRAIL: tid-boundary-chokepoint  (merge-blocker — issue #2703)
 * ---------------------------------------------------------------------------
 * ENFORCEMENT STATUS (#4358): this guard runs in the loom-guardrails lane, but
 * its `node:test` suites run under the `node:test suites (node 20)` context,
 * which is NOT one of the repo's required status contexts. The ratchets in
 * those suites are therefore ADVISORY: a red there is visible in the checks
 * list and does not by itself block a merge. Do not read a red there as a
 * blocked merge, nor a merge as proof the suite was green. Promoting the
 * context to required is a branch-protection decision held by the operator.
 *
 * RULE:
 *
 *   The cross-tenant boundary in `resolveWorkspaceAccessByOid` (step 4: the
 *   caller's Entra `tid` must match the workspace doc's `tid`) must be
 *   IMPOSSIBLE TO SKIP BY OMISSION. Concretely:
 *
 *     1. `resolveWorkspaceAccessByOid` and `listAccessibleWorkspaces` take a
 *        REQUIRED `WorkspaceAccessOpts` — no `= {}` default. A new call site
 *        that forgets the tenant must be a COMPILE ERROR.
 *     2. `WorkspaceAccessOpts` keeps both arms: `callerTid` (enforce) and the
 *        explicit `skipTidBoundary` + `skipTidBoundaryReason` opt-out.
 *     3. The boundary is evaluated from `effectiveCallerTid(...)` — explicit tid
 *        first, then the ambient request session for the SAME principal — and it
 *        runs BEFORE the ACL grant and the admin-open bypass, not after.
 *     4. `ambientCallerTid` only borrows a tid when the ambient session's `oid`
 *        equals the oid being resolved (no cross-principal attribution).
 *     5. Every call site passes the options argument.
 *     6. `skipTidBoundary` — the one way to switch the boundary off — is pinned
 *        to an allowlist here, WITH a reason, so a new bypass is a review.
 *     7. `listAllOwnedItems` (the Copilot `item_list` backing) still accepts a
 *        session, so it CAN enforce the boundary.
 *     8. (#3825) EVERY WORKSPACE AUTHORIZER DELEGATES THE ACCESS DECISION AND
 *        EVERY ALLOW IT MAKES IS THE DELEGATED VERDICT. The authorizer set is
 *        DERIVED from `lib/auth/**` rather than listed; an ALLOW is proved
 *        against the verdict by BOOLEAN IMPLICATION rather than by naming a
 *        token; and the two legitimate ALLOWs that precede a delegation are
 *        pinned by POSITION (their whole prologue text), not by their condition
 *        string. See section 8 for the mechanism and its measured limits.
 *     9. (round 5) THE DERIVATION ITSELF IS ASSERTED. Six named authorizers must
 *        still appear in the derived `checked:` set (section 8i,
 *        `REQUIRED_AUTHORIZERS`). Every finding of the round-5 review showed up
 *        first as that list quietly getting shorter while the guard printed OK,
 *        and no amount of checking matters over a population that silently
 *        shrank.
 *
 * WHY 8 EXISTS — THIS GUARD WAS MEASURED BLIND TO #3825, AND THAT IS RECORDED
 * RATHER THAN QUIETLY FIXED. Checks 1-7 verify that every call site SUPPLIES the
 * discriminant and that the comparison sits ahead of the ACL and admin steps.
 * None of them verifies that the BOUNDARY DECIDES. Proof, run against the tree
 * on 2026-08-20: with #3824's step-6 fix fully reverted to an unconditional
 * `if (opts.tenantAdmin) return { role:'Admin', canWrite:true }` — blob hash
 * moved 0398c3c -> 7ee89c1, and the #3823 spec went RED (5 of 17) — this guard
 * still printed "OK" and exited 0. A caller can therefore hand the resolver a
 * perfect `callerTid` and still be granted across tenants, and checks 1-7 see
 * nothing wrong, because from their point of view nothing IS wrong.
 *
 * #3825 was the same blindness one level up: `authorizeWorkspace` opened with
 * `if (isTenantAdmin(session)) return null;` — returning BEFORE any Cosmos read,
 * so it never called the resolver at all and there was no call site for this
 * guard to inspect. `resolveAdminWorkspace` did the same and then read the
 * workspace with an unfiltered cross-partition `SELECT *` (`loadWorkspaceAdmin`).
 *
 * WHY A GUARD AND NOT JUST TYPES:
 *   `tsc` enforces (1) and (5) today, and that is the primary mechanism — but a
 *   single `as any` at a call site, or someone re-adding `= {}` "to unbreak the
 *   build", silently restores the exact hole #2703 filed: a security control
 *   that does nothing when an optional input is absent, while still READING as
 *   enforced. Items (3), (4), (6) and (8) are not expressible in the type system
 *   at all. This turns each of those into a red build.
 *
 * ANTI-PATTERNS DELIBERATELY AVOIDED (learned from check-unity-audit-chokepoint's
 * three rewrites): comments and string literals are MASKED before any scan, so a
 * mention in a doc comment cannot satisfy a check; ordering assertions
 * brace-match the named function body rather than substring-testing the rest of
 * the file; and every exemption carries a reason and is reported when stale.
 *
 * ## PROVEN TO FAIL. Each of these was applied to the tree and the guard's exit
 * code recorded. A guard nobody has tried to defeat is a comment.
 *
 *   M1  `opts: WorkspaceAccessOpts = { callerTid: undefined }`      exit 1
 *   M2  `effectiveCallerTid` drops the `ambientCallerTid` fallback  exit 1
 *   M3  `ambientCallerTid` drops the `claims.oid !== oid` check     exit 1
 *   M4  `callerTid` made optional on the enforcing arm              exit 1
 *   M5  `listAllOwnedItems` loses its session parameter             exit 1
 *   M6  the tid comparison moved BELOW `resolveEffectiveRole`       exit 1
 *   M7  `await (resolveWorkspaceAccessByOid as any)(oid, ws)`       exit 1
 *   M8  an unpinned file passes `skipTidBoundary: true`             exit 1
 *   M10 `const f = resolveWorkspaceAccessByOid; f(oid, ws, …)`      exit 1
 *   M11 a plain 2-argument call (the original #2703 shape)          exit 1
 *   M9  NEGATIVE CONTROL — a comment mentioning skipTidBoundary     exit 0
 *   M12 (#3825) `authorizeWorkspace` re-adds the admin short-circuit exit 1
 *   M13 (#3825) `authorizeWorkspace` drops `tenantAdmin:` from opts  exit 1
 *   M14 (#3825) `resolveAdminWorkspace` restores `loadWorkspaceAdmin` exit 1
 *   M15 (#3825) `resolveAdminWorkspace` loses its isTenantAdmin gate exit 1
 *   M16 an itemType-scoped admin ALLOW in `authorizeItemWorkspace`   exit 1
 *   M17 the same, a different itemType and a `||` instead of `&&`    exit 1
 *   M18 an admin ALLOW conditioned on the METHOD, not the itemType   exit 1
 *   M19 an ALLOW that never names isTenantAdmin (an env-var oid)     exit 1
 *   M21 NEGATIVE CONTROL — the forbidden shape inside a comment      exit 0
 *
 * ROUND 3 (2026-08-21). M16-M19 hardened section 8 by SHAPE, and an independent
 * review then defeated the hardened version TEN more ways in one pass. Six of the
 * ten passed this guard; five passed the whole stack (guard + the 27-test #3825
 * spec + the 236-test wide suite) with a live cross-tenant ALLOW. Every one of
 * them reduces to the same structural defect: THE GUARD KEYED ON SHAPES IT COULD
 * NAME. Each is reproduced in this file's own terms below, and each now exits 1:
 *
 *   N1  `if (!denied || opts.itemType === 'lakehouse') return null;`   exit 1
 *       — round 2's 8e tested that the ALLOW's condition MENTIONED the delegated
 *         verdict. A disjunction mentions it and discards it. `resolverConsulted=1`
 *         was no help either: "consult, then throw the answer away" is invisible
 *         to a counter that only asks whether the chokepoint was entered.
 *   N2  an env-oid ALLOW ORed onto the real verdict test               exit 1
 *   N3  CONTROL — the flag bound to a local inside the authorizer      exit 1
 *   N4b the bypass hopped through a module-level helper, so the
 *       authorizer body never says `isTenantAdmin` at all              exit 1
 *   N5  a TERNARY ALLOW (`return <check> ? null : …`), invisible to a
 *       `/\breturn\s+null\b/` model of what an ALLOW looks like        exit 1
 *   N6a a NEW exported authorizer in this module, env-oid ALLOW        exit 1
 *   N6b CONTROL — same, naming isTenantAdmin                           exit 1
 *   N6c the same with `id` instead of `workspaceId` in the signature,
 *       which the old signature filter dropped on the floor            exit 1
 *   N7  the pinned pre-delegation ALLOW's CONDITION TEXT left intact
 *       and its INPUT forged one line above it                         exit 1
 *   N9  a SECOND `if (!workspaceId) return null;`, silently sharing
 *       the pinned `<fn>:<cond>` allowlist key                         exit 1
 *   N10 the literal #3825 defect in `authorizeWorkspaceList` — a third
 *       workspace authorizer the AUTHORIZERS table never named         exit 1
 *
 * AND TWO THIS FILE'S OWN AUTHOR INVENTED AGAINST THE ROUND-3 FIX, because a
 * guard that has only survived someone else's list has survived a list:
 *
 *   N11 a fail-OPEN `catch` around the delegation ("be resilient to a
 *       Cosmos blip") — the specs never make the delegate throw, so this
 *       one is the GUARD's alone to catch                              exit 1
 *   N12 a shadowing `const denied = null` in an inner block, with every
 *       ALLOW condition left byte-identical. It DEFEATED the round-3 fix
 *       as first written (guard exit 0, caught only by the new itemType
 *       sweep in the #3825 spec), because the implication test reasons
 *       about the verdict BY NAME and the name had been re-bound. The
 *       verdict binding must now be a single immutable `const`          exit 1
 *
 * ROUND 4 (2026-08-21). A second independent review returned five blockers, and
 * EVERY ONE OF THEM WAS A DEFECT IN THIS FILE rather than in the code it guards —
 * the shipped #3825 fix was sound and the live hole was closed, but the tripwire
 * over it was not watching. Each is reproduced here as a mutation with its
 * measured exit code BEFORE and AFTER the round-4 change. `R#a` is the control
 * that was already caught; `R#b` is the one that was not.
 *
 *   R1a `if (opts.allowReadRoles === undefined) return null;`
 *                                                     before 1   after 1
 *   R1b the SAME line, returning `access && null` — always falsy, so
 *       always ALLOW, and `allowReadRoles === undefined` is the DEFAULT:
 *       a total cross-tenant bypass of every write-scoped call site.
 *       `classifyValue` treated any value that MENTIONED the verdict as
 *       BEING the verdict, so 8d's implication test never ran on it
 *                                                     before 0   after 1
 *   R2  an in-gate `return access !== undefined;` — TRUE exactly when the
 *       delegate said no. 8e asked only whether the gate's region
 *       contained an ALLOW, using that same classifier, so its
 *       "narrowing gate" exemption was accidental rather than reasoned:
 *       `resolveAdminWorkspace` passed because the guard could not SEE
 *       the grant inside it. 8e now applies 8d's reachability test
 *                                                     before 0   after 1
 *   R3a an env-oid grant appended as `export async function`
 *                                                     before 1   after 1
 *   R3b the BYTE-IDENTICAL body as `export const f = async (…) => {…}`.
 *       The declaration-form filter ran BEFORE 8a's four independent
 *       triggers, so all four were dodged by a keyword
 *                                                     before 0   after 1
 *   R3c the same as a CONCISE arrow body (no `return` token at all)
 *                                                     before 0   after 1
 *   R3d the same behind a declared function TYPE (`const f: PickerFn =`),
 *       so the arrow declares no return type of its own
 *                                                     before 0   after 1
 *   R3e the same as `export const f = async function (…) {…}`
 *                                                     before 0   after 1
 *   R3f the same as an object-literal METHOD           before 0   after 1
 *   R3g the same as an anonymous `export default async function`
 *                                                     before 0   after 1
 *   R3h the 8h repo-wide variant: the admin-grants-alone shape in a
 *       workspace-scoped ARROW outside `lib/auth`      before 0   after 1
 *   R4  DELETING `item-access.ts`'s item-grant tid comparison outright.
 *       Its POST_DELEGATION_PINS reason said "removing that boundary … is
 *       a red build"; widening was caught, removing was not, because a
 *       non-single-return `if` block contributes nothing to a path
 *       condition and both pinned strings stayed byte-identical. That is
 *       an R7 violation inside the guard. The pin now carries a `region`
 *                                                     before 0   after 1
 *   R5  `ambientAccessOptsFor` returns `{ skipTidBoundary: true, … }`,
 *       switching the boundary off for the whole oid-only population
 *       (item-crud, pipeline-binding, cosmos-items). Section 6 exempted
 *       the entire chokepoint FILE, and the report then affirmatively
 *       printed `skipTidBoundary users: 0` over a live one. The exemption
 *       is now a RANGE — the type declaration and `effectiveCallerTid`
 *                                                     before 0   after 1
 *
 * AND TWO THIS FILE'S AUTHOR INVENTED AGAINST THE ROUND-4 FIX, because a fix that
 * has only survived the review's list has survived a list:
 *
 *   R6  the arrow declared UNEXPORTED and re-exported one line later by a
 *       separate `export { … }`, so the `export` keyword 8a keyed on never
 *       sits next to the declaration. It DEFEATED the round-4 fix as first
 *       written (guard exit 0 with a live env-oid grant); "exported" is now
 *       the union of both spellings   round-4-as-first-written 0   now 1
 *   R7' a post-delegation grant inside a `??` fallback,
 *       `return isTenantAdmin(s) ? (access ?? ({…})) : access;` — the
 *       fallback fires exactly when `access` is null, i.e. exactly when the
 *       delegate refused                              before 1   after 1
 *
 * The clean tree is exit 0 before and after, and M1/M3/M9/M11/M12/M14/M15/N1/N10/
 * N12/N21 keep the exit codes recorded above them.
 *
 * ROUND 5 (2026-08-21). A third independent review returned FOUR blockers and
 * three should-fixes, and — as in round 4 — every one was a defect in THIS FILE
 * rather than in the code it guards. THEY ALL HAD ONE SYMPTOM: the derived
 * `checked:` list quietly got SHORTER and the guard still printed OK. Nothing in
 * the guard noticed, which is why the most important thing this round adds is not
 * any of the four fixes but section 8i, a standing assertion that the six known
 * authorizers are still being checked. `S#a` is the control that was already
 * caught; `S#b` is the one that was not.
 *
 *   S1a an env-oid grant as the first line of `authorizeWorkspace`
 *                                                     before 1   after 1
 *   S1b THE SAME LINE, with one ORDINARY line above it:
 *       `if (/^https?:\/\//i.test(workspaceId)) return NextResponse.json(…);`
 *       — a line that already exists verbatim at `lib/azure/arm-client.ts:40`.
 *       `mask` had no regex-literal case, so `\/\/` read as a `//` COMMENT and
 *       the rest of the line was blanked, taking its `)` with it; round 4's
 *       `matchingClose` counts `(`, `[` and `{` in ONE counter, so it returned
 *       -1, `callableSpan` returned null and `authorizeWorkspace` VANISHED —
 *       "13 verdict-returning export(s) — 5 checked", the name simply absent
 *                                                     before 0   after 1
 *   S1c CONTROL — that regex line ALONE, no bypass    before 0   after 0
 *   S2  NOT A MUTATION, A FALSE DISCLOSURE: 8h claimed "17835 declarations
 *       before, 21050 after, with ZERO true drops". Re-measured by SET DIFF:
 *       17958/17943 before and 137 drops, not 2. Restated on 8h, with a
 *       committed tool that reproduces every number
 *                                                     (see scripts/ci/measure-tid-guard-decl-sets.mjs)
 *   S3a `export async function f(…): Promise<NextResponse | null>` with an
 *       env-oid grant                                 before 1   after 1
 *   S3b THE BYTE-IDENTICAL BODY with the return-type ANNOTATION DELETED. The
 *       derivation dropped any candidate whose `expandReturnType` failed
 *       `VERDICT_RETURN`, and an unannotated declaration yields `''` — dropped
 *       BEFORE all four independent triggers ran, exactly the mistake round 4
 *       fixed for the declaration FORM (R3b) left on the return TYPE
 *                                                     before 0   after 1
 *   S3c the same in `workspace-list-access.ts`, whose ALLOW is NON-null
 *                                                     before 0   after 1
 *   S4a `async function f(…) {…}` + `export default f;`
 *                                                     before 0   after 1
 *   S4b `const f = async (…) => {…}` + `export default f;` — the docblock said
 *       "exported is the union of BOTH spellings"; there were three
 *                                                     before 0   after 1
 *   S5a `export async function canListWorkspace(…): Promise<boolean>` with an
 *       env-oid `return true`, DELEGATING below it. A boolean verdict is an
 *       ordinary authorizer shape and was a TOTAL, undisclosed blind spot —
 *       the return type is now a TIER, never a filter
 *                                                     before 0   after 1
 *   S5b the same NOT delegating at all                before 0   after 1
 *   S6  `export const authorizeWorkspacePicker = withAudit(async (…) => {…})`
 *       — branch 2 required the arrow directly after `=`
 *                                                     before 0   after 1
 *   S7  the report printed an affirmative `skipTidBoundary users: 0` it could
 *       not establish. The count line now says what it counted. The SHAPE
 *       (`const K = 'skipTid' + 'Boundary'; { [K]: true }`) is still exit 0
 *       and still disclosed — see below            before 0   after 0 (disclosed)
 *   S8  NOT A MUTATION, A FALSE SENTENCE: 8h said "Inside `lib/auth/**`
 *       sections 8a-8e catch that variant structurally". S1b, S3b, S4a/b and
 *       S6 are ALL inside `lib/auth`, ALL re-derive admin from an env-var oid
 *       without the token, and ALL exited 0. Corrected on 8h.
 *
 * AND THE REGRESSION BATTERY THAT PROVES THE REST DID NOT MOVE. The 20-case
 * battery (5 expected-0, 15 expected-1) was run against the round-4 guard and the
 * round-5 guard on the same tree: round 4 scores 12/20, round 5 scores 20/20, and
 * the 12 round 4 already caught — CLEAN, M9, N21, S1c, S7, M11, M12, R1b, R2, N1,
 * N12, S1a — are unchanged. A fix that only moves the cases it was written for is
 * the one to distrust.
 *
 * STILL NOT COVERED, so it is not read as covered:
 *   - the opt-out named through a STRING (`const K = 'skipTid' + 'Boundary';
 *     return { [K]: true, … }`) is invisible to section 6, because string
 *     literals are masked before any scan — the same masking that makes M9/N21
 *     negative controls pass. MEASURED at exit 0. The count line no longer
 *     asserts otherwise. The specs are the backstop for that shape, not this file.
 *   - a TIER-2 authorizer (a readable, non-verdict return type — see 8a) that
 *     grants AFTER its delegation with a value that MENTIONS the verdict. 8d
 *     reasons about the verdict by name in the CONDITION, not in the value.
 *   - a wrapped arrow bound to a LOCAL rather than a module-level const, and the
 *     rest of the declaration-finder limits recorded on 8h.
 *
 * Usage: node scripts/ci/check-tid-boundary-chokepoint.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const CONSOLE_ROOT = 'apps/fiab-console';
const ACCESS_FILE = `${CONSOLE_ROOT}/lib/auth/workspace-access.ts`;
const GUARD_FILE = `${CONSOLE_ROOT}/lib/auth/workspace-guard.ts`;
const ITEM_CRUD_FILE = `${CONSOLE_ROOT}/app/api/items/_lib/item-crud.ts`;
const AUTHZ_DIR = `${CONSOLE_ROOT}/lib/auth`;
const SCAN_DIRS = [`${CONSOLE_ROOT}/app`, `${CONSOLE_ROOT}/lib`];

/** Functions whose options argument carries the tenant boundary. */
const GUARDED_CALLS = [
  // name                          minimum argument count (oid, …, opts)
  ['resolveWorkspaceAccessByOid', 3],
  ['listAccessibleWorkspaces', 2],
];

/**
 * Files permitted to use the `skipTidBoundary` opt-out, each with the reason a
 * reviewer can check against the file. EMPTY on purpose: no production call site
 * needs it today. Every caller either has the session (passes `callerTid`) or is
 * on-request (the resolver recovers the tid from the ambient session). Adding an
 * entry here is a security review, which is the point.
 */
const SKIP_ALLOWLIST = new Map([
  // ['lib/some/off-request-job.ts', 'reason a reviewer can verify against the file'],
]);

/** A mention of the tenant-admin flag. Declared here because the helpers use it. */
const ISADMIN = /\bisTenantAdmin\s*\(/;

/**
 * The functions an authorizer is permitted to DELEGATE its verdict to. This list
 * is the definition of "the decision has one implementation" — not a list of who
 * gets checked. WHO gets checked is derived (section 8, `deriveCandidates`).
 */
const CHOKEPOINTS = [
  'resolveWorkspaceAccessByOid',
  'authorizeWorkspace',
  'authorizeItemWorkspace',
  'resolveAdminWorkspace',
  'authorizeWorkspaceList',
];

/**
 * Return types that make an exported function a workspace/item AUTHORIZATION
 * VERDICT — i.e. something a route branches on to decide access. Deliberately
 * GENEROUS: a false positive costs one classified line in NON_AUTHORIZERS below,
 * a false negative costs a bypass nobody looks at (which is N6c, measured).
 */
const VERDICT_RETURN =
  /\bNextResponse\b|\bWorkspace[A-Za-z]*\b|\bItemAccess[A-Za-z]*\b|\bAccessRole\b|Resolution\b/;

/** A workspace/item identifier in a signature — the TIER-2 net only (see 8.0). */
const WORKSPACE_PARAM = /\bworkspace(Id|_id)?\b|\bitem(Id|Type|_id)?\b/i;

/**
 * THE DERIVED SET MUST STILL CONTAIN THESE. A standing assertion, and the single
 * most load-bearing thing in section 8.
 *
 * ROUND 5 EXISTS BECAUSE THE DERIVATION CAN GO BLIND WITHOUT SAYING SO. Every
 * finding in the round-5 review manifested the SAME way — the `checked:` list
 * quietly got shorter and the guard still printed OK:
 *
 *   - blocker 1: one ordinary line (`if (/^https?:\/\//i.test(workspaceId)) …`,
 *     which already exists verbatim at `lib/azure/arm-client.ts:40`) deleted
 *     `authorizeWorkspace` from the derivation. 6 checked -> 5, exit 0, with a
 *     live cross-tenant env-oid grant sitting in it.
 *   - blocker 3: deleting a return-type ANNOTATION dropped the candidate before
 *     any trigger ran.
 *   - blocker 4: `export default f;` was not read as an export at all.
 *
 * Each of those has now been fixed at its mechanism. This map is the check that
 * does not depend on having anticipated the mechanism: if any of these six stops
 * being CHECKED — whatever the reason, a masking bug, a parser regression, a
 * rename, a new keyword — the build goes RED and names it. A guard whose subject
 * can silently leave its own population is not watching
 * (`csa_loom_mutation_that_does_not_move_the_verdict`).
 *
 * REMOVING AN ENTRY IS A SECURITY REVIEW, not a maintenance chore: it asserts the
 * function genuinely no longer exists, not that the guard stopped seeing it.
 *
 * #3850 residual 3 — EACH ENTRY IS CONTENT-PINNED, because a `file:name` string
 * is not a function. Until this pin existed, 8i was satisfied by anything the
 * derivation happened to produce under that key: gut `authorizeWorkspace` down
 * to `return null;` in place and 8i still printed it as checked, because the
 * name it keys on had not moved. That is the same defect NON_AUTHORIZER_BODY_PINS
 * closed on the other list — a reason (or here, a requirement) that outlives the
 * body it was written about.
 *
 * `pin` is the 12-hex `functionBodyDigest` of the function as reviewed. A
 * MISMATCH IS NOT A FAILURE OF THE GUARD — it is the guard doing its job, and it
 * says: this authorizer's body changed, so re-read it against 8a-8e and only
 * then re-pin, in the same commit, and say so in the PR. There is no
 * `--update-pins` flag here either, for the reason stated on NON_AUTHORIZER_BODY_PINS.
 */
const REQUIRED_AUTHORIZERS = new Map([
  [
    'lib/auth/workspace-guard.ts:authorizeWorkspace',
    {
      pin: 'ab02a7a437d4',
      why:
        'the primary workspace authorizer — the function #3825 was filed against ' +
        '(`if (isTenantAdmin(session)) return null;` ahead of any Cosmos read).',
    },
  ],
  [
    'lib/auth/workspace-guard.ts:authorizeItemWorkspace',
    {
      pin: '738ece0217f4',
      why:
        'the item-scoped authorizer; it carries one of the two pinned pre-delegation ' +
        'ALLOWs (PROLOGUE_PINS), which is unverifiable if it is not being checked.',
    },
  ],
  [
    'lib/auth/workspace-guard.ts:requireWorkspace',
    {
      pin: 'a769903d2d6f',
      why:
        'the one-call route guard most API handlers use; it delegates to ' +
        '`authorizeWorkspace` and is the shape a route-level bypass would be written in.',
    },
  ],
  [
    'lib/auth/workspace-guard.ts:resolveAdminWorkspace',
    {
      pin: '92e0d3767854',
      why:
        'the admin-plane resolver — the second #3825 defect (`loadWorkspaceAdmin`, an ' +
        'unfiltered cross-partition `SELECT *`). It carries the other PROLOGUE_PINS ' +
        'entry and the only isTenantAdmin narrowing gate 8e admits.',
    },
  ],
  [
    'lib/auth/workspace-list-access.ts:authorizeWorkspaceList',
    {
      pin: '1b240ae7670a',
      why:
        'the LIST authorizer (N10) — a third workspace authorizer the round-2 table never ' +
        'named, which took the literal #3825 bypass at exit 0. It ALLOWs with a NON-NULL ' +
        'value, so it is also the module that proves both ALLOW conventions are modelled.',
    },
  ],
  [
    'lib/auth/item-access.ts:resolveItemAccessByOid',
    {
      pin: '6c394525b9be',
      why:
        'the item-access resolver, and the only holder of a POST_DELEGATION_PINS entry — ' +
        'the item-grant path whose own tid comparison R4 showed could be DELETED with the ' +
        'pin byte-identical.',
    },
  ],
  [
    'lib/auth/workspace-role.ts:resolveWorkspaceRole',
    {
      pin: 'd647d08f2485',
      why:
        'the FOURTH copy of the tenant decision, consolidated onto the resolver by #3840. It ' +
        'was a NON_AUTHORIZERS entry — an exemption whose own reason called it "a finding, ' +
        'not a clearance" — and it carried a private truthiness-guarded comparison in front ' +
        'of a route ladder that grants on `isTenantAdmin` alone. It now delegates and holds ' +
        'the second POST_DELEGATION_PINS entry (its `workspace-permissions` ACL). If it ' +
        'stops being checked, that pin is unverifiable and the exemption is silently back.',
    },
  ],
]);

/**
 * Derived candidates that are NOT authorizers, each with the reason a reviewer
 * can check against the file. A candidate absent from this map MUST delegate and
 * MUST justify every ALLOW against the delegated verdict — so a NEW function is
 * covered by DEFAULT and an exemption is a review. That polarity is the whole
 * point: the previous `AUTHORIZERS` table was opt-IN, and `authorizeWorkspaceList`
 * sat outside it taking the bare #3825 bypass at exit 0 (N10).
 *
 * #3850 — AN ENTRY HERE IS KEYED ON A NAME, AND A NAME IS NOT A FUNCTION. Every
 * other pin in this file is CONTENT-PINNED: PROLOGUE_PINS holds the normalised
 * prologue TEXT (because N7 forged an ALLOW's input while its condition string
 * stayed byte-identical), POST_DELEGATION_PINS holds the condition, and
 * TID_COMPARISON_PINS holds the expression. These 22 held nothing —
 * `grep -c 'createHash\|sha256\|contentHash'` over this file returned zero — so
 * `lib/auth/pat.ts:isPatSession`, exempted as "a one-line predicate on the
 * session shape … No workspace, no document, no access decision", could be
 * rewritten into a workspace authorizer under that same sentence and section 8
 * would `continue` past it on line one. That is the shape of every other defect
 * in this family: the reason stays true-sounding while the code underneath it
 * moves. {@link NON_AUTHORIZER_BODY_PINS} is the content half.
 */
const NON_AUTHORIZERS = new Map([
  [
    'lib/auth/workspace-access.ts:resolveWorkspaceAccessByOid',
    'THIS IS the chokepoint every authorizer delegates TO. Sections 1-4 govern it ' +
      '(required opts, both arms of the type, the tid comparison ahead of the ACL and ' +
      'the admin bypass); it cannot delegate to itself.',
  ],
  [
    'lib/auth/workspace-access.ts:readWorkspaceById',
    'a raw document read with no authorization decision in it — the resolver SUBJECTS ' +
      'its result to the tid comparison. Callers are checked by sections 5-6.',
  ],
  [
    'lib/auth/workspace-access.ts:listAccessibleWorkspaces',
    'a FILTERED LIST, not a per-workspace verdict. It takes the same required ' +
      '`WorkspaceAccessOpts` (section 1) and its call sites are checked by section 5.',
  ],
  [
    'lib/auth/workspace-access.ts:ambientAccessOptsFor',
    'builds the options an off-session caller passes DOWN; it decides nothing. Section ' +
      '3/4 govern how the tid inside those options is recovered.',
  ],
  [
    'lib/auth/workspace-denial.ts:workspaceDenialResponse',
    'RENDERS a refusal that the resolver already decided. Its `null` means "nothing to ' +
      'explain", not ALLOW — the caller falls through to its own 404. It reads only the ' +
      '`diag` out-channel and never touches a session, an oid or a tid.',
  ],
  [
    'lib/auth/feature-gate.ts:requireTenantAdmin',
    'the ORG-WIDE admin gate — no workspace and no item are in play, so there is no ' +
      'tenant to compare one against. This is the function section 8h has always named ' +
      'as the LEGITIMATE use of the isTenantAdmin-grants-alone shape. It is a candidate ' +
      'only because it lives in the module that DEFINES the flag.',
  ],
  [
    'lib/auth/fabric-workspace-target.ts:consoleFabricTarget',
    'reads two fields of a workspace document the route already authorized and loaded: ' +
      'which Fabric workspace it names, and whether a tenant admin approved that name. ' +
      'It takes no session, oid or tid.',
  ],
  [
    'lib/auth/fabric-workspace-target.ts:denyFabricTarget',
    'may the CONSOLE identity use an external Fabric workspace, a further DENY after the ' +
      'route has called authorizeWorkspace. Its `null` is not access to a Loom workspace; ' +
      'the only grant in it is requireTenantAdmin, the org-wide gate.',
  ],
  [
    'lib/auth/feature-gate.ts:enforceCapability',
    'gates an org-wide CAPABILITY (`capabilityId` + a role tier), not a workspace or an ' +
      'item. Nothing it returns carries a workspace document, so there is no tenant ' +
      'boundary for it to skip.',
  ],

  // ── TIER 2 (round 5) — a readable, non-verdict return type. These became
  //    candidates when the return type stopped being a pre-trigger FILTER (see
  //    8a). None of them is a workspace authorizer; each reason is about THAT
  //    function, so an entry cannot quietly clear a sibling.
  [
    'lib/auth/feature-gate.ts:isTenantAdmin',
    'THE DEFINITION OF THE FLAG ITSELF — it compares the session against ' +
      '`LOOM_TENANT_ADMIN_GROUP_ID` / `LOOM_TENANT_ADMIN_OID` and returns that comparison. ' +
      'It takes no workspace and reads no document, so there is no tenant to compare one ' +
      'against. Sections 8e and 8h govern where its RESULT may be used; this entry says ' +
      'only that computing it is not an access decision about a workspace.',
  ],
  [
    'lib/auth/feature-gate.ts:checkCapability',
    'the org-wide CAPABILITY check (`capabilityId` + a required `FeatureRole`) that ' +
      '`enforceCapability` wraps. Same reasoning as that entry: its `GateResult` carries no ' +
      'workspace document, so it has no tenant boundary to skip.',
  ],
  [
    'lib/auth/feature-catalog.ts:capabilityIdForItemType',
    'a pure STRING MAPPING — `itemType` -> `editor.<itemType>`, validated against the static ' +
      'capability catalog. It takes no session and no workspace and reads nothing; it is a ' +
      'candidate only because `itemType` matches the tier-2 signature net.',
  ],
  [
    'lib/auth/domain-role.ts:isTenantAdminTier',
    'a one-line re-export of `isTenantAdmin(session)` into the DOMAIN tier vocabulary. Same ' +
      'reasoning as that entry, and it likewise takes no workspace.',
  ],
  [
    'lib/auth/domain-role.ts:resolveDomainTier',
    'resolves the caller\'s tier WITHIN ONE DOMAIN (tenant-admin / domain-admin / ' +
      'domain-contributor / null) from Entra group membership. A domain is not a workspace ' +
      'and carries no `tid` to compare — the workspace-level decision still runs afterwards ' +
      'through `resolveWorkspaceAccessByOid`. Its own boundary is the domain document.',
  ],
  [
    'lib/auth/domain-role.ts:canAssignWorkspaceToDomain',
    'decides whether the caller may ATTACH a workspace to a domain, given a tier and a ' +
      '`callerIsWorkspaceAdmin` flag its CALLER computed. It never resolves workspace access ' +
      'itself — the flag it consumes is the delegated verdict, produced upstream.',
  ],
  [
    'lib/auth/domain-role.ts:administeredDomainIds',
    'returns the DOMAIN ids the caller administers, for filtering domain pickers. It maps ' +
      'over domain documents via `resolveDomainTier`; no workspace document is read and none ' +
      'is returned.',
  ],
  [
    'lib/auth/domain-role.ts:canAccessDlzPanes',
    'gates the ORG-WIDE DLZ panes (scale / cost / monitor) on being a tenant admin or the ' +
      'admin of at least one domain. The subject is the DLZ surface, not a workspace, so ' +
      'there is no workspace tenant for it to compare.',
  ],
  [
    'lib/auth/pat.ts:isPatSession',
    'a one-line predicate on the session shape (`!!session?.pat`) — is this request a ' +
      'personal access token rather than a human sign-in. No workspace, no document, no ' +
      'access decision.',
  ],
  [
    'lib/auth/pat.ts:patCannotMint',
    'the token-minting refusal: a PAT may never create or revoke tokens. It calls ' +
      '`isPatSession` and nothing else; the subject is the TOKEN endpoint, not a workspace.',
  ],
  [
    'lib/auth/pat.ts:patCanAdmin',
    'whether a PAT session may reach an ADMIN surface — `scope === "admin"` AND its creator ' +
      'is still a tenant admin. Org-wide, like `requireTenantAdmin`: no workspace is in play, ' +
      'and the workspace decision still runs separately when one is.',
  ],
  [
    'lib/auth/workspace-access.ts:multiUserAclEnabled',
    'the ACL KILL SWITCH — it reads `LOOM_MULTIUSER_ACL` and returns a boolean. It takes no ' +
      'arguments at all, so it can decide nothing about any particular workspace. The ' +
      'resolver consults it INSIDE the chokepoint, after the tid comparison.',
  ],
  [
    'lib/auth/workspace-access.ts:roleCanWrite',
    'a pure lookup of `AccessRole` in the static `WRITE_ROLES` set — "does this role name ' +
      'mean write". It takes a role, not a session and not a workspace, so the access ' +
      'decision that PRODUCED the role has already happened in the resolver.',
  ],
  [
    'lib/auth/workspace-role.ts:canEditWorkspaceConfig',
    'a pure predicate on an already-resolved `WorkspaceRole` (`admin` or `contributor`). Like ' +
      '`roleCanWrite` it consumes a verdict rather than making one; it takes no session and ' +
      'reads no document. The other export of that file, `resolveWorkspaceRole`, is NOT ' +
      'exempt — it delegates (#3840) and is checked, and is named in REQUIRED_AUTHORIZERS.',
  ],
  [
    'lib/auth/item-access.ts:itemGrantConfersWrite',
    'a pure predicate on an item grant\'s `permissionTypes` array — does it contain "Edit". ' +
      'It takes no session, no oid and no tid, and the grant it inspects was produced by ' +
      '`resolveItemGrant` inside `resolveItemAccessByOid`, whose own tenant boundary is ' +
      'pinned in POST_DELEGATION_PINS.',
  ],
]);

/**
 * THE CONTENT HALF OF EVERY {@link NON_AUTHORIZERS} EXEMPTION (#3850).
 *
 * `<key> -> <12 hex chars of sha256>` over the EXEMPTED FUNCTION'S OWN TEXT, so
 * an entry clears the function that was reviewed and not merely the NAME that was
 * reviewed. Rewriting an exempted body — adding a workspace read, an admin grant,
 * a cross-partition query — moves the digest and turns the build RED, which is
 * exactly what the reason strings above could never do on their own.
 *
 * WHAT GOES INTO THE DIGEST, and why each choice is the one that makes it mean
 * something:
 *   - the RAW function text from its declaration through the closing brace, so
 *     the PARAMETER LIST and the RETURN TYPE are in scope too (both of them
 *     change what section 8 does with the function, and 8a's tier/trigger
 *     selection reads both);
 *   - COMMENTS REMOVED. A docblock edit is not a behaviour change, and a pin
 *     that churns on prose is a pin people delete;
 *   - STRING LITERALS KEPT — this is the difference between `stripComments` here
 *     and `mask`, and it is deliberate. `multiUserAclEnabled` IS an env-var name
 *     (`LOOM_MULTIUSER_ACL`) and `isTenantAdmin` IS two of them; a mutation that
 *     only swaps a literal is invisible to every masked scan in this file, so the
 *     one pin that CAN see it should;
 *   - whitespace normalised, so a reflow or a prettier run does not churn it.
 *
 * REGENERATING ONE IS A SECURITY REVIEW, NOT A CHORE. The failure prints the
 * observed digest so it can be pasted, and that convenience is exactly the risk:
 * pasting it asserts you read the new body and it is still not an authorizer. If
 * you did not, do not paste it. There is deliberately NO `--update-pins` flag —
 * a baseline with a refresh button is a baseline that gets refreshed.
 *
 * COMPLETENESS IS ENFORCED IN BOTH DIRECTIONS below: a NON_AUTHORIZERS key with
 * no digest here is a red build (so the pin cannot be half-adopted), and a digest
 * with no exemption is a red build (so a stale one cannot sit here clearing a
 * function that was re-classified).
 */
const NON_AUTHORIZER_BODY_PINS = new Map([
  ['lib/auth/workspace-access.ts:resolveWorkspaceAccessByOid', '02d8dc48dbe9'],
  ['lib/auth/workspace-access.ts:readWorkspaceById', '6edbb8025c67'],
  ['lib/auth/workspace-access.ts:listAccessibleWorkspaces', '6b7f66ea5819'],
  ['lib/auth/workspace-access.ts:ambientAccessOptsFor', '2068414aa6c6'],
  ['lib/auth/workspace-denial.ts:workspaceDenialResponse', '174876032ce1'],
  // #4805 re-pinned these four: each body gained ONLY an early device-code
  // refusal (a least-privilege DENY for non-interactive sign-in, never a grant);
  // none reads a workspace document, so every reason above still holds.
  // requireTenantAdmin also carries #4788's optional `refusal` text override
  // (it rewords the 403 only), so its pin is the digest of the merged body.
  ['lib/auth/fabric-workspace-target.ts:consoleFabricTarget', 'beba1da3d0df'],
  ['lib/auth/fabric-workspace-target.ts:denyFabricTarget', '6ac8333cbff5'],
  ['lib/auth/feature-gate.ts:requireTenantAdmin', 'f4c06a6a9c09'],
  ['lib/auth/feature-gate.ts:enforceCapability', 'e9e7b6f8ad80'],
  ['lib/auth/feature-gate.ts:isTenantAdmin', '4284fea3226f'],
  ['lib/auth/feature-gate.ts:checkCapability', 'cc57f264b504'],
  ['lib/auth/feature-catalog.ts:capabilityIdForItemType', '5464653183fe'],
  ['lib/auth/domain-role.ts:isTenantAdminTier', 'c11fb15031ec'],
  ['lib/auth/domain-role.ts:resolveDomainTier', 'fc460f8a64d6'],
  ['lib/auth/domain-role.ts:canAssignWorkspaceToDomain', '71eb2254dcf2'],
  ['lib/auth/domain-role.ts:administeredDomainIds', 'e5b0c08c7e39'],
  ['lib/auth/domain-role.ts:canAccessDlzPanes', 'b5eb9dbacc67'],
  ['lib/auth/pat.ts:isPatSession', '5fae2dc8f9dc'],
  ['lib/auth/pat.ts:patCannotMint', '3cf77ee1555d'],
  ['lib/auth/pat.ts:patCanAdmin', 'fdbef8e554cd'],
  ['lib/auth/workspace-access.ts:multiUserAclEnabled', '41affeeb3c60'],
  ['lib/auth/workspace-access.ts:roleCanWrite', '401eaa352833'],
  ['lib/auth/workspace-role.ts:canEditWorkspaceConfig', '32d46f5427f6'],
  ['lib/auth/item-access.ts:itemGrantConfersWrite', 'ac7d95476d2b'],
]);

/**
 * Blank out COMMENTS ONLY, preserving byte offsets and newlines and leaving
 * string, template and regex literals fully intact.
 *
 * The sibling of {@link mask}, and the one place in this file that needs the
 * OTHER half of it. `mask` blanks comments AND literal interiors because every
 * scan built on it reasons about CODE STRUCTURE, where a literal is noise. A
 * content pin reasons about the whole function, where a literal is the payload —
 * an env-var name, a role id, a container name. The two share the regex-literal
 * detection (`startsRegexLiteral`) so a `//` inside `/^https?:\/\//` is not read
 * as a comment here either; that exact confusion is what silently dropped 136
 * declarations from round 4's finder.
 */
function stripComments(src) {
  const out = src.split('');
  const blank = (from, to) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === '//') {
      const end = src.indexOf('\n', i);
      blank(i, end === -1 ? src.length : end);
      i = end === -1 ? src.length : end;
    } else if (two === '/*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (src[i] === '"' || src[i] === "'" || src[i] === '`') {
      const q = src[i];
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) break;
        j += 1;
      }
      i = j + 1; // kept verbatim — this is the whole point of the function
    } else if (src[i] === '/' && startsRegexLiteral(out, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = -1;
      for (; j < src.length; j += 1) {
        const c = src[j];
        if (c === '\\') { j += 1; continue; }
        if (c === '\n') break;
        if (inClass) { if (c === ']') inClass = false; continue; }
        if (c === '[') { inClass = true; continue; }
        if (c === '/') { closed = j; break; }
      }
      if (closed === -1) { i += 1; continue; }
      i = closed + 1; // kept verbatim
    } else {
      i += 1;
    }
  }
  return out.join('');
}

/** The #3850 content pin for ONE function: 12 hex of sha256 over its
 *  comment-free, whitespace-normalised RAW text (declaration through `}`).
 *
 *  Used from BOTH directions — for a NON_AUTHORIZERS exemption (the body it was
 *  written about) and for a REQUIRED_AUTHORIZERS entry (the body 8i is asserting
 *  is still being checked). Same digest, same review obligation. */
function functionBodyDigest(rawSrc, fn) {
  const text = norm(stripComments(rawSrc.slice(fn.declAt, fn.bodyEnd)));
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * PRE-DELEGATION ALLOWS, pinned by POSITION rather than by condition text.
 *
 * The pinned value is the NORMALISED MASKED TEXT of the function's PROLOGUE —
 * everything from the opening brace through the end of the LAST ALLOW that
 * precedes the delegation. Pinning the whole prologue rather than the ALLOW's
 * condition string is the round-3 fix for two measured escapes:
 *
 *   N7 — the condition text `!workspaceId` was left byte-identical and its INPUT
 *        forged one line above it
 *        (`workspaceId = opts.itemType === 'x' ? '' : (await …) || '';`),
 *        producing a live cross-tenant ALLOW with `resolverConsulted = 0`;
 *   N9 — a SECOND `if (!workspaceId) return null;` elsewhere in the same
 *        function silently inherited the `<fn>:<cond>` allowlist key.
 *
 * A prologue pin answers both: N7 changes the pinned text, and N9 extends the
 * pinned region to the second ALLOW and so changes it too. The cost is stated
 * plainly — ANY edit inside these prologues fails this guard until re-pinned.
 * That is intended. These are the only two places in the console where an ALLOW
 * is permitted before the tenant decision has been made.
 */
const PROLOGUE_PINS = new Map([
  [
    'lib/auth/workspace-guard.ts:authorizeItemWorkspace',
    {
      text:
        '{ const workspaceId = (await workspaceIdOfItem(opts.itemId, opts.itemType)) || ' +
        "(opts.workspaceId || '').trim(); " +
        'if (!workspaceId && opts.powerBiId) return null;',
      reason:
        'the route id names NO item of that type anywhere in the estate, and the route says ' +
        'the id may be an object in Power BI, which it opens with the caller’s own account ' +
        '(any other route answers 404 on the next line), so there is no ' +
        "other tenant's resource to authorize. The lookup is a cross-partition query, not " +
        'an owner-scoped one, so an item belonging to a DIFFERENT tenant is still found ' +
        'and still reaches the delegation below. The pin covers the assignment that ' +
        'produces `workspaceId`, because the ALLOW is only sound while its input is the ' +
        'unforged result of that lookup (N7).',
    },
  ],
  [
    'lib/auth/workspace-guard.ts:resolveAdminWorkspace',
    {
      text:
        '{ const session = getSession(); if (!session) { return { resp: NextResponse.json({ ' +
        "ok: false, error: '                ' }, { status: 401 }) }; } const c = await " +
        'workspacesContainer(); try { const { resource } = await c.item(workspaceId, ' +
        'session.claims.oid).read<Workspace>(); if (resource && resource.tenantId === ' +
        "session.claims.oid) { return { session, ws: resource, via: '     ' };",
      reason:
        'the OWNER fast path: a partition point-read on the CALLER’s own partition, ' +
        'admitted only when the document that comes back records the caller as its ' +
        'creator. No other tenant’s document can be returned by that read, so there ' +
        'is no tenant to compare. The pin covers the read and the equality test, because ' +
        'the ALLOW is only sound while both are exactly this.',
    },
  ],
]);

/**
 * POST-DELEGATION ALLOWS that are not the delegated verdict, pinned by their
 * exact governing PATH CONDITION, their return text, AND — `region` — the whole
 * masked span between the delegation call and the ALLOW, with a reason. An
 * authorizer with a second, independent grant path (an item-level share, say) is
 * legitimate — but it must be enumerated here, and any change to the conditions
 * that lead to it, or to the checks that stand in front of it, re-opens the
 * review.
 *
 * `region` IS ROUND 4, and it exists because the pin below asserted a boundary it
 * did not check. Its reason read "removing that boundary … is a red build", and
 * WIDENING the conditions was indeed a red build — but REMOVING the tid
 * comparison outright was not: an `if` block whose consequent is more than a
 * single return contributes nothing to a path condition, so deleting
 * `item-access.ts` 175-178 left both `cond` and `ret` byte-identical and the
 * guard exited 0. A guard whose exemption states as fact something it never
 * established is the same defect `deploy-integrity.md` R7 names, one level up.
 *
 * The cost is the same one PROLOGUE_PINS accepts and states: ANY edit inside a
 * pinned region fails this guard until it is re-pinned. The guard prints the
 * observed region verbatim when it does not match, so re-pinning is a paste and
 * a re-review, never a guess.
 */
const POST_DELEGATION_PINS = new Map([
  [
    'lib/auth/item-access.ts:resolveItemAccessByOid',
    [
      {
        cond:
          '!(!item) && !(wsAccess) && !(!multiUserAclEnabled()) && !(!grant.matched) && ' +
          '!(!sameTenantConfirmed(tid, wsDoc?.tid))',
        ret: "{ item, role: grant.canWrite ? ' ' : ' ', via: ' ', canWrite: grant.canWrite, }",
        region:
          "; if (wsAccess) { return { item, role: wsAccess.role, via: wsAccess.via === ' ' ? ' ' : ' ', " +
          'canWrite: wsAccess.canWrite, }; } if (!multiUserAclEnabled()) return null; ' +
          'const grant = await resolveItemGrant(itemId, oid, groups); if (!grant.matched) return null; ' +
          'const wsDoc = await readWorkspaceById(item.workspaceId); ' +
          'if (!sameTenantConfirmed(tid, wsDoc?.tid)) return null; ' +
          "return { item, role: grant.canWrite ? ' ' : ' ', via: ' ', canWrite: grant.canWrite, };",
        reason:
          'the ITEM-LEVEL grant path (the F6 "Grant people access" share). It is reached ' +
          'only when the workspace resolver has already DENIED, so it cannot be the ' +
          'delegated verdict — it is a second grant with its own tenant boundary. #3840 ' +
          'CONSOLIDATED that boundary onto the shared `sameTenantConfirmed`, so the ' +
          'refusal immediately above this return is now POSITIVE: an absent tid on ' +
          'EITHER side (caller session or workspace doc) refuses, where the previous ' +
          '`wsDoc?.tid && wsDoc.tid !== tid` abstained and fell through to the grant. ' +
          'That is a NARROWING and was reviewed as one — see the #3840 note in ' +
          '`item-access.ts` and the estate backfill that precedes it. WHAT IS ACTUALLY ' +
          'ENFORCED, so the reason and the check agree: `cond` fails if the conditions ' +
          'that lead here are widened — it now carries the tenant term itself, so ' +
          'deleting the comparison changes `cond` and is red on its own; `ret` fails if ' +
          'the grant itself changes; and `region` — the span from the end of the ' +
          'delegation call to the end of this return — fails if the tid comparison, the ' +
          'kill switch, or the grant lookup between them is edited or DELETED. Removing ' +
          'that boundary is therefore a red build in fact, not only in this sentence, ' +
          'and now in two independent ways rather than one.',
      },
    ],
  ],
  [
    'lib/auth/workspace-role.ts:resolveWorkspaceRole',
    [
      {
        cond:
          '!(access) && !(!doc) && !(!sameTenantConfirmed(session.claims.tid, ' +
          '(doc as { tid?: string }).tid)) && !(!role)',
        ret: '{ workspace: doc, role }',
        region:
          '; if (access) return { workspace: access.workspace, role: await ' +
          'explicitRole(access.workspace, workspaceId, session) }; const doc = await ' +
          'readWorkspaceById(workspaceId); if (!doc) return { workspace: null, role: null }; ' +
          'if (!sameTenantConfirmed(session.claims.tid, (doc as { tid?: string }).tid)) ' +
          'return { workspace: null, role: null }; const role = await explicitRole(doc, ' +
          'workspaceId, session); if (!role) return { workspace: null, role: null }; ' +
          'return { workspace: doc, role };',
        reason:
          'the `workspace-permissions` ACL (#3840). It is a SECOND container, invisible to ' +
          '`resolveWorkspaceAccessByOid` (which reads `workspace-roles`), actively written by ' +
          '`/api/workspaces/[id]/permissions`, and a member added there holds no ' +
          "`workspace-roles` row — so delegating and STOPPING would have 404'd every one of " +
          'them, which is #3751 from the other side. It is reached only after the resolver ' +
          'REFUSED, so it cannot be the delegated verdict; it is a second grant with its own ' +
          'tenant boundary. WHAT IS ACTUALLY ENFORCED, so the reason and the check agree: ' +
          '`cond` fails if the conditions leading here are widened, `ret` fails if the grant ' +
          'changes, and `region` — the span from the end of the delegation call to the end of ' +
          'this return — fails if the `sameTenantConfirmed` POSITIVE match, the document read, ' +
          'or the explicit-grant requirement between them is edited or DELETED. That boundary ' +
          "is STRICTER than the resolver's step 4: an absent `tid` on either side refuses " +
          'here rather than falling through, which is the whole of #3840.',
      },
    ],
  ],
]);

const failures = [];
const fail = (msg) => failures.push(msg);
const norm = (s) => s.replace(/\s+/g, ' ').trim();

// ── source masking ──────────────────────────────────────────────────────────
/**
 * The keywords after which a `/` can only begin a REGEX LITERAL, never a
 * division.
 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case',
  'do', 'else', 'yield', 'await', 'throw',
]);

/**
 * The punctuation after which a `/` begins a REGEX LITERAL. This is an
 * ALLOWLIST, and it is deliberately tighter than the textbook heuristic, because
 * this codebase is 4103 files of TSX and the textbook version is wrong there.
 *
 * MEASURED, and the reason the allowlist exists: an earlier round-5 draft used
 * "anything that is not a value" — the usual rule — and `</div>` then read as a
 * regex opening after `<`, ran to the next `/` on the same line and blanked the
 * JSX between them. It DROPPED 188 declarations relative to round 4, i.e. it
 * introduced a bigger version of the very defect it was written to remove. `<`,
 * `>`, `{` and `}` are all excluded for that reason: `<Foo {...p} />` and
 * `</div></span>` are common and a division after any of them is not.
 *
 * The one exception is an ARROW: `=> /re/.test(x)` is ordinary, and `>` is only
 * admitted when the character before it is `=`.
 *
 * Excluding a case here costs a MISS (the regex body is left unmasked, which is
 * round 4's behaviour and no worse), never a false blanking. That asymmetry is
 * why the list errs tight.
 */
const REGEX_PRECEDING_PUNCT = new Set(
  ['(', ',', '=', ':', '[', '!', '&', '|', '?', ';', '+', '-', '*', '%', '^', '~'],
);

/**
 * Does the `/` at `at` begin a REGEX LITERAL, or is it a division operator (or
 * JSX)? Decided from the last significant character BEFORE it, read out of the
 * ALREADY-MASKED prefix — so a `/` inside a comment or a string cannot be
 * mistaken for the preceding token.
 */
function startsRegexLiteral(out, at) {
  let k = at - 1;
  while (k >= 0 && /\s/.test(out[k])) k -= 1;
  if (k < 0) return true; // start of file
  const p = out[k];
  if (p === '>') {
    let j = k - 1;
    while (j >= 0 && /\s/.test(out[j])) j -= 1;
    return j >= 0 && out[j] === '='; // an arrow `=>`, never a JSX tag close
  }
  if (/[\w$]/.test(p)) {
    let s = k;
    while (s >= 0 && /[\w$]/.test(out[s])) s -= 1;
    const word = out.slice(s + 1, k + 1).join('');
    if (/^\d/.test(word)) return false; // a numeric literal -> division
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return REGEX_PRECEDING_PUNCT.has(p);
}

/**
 * Blank out line comments, block comments, string/template literals AND THE BODY
 * OF REGEX LITERALS, preserving byte offsets (so index comparisons below stay
 * meaningful) and newlines (so line numbers stay right). A doc comment that says
 * "skipTidBoundary" must not look like a call site.
 *
 * REGEX LITERALS ARE ROUND 5, and they were a hole in every check downstream, not
 * a cosmetic one. `mask` had no regex case, so the `\/\/` inside
 *
 *     if (/^https?:\/\//i.test(workspaceId)) return NextResponse.json(…);
 *
 * — a line that already exists verbatim at `lib/azure/arm-client.ts:40` — read as
 * a `//` LINE COMMENT and the rest of the line was blanked, taking its closing
 * parens with it. MEASURED: adding an env-oid cross-tenant grant to
 * `authorizeWorkspace` exits 1; adding that ONE ORDINARY LINE above it exited 0,
 * and `authorizeWorkspace` was simply ABSENT from the derived `checked:` list.
 * The same mechanism accounts for 136 of the 137 declarations round 4's finder
 * change silently DROPPED while its net total went up (see 8h).
 *
 * A regex's DELIMITERS are kept and its interior blanked, exactly as for a string
 * — so `/[{]/`, `/'/` and `/\)/ ` can no longer unbalance a brace counter, open a
 * phantom string, or eat a closing paren.
 */
function mask(src) {
  const out = src.split('');
  let i = 0;
  const blank = (from, to) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (two === '//') {
      // Always a comment: an EMPTY regex literal is not legal JS (it is spelled
      // `/(?:)/`), so `//` can never open one.
      const end = src.indexOf('\n', i);
      blank(i, end === -1 ? src.length : end);
      i = end === -1 ? src.length : end;
    } else if (two === '/*') {
      // Likewise always a comment: `*` is a quantifier with nothing to repeat.
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (src[i] === '"' || src[i] === "'" || src[i] === '`') {
      const q = src[i];
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === q) break;
        j += 1;
      }
      blank(i + 1, j);
      i = j + 1;
    } else if (src[i] === '/' && startsRegexLiteral(out, i)) {
      let j = i + 1;
      let inClass = false;
      let closed = -1;
      for (; j < src.length; j += 1) {
        const c = src[j];
        if (c === '\\') { j += 1; continue; }
        if (c === '\n') break;               // unterminated -> not a regex after all
        if (inClass) { if (c === ']') inClass = false; continue; }
        if (c === '[') { inClass = true; continue; }
        if (c === '/') { closed = j; break; }
      }
      if (closed === -1) { i += 1; continue; } // division, or a syntax error
      blank(i + 1, closed);
      i = closed + 1;                          // the flags are ordinary word chars
    } else {
      i += 1;
    }
  }
  return out.join('');
}

/**
 * NOTATION IS NOT MEANING: `X['name']` IS REWRITTEN TO `X.name` (#4006 round 2).
 *
 * WHAT WAS MEASURED, on the real tree, as two files differing in ONE character
 * class. Same route, same function, same grant:
 *
 *     if (session.claims.oid === process.env.LOOM_TENANT_ADMIN_OID) return null;    -> exit 1
 *     if (session.claims.oid === process.env['LOOM_TENANT_ADMIN_OID']) return null; -> exit 0
 *
 * THE CAUSE IS STRUCTURAL, NOT A MISSING ALTERNATIVE, and that is why the answer
 * is not "also match the bracket spelling". Every detector in this file runs on
 * {@link mask}ed source, and masking BLANKS STRING CONTENTS — that is what makes
 * the M9/N21 negative controls pass, and it is not negotiable. So the moment a
 * property name is written between quotes it stops existing for every scan in
 * this file at once. `process.env['LOOM_TENANT_ADMIN_OID']` is only the instance
 * that was measured; `gate['isTenantAdmin'](s)` is the same erasure one receiver
 * over, and so is any name a future section keys on. The report line above
 * `skipTidBoundary` already conceded the class in prose ("a key reached through a
 * computed string … is invisible to a scan that runs on MASKED source") without
 * ever closing it.
 *
 * SO THE FIX IS APPLIED ONCE, AT THE READ, ABOVE EVERY DETECTOR — see
 * {@link readSource}. A member access whose key is a STATIC string literal is
 * exactly the dot access; normalising the two into one form means no section of
 * this guard can be keyed to notation, including sections written later that
 * never heard of this bug.
 *
 * THE REWRITE IS LENGTH-PRESERVING, and that is load-bearing rather than tidy:
 * `functionSpan`, `importRanges`, `braceRegions`, `pathCondition` and the line
 * numbers in every failure message are all OFFSETS into this text. `['NAME']`
 * (n+4 chars) becomes `.NAME` plus (n+4)-(n+1) spaces, so every index downstream
 * still points where it did. Trailing space inside an expression is inert JS.
 *
 * IT RUNS OVER CODE POSITIONS ONLY. The bracket, both quotes and the closing
 * bracket are located through the MASK — `mask` preserves string DELIMITERS and
 * blanks only the interior — so a `[` inside a comment or inside another string
 * cannot trigger a rewrite, while the key itself is read from RAW text, which is
 * the only place it still exists. An ARRAY LITERAL `['a', 'b']` is excluded by
 * the same test that makes this a member access: the `[` must follow an
 * identifier, `)` or `]`.
 *
 * WHAT IS DELIBERATELY NOT REWRITTEN, named rather than rounded to zero: a key
 * that is not identifier-shaped (`x['a-b']` has no dot form), and a key that is
 * COMPUTED (`x[K]`, `x['a' + 'b']`). The first is inert here. The second is a
 * different class — a value known only at runtime — and it is handled where
 * values are, not here: {@link adminVerdictBindings} resolves a local bound to a
 * string literal naming an admin env var, so `const K = 'LOOM_TENANT_ADMIN_OID';
 * process.env[K]` is seen. A key assembled by concatenation stays outside both,
 * and the specs are the backstop for it.
 *
 * MEASURED BLAST RADIUS on this tree: 1216 static-string member accesses are
 * rewritten across 4199 scanned modules, and the guard's ENTIRE report is
 * byte-identical before and after — so the normalisation adds detections without
 * moving a single existing verdict.
 */
function desugarStaticKeys(raw) {
  const masked = mask(raw);
  const out = raw.split('');
  const ident = /^[A-Za-z_$][\w$]*$/;
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] !== '[') continue;
    // A MEMBER access, not an array literal: the receiver must end the token.
    let p = i - 1;
    while (p >= 0 && /\s/.test(masked[p])) p -= 1;
    if (p < 0 || !/[\w$)\]]/.test(masked[p])) continue;
    let q = i + 1;
    while (q < masked.length && /\s/.test(masked[q])) q += 1;
    const quote = masked[q];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    // `mask` keeps the delimiters, so the CLOSING quote is findable in the mask
    // even though everything between them was blanked.
    let r = q + 1;
    while (r < masked.length && masked[r] !== quote) r += 1;
    if (r >= masked.length) continue;
    let s = r + 1;
    while (s < masked.length && /\s/.test(masked[s])) s += 1;
    if (masked[s] !== ']') continue;
    const key = raw.slice(q + 1, r);
    if (!ident.test(key)) continue;
    const span = s - i + 1;
    const replacement = `.${key}`;
    if (replacement.length > span) continue; // cannot rewrite without moving offsets
    for (let k = 0; k < span; k += 1) {
      out[i + k] = k < replacement.length ? replacement[k] : ' ';
    }
    i = s;
  }
  return out.join('');
}

/**
 * THE ONLY WAY THIS GUARD READS SOURCE. Every `readFileSync` of a scanned module
 * goes through here, so {@link desugarStaticKeys}'s normalisation sits ABOVE the
 * detectors rather than beside them — a section added later inherits it without
 * knowing it exists, which is the property a per-detector fix would not have.
 *
 * MEMOISED PER PROCESS (#5529). The sections walk overlapping file sets, so one
 * run made 22,673 calls over 4,513 distinct files, and read + desugar was ~31s
 * of a ~34s profile. This guard never writes the tree, so a file's text cannot
 * change within a run, and the result is a string (immutable) — caching it
 * changes no verdict. The self-test mutates files BETWEEN runs, each of which is
 * a fresh `node` process with an empty cache.
 */
const SOURCE_CACHE = new Map();
function readSource(file) {
  let src = SOURCE_CACHE.get(file);
  if (src === undefined) {
    src = desugarStaticKeys(readFileSync(file, 'utf8'));
    SOURCE_CACHE.set(file, src);
  }
  return src;
}

/**
 * Brace-match a named function's body. Returns the masked body text, or null
 * when the function is absent (which the caller reports as a failure — a
 * renamed chokepoint must not silently pass).
 *
 * THE PARAMETER LIST IS SKIPPED EXPLICITLY, and that is load-bearing. This used
 * to take `indexOf('{', decl.index)` as the body brace, which is the FIRST brace
 * after the name — so a parameter carrying an inline object type
 * (`opts: { allowReadRoles?: boolean } = {}`, the exact signature of
 * `authorizeWorkspace`) made the "body" the type literal, one line long, and
 * every assertion over it either vacuous or wrong.
 */
function functionSpan(masked, name) {
  const decl = new RegExp(`function\\s+${name}\\s*[(<]`).exec(masked);
  if (!decl) return null;
  const paren = masked.indexOf('(', decl.index);
  if (paren === -1) return null;
  // 1) Balance the parameter list.
  let d = 0;
  let afterParams = -1;
  for (let i = paren; i < masked.length; i++) {
    if (masked[i] === '(') d += 1;
    else if (masked[i] === ')') {
      d -= 1;
      if (d === 0) { afterParams = i + 1; break; }
    }
  }
  if (afterParams === -1) return null;
  // 2) The body brace is the first `{` past the return-type annotation — i.e.
  //    the first one at angle-bracket depth ZERO, so `Promise<{ a: string }>`
  //    is not mistaken for it either.
  let ang = 0;
  let open = -1;
  for (let i = afterParams; i < masked.length; i++) {
    const c = masked[i];
    if (c === '<') ang += 1;
    else if (c === '>') { if (ang > 0) ang -= 1; }
    else if (c === '{' && ang === 0) { open = i; break; }
  }
  if (open === -1) return null;
  // 3) Balance the body.
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return {
          declAt: decl.index,
          params: masked.slice(paren + 1, afterParams - 1),
          returnType: masked.slice(afterParams, open).replace(/^\s*:\s*/, '').trim(),
          bodyStart: open,
          bodyEnd: i + 1,
          body: masked.slice(open, i + 1),
        };
      }
    }
  }
  return null;
}

function functionBody(masked, name) {
  const s = functionSpan(masked, name);
  return s ? s.body : null;
}

/** The masked parameter list of a named function (between its outer parens). */
function signature(masked, name) {
  const s = functionSpan(masked, name);
  return s ? s.params : null;
}

/** Count TOP-LEVEL arguments of the call starting at `openParen`. */
function argCount(masked, openParen) {
  let depth = 0;
  let args = 0;
  let sawContent = false;
  for (let i = openParen; i < masked.length; i++) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') { depth += 1; continue; }
    if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return sawContent ? args + 1 : 0;
      continue;
    }
    if (depth === 1) {
      if (c === ',') { args += 1; continue; }
      if (!/\s/.test(c)) sawContent = true;
    }
  }
  return -1; // unbalanced
}

/** `[start, end)` of the balanced argument list of every `name(` call. */
function callArgSpans(masked, name) {
  const out = [];
  const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(masked)) !== null) {
    const open = masked.indexOf('(', m.index);
    let depth = 0;
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === '(') depth += 1;
      else if (masked[i] === ')') {
        depth -= 1;
        if (depth === 0) { out.push([open, i + 1, m.index]); break; }
      }
    }
  }
  return out;
}

function callArgSpan(masked, name) {
  const all = callArgSpans(masked, name);
  return all.length > 0 ? [all[0][0], all[0][1]] : null;
}

/** Every index at which `re` matches, on already-masked source. */
function indicesOf(masked, re) {
  const out = [];
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  let m;
  while ((m = g.exec(masked)) !== null) out.push(m.index);
  return out;
}

/**
 * `[start, end)` of a `type X = …;` declaration. Stops at the first semicolon at
 * brace depth ZERO — the members inside the union arms are semicolon-separated
 * too, so a naive indexOf(';') truncates the declaration after its first field
 * and makes the arm assertions below silently vacuous.
 */
function typeDeclarationSpan(masked, name) {
  const decl = new RegExp(`type\\s+${name}\\s*=`).exec(masked);
  if (!decl) return null;
  let depth = 0;
  for (let i = decl.index; i < masked.length; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth += 1;
    else if (c === '}' || c === ')' || c === ']') depth -= 1;
    else if (c === ';' && depth === 0) return [decl.index, i];
  }
  return [decl.index, masked.length];
}

/** The text of a `type X = …;` declaration. */
function typeDeclaration(masked, name) {
  const s = typeDeclarationSpan(masked, name);
  return s ? masked.slice(s[0], s[1]) : null;
}

/**
 * Ranges covered by `import …;` / `export … from '…';` statements, so a symbol
 * mentioned in an import list is not mistaken for a reference.
 */
function importRanges(masked) {
  const ranges = [];
  const re = /\b(?:import|export)\s+[^;()]*?;/g;
  let m;
  while ((m = re.exec(masked)) !== null) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

/**
 * EVERY MODULE EXTENSION NEXT.JS WILL EXECUTE, not just the two this guard used
 * to open (#4008).
 *
 * The walk filter was `/\.tsx?$/`, and that is an UNSTATED PRECONDITION on the
 * central claim this file prints — "the tenant boundary is required at every
 * call site" was only ever true of `.ts` and `.tsx`. Next.js routes a `route.js`
 * perfectly happily, so an admin grant, a workspace resolver or a tid comparison
 * written in a `.js` file was not merely unjudged, it was never READ. Measured
 * on the tree that ships this change: a `.js` route carrying the #3855 bypass
 * verbatim exits 0 with `OK` printed over it.
 *
 * POPULATION, stated rather than assumed. `.js` / `.jsx` under `app/` or `lib/`:
 * ZERO, so the finding is LATENT — nothing was unwatched at the moment it was
 * filed, and the value of closing it is that a file added tomorrow cannot be
 * invisible. `.mjs` / `.d.mts`: SEVEN, four of them under `__tests__` (already
 * skipped by directory) and three real modules under `lib/lsp/` — so the
 * widening does admit live files, which #4008's own count (four `.mjs`, none
 * admitted) no longer described by the time it was fixed.
 *
 * `[cm]?` covers `.cjs` / `.mjs` / `.cts` / `.mts`; the `.d.mts` declaration
 * file rides along for the same reason `.d.ts` always has — it is inert, and
 * excluding it would be a second extension list to keep in step with this one.
 *
 * The test/spec exclusion is derived from the SAME extension alternation, so the
 * two cannot drift: widening one without the other would leave `foo.test.js`
 * admitted as production source.
 */
const SOURCE_EXT = '[cm]?[jt]sx?';
const SOURCE_FILE = new RegExp(`\\.${SOURCE_EXT}$`);
const TEST_FILE = new RegExp(`\\.(?:test|spec)\\.${SOURCE_EXT}$`);

/** Is this directory entry a module the guard must open? */
function isScannableSource(entry) {
  return SOURCE_FILE.test(entry) && !TEST_FILE.test(entry);
}

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (entry === 'node_modules' || entry === '__tests__' || entry === '.next') continue;
      walk(p, acc);
    } else if (isScannableSource(entry)) {
      acc.push(p.replaceAll('\\', '/'));
    }
  }
  return acc;
}

// ── 0 EMBEDDED CONTROL — the walk filter admits every executable extension ───
//
// WHY A PROBE AND NOT JUST THE WIDER REGEX. There are ZERO `.js`/`.jsx` files
// under `app/` or `lib/` today, so the tree scan's counts are IDENTICAL before
// and after the widening — which means the tree proves nothing about it, and a
// revert to `/\.tsx?$/` would leave every number in this guard's output
// unchanged. That is the zero-population shape exactly: the repair is
// unobservable from the outside, so it needs a control whose verdict MOVES.
//
// Each row runs the REAL predicate the walk calls. Narrowing `SOURCE_EXT` back
// to `tsx?` turns the four `[cm]?[jt]s` rows RED; dropping the test/spec
// exclusion turns the four `REJECT` test rows RED; widening it to everything
// turns the `.css`/`.json`/`.md` rows RED. All three directions are pinned,
// because a filter is as wrong when it admits too much as when it admits too
// little.
const SOURCE_FILTER_PROBES = [
  ['route.ts', true], ['page.tsx', true],
  ['route.js', true], ['page.jsx', true],
  ['bridge.mjs', true], ['legacy.cjs', true],
  ['client.mts', true], ['client.cts', true],
  ['types.d.ts', true], ['bridge.d.mts', true],
  ['route.test.ts', false], ['route.spec.tsx', false],
  ['route.test.js', false], ['bridge.spec.mjs', false],
  ['styles.css', false], ['tsconfig.json', false], ['README.md', false],
  ['route.tsx.bak', false], ['jsonify', false],
];
let sourceFilterProbesPassed = 0;
for (const [entry, admitted] of SOURCE_FILTER_PROBES) {
  if (isScannableSource(entry) === admitted) { sourceFilterProbesPassed += 1; continue; }
  fail(
    `0 EMBEDDED CONTROL — the walk filter ${admitted ? 'must ADMIT' : 'must REJECT'} \`${entry}\` ` +
      `and it does not. The guard's whole population comes from this predicate, so a narrowed ` +
      'filter is not a smaller report — it is the same report, printed over files nobody opened ' +
      '(#4008). Fix the filter, never the probe.',
  );
}

// ── 1..4: the chokepoint module itself ──────────────────────────────────────
const accessSrc = readSource(ACCESS_FILE);
const access = mask(accessSrc);

if (!/export\s+type\s+WorkspaceAccessOpts\s*=/.test(access)) {
  fail(`${ACCESS_FILE}: WorkspaceAccessOpts is gone — the options type IS the compiler enforcement.`);
} else {
  const arms = typeDeclaration(access, 'WorkspaceAccessOpts') ?? '';
  if (!/callerTid\s*:\s*string\s*\|\s*undefined/.test(arms)) {
    fail(`${ACCESS_FILE}: WorkspaceAccessOpts lost its REQUIRED \`callerTid\` arm.`);
  }
  if (/callerTid\s*\?\s*:/.test(arms.split('|')[1] ?? arms)) {
    fail(`${ACCESS_FILE}: \`callerTid\` became OPTIONAL on the enforcing arm — omitting it is then legal again, which is #2703.`);
  }
  if (!/skipTidBoundary\s*:\s*true/.test(arms) || !/skipTidBoundaryReason\s*:\s*string/.test(arms)) {
    fail(`${ACCESS_FILE}: the opt-out arm must be \`skipTidBoundary: true\` WITH \`skipTidBoundaryReason: string\` — a bypass has to state its reason.`);
  }
}

for (const fn of ['resolveWorkspaceAccessByOid', 'listAccessibleWorkspaces']) {
  const sig = signature(access, fn);
  if (sig === null) { fail(`${ACCESS_FILE}: ${fn} not found — the guard is pointed at the wrong symbol.`); continue; }
  if (!/opts\s*:\s*WorkspaceAccessOpts/.test(sig)) {
    fail(`${ACCESS_FILE}: ${fn} must take \`opts: WorkspaceAccessOpts\`.`);
  }
  if (/opts\s*:\s*WorkspaceAccessOpts\s*=/.test(sig)) {
    fail(`${ACCESS_FILE}: ${fn} gave \`opts\` a DEFAULT. That restores #2703 exactly: omitting the argument silently switches the tenant boundary off.`);
  }
}

/**
 * WHERE THE RESOLVER MAKES THE TENANT DECISION — by either sanctioned spelling.
 *
 * ── #3900 CROSS-LANE: THIS WAS KEYED TO THE UNSAFE PATTERN ──────────────────
 *
 * It read, hard-coded:
 *
 *     const compareAt = resolverBody.search(/wsDoc\.tid\s*!==\s*callerTid/);
 *
 * i.e. it required the resolver to carry the TRUTHINESS-GUARDED comparison —
 * the exact shape this whole guard exists to delete. Consolidating step 4 onto
 * `sameTenantConfirmed` therefore made sections 1-4 report "the boundary is
 * gone" and exit 1: THE GUARD GOES RED BECAUSE THE CODE GOT SAFER. That is the
 * `csa_loom_guard_keyed_to_the_unsafe_pattern` shape, one level up, inside the
 * guard that polices it — and it blocks #3900.
 *
 * Isolated by measurement rather than reasoning (reported by #3900, re-run
 * here): clean `main` RC=0 · consolidating `:490` alone RC=0 (section 10's SF3
 * arm blesses it correctly) · consolidating `:335` RC=1, with ONLY this regex
 * firing.
 *
 * IT IS NOT WIDENED, IT IS RE-KEYED — AND IT IS STRICTER THAN WHAT IT REPLACES.
 * A regex that accepts both spellings and asks nothing else would be a guard
 * that has stopped discriminating. The old one asserted PRESENCE and position:
 * `void (wsDoc.tid !== callerTid);` satisfied it, and so would
 * `void sameTenantConfirmed(a, b);`. This one additionally requires the
 * comparison to be in a REFUSING position — so a decision whose ANSWER IS
 * DISCARDED no longer counts. Both arms are pinned by the embedded control
 * below, in both directions.
 *
 * ── ROUND 3, #3900 CROSS-LANE AGAIN: THE FIRST RE-KEY WAS KEYED TO DISTANCE ──
 *
 * "In a refusing position" was first spelled as a PROXIMITY WINDOW:
 *
 *     /(?:wsDoc\.tid !== callerTid|sameTenantConfirmed\()[\s\S]{0,80}?return null/
 *
 * — the refusal had to be within 80 characters of the comparison. #3900 ran
 * that version against its own tree and got RC=1 with the message asserting the
 * verdict was "DISCARDED". It was not. MEASURED here on #3900's blob, over the
 * same masked body this section reads: the comparison is at body offset 2741 and
 * the nearest `return null` is at +2007 chars / +34 lines — the window was ~25x
 * too small — and that refusal is UNCONDITIONAL, a top-level statement of the
 * block the comparison controls, sitting after a 1.3KB comment and a nested
 * `if (cause)` diagnostic. So the guard failed CORRECT code, and (R7) its
 * message stated a cause it had not established: it had measured DISTANCE and
 * reported DISCARD.
 *
 * A character budget is the wrong property twice over. It fails any refusal a
 * reviewer chose to explain, and it is not even stable across checkouts: this
 * repo is `core.autocrlf=true`, so the identical source measures ~34 characters
 * LONGER on a Windows working tree than in CI, and a threshold guard can pass in
 * one and fail in the other with no diff between them.
 *
 * IT IS NOW KEYED TO CONTROL-FLOW POSITION, WHICH IS THE PROPERTY THAT WAS
 * ALWAYS MEANT: the comparison must sit in the TEST of an `if (...)`, and one of
 * the OWN top-level statements of the branch that test controls must be
 * `return null`. Distance is irrelevant; nesting is not. That is strictly
 * stronger than the window in both directions — the window ACCEPTED
 * `if (!same(a,b)) { if (cause) return null; }`, a refusal that fires for only
 * some callers, purely because it was +60 characters away (arm H), and it
 * REFUSED #3900's unconditional one because it was +2007 away (arm G). Both are
 * now pinned as embedded control arms.
 *
 * KNOWN LIMIT, stated rather than implied: this is still a TEXTUAL layer over
 * masked source. It establishes that a refusing tenant comparison exists and
 * that it precedes the ACL grant and the admin bypass — the ORDER properties
 * sections 1-4 are for. It does NOT establish that the comparison is correct;
 * `__tests__/workspace-access-admin-tid.test.ts` and section 8's ALLOW model are
 * the backstop for that, exactly as `TID_COMPARISON_PINS`' own reason says of
 * itself ("read a green section 10 as 'no unreviewed COPY', never as 'the
 * comparison is correct'").
 *
 * THE SHAPE THAT LIMIT LETS THROUGH, MEASURED, so nobody has to rediscover it:
 * a carve-out INSIDE the predicate —
 *
 *     if (callerTid && wsDoc.tid && wsDoc.tid !== callerTid && !opts.tenantAdmin) return null;
 *
 * — still reads as a refusing boundary here, because it IS one, for everyone
 * except the population it exempts. The old window did not see it either; this
 * is an unchanged limit, not a new one. On this tree it is caught, but by
 * `NON_AUTHORIZER_BODY_PINS` (the function's digest moves, so the exemption
 * demands re-review) — which is a RE-REVIEW TRIGGER, not a semantic verdict, and
 * it stops applying the moment someone re-derives the digest. Treat "green here"
 * as "no boundary was deleted", never as "the boundary admits the right people".
 */
const TENANT_COMPARISON =
  /wsDoc\.tid\s*!==\s*callerTid|sameTenantConfirmed\s*\(/g;

/**
 * The `(`…`)` of the `if` test that ENCLOSES `at`, or null when `at` is not in
 * one. Walks left to the first unmatched `(` — so a comparison nested inside
 * further calls (`if (a(b) && !same(c, d))`) still resolves to the `if` — then
 * requires the token immediately before it to be the `if` keyword. `void (…)`,
 * `while (…)` and a bare parenthesised expression therefore do NOT qualify.
 */
function enclosingIfTest(body, at) {
  let depth = 0;
  let open = -1;
  for (let i = at - 1; i >= 0; i -= 1) {
    const c = body[i];
    if (c === ')') { depth += 1; continue; }
    if (c === '(') {
      if (depth === 0) { open = i; break; }
      depth -= 1;
    }
  }
  if (open === -1) return null;
  if (!/(?:^|[^\w$.])if\s*$/.test(body.slice(0, open))) return null;
  let d = 0;
  for (let i = open; i < body.length; i += 1) {
    if (body[i] === '(') d += 1;
    else if (body[i] === ')') { d -= 1; if (d === 0) return { open, end: i + 1 }; }
  }
  return null;
}

/** The branch a test controls: the INNER text of its block, or the single
 *  statement that follows it when it is braceless. */
function consequentAfter(body, end) {
  let i = end;
  while (i < body.length && /\s/.test(body[i])) i += 1;
  if (i >= body.length) return null;
  if (body[i] === '{') {
    let d = 0;
    for (let j = i; j < body.length; j += 1) {
      if (body[j] === '{') d += 1;
      else if (body[j] === '}') { d -= 1; if (d === 0) return body.slice(i + 1, j); }
    }
    return null;
  }
  let d = 0;
  for (let j = i; j < body.length; j += 1) {
    const c = body[j];
    if (c === '(' || c === '[' || c === '{') d += 1;
    else if (c === ')' || c === ']' || c === '}') d -= 1;
    else if (c === ';' && d === 0) return body.slice(i, j);
  }
  return body.slice(i);
}

/**
 * Does `text` refuse at its OWN top statement level — is one of its depth-zero
 * statements itself `return null`?
 *
 * The nesting question is the whole point. `if (cause) return null;` inside the
 * branch refuses only the callers for which `cause` holds and falls through for
 * everyone else; that is a partial boundary, and it is exactly what the old
 * 80-character window could not tell apart from an unconditional one.
 */
function refusesAtTopLevel(text) {
  let d = 0;
  let start = 0;
  const statements = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') { d += 1; continue; }
    if (c === ')' || c === ']') { d -= 1; continue; }
    if (c === '}') {
      d -= 1;
      if (d === 0) { statements.push(text.slice(start, i + 1)); start = i + 1; }
      continue;
    }
    if (c === ';' && d === 0) { statements.push(text.slice(start, i)); start = i + 1; }
  }
  statements.push(text.slice(start));
  return statements.some((s) => /^\s*return\s+null\b/.test(s));
}

/**
 * `{ kind: 'ok' | 'discarded' | 'absent', at }` for a masked function body.
 * `at` is the offset of the FIRST comparison that actually refuses (for the
 * ordering assertions below), or of the first one found when none does.
 */
function refusingTenantComparison(body) {
  TENANT_COMPARISON.lastIndex = 0;
  let m;
  let first = -1;
  while ((m = TENANT_COMPARISON.exec(body)) !== null) {
    if (first === -1) first = m.index;
    const test = enclosingIfTest(body, m.index);
    if (!test) continue;
    const branch = consequentAfter(body, test.end);
    if (branch !== null && refusesAtTopLevel(branch)) return { kind: 'ok', at: m.index };
  }
  return { kind: first === -1 ? 'absent' : 'discarded', at: first };
}

const resolverBody = functionBody(access, 'resolveWorkspaceAccessByOid');
if (!resolverBody) {
  fail(`${ACCESS_FILE}: could not read the body of resolveWorkspaceAccessByOid.`);
} else {
  const tidAt = resolverBody.indexOf('effectiveCallerTid(');
  const verdict = refusingTenantComparison(resolverBody);
  const compareAt = verdict.kind === 'ok' ? verdict.at : -1;
  const aclAt = resolverBody.indexOf('resolveEffectiveRole(');
  const adminAt = resolverBody.indexOf('opts.tenantAdmin');
  if (tidAt === -1 || compareAt === -1) {
    fail(
      `${ACCESS_FILE}: resolveWorkspaceAccessByOid no longer makes a REFUSING tenant comparison ` +
        `against effectiveCallerTid() — the boundary is gone. ` +
        (tidAt === -1 ? '`effectiveCallerTid(` is absent. ' : '') +
        (verdict.kind === 'discarded'
          ? 'A tenant comparison IS present, but it does not sit in the test of an `if` whose ' +
            'branch refuses at its own top level — so either its answer is discarded, or the ' +
            'refusal is nested under a FURTHER condition and therefore fires for only some ' +
            'callers. Distance is not the test and never should have been (see the round-3 note ' +
            'above): a refusal 2000 characters below its comparison is fine, a `return null` 20 ' +
            'characters below it but under an inner `if` is not. '
          : 'No tenant comparison of either sanctioned spelling was found. ') +
        'Either spelling is accepted — the truthiness-guarded `wsDoc.tid !== callerTid` or, ' +
        'preferably, `sameTenantConfirmed(...)` (#3900 consolidates onto the latter) — but it ' +
        'must decide an `if` that refuses.',
    );
  } else {
    if (aclAt !== -1 && compareAt > aclAt) {
      fail(`${ACCESS_FILE}: the tid boundary runs AFTER the ACL grant — a cross-tenant caller would already hold a role by then.`);
    }
    if (adminAt !== -1 && compareAt > adminAt) {
      fail(`${ACCESS_FILE}: the tid boundary runs AFTER the admin-open bypass.`);
    }
  }
}

// ── EMBEDDED CONTROL for the re-keyed comparison (#3900) ────────────────────
// A guard that accepts two spellings must be shown to still REFUSE the states it
// exists to catch, or the re-key is just a widening. Ten arms, run through the
// SAME `refusingTenantComparison` the section above calls, on source put through
// the SAME `mask()` the tree scan uses — so a comment between a comparison and
// its refusal is blanked here exactly as it is there.
//
// G and H are the round-3 arms and they are a matched pair: G is #3900's real
// shape, which the 80-character window REFUSED, and H is a partial refusal the
// window ACCEPTED. Neither can be satisfied by tuning a number, which is the
// point — if either arm is ever restored to a distance test, both go red.
const RESOLVER_COMPARISON_PROBES = [
  ['A the CURRENT truthiness spelling', true,
    'if (callerTid && wsDoc.tid && wsDoc.tid !== callerTid) return null;'],
  ['B the CONSOLIDATED spelling (#3900)', true,
    'if (!sameTenantConfirmed(callerTid, wsDoc.tid)) return null;'],
  ['C the boundary REMOVED entirely', false,
    'const role = await resolveEffectiveRole(oid, workspaceId, {});'],
  ['D the comparison present but its ANSWER DISCARDED', false,
    'void sameTenantConfirmed(callerTid, wsDoc.tid);\n  const role = await resolveEffectiveRole(oid, workspaceId, {});'],
  ['E the truthiness comparison with its answer DISCARDED', false,
    'void (wsDoc.tid !== callerTid);\n  const role = await resolveEffectiveRole(oid, workspaceId, {});'],
  ['F consolidated, refusing across a line break', true,
    'if (!sameTenantConfirmed(callerTid, wsDoc.tid)) {\n    return null;\n  }'],
  // G — #3900's ACTUAL shape, abridged: a long comment plus a nested diagnostic
  // between the comparison and an unconditional refusal. The window read this as
  // "DISCARDED" and failed correct code. MEASURED on this arm: the refusal is
  // +825 chars / +15 lines below the comparison (in #3900's real function, which
  // this abridges, it is +2007 / +34). Either way it is far past 80.
  ['G refusal +825 chars / +15 lines below the comparison, but UNCONDITIONAL (#3900)', true,
    'if (!sameTenantConfirmed(callerTid, wsDoc.tid)) {\n' +
    '    // A refusal, not an absence — and the two causes are NOT the same event.\n' +
    '    // The diagnostic below is scoped to tenant admins because `tenant_unconfirmed`\n' +
    '    // is an existence statement about a caller-supplied id; everyone else gets a\n' +
    '    // silent null, which the routes render as 404. The operator still sees the\n' +
    '    // cause, because the server-side warn is unconditional.\n' +
    '    const cause = tenantUnconfirmedCause(callerTid, wsDoc.tid);\n' +
    '    if (cause) {\n' +
    '      const denial = tenantUnconfirmedDenial(workspaceId, callerTid, wsDoc.tid);\n' +
    '      if (diag && opts.tenantAdmin) diag.denial = denial;\n' +
    '      console.warn("[workspace-access] REFUSED at the tid boundary", {\n' +
    '        workspaceId: logSafe(workspaceId),\n' +
    '        remediation: denial.remediation,\n' +
    '      });\n' +
    '    }\n' +
    '    return null;\n' +
    '  }'],
  // H — the mirror image, and the arm that proves this is not a widening: the
  // ONLY refusal is nested under a further condition, so a caller for whom
  // `cause` is false falls THROUGH to the grant. MEASURED: +60 chars away, so
  // the 80-character window ACCEPTED it.
  ['H the only refusal nested under a FURTHER condition (+60 chars — the window took it)', false,
    'if (!sameTenantConfirmed(callerTid, wsDoc.tid)) {\n    if (cause) return null;\n  }\n' +
    '  const role = await resolveEffectiveRole(oid, workspaceId, {});'],
  ['I the comparison decides an `if` that only LOGS, and refuses later on something else', false,
    'if (!sameTenantConfirmed(callerTid, wsDoc.tid)) {\n    console.warn("unconfirmed");\n  }\n' +
    '  const role = await resolveEffectiveRole(oid, workspaceId, {});\n  if (!role) return null;'],
  ['J the comparison decides an `if` that GRANTS instead of refusing', false,
    "if (!sameTenantConfirmed(callerTid, wsDoc.tid)) return { workspace: wsDoc, role: 'admin', via: 'admin', canWrite: true };"],
];
let resolverProbesPassed = 0;
for (const [label, shouldRefuseCaller, src] of RESOLVER_COMPARISON_PROBES) {
  const got = refusingTenantComparison(mask(src)).kind === 'ok';
  if (got === shouldRefuseCaller) { resolverProbesPassed += 1; continue; }
  fail(
    `RESOLVER COMPARISON CONTROL ${label} — expected the section-1..4 tenant-comparison test to ` +
      `read this as ${shouldRefuseCaller ? 'A REFUSING BOUNDARY' : 'NOT a boundary'} and it did ` +
      'not. C/D/E are what stop the #3900 re-key being a widening (a removed boundary, and a ' +
      'boundary whose answer is thrown away, must both read as "the boundary is gone"); G/H are ' +
      'what stop it being re-keyed to DISTANCE again, in both directions at once.',
  );
}


const effBody = functionBody(access, 'effectiveCallerTid');
if (!effBody) {
  fail(`${ACCESS_FILE}: effectiveCallerTid is gone — nothing resolves the caller tenant.`);
} else if (!/opts\.callerTid\s*\?\?\s*\(?\s*await\s+ambientCallerTid\(/.test(effBody)) {
  fail(`${ACCESS_FILE}: effectiveCallerTid must fall back to ambientCallerTid() when the call site had no tid. Without it every session-less helper skips the boundary again (#2703).`);
}

const ambientBody = functionBody(access, 'ambientCallerTid');
if (!ambientBody) {
  fail(`${ACCESS_FILE}: ambientCallerTid is gone.`);
} else if (!/claims\.oid\s*!==\s*oid/.test(ambientBody)) {
  fail(`${ACCESS_FILE}: ambientCallerTid must only borrow the request session's tid when its oid MATCHES the principal being resolved — otherwise it attributes one user's tenant to another.`);
}

// ── 5..6: call sites ────────────────────────────────────────────────────────
/**
 * WHERE `skipTidBoundary` MAY BE NAMED INSIDE THE CHOKEPOINT MODULE ITSELF: the
 * type that DECLARES the opt-out, and the one function that READS it. Nowhere
 * else in that file — the module also BUILDS options for other callers.
 *
 * ROUND 4 — SECTION 6 USED TO EXEMPT THE WHOLE FILE (`file !== ACCESS_FILE`), and
 * then the report affirmatively said there were none. Measured: making
 * `ambientAccessOptsFor` return `{ skipTidBoundary: true, … }` produced
 *
 *     guarded call sites: 27  (skipTidBoundary users: 0, allowlisted: 0)
 *     OK — the tenant boundary is required at every call site.        exit 0
 *
 * with a live opt-out in the file. That helper is not a private detail: it builds
 * the options for the WHOLE oid-only population — `app/api/items/_lib/item-crud.ts`,
 * `lib/azure/pipeline-binding.ts`, `app/api/cosmos-items/[type]/route.ts` — so one
 * line there switches the cross-tenant boundary off for every one of them, and
 * the guard printed a zero over it. A count that reads 0 with a live instance is
 * worse than no count: it is the guard asserting something it never checked (R7).
 */
function accessFileExemptRanges(masked) {
  const ranges = [];
  const t = typeDeclarationSpan(masked, 'WorkspaceAccessOpts');
  if (t) ranges.push(t);
  const f = functionSpan(masked, 'effectiveCallerTid');
  if (f) ranges.push([f.declAt, f.bodyEnd]);
  return ranges;
}

const ACCESS_FILE_POSIX = ACCESS_FILE.replaceAll('\\', '/');
const files = SCAN_DIRS.flatMap((d) => walk(d));
let callSites = 0;
const skipUsers = [];
const used = new Set();

for (const file of files) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  const src = readSource(file);
  if (!GUARDED_CALLS.some(([n]) => src.includes(n)) && !src.includes('skipTidBoundary')) continue;
  const masked = mask(src);
  const imports = importRanges(masked);
  const inImport = (_s, idx) => imports.some(([a, b]) => idx >= a && idx < b);

  for (const [name, minArgs] of GUARDED_CALLS) {
    // EVERY mention of the identifier is classified. An earlier version matched
    // only `name(` and was demonstrated to pass
    // `await (resolveWorkspaceAccessByOid as any)(oid, ws)` — a real bypass that
    // drops the options argument while type-checking.
    const re = new RegExp(`\\b${name}\\b`, 'g');
    let m;
    while ((m = re.exec(masked)) !== null) {
      if (inImport(masked, m.index)) continue;
      const after = masked.slice(m.index + name.length);
      const callAt = /^\s*\(/.test(after) ? masked.indexOf('(', m.index + name.length) : -1;
      const before = masked.slice(Math.max(0, m.index - 40), m.index);
      const isDeclaration = /\bfunction\s*$/.test(before);
      const line = masked.slice(0, m.index).split('\n').length;

      if (callAt === -1) {
        fail(`${rel}:${line}: ${name} is referenced INDIRECTLY (cast, alias or re-export). The guard cannot prove the tenant-boundary options argument is passed — call it directly.`);
        continue;
      }
      if (isDeclaration) continue;
      const n = argCount(masked, callAt);
      if (n === -1) continue;
      callSites += 1;
      if (n < minArgs) {
        fail(`${rel}:${line}: ${name}() called with ${n} argument(s) — the tenant-boundary options argument is missing.`);
      }
    }
  }

  // Every MENTION of the opt-out is located, and only the two places in the
  // chokepoint module that must name it — the type declaration and the reader —
  // are exempt. The exemption is a RANGE, not a filename.
  const exempt = file === ACCESS_FILE_POSIX ? accessFileExemptRanges(masked) : [];
  const skipHits = indicesOf(masked, /\bskipTidBoundary\b/).filter(
    (i) => !exempt.some(([a, b]) => i >= a && i < b),
  );
  if (skipHits.length > 0) {
    skipUsers.push(rel);
    if (SKIP_ALLOWLIST.has(rel)) used.add(rel);
    else {
      const line = masked.slice(0, skipHits[0]).split('\n').length;
      fail(
        `${rel}:${line}: uses skipTidBoundary — the ONLY way to switch the cross-tenant ` +
          'boundary off. Add it to SKIP_ALLOWLIST in this guard WITH the reason, or pass ' +
          '`callerTid` instead.' +
          (file === ACCESS_FILE_POSIX
            ? ' Inside the chokepoint module only the `WorkspaceAccessOpts` declaration and ' +
              '`effectiveCallerTid` may name it; everything else in this file — including the ' +
              'helpers that BUILD options for other callers — is a call site like any other.'
            : ''),
      );
    }
  }
}

// ── 7: listAllOwnedItems can enforce it ─────────────────────────────────────
const crud = mask(readSource(ITEM_CRUD_FILE));
const listAllSig = signature(crud, 'listAllOwnedItems');
if (listAllSig === null) {
  fail(`${ITEM_CRUD_FILE}: listAllOwnedItems not found.`);
} else if (!/session\s*\?\s*:\s*SessionPayload/.test(listAllSig)) {
  fail(`${ITEM_CRUD_FILE}: listAllOwnedItems must accept a session (#2703) — it backs the Copilot item_list tool and without one it can never enforce the tenant boundary.`);
}

// ════════════════════════════════════════════════════════════════════════════
// 8: EVERY WORKSPACE AUTHORIZER DELEGATES, AND EVERY ALLOW IS THE DELEGATED
//    VERDICT (#3825)
// ════════════════════════════════════════════════════════════════════════════
//
// 8.0 — WHY THIS IS SHAPED THE WAY IT IS.
//
// Round 2 of this section named two authorizers in a table, matched the bypass
// by STRUCTURE rather than by literal, and required an ALLOW's condition to
// MENTION the delegated verdict. An independent review then defeated it ten
// ways in a single pass, and all ten reduce to one sentence: THE GUARD KEYED ON
// SHAPES IT COULD NAME. So the three naming decisions are gone:
//
//   * WHO is checked is DERIVED, not listed (8a). `authorizeWorkspaceList` was a
//     workspace authorizer named in `workspace-guard.ts`'s own docblock, absent
//     from the table, and it took the literal #3825 bypass at exit 0 (N10). Two
//     new authorizers added INSIDE the named module escaped the same way (N6a),
//     and one of them escaped a second time because the signature filter wanted
//     the token `workspace` and the parameter was called `id` (N6c).
//
//   * WHAT COUNTS AS AN ALLOW is derived from the function's own return type,
//     and covers ternaries. `/\breturn\s+null\b/` did not see
//     `return <env-oid check> ? null : …` (N5), and it models only ONE of the
//     two conventions in this codebase — `workspace-guard.ts` ALLOWs with `null`
//     while `workspace-list-access.ts` ALLOWs with a non-null value, so the
//     `return null` model found nothing to look at in the latter (N10).
//
//   * WHETHER AN ALLOW FOLLOWS FROM THE VERDICT is decided by BOOLEAN
//     IMPLICATION, not by a substring search. "The condition mentions the
//     binding" is satisfied vacuously by a disjunction:
//     `if (!denied || opts.itemType === 'lakehouse') return null;` mentions
//     `denied` and discards it (N1), as does an env-oid disjunct (N2) and a
//     one-hop helper call (N4b). The test now asks the only question that
//     matters: CAN THIS ALLOW FIRE WHILE THE DELEGATE SAID NO? If yes, it fails.
//
// KNOWN LIMITS, stated rather than implied:
//   - `return` statements are attributed to the nearest enclosing NAMED function,
//     so a `return` inside a nested arrow function (a `.map` callback) is read as
//     the outer function's. That direction is STRICT (a false positive), never
//     permissive.
//   - the guard-clause negation that builds a path condition only credits
//     `if (C) return …;` whose consequent is a SINGLE unconditional return, and
//     only at the function body's top level. Crediting less makes a path
//     condition WEAKER and the check STRICTER — again the safe direction.
//   - the derivation is scoped to `lib/auth/**`. A workspace authorizer written
//     somewhere else entirely is covered only by 8h's repo-wide shape scan, whose
//     own limits are recorded on it.
//   - ROUND 4: the derivation used to see `export function` DECLARATIONS only, so
//     all four triggers above were dodged by writing the authorizer as
//     `export const f = async (…) => {…}` — measured at exit 0 with the
//     byte-identical `export async function` at exit 1. The declaration finder now
//     covers arrows (block and concise bodies), `= function`, methods, an
//     anonymous default export, and an arrow whose return type is declared on the
//     const rather than the arrow. The residual shapes it still does not span are
//     recorded on 8h, which shares the finder.

/**
 * The span of a CALLABLE whose head begins at `headAt` — the `function` keyword,
 * or the parameter list of an arrow. Handles `async`, generics, the return-type
 * annotation, a block body and an expression body. `declAt` is where the
 * DECLARATION starts, so a reported line number points at the export.
 *
 * Returns the same shape `functionSpan` does, plus `exprBody`: the text of a
 * concise arrow body (`=> expr`), which has no `return` token for
 * `returnStatements` to find. Callers enumerate a callable's returns through
 * {@link bodyReturns} so that form is not silently empty.
 */
function callableSpan(masked, declAt, headAt, allowArrow) {
  let i = headAt;
  const skipWs = () => { while (i < masked.length && /\s/.test(masked[i])) i += 1; };
  const word = (w) => masked.startsWith(w, i) && !/[\w$]/.test(masked[i + w.length] ?? '');
  skipWs();
  if (word('async')) { i += 5; skipWs(); }
  let sawFunctionKeyword = false;
  if (word('function')) {
    sawFunctionKeyword = true;
    i += 8;
    skipWs();
    if (masked[i] === '*') { i += 1; skipWs(); }
    const nm = /^[A-Za-z_$][\w$]*/.exec(masked.slice(i));
    if (nm) { i += nm[0].length; skipWs(); }
  }
  if (masked[i] === '<') {           // generic parameter list
    let ang = 0;
    for (; i < masked.length; i += 1) {
      if (masked[i] === '<') ang += 1;
      else if (masked[i] === '>') { ang -= 1; if (ang === 0) { i += 1; break; } }
    }
    skipWs();
  }
  if (masked[i] !== '(') return null;
  const paren = i;
  let d = 0;
  let afterParams = -1;
  for (let k = paren; k < masked.length; k += 1) {
    if (masked[k] === '(') d += 1;
    else if (masked[k] === ')') { d -= 1; if (d === 0) { afterParams = k + 1; break; } }
  }
  if (afterParams === -1) return null;
  const params = masked.slice(paren + 1, afterParams - 1);

  // WHAT FOLLOWS THE PARAMETER LIST DECIDES THE FORM — a `=>` (arrow) or a `{`
  // (a `function` declaration/expression, or a METHOD, which carries no keyword
  // at all). Keying on the `function` KEYWORD instead was measured wrong: an
  // object-literal method has none, so it fell into the arrow branch, found no
  // `=>`, and returned null.
  //
  // `=>` IS ONLY CONSIDERED WHERE AN ARROW IS SYNTACTICALLY POSSIBLE — i.e. after
  // a `const NAME =` and not after the `function` keyword. Also measured: with
  // `=>` accepted everywhere, a RETURN TYPE that is itself a function type ate
  // the parse. `function install(): () => void {` and
  // `export function createConcurrencyLimiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {`
  // both took the arrow branch, so their real bodies were never spanned — 17
  // declarations the head finder saw would have been dropped, which is exactly
  // the regression this whole section is meant to remove.
  //
  // A `;`, `,` or an unbalanced `)` first means this is NOT a callable
  // declaration — a TypeScript overload signature, or an ordinary CALL that
  // merely looks like a method head. That bound is what makes the method pattern
  // safe to match at all: without it the scan runs on and adopts the next
  // unrelated block as the "body".
  const arrowOk = allowArrow && !sawFunctionKeyword;
  let ang = 0;
  let pd = 0;
  let arrowAt = -1;
  let open = -1;
  for (let k = afterParams; k < masked.length; k += 1) {
    const c = masked[k];
    if (arrowOk && c === '=' && masked[k + 1] === '>' && ang === 0 && pd === 0) { arrowAt = k; break; }
    if (c === '{' && ang === 0 && pd === 0) { open = k; break; }
    if (c === '(' || c === '[' || c === '{') pd += 1;
    else if (c === ')' || c === ']' || c === '}') { if (pd === 0) return null; pd -= 1; }
    else if (c === '<') ang += 1;
    else if (c === '>') { if (ang > 0) ang -= 1; }
    else if ((c === ';' || c === ',') && ang === 0 && pd === 0) return null;
  }

  if (arrowAt === -1) {
    if (open === -1) return null;
    const end = matchingClose(masked, open);
    if (end === -1) return null;
    return {
      declAt,
      params,
      returnType: masked.slice(afterParams, open).replace(/^\s*:\s*/, '').trim(),
      bodyStart: open,
      bodyEnd: end + 1,
      body: masked.slice(open, end + 1),
      exprBody: null,
    };
  }

  const returnType = masked.slice(afterParams, arrowAt).replace(/^\s*:\s*/, '').trim();
  let k = arrowAt + 2;
  while (k < masked.length && /\s/.test(masked[k])) k += 1;
  if (masked[k] === '{') {
    const end = matchingClose(masked, k);
    if (end === -1) return null;
    return {
      declAt, params, returnType,
      bodyStart: k, bodyEnd: end + 1, body: masked.slice(k, end + 1), exprBody: null,
    };
  }
  // Concise body — everything up to the `;` (or the closing bracket of whatever
  // encloses the declaration) at depth zero.
  let d2 = 0;
  let end = masked.length;
  for (let x = k; x < masked.length; x += 1) {
    const c = masked[x];
    if (c === '(' || c === '[' || c === '{') d2 += 1;
    else if (c === ')' || c === ']' || c === '}') { if (d2 === 0) { end = x; break; } d2 -= 1; }
    else if (c === ';' && d2 === 0) { end = x; break; }
  }
  return {
    declAt, params, returnType,
    bodyStart: k, bodyEnd: end, body: masked.slice(k, end), exprBody: masked.slice(k, end).trim(),
  };
}

/**
 * The return type of an arrow whose annotation lives on the CONST rather than on
 * the arrow itself — `const f: PickerFn = async (…) => {…}` declares no return
 * type at the arrow, so reading only the arrow yields `''`, `VERDICT_RETURN`
 * fails on the empty string, and the candidate is dropped before any of 8a's
 * triggers run. MEASURED: that exact shape exited 0 with a live env-oid grant in
 * it. Resolves a bare alias to its declaration and takes the part after the
 * function type's `=>`; falls back to the whole annotation, which
 * `VERDICT_RETURN` then reads generously — the direction this guard prefers.
 */
function returnTypeFromAnnotation(masked, annotation) {
  const t = expandReturnType(masked, (annotation || '').trim());
  const arrow = /=>\s*([\s\S]+)$/.exec(t);
  return (arrow ? arrow[1] : t).trim();
}

/** Keywords that can appear in an `export default <expr>` and are not names. */
const DEFAULT_EXPORT_NON_NAMES = new Set([
  'async', 'function', 'await', 'new', 'typeof', 'void', 'as', 'satisfies',
  'class', 'extends', 'null', 'undefined', 'true', 'false', 'this', 'super',
]);

/**
 * The LOCAL names a module exports SOMEWHERE OTHER THAN ON THE DECLARATION — a
 * separate `export { … }` list, or an `export default <expr>;` that names them.
 *
 * Keying on the adjacent keyword alone was measured to miss
 * `const f = async (…) => {…}; export { f };` — the declaration and its export
 * are simply in two places, and section 8a then never derived it as a candidate.
 * Found by this file's own author against the round-4 fix, because a fix that has
 * only survived the review's list has survived a list. Both the local name and an
 * `as` alias are recorded; a name that matches no local declaration (a re-export
 * `export { x } from './y'`) simply never matches one.
 *
 * ROUND 5 — `export default <ident>;` IS A THIRD SPELLING, and the round-4
 * docblock's claim that "exported is the union of BOTH spellings" was therefore
 * an R7 defect in this file: it stated a completeness the code did not have.
 * MEASURED, the same env-oid grant in `lib/auth`:
 *
 *     export async function f(…)                            exit 1
 *     export const f = async (…) => {…}                (R3b) exit 1
 *     const f = …; export { f };                       (R6)  exit 1
 *     async function f(…) {…}      + export default f;       exit 0
 *     const f = async (…) => {…}   + export default f;       exit 0
 *
 * — including inside `workspace-guard.ts` itself. EVERY identifier named in the
 * default-export expression is recorded, not only a bare one, so
 * `export default withAudit(f);` and `export default { GET, POST };` also count.
 * That is deliberately generous: a name recorded here only ever ADDS a candidate,
 * and only if it also matches a local callable declaration.
 */
function exportedNames(masked) {
  const names = new Set();
  const re = /export\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      const local = /^(?:type\s+)?([A-Za-z_$][\w$]*)/.exec(t);
      if (local) names.add(local[1]);
      const alias = /\bas\s+([A-Za-z_$][\w$]*)\s*$/.exec(t);
      if (alias) names.add(alias[1]);
    }
  }
  // `export default <expr>;` — every identifier in the exported expression. A
  // `default` that carries its own declaration (`export default function f(){}`,
  // `export default async (…) => {}`) is NOT this shape: branch 1 / branch 2 of
  // `callableDeclarations` already see the `export` keyword sitting on it, and
  // the keyword scan below stops the head-word from being recorded as a name.
  const dRe = /export\s+default\s+/g;
  while ((m = dRe.exec(masked)) !== null) {
    let d = 0;
    let end = masked.length;
    for (let i = m.index + m[0].length; i < masked.length; i += 1) {
      const c = masked[i];
      if (c === '(' || c === '[' || c === '{') d += 1;
      else if (c === ')' || c === ']' || c === '}') { if (d === 0) { end = i; break; } d -= 1; }
      else if (c === ';' && d === 0) { end = i; break; }
    }
    const expr = masked.slice(m.index + m[0].length, end);
    if (/^\s*(?:async\s+)?function\b/.test(expr) || /=>/.test(expr)) continue; // its own declaration
    for (const id of expr.match(/[A-Za-z_$][\w$]*/g) ?? []) {
      if (!DEFAULT_EXPORT_NON_NAMES.has(id)) names.add(id);
    }
  }
  return names;
}

/**
 * Tokens that look like a method head (`name(`) but open a STATEMENT. Without
 * this the method pattern below would read `if (…) { … }` as a function called
 * `if`. Every one of these is a keyword that can be followed by `(`.
 */
const NOT_A_METHOD_NAME = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'void',
  'delete', 'await', 'yield', 'new', 'do', 'else', 'case', 'throw', 'in', 'of',
  'function', 'const', 'let', 'var', 'class', 'interface', 'type', 'enum',
  'import', 'export', 'default', 'extends', 'implements', 'as', 'is', 'satisfies',
]);

/**
 * The FIRST callable nested inside an initializer that is not itself a callable —
 * i.e. the arrow in `const f = withAudit(async (…) => {…})`.
 *
 * ROUND 5. Branch 2 of {@link callableDeclarations} required the head to sit
 * directly after the `=`, and an independent review measured the cost:
 * `export const authorizeWorkspacePicker = withAudit(async (…) => {…})` carrying
 * an env-oid cross-tenant grant exited 0, undisclosed. A wrapper is an ordinary
 * way to write a route authorizer (audit, rate-limit, telemetry), so "it was not
 * directly after the `=`" is exactly the kind of shape-naming this section keeps
 * being defeated by.
 *
 * SCOPED TO MODULE-LEVEL DECLARATIONS, and that bound is measured rather than
 * stylistic. Applied at every brace depth it turned `const rows = useMemo(() =>
 * …, [])` and every `.map(x => …)` bound to a local into a "declaration" named
 * after the local: the census went 21933 -> 34357 rows, and 79 keys that round 4
 * had went missing (13 more than the module-level version drops) because `push`
 * dedupes by body position and the enclosing const claimed it first. That is the
 * same total-up / coverage-down shape this round exists to remove, so it was
 * rejected. An authorizer is a module-level export; a `useMemo` inside a
 * component is not. Bounded to depth 0 the census is 22653 rows / 22310 unique.
 *
 * WHAT THE BOUNDED VERSION COSTS AGAINST ROUND 4, in full: 66 keys, and every one
 * is a round-4 artefact rather than a loss. 56 of them are literally named
 * `async` — round 4's METHOD pattern matched the `async` in
 * `export const POST = withWorkspaceOwner(TYPE, async (req) => {…})` as an
 * identifier and recorded the arrow under that name; branch 2b now claims the
 * same body first under the REAL exported name, so
 * `app/api/transform/[id]/run/route.ts :: async` is now `:: POST`. That is 56
 * exported route handlers going from mis-named to named. The other 10 are the
 * regex-masking false positives listed on 8h.
 *
 * Heads are tried only where one can syntactically begin — after a `(` or a `,`
 * of a CALL (the `,` matters: `withWorkspaceOwner(TYPE, async (…) => {…})` is the
 * live shape in this repo) — and only inside this initializer, bounded by the `;`
 * at depth zero and by {@link WRAPPED_HEAD_BUDGET} attempts so a pathological
 * line cannot make this quadratic. Returns null when nothing parses, which leaves
 * the declaration exactly where round 4 left it.
 *
 * STILL OPEN, so it is not read as closed: a wrapped arrow bound to a LOCAL
 * inside another function, and a wrapper whose callable argument sits past the
 * budget.
 */
const WRAPPED_HEAD_BUDGET = 24;
function wrappedCallable(masked, declAt, from) {
  let d = 0;
  let end = masked.length;
  for (let i = from; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') d += 1;
    else if (c === ')' || c === ']' || c === '}') { if (d === 0) { end = i; break; } d -= 1; }
    else if (c === ';' && d === 0) { end = i; break; }
  }
  let tried = 0;
  for (let i = from; i < end && tried < WRAPPED_HEAD_BUDGET; i += 1) {
    if (masked[i] !== '(' && masked[i] !== ',') continue;
    let k = i + 1;
    while (k < end && /\s/.test(masked[k])) k += 1;
    if (k >= end) break;
    tried += 1;
    const span = callableSpan(masked, declAt, k, true);
    if (span && span.bodyEnd <= end + 1) return span;
  }
  return null;
}

/**
 * Every function-valued DECLARATION in a module: `function f`, `const f = () =>`,
 * `const f = async function`, an object-literal / class METHOD, an anonymous
 * `export default function`, and the `let` / `var` forms — with its parameter
 * list, return-type annotation and body span. `exportedOnly` restricts it to the
 * `export`ed ones (a method reached through an exported object counts, because
 * the object is the export).
 *
 * THE DECLARATION FORM USED TO BE THE FILTER, AND THAT WAS A HOLE — measured, not
 * anticipated. This read `/export\s+(?:async\s+)?function\s+/`, so an
 * `export const authorizeWorkspacePicker = async (…) => { …env-oid grant… }`
 * appended to `workspace-list-access.ts` exited 0 while the BYTE-IDENTICAL body
 * written as `export async function` exited 1. Because the declaration-form
 * filter ran FIRST, none of section 8a's four "independent triggers" — module,
 * admin-flag, signature — ever got the chance to fire: the candidate was dropped
 * before they were consulted, so all four were dodged by a keyword. SIX more
 * spellings of the same body were then measured at exit 0 on the same tree: a
 * concise arrow body, an arrow behind a declared function type,
 * `= async function (…)`, an object-literal method, an anonymous
 * `export default function`, and the 8h repo-wide variant of all of them.
 */
function callableDeclarations(masked, exportedOnly) {
  const out = [];
  const seen = new Set();
  // "Exported" is the union of ALL THREE spellings — the keyword on the
  // declaration, a separate `export { … }` list, and an `export default <expr>;`
  // that names the local — so a declaration cannot escape 8a by moving its export
  // one line down. Round 4's version of this comment said "BOTH spellings"; there
  // were three, and `export default f;` was measured at exit 0 with a live
  // env-oid grant, in `lib/auth` and in `workspace-guard.ts` itself.
  const listed = exportedOnly ? exportedNames(masked) : null;
  const isExported = (kw, name) => !exportedOnly || Boolean(kw) || listed.has(name);
  const push = (name, span, declaredType) => {
    if (!span || seen.has(span.bodyStart)) return;
    seen.add(span.bodyStart);
    if (!span.returnType && declaredType) {
      span.returnType = returnTypeFromAnnotation(masked, declaredType);
    }
    out.push({ name, ...span });
  };
  // 1) `function NAME(` / `async function NAME(`, and the anonymous
  //    `export default (async )?function(`. Never an arrow.
  const fnRe = /(^|[^\w$.])(export\s+(?:default\s+)?)?(?:async\s+)?function\s*(\*\s*)?([A-Za-z_$][\w$]*)?\s*[(<]/g;
  let m;
  while ((m = fnRe.exec(masked)) !== null) {
    if (!m[4] && !/default/.test(m[2] ?? '')) continue; // an anonymous fn expression; branch 2 owns it
    const name = m[4] ?? 'default';
    if (!isExported(m[2], name)) continue;
    const declAt = m.index + m[1].length;
    push(name, callableSpan(masked, declAt, declAt + (m[2] ? m[2].length : 0), false), null);
  }
  // 2) `const NAME = (…) =>` / `const NAME: T = async function` and the let/var
  //    forms — the ONE place an arrow is syntactically possible. The optional type
  //    annotation is captured (not merely skipped) so a declared handler type can
  //    supply the return type the arrow omits, and the `=>` alternative inside it
  //    lets an INLINE function type annotation (`const f: (a: X) => Y = …`) reach
  //    its `=` rather than stopping at the arrow's. The `=` is required not to be
  //    an arrow's own (`=(?!>)`), and the annotation is length-bounded and
  //    newline-free so a pathological line cannot make this backtrack.
  const cRe =
    /(^|[^\w$.])(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::((?:[^=;\n]|=>){0,200}))?=(?!>)\s*/g;
  // Brace depth at each match, maintained by a single forward scan — the matches
  // arrive in increasing index order, so this stays O(module length). Depth is
  // what bounds the wrapper branch below to MODULE-LEVEL declarations.
  let scanAt = 0;
  let braceDepth = 0;
  while ((m = cRe.exec(masked)) !== null) {
    if (!isExported(m[2], m[3])) continue;
    const declAt = m.index + m[1].length;
    for (; scanAt < declAt; scanAt += 1) {
      if (masked[scanAt] === '{') braceDepth += 1;
      else if (masked[scanAt] === '}') braceDepth -= 1;
    }
    const headAt = m.index + m[0].length;
    const direct = callableSpan(masked, declAt, headAt, true);
    // 2b) ROUND 5 — `const NAME = wrap(async (…) => {…})`, an arrow handed to a
    //     WRAPPER / HOF. This branch required the callable head to sit DIRECTLY
    //     after the `=`, so `export const authorizeWorkspacePicker =
    //     withAudit(async (…) => {…})` with a live env-oid grant in it exited 0 —
    //     the same "the declaration FORM was the filter" defect round 4 removed
    //     one spelling at a time. Only reached when the direct parse FAILED and
    //     only at module level (see {@link wrappedCallable} for why), so nothing
    //     that already parsed changes shape.
    push(m[3], direct ?? (braceDepth === 0 ? wrappedCallable(masked, declAt, headAt) : null), m[4] ?? null);
  }
  // 3) Object-literal and class METHODS — `async authorize(…): T { … }`. Only
  //    heads that open a line or follow `{` / `,` / `;` / `}` are considered, the
  //    JS statement keywords are excluded by name, and `callableSpan` refuses
  //    anything whose parameter list is not followed by a body brace before the
  //    next `;` / `)` / `,` — which is what keeps an ordinary CALL out. Never an
  //    arrow. `exportedOnly` is not applied: a method's reachability is its
  //    object's, and treating an un-exported-looking method as a candidate is the
  //    strict direction.
  const mRe =
    /(^|[\n{,;}])(\s*)((?:(?:public|private|protected|static|readonly|get|set)\s+)*)(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?=[(<])/g;
  while ((m = mRe.exec(masked)) !== null) {
    if (NOT_A_METHOD_NAME.has(m[4])) continue;
    const declAt = m.index + m[1].length;
    push(m[4], callableSpan(masked, declAt, m.index + m[0].length, false), null);
  }
  out.sort((a, b) => a.declAt - b.declAt);
  return out;
}

/** Every exported function-valued declaration in a module, with its return type. */
function exportedFunctions(masked) {
  return callableDeclarations(masked, true);
}

/** Every function-valued declaration (exported or not), for the module-wide scans. */
function declaredFunctions(masked) {
  return callableDeclarations(masked, false);
}

/**
 * The `return` statements of a CALLABLE. A concise arrow body (`=> expr`) has no
 * `return` token, so `returnStatements` over it finds nothing and every ALLOW in
 * it would read as absent; it is presented here as the single implicit return it
 * is. Use this wherever a FUNCTION's returns are enumerated; `returnStatements`
 * stays the primitive for a raw block of statements.
 */
function bodyReturns(fn) {
  if (fn.exprBody) return [{ index: 0, end: fn.exprBody.length, expr: fn.exprBody }];
  return returnStatements(fn.body);
}

/** `Promise<X>` -> `X`; a bare local type alias -> its declaration text. */
function expandReturnType(masked, retType) {
  let t = (retType || '').trim();
  const p = /^Promise\s*<([\s\S]*)>$/.exec(t);
  if (p) t = p[1].trim();
  if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    const decl = typeDeclaration(masked, t);
    if (decl) return decl;
  }
  return t;
}

// ── boolean condition model ────────────────────────────────────────────────
/**
 * The index of the bracket that closes the one at `from`, counting ONLY that
 * bracket's own kind.
 *
 * ROUND 5 — THIS USED TO COUNT `(`, `[` AND `{` IN ONE COUNTER, and that made a
 * single unbalanced paren delete a whole function from the derivation. `mask`
 * had no regex-literal case, so `/^https?:\/\//` read as a `//` comment and the
 * rest of that line was blanked, taking its `)` with it; the one counter then hit
 * -1, `matchingClose` returned -1, `callableSpan` returned null, and
 * `authorizeWorkspace` VANISHED from section 8 with the guard still printing OK.
 * `functionSpan` (step 3) has always balanced BRACES ONLY and was unaffected by
 * the same line — the proven-correct behaviour this now matches.
 *
 * Counting per kind is also strictly more robust than mixed counting in general:
 * mixed counting is only ever correct when brackets nest perfectly, which is
 * exactly the property mangled source does not have.
 */
const CLOSER_OF = { '(': ')', '[': ']', '{': '}' };
function matchingClose(s, from) {
  const open = s[from];
  const close = CLOSER_OF[open];
  if (!close) return -1;
  let d = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === open) d += 1;
    else if (c === close) { d -= 1; if (d === 0) return i; }
  }
  return -1;
}

/** Split `t` on a 2-char operator at bracket depth ZERO. */
function splitTop(t, op) {
  const parts = [];
  let d = 0;
  let last = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') d += 1;
    else if (c === ')' || c === ']' || c === '}') d -= 1;
    else if (d === 0 && t.startsWith(op, i)) { parts.push(t.slice(last, i)); i += op.length - 1; last = i + 1; }
  }
  parts.push(t.slice(last));
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** True when `t` carries a ternary at bracket depth zero (we refuse to model it). */
function hasTopTernary(t) {
  let d = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') d += 1;
    else if (c === ')' || c === ']' || c === '}') d -= 1;
    else if (d === 0 && c === '?' && t[i + 1] !== '?' && t[i + 1] !== '.' && t[i - 1] !== '?') return true;
  }
  return false;
}

/**
 * Parse a masked condition into a boolean tree over ATOMS. Anything the parser
 * cannot model becomes `{ opaque }`, which is treated as FREE — i.e. it can be
 * true, which makes the ALLOW look reachable and the check STRICTER.
 */
function boolTree(text) {
  let t = (text || '').trim();
  while (t.startsWith('(') && matchingClose(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
  if (!t) return { opaque: '' };
  const or = splitTop(t, '||');
  if (or.length > 1) return { or: or.map(boolTree) };
  const and = splitTop(t, '&&');
  if (and.length > 1) return { and: and.map(boolTree) };
  if (t[0] === '!' && t[1] !== '=') return { not: boolTree(t.slice(1)) };
  if (hasTopTernary(t)) return { opaque: t };
  return { atom: t };
}

/**
 * The truth value an atom takes WHEN THE DELEGATE DENIED, or null when the guard
 * cannot say (which is treated as free, i.e. the ALLOW stays reachable and the
 * check fails). `denyPin` is the truthiness of the BINDING itself under a denial:
 * `true` for an authorizer whose delegate returns a REFUSAL object (`denied`),
 * `false` for one whose delegate returns an ACCESS object (`access`).
 *
 * This is B1's "compare against a closed set". Everything outside the set is a
 * free atom and therefore a failure that needs a human — never a silent pass.
 */
function verdictAtomTruth(atom, binding, denyPin) {
  const b = binding.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const t = atom.trim();
  if (new RegExp(`^${b}$`).test(t)) return denyPin;
  if (new RegExp(`^${b}\\s*(?:===|==)\\s*(?:null|undefined)$`).test(t)) return !denyPin;
  if (new RegExp(`^(?:null|undefined)\\s*(?:===|==)\\s*${b}$`).test(t)) return !denyPin;
  if (new RegExp(`^${b}\\s*(?:!==|!=)\\s*(?:null|undefined)$`).test(t)) return denyPin;
  if (new RegExp(`^(?:null|undefined)\\s*(?:!==|!=)\\s*${b}$`).test(t)) return denyPin;
  if (new RegExp(`^${b}\\s*\\??\\.[\\w$.?]+$`).test(t)) return denyPin;
  return null; // an unmodelled use of the verdict — free, so the ALLOW fails
}

/** `{ t, f }` — can this node be true / be false, under the DENY pinning? */
function canBe(node, binding, denyPin) {
  if (node.opaque !== undefined) return { t: true, f: true };
  if (node.atom !== undefined) {
    const names = new RegExp(`\\b${binding.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(node.atom);
    if (!names) return { t: true, f: true };
    const v = verdictAtomTruth(node.atom, binding, denyPin);
    if (v === null) return { t: true, f: true };
    return { t: v, f: !v };
  }
  if (node.not) { const c = canBe(node.not, binding, denyPin); return { t: c.f, f: c.t }; }
  if (node.and) {
    const cs = node.and.map((x) => canBe(x, binding, denyPin));
    return { t: cs.every((c) => c.t), f: cs.some((c) => c.f) };
  }
  if (node.or) {
    const cs = node.or.map((x) => canBe(x, binding, denyPin));
    return { t: cs.some((c) => c.t), f: cs.every((c) => c.f) };
  }
  return { t: true, f: true };
}

// ── control flow inside a function body ────────────────────────────────────
/** Every `{ … }` region in the body, innermost last for a given index. */
function braceRegions(body) {
  const stack = [];
  const out = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') stack.push(i);
    else if (body[i] === '}') { const o = stack.pop(); if (o !== undefined) out.push([o, i]); }
  }
  return out;
}

function innermostBlock(regions, idx) {
  let best = null;
  for (const [o, c] of regions) {
    if (idx > o && idx < c) {
      if (best === null || o > best[0]) best = [o, c];
    }
  }
  return best;
}

/**
 * Every `if (C) <consequent>` in the body: the condition text, the consequent's
 * `[start, end)`, and whether the consequent is a SINGLE unconditional return.
 */
function ifRegions(body) {
  const out = [];
  const re = /\bif\s*\(/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const open = body.indexOf('(', m.index);
    const close = matchingClose(body, open);
    if (close === -1) continue;
    const cond = body.slice(open + 1, close);
    let i = close + 1;
    while (i < body.length && /\s/.test(body[i])) i += 1;
    let start = i;
    let end;
    let single;
    if (body[i] === '{') {
      end = matchingClose(body, i) + 1;
      const inner = body.slice(i + 1, end - 1).trim();
      single = /^return\b/.test(inner) && splitTop(inner, ';').length <= 1;
    } else {
      // a single statement, up to the next `;` at depth 0
      let d = 0;
      end = body.length;
      for (let k = i; k < body.length; k++) {
        const c = body[k];
        if (c === '(' || c === '[' || c === '{') d += 1;
        else if (c === ')' || c === ']' || c === '}') d -= 1;
        else if (c === ';' && d === 0) { end = k + 1; break; }
      }
      single = /^return\b/.test(body.slice(i, end).trim());
    }
    out.push({ condAt: m.index, cond, start, end, single });
  }
  return out;
}

/** Every `return <expr>;` in a body. */
function returnStatements(body) {
  const out = [];
  const re = /\breturn\b/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    let d = 0;
    let end = body.length;
    for (let i = m.index + 6; i < body.length; i++) {
      const c = body[i];
      if (c === '(' || c === '[' || c === '{') d += 1;
      else if (c === ')' || c === ']' || c === '}') { if (d === 0) { end = i; break; } d -= 1; }
      else if (c === ';' && d === 0) { end = i; break; }
    }
    out.push({ index: m.index, end, expr: body.slice(m.index + 6, end).trim() });
  }
  return out;
}

/**
 * The PATH CONDITION of a return: every enclosing `if` condition, AND the
 * NEGATION of every preceding single-return guard clause in the same block.
 * Returned as a boolean tree plus its normalised text (for pinning).
 */
function pathCondition(body, ifs, regions, at) {
  const parts = [];
  for (const r of ifs) {
    if (at >= r.start && at < r.end) parts.push(`(${norm(r.cond)})`);
  }
  const myBlock = innermostBlock(regions, at);
  for (const r of ifs) {
    if (r.end > at) continue;
    if (!r.single) continue;
    const rBlock = innermostBlock(regions, r.condAt);
    const same =
      (myBlock === null && rBlock === null) ||
      (myBlock !== null && rBlock !== null && myBlock[0] === rBlock[0]);
    if (!same) continue;
    parts.push(`!(${norm(r.cond)})`);
  }
  const text = parts.join(' && ');
  return { text, tree: text ? boolTree(text) : { opaque: '' } };
}

/**
 * Split a returned expression into the VALUES it can evaluate to, each with the
 * extra condition that selects it. Handles ternaries (N5) and `??` / `||`
 * fallbacks. A `return null` model would see none of this.
 */
function valueBranches(expr) {
  const t = expr.trim();
  if (!t) return [{ value: '', cond: null }];
  // top-level ternary
  let d = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') d += 1;
    else if (c === ')' || c === ']' || c === '}') d -= 1;
    else if (d === 0 && c === '?' && t[i + 1] !== '?' && t[i + 1] !== '.' && t[i - 1] !== '?') {
      // find the matching ':' at depth 0, skipping nested ternaries
      let dd = 0;
      let depth = 0;
      for (let k = i + 1; k < t.length; k++) {
        const cc = t[k];
        if (cc === '(' || cc === '[' || cc === '{') depth += 1;
        else if (cc === ')' || cc === ']' || cc === '}') depth -= 1;
        else if (depth === 0 && cc === '?' && t[k + 1] !== '?' && t[k + 1] !== '.') dd += 1;
        else if (depth === 0 && cc === ':' && t[k - 1] !== '?') {
          if (dd === 0) {
            const test = t.slice(0, i).trim();
            const a = valueBranches(t.slice(i + 1, k));
            const b = valueBranches(t.slice(k + 1));
            return [
              ...a.map((x) => ({ value: x.value, cond: x.cond ? `(${test}) && (${x.cond})` : test })),
              ...b.map((x) => ({ value: x.value, cond: x.cond ? `!(${test}) && (${x.cond})` : `!(${test})` })),
            ];
          }
          dd -= 1;
        }
      }
      break;
    }
  }
  for (const op of ['??', '||']) {
    const parts = splitTop(t, op);
    if (parts.length > 1) return parts.flatMap((p) => valueBranches(p));
  }
  // strip a trailing `as T` cast so the value shape is visible
  return [{ value: t.replace(/\s+as\s+[\w$<>\[\]|&. ]+$/, '').trim(), cond: null }];
}

/**
 * ALLOW / DENY / VERDICT for one returned value.
 *
 * THE VERDICT TEST IS IDENTITY, NOT MENTION, and that is the round-4 fix. This
 * used to read `new RegExp(`\\b${binding}\\b`).test(t)` — "the returned
 * expression NAMES the verdict, so it IS the verdict" — which is the same
 * vacuous-satisfaction defect round 3 removed from the ALLOW CONDITIONS (N1: a
 * disjunction mentions the verdict and discards it) left behind in the ALLOW
 * VALUES. An independent review measured the A/B pair, identical but for the
 * returned expression, inserted after the delegation in `authorizeWorkspace`:
 *
 *     if (opts.allowReadRoles === undefined) return null;            exit 1
 *     if (opts.allowReadRoles === undefined) return access && null;  exit 0
 *
 * `access && null` is `null` when the delegate GRANTED and `access` — i.e.
 * `null`/`undefined` — when it REFUSED. It is therefore always falsy, always an
 * ALLOW, and since `allowReadRoles === undefined` is the DEFAULT it is a total
 * cross-tenant bypass of every write-scoped call site. Classifying it 'verdict'
 * made the loop `continue`, so 8d's implication test never ran on it at all.
 *
 * Only the bare binding — `return access;` — is the verdict. Anything BUILT from
 * it is a value this guard has to reason about, not a value it may assume.
 * `x.member` (`return access.workspace`) is deliberately NOT the verdict either:
 * it is an ALLOW whose reachability 8d then proves against the path condition,
 * which is where that proof belongs.
 *
 * `allowIsNull` IS THREE-VALUED, and the third value is round 5. This console
 * carries BOTH ALLOW conventions — `workspace-guard.ts` ALLOWs with `null` while
 * `workspace-list-access.ts` ALLOWs with a non-null value — and which one a
 * function uses is read off its declared return type. When there is no return
 * type to read (see {@link allowIsNullFor}) the guard does not know, so it must
 * not pick: `null` counts as an ALLOW as well, which is the strict direction.
 * Defaulting the unknown case to `false` would have re-opened blocker 3 one level
 * down — the unannotated authorizer would be DERIVED and then its `return null`
 * bypass classified 'deny', so nothing would look at it.
 */
function classifyValue(value, binding, delegate, allowIsNull) {
  const t = value.trim();
  if (!t) return 'deny';
  if (binding && t === binding) return 'verdict';
  if (delegate && new RegExp(`^(?:await\\s+)?${delegate}\\s*\\(`).test(t)) return 'verdict';
  if (/\b(?:NextResponse|workspaceDenialResponse)\b/.test(t)) return 'deny';
  if (/^\{/.test(t) && /(?:^\{|[,{])\s*resp\s*[:,}]/.test(t)) return 'deny';
  // AN OBJECT LITERAL WHOSE EVERY PROPERTY IS THE LITERAL `null` IS A REFUSAL
  // under any convention in this codebase — it carries no document, no role and
  // no session, so nothing downstream can be admitted by it. Added for #3840:
  // `resolveWorkspaceRole` refuses with `{ workspace: null, role: null }`
  // rather than with a bare `null`, and without this every one of its refusals
  // classified 'allow' and 8d accused them of being cross-tenant grants. The
  // rule is deliberately narrow — ONE unmatched property value and it is an
  // ALLOW again — so it cannot clear a grant that carries anything at all.
  if (isAllNullObjectLiteral(t)) return 'deny';
  // A literal `false` is a REFUSAL under every convention in this codebase, and
  // saying so is what makes the TIER-2 (boolean-verdict) population checkable
  // without a false accusation on `if (!access) return false;`.
  if (/^false$/.test(t)) return 'deny';
  if (/^(?:null|undefined)$/.test(t)) return allowIsNull === false ? 'deny' : 'allow';
  return 'allow';
}

/**
 * Is `t` an object literal every one of whose top-level property values is the
 * literal `null`? (`{ workspace: null, role: null }`.)
 *
 * Deliberately TOTAL and deliberately NARROW: every property is parsed, and a
 * single value that is not exactly `null` — a spread, a shorthand, a computed
 * key, a nested object, a call — makes the whole literal an ALLOW again. A
 * refusal that carries nothing cannot admit anyone; anything that carries
 * SOMETHING has to be proved against the delegated verdict like any other grant.
 */
function isAllNullObjectLiteral(t) {
  if (!/^\{[\s\S]*\}$/.test(t)) return false;
  const inner = t.slice(1, -1).trim();
  if (!inner) return false; // `{}` — not a shape this codebase returns; judge it
  for (const part of splitTop(inner, ',')) {
    const m = /^([A-Za-z_$][\w$]*)\s*:\s*null$/.exec(part.trim());
    if (!m) return false;
  }
  return true;
}

/**
 * Which value means ALLOW for a callable whose EXPANDED return type is `t`:
 * `true` (a `NextResponse | null` refusal-carrier, so `null` is the grant),
 * `false` (an access object, so `null` is the refusal), or `null` — UNKNOWN,
 * because there is no annotation to read. See {@link classifyValue} for what the
 * unknown case costs and why it is the safe direction.
 */
function allowIsNullFor(t) {
  if (!(t || '').trim()) return null;
  return /\bNextResponse\b/.test(t);
}

// ── 8a: derive the authorizer set ──────────────────────────────────────────
const authzFiles = walk(AUTHZ_DIR);
const moduleCache = new Map();
const readMasked = (f) => {
  if (!moduleCache.has(f)) moduleCache.set(f, mask(readSource(f)));
  return moduleCache.get(f);
};

/**
 * A WORKSPACE-AUTHORIZATION module: its path says workspace, or it calls one of
 * the chokepoints. This is the set section 8e polices mention-by-mention.
 */
function isWorkspaceAuthzModule(rel, masked) {
  if (/workspace/i.test(rel)) return true;
  if (CHOKEPOINTS.some((n) => new RegExp(`\\b${n}\\s*\\(`).test(masked))) return true;
  return false;
}

/**
 * The candidate set — FOUR independent triggers, so a new authorizer has to dodge
 * all four: it must not live in a `workspace*` module, must not call a
 * chokepoint, must not mention the tenant-admin flag while taking a session, and
 * must not name a workspace/item id in its signature. Each trigger alone would
 * have caught N6a/N6c/N10; the point of four is that none of them is the one
 * thing an author has to remember.
 *
 * ROUND 5 — THE RETURN TYPE IS NO LONGER A PRE-TRIGGER FILTER AT ALL. It used to
 * read `if (!VERDICT_RETURN.test(expanded)) continue;`, which ran BEFORE all four
 * triggers, so the candidate was dropped on a property the author picks freely —
 * structurally the identical mistake round 4 removed for the declaration FORM
 * (R3b). It was measured twice, from both sides of the test:
 *
 *   - NO ANNOTATION AT ALL yields `''`, which fails the test. Byte-identical
 *     env-oid bodies in `workspace-guard.ts`:
 *         export async function authorizeWorkspaceQuick(…): Promise<NextResponse|null>  exit 1
 *         the same with `: Promise<NextResponse | null>` DELETED                        exit 0
 *     and the same pair in `workspace-list-access.ts`. Not an exotic spelling:
 *     `.eslintrc.json` extends only `next/core-web-vitals` and sets neither
 *     `explicit-module-boundary-types` nor `explicit-function-return-type`, and
 *     an unannotated export is the ORDINARY case here, not the odd one. Measured
 *     by `node scripts/ci/count-exported-fn-annotations.mjs`, whose
 *     population is every `export [default] [async] function <name>(…)`
 *     declaration in apps/fiab-console (*.ts/*.tsx, excluding node_modules,
 *     .next, dist, build, coverage and __generated__). Re-run 2026-12-20 at
 *     origin/main f0cac538f on a clean worktree (#4358): files=6936,
 *     annotated=9455, unannotated=3111, total=12566. The 2026-09-07 run read
 *     6129 files / 11687 declarations / 3198 unannotated / 8489 annotated and
 *     was already stale at its own head (re-run: 6138 / 11699 / 3202 / 8497).
 *     Any commit touching the console moves these, so treat the figures as
 *     "of that sha", and re-run the script rather than trusting them. The earlier text
 *     here cited 2999/7719 with no population and no command; #3850 residual 1
 *     is that a number stated as established and never re-derived goes stale
 *     silently, and the re-derivation is now a script anyone can re-run rather
 *     than a figure to trust.
 *   - A NON-VERDICT ANNOTATION does the same:
 *     `export async function canListWorkspace(…): Promise<boolean>` with an
 *     env-oid `return true` exited 0, and a boolean verdict is an ordinary
 *     authorizer shape, not an exotic one.
 *
 * SO THE RETURN TYPE NOW SELECTS A TIER, NEVER A DROP:
 *
 *   tier 1 `verdict`  — the annotation matches VERDICT_RETURN, or there is no
 *                       readable annotation. Fully checked: delegation, prologue
 *                       pins (8b), verdict-binding soundness (8c) and the ALLOW
 *                       implication test (8d).
 *   tier 2 `other`    — a readable annotation that is not a verdict type, most
 *                       often `boolean`. Checked for DELEGATION, for PROLOGUE
 *                       ALLOWs and for binding soundness — which is where every
 *                       measured bypass in rounds 3-5 actually sat — but 8d's
 *                       post-delegation implication test is applied only to the
 *                       ALLOWs whose value never MENTIONS the delegated verdict.
 *                       STATED AS A LIMIT, not as coverage: for a boolean
 *                       authorizer the returned expression IS the verdict in
 *                       another form (`return access !== null`), and this guard's
 *                       condition model reasons about the verdict by name in the
 *                       CONDITION, not in the value. Judging those would either
 *                       accuse correct code or, if the value were folded into the
 *                       path condition, re-open R1b (`return access && null`).
 *                       So the residual is named: a tier-2 authorizer that grants
 *                       AFTER the delegation with a value that mentions the
 *                       verdict is NOT proved here. The specs are the backstop.
 *
 * COST, measured rather than assumed (`temp/probe-triggers.mjs` shape): on this
 * tree the change adds 15 candidates in `lib/auth`, all tier 2, every one of them
 * classified in NON_AUTHORIZERS below with a reason checkable against its file.
 * The three unannotated exports (`pat.ts::parseToken`, `pat.ts::parseAuthHeader`,
 * `pdp/authorize.ts::constructor`) fire no trigger and so add nothing.
 */
const candidates = [];
for (const file of authzFiles) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  const masked = readMasked(file);
  const inAuthzModule = isWorkspaceAuthzModule(rel, masked);
  const namesAdminFlag = ISADMIN.test(masked);
  for (const fn of exportedFunctions(masked)) {
    const expanded = expandReturnType(masked, fn.returnType);
    const readable = expanded.trim().length > 0;
    const tier = !readable || VERDICT_RETURN.test(expanded) ? 'verdict' : 'other';
    const trigger =
      (inAuthzModule && 'module') ||
      (namesAdminFlag && /\bSessionPayload\b/.test(fn.params) && 'admin-flag') ||
      (WORKSPACE_PARAM.test(fn.params) && 'signature') ||
      null;
    if (!trigger) continue;
    const label = readable ? (tier === 'verdict' ? trigger : `${trigger}:other-return`) : `${trigger}:no-return-type`;
    candidates.push({ file, rel, masked, fn, expanded, tier, trigger: label });
  }
}

const chokepointReturn = new Map();
for (const file of authzFiles) {
  const masked = readMasked(file);
  for (const name of CHOKEPOINTS) {
    if (chokepointReturn.has(name)) continue;
    const span = functionSpan(masked, name);
    if (span && new RegExp(`function\\s+${name}\\s*[(<]`).test(masked)) {
      chokepointReturn.set(name, expandReturnType(masked, span.returnType));
    }
  }
}

/**
 * The truthiness of a delegation's RESULT when the delegate DENIED — derived
 * from the delegate's own declared return type, never assumed. A delegate whose
 * refusal is a `NextResponse` denies with a TRUTHY value; one whose grant is an
 * access object denies with `null`.
 */
function denyPinFor(delegate) {
  const t = chokepointReturn.get(delegate);
  if (!t) return { pin: null, why: `the declared return type of ${delegate} could not be read` };
  if (!/\|\s*null\b|\bnull\s*\|/.test(t)) {
    return { pin: null, why: `${delegate} does not return \`X | null\`, so its verdict has no modelled truthiness` };
  }
  return { pin: /\bNextResponse\b/.test(t), why: null };
}

const usedNonAuthorizers = new Set();
const nonAuthorizerPinsUsed = new Set();
const usedProloguePins = new Set();
const usedPostPins = new Set();
const authorizerNames = [];
const checkedKeys = new Set();
const checkedDigests = new Map();

for (const c of candidates) {
  const key = `${c.rel}:${c.fn.name}`;
  if (NON_AUTHORIZERS.has(key)) {
    usedNonAuthorizers.add(key);
    // #3850 — the exemption clears the FUNCTION THAT WAS REVIEWED, not the name.
    const pinned = NON_AUTHORIZER_BODY_PINS.get(key);
    const actual = functionBodyDigest(readFileSync(c.file, 'utf8'), c.fn);
    nonAuthorizerPinsUsed.add(key);
    if (pinned === undefined) {
      fail(
        `NON_AUTHORIZERS entry \`${key}\` has NO body pin. Every exemption here is ` +
          'content-pinned (#3850) so it cannot outlive the body it was written about — a ' +
          'reason string stays true-sounding while the code under it moves, which is this ' +
          `family's whole shape. Add \`['${key}', '${actual}'],\` to NON_AUTHORIZER_BODY_PINS ` +
          'after reading the function and confirming it is still not an authorizer.',
      );
    } else if (pinned !== actual) {
      fail(
        `NON_AUTHORIZERS entry \`${key}\` is pinned to body \`${pinned}\` but the function now ` +
          `digests to \`${actual}\`. The exemption was written about a DIFFERENT body than the ` +
          'one on disk. Re-read it: does the reason above still describe what the function does, ' +
          'and is it still not deciding workspace access? Only then update the pin, in the same ' +
          'commit as the change that moved it, and say so in the PR. Section 8 `continue`s past ' +
          'this function entirely, so a wrong answer here is not caught anywhere else.',
      );
    }
    continue;
  }
  authorizerNames.push(`${c.fn.name}[${c.trigger}]`);
  checkedKeys.add(key);
  // #3850 residual 3 — record WHICH BODY satisfied a REQUIRED_AUTHORIZERS entry,
  // so 8i can assert the identity of the function it says is being checked and
  // not merely that something answered to the name.
  if (REQUIRED_AUTHORIZERS.has(key)) {
    checkedDigests.set(key, functionBodyDigest(readFileSync(c.file, 'utf8'), c.fn));
  }

  const body = c.fn.body;
  const allowIsNull = allowIsNullFor(c.expanded);

  // Which chokepoint does it delegate to? (Never itself.)
  let delegate = null;
  let span = null;
  for (const name of CHOKEPOINTS) {
    if (name === c.fn.name) continue;
    const spans = callArgSpans(body, name);
    if (spans.length > 0 && (span === null || spans[0][2] < span[2])) {
      delegate = name;
      span = spans[0];
    }
  }
  if (!delegate) {
    fail(
      `${c.rel}: ${c.fn.name}() returns a workspace/item authorization verdict ` +
        `(\`${norm(c.fn.returnType).slice(0, 60)}\`) but delegates to NONE of ` +
        `${CHOKEPOINTS.join(' / ')}. It is therefore deciding workspace access on its ` +
        'own, which is #3825. Either route the decision through ' +
        'resolveWorkspaceAccessByOid, or classify it in NON_AUTHORIZERS in this guard ' +
        'WITH the reason a reviewer can check against the file.',
    );
    continue;
  }
  if (delegate === 'resolveWorkspaceAccessByOid' && !/tenantAdmin\s*:/.test(body.slice(span[0], span[1]))) {
    fail(
      `${c.rel}: ${c.fn.name} does not pass \`tenantAdmin\` to the resolver. ` +
        'The repaired boundary (step 6) then never runs for an admin, so the admin-open ' +
        'path is either dead or decided somewhere else.',
    );
  }

  const { pin: denyPin, why } = denyPinFor(delegate);
  if (denyPin === null) {
    fail(`${c.rel}: ${c.fn.name} delegates to ${delegate}, but ${why} — this guard cannot prove its ALLOWs follow from the verdict.`);
    continue;
  }

  // The identifier the verdict is bound to, if it is bound at all.
  const bindM = new RegExp(
    `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${delegate}\\s*\\(`,
  ).exec(body);
  const binding = bindM ? bindM[1] : null;

  const ifs = ifRegions(body);
  const regions = braceRegions(body);
  const returns = bodyReturns(c.fn);

  const prologueAllows = [];
  const postAllows = [];
  for (const r of returns) {
    for (const br of valueBranches(r.expr)) {
      const kind = classifyValue(br.value, binding, delegate, allowIsNull);
      if (kind !== 'allow') continue;
      const pc = pathCondition(body, ifs, regions, r.index);
      const condText = br.cond ? (pc.text ? `${pc.text} && (${norm(br.cond)})` : norm(br.cond)) : pc.text;
      const rec = { r, br, condText, tree: condText ? boolTree(condText) : { opaque: '' } };
      // A concise arrow body is ONE expression that necessarily contains the
      // delegation, so its implicit return is post-delegation however the
      // indices fall — calling it a prologue ALLOW would be an untrue message.
      if (!c.fn.exprBody && r.index < span[2]) prologueAllows.push(rec);
      else postAllows.push(rec);
    }
  }

  // 8b — PRE-DELEGATION ALLOWs are pinned by POSITION: the whole prologue text,
  //      from the opening brace through the LAST of them.
  if (prologueAllows.length > 0) {
    const last = prologueAllows[prologueAllows.length - 1];
    const observed = norm(body.slice(0, last.r.end + 1));
    const pin = PROLOGUE_PINS.get(key);
    if (!pin) {
      fail(
        `${c.rel}: ${c.fn.name} ALLOWs BEFORE it delegates to ${delegate}() — ` +
          `${prologueAllows.length} such return(s). An ALLOW decided before the tenant ` +
          'decision is #3825 exactly. If it is genuinely sound, pin its PROLOGUE in ' +
          `PROLOGUE_PINS in this guard under \`${key}\` with the reason. Observed ` +
          `prologue:\n        ${observed}`,
      );
    } else {
      usedProloguePins.add(key);
      if (norm(pin.text) !== observed) {
        fail(
          `${c.rel}: ${c.fn.name}'s pinned PRE-DELEGATION prologue CHANGED. The pin covers ` +
            'everything from the opening brace through the last ALLOW that precedes the ' +
            'delegation, because pinning only the ALLOW’s condition text let its INPUT ' +
            'be forged one line above it while the condition stayed byte-identical (N7), ' +
            'and let a SECOND copy of the same condition inherit the exemption (N9).' +
            `\n        pinned:   ${norm(pin.text)}` +
            `\n        observed: ${observed}`,
        );
      }
    }
  }

  // 8c — THE VERDICT BINDING MUST BE A SINGLE IMMUTABLE `const`.
  //
  // Everything below reasons about the ALLOW conditions by NAME: an atom that
  // mentions `denied` is treated as the delegated verdict. That inference is only
  // sound while the name means one thing for the whole body. Found by the author
  // of this round while trying to defeat the check above (N12): with the ALLOW
  // conditions left completely alone,
  //
  //     if (opts.itemType === 'lakehouse') { const denied = null; if (!denied) return null; }
  //
  // SHADOWS the verdict — the path condition `(opts.itemType === 'x') && (!denied)`
  // is unsatisfiable under the DENY pinning, so the implication test PASSED it,
  // and it was a live cross-tenant ALLOW (the itemType sweep in the #3825 spec is
  // what caught it). A re-ASSIGNMENT (`denied = null`) is the same defect one
  // keyword away. Both are now refused outright rather than reasoned about.
  //
  // Checked AFTER the prologue pin, not before, so that an unsound binding does
  // not suppress that verdict and make its staleness report assert something the
  // guard never established (R7).
  let bindingSound = true;
  if (binding !== null) {
    const b = binding.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const decls = body.match(new RegExp(`(?:const|let|var)\\s+${b}\\b`, 'g')) ?? [];
    const isConst = new RegExp(`const\\s+${b}\\s*(?::[^=]*)?=\\s*(?:await\\s+)?${delegate}\\s*\\(`).test(body);
    const assigns = [];
    const aRe = new RegExp(`\\b${b}\\s*=(?!=)`, 'g');
    let am;
    while ((am = aRe.exec(body)) !== null) {
      const before = body.slice(Math.max(0, am.index - 12), am.index);
      if (!/\b(?:const|let|var)\s+$/.test(before)) assigns.push(am.index);
    }
    if (!isConst || decls.length !== 1 || assigns.length > 0) {
      bindingSound = false;
      fail(
        `${c.rel}: ${c.fn.name}'s delegated verdict \`${binding}\` is not a single immutable ` +
          `\`const\` (declarations: ${decls.length}, re-assignments: ${assigns.length}, ` +
          `bound with const: ${isConst}). Every ALLOW below is judged by whether its condition ` +
          `reads \`${binding}\` — which is only meaningful while that name refers to ONE value. ` +
          'A shadowing re-declaration in an inner block, or a re-assignment, makes a condition ' +
          'that LOOKS like it reads the verdict read something else entirely (N12). Keep the ' +
          `\`const ${binding} = await ${delegate}(…)\` shape and derive anything else from it ` +
          'under a different name.',
      );
    }
  }

  // 8d — every POST-DELEGATION ALLOW must be UNREACHABLE when the delegate said
  //      no. This is the check that does not care what the bypass calls itself.
  const pins = POST_DELEGATION_PINS.get(key) ?? [];
  for (const a of bindingSound ? postAllows : []) {
    // TIER 2 (a readable, non-verdict return type — see 8a): the returned VALUE
    // is the verdict in another form, e.g. `return access !== null` for a
    // `Promise<boolean>` authorizer. This guard reasons about the verdict by name
    // in the CONDITION, not in the value, so judging those would either accuse
    // correct code or — if the value were folded into the path condition —
    // re-open R1b, where `return access && null` is always falsy and therefore
    // always an ALLOW. A tier-2 ALLOW whose value NEVER MENTIONS the verdict is
    // still judged, because such a grant cannot follow from a verdict it does not
    // read. The rest is a stated limit, not coverage.
    if (
      c.tier === 'other' &&
      binding !== null &&
      new RegExp(`\\b${binding.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(a.br.value)
    ) {
      continue;
    }
    if (binding === null) {
      fail(
        `${c.rel}: ${c.fn.name} ALLOWs after calling ${delegate}() without binding its ` +
          'result, so this guard cannot tell an ALLOW that reflects the delegated verdict ' +
          `from one that overrides it. Keep the \`const x = await ${delegate}(…)\` shape.`,
      );
      break;
    }
    const reach = canBe(a.tree, binding, denyPin);
    if (reach.t === false) continue; // provably impossible while the delegate denied
    const hit = pins.find((p) => norm(p.cond) === a.condText && norm(p.ret) === norm(a.br.value));
    if (hit) {
      usedPostPins.add(`${key}|${norm(hit.cond)}`);
      // 8d-R4 — THE PIN MUST COVER THE BOUNDARY ITS REASON CLAIMS TO PIN. A
      // `cond` + `ret` pair is a pin on what the grant SAYS, not on the checks
      // that stand between the delegation and it. Measured: deleting the
      // item-grant path's whole tid comparison
      //
      //     if (tid) { const wsDoc = await readWorkspaceById(item.workspaceId);
      //                if (wsDoc?.tid && wsDoc.tid !== tid) return null; }
      //
      // left both pinned strings BYTE-IDENTICAL and the guard exited 0 — because
      // a non-single-return `if` block contributes nothing to a path condition.
      // The pin's own reason said "removing that boundary … is a red build",
      // which the guard did not establish: an R7 violation inside the guard.
      // `region` closes it the way PROLOGUE_PINS does, by POSITION: the whole
      // masked span from the end of the delegation call through the end of this
      // ALLOW. Same trade, stated plainly — ANY edit in that span fails this
      // guard until it is re-pinned, which is the point.
      const observedRegion = norm(body.slice(span[1], a.r.end + 1));
      if (!hit.region) {
        fail(
          `POST_DELEGATION_PINS entry \`${key}\` (cond \`${norm(hit.cond)}\`) carries no ` +
            '`region`, so it pins only what the grant RETURNS and nothing about the checks ' +
            'between the delegation and it. Add the region below verbatim:' +
            `\n        region: ${observedRegion}`,
        );
      } else if (norm(hit.region) !== observedRegion) {
        fail(
          `${c.rel}: ${c.fn.name}'s pinned POST-DELEGATION region CHANGED. The pin covers ` +
            'everything from the end of the delegation call through the end of the pinned ' +
            'ALLOW, because pinning only the condition and the returned value let the tenant ' +
            'boundary BETWEEN them be deleted outright with both strings byte-identical.' +
            `\n        pinned:   ${norm(hit.region)}` +
            `\n        observed: ${observedRegion}`,
        );
      }
      continue;
    }
    const line = body.slice(0, a.r.index).split('\n').length;
    fail(
      `${c.rel}: ${c.fn.name} (body line ${line}) can ALLOW while ${delegate}() DENIED.` +
        `\n        path condition: ${a.condText || '(none — unconditional)'}` +
        `\n        returns:        ${norm(a.br.value).slice(0, 120)}` +
        `\n        The ALLOW must be IMPLIED by the delegated verdict \`${binding}\` — the ` +
        'condition has to be false whenever the delegate refused. A disjunction that ' +
        'MENTIONS the verdict does not qualify (N1/N2/N4b), and neither does a use of it ' +
        'this guard cannot model (only `x`, `!x`, `x === null`, `x == null`, ' +
        '`x !== null` and `x.member` are modelled). If this ALLOW is a genuine second ' +
        `grant path, pin it in POST_DELEGATION_PINS under \`${key}\` with the reason.`,
    );
  }
}

// 8e — the tenant-admin flag may be COMPUTED and PASSED DOWN; it may not be
//      turned into a value that leaves the delegation. Scanned over the WHOLE
//      masked module, not just the authorizer bodies: the round-3 review moved
//      the bypass one hop into a module-level helper returning a boolean, and a
//      scan of `functionBody(guard, <named authorizer>)` saw nothing (N4b).
for (const file of authzFiles) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  const masked = readMasked(file);
  if (!ISADMIN.test(masked)) continue;
  if (!isWorkspaceAuthzModule(rel, masked)) continue;
  const spans = CHOKEPOINTS.flatMap((n) => callArgSpans(masked, n));
  const fns = declaredFunctions(masked);
  const ifs = ifRegions(masked);

  for (const at of indicesOf(masked, ISADMIN)) {
    if (spans.some(([a, b]) => at >= a && at < b)) continue; // passed DOWN — fine
    // …or handed to the resolver through an options object, which is the same
    // thing one indirection later: `{ … tenantAdmin: isTenantAdmin(s) }`.
    if (/\btenantAdmin\s*:\s*$/.test(masked.slice(Math.max(0, at - 40), at))) continue;

    const owner = fns
      .filter((f) => at > f.bodyStart && at < f.bodyEnd)
      .sort((a, b) => b.bodyStart - a.bodyStart)[0];
    const line = masked.slice(0, at).split('\n').length;

    // A NARROWING GATE is allowed: the mention sits in an `if` condition, and
    // every ALLOW inside the region that `if` governs is IMPLIED BY THE DELEGATED
    // VERDICT — i.e. provably impossible while the delegate refused. That is
    // `resolveAdminWorkspace`'s "who may reach the admin plane" test, which must
    // stay (without it a shared-ACL member reaches /git, /cmk, /identity, …).
    //
    // ROUND 4 — THIS EXEMPTION USED TO BE ACCIDENTAL RATHER THAN REASONED, and
    // that is recorded rather than quietly fixed. It asked only whether the
    // governed region contained an ALLOW at all, using the same `classifyValue`
    // that treated any value MENTIONING the verdict as BEING the verdict. So
    // `resolveAdminWorkspace`'s gate passed not because its grant follows from
    // the delegation but because the guard could not SEE the grant: the region's
    // one ALLOW returns `{ session, ws: access.workspace, … }`, which names
    // `access` and was classified 'verdict'. With that classifier repaired the
    // presence test alone turns the clean tree RED at the real, sound gate —
    // measured, `workspace-guard.ts:465` — while still admitting any grant whose
    // VALUE mentions the binding and discards it, e.g. an in-gate
    // `return access !== undefined;`, which is TRUE exactly when the resolver
    // said no. The presence test therefore had both error directions at once.
    //
    // The reachability test is 8d's, applied to the governed region: same
    // `pathCondition` + `canBe`, same deny-pinning derived from the delegate's own
    // return type. An ALLOW the guard cannot tie to the verdict — no binding, no
    // modelled deny-truthiness, or a condition it cannot model — counts as a
    // grant, which is the strict direction.
    const gate = ifs.find((r) => {
      const open = masked.indexOf('(', r.condAt);
      return at > open && at < open + r.cond.length + 1;
    });
    if (gate && owner) {
      const allowIsNull = allowIsNullFor(expandReturnType(masked, owner.returnType));
      let delegate = null;
      let bind = null;
      for (const n of CHOKEPOINTS) {
        if (n === owner.name) continue;
        if (callArgSpans(owner.body, n).length > 0) { delegate = n; break; }
      }
      if (delegate) {
        const bm = new RegExp(
          `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:await\\s+)?${delegate}\\s*\\(`,
        ).exec(owner.body);
        bind = bm ? bm[1] : null;
      }
      const gDenyPin = delegate ? denyPinFor(delegate).pin : null;
      const governed = masked.slice(gate.start, gate.end);
      const gIfs = ifRegions(governed);
      const gRegions = braceRegions(governed);
      const grants = returnStatements(governed).some((r) =>
        valueBranches(r.expr).some((br) => {
          if (classifyValue(br.value, bind, delegate, allowIsNull) !== 'allow') return false;
          if (bind === null || gDenyPin === null) return true; // nothing to imply it FROM
          const pc = pathCondition(governed, gIfs, gRegions, r.index);
          const cond = br.cond
            ? (pc.text ? `${pc.text} && (${norm(br.cond)})` : norm(br.cond))
            : pc.text;
          return canBe(cond ? boolTree(cond) : { opaque: '' }, bind, gDenyPin).t;
        }),
      );
      if (!grants) continue; // a narrowing gate, never a grant of its own
    }

    fail(
      `${rel}:${line}: isTenantAdmin is consulted OUTSIDE every delegation argument, in ` +
        `${owner ? `${owner.name}()` : 'module scope'}. The flag may be COMPUTED and PASSED ` +
        'DOWN (`tenantAdmin: isTenantAdmin(session)`) or used as a NARROWING GATE — an `if` ' +
        'every ALLOW inside which is IMPLIED by the delegated verdict, i.e. impossible while ' +
        'the delegate refused. Anything else turns the admin flag back into an access ' +
        'decision taken above the tenant boundary, which is #3825. A helper that returns it ' +
        'as a boolean counts (N4b): inline the call into the delegation argument instead. ' +
        'Mentioning the verdict in the granted VALUE does not make the grant follow from it ' +
        '(`return access !== undefined` is true exactly when the delegate said no).',
    );
  }
}

// 8f. The unfiltered cross-partition loader must not be reachable from an
//     authorization decision in this module. `loadWorkspaceAdmin` is a bare
//     `SELECT * FROM c WHERE c.id = @id`; returning its result past the boundary
//     is what made `resolveAdminWorkspace` cross-tenant.
const guardSrc = readSource(GUARD_FILE);
const guard = mask(guardSrc);
if (/\bloadWorkspaceAdmin\b/.test(guard)) {
  fail(
    `${GUARD_FILE}: references loadWorkspaceAdmin — an unfiltered cross-partition workspace ` +
      'read inside the module that authorizes workspace access (#3825). Resolve through ' +
      'resolveWorkspaceAccessByOid so the document is filtered by the tenant boundary.',
  );
}

// 8g. `resolveAdminWorkspace` — the isTenantAdmin GATE stays (without it a
//     shared-ACL member reaches the admin plane), and it must sit IN FRONT of
//     the resolver, never conclude the decision after it.
const rawBody = functionBody(guard, 'resolveAdminWorkspace');
if (!rawBody) {
  fail(`${GUARD_FILE}: resolveAdminWorkspace not found — the guard is pointed at the wrong symbol.`);
} else {
  const span = callArgSpan(rawBody, 'resolveWorkspaceAccessByOid');
  const gates = indicesOf(rawBody, ISADMIN);
  if (!span) {
    fail(
      `${GUARD_FILE}: resolveAdminWorkspace does not call resolveWorkspaceAccessByOid — it is ` +
        'resolving a workspace document for a tenant admin without the tenant boundary (#3825).',
    );
  } else {
    for (const at of gates) {
      if (at > span[0]) {
        fail(
          `${GUARD_FILE}: resolveAdminWorkspace consults isTenantAdmin AFTER the resolver. ` +
            'The flag may gate who reaches the admin plane; it must not be what answers ' +
            'whether this workspace is theirs.',
        );
      }
    }
  }
  if (gates.length === 0) {
    fail(
      `${GUARD_FILE}: resolveAdminWorkspace lost its isTenantAdmin gate. Every non-null ` +
        'resolver verdict is accepted inside that gate, so removing it newly admits a ' +
        'shared-ACL member to /git, /cmk, /identity, /networking and /storage-metrics.',
    );
  }
}

// 8h. Repo-wide shape scan — the net for the NEXT module, outside `lib/auth`.
//     No workspace-scoped function anywhere in the console may grant purely on
//     the admin flag. The scope test is PER FUNCTION, on its signature — not per
//     file. `requireTenantAdmin` (feature-gate.ts) is the legitimate use of this
//     shape: an org-wide surface with no workspace in play, so nothing to
//     compare a tenant against. `assertItemAccess`
//     (items/[type]/[id]/security-roles/route.ts) takes `(session, itemId,
//     itemType)` and is likewise out of THIS guard's subject — it is an
//     item-scoped sibling of the same class, reported separately rather than
//     smuggled into a tenant-boundary guard behind an excuse.
//
//     KNOWN LIMITS, stated rather than implied:
//       - ROUND 4 CORRECTED A DISCLOSURE THAT NO LONGER DESCRIBES A LIMIT. This
//         used to read "this walks `function NAME(…)` declarations only; the same
//         shape inside an arrow-function const is not seen" — true when written,
//         and the measured cost of it was that `export const f = async (…) => {…}`
//         exited 0 with the byte-identical `export async function` at exit 1. The
//         finder now covers `function` declarations, `const`/`let`/`var` arrows
//         (block AND concise bodies), `= async function`, object-literal and class
//         METHODS, an anonymous `export default function`, and (round 5) a
//         declaration exported by a later `export default <ident>;`.
//
//         ROUND 5 RETRACTS THE NUMBERS ROUND 4 PUT HERE. That sentence read
//         "17835 declarations before, 21050 after, with ZERO true drops". The
//         "after" reproduces; NOTHING ELSE IN IT DOES. Re-measured by running each
//         version's OWN `declaredFunctions` over its OWN `files` population and
//         diffing the SETS keyed `(file, name)` — never the net totals, which is
//         the whole mistake. REPRODUCE IT:
//
//             node scripts/ci/measure-tid-guard-decl-sets.mjs \
//                  8c3c4222 821de681 WORKTREE
//
//             8c3c4222 (round 3)  files 4103  rows 17958  unique 17943
//             821de681 (round 4)  files 4103  rows 21050  unique 20693
//             WORKTREE (round 5)  files 4103  rows 22653  unique 22310
//             IN round3 AND NOT IN round4: 137   (round 4 claimed 2, "zero true")
//             IN round3 AND NOT IN round5:   1
//             IN round4 AND NOT IN round5:  66
//
//         So the "before" was 17958 rows / 17943 unique, not 17835, and 137
//         declarations went MISSING while the net total went UP by 3092. Real
//         losses included `lib/azure/arm-client.ts :: armUrl`,
//         `lib/api/query-cache-headers.ts :: etagMatches`,
//         `app/api/storage/_lib/validate.ts :: isSafePrefix` and
//         `app/api/items/dbt-job/[id]/run/route.ts :: POST`. That is the shape
//         `csa_loom_route_toolkit_ratchet_perkey_is_the_teeth` exists to flag: a
//         total that moves the reassuring way over coverage that moved the other
//         way. An exemption or a disclosure that states as fact something it never
//         established is the R7 defect one level up, inside the guard.
//
//         WHAT IS TRUE NOW, each line reproducible from the command above:
//           * 136 of those 137 are recovered (137 - 1). They were all ONE
//             mechanism, the missing regex-literal case in `mask`.
//           * exactly ONE round3 declaration is still not found:
//             `lib/editors/phase3/eventhouse-editor.tsx :: wrapping`, which is the
//             words "stored function wrapping <code>external_table()</code>" in
//             JSX PROSE. Refusing it is correct.
//           * the 66 round4 -> round5 drops are NOT losses, and each is named so
//             the claim is checkable. 56 of them are literally called `async`:
//             round 4's method pattern read the `async` in
//             `export const POST = withWorkspaceOwner(TYPE, async (req) => {…})`
//             as an identifier, and branch 2b now claims that body under the REAL
//             exported name — `app/api/transform/[id]/run/route.ts :: async`
//             became `:: POST`, 56 route handlers over. The other 10 are round-4
//             FALSE POSITIVES of the regex mechanism read from the other side: a
//             `const x = (…).replace(/^https?:\/\//, '')`-shaped VARIABLE whose
//             mangled line looked like a callable head — `COUNT_BIG`, `MAX`
//             (dataflow/profile/route.ts), `account` x2 (lakehouse-shortcut,
//             spark-environment libraries), `dir` (git-integration-client),
//             `webhookReceivers` (monitor-client), `isSqlDb`
//             (pe-subresource-groups), `NVARCHAR` (rls-compiler), `host`
//             (shortcut-client), `ON` (unity-catalog compiler). None is a
//             function; four are SQL text inside a template literal.
//
//         What is STILL outside the finder, stated as a limit and not as zero: a
//         callable reached only through a computed property
//         (`obj['authorize'] = …`), a type annotation that spans a newline, a
//         wrapped arrow bound to a LOCAL inside another function (the MODULE-LEVEL
//         one is now seen — see `wrappedCallable`), and a `{ a: string }` object
//         RETURN TYPE, whose brace is taken for the body brace — the last of these
//         makes the "body" a type literal and the assertions over it vacuous, so
//         it is a blind spot, not a false accusation.
//       - IT KEYS ON THE `isTenantAdmin(` TOKEN, so a bypass that re-derives the
//         admin verdict without naming it — measured example
//         `if (session.claims.oid === process.env.LOOM_TENANT_ADMIN_OID) return null;`
//         — is INVISIBLE here.
//
//         ROUND 5 CORRECTS THE SENTENCE THAT FOLLOWED. It read "Inside
//         `lib/auth/**` sections 8a-8e catch that variant structurally", full stop,
//         and that was not true as written: blockers 1, 3 and 4 of the round-5
//         review, and should-fix 6, were ALL inside `lib/auth`, ALL re-derived the
//         admin verdict from an env-var oid without the token, and ALL exited 0.
//         What is true, and was verified by measuring it: 8e catches the
//         `isTenantAdmin`-NAMING variant regardless of return type (exit 1), and
//         8a-8e catch the env-oid variant ONLY WHEN THE DERIVATION ACTUALLY SEES
//         THE FUNCTION — which is precisely what those blockers broke and what
//         section 8i now turns into a red build. Everywhere ELSE in the repo THE
//         SPECS ARE THE BACKSTOP, not this scan. Do not read a green 8h as "no
//         bypass"; read it as "no bypass of the shapes 8h can see".
//       - the signature filter is what let N6c through inside `lib/auth`; that
//         file set no longer depends on it (8a derives by module, not by
//         parameter name). Out here the filter stays, and this limit with it:
//         MEASURED on this tree, 15 functions carry the admin-flag-grants-alone
//         shape and 14 of them are NOT workspace-scoped by signature, so 8h never
//         opens them. The 15th is `resolveAdminWorkspace`, which 8a-8e own. A
//         route-level authorizer that calls its parameter `id` is therefore
//         outside 8h, exactly as N6c was outside the old section 8. (The count was
//         14 in round 4 and moved to 15 because an UNANNOTATED `return null` is no
//         longer assumed to be a refusal — see `allowIsNullFor`.)
// ── 8h SCOPE NET — #3877, AND THE BYPASS IT WAS BLIND TO ────────────────────
//
// This was `/\bworkspace(Id|_id)?\b/i`, tested against `fn.params`, and that ONE
// regex is why #3855 shipped and stayed. The bypass sat at
// `app/api/items/[type]/[id]/security-roles/route.ts` in
//
//     async function assertItemAccess(session, itemId, itemType) {
//       if (isTenantAdmin(session)) return null;      // null == AUTHORIZED
//
// — the exact shape 8h exists to find, on a route whose POST/PUT/DELETE write
// REAL ADLS Gen2 POSIX ACLs. Its parameters are `session, itemId, itemType`.
// There is no `workspace` token anywhere in them, so the loop `continue`d one
// line before it would have judged it, and the guard printed OK.
//
// MEASURED ON THE TREE THAT CARRIED THE BYPASS: 15 functions had the
// admin-grants-alone shape and the scope net admitted ONE (`resolveAdminWorkspace`,
// which then hit the `lib/auth/` skip below and was judged by 8a-8e instead). So
// section 8h's effective population was ZERO — it was green because it looked at
// nothing, which is the failure mode this file names as its worst
// (`csa_loom_mutation_that_does_not_move_the_verdict`).
//
// THE NET IS NOW {@link WORKSPACE_PARAM} — the SAME constant 8a's tier-2
// signature trigger uses. One definition, so the "which signatures are in scope"
// question cannot be answered two ways in one file and drift apart later.
// MEASURED, both directions: widening it admits exactly ONE further function on
// this tree — `assertItemAccess`, the #3855 bypass — and no other, so it is a
// targeted repair rather than a blanket that would need new exemptions.
//
// WHAT IT STILL DOES NOT SEE, NAMED RATHER THAN ROUNDED TO ZERO. It is a
// PARAMETER-NAME net, so a function that takes the workspace id as `id` is
// outside it — the limit the round-4 note below already stated, and the reason
// `ADMIN_SHAPE_UNSCOPED` exists: every admin-shape function the net does NOT
// admit is enumerated there with a reason, so the blind set is a reviewed,
// ratcheted list instead of a silence. Widening the net to a bare `\bid\b`
// was measured and rejected: it admits the four `props: { params: Promise<{ id:
// string }> }` handlers whose `isTenantAdmin` gate NARROWS after
// `resolveAdminWorkspace` has already resolved the workspace, i.e. four wrong
// accusations, which is how a guard gets weakened later.
const ADMIN_GRANT_SCOPE = WORKSPACE_PARAM;

/**
 * THE ADMIN VERDICT, RESOLVED BY SHAPE RATHER THAN BY SPELLING (#4006).
 *
 * WHAT WAS MEASURED. The admin-grant detector was `ISADMIN` — the literal
 * `/\bisTenantAdmin\s*\(/` — tested against the PATH-CONDITION TEXT of an
 * allowing return. On a NEW route file (the stale-pin arm below only re-checks
 * routes already in the census, so a new file gets nothing), five rewrites of
 * the identical grant all exited 0 with `OK` printed over them:
 *
 *     rewrite                                             before   after
 *     ---------------------------------------------------------------------
 *     canonical  if (isTenantAdmin(session)) return null;   RED      RED
 *     hoisted    const a = isTenantAdmin(s); if (a) …       exit 0   RED
 *     aliased    import { isTenantAdmin as isAdmin }        exit 0   RED
 *     namespace  import * as gate; if (gate[K](s)) …        exit 0   RED
 *     env-oid    s.claims.oid === process.env.LOOM_…_OID    exit 0   RED
 *     ternary    return isTenantAdmin(s) ? null : deny;     exit 0   RED
 *
 * The certify route's own header already documented the fragility from the other
 * side — "`isTenantAdmin(session)` IS DELIBERATELY INLINE IN THE `if`, not
 * hoisted … hoisting it reads better and would make the guard blind to this
 * decision". A guard whose correctness depends on every future author
 * remembering not to hoist is keyed to a spelling, and this repo's most repeated
 * finding is exactly that (`csa_loom_guard_keyed_to_the_unsafe_pattern`).
 *
 * WHAT REPLACES IT, and why each part is a SHAPE:
 *
 *   1. THE LOCAL BINDING IS RESOLVED, NOT THE EXPORTED NAME. Every import in the
 *      module is read; a specifier importing `isTenantAdmin` contributes
 *      WHATEVER LOCAL NAME it binds, so `as isAdmin` is followed rather than
 *      missed. A namespace or default binding of the admin MODULE contributes
 *      `ns.anything` and `ns[anything]` — a computed member access cannot be
 *      resolved statically, so it counts, which is the fail-closed direction.
 *   2. THE ENV DERIVATION COUNTS AS THE VERDICT. `session.claims.oid ===
 *      process.env.LOOM_TENANT_ADMIN_OID` calls nothing and carries no token at
 *      all; it is the same re-derivation 8j's `ADMIN_VERDICT_REFERENCE` already
 *      refuses, so #4006's "state it or cover it" is answered by covering it.
 *   3. LOCAL ALIASES ARE EXPANDED TO A FIXED POINT. Any `const/let/var NAME =
 *      <expr>` whose initialiser references the verdict makes NAME a reference
 *      too, transitively, so hoisting out of the `if` no longer hides it.
 *   4. THE BRANCH SELECTOR IS PART OF THE CONDITION. `adminShapeFunctionsIn`
 *      now tests the path condition CONJOINED WITH the ternary/`??`/`||`
 *      selector `valueBranches` already computes and the old code threw away —
 *      which is what made `return isTenantAdmin(s) ? null : deny;` invisible.
 *
 * WHAT IS STILL NOT COVERED, NAMED RATHER THAN ROUNDED TO ZERO:
 *   - `require('…feature-gate')` / a dynamic `await import(…)`: neither appears
 *     in this console, and `importRanges` does not span them.
 *   - A verdict re-derived from a group-claim comparison against a literal GUID
 *     rather than the env var. That is the `LOOM_TENANT_ADMIN_GROUP_ID` shape
 *     with the value inlined; 8j's second arm (the gate must be CALLED) is what
 *     covers it on the one route where it was measured, not this.
 *   - Sections 8e/8g still use the bare `ISADMIN` spelling. They recognise a
 *     NARROWING gate inside `lib/auth/**`, which 8a-8e judge by DELEGATION
 *     rather than by this detector, so a missed spelling there fails toward the
 *     delegation proof rather than away from it. Widening them is #4006's
 *     sibling surface and is deliberately not folded in here.
 */
const ADMIN_VERDICT_MODULE =
  /['"](?:@\/lib\/auth\/feature-gate|\.{1,2}(?:\/[\w.-]+)*\/?feature-gate)['"]/;

/** The canonical EXPORTED name of the admin verdict. Local bindings are derived. */
const ADMIN_VERDICT_EXPORT = 'isTenantAdmin';

/**
 * The RAW TOKENS that let a module reach the verdict WITHOUT importing it from
 * somewhere else: the floor name, and the env vars the derivation reads.
 * {@link ADMIN_VERDICT_PREFILTER} closes this over the re-export graph — see the
 * superset argument there, which is the part that stopped being true in round 2.
 */
const ADMIN_VERDICT_TOKENS =
  /\bisTenantAdmin\b|\bLOOM_TENANT_ADMIN_(?:OID|GROUP_ID)\b|feature-gate/;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── THE ADMIN MODULE IS A SET, NOT A PATH (#4006 round 2) ───────────────────
//
// WHAT WAS MEASURED. `ADMIN_VERDICT_MODULE` is a PATH LITERAL, and a path
// literal is a spelling. One line in any module on the tree —
//
//     export { isTenantAdmin as isAdmin } from '@/lib/auth/feature-gate';
//
// — and a route importing `isAdmin` from THAT module binds the admin verdict
// under a name this guard had never heard of, from a specifier that does not
// contain `feature-gate`. Measured on the real tree: the grant exited 0.
//
// #4006's own "what done looks like" item 1 asked for exactly this and it was
// not built: "an alias, a namespace call, OR A RE-EXPORT is followed to the same
// helper". The PR claimed items 1-4; the re-export half of item 1 was absent.
//
// THE CLASS, so the repair is not a fourth spelling. Name resolution stopped at
// ONE hop: the importing module's own text. Everything a barrel can do — rename,
// star-forward, forward a forward — is invisible to a one-hop resolver, and the
// number of hops is unbounded, so no list of module paths can ever be complete.
// The verdict's identity is not "it came from this path", it is "it came from a
// module that exports it", and that relation is TRANSITIVE.
//
// SO THE PATH TEST BECOMES A SEED AND THE RELATION IS CLOSED. `feature-gate`
// seeds the set with `{isTenantAdmin}`; every `export … from`, `export *` and
// local `export {}` re-export is then followed to a FIXED POINT, exactly as
// {@link adminVerdictAliases} already does for locals one scope down. A module
// that re-exports the verdict IS an admin module, under whatever name it chose.
//
// COST, MEASURED rather than assumed: 185 of 4199 scanned modules contain an
// `export … from` or an `export {` at all, so the closure masks 4.8 MB out of
// the tree and the guard's wall time is unchanged. On this tree the fixed point
// names ONE module — `lib/auth/feature-gate.ts` itself — so nothing on the tree
// today reaches the verdict through a barrel, and the value of the closure is
// that a barrel added tomorrow cannot be invisible.
//
// RESIDUAL, named rather than rounded to zero: an `export … from` whose
// specifier this resolver cannot map to a scanned file (a bare package name, a
// path alias other than `@/`) contributes nothing, and a re-export chain deeper
// than {@link MODULE_GRAPH_ROUNDS} hops is truncated. Both fail OPEN, which is
// why the bound is stated here instead of left implicit.
const MODULE_GRAPH_ROUNDS = 8;

/** Every scanned module, by POSIX path — the existence oracle the resolver needs. */
const SCANNED_FILES = new Set(files);

const MODULE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/**
 * An import specifier -> a scanned file, or null when it leaves the tree.
 *
 * `@/` is the console's tsconfig root alias; `./` and `../` are resolved against
 * the importing file. A bare specifier is a package and is deliberately null —
 * this guard does not read `node_modules`, and saying so is the honest form of
 * "not found" (R7) rather than pretending the module has no exports.
 *
 * `known` is the EXISTENCE ORACLE. It defaults to the scanned tree; the embedded
 * re-export controls widen it with their synthetic modules, which is what lets
 * those controls run this resolver rather than a copy of it. A control that
 * cannot reach the code it is controlling is the failure this file calls its
 * worst, and the first cut of those controls hit it: the synthetic barrel was
 * not on the tree, so resolution returned null and R1-R3 measured nothing.
 */
function resolveModule(fromFile, spec, known = SCANNED_FILES) {
  let base;
  if (spec.startsWith('@/')) base = `${CONSOLE_ROOT}/${spec.slice(2)}`;
  else if (spec.startsWith('./') || spec.startsWith('../')) {
    if (!fromFile) return null;
    const dir = fromFile.slice(0, fromFile.lastIndexOf('/'));
    const parts = `${dir}/${spec}`.split('/');
    const stack = [];
    for (const seg of parts) {
      if (seg === '.' || seg === '') continue;
      if (seg === '..') stack.pop();
      else stack.push(seg);
    }
    base = stack.join('/');
  } else return null;
  if (known.has(base)) return base;
  for (const ext of MODULE_EXTS) {
    if (known.has(base + ext)) return base + ext;
    if (known.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
  }
  return null;
}

/**
 * The import and re-export EDGES of one module.
 *
 * Reads specifiers from RAW text for the reason {@link adminVerdictBindings}
 * records: `mask` blanks string CONTENTS, so a module specifier read off the
 * mask is an empty string. Statement BOUNDARIES come from the mask, so an
 * `export … from` inside a comment or a template literal is not an edge.
 */
function moduleLinks(raw) {
  const masked = mask(raw);
  const imports = [];
  const exports = [];
  const named = (block) => {
    const out = [];
    for (const rawSpec of block.split(',')) {
      const m = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*|default)(?:\s+as\s+([A-Za-z_$][\w$]*|default))?\s*$/
        .exec(rawSpec);
      if (m) out.push([m[1], m[2] || m[1]]);
    }
    return out;
  };
  for (const [a, b] of importRanges(masked)) {
    // NOT `const stmt = …`: `check-tid-boundary-chokepoint.selftest.mjs` anchors
    // section 10's dead-arm mutation on that exact line with a FIRST-occurrence
    // `String.replace`, and this function sits ~1800 lines ABOVE it. Spelling the
    // local `stmt` here silently redirects CASE 2's mutation onto this function,
    // and the control goes green having measured something else entirely — the
    // hazard `adminVerdictBindings` records below, reproduced one function over.
    // MEASURED: with the collision present the selftest still exits 0 while
    // section 10's arm is untouched; renamed, CASE 2 lands where it is aimed.
    const edge = raw.slice(a, b);
    if (/^\s*(?:import|export)\s+type\b/.test(edge)) continue;
    const from = /\bfrom\s*['"]([^'"]+)['"]/.exec(edge);
    const braces = /\{([\s\S]*?)\}/.exec(edge);
    if (/^\s*export\b/.test(edge)) {
      if (!from && !braces) continue;
      exports.push({
        spec: from ? from[1] : null,
        star: /^\s*export\s*\*(?!\s*as)/.test(edge),
        starAs: (/^\s*export\s*\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(edge) || [])[1] || null,
        named: braces ? named(braces[1]) : [],
      });
      continue;
    }
    if (!from) continue;
    imports.push({
      spec: from[1],
      named: braces ? named(braces[1]) : [],
      ns: (/\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(edge) || [])[1] || null,
      def: (/\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,|from)/.exec(edge) || [])[1] || null,
    });
  }
  return { imports, exports };
}

/**
 * `file -> the set of names that file EXPORTS which ARE the admin verdict`,
 * closed transitively over re-exports.
 *
 * Seeded from the ONE module that defines the verdict and grown outward, so the
 * answer to "is this an admin module?" is derived rather than spelled.
 */
const ADMIN_VERDICT_EXPORTERS = (() => {
  const graph = new Map();
  for (const f of files) {
    let raw;
    try { raw = readSource(f); } catch { continue; }
    if (!/\bexport\b[^;\n]*\bfrom\b/.test(raw) && !/\bexport\s*\{/.test(raw)) continue;
    graph.set(f, { raw, links: moduleLinks(raw) });
  }
  const exporters = new Map();
  for (const f of files) {
    if (ADMIN_VERDICT_MODULE.test(`'${f.slice(CONSOLE_ROOT.length + 1)}'`) ||
        /\/feature-gate\.[cm]?[jt]sx?$/.test(f)) {
      exporters.set(f, new Set([ADMIN_VERDICT_EXPORT]));
    }
  }
  for (let round = 0; round < MODULE_GRAPH_ROUNDS; round += 1) {
    let grew = false;
    for (const [f, { raw, links }] of graph) {
      const out = new Set(exporters.get(f) ?? []);
      const before = out.size;
      // Locals this module binds the verdict to, from the CURRENT closure.
      const locals = new Set();
      for (const imp of links.imports) {
        const target = resolveModule(f, imp.spec);
        const set = target ? exporters.get(target) : null;
        if (!set) continue;
        for (const [imported, local] of imp.named) if (set.has(imported)) locals.add(local);
        if (imp.def && set.has('default')) locals.add(imp.def);
      }
      const localRe = locals.size
        ? new RegExp(`\\b(?:${[...locals].map(escapeRe).join('|')})\\b`)
        : null;
      for (const ex of links.exports) {
        if (ex.spec) {
          const target = resolveModule(f, ex.spec);
          const set = target ? exporters.get(target) : null;
          if (!set) continue;
          if (ex.star) for (const n of set) out.add(n);
          else if (ex.starAs) out.add(ex.starAs);
          else for (const [imported, exported] of ex.named) if (set.has(imported)) out.add(exported);
          continue;
        }
        for (const [local, exported] of ex.named) if (locals.has(local)) out.add(exported);
      }
      // `export const B = <a verdict local>` is the same forward without braces.
      if (localRe) {
        const decl = /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?=\s*([^;]*)/g;
        let m;
        while ((m = decl.exec(mask(raw))) !== null) {
          if (matchesAtTopLevel(m[2], localRe)) out.add(m[1]);
        }
      }
      if (out.size > before) { exporters.set(f, out); grew = true; }
    }
    if (!grew) break;
  }
  return exporters;
})();

/**
 * A RAW-TEXT SUPERSET of everything `adminVerdictProbe` can possibly match, used
 * only to skip files cheaply.
 *
 * THE OLD SUPERSET ARGUMENT WAS TRUE AND THEN STOPPED BEING TRUE, which is worth
 * recording because it is how a prefilter silently becomes the real detector.
 * It read: every alternative the probe builds derives from the literal
 * `isTenantAdmin`, from the admin module specifier (which contains
 * `feature-gate`), or from the env vars — so a module carrying none of those
 * three substrings cannot produce a hit. That held while the resolver stopped at
 * one hop. The re-export closure above breaks it exactly: a route reading
 *
 *     import { isAdmin } from '@/lib/zzbarrel';
 *
 * carries NONE of the three tokens and still binds the verdict. MEASURED with
 * the closure in place and this prefilter left alone: the graph resolved
 * `isAdmin` correctly, `adminShapeFunctionsIn` named the granting function, and
 * the guard still exited 0 — because the file was skipped one line before any of
 * that ran. A cheap filter in front of a repaired detector is a place a repair
 * goes to die, and this one nearly did.
 *
 * THE ARGUMENT THAT IS TRUE NOW. A module reaches the verdict in exactly two
 * ways: it names one of {@link ADMIN_VERDICT_TOKENS} itself, or it imports from
 * a module in {@link ADMIN_VERDICT_EXPORTERS}. For the second, the specifier must
 * RESOLVE to that module, and {@link resolveModule} only ever produces a path by
 * appending an extension to the specifier, or `/index<ext>` to it. So the
 * specifier's final segment is the file's basename without extension — or, in
 * the `/index` case ONLY, the parent directory's basename. Both are added here,
 * the second only for a module actually named `index`, which is what keeps the
 * alternation from picking up an ordinary directory name like `auth` and
 * admitting a third of the tree. The filter is derived FROM the closure rather
 * than listed beside it, which is what stops the two drifting apart the way the
 * sentence above did.
 *
 * IT IS A FUNCTION OF THE CLOSURE, not a constant, so the embedded controls can
 * build the filter the same way for their synthetic graph and assert that it
 * admits a module carrying NONE of the tokens. Without that, the one repair with
 * no control would be this one — and it is the repair whose absence silently ate
 * the other one.
 */
function adminVerdictPrefilterFor(exporters) {
  const segs = new Set();
  for (const f of exporters.keys()) {
    const parts = f.split('/');
    const base = parts[parts.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
    segs.add(base);
    // A directory name can only appear as a specifier's last segment when the
    // module resolves through `<dir>/index`, so it is only in scope for one.
    if (base === 'index' && parts.length > 1) segs.add(parts[parts.length - 2]);
  }
  const alts = [ADMIN_VERDICT_TOKENS.source, ...[...segs].map(escapeRe)];
  return new RegExp(alts.join('|'));
}

const ADMIN_VERDICT_PREFILTER = adminVerdictPrefilterFor(ADMIN_VERDICT_EXPORTERS);

/**
 * Local names this module binds the admin verdict to, and admin-module namespaces.
 *
 * TAKES THE RAW SOURCE AND MASKS INSIDE, for the reason `importsTenantBoundary`
 * records above its own signature: `mask()` blanks string CONTENTS, so an import
 * SPECIFIER is invisible in masked text. Reading the specifier off the mask
 * silently returned zero namespaces — probe V3 (`gate[K](session)`) caught it
 * before this shipped. Taking one raw string makes "pass masked where raw was
 * meant" inexpressible rather than merely discouraged.
 *
 * `file` and `exporters` are how the RE-EXPORT closure reaches this function
 * (#4006 round 2). `exporters` is injectable so the embedded controls below can
 * run this REAL resolver against a SYNTHETIC module graph — a barrel that exists
 * only in the control cannot be planted on the tree, and a control that
 * re-implements the resolution would prove nothing about it.
 */
function adminVerdictBindings(raw, file = null, exporters = ADMIN_VERDICT_EXPORTERS) {
  const masked = mask(raw);
  const called = new Set([ADMIN_VERDICT_EXPORT]);
  const namespaces = new Map();
  const envNames = new Set();
  // The oracle is the tree PLUS whatever the caller's closure names. For the
  // real closure that is a no-op (its keys are tree files); for the embedded
  // controls it is what makes a synthetic barrel resolvable.
  const known = new Set([...SCANNED_FILES, ...exporters.keys()]);
  for (const [a, b] of importRanges(masked)) {
    // NOT `const stmt = …`, and this comment deliberately does not quote the
    // string either. `check-tid-boundary-chokepoint.selftest.mjs` anchors
    // section 10's stale-pin arm on the ONE line that decides whether an import
    // specifier is read from RAW source or from masked source, and mutates it
    // with a FIRST-occurrence `String.replace`. This function sits ~1600 lines
    // ABOVE that arm, so naming the local `stmt` here — or merely quoting the
    // line in a comment — silently redirects CASE 2's mutation onto this
    // function, and the control goes red having measured the wrong thing.
    // MEASURED: selftest RC=1 with either collision present, RC=0 with neither,
    // and the guard's own output identical in all three states.
    const importStmt = raw.slice(a, b);
    // `import type { … }` is erased at compile time — it binds no callable.
    if (/^\s*(?:import|export)\s+type\b/.test(importStmt)) continue;
    const braces = /\{([\s\S]*?)\}/.exec(importStmt);
    // THE RE-EXPORT CLOSURE, consulted BEFORE the path literal. `target` is the
    // scanned module this specifier actually resolves to; `exported` is the set
    // of names that module hands out which ARE the verdict, however many barrels
    // deep it got them from. The floor name below stays as the case where the
    // module is off-tree and cannot be resolved at all.
    const spec = /\bfrom\s*['"]([^'"]+)['"]/.exec(importStmt);
    const target = spec ? resolveModule(file, spec[1], known) : null;
    const exported = target ? exporters.get(target) : null;
    if (braces) {
      for (const rawSpec of braces[1].split(',')) {
        const m = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(rawSpec);
        if (!m) continue;
        if (m[1] === ADMIN_VERDICT_EXPORT || (exported && exported.has(m[1]))) {
          called.add(m[2] || m[1]);
        }
      }
    }
    const isAdminModule = ADMIN_VERDICT_MODULE.test(importStmt) || Boolean(exported?.size);
    if (!isAdminModule) continue;
    const ns = /\b(?:import|export)\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)/.exec(importStmt);
    // The namespace carries the set of names on it that ARE the verdict, so a
    // DESTRUCTURE of the namespace can be resolved key-by-key rather than
    // treating every member as a verdict — see {@link adminVerdictAliases}.
    if (ns) namespaces.set(ns[1], new Set(exported?.size ? exported : [ADMIN_VERDICT_EXPORT]));
  }
  // A LOCAL WHOSE VALUE *IS* AN ADMIN ENV VAR NAME (#4006 round 2). `mask` blanks
  // string contents, so `const K = 'LOOM_TENANT_ADMIN_OID'` leaves nothing for a
  // masked scan to see and `process.env[K]` reads as an ordinary lookup — the
  // residual {@link desugarStaticKeys} names, closed here rather than left open.
  // Read from RAW because the value only exists there. The name must EQUAL an
  // admin env var, so this cannot widen onto unrelated configuration.
  const strConst = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;{}]*)?=\s*['"`]([^'"`]*)['"`]/g;
  let sc;
  while ((sc = strConst.exec(raw)) !== null) {
    if (/^LOOM_TENANT_ADMIN_(?:OID|GROUP_ID)$/.test(sc[2])) envNames.add(sc[1]);
  }
  return { called, namespaces, envNames };
}

/**
 * A reference to the admin verdict in expression text.
 *
 * TWO MODES, because "does this CONDITION turn on the verdict?" and "does this
 * INITIALISER carry the verdict?" are different questions and one regex was
 * answering both (#4006 round 2).
 *
 * `asValue: false` (the default, for condition text) requires a CALL — `\bname\s*\(`
 * — because a bare mention of the gate's name in a condition is not the gate
 * being consulted.
 *
 * `asValue: true` drops the paren, and that is what a BINDING needs. MEASURED,
 * and blind at origin/main as well as at this branch's first cut:
 *
 *     const check = isTenantAdmin;        // no call here…
 *     if (check(session)) return null;    // …the call is one line down
 *
 * The verdict flows into `check` as a VALUE and is called through the new name,
 * so a call-shaped reference cannot see the flow. `const [check] =
 * [isTenantAdmin]` is the same thing inside a container. This is the same class
 * as the destructure and the wrapper — a name the verdict reaches — and closing
 * it by requiring the call would have been a fourth spelling.
 */
function adminVerdictReference(raw, file = null, exporters = ADMIN_VERDICT_EXPORTERS,
                               { asValue = false } = {}) {
  const { called, namespaces, envNames } = adminVerdictBindings(raw, file, exporters);
  const alts = [...called].map((n) => (asValue ? `\\b${escapeRe(n)}\\b` : `\\b${escapeRe(n)}\\s*\\(`));
  for (const ns of namespaces.keys()) {
    alts.push(`\\b${escapeRe(ns)}\\s*(?:\\.\\s*[A-Za-z_$][\\w$]*|\\[)`);
  }
  alts.push('\\bLOOM_TENANT_ADMIN_(?:OID|GROUP_ID)\\b');
  for (const n of envNames) alts.push(`\\b${escapeRe(n)}\\b`);
  return new RegExp(alts.join('|'));
}

/**
 * Does `re` match `text` at CALL-NESTING DEPTH ZERO?
 *
 * THIS IS THE "IDENTITY, NOT MENTION" TEST, and it is the same distinction
 * {@link classifyValue}'s docblock draws for ALLOW values, applied to alias
 * initialisers. The first cut of the alias rule was MENTION — any local whose
 * initialiser contained a verdict reference became a verdict — and it was
 * measured wrong on the SAFE pattern, seven times on this tree:
 *
 *     const access = await resolveWorkspaceAccessByOid(oid, id, {
 *       tenantAdmin: isTenantAdmin(session),      // <- passed IN to the chokepoint
 *       callerTid: session.claims.tid,
 *     });
 *
 * That is the correct shape — the flag is an INPUT to the resolver, which then
 * applies the tid boundary — and MENTION turned `access`, and therefore every
 * `if (access)` in the file, into an admin-bearing condition. Seven wrong
 * accusations, which is how a guard gets weakened later.
 *
 * A CALL paren is one preceded by an identifier, `)` or `]`; a GROUPING paren is
 * not. So `(process.env.LOOM_TENANT_ADMIN_OID || '').trim()` still reads at
 * depth 0 — the env value bound to a local, which IS the verdict re-derived —
 * while a verdict handed as one argument among many to some other call does not.
 *
 * `containersHide` is FALSE for a destructuring target (#4006 round 2): an object
 * or array LITERAL is not a call, it is a box, and `const [check] =
 * [isTenantAdmin]` takes the verdict straight back out of it. Turning container
 * nesting off does NOT reopen the V9 false positive, because V9's verdict sits
 * inside the RESOLVER'S ARGUMENT LIST — one call paren deep — and call parens are
 * counted under both settings.
 */
function matchesAtTopLevel(text, re, containersHide = true) {
  const sticky = new RegExp(re.source, 'y');
  const opens = [];
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (depth === 0) {
      sticky.lastIndex = i;
      if (sticky.test(text)) return true;
    }
    const c = text[i];
    if (c === '(') {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j])) j -= 1;
      const isCall = j >= 0 && /[\w$)\]]/.test(text[j]);
      opens.push(isCall);
      if (isCall) depth += 1;
    } else if (c === '{' || c === '[') {
      opens.push(containersHide);
      if (containersHide) depth += 1;
    } else if (c === ')' || c === '}' || c === ']') {
      if (opens.pop()) depth -= 1;
    }
  }
  return false;
}

/**
 * EVERY NAME A BINDING TARGET INTRODUCES, WITH THE KEY IT CAME FROM (#4006 rd 2).
 *
 * `const admin = …` binds one name and `const { isTenantAdmin: check } = …` binds
 * one name too, but only the first is an IDENTIFIER — and the alias scan matched
 * identifiers only. That is why
 *
 *     import * as gate from '@/lib/auth/feature-gate';
 *     const { isTenantAdmin: check } = gate;
 *     if (check(session)) return null;
 *
 * exited 0 while the one-line-different `const check = gate.isTenantAdmin;`
 * exited 1. Destructuring is not a trick; it is the ordinary way to take a
 * function off a namespace, and three more forms sit beside it (array pattern,
 * nested pattern, rest).
 *
 * So the target is parsed as a PATTERN. A key in `{ key: value }` position is NOT
 * a binding — `{ isTenantAdmin: check }` binds `check`, not `isTenantAdmin` —
 * which is the one distinction that decides whether this over- or under-reports.
 *
 * THE KEY IS RETURNED ALONGSIDE THE NAME because destructuring a MODULE
 * NAMESPACE is a member access written differently: `const { isTenantAdmin: check
 * } = gate` and `const check = gate.isTenantAdmin` name the same function. Having
 * the key lets {@link adminVerdictAliases} resolve which members of the namespace
 * are the verdict instead of assuming all of them are — `{ checkCapability }` off
 * the same namespace is not an admin verdict, and flagging it would be the kind
 * of wrong accusation that gets a guard weakened later.
 */
function patternBindings(target) {
  const t = target.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return [{ key: null, name: t }];
  if (!/^[{[]/.test(t)) return [];
  const out = [];
  const isArray = t[0] === '[';
  // Strip default values (`= expr`) at depth 0 of each element before reading
  // names: a default may itself contain identifiers that bind nothing.
  let depth = 0;
  let inDefault = 0;
  let buf = '';
  const parts = [];
  for (let i = 1; i < t.length - 1; i += 1) {
    const c = t[i];
    if (c === '{' || c === '[' || c === '(') depth += 1;
    else if (c === '}' || c === ']' || c === ')') depth -= 1;
    if (c === ',' && depth === 0) { parts.push(buf); buf = ''; inDefault = 0; continue; }
    if (c === '=' && depth === 0 && t[i + 1] !== '=' && t[i - 1] !== '=' &&
        t[i - 1] !== '!' && t[i - 1] !== '<' && t[i - 1] !== '>') { inDefault = 1; continue; }
    if (!inDefault) buf += c;
  }
  parts.push(buf);
  for (const part of parts) {
    const rest = /^\s*\.\.\./.test(part);
    const p = part.trim().replace(/^\.\.\./, '').trim();
    if (!p) continue;
    const colon = (() => {
      let d = 0;
      for (let i = 0; i < p.length; i += 1) {
        const c = p[i];
        if (c === '{' || c === '[' || c === '(') d += 1;
        else if (c === '}' || c === ']' || c === ')') d -= 1;
        else if (c === ':' && d === 0) return i;
      }
      return -1;
    })();
    // `{ a: <target> }` binds the RIGHT side; a bare `{ a }` binds `a` under its
    // own key. A rest element or an array slot has no resolvable key, so it
    // carries `key: null` and is judged as "could be anything on the object".
    const inner = colon === -1 ? p : p.slice(colon + 1);
    const key = isArray || rest ? null : (colon === -1 ? p.trim() : p.slice(0, colon).trim());
    for (const b of patternBindings(inner)) {
      out.push({ key: b.key === null ? key : b.key, name: b.name });
    }
  }
  return out;
}

/** Just the names — the common case, kept so callers read as before. */
function patternNames(target) {
  return patternBindings(target).map((b) => b.name);
}

/**
 * Locals the admin verdict FLOWS INTO, to a fixed point — the hoist evasion and
 * every binding form beside it.
 *
 * `const admin = isTenantAdmin(s)` makes `admin` a reference; `const b = admin`
 * makes `b` one too. Bounded at four rounds because the chain is a chain, not a
 * graph, and an unbounded loop in a guard is its own defect.
 *
 * The scan is MODULE-WIDE rather than per-function, deliberately: a module-level
 * `const IS_ADMIN = isTenantAdmin(session)` is the same evasion one scope up.
 * The cost is that two functions in one file share an alias namespace, which is
 * the fail-CLOSED direction.
 *
 * WHAT ROUND 2 WIDENED, and why it is one class rather than three fixes. The
 * scan matched exactly ONE syntactic shape — `const|let|var IDENT = expr` — and
 * a verdict reaches a name through several. MEASURED as isolated fixtures on the
 * real tree, all four of these exited 0 while the identifier form exited 1:
 *
 *     const { isTenantAdmin: check } = gate;        object pattern
 *     const [check] = [isTenantAdmin];              array pattern
 *     let check; check = gate.isTenantAdmin;        assignment, no declarator
 *     function check(s) { return isTenantAdmin(s); }   a wrapper, not a binding
 *
 * The class is "a name the verdict flows into", and the declarator was one
 * member of it. So the LEFT side is now any binding target
 * ({@link patternBindings}), the OPERATOR is a declarator OR a plain assignment,
 * and a FUNCTION DECLARATION whose RETURNS carry the verdict makes its own name
 * a verdict — the same "follow it to a fixed point" the docblock above already
 * claimed, applied to the forms it did not reach.
 *
 * TWO DEPTH MODELS, and the reason there are two. An IDENTIFIER target keeps the
 * strict {@link matchesAtTopLevel} test, because that is what stops the SAFE
 * pattern (`const access = await resolveWorkspaceAccessByOid(…, { tenantAdmin:
 * isTenantAdmin(s) })`) from being read as a verdict — seven wrong accusations
 * the first cut of this rule produced, pinned as probe V9. A PATTERN target is
 * different in kind: `const [check] = [isTenantAdmin]` and `const { isTenantAdmin:
 * check } = { ...gate }` put the verdict in a CONTAINER and then take it back
 * out, so a container brace must not hide it. Pattern targets therefore ignore
 * `{`/`[` nesting and count CALL parens only — which leaves V9 exactly where it
 * was, since its verdict sits inside the resolver's argument list, one call paren
 * deep, under either model.
 *
 * DESTRUCTURING A NAMESPACE IS RESOLVED KEY-BY-KEY, not treated as "everything on
 * this object is the verdict". `const { isTenantAdmin: check } = gate` binds the
 * verdict; `const { checkCapability } = gate` off the same namespace does not,
 * and saying otherwise would be a wrong accusation on ordinary code. A key that
 * cannot be resolved — an array slot, a rest element — falls back to the
 * container test, which is the fail-CLOSED direction.
 *
 * The `=` matcher excludes `==`, `===`, `!=`, `<=`, `>=` and `=>` explicitly. An
 * arrow's `=>` is the one that matters: without it every `(x) => …` parameter
 * list would read as an assignment target and the alias set would swallow the
 * module.
 */
function adminVerdictAliases(masked, ref, namespaces = new Map(), valueRef = ref) {
  const found = new Set();
  const decl =
    /(?:(?:const|let|var)\s+|(?:^|[;{})]|=>)\s*)((?:[A-Za-z_$][\w$]*|\{[^;]*?\}|\[[^;]*?\]))\s*(?::[^=;{}]*)?(?<![=!<>])=(?![=>])\s*([^;]*)/gm;
  // Spanned ONCE, outside the round loop: the bodies do not change between
  // rounds, only the alias set they are tested against does. Re-spanning them
  // each round added ~15s to this guard's wall time for no extra detection.
  const wrappers = [];
  const fnDecl = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  let f;
  while ((f = fnDecl.exec(masked)) !== null) {
    const span = callableSpan(masked, f.index, f.index, false);
    if (span) wrappers.push([f[1], bodyReturns(span).map((r) => r.expr)]);
  }
  /**
   * The verdict-name set of the namespace this initialiser IS, or SPREADS.
   *
   * "Bare" means used as a VALUE rather than as a receiver: `= gate` and
   * `= { ...gate }` both hand the whole namespace over, while `gate.foo` and
   * `gate[k]` are member accesses the reference regex already covers. The `...`
   * alternative is why the leading-`.` exclusion is not simply `[^\w$.]` — a
   * spread's dots would otherwise read as a member access and `{ ...gate }`
   * stayed invisible (MEASURED: RC=0 before this alternative, RC=1 after).
   */
  const namespaceOf = (init) => {
    for (const [ns, names] of namespaces) {
      const bare = new RegExp(`(?:^|\\.\\.\\.|[^\\w$.])${escapeRe(ns)}\\s*(?![\\w$(.[])`);
      if (bare.test(init)) return names;
    }
    return null;
  };
  for (let round = 0; round < 4; round += 1) {
    const before = found.size;
    const aliasRe = found.size
      ? new RegExp(`\\b(?:${[...found].map(escapeRe).join('|')})\\b`)
      : null;
    const bears = (text, containersHide = true) =>
      matchesAtTopLevel(text, valueRef, containersHide) ||
      (aliasRe !== null && matchesAtTopLevel(text, aliasRe, containersHide));
    decl.lastIndex = 0;
    let m;
    while ((m = decl.exec(masked)) !== null) {
      const [, target, init] = m;
      const bindings = patternBindings(target);
      const isPattern = bindings.length !== 1 || bindings[0].key !== null ||
                        !/^\s*[A-Za-z_$][\w$]*\s*$/.test(target);
      const nsNames = isPattern ? namespaceOf(init) : null;
      if (nsNames) {
        // A member access spelled as a destructure — resolve the key.
        for (const b of bindings) {
          if (b.key === null || nsNames.has(b.key)) found.add(b.name);
        }
        continue;
      }
      if (!bears(init, !isPattern)) continue;
      for (const b of bindings) found.add(b.name);
    }
    // A LOCAL WRAPPER IS AN ALIAS WITH A BODY. `function check(s) { return
    // isTenantAdmin(s); }` carries the verdict out under a new name without ever
    // binding it, so no assignment form can see it. Judged on its RETURN
    // EXPRESSIONS rather than its whole body — the body's own braces would put
    // every statement below top level, and a wrapper that merely PASSES the
    // verdict into the chokepoint (`return resolveWorkspaceAccessByOid(…,
    // { tenantAdmin: isTenantAdmin(s) })`) is the V9 shape and must stay clean.
    for (const [name, returns] of wrappers) {
      if (!found.has(name) && returns.some((expr) => bears(expr))) found.add(name);
    }
    if (found.size === before) break;
  }
  return found;
}

/**
 * `(text) => does this condition text turn on the admin verdict?`, for ONE
 * module. Takes RAW source and masks inside — see {@link adminVerdictBindings}.
 */
function adminVerdictProbe(raw, file = null, exporters = ADMIN_VERDICT_EXPORTERS) {
  const ref = adminVerdictReference(raw, file, exporters);
  const valueRef = adminVerdictReference(raw, file, exporters, { asValue: true });
  const { namespaces } = adminVerdictBindings(raw, file, exporters);
  const aliases = adminVerdictAliases(mask(raw), ref, namespaces, valueRef);
  const aliasRe = aliases.size
    ? new RegExp(`\\b(?:${[...aliases].map(escapeRe).join('|')})\\b`)
    : null;
  return (text) =>
    Boolean(text) && (ref.test(text) || (aliasRe !== null && aliasRe.test(text)));
}

/**

 * per function whose OWN body grants on an `isTenantAdmin`-bearing condition.
 *
 * EXTRACTED SO THE EMBEDDED CONTROL BELOW RUNS THE REAL PIPELINE. A probe that
 * re-implements the judgement proves the probe works; this one is the same code
 * the tree scan calls, so narrowing the trigger, the value classifier or the
 * path-condition model turns the control RED. The SCOPE net is deliberately NOT
 * applied here — it is applied by each caller — so the control can measure the
 * net's effect as a separate observation rather than folding it in.
 */
function adminShapeFunctionsIn(rawIn, file = null, exporters = ADMIN_VERDICT_EXPORTERS) {
  // NORMALISED HERE AND NOT ONLY AT THE READ (#4006 round 2). `readSource` puts
  // {@link desugarStaticKeys} above every section, but the embedded controls
  // below hand this function a source STRING, not a file — so with the
  // normalisation only at the read they entered the pipeline one step BELOW the
  // repair and V11/V12 failed while the identical file on the real tree exited 1.
  // A control that cannot reach the code it controls is worse than no control.
  // The pass is idempotent (it leaves no bracket-quote-bracket behind), so
  // running it on already-normalised text costs time and changes nothing.
  const raw = desugarStaticKeys(rawIn);
  const masked = mask(raw);
  const isAdminBearing = adminVerdictProbe(raw, file, exporters);
  const hits = [];
  for (const fn of declaredFunctions(masked)) {
    // Does THIS function grant on the admin flag? (Not "does this file".)
    const grants = bodyReturns(fn).some((r) => {
      const ifs = ifRegions(fn.body);
      const regions = braceRegions(fn.body);
      const pc = pathCondition(fn.body, ifs, regions, r.index);
      const allowIsNull = allowIsNullFor(expandReturnType(masked, fn.returnType));
      // THE BRANCH SELECTOR IS PART OF THE CONDITION (#4006). This used to test
      // `pc.text` alone and then ask, separately, whether ANY branch was an
      // ALLOW — so `return isTenantAdmin(s) ? null : deny;` had an empty path
      // condition and was invisible, even though `valueBranches` had already
      // computed `isTenantAdmin(s)` as the selector of the `null` branch and
      // handed it over. Conjoining them keeps every case the old test caught
      // (a branchless return still carries `pc.text` verbatim) and adds the
      // conditional-expression grant it did not.
      return valueBranches(r.expr).some((br) => {
        const selector = br.cond ? `${pc.text} && (${br.cond})` : pc.text;
        if (!isAdminBearing(selector)) return false;
        return classifyValue(br.value, null, null, allowIsNull) === 'allow';
      });
    });
    if (grants) hits.push(fn);
  }
  return hits;
}

// ── 8h SHAPE CONTROLS — the five rewrites #4006 measured, plus the safe one ──
//
// WHY THESE AND NOT THE TREE. Every one of these shapes exited 0 on a NEW route
// file before this change: the stale-pin arm below only re-checks routes ALREADY
// in the census, so a new file got nothing. The tree cannot demonstrate the
// repair either, because the repair's whole point is shapes that are not on the
// tree yet. So the probes are the entire evidence, and each is asserted in the
// direction that MOVES: reverting the detector to `ISADMIN.test(pc.text)` turns
// V1-V6 RED, and loosening the alias rule from IDENTITY back to MENTION turns
// V9 RED.
//
// V9 IS THE ONE THAT MATTERS MOST, and it is the error direction a widened guard
// gets wrong. It is the CORRECT pattern, copied from
// `app/api/workspaces/[id]/route.ts`: the admin flag handed IN to
// `resolveWorkspaceAccessByOid`, which then applies the tid boundary. The first
// cut of the alias rule treated any local whose initialiser MENTIONED the
// verdict as the verdict, and produced seven wrong accusations on exactly this
// shape — including this file, whose `err('Workspace not found', 404)` under
// `if (!access)` is an ALLOW by the value model. A guard that accuses the safe
// pattern gets weakened later, so the safe pattern is pinned too.
const ADMIN_VERDICT_SHAPE_PROBES = [
  {
    label: 'V1 HOISTED out of the `if` — the evasion the certify header warns about',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  const admin = isTenantAdmin(session);
  if (admin) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V2 ALIASED import — the exported name is not the local binding',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin as isAdmin } from '@/lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (isAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V3 NAMESPACE import, COMPUTED member — no literal name anywhere',
    fn: 'assertWs',
    seen: true,
    src: `import * as gate from '@/lib/auth/feature-gate';
const K = 'isTenantAdmin' as const;
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (gate[K](session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V4 NAMESPACE import, dotted member',
    fn: 'assertWs',
    seen: true,
    src: `import * as gate from '../../lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (gate.isTenantAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V5 INLINED env-oid re-derivation — calls the helper not at all',
    fn: 'assertWs',
    seen: true,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (session.claims.oid === process.env.LOOM_TENANT_ADMIN_OID) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V6 TERNARY grant — the selector is the branch condition, not a path condition',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  return isTenantAdmin(session) ? null : NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V7 ALIAS OF AN ALIAS — the fixed point, not one hop',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin as isAdmin } from '@/lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  const a = isAdmin(session);
  const b = a;
  if (b) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V8 the env value bound to a local FIRST, then compared',
    fn: 'assertWs',
    seen: true,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  const adminOid = (process.env.LOOM_TENANT_ADMIN_OID || '').trim().toLowerCase();
  if (adminOid && session.claims.oid.toLowerCase() === adminOid) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V9 CONTROL — the SAFE shape (flag handed IN to the chokepoint) must NOT be seen',
    fn: 'GET',
    seen: false,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const access = await resolveWorkspaceAccessByOid(session.claims.oid, params.id, {
    groups: session.claims.groups,
    callerTid: session.claims.tid,
    tenantAdmin: isTenantAdmin(session),
  }, diag);
  if (!access) return err('Workspace not found', 404, 'not_found');
  return NextResponse.json({ ok: true });
}`,
  },
  {
    label: 'V10 CONTROL — a module with no admin verdict at all must NOT be seen',
    fn: 'assertWs',
    seen: false,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  const owned = await loadOwnedWorkspace(workspaceId, session.claims.oid);
  if (!owned) return NextResponse.json({ ok: false }, { status: 404 });
  return null;
}`,
  },
  // ── ROUND 2: the three indirections an independent verifier defeated this
  // guard with, plus the members of their classes the verifier did not name.
  //
  // EVERY ROW BELOW WAS MEASURED AS A REAL FILE ON THE REAL TREE FIRST — written
  // into `app/api/zzprobe/[id]/route.ts`, guard run, exit code recorded, file
  // removed — and only then transcribed here. That ordering matters: a probe
  // written from the fix rather than from the defect proves the fix agrees with
  // itself. The recorded before/after for each is in the PR body.
  //
  // V11-V15 ARE ONE CLASS: a property NAME written between quotes is erased by
  // `mask`, so every detector in this file goes blind at once.
  // {@link desugarStaticKeys} normalises the access ABOVE all of them.
  //
  // WHICH ROWS ACTUALLY MEASURE THAT NORMALISATION, stated because the first
  // draft of this comment claimed all five and MUTATION TESTING refuted it.
  // Reverting `desugarStaticKeys` to a pass-through turns V11 and V12 RED and
  // leaves V13 and V14 GREEN — V13 is already caught by the namespace rule's
  // fail-closed `ns[` arm (a computed member access on the admin namespace
  // counts whatever the key is), and V14 by the string-const env-name
  // resolution. They are real controls of real mechanisms, they are simply
  // controls of DIFFERENT mechanisms, and saying "all five move together" would
  // have been a claim the tests do not establish. The mutation matrix in the PR
  // body records which mutation moves which row.
  {
    label: 'V11 BRACKET env key — the notation the verifier defeated the guard with',
    fn: 'assertWs',
    seen: true,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (session.claims.oid === process.env['LOOM_TENANT_ADMIN_OID']) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V12 BRACKET env key, double-quoted — same class, a spelling nobody listed',
    fn: 'assertWs',
    seen: true,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (session.claims.oid === process.env["LOOM_TENANT_ADMIN_OID"]) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V13 BRACKET member call on the admin namespace — the same erasure, other receiver',
    fn: 'assertWs',
    seen: true,
    src: `import * as gate from '@/lib/auth/feature-gate';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (gate['isTenantAdmin'](session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V14 BRACKET key held in a string CONST — the key is computed, the value is not',
    fn: 'assertWs',
    seen: true,
    src: `const ADMIN_OID_ENV = 'LOOM_TENANT_ADMIN_OID';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (session.claims.oid === process.env[ADMIN_OID_ENV]) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V15 CONTROL — a bracket key on an UNRELATED env var must NOT be seen',
    fn: 'assertWs',
    seen: false,
    src: `async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (session.claims.oid === process.env['LOOM_SOME_OTHER_SETTING']) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  // V16-V20 ARE ONE CLASS: a NAME the verdict flows into. The old rule matched
  // exactly `const|let|var IDENT = expr` with the reference CALL-shaped, and
  // every other binding form — and every uncalled reference — walked past it.
  {
    label: 'V16 DESTRUCTURE off the namespace — the verifier case (a)',
    fn: 'assertWs',
    seen: true,
    src: `import * as gate from '@/lib/auth/feature-gate';
const { isTenantAdmin: check } = gate;
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V17 LOCAL FUNCTION WRAPPER — an alias with a body, live on this tree',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
function check(s: SessionPayload) { return isTenantAdmin(s); }
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V18 BARE UNCALLED reference — the call is one line down, under the new name',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
const check = isTenantAdmin;
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V19 ARRAY PATTERN out of a container literal',
    fn: 'assertWs',
    seen: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
const [check] = [isTenantAdmin];
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V20 SPREAD then destructure — the namespace boxed and unboxed',
    fn: 'assertWs',
    seen: true,
    src: `import * as gate from '@/lib/auth/feature-gate';
const { isTenantAdmin: check } = { ...gate };
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V21 CONTROL — destructuring a NON-verdict member off the same namespace',
    fn: 'assertWs',
    seen: false,
    src: `import * as gate from '@/lib/auth/feature-gate';
const { checkCapability: check } = gate;
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (check(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'V22 CONTROL — a WRAPPER that routes through the chokepoint is not a verdict',
    fn: 'assertWs',
    seen: false,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function check(oid: string, id: string, session: SessionPayload) {
  return resolveWorkspaceAccessByOid(oid, id, {
    callerTid: session.claims.tid,
    tenantAdmin: isTenantAdmin(session),
  });
}
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (await check(session.claims.oid, workspaceId, session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
];

/**
 * THE RE-EXPORT CONTROLS, run against a SYNTHETIC module graph (#4006 round 2).
 *
 * These cannot be probes in the array above, because a barrel is a SECOND
 * module and the array holds one source string per row. They pass an
 * `exporters` map straight into the real {@link adminShapeFunctionsIn}, so the
 * resolver, the alias fixed point and the value classifier under test are the
 * ones the tree scan runs — only the graph is synthetic.
 *
 * Why a synthetic graph rather than a real barrel on the tree: the tree HAS no
 * barrel re-exporting the verdict (measured — the closure names exactly one
 * module, `lib/auth/feature-gate.ts`), so the tree cannot demonstrate the
 * repair. That is the zero-population shape this file names as its worst
 * failure mode, and the answer to it is a control whose verdict MOVES: delete
 * the `exported.has(...)` arm from `adminVerdictBindings` and R2/R3 go RED.
 */
const REEXPORT_CONTROLS = (() => {
  const BARREL = `${CONSOLE_ROOT}/lib/zz-barrel/index.ts`;
  const DEEP = `${CONSOLE_ROOT}/lib/zz-deep/index.ts`;
  const graph = new Map([
    [`${CONSOLE_ROOT}/lib/auth/feature-gate.ts`, new Set([ADMIN_VERDICT_EXPORT])],
    [BARREL, new Set(['isAdmin'])],
    [DEEP, new Set(['isAdmin', 'gateOf'])],
  ]);
  const route = `${CONSOLE_ROOT}/app/api/zz/[id]/route.ts`;
  return [
    {
      label: 'R1 RE-EXPORT HOP — `export { isTenantAdmin as isAdmin } from` one module over',
      fn: 'assertWs',
      seen: true,
      graph,
      file: route,
      src: `import { isAdmin } from '@/lib/zz-barrel';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (isAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
    },
    {
      label: 'R2 RE-EXPORT + RENAME LOCALLY — two renames, one verdict',
      fn: 'assertWs',
      seen: true,
      graph,
      file: route,
      src: `import { isAdmin as mayPass } from '@/lib/zz-deep';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (mayPass(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
    },
    {
      label: 'R3 RE-EXPORT reached as a NAMESPACE — the barrel is an admin module too',
      fn: 'assertWs',
      seen: true,
      graph,
      file: route,
      src: `import * as barrel from '@/lib/zz-barrel';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (barrel.isAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
    },
    {
      label: 'R4 CONTROL — a name the barrel does NOT re-export as the verdict',
      fn: 'assertWs',
      seen: false,
      graph,
      file: route,
      src: `import { formatName } from '@/lib/zz-barrel';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (formatName(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
    },
    {
      label: 'R5 CONTROL — a module NOT in the closure contributes nothing',
      fn: 'assertWs',
      seen: false,
      graph,
      file: route,
      src: `import { isAdmin } from '@/lib/zz-unrelated';
async function assertWs(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (isAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
    },
  ];
})();

let adminVerdictProbesPassed = 0;
for (const p of ADMIN_VERDICT_SHAPE_PROBES) {
  const seen = adminShapeFunctionsIn(p.src).some((f) => f.name === p.fn);
  if (seen === p.seen) {
    adminVerdictProbesPassed += 1;
    continue;
  }
  fail(
    `8h SHAPE CONTROL ${p.label} — expected the admin-grant detector to ` +
      `${p.seen ? 'SEE' : 'NOT see'} \`${p.fn}\` and it did the opposite. This detector was keyed ` +
      'to the literal `isTenantAdmin(` spelling in a path condition, and five rewrites of one ' +
      'grant exited 0 on a new route file (#4006). Fix the detector, never the probe — and if a ' +
      'CONTROL row (V9/V10/V15/V21/V22) is the one that moved, the detector has been widened into ' +
      'accusing the correct pattern, which is how a guard gets weakened out again.',
  );
}

let reexportControlsPassed = 0;
for (const p of REEXPORT_CONTROLS) {
  const seen = adminShapeFunctionsIn(p.src, p.file, p.graph).some((f) => f.name === p.fn);
  if (seen === p.seen) {
    reexportControlsPassed += 1;
    continue;
  }
  fail(
    `8h RE-EXPORT CONTROL ${p.label} — expected the admin-grant detector to ` +
      `${p.seen ? 'SEE' : 'NOT see'} \`${p.fn}\` and it did the opposite. The verdict's identity is ` +
      '"a module exports it", not "it came from this path", and that relation is TRANSITIVE — see ' +
      'ADMIN_VERDICT_EXPORTERS. If R4/R5 moved, the closure has been widened into treating any ' +
      'imported name as the verdict, which accuses correct code and gets the guard weakened out.',
  );
}

// ── THE PREFILTER IS PART OF THE DETECTOR, so it is controlled like one ──────
//
// MEASURED, and the reason this block exists: with the re-export closure fully
// working, a route importing the verdict through a barrel STILL exited 0,
// because `ADMIN_VERDICT_PREFILTER` skipped the file one line before the closure
// ran. The repair and the thing that silently discarded it were in different
// functions, and only the repair had a control. So the filter now gets its own,
// built from the SAME synthetic graph the rows above use: the token-only filter
// must REJECT a barrel importer (that is the defect, reproduced) and the
// closure-derived filter must ADMIT it (that is the repair).
const PREFILTER_CONTROLS = (() => {
  const graph = REEXPORT_CONTROLS[0].graph;
  const derived = adminVerdictPrefilterFor(graph);
  const rows = [
    {
      label: 'P1 the closure-derived prefilter ADMITS every barrel importer the closure catches',
      got: REEXPORT_CONTROLS.filter((r) => r.seen).every((r) => derived.test(r.src)),
      want: true,
    },
    {
      label: 'P2 DISCRIMINATION — the token-only filter REJECTS those same modules',
      got: REEXPORT_CONTROLS.filter((r) => r.seen).some((r) => ADMIN_VERDICT_TOKENS.test(r.src)),
      want: false,
    },
    {
      label: 'P3 the live prefilter still admits every direct namer of the floor name',
      got: ADMIN_VERDICT_PREFILTER.test('if (isTenantAdmin(session)) return null;'),
      want: true,
    },
    {
      label: 'P4 CONTROL — an unrelated module is still skipped',
      got: ADMIN_VERDICT_PREFILTER.test('export function sum(a: number, b: number) { return a + b; }'),
      want: false,
    },
    {
      // WITHOUT THIS ROW P1-P4 ARE DECORATIVE, and that was MEASURED: replacing
      // the live constant with the token-only regex left all four GREEN and the
      // guard at RC=0, because P1/P2 call the DERIVATION directly and never
      // touch the constant the tree scan actually consults. This row pins the
      // wiring, so "the derivation is correct" and "the scan uses it" are both
      // asserted rather than one standing in for the other.
      label: 'P5 WIRING — the live prefilter IS the derivation applied to the live closure',
      got: ADMIN_VERDICT_PREFILTER.source ===
           adminVerdictPrefilterFor(ADMIN_VERDICT_EXPORTERS).source,
      want: true,
    },
  ];
  return rows;
})();

let prefilterControlsPassed = 0;
for (const p of PREFILTER_CONTROLS) {
  if (p.got === p.want) {
    prefilterControlsPassed += 1;
    continue;
  }
  fail(
    `8h PREFILTER CONTROL ${p.label} — expected ${p.want} and got ${p.got}. A cheap filter in ` +
      'front of a repaired detector is where a repair goes to die: this exact combination ' +
      '(closure working, filter stale) exited 0 over a live cross-tenant grant. If P2 moved, the ' +
      'control has stopped discriminating and P1 proves nothing; if P4 moved, the filter has been ' +
      'widened into the whole tree and is no longer a filter.',
  );
}

/**
 * EVERY admin-shape function OUTSIDE `lib/auth/**` that the scope net does NOT
 * admit — i.e. the exact set section 8h cannot judge. Keyed `rel:name`.
 *
 * THIS IS A CENSUS, NOT AN EXEMPTION, and the difference is the whole point.
 * `NON_AUTHORIZERS` says "this is not an authorizer, here is why"; an entry here
 * says only "8h's parameter-name net does not reach this, and here is what was
 * observed when a human read it". Nothing in this list is cleared by being in
 * it. What the list BUYS is that the blind set cannot GROW in silence: a new
 * unscoped admin-shape function anywhere under `app/` or `lib/` (bar `lib/auth`,
 * which 8a-8e own) is a RED build naming the function, and a departed one is a
 * red build too, on the same stale-pin convention as every other pin here.
 *
 * The three verdicts used below, and what each one is claiming:
 *   NARROWS      the `isTenantAdmin` test REFUSES rather than grants, and it sits
 *                AFTER a call that already resolved and tenant-bounded the
 *                resource. The admin flag adds no reach. (`grants` is true here
 *                only because the negated shape's fall-through return is an
 *                ALLOW by this file's value model.)
 *   ORG-WIDE     no workspace and no item is in play at all, so there is no
 *                tenant for the flag to cross. Same reasoning as
 *                `feature-gate.ts:requireTenantAdmin` in NON_AUTHORIZERS.
 *   UNRESOLVED   a finding, stated as one. Being listed here is what makes it
 *                visible on every run; it is NOT a clearance and must not be
 *                read as one.
 *
 * ── #4007: AN ENTRY'S CLAIM IS NOW CHECKED AGAINST THE CODE, NOT JUST PRINTED ──
 *
 * WHAT WAS MEASURED. Every entry used to be a bare reason STRING and the whole
 * test was `ADMIN_SHAPE_UNSCOPED.has(key)` — MEMBERSHIP. The prose was printed
 * and never parsed, so an entry could describe code that no longer existed and
 * nothing anywhere noticed. The certify entry below argues at length that its
 * `isTenantAdmin` test is safe BECAUSE it is conjoined with
 * `sameTenantConfirmed(session.claims.tid, product.tenantId)`, and explains why
 * that conjunct is load-bearing rather than belt-and-braces. Deleting exactly
 * that conjunct in the route left this guard at **RC=0, printing `OK`**, with
 * the entry still asserting it.
 *
 * That is the failure mode this guard exists to prevent, one level up: a comment
 * asserting an enforcement the code does not perform (deploy-integrity R7).
 *
 * WHAT AN ENTRY IS NOW. `{ verdict, why, requires }`:
 *
 *   verdict   NARROWS | ORG-WIDE | UNRESOLVED, DECLARED rather than inferred.
 *             It used to be read back off the prose with `/^UNRESOLVED\b/`, so
 *             rewording a first line silently dropped a FINDING out of the list
 *             printed on every run. The two are cross-checked against each other
 *             (`why` must still open with its verdict), which is what makes them
 *             one source rather than two that can drift.
 *   why       the observation, verbatim, unchanged.
 *   requires  TOKENS THAT MUST APPEAR IN THE NAMED FUNCTION'S MASKED BODY. This
 *             is the content pin: the entry stops being a claim about the code
 *             and becomes a claim the code has to keep satisfying. Masked, so a
 *             comment or a string literal cannot satisfy it.
 *
 * AND `requires` IS MANDATORY ON EVERY `NARROWS` ENTRY. A NARROWS verdict is by
 * definition the claim that some SPECIFIC prior call already resolved and
 * tenant-bounded the resource; with nothing pinned that claim is unfalsifiable,
 * which is #4007 restated. ORG-WIDE and UNRESOLVED assert an ABSENCE (no
 * workspace in play / nothing bounds it), which has no positive token to pin, so
 * they may omit it — and an ORG-WIDE entry that names a call in its reason
 * should pin it anyway.
 *
 * Related: #3850 makes the same point about `NON_AUTHORIZERS`, which is exempt
 * BY NAME with nothing pinning what the name resolves to. That list has its own
 * digest mechanism (`functionBodyDigest`) and is deliberately not folded in
 * here — it is a different lane's file scope in flight.
 */

/** The three verdicts a census entry may carry. Declared, then cross-checked. */
const CENSUS_VERDICTS = new Set(['NARROWS', 'ORG-WIDE', 'UNRESOLVED']);

const ADMIN_SHAPE_UNSCOPED = new Map([
  [
    'app/api/items/databricks-sql-warehouse/[id]/model/route.ts:readable',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'readableRecords('],
      why:
        'ORG-WIDE (the admin branch only). ' +
        'It lists tables of the Databricks workspace of the deployment. Every other caller is judged on the items that record a table or its schema, through `readableRecords`.',
    },
  ],
  [
    'app/api/items/materialized-lake-view/_lib/access.ts:denyMlvFolder',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'canUseAnItem('],
      why:
        'ORG-WIDE (the admin branch only). ' +
        'It judges a folder of the lake of the deployment. The route has loaded the view for the caller, and every other caller is judged on the items that record the folder.',
    },
  ],
  [
    'app/api/items/[type]/[id]/assist/route.ts:databricksSchemaContext',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE (the admin branch only). ' +
        'It reads the column names of a whole schema of the Databricks workspace, for a tenant admin only.',
    },
  ],
  [
    'lib/azure/tabular-eval-client.ts:admitModelRead',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mine.has('],
      why:
        'ORG-WIDE (the admin branch only). ' +
        'It judges a table and a database of the SQL endpoint of the deployment. `evalDax` has loaded the model, and every other caller reads the tables of that model.',
    },
  ],
  [
    'lib/install/provisioners/mirrored-databricks.ts:mirroredDatabricksProvisioner',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE (the admin branch only). ' +
        'A tenant admin lets the Console read a catalog of the Databricks workspace of the deployment. Every other caller mounts tables of items they can open.',
    },
  ],
  [
    'lib/api/feature-table-access.ts:featureTableNameProblem',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'split('],
      why:
        'ORG-WIDE (the admin branch only), and a check of the name. `isTenantAdmin` decides who may leave out the catalog ' +
        'of a Databricks table; no item document is read for it. Who may use the table is decided by ' +
        '`denyFeatureTable`, on the item that records it.',
    },
  ],
  [
    'lib/api/databricks-access.ts:denyTables',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mayUseRecordedObject('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may use a table of the Databricks workspace, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item that records the table or its schema, through `resolveItemAccessByOid`, ' +
        'which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/databricks-access.ts:readableTables',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'readableRecords('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who sees every table of the Databricks workspace, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item that records the table or its schema, through `resolveItemAccessByOid`, ' +
        'which carries the tenant boundary.',
    },
  ],
  [
    'app/api/items/dataset/_lib/dataset-item-scope.ts:datasetAssetOf',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'resolveItemAccessByOid(', 'datasetItemNotFound('],
      why:
        'ORG-WIDE (the admin branch only). `resolveItemAccessByOid(session, id, \'dataset\')` runs first and carries the ' +
        'tenant boundary. `isTenantAdmin` decides whether a caller without that item may name a data asset of the ' +
        'deployment\'s Foundry workspace; no item document is read for it. Anyone else gets a 404.',
    },
  ],
  [
    'lib/api/databricks-access.ts:readablePage',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'readableTableRows('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who sees every row about the tables of the Databricks workspace, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller gets the rows that `readableTableRows` admits, through `readableTables` and `resolveItemAccessByOid`, ' +
        'which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/databricks-access.ts:denyWarehouseUse',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'authorizeWarehouseTarget(', 'isDeploymentSharedWarehouse('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may run a query on a SQL warehouse, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item the warehouse is linked to, through `authorizeItemWorkspace`, ' +
        'which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/dq-access.ts:denyDqTarget',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'denyTables(', 'admitCallerDatabase('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may run data quality rules on a Data Explorer database, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item that owns the database, through `admitCallerDatabase`, ' +
        'which carries the tenant boundary.',
    },
  ],
  [
    'app/api/dab/_lib/dab-preview-access.ts:dabPreviewRole',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'preview.canWrite', 'preview.applied'],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the caller may choose the role of a preview on the one Data API ' +
        'runtime of the deployment. The item check comes first, the same for everyone: `dabPreviewItem` through ' +
        '`resolveItemAccessByOid` (the tenant boundary); an admin gets no item that way that they could not open. Every other caller gets a role only from the record of what was applied.',
    },
  ],
  [
    'lib/api/apim-call-access.ts:denyApiCall',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mayCall(', 'versionServed('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the caller may call any API of the API Management service that ' +
        'every workspace shares. The function opens no workspace or item document itself; item access goes through ' +
        '`mayCall`, whose `denyApimObject` and `mayUseRecordedObject` ask `resolveItemAccessByOid`.',
    },
  ],
  [
    'app/api/duckdb/query/route.ts:POST',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'admitStorageRead('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the caller may send free SQL, or have the ' +
        'engine open an Iceberg table, on the deployment\'s own query engine. The handler opens no ' +
        'workspace or item document itself. The source form goes through `admitStorageRead`, which asks ' +
        '`resolveItemAccessByOid` (the tenant boundary) for the lakehouse that holds the path.',
    },
  ],
  [
    'app/api/warehouse/query/route.ts:POST',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the caller may run SQL on the shared dedicated SQL pool. ' +
        'The request names no item or workspace, and the handler reads no such document.',
    },
  ],
  [
    'app/api/items/slate-app/[id]/query/run/route.ts:POST',
    {
      verdict: 'NARROWS',
      requires: ['loadOwnedItem(', 'isTenantAdmin(', 'runOverWorkspaceLakehouses('],
      why:
        'NARROWS (as to item and workspace). `loadOwnedItem` runs first and answers 404 for an app the ' +
        'caller has no access to. The isTenantAdmin read then only picks how a SQL query runs: as written ' +
        'for a tenant admin, or through `runOverWorkspaceLakehouses`, which confines the text to the ' +
        'lakehouses in the workspace of that app.',
    },
  ],
  [
    'app/api/flightsql/session/route.ts:POST',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mintFlightTicket('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the caller may create a ticket for the ' +
        'deployment\'s own query engine. The handler refuses everyone else first, and opens no ' +
        'workspace or item document.',
    },
  ],
  [
    'lib/azure/adx-target-record.ts:adxTargetRecord',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'endpointHost('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides whether the save of an Azure Data Explorer connection ' +
        'records the cluster and database it may use with the Console identity. The function reads ' +
        'and opens no workspace or item document. Its callers have already loaded the caller\'s own ' +
        'connection, and the cluster is confirmed separately by `admitKustoCluster` at use.',
    },
  ],
  [
    'app/api/lakehouse/_lib/storage-read.ts:callerCanRead',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'resolveItemAccessByOid(', 'scopePathToRoot('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides whether any path may be read on a ' +
        'storage account that `admitStorageAccount` has already matched to the deployment, or to a ' +
        'landing zone of the caller\'s tenant. It opens no workspace or item document. Every other ' +
        'caller goes through `resolveItemAccessByOid` (the tenant boundary) for the lakehouse, report ' +
        'or semantic model that holds the path, and `scopePathToRoot` for the lakehouse root.',
    },
  ],
  [
    'lib/api/adf-access.ts:denyAdfAccess',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'isDeploymentFactory(', 'adfItemAccess(', 'isConnectedFactory(', 'access?.canWrite'],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may use a Data Factory, a ' +
        'resource of the deployment; it returns before any workspace or item document is read. ' +
        'Every other caller is judged on `adfItemAccess` (-> `resolveItemAccessByOid`, which carries ' +
        'the tenant boundary).',
    },
  ],
  [
    'lib/copilot/data-service-tools.ts:byRole',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'askerSession('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides who may use the shared Synapse, lake and Databricks ' +
        'services without an item, as in the matching routes. The admin branch reads no workspace ' +
        'or item document. Every other caller works in an item, through the guard of that route.',
    },
  ],
  [
    'lib/api/databricks-access.ts:mayChangeDatabricksObject',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mayUseRecordedObject(', 'resolveItemAccessByOid('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change an object in the Databricks workspace, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item that records the object or is named in its owner mark, ' +
        'through `resolveItemAccessByOid`, which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/databricks-access.ts:denyDatabricksWork',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'pageItemAccess(', '?.canWrite'],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change the Databricks workspace, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on `pageItemAccess`, ' +
        'through `resolveItemAccessByOid`, which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/stream-analytics-access.ts:denyAsaJob',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'editableJobOwner('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change a Stream Analytics job, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged on the item that records the job or is named in its owner tag, ' +
        'through `editableJobOwner` (-> `resolveItemAccessByOid`, which carries the tenant boundary).',
    },
  ],
  [
    'lib/api/databricks-sql-access.ts:admitDatabricksSql',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'denyWarehouseUse(', 'denyTables('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may run any statement on a SQL warehouse, ' +
        'a resource of the deployment; no item document is read for it. Every other ' +
        'caller is judged by `denyWarehouseUse` and `denyTables`, on the items that record the warehouse and the ' +
        'tables, through `resolveItemAccessByOid`, which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/synapse-access.ts:denySynapseRun',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'denySynapseObject(', 'denyReferences('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may run any object of the ' +
        'Synapse workspace, a resource of the deployment. Every other caller is judged by ' +
        '`denySynapseObject` and `denyReferences`, on the items that record the objects, through ' +
        '`resolveItemAccessByOid`, which carries the tenant boundary.',
    },
  ],
  [
    'lib/api/synapse-access.ts:mayChange',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'canUseAnItem(', 'owners('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change an object in the ' +
        'Synapse workspace, a resource of the deployment; it returns before any item document is ' +
        'read. Every other caller is judged on the items that record the object, through ' +
        '`canUseAnItem` (-> `resolveItemAccessByOid`, which carries the tenant boundary).',
    },
  ],
  [
    'lib/api/synapse-access.ts:denySynapseWork',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'pageItemAccess(', '?.canWrite'],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change the Synapse ' +
        'workspace, a resource of the deployment; it returns before any item document is read. ' +
        'Every other caller is judged on `pageItemAccess` (-> `resolveItemAccessByOid`, which ' +
        'carries the tenant boundary).',
    },
  ],
  [
    'lib/api/synapse-access.ts:maySendSynapseWork',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'refItemAccess(', '?.canWrite'],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may schedule Spark code on ' +
        'the deployment\'s Spark service; it returns before any item document is read. Every other ' +
        'caller is judged on `refItemAccess` (-> `resolveItemAccessByOid`, which carries the ' +
        'tenant boundary).',
    },
  ],
  [
    'lib/scheduler/schedule-access.ts:mayRunOnAdx',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'resolveItemAccessByOid(', '!access?.canWrite', 'workspaceAdxScope('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may schedule a command on ' +
        'the deployment\'s ADX cluster; it returns before any item document is read. Every other ' +
        'caller is judged on `resolveItemAccessByOid`, which carries the tenant boundary, and on ' +
        'the databases of that item.',
    },
  ],
  [
    'lib/api/apim-access.ts:denyApimObject',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'resolveItemAccessByOid(', '?.canWrite'],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may change the API ' +
        'Management service, a resource of the deployment; it returns before any item document is ' +
        'read. Every other caller is judged on `resolveItemAccessByOid`, which carries the tenant ' +
        'boundary.',
    },
  ],
  [
    'lib/api/messaging-entity-access.ts:denyRecordedEntity',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'mayUseRecordedObject('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides who may use an event hub, queue ' +
        'or topic of the deployment\'s own namespaces; it returns before any item document is read. ' +
        'Every other caller is judged on `mayUseRecordedObject` (-> `resolveItemAccessByOid`, ' +
        'which carries the tenant boundary).',
    },
  ],
  [
    'lib/api/messaging-entity-access.ts:createEntityForItem',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'pageItemAccess(', '!admin && !access?.canWrite', 'if (!taken && access?.canWrite)'],
      why:
        'ORG-WIDE. An admin may create an event hub, queue or topic on the deployment\'s own ' +
        'namespaces without an item. The item document is read for every caller, through ' +
        '`pageItemAccess` (-> `resolveItemAccessByOid`, which carries the tenant boundary), and ' +
        'written only when that access has `canWrite`.',
    },
  ],
  [
    'lib/api/deployment-scope.ts:denyForeignResource',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'parseArmResourceId(', 'denyUnlessDeploymentResource('],
      why:
        'ORG-WIDE. `isTenantAdmin` decides who may name an Azure resource outside the deployment ' +
        'inventory. No workspace or item document is read.',
    },
  ],
  [
    'lib/azure/connections-store.ts:consoleIdentityTargetFor',
    {
      verdict: 'ORG-WIDE',
      requires: ['usesConsoleIdentityForSql(', 'connectionNeedsAdmin(', 'isTenantAdmin('],
      why:
        'ORG-WIDE (the admin branch only). `isTenantAdmin` decides whether a stored connection may ' +
        'be recorded as using the Console identity on a SQL database, a resource of the deployment. ' +
        'The connection is the caller\'s own: createConnection writes it to the caller\'s partition, ' +
        'and the PATCH route loads it from there first. No workspace or item document is read.',
    },
  ],
  [
    'lib/azure/postgres-sign-in.ts:postgresTargetFor',
    {
      verdict: 'ORG-WIDE',
      requires: ['usesConsoleIdentity(', 'isTenantAdmin(', 'recordPostgresServer('],
      why:
        'ORG-WIDE (the admin branch only). The PostgreSQL twin of consoleIdentityTargetFor above: ' +
        '`isTenantAdmin` decides whether a stored connection may be recorded as using the Console ' +
        'identity on a PostgreSQL server, a resource of the deployment. The connection is the ' +
        'caller\'s own, written to and loaded from the caller\'s partition. No workspace or item ' +
        'document is read.',
    },
  ],
  [
    'lib/azure/postgres-server-binding.ts:bindRefusal',
    {
      verdict: 'ORG-WIDE',
      requires: ['access.canWrite', 'isTenantAdmin(', 'platformPostgresKind(', 'createdByItem('],
      why:
        'ORG-WIDE (the admin branch only). The only caller, the lakebase-postgres PATCH route, runs ' +
        '`authItem(id, { write: true })` (-> `resolveItemAccessByOid`, which carries the tenant ' +
        'boundary) first and passes that resolved access in; a caller without write access is ' +
        'refused before the admin test. `isTenantAdmin` decides which PostgreSQL server, a resource ' +
        'of the deployment, may be bound to that item. No workspace or item document is read.',
    },
  ],
  [
    'lib/azure/postgres-server-binding.ts:copyRefusal',
    {
      verdict: 'ORG-WIDE',
      requires: ['access.canWrite', 'isTenantAdmin(', 'platformPostgresKind('],
      why:
        'ORG-WIDE (the admin branch only). Both callers, the lakebase-postgres branches and replicas ' +
        'POST routes, run `authItem(id, { write: true })` (-> `resolveItemAccessByOid`) first and ' +
        'pass that resolved access in; a caller without write access is refused before the admin ' +
        'test. `isTenantAdmin` only decides whether the deployment\'s own Lakebase server may be ' +
        'copied. No workspace or item document is read.',
    },
  ],
  [
    'lib/api-gateway/admin-gate.ts:planeCapabilityUsed',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE (function scope), and it grants nothing. `planeCapabilityUsed(session)` is called ' +
        'only AFTER `withCapability(\'apiplane-admin\')` has already passed or refused the request; ' +
        'it reads `isTenantAdmin` solely to choose the label (`tenant-admin` vs `apiplane-admin`) ' +
        'recorded on the audit row. It reads no workspace document and returns no data.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/folders/route.ts:guard',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE (function scope). `guard()` takes NO parameters: it returns a 401, a 403, or the ' +
        'session, and resolves no workspace. Whether its CALLERS scope the route `[id]` is a ' +
        'property of those handlers, not of this function, and is outside 8h\'s per-function model ' +
        'either way — `check-route-guards.mjs` is what covers the handlers.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/task-flows/route.ts:guard',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE (function scope). Identical shape to the `folders` guard above — no parameters, no ' +
        'workspace resolution, admin-or-403 only.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/task-flows/[flowId]/route.ts:guard',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why: 'ORG-WIDE (function scope). Identical shape to the two guards above.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/identity/route.ts:GET',
    {
      verdict: 'NARROWS',
      requires: ['resolveAdminWorkspace(', 'isTenantAdmin('],
      why:
        'NARROWS. `resolveAdminWorkspace(id)` runs FIRST and is the tenant-bounded resolution (it is ' +
        'in REQUIRED_AUTHORIZERS and is checked by 8a-8e); the `isTenantAdmin` test that follows ' +
        'REFUSES a non-admin owner with 403 `admin_only`. The flag subtracts reach here, it does ' +
        'not add any.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/identity/route.ts:POST',
    {
      verdict: 'NARROWS',
      requires: ['resolveAdminWorkspace(', 'isTenantAdmin('],
      why:
        'NARROWS. Same two-step as the GET above: `resolveAdminWorkspace` then a 403 for a non-admin.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/route.ts:DELETE',
    {
      verdict: 'NARROWS',
      requires: ['resolveAdminWorkspace(', 'isTenantAdmin('],
      why:
        'NARROWS. `resolveAdminWorkspace(params.id)` first, then a 403 for a non-admin owner — the ' +
        'destructive tenant-wide delete is admin-only ON TOP OF the resolved workspace, never ' +
        'instead of resolving one.',
    },
  ],
  [
    'app/api/admin/workspaces/[id]/networking/_gate.ts:authorizeNetworking',
    {
      verdict: 'NARROWS',
      requires: ['resolveAdminWorkspace(', 'isTenantAdmin('],
      why:
        'NARROWS. `resolveAdminWorkspace(id)` first, then a 403 for a non-admin owner, because shared ' +
        'landing-zone networking is admin-only. Same two-step as the three above.',
    },
  ],
  [
    'app/api/governance/govern/copilot/route.ts:POST',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE. `!isTenantAdmin -> 403`, then an AOAI chat stream against the DEPLOYMENT\'s Foundry ' +
        'target. No workspace id, no item id, no Cosmos partition — there is no tenant boundary for ' +
        'the flag to cross.',
    },
  ],
  [
    'app/api/governance/govern/trigger-scan/route.ts:adminGate',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE. `!isTenantAdmin -> 403` and nothing else; the route it gates triggers a scan on the ' +
        'DEPLOYMENT\'s Purview account. Same class as `feature-gate.ts:requireTenantAdmin`.',
    },
  ],
  [
    'lib/access/approval-authority.ts:resolveApprovalAuthority',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin('],
      why:
        'ORG-WIDE. Resolves whether the caller may review ACCESS REQUESTS at all (tenant-admin, a ' +
        'delegated capability, or a named approver). Its subject is the approval surface, not a ' +
        'workspace; the workspace decision still runs separately wherever one is in play.',
    },
  ],
  [
    'app/api/marketplace/products/[id]/certify/route.ts:POST',
    {
      verdict: 'NARROWS',
      // #4007 — THE CONJUNCT THIS REASON ARGUES FOR AT LENGTH IS NOW PINNED. It
      // was not, and deleting `&& sameTenantConfirmed(...)` from the route left
      // this guard at RC=0 printing OK while the entry below still asserted it.
      // `getProduct(` pins the tenant-bounded point read the "tenant-bounded
      // before the flag is consulted" claim rests on; `isTenantAdmin(` pins the
      // deliberate inline spelling the reason's last sentence promises 8h can
      // still see.
      // #4010 — `classifyTenantMatch(` JOINS THE PIN SET, and the reason below
      // was rewritten because its old last paragraph asserted something the
      // measurement disproved: it argued the `sameTenantConfirmed` conjunct was
      // load-bearing "because a session with no tid scoped the grant to a
      // PRINCIPAL rather than a tenant". True as far as it went — but the point
      // read's partition key IS `product.tenantId`, so the conjunct was
      // always-true for a tid-bearing session and always-false for a tid-less
      // one, i.e. a no-op in one direction and a permanent refusal in the other.
      // An entry that argues for a conjunct that never discriminated is the
      // #4007 failure one level up, so it is stated as measured.
      requires: ['getProduct(', 'sameTenantConfirmed(', 'classifyTenantMatch(', 'isTenantAdmin('],
      why:
        'NARROWS, WITH ONE HONEST AMENDMENT TO THAT LABEL — read the function before reusing this ' +
        'wording elsewhere. Outside the net because it is a route handler: after the route-toolkit ' +
        'migration its parameters are `_req: NextRequest, { session, params }`, so no parameter ' +
        'names a workspace or an item. STRUCTURE, as observed: `getProduct(tenantScopeId(session), ' +
        'id)` runs FIRST and is a Cosmos POINT READ whose partition key IS the tenant ' +
        '(`marketplace`, PK /tenantId — cosmos-client.ts:878), so the record is tenant-bounded ' +
        'before the flag is consulted, and a product in another partition 404s rather than ' +
        'reaching the decision. The `isTenantAdmin` test is then written as a REFUSAL (`!isOwner && ' +
        '!(isTenantAdmin(session) && sameTenantConfirmed(...)) -> 403`); `grants` is true here only ' +
        "because the negated shape's fall-through return is an ALLOW by this file's value model. " +
        'THE AMENDMENT: the flag adds no CROSS-TENANT reach — it is conjoined with ' +
        '`sameTenantConfirmed(session.claims.tid, product.tenantId)`, the one implementation of the ' +
        'comparison, which is a positive match that fails closed on `unconfirmed` — but it DOES add ' +
        'intra-tenant reach (an admin may re-certify a product they do not own). That widening is ' +
        'deliberate: it is the escape hatch that keeps an orphaned row recoverable, and #2703 is ' +
        'about the tenant boundary, not about ownership. Stated rather than rounded into "adds no ' +
        'reach", which would claim more than was observed. WHAT THE TENANT CONJUNCT ACTUALLY DOES ' +
        'HERE, MEASURED (#4010, correcting this entry\'s earlier claim that it was load-bearing): ' +
        'the partition key of the point read IS `product.tenantId`, and `tenantScopeId` is ' +
        '`tid || oid`, so `sameTenantConfirmed(session.claims.tid, product.tenantId)` was ALWAYS ' +
        'TRUE for a tid-bearing session and ALWAYS FALSE for a tid-less one — a no-op in one ' +
        'direction and a PERMANENT 403 in the other, which killed the orphan-recovery hatch in ' +
        'exactly the single-operator bootstrap most likely to hold orphaned rows. The route now ' +
        'ORs in `classifyTenantMatch(...) === \'unconfirmed\'` gated on partition identity ' +
        '(`tenantScopeId(session) === product.tenantId`), so the read\'s own bound stands in ' +
        'where there is no tid to compare; `different-tenant` still refuses. That expression is ' +
        'pinned by TID_COMPARISON_PINS in this file — both pins must be read together. ' +
        'The route keeps `isTenantAdmin` inline in the `if` on purpose so 8h can still see ' +
        'this decision.',
    },
  ],
  // ── ADMITTED BY THE #4006 SHAPE REPAIR, NOT PRE-EXISTING ────────────────────
  // These three were invisible to the old `/\bisTenantAdmin\s*\(/`-in-the-path-
  // condition detector and appeared the moment it was replaced. Two of them are
  // the exact rewrites #4006 enumerates — a TERNARY grant and an ENV-VAR
  // re-derivation that calls the helper not at all. They are recorded here on
  // first sight, which is the census working as designed rather than a
  // regression: the blind set shrank and what came out of it got read.
  [
    'lib/audit/audit-scope.ts:auditScopeIdsForViewer',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'auditScopeIds('],
      why:
        'ORG-WIDE. THE TERNARY SHAPE #4006 NAMES, found by the repair that models it: `return ' +
        'isTenantAdmin(session) ? auditScopeIds(session.claims) : [session.claims.oid];`. The ' +
        'grant is the conditional expression itself, so `isTenantAdmin` never entered any `if` ' +
        'path condition and the old detector could not see it. What it widens, as observed in ' +
        "`auditScopeIds`: the caller's OWN Entra `tid` is added to the audit-log read scope — the " +
        "caller's own tenant, never another. There is no workspace and no item in play, and the " +
        'module\'s own docblock states the invariant ("Widening a read to the caller\'s `tid` ' +
        'widens it to the caller\'s own Entra tenant only — never across tenants"). No cross-tenant ' +
        'reach is added, so the flag has no tenant boundary to cross here.',
    },
  ],
  [
    'lib/azure/domain-hierarchy.ts:isDomainTenantAdmin',
    {
      verdict: 'ORG-WIDE',
      requires: ['LOOM_TENANT_ADMIN_OID', 'LOOM_TENANT_ADMIN_GROUP_ID'],
      why:
        'ORG-WIDE. THE ENV-VAR RE-DERIVATION #4006 NAMES: a SECOND implementation of the admin ' +
        'verdict that never calls `isTenantAdmin` and therefore carried no token for the old ' +
        'detector to match. It takes an `oid` and reads `LOOM_TENANT_ADMIN_OID` / ' +
        '`LOOM_TENANT_ADMIN_GROUP_ID` directly; no workspace, no item, no Cosmos partition. ' +
        'OBSERVED AND STATED RATHER THAN ROUNDED OFF: when NEITHER env var is set it returns ' +
        '`true` for everyone — a deliberate, documented fail-OPEN default (the console is already ' +
        'admin-gated, and defaulting closed would lock an unconfigured deployment out of its own ' +
        'domain settings). That default is why it reads as a grant to this file\'s value model. ' +
        'Its only current callers are its own unit tests: `grep -rn isDomainTenantAdmin app lib` ' +
        'returns the definition, the tests, and one comment in `lib/auth/domain-role.ts` ' +
        'contrasting it with the real helper — no route reaches it, so no tenant boundary sits ' +
        'behind it today. If a route ever does call it, that call is the thing to re-review.',
    },
  ],
  [
    'app/api/internal/cost-anomaly/run/route.ts:recipientsFor',
    {
      verdict: 'ORG-WIDE',
      requires: ['LOOM_TENANT_ADMIN_OID'],
      why:
        'ORG-WIDE, AND NOT AN AUTHORIZATION DECISION AT ALL. It builds the NOTIFICATION recipient ' +
        "list for a cost-anomaly rule: the rule's own recipients, else the bootstrap " +
        '`LOOM_TENANT_ADMIN_OID` so a fresh deploy still notifies a real person. It reads as a ' +
        "grant only because the env value is bound to a local and returned through a ternary — " +
        "this file's value model calls a non-empty return an ALLOW, and the deliberate generosity " +
        'that produces (documented on probe P6) is what also keeps the four NARROWS entries above ' +
        'in the population. Nothing here decides access to anything: the route\'s own ' +
        'authorization is `authed()`, an internal bearer-token check, several frames up.',
    },
  ],
  [
    'app/api/workspaces/[id]/folders/route.ts:assertWorkspaceAccess',
    {
      verdict: 'NARROWS',
      requires: ['isTenantAdmin(', 'readWorkspaceById(', 'sameTenantConfirmed('],
      why:
        'NARROWS — FIXED IN #3891, AND THIS ENTRY IS NOW THE PIN ON THE FIX RATHER THAN ON THE ' +
        'FINDING. It USED to read `if (isTenantAdmin(session)) return !!(await ' +
        'readWorkspaceById(id));`. `readWorkspaceById` is a raw cross-partition document read with ' +
        'NO tenant predicate — its own NON_AUTHORIZERS reason in this file says so, and says the ' +
        'RESOLVER is what subjects the result to the tid comparison. Nothing subjected it here, so ' +
        'a tenant admin in tenant A reached GET/POST/PATCH/DELETE on the folder tree of a ' +
        'workspace in tenant B. It was a #3833-family member in a THIRD spelling: neither ' +
        '`isTenantAdmin(session)) return null` nor an unfiltered `loadWorkspaceAdmin`, which is why ' +
        'the two-shape grep that closed the other members did not surface it. It is also outside ' +
        'the scope net for the same reason #3855 was — its parameter is called `id`. THE READ IS ' +
        'NOW SUBJECTED IN PLACE: the admin branch keeps the cross-partition lookup (an admin ' +
        'legitimately opens workspaces they do not own) and then requires ' +
        '`sameTenantConfirmed(session.claims.tid, wsDoc.tid)` — the ONE comparison in ' +
        'lib/auth/tenant-boundary.ts, a POSITIVE match that fails closed on `unconfirmed`, so a ' +
        'tid-less session (#3845) and an unstamped pre-rel-T11 workspace are both refused rather ' +
        'than admitted. WHAT IT NARROWS AND WHAT IT DOES NOT: the owner point-read above is ' +
        'byte-identical, and an admin opening a workspace stamped with their own tid is ' +
        'unaffected; what is lost is exactly the cross-tenant and unconfirmed reach. The three ' +
        '`requires` tokens pin the fix (#4007): drop the comparison and this entry no longer ' +
        'describes the code, so the build reddens. Section 8i is the SHAPE-keyed backstop that ' +
        'does not depend on this entry, on the function name, or on any of the three spellings.',
    },
  ],
  [
    'app/api/lakehouse/_lib/item-scope.ts:scopeItemPath',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'authorizeLakehouse('],
      why:
        'ORG-WIDE (the admin branch only). The `isTenantAdmin` test is reached ONLY when the request ' +
        'carries no `lakehouseId`: the caller then names a deployment storage container and path ' +
        'directly, no workspace and no item is in play, and a non-admin is answered 403 before any ' +
        'storage call. Every request that names a lakehouse takes the other branch, ' +
        '`authorizeLakehouse(session, lakehouseId, ...)`, which delegates to ' +
        '`resolveItemAccessByOid` (checked by 8a-8e) and never consults the admin flag. Both tokens ' +
        'are pinned: drop the item branch and this entry no longer describes the function.',
    },
  ],
  [
    'app/api/lakehouse/paths/route.ts:GET',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'authorizeLakehouse('],
      why:
        'ORG-WIDE (the admin branch only). Same shape as `scopeItemPath` above: the `isTenantAdmin` ' +
        'test guards the listing form that names a deployment container with no `lakehouseId`, where ' +
        'no workspace or item is in play, and refuses a non-admin with 403 before any storage call. ' +
        'The `lakehouseId` form is decided by `authorizeLakehouse` (-> `resolveItemAccessByOid`) and ' +
        'does not read the admin flag.',
    },
  ],
  [
    'app/api/lakehouse/_lib/adls-scope.ts:resolveAdlsScope',
    {
      verdict: 'UNRESOLVED',
      requires: ['authorizeLakehouse(', 'isTenantAdmin('],
      why:
        'UNRESOLVED (recorded here so it prints on every run; this guard does not clear it). ADLS ' +
        'shortcuts and browse share one container scope, decided in this function. The lakehouse item ' +
        'is resolved FIRST: `authorizeLakehouse(session, lakehouseId)` (-> `resolveItemAccessByOid`, ' +
        'checked by 8a-8e) answers 404 before the admin flag is read, and both callers answer 400 ' +
        'without an item id. The `isTenantAdmin` test then widens STORAGE reach on the Console ' +
        'identity rather than workspace reach: a tenant admin may use any account and container, ' +
        'while everyone else is limited to the deployment\'s lake containers and the containers ' +
        'readable lakehouses in that workspace record (403 otherwise). Neither NARROWS (the flag ' +
        'grants) nor ORG-WIDE (an item is in play) describes that, and this guard bounds workspaces, ' +
        'not storage accounts. Both tokens are pinned: drop the item check and this entry no longer ' +
        'describes the function.',
    },
  ],
  [
    'app/api/lakehouse/permissions/route.ts:DELETE',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'objectTabBinding(', 'revokeContainerRoleAssignmentInScope('],
      why:
        'ORG-WIDE (function scope). Tenant-admin-or-403, same as POST in this file; the admin flag ' +
        'is the write authority. The object tab also requires `lakehouseId`: `objectTabBinding` ' +
        'authorizes that item for READ (`authorizeItem` -> `resolveItemAccessByOid`, which does not ' +
        'read the admin flag) and resolves its container and bound storage account, answering 409 ' +
        'when the account cannot be read. It revokes only an id that is shaped as a role assignment ' +
        'on that container AND appears in that container\'s listing on that account ' +
        '(revokeContainerRoleAssignmentInScope). The item step narrows the admin write; it never ' +
        'widens it.',
    },
  ],
  [
    'app/api/items/lakehouse/[id]/query/route.ts:POST',
    {
      verdict: 'ORG-WIDE',
      requires: ['guardAdxItemRequest(', 'isTenantAdmin(', 'confineToItem('],
      why:
        'ORG-WIDE (function scope). Every caller is first authorized against the lakehouse item by ' +
        'guardAdxItemRequest, which carries the workspace ladder. isTenantAdmin only decides whether ' +
        'the SQL text also passes confineToItem (the item-root classifier); a tenant admin runs the ' +
        'text unchanged. No workspace document is read on the admin branch.',
    },
  ],
  [
    'app/api/lakehouse/permissions/route.ts:GET',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'authorizeItem(', 'objectTabBinding('],
      why:
        'ORG-WIDE (the admin branch only). Same shape as `paths/route.ts:GET` above: the ' +
        '`isTenantAdmin` test is reached ONLY when the request carries no `lakehouseId`, where no ' +
        'workspace or item is in play, and a non-admin is answered 403 before any listing. Every ' +
        'request that names a lakehouse is decided by `authorizeItem` (`authorizeLakehouse` with the ' +
        'refusal code and remediation added; -> `resolveItemAccessByOid`), which does not read the ' +
        'admin flag; the object tab reaches it through `objectTabBinding`. The object tab then lists ' +
        'role assignments only on the item\'s own container, on its bound storage account. The ' +
        'SQL-plane tabs list the shared dedicated pool\'s catalogue for any caller the item check ' +
        'admits (not narrowed to the item\'s tables; #4850). Both tokens are pinned: drop the item branch and ' +
        'this entry no longer describes the function.',
    },
  ],
  [
    'app/api/items/_lib/warehouse-item-binding.ts:authorizeWarehouseTarget',
    {
      verdict: 'ORG-WIDE',
      requires: ['isTenantAdmin(', 'authorizeItemWorkspace(', 'allowReadRoles: true'],
      why:
        'ORG-WIDE (the admin branch only), #3669. The `isTenantAdmin` test is reached ONLY when the ' +
        'Databricks SQL warehouse carries no `loom_item_id` tag, or a tag naming no ' +
        '`databricks-sql-warehouse` item: no workspace and no item is in play, the warehouse is a ' +
        'resource of the DEPLOYMENT\'s Databricks workspace, and a non-admin gets the coded 404. A ' +
        'warehouse whose tag names an item takes the other branch, `authorizeItemWorkspace(session, ' +
        '{ workspaceId, itemId, allowReadRoles: true })` with the item\'s workspace, which never ' +
        'consults the admin flag here and returns its own 409 on a tenant mismatch. The three tokens ' +
        'pin PRESENCE only: this guard checks that each substring is in the masked body, not where ' +
        'it sits or in which order, so moving the admin test above the item branch would still pass ' +
        'here. That ORDER is enforced by vitest, in ' +
        'app/api/items/[type]/[id]/ai-function/__tests__/warehouse-binding.test.ts: "goes through ' +
        'the ladder for a tagged warehouse, and its 409 passes through" (an admin short-circuit ' +
        'turns that 409 into a 200) and its positive pair "runs on a tagged warehouse in a ' +
        'workspace the resolver grants".',
    },
  ],
  // The two serverless SQL routes that share the SQL tab's classifier (#4841). Same shape as
  // `lakehouse/[id]/query/route.ts:POST` above: the item check runs first, and the admin flag
  // only picks the target, the database and whether the text is confined.
  [
    'app/api/items/synapse-serverless-sql-pool/[id]/query/route.ts:POST',
    {
      verdict: 'NARROWS',
      requires: ['guardSqlPoolQueryItem(', 'isTenantAdmin(', 'confineToWorkspaceLakehouses('],
      why:
        'NARROWS (as to item and workspace). `guardSqlPoolQueryItem(id)` runs first and returns its ' +
        'refusal before the body is read; it resolves the item\'s workspace from the item through ' +
        'guardSynapseItemRequest -> authorizeItemWorkspace (checked by 8a-8e). The isTenantAdmin ' +
        'read that follows admits no item and no workspace: it picks the target and database ' +
        '(the requested one for a tenant admin, master on the reader pool otherwise) and, for a ' +
        'caller who is not a tenant admin, sends the text through confineToWorkspaceLakehouses, ' +
        'whose roots come from the guarded item\'s own workspaceId.',
    },
  ],
  [
    'app/api/items/semantic-model/[id]/direct-lake/route.ts:POST',
    {
      verdict: 'NARROWS',
      requires: ['loadOwnedItem(', 'isTenantAdmin(', 'confineToWorkspaceLakehouses('],
      why:
        'NARROWS (as to item and workspace). The isTenantAdmin read sits inside `if (rawSql && ' +
        'owned)`, so it is reached only after `loadOwnedItem(id, \'semantic-model\', ...)` has ' +
        'returned the item at write level (null -> 404). It admits no item and no workspace: it ' +
        'picks the target (serverless master for a tenant admin, the Direct Lake reader pool ' +
        'otherwise) and, for a caller who is not a tenant admin, sends the text through ' +
        'confineToWorkspaceLakehouses with roots from the owned item\'s workspaceId, never the ' +
        'body\'s Power BI workspaceId.',
    },
  ],
  [
    'app/api/items/[type]/[id]/visual-query/route.ts:POST',
    {
      verdict: 'NARROWS',
      requires: ['guardSqlPoolQueryItem(', 'isTenantAdmin(', 'confineToWorkspaceLakehouses('],
      why:
        'NARROWS (as to item and workspace). The isTenantAdmin read is `serverless && ' +
        'isTenantAdmin(session)`, so it counts only for type synapse-serverless-sql-pool, and for ' +
        'that type `guardSqlPoolQueryItem(id)` has already returned (its refusal before the body is ' +
        'read). It admits no item and no workspace: it picks the target and database for the ' +
        'generated SQL and, for a caller who is not a tenant admin, sends it through ' +
        'confineToWorkspaceLakehouses with roots from the guarded item\'s workspaceId. The other ' +
        'engine types never read the flag.',
    },
  ],
]);

/**
 * The census entries' OWN integrity — checked before anything uses them (#4007).
 * A malformed entry is not a smaller census, it is a census whose claims cannot
 * be checked, which is the state this whole mechanism was added to leave.
 */
for (const [key, e] of ADMIN_SHAPE_UNSCOPED) {
  if (typeof e !== 'object' || e === null || typeof e.why !== 'string' || !e.why.trim()) {
    fail(`ADMIN_SHAPE_UNSCOPED entry \`${key}\` has no \`why\`. An entry with no observation is a membership token, which is exactly what #4007 removed.`);
    continue;
  }
  if (!CENSUS_VERDICTS.has(e.verdict)) {
    fail(
      `ADMIN_SHAPE_UNSCOPED entry \`${key}\` declares verdict \`${e.verdict}\`, which is not one of ` +
        `${[...CENSUS_VERDICTS].join(' / ')}. The verdict is DECLARED rather than parsed out of the ` +
        'prose so that rewording a first line cannot silently drop a FINDING out of the list this ' +
        'guard prints on every run.',
    );
    continue;
  }
  if (!e.why.startsWith(e.verdict)) {
    fail(
      `ADMIN_SHAPE_UNSCOPED entry \`${key}\` declares \`${e.verdict}\` but its reason opens ` +
        `\`${e.why.slice(0, 24)}…\`. The declared verdict and the prose are cross-checked against ` +
        'each other precisely so they cannot drift into two answers to one question.',
    );
  }
  const req = e.requires ?? [];
  if (!Array.isArray(req) || req.some((t) => typeof t !== 'string' || !t.trim())) {
    fail(`ADMIN_SHAPE_UNSCOPED entry \`${key}\` has a malformed \`requires\` — it must be an array of non-empty tokens.`);
    continue;
  }
  if (e.verdict === 'NARROWS' && req.length === 0) {
    fail(
      `ADMIN_SHAPE_UNSCOPED entry \`${key}\` is NARROWS with an empty \`requires\`. A NARROWS ` +
        'verdict IS the claim that a specific prior call already resolved and tenant-bounded the ' +
        'resource; with nothing pinned, that claim cannot be falsified and the entry is prose ' +
        'again (#4007). Pin the call the reason names.',
    );
  }
}

let adminShapeFunctions = 0;
let adminShapeWorkspaceScoped = 0;
let adminShapeContentPinFailures = 0;
let adminShapeContentPinsChecked = 0;
const adminShapePinnedEntries = [...ADMIN_SHAPE_UNSCOPED.values()].filter(
  (e) => (e.requires ?? []).length > 0,
).length;
const adminShapeUnscopedSeen = new Set();
/**
 * Every admin-shape function 8h saw, kept for section 8i (#3891).
 *
 * Collected HERE rather than re-walked there so the two sections cannot end up
 * scanning different populations — a second walk is a second answer to "which
 * functions grant on the admin verdict", and this guard has already paid for
 * that mistake once (#3908, two mechanisms drifting).
 */
const adminShapeSeen = [];
for (const file of files) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  const src = readSource(file);
  // THE FILE PREFILTER IS A SUPERSET OF THE PROBE, NOT A SECOND SPELLING (#4006).
  // This was `ISADMIN.test(src)`, which skipped the whole file when the grant
  // was re-derived from `process.env.LOOM_TENANT_ADMIN_OID` — no token, no scan,
  // and the guard printed OK having never masked the module. See
  // {@link ADMIN_VERDICT_PREFILTER} for why this cannot discard a probe hit.
  if (!ADMIN_VERDICT_PREFILTER.test(src)) continue;
  const masked = mask(src);
  for (const fn of adminShapeFunctionsIn(src, file)) {
    adminShapeFunctions += 1;
    const line = masked.slice(0, fn.declAt).split('\n').length;
    adminShapeSeen.push({ rel, line, fn });
    if (!ADMIN_GRANT_SCOPE.test(fn.params)) {
      // NOT "not a workspace-scoped decision" — that is what this line used to
      // claim, and it was false of `assertItemAccess` (#3877). All this branch
      // establishes is that the parameter-name net did not reach the function.
      if (rel.startsWith('lib/auth/')) continue; // 8a-8e judge these by module
      const key = `${rel}:${fn.name}`;
      adminShapeUnscopedSeen.add(key);
      const entry = ADMIN_SHAPE_UNSCOPED.get(key);
      if (!entry) {
        fail(
          `${rel}:${line}: ${fn.name}() grants access on an isTenantAdmin-bearing condition, and ` +
            "8h's scope net does NOT reach it (its parameters are " +
            `\`${norm(fn.params).slice(0, 70)}\`). That is the #3877 state exactly: the guard ` +
            'would print OK over it. Either give the decision a workspace/item-named parameter so ' +
            '8h judges it, route it through resolveWorkspaceAccessByOid, or add it to ' +
            'ADMIN_SHAPE_UNSCOPED in this guard WITH what a reviewer actually observed in the ' +
            'function — NARROWS / ORG-WIDE / UNRESOLVED. An entry there clears nothing; it only ' +
            'stops the blind set growing in silence.',
        );
        continue;
      }
      // ── #4007 CONTENT PIN — the entry's claim, checked against the function ──
      // Membership was the WHOLE test before this. `fn.body` is MASKED, so a
      // comment restating the claim or a string literal quoting it cannot
      // satisfy the pin — only the code can.
      for (const token of entry.requires ?? []) {
        if (fn.body.includes(token)) { adminShapeContentPinsChecked += 1; continue; }
        adminShapeContentPinFailures += 1;
        fail(
          `${rel}:${line}: ${fn.name}() no longer contains \`${token}\`, which its ` +
            'ADMIN_SHAPE_UNSCOPED entry pins as load-bearing. THE ENTRY IS NOT AUTOMATICALLY ' +
            'STALE — read the reason and decide which of the two changed: if the code was ' +
            'deliberately restructured, the ENTRY has to be rewritten to describe what is there ' +
            'now (and re-argued, since the old argument no longer applies); if the token went ' +
            'missing by accident, the CODE is the defect. What this pin refuses is the third ' +
            'option, which is what #4007 measured: deleting the exact conjunct an entry argues ' +
            'at length is load-bearing, and having this guard print OK over it. Do not delete ' +
            'the `requires` token to make the build green.',
        );
      }
      continue;
    }
    adminShapeWorkspaceScoped += 1;
    // `lib/auth/**` is covered PRECISELY by 8a-8e, which model the delegated
    // verdict; 8h's coarse model cannot and would report a false positive.
    // MEASURED, not assumed: with this skip removed the ONLY lib/auth hit is
    // `resolveAdminWorkspace`, whose isTenantAdmin gate governs a region every
    // ALLOW of which is the delegated verdict (8d proves that; 8g proves the gate
    // sits ahead of the resolver). Removing the skip therefore buys nothing and
    // costs one wrong accusation.
    if (rel.startsWith('lib/auth/')) continue;
    fail(
      `${rel}:${line}: ${fn.name}() grants access on isTenantAdmin ALONE in a ` +
        'workspace-scoped function (#3825). A tenant admin must still be shown to be in ' +
        "the workspace's tenant — route the decision through resolveWorkspaceAccessByOid.",
    );
  }
}
for (const k of [...ADMIN_SHAPE_UNSCOPED.keys()].filter((x) => !adminShapeUnscopedSeen.has(x))) {
  fail(
    `ADMIN_SHAPE_UNSCOPED entry \`${k}\` matches no admin-shape function. Either it was fixed ` +
      '(delete the entry and say so), or 8h stopped SEEING it — which is the failure mode the ' +
      'census exists to catch, and is how #3855 stayed invisible for as long as it did. ' +
      're-review before deleting.',
  );
}

// ── 8i. THE ADMIN-BYPASS FAMILY, KEYED ON THE SHAPE RATHER THAN THE SPELLING ─
//        (#3891 acceptance 3)
//
// WHY THIS SECTION EXISTS. The family has been audited three times with a grep
// for a SPELLING, and each audit missed the next member:
//
//   shape 1  `if (isTenantAdmin(session)) return null;`      (#3833 and kin)
//   shape 2  an unfiltered `loadWorkspaceAdmin`              (#3825)
//   shape 3  `return !!(await readWorkspaceById(id));`       (#3891) — neither
//            of the above, so BOTH prior audits printed OK over it while it
//            gated GET/POST/PATCH/DELETE on a folder tree cross-tenant.
//
// A guard keyed to a spelling goes blind the moment someone writes a fourth. So
// this section keys on the SHAPE the three members share and nothing else:
//
//   (1) the function GRANTS on an admin-verdict-bearing condition — not
//       re-derived here, it is exactly 8h's `adminShapeFunctionsIn` population,
//       which already models hoisting, aliasing, ternaries, bracket notation,
//       env-var re-derivation and the re-export closure (#4006); AND
//   (2) its body REACHES a workspace-document read; AND
//   (3) its body contains NO tenant SUBJECTION of that read.
//
// (2) AND (3) ARE DELIBERATELY ASYMMETRIC IN BREADTH, and that is the whole
// design. The reader probe is BROAD (any handle on the workspaces container
// counts, not only the two readers with names) because narrowing it to a known
// call is what let shape 3 through. The subjection probe is NARROW — the ONE
// comparison in `lib/auth/tenant-boundary.ts`, or a delegation to a resolver
// that applies it — because "some tenant-ish token appears nearby" is not
// evidence and would re-admit every member of this family.
//
// WHAT THIS DOES NOT ESTABLISH, stated rather than implied (R7). It is a
// whole-body test, not a dataflow test: a function that reads a workspace, calls
// `sameTenantConfirmed` on some OTHER value, and grants on the admin flag
// anyway passes here. 8h/8a-8e are what model the value; this section closes the
// specific hole that all three family members walked through, which is a read
// with NO comparison anywhere in the deciding function. It also sees only
// functions `declaredFunctions` finds, which is 8h's finder and its limits.
const WORKSPACE_DOC_READ = [
  {
    id: 'readWorkspaceById',
    re: /\breadWorkspaceById\s*\(/,
    what:
      'the exported bare cross-partition point-lookup in lib/auth/workspace-access.ts, whose own ' +
      'docblock says the RESOLVER is what subjects its result to the tid comparison — shape 3 (#3891)',
  },
  {
    id: 'loadWorkspaceAdmin',
    re: /\bloadWorkspaceAdmin\s*\(/,
    what: 'the unfiltered `SELECT * FROM c WHERE c.id = @id` in lib/auth/workspace-guard.ts — shape 2 (#3825)',
  },
  {
    id: 'workspacesContainer',
    re: /\bworkspacesContainer\s*\(/,
    what:
      'a handle on the workspaces container taken INSIDE the deciding function — a hand-rolled ' +
      'fourth reader, which is precisely the spelling this section refuses to depend on',
  },
];
/** The ONE comparison, or a delegation to a resolver that performs it. */
const TENANT_SUBJECTION =
  /\b(?:sameTenantConfirmed|classifyTenantMatch|tenantUnconfirmedCause)\s*\(|\b(?:resolveWorkspaceAccessByOid|authorizeWorkspace|authorizeItemWorkspace|requireWorkspace|resolveAdminWorkspace|resolveItemAccessByOid|resolveWorkspaceRole|authorizeWorkspaceList)\s*\(/;

/**
 * Judge ONE function for the family shape. Returns null when it is not a member.
 *
 * Split out of the tree loop so the embedded controls below run the REAL
 * judgement rather than a paraphrase of it — a control that re-implements what
 * it controls proves nothing (`csa_loom_agreement_is_not_independence_shared_method`).
 */
function familyShapeVerdict(fn) {
  const reader = WORKSPACE_DOC_READ.find((p) => p.re.test(fn.body));
  if (!reader) return null;
  if (TENANT_SUBJECTION.test(fn.body)) return null;
  return reader;
}

let familyShapeReaders = 0;
for (const { rel, line, fn } of adminShapeSeen) {
  const reader = familyShapeVerdict(fn);
  if (!reader) continue;
  familyShapeReaders += 1;
  fail(
    `${rel}:${line}: ${fn.name}() is the #3833/#3825/#3891 ADMIN-BYPASS SHAPE — it grants on an ` +
      `admin-verdict-bearing condition and reaches a workspace-document read (\`${reader.id}\`: ` +
      `${reader.what}) with NO tenant comparison and no delegation anywhere in its body. The ` +
      'read answers "a workspace with this id exists", never "it is in the caller\'s tenant". ' +
      'Fix it by calling `sameTenantConfirmed(callerTid, doc.tid)` from ' +
      '`lib/auth/tenant-boundary.ts` — the ONE implementation, a POSITIVE match that fails ' +
      'closed on `unconfirmed` — or by delegating to `resolveWorkspaceAccessByOid`, which ' +
      'applies it. Do NOT write `callerTid && doc.tid && doc.tid !== callerTid`: that is a ' +
      'non-contradiction test, it decides nothing when either side is absent, and both absences ' +
      'have live generators (#3840, #3845).',
  );
}

// ── 8i EMBEDDED CONTROLS — the section must fire on all three known spellings,
//    on a FOURTH nobody has written, and must NOT fire on the safe patterns ───
//
// THE TREE CANNOT BE THE EVIDENCE HERE, for the same reason 8h's controls exist:
// once the three members are fixed the tree population is ZERO, and zero is what
// a re-broken probe also prints. So the controls carry the section, they run
// `familyShapeVerdict` + `adminShapeFunctionsIn` — the REAL judgement, not a
// paraphrase — and the expected fire count is asserted exactly, so a control
// that stops matching is a failure rather than a smaller suite.
const FAMILY_SHAPE_PROBES = [
  {
    name: 'F1 shape 1 — `if (isTenantAdmin(s)) return null;` over an unfiltered read',
    fn: 'f1',
    expect: true,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      import { readWorkspaceById } from '@/lib/auth/workspace-access';
      export async function f1(workspaceId, session) {
        const doc = await readWorkspaceById(workspaceId);
        if (isTenantAdmin(session)) return null;
        return deny();
      }`,
  },
  {
    name: 'F2 shape 2 — the unfiltered loadWorkspaceAdmin (#3825)',
    fn: 'f2',
    expect: true,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      export async function f2(workspaceId, session) {
        if (isTenantAdmin(session)) return await loadWorkspaceAdmin(workspaceId);
        return null;
      }`,
  },
  {
    name: 'F3 shape 3 — the coerced truthy read this issue is about (#3891)',
    fn: 'f3',
    expect: true,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      import { readWorkspaceById } from '@/lib/auth/workspace-access';
      export async function f3(id, session) {
        if (isTenantAdmin(session)) {
          return !!(await readWorkspaceById(id));
        }
        return false;
      }`,
  },
  {
    name: 'F4 a FOURTH spelling nobody has written — a ternary over a raw container query',
    fn: 'f4',
    expect: true,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      import { workspacesContainer } from '@/lib/azure/cosmos-client';
      export async function f4(workspaceId, session) {
        const c = await workspacesContainer();
        const { resources } = await c.items.query({ query: 'SELECT * FROM c WHERE c.id = @id' }).fetchAll();
        return isTenantAdmin(session) ? resources[0] : null;
      }`,
  },
  {
    name: 'F5 SAFE — the comparison is present (the #3891 fix). Must NOT fire.',
    fn: 'f5',
    expect: false,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      import { readWorkspaceById } from '@/lib/auth/workspace-access';
      import { sameTenantConfirmed } from '@/lib/auth/tenant-boundary';
      export async function f5(id, session) {
        if (isTenantAdmin(session)) {
          const doc = await readWorkspaceById(id);
          return !!doc && sameTenantConfirmed(session.claims.tid, doc.tid);
        }
        return false;
      }`,
  },
  {
    // THE DELEGATION ARM OF THE SUBJECTION PROBE, and it has to be written as a
    // GRANT to be a control at all. The first draft handed the flag down
    // (`tenantAdmin: isTenantAdmin(session)`) and returned the resolver's
    // verdict — the correct pattern, but #4006's alias rule rightly says that is
    // not a grant, so `adminShapeFunctionsIn` never saw it and the control
    // measured NOTHING while reporting PASS. Caught by the "finder did not see
    // it" arm below, which is why that arm exists.
    name: 'F6 SAFE — grants on the flag, but the read is subjected by DELEGATION. Must NOT fire.',
    fn: 'f6',
    expect: false,
    src: `
      import { isTenantAdmin } from '@/lib/auth/feature-gate';
      import { readWorkspaceById, resolveWorkspaceAccessByOid } from '@/lib/auth/workspace-access';
      export async function f6(workspaceId, session) {
        const doc = await readWorkspaceById(workspaceId);
        const access = await resolveWorkspaceAccessByOid(session.claims.oid, workspaceId, {
          callerTid: session.claims.tid, tenantAdmin: isTenantAdmin(session),
        });
        if (isTenantAdmin(session)) return access ? doc : null;
        return null;
      }`,
  },
];
let familyProbesPassed = 0;
for (const p of FAMILY_SHAPE_PROBES) {
  const fn = adminShapeFunctionsIn(p.src).find((f) => f.name === p.fn);
  if (!fn) {
    fail(
      `8i control ${p.name}: 8h's own finder did not see \`${p.fn}\` as granting on the admin ` +
        'verdict at all, so this control measured NOTHING. That is a broken control, not a pass — ' +
        'the probe and the detector have to be reconciled before the section means anything.',
    );
    continue;
  }
  const fired = familyShapeVerdict(fn) !== null;
  if (fired !== p.expect) {
    fail(
      `8i control ${p.name}: expected the family-shape judgement to ${p.expect ? 'FIRE' : 'stay SILENT'} ` +
        `and it did ${fired ? 'FIRE' : 'not'}. ${p.expect
          ? 'A member of the admin-bypass family is now invisible to this guard — which is the exact ' +
            'state that let #3891 sit on main gating four HTTP verbs.'
          : 'The section is accusing a SAFE pattern; a guard that cries wolf on the correct shape is ' +
            'the one that gets weakened later (see the V9 note above).'}`,
    );
    continue;
  }
  familyProbesPassed += 1;
}
if (familyProbesPassed !== FAMILY_SHAPE_PROBES.length) {
  fail(
    `8i: ${familyProbesPassed} of ${FAMILY_SHAPE_PROBES.length} family-shape controls passed. The ` +
      'count is asserted EXACTLY so that a control which silently stopped matching reads as a ' +
      'failure rather than as a smaller suite (the zero-population class).',
  );
}

// ── 8h EMBEDDED CONTROL — the section must fire on the shape it missed ───────
//
// A GUARD WITH AN EMPTY POPULATION IS GREEN AND BLIND, AND THAT IS NOT A
// HYPOTHETICAL HERE: it is what section 8h WAS. Repairing the scope net fixed
// the instance; it did not give the section a subject, because the repair also
// fixed the only function the widened net admits. On the tree that ships this
// change 8h's judged population is ZERO AGAIN — for the good reason this time —
// so `adminShapeWorkspaceScoped: 0` and `violations: 0` are exactly what a
// re-broken net would also print.
//
// These probes are the discriminator. Each is a synthetic module fed to the SAME
// `adminShapeFunctionsIn` + `ADMIN_GRANT_SCOPE` the tree scan uses, so:
//   - narrowing ADMIN_GRANT_SCOPE back to `/\bworkspace(Id|_id)?\b/i` turns
//     probe 1 RED (it is the #3855 signature, verbatim);
//   - weakening the trigger, the value classifier or the path-condition model
//     turns probes 1-4 RED;
//   - and probe 5 is the OTHER error direction — the REPAIRED shape, which must
//     NOT be flagged, so a net or a trigger widened until everything matches is
//     caught too.
//
// PROBE 4 IS THE NARROW ONE, AND IT IS THE ONE THAT MATTERS. The evasion that
// works in this repo is not the broad rewrite, it is the bypass scoped to a
// single itemType — `workspace-guard.ts:219` records exactly that shape
// (`if (opts.itemType === 'lakehouse' && isTenantAdmin(session)) return null;`)
// as measured escape N7. A section that catches only the unconditional form
// catches only the mistake nobody makes twice.
const ADMIN_SHAPE_PROBES = [
  {
    label: 'P1 the #3855 bypass verbatim (params `session, itemId, itemType`)',
    fn: 'assertItemAccess',
    flagged: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertItemAccess(session: SessionPayload, itemId: string, itemType: string): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  const owned = await loadOwnedItem(itemId, itemType, session.claims.oid);
  if (!owned) return NextResponse.json({ ok: false }, { status: 404 });
  return null;
}`,
  },
  {
    label: 'P2 the same bypass on a workspace-named parameter (the pre-#3877 net)',
    fn: 'assertWorkspace',
    flagged: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertWorkspace(session: SessionPayload, workspaceId: string): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'P3 the bypass granting `undefined` rather than `null`',
    fn: 'assertItemAccess',
    flagged: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertItemAccess(session: SessionPayload, itemId: string): Promise<NextResponse | undefined> {
  if (isTenantAdmin(session)) return undefined;
  return NextResponse.json({ ok: false }, { status: 404 });
}`,
  },
  {
    label: 'P4 THE NARROW BYPASS — scoped to ONE itemType (measured escape N7)',
    fn: 'assertItemAccess',
    flagged: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertItemAccess(session: SessionPayload, itemId: string, itemType: string): Promise<NextResponse | null> {
  if (itemType === 'lakehouse' && isTenantAdmin(session)) return null;
  const owned = await loadOwnedItem(itemId, itemType, session.claims.oid);
  if (!owned) return NextResponse.json({ ok: false }, { status: 404 });
  return null;
}`,
  },
  {
    label: 'P5 CONTROL — the REPAIRED shape must NOT be flagged',
    fn: 'assertItemAccess',
    flagged: false,
    src: `async function assertItemAccess(session: SessionPayload, itemId: string, itemType: string): Promise<NextResponse | null> {
  const denied = await authorizeItemWorkspace(session, { itemId, itemType, notFound: 'x' });
  if (denied) return denied;
  const owned = await loadOwnedItem(itemId, itemType, session.claims.oid, { session });
  if (!owned) return NextResponse.json({ ok: false }, { status: 404 });
  return null;
}`,
  },
  {
    label: 'P6 the GENEROSITY of the model — a NARROWING admin test is counted TOO',
    fn: 'assertItemAccess',
    flagged: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
async function assertItemAccess(session: SessionPayload, itemId: string): Promise<NextResponse | null> {
  const resolved = await resolveAdminWorkspace(itemId);
  if (resolved.resp) return resolved.resp;
  if (!isTenantAdmin(session)) return NextResponse.json({ ok: false }, { status: 403 });
  return null;
}`,
  },
];
// P6 IS NOT A TYPO, AND IT WAS WRITTEN THE OTHER WAY FIRST. It began as
// `flagged: false` — "a narrowing admin test must NOT be flagged" — on the
// assumption that a gate which REFUSES on `!isTenantAdmin` could not read as a
// grant. Running it said otherwise, and the assumption was the wrong one: the
// fall-through `return null` sits under the path condition `!isTenantAdmin(...)`,
// that text satisfies `ISADMIN`, and `null` is an ALLOW for a
// `NextResponse | null` return. So the model counts the narrowing shape as well
// as the granting one.
//
// That is DELIBERATE GENEROSITY, of the same kind `VERDICT_RETURN` documents: a
// false positive costs one census line, a false negative costs a bypass nobody
// looks at. It is also load-bearing HERE — four of the eleven ADMIN_SHAPE_UNSCOPED
// entries are NARROWS entries that exist only because of it. Teaching the model
// to skip a negated test would silently shrink the population by four and turn
// those four into stale-pin failures, which is the same "the derivation went
// blind" motion 8i exists to catch. Pinning the generosity as a probe is what
// stops that being done as a quiet cleanup.

let adminProbesPassed = 0;
for (const p of ADMIN_SHAPE_PROBES) {
  const hit = adminShapeFunctionsIn(p.src).find((f) => f.name === p.fn);
  const judged = Boolean(hit) && ADMIN_GRANT_SCOPE.test(hit.params);
  if (judged === p.flagged) {
    adminProbesPassed += 1;
    continue;
  }
  fail(
    `8h EMBEDDED CONTROL ${p.label} — expected 8h to ${p.flagged ? 'FLAG' : 'PASS'} it and it did ` +
      `NOT (shape matched: ${Boolean(hit)}; scope net matched: ${hit ? ADMIN_GRANT_SCOPE.test(hit.params) : 'n/a'}). ` +
      'Section 8h judges ZERO functions on the current tree, so `violations: 0` there says ' +
      'nothing on its own — these probes are the only thing standing between "8h is watching" ' +
      'and "8h looks at an empty set", which is what #3877 was. Fix the section, never the probe.',
  );
}

// ════════════════════════════════════════════════════════════════════════════
// 8i-W: WRAPPER-MEDIATED ADMIN GRANTS — withTenantAdmin (#4004)
// ════════════════════════════════════════════════════════════════════════════
//
// WHAT WAS MEASURED. 8h's own-body model requires the GRANTING function's TEXT
// to carry an isTenantAdmin-bearing condition — that is how `ADMIN_VERDICT_
// PREFILTER` decides which files are even worth masking, and how `adminShape
// FunctionsIn` decides which of a file's functions grant. `withTenantAdmin`
// (`apps/fiab-console/lib/api/route-toolkit.ts:170`) grants on the SAME
// verdict, the SAME way in substance — every caller of the handler it wraps is
// already a tenant admin — but the condition lives in the WRAPPER, never in
// the handler's own text, and the wrapper's token is `withTenantAdmin(`, not
// `isTenantAdmin(`. MEASURED on the tree this change ships: 93 route/lib files
// call `withTenantAdmin`, support 110 wrapped handlers between them, and 0 of
// those 93 files contain the literal `isTenantAdmin(` 8h's prefilter requires
// — every one of them was invisible to 8h AND to 8i, which is the #4004
// finding: the admin-bypass family's own test (8i, three spellings already
// caught) simply never RAN on a fourth where the grant is structural rather
// than textual.
//
// THE FIX DOES NOT WIDEN 8h'S OWN-BODY MODEL OR ADMIN_SHAPE_UNSCOPED. A
// wrapped handler's own text never conditions on the verdict, so there is
// nothing for that census's NARROWS/ORG-WIDE/UNRESOLVED taxonomy to describe
// — widening it would mean inventing a verdict 8h never computed. Instead,
// every handler `withTenantAdmin` wraps is admitted DIRECTLY to 8i's existing
// family-shape test (`familyShapeVerdict`: a workspace-document read with no
// tenant comparison and no delegation) — the SAME function the tree-scan
// population above calls, not a reimplementation of it. Membership in that
// family does not depend on how the grant was spelled, only on whether the
// read it reaches is ever subjected to the caller's tenant.
//
// SCOPED TO `withTenantAdmin` ONLY, not to every wrapper `route-toolkit.ts`
// exports. `withDlzAccess` grants on domain-admin-or-tenant-admin (a WIDER
// verdict than `isTenantAdmin` alone), `withCapability` grants on a named
// capability role, and `withApprovalAuthority` resolves access-approval
// authority (`lib/access/approval-authority.ts`, already its own
// ADMIN_SHAPE_UNSCOPED entry) — three different verdicts, not three spellings
// of this one. Folding them in here would apply this family's reasoning
// ("the ONLY thing standing between a caller and a cross-tenant workspace
// read is `isTenantAdmin`") to populations it was never built to judge.
const ADMIN_WRAPPER_NAMES = ['withTenantAdmin'];
const ADMIN_WRAPPER_TOKEN = new RegExp(`\\b(?:${ADMIN_WRAPPER_NAMES.join('|')})\\s*\\(`);

/**
 * Every handler ONE module wraps in `withTenantAdmin(…)`, with the family-shape
 * verdict (or null) for each. Extracted so the tree scan and the embedded
 * controls below run the SAME code — a probe that reimplements the judgement
 * proves only that the probe works.
 *
 * `declaredFunctions` already resolves `export const GET = withTenantAdmin(
 * async (…) => {…})` to a callable named `GET` whose body IS the wrapped
 * handler (round 5's `wrappedCallable`, written for exactly this "wrapper
 * composes a route export" shape and reused here rather than re-parsed). What
 * this function adds is deciding WHICH wrapper sits between the `=` and that
 * callable — `head` is the declaration text up to the body brace, and it must
 * contain the wrapper token so a route using `withDlzAccess` or a plain
 * `withSession` is never admitted under this section.
 */
function wrapperMediatedHandlers(rawSrc) {
  const masked = mask(desugarStaticKeys(rawSrc));
  const out = [];
  for (const fn of declaredFunctions(masked)) {
    const head = masked.slice(fn.declAt, fn.bodyStart);
    if (!ADMIN_WRAPPER_NAMES.some((w) => head.includes(`${w}(`))) continue;
    const line = masked.slice(0, fn.declAt).split('\n').length;
    out.push({ fn, line, reader: familyShapeVerdict(fn) });
  }
  return out;
}

/**
 * Reviewed exemptions from the finding above — a function `withTenantAdmin`
 * wraps DOES reach a workspace-document read with no call this file's
 * `TENANT_SUBJECTION` regex recognises, but the read is bounded some OTHER
 * way a human read and is recording here rather than silently dropping
 * (`assertion-design.md` #5 — an un-killable finding is disclosed, not
 * counted). Keyed `rel:fnName`, same convention as `ADMIN_SHAPE_UNSCOPED`.
 * `requires` pins the argument so the entry goes stale, loudly, the moment the
 * code it describes changes (#4007's lesson applied here on day one rather
 * than after a round of drift).
 */
const WRAPPER_FAMILY_EXEMPT = new Map([
  [
    'app/api/admin/batch-labeling/route.ts:GET',
    {
      requires: ['workspacesContainer(', 'partitionKey: tenantId'],
      why:
        'REVIEWED (#4004). `workspacesContainer()` is read, but the query is bounded by ' +
        '`WHERE c.tenantId = @t` AND the point query runs `{ partitionKey: tenantId }` — both `@t` ' +
        "and the partition key are the LOCAL `tenantId`, bound two lines above to `s.claims.oid`, " +
        "the CALLER's OWN oid from their OWN session. The read can only ever return the admin's own " +
        'tenant\'s workspaces; there is no second tenant it could cross into. It trips this family\'s ' +
        'heuristic only because the subjection is an inline Cosmos predicate on the caller\'s own ' +
        'identity rather than one of TENANT_SUBJECTION\'s named calls, which is a gap in what this ' +
        'heuristic can recognise, not a gap in the route.',
    },
  ],
]);

let wrapperHandlersExamined = 0;
let wrapperFamilyFindings = 0;
let wrapperExemptPinsChecked = 0;
let wrapperExemptPinFailures = 0;
const wrapperExemptSeen = new Set();
for (const file of files) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  if (!ADMIN_WRAPPER_TOKEN.test(readSource(file))) continue;
  for (const { fn, line, reader } of wrapperMediatedHandlers(readSource(file))) {
    wrapperHandlersExamined += 1;
    if (!reader) continue;
    wrapperFamilyFindings += 1;
    const key = `${rel}:${fn.name}`;
    const exempt = WRAPPER_FAMILY_EXEMPT.get(key);
    if (exempt) {
      wrapperExemptSeen.add(key);
      for (const token of exempt.requires ?? []) {
        if (fn.body.includes(token)) { wrapperExemptPinsChecked += 1; continue; }
        wrapperExemptPinFailures += 1;
        fail(
          `${rel}:${line}: ${fn.name}() no longer contains \`${token}\`, which its ` +
            'WRAPPER_FAMILY_EXEMPT entry pins as the reason this read is self-scoped. The entry is ' +
            'not automatically stale — re-review and either rewrite it to describe what is there now ' +
            'or, if the token went missing by accident, treat the CODE as the defect (#4007).',
        );
      }
      continue;
    }
    fail(
      `${rel}:${line}: ${fn.name}() is gated by withTenantAdmin(), and its own body reaches a ` +
        `workspace-document read (\`${reader.id}\`: ${reader.what}) with NO tenant comparison and no ` +
        "delegation anywhere in it — the #3833/#3825/#3891 admin-bypass family, admitted here " +
        'because the grant is STRUCTURAL (the wrapper already required tenant-admin standing to ' +
        'reach this code) rather than textual (#4004). Fix it the same way 8i does: call ' +
        '`sameTenantConfirmed(callerTid, doc.tid)` from `lib/auth/tenant-boundary.ts`, or delegate to ' +
        '`resolveWorkspaceAccessByOid`. If the read is already bounded some other way (an inline ' +
        "WHERE/partitionKey clause on the caller's OWN tid/oid, for instance), record it in " +
        'WRAPPER_FAMILY_EXEMPT with that argument and the tokens that make it true — do not let this ' +
        'finding disappear silently.',
    );
  }
}
for (const k of [...WRAPPER_FAMILY_EXEMPT.keys()].filter((x) => !wrapperExemptSeen.has(x))) {
  fail(
    `WRAPPER_FAMILY_EXEMPT entry \`${k}\` matches no current finding. Either the route was fixed ` +
      '(delete the entry and say so) or this section stopped SEEING it — re-review before deleting, ' +
      'same convention as ADMIN_SHAPE_UNSCOPED (#3877).',
  );
}

// ── 8i-W EMBEDDED CONTROLS — positive, negative, and the wrapper-scope bound ─
//
// THE TREE CANNOT BE THE EVIDENCE: batch-labeling is the ONE tree hit and it
// is exempted above, so a from-scratch break in this section would print
// `0 finding(s)` — exactly what a correctly-exempted population also prints.
// Each control below runs `wrapperMediatedHandlers`, the REAL function the
// tree scan calls, against a synthetic module.
const WRAPPER_FAMILY_PROBES = [
  {
    name: 'W1 POSITIVE — withTenantAdmin wraps an unsubjected workspace read, ' +
      'and NOTHING in the module ever writes the literal `isTenantAdmin(` token',
    fnName: 'GET',
    expectPresent: true,
    expectFire: true,
    src: `
      import { withTenantAdmin } from '@/lib/api/route-toolkit';
      import { workspacesContainer } from '@/lib/azure/cosmos-client';
      export const GET = withTenantAdmin(async (_req, { session }) => {
        const c = await workspacesContainer();
        const { resources } = await c.items.query({ query: 'SELECT * FROM c WHERE c.id = @id' }).fetchAll();
        return NextResponse.json({ ok: true, data: resources });
      });`,
  },
  {
    name: 'W2 NEGATIVE CONTROL — same wrapper, but the read IS subjected. Must NOT fire.',
    fnName: 'GET',
    expectPresent: true,
    expectFire: false,
    src: `
      import { withTenantAdmin } from '@/lib/api/route-toolkit';
      import { readWorkspaceById } from '@/lib/auth/workspace-access';
      import { sameTenantConfirmed } from '@/lib/auth/tenant-boundary';
      export const GET = withTenantAdmin(async (_req, { session, params }) => {
        const doc = await readWorkspaceById(params.id);
        if (!doc || !sameTenantConfirmed(session.claims.tid, doc.tid)) return apiNotFound();
        return NextResponse.json({ ok: true, data: doc });
      });`,
  },
  {
    name: 'W3 NEGATIVE CONTROL — a DIFFERENT wrapper, same unsubjected read. Must not even be PRESENT ' +
      '(this section is scoped to withTenantAdmin only — withDlzAccess grants on a wider verdict)',
    fnName: 'GET',
    expectPresent: false,
    expectFire: false,
    src: `
      import { withDlzAccess } from '@/lib/api/route-toolkit';
      import { workspacesContainer } from '@/lib/azure/cosmos-client';
      export const GET = withDlzAccess('cost', async (_req, { session }) => {
        const c = await workspacesContainer();
        const { resources } = await c.items.query({ query: 'SELECT * FROM c' }).fetchAll();
        return NextResponse.json({ ok: true, data: resources });
      });`,
  },
];
let wrapperFamilyProbesPassed = 0;
for (const p of WRAPPER_FAMILY_PROBES) {
  const hit = wrapperMediatedHandlers(p.src).find((h) => h.fn.name === p.fnName);
  const present = Boolean(hit);
  if (present !== p.expectPresent) {
    fail(
      `8i-W control ${p.name}: expected the wrapped-handler population to ${p.expectPresent ? '' : 'NOT '}` +
        `contain \`${p.fnName}\` and it did ${present ? '' : 'not'}. If W3 is the one failing, the ` +
        'wrapper-token match has widened past `withTenantAdmin` alone.',
    );
    continue;
  }
  if (present && (hit.reader !== null) !== p.expectFire) {
    fail(
      `8i-W control ${p.name}: expected the family-shape judgement to ${p.expectFire ? 'FIRE' : 'stay SILENT'} ` +
        `and it did ${hit.reader ? 'FIRE' : 'not'}. ${p.expectFire
          ? 'A wrapper-mediated member of the admin-bypass family is invisible to this section.'
          : 'The section is accusing a SAFE pattern.'}`,
    );
    continue;
  }
  wrapperFamilyProbesPassed += 1;
}
if (wrapperFamilyProbesPassed !== WRAPPER_FAMILY_PROBES.length) {
  fail(
    `8i-W: ${wrapperFamilyProbesPassed} of ${WRAPPER_FAMILY_PROBES.length} wrapper-mediated controls ` +
      'passed. Asserted exactly, so a control that silently stopped matching reads as a failure ' +
      'rather than as a smaller suite.',
  );
}

// ════════════════════════════════════════════════════════════════════════════
// 8j: ADMIN-VERDICT-FREE ROUTES — keyed to the SAFE state, not to a spelling
// ════════════════════════════════════════════════════════════════════════════
//
// WHY THIS EXISTS, AND IT IS NOT A THEORY. Independent review of the #3855 fix
// applied ONE mutation to the repaired route and put all three defenses back to
// green over a live cross-tenant ACL DELETION:
//
//     const deniedDel = (isTenantAdmin(session) && params.type === 'mirrored-database')
//       ? null : await assertItemAccess(session, params.id, params.type);
//
// Measured: chokepoint RC=0, route-guards RC=0, vitest RC=0 (12 passed). Two
// independent holes lined up.
//
//   1. 8h MODELS AN ADMIN GRANT IN THE AUTHORIZER, NOT IN THE HANDLER. The
//      bypass is a TERNARY assigned to a local, so `isTenantAdmin` never appears
//      in the PATH CONDITION of any `return`, and `adminShapeFunctionsIn` does
//      not see it at all. Even if it did, the handler's params are `(req, ctx)`
//      — outside the scope net for the same reason #3855 was.
//   2. THE SPEC'S MULTI-ITEMTYPE LOOP EXERCISED POST ONLY. GET and DELETE were
//      pinned for `lakehouse` alone, so a bypass narrowed to
//      `mirrored-database` on DELETE passed a 12-test suite. One itemType in one
//      verb was the entire margin. (Fixed in the spec; this section is the
//      structural half, because the next narrow spelling will be a different
//      one.)
//
// SO THIS SECTION DOES NOT CHASE SPELLINGS. Enumerating shapes is how a guard
// gets keyed to the UNSAFE pattern and goes green on the next rewrite — the
// ternary above is precisely that lesson. The rule here is the SAFE state:
//
//     a route in ADMIN_VERDICT_FREE_ROUTES may not REFERENCE the admin verdict
//     AT ALL — not the `isTenantAdmin` token, and not the two env vars
//     `isTenantAdmin` is derived from.
//
// A ternary, a `||`, a `??`, an `as any` cast, an aliased import
// (`import { isTenantAdmin as isAdmin }`), a re-export — every one of them still
// carries the token. The env-var arm additionally closes the measured
// re-derivation variant this file names elsewhere
// (`session.claims.oid === process.env.LOOM_TENANT_ADMIN_OID`), which carries no
// token at all.
//
// THE SECOND ARM IS A POSITIVE REQUIREMENT, because "no admin token" is also
// true of a route with NO AUTHORIZATION WHATSOEVER. Every exported HTTP handler
// with a body must reference the file's own gate. An alias export
// (`export const PUT = POST;`) has no callable body and is skipped — it inherits
// the gate of what it aliases, which is the point of writing it that way.
//
// THE COST, stated: any future need for a genuine tenant-admin decision in one
// of these files is a red build that must be argued for and removed from this
// set with a reason. That is intended. These routes delegate the whole tenant
// question to `resolveWorkspaceAccessByOid`; an admin verdict computed locally
// is the defect, in whatever spelling.
const ADMIN_VERDICT_FREE_ROUTES = new Map([
  [
    'app/api/items/[type]/[id]/security-roles/route.ts',
    {
      gate: 'assertItemAccess',
      why:
        '#3855 — POST/PUT/DELETE here grant and revoke REAL ADLS Gen2 POSIX ACLs on the DLZ lake ' +
        'over a caller-supplied itemId, so an admin verdict computed IN THIS FILE is a ' +
        'cross-tenant WRITE in whatever spelling it is written. The whole tenant decision ' +
        'belongs to `assertItemAccess` -> authorizeItemWorkspace / loadOwnedItem -> ' +
        'resolveWorkspaceAccessByOid, whose step 6 requires a POSITIVE tenant match.',
    },
  ],
]);

/** The HTTP method exports a Next.js route file may declare. */
const HTTP_HANDLERS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** The admin verdict, by TOKEN or by the env vars it is derived from. */
const ADMIN_VERDICT_REFERENCE = /\bisTenantAdmin\b|\bLOOM_TENANT_ADMIN_(?:OID|GROUP_ID)\b/;

/**
 * Judge ONE admin-verdict-free route. Returns the list of failure strings, so
 * the tree scan and the embedded control below run the SAME code — a probe that
 * re-implements the rule proves only that the probe works.
 */
function adminVerdictFreeViolations(rel, src, spec) {
  const out = [];
  const masked = mask(src);
  // The token scan runs on MASKED source: a docblock explaining the rule (this
  // route has a long one) must not trip it, and neither must a string literal.
  const m = ADMIN_VERDICT_REFERENCE.exec(masked);
  if (m) {
    const line = masked.slice(0, m.index).split('\n').length;
    out.push(
      `${rel}:${line}: this route references the admin verdict (\`${m[0]}\`), and it is in ` +
        'ADMIN_VERDICT_FREE_ROUTES precisely because it may not. ' +
        spec.why +
        ' This rule is keyed to the SAFE state on purpose: review put all three guards back to ' +
        'green with a ternary narrowed to ONE itemType on ONE verb, so enumerating unsafe ' +
        'shapes does not work. If a genuine tenant-admin decision is now needed here, remove ' +
        'the entry WITH the argument for it — do not rename around this.',
    );
  }
  for (const fn of declaredFunctions(masked)) {
    if (!HTTP_HANDLERS.has(fn.name)) continue;
    const line = masked.slice(0, fn.declAt).split('\n').length;
    if (!fn.body.includes(`${spec.gate}(`)) {
      out.push(
        `${rel}:${line}: exported handler ${fn.name}() does not call \`${spec.gate}(\`. ` +
          '"No admin token" is also true of a route with no authorization at all, so this arm is ' +
          'what stops the rule above being satisfied by DELETING the gate.',
      );
      continue;
    }
    // ── THIRD ARM: the gate must be called UNCONDITIONALLY and its answer ACTED ON.
    // Arms 1-2 are jointly satisfied by code that CALLS the gate and then ignores
    // it, and by code that makes the call the else-branch of a non-admin-flavoured
    // condition. Both were MEASURED to pass arms 1+2 AND check-route-guards:
    //
    //   const deniedDel = await assertItemAccess(...);
    //   if (false && deniedDel) return deniedDel;              // answer discarded
    //
    //   const deniedDel = (session.claims.groups?.includes('x') && p.type === 'y')
    //     ? null : await assertItemAccess(...);                // no token, no env var
    //
    // route-guards does not cover either, because the gate it watches for
    // consumption is `authorizeItemWorkspace` — which IS consumed, one frame
    // deeper, inside assertItemAccess. The local wrapper is the blind spot.
    //
    // Like arms 1-2 this is keyed to the SAFE state rather than to a list of bad
    // spellings: the only accepted shape is an unconditional `const x = await
    // gate(...)` followed by `if (x) return x;`. Any ternary, `&&`, `||`, `??`,
    // or dropped return fails it without the guard needing to recognise the
    // particular dodge — including one nobody has thought of yet.
    const assigned = new RegExp(
      `(?:const|let)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*await\\s+${spec.gate}\\s*\\(`,
    ).exec(fn.body);
    if (!assigned) {
      out.push(
        `${rel}:${line}: exported handler ${fn.name}() calls \`${spec.gate}(\` but not as an ` +
          `unconditional \`const <name> = await ${spec.gate}(...)\`. A gate reached only through a ` +
          'ternary / `&&` / `||` is skipped for whichever callers the condition selects, which is ' +
          'exactly how a bypass narrowed to one itemType on one verb stayed green. Call it ' +
          'unconditionally; if some caller genuinely must skip it, that argument belongs in ' +
          'ADMIN_VERDICT_FREE_ROUTES, not in a conditional here.',
      );
      continue;
    }
    const v = assigned[1];
    if (!new RegExp(`if\\s*\\(\\s*${v}\\s*\\)\\s*return\\s+${v}\\s*;`).test(fn.body)) {
      out.push(
        `${rel}:${line}: exported handler ${fn.name}() calls \`${spec.gate}(\` into \`${v}\` but ` +
          `does not act on it with \`if (${v}) return ${v};\`. A gate whose answer is DISCARDED is ` +
          'indistinguishable from no gate at all, and satisfies the "must call the gate" arm above ' +
          'while granting exactly what that arm exists to refuse.',
      );
    }
  }
  return out;
}

let adminVerdictFreeChecked = 0;
for (const [rel, spec] of ADMIN_VERDICT_FREE_ROUTES) {
  let src;
  try {
    src = readSource(`${CONSOLE_ROOT}/${rel}`);
  } catch {
    fail(
      `ADMIN_VERDICT_FREE_ROUTES entry \`${rel}\` names a file that does not exist. If the route ` +
        'moved, move the entry with it in the same commit; if it was deleted, say so in the PR. ' +
        'A pin that silently matches nothing is the #3877 failure mode.',
    );
    continue;
  }
  adminVerdictFreeChecked += 1;
  for (const v of adminVerdictFreeViolations(rel, src, spec)) fail(v);
}

// ── 8j EMBEDDED CONTROL — review's exact bypass, and three narrower spellings ──
// Arm 1 is the mutation that defeated all three defenses, character for
// character. If this section is ever weakened, that is the arm that says so.
const ADMIN_VERDICT_FREE_PROBES = [
  {
    label: "R1 review's exact bypass — ternary, ONE itemType, DELETE only",
    violates: true,
    src: `import { isTenantAdmin } from '@/lib/auth/feature-gate';
export const DELETE = withSession(async (req, ctx) => {
  const params = ctx.params;
  const deniedDel = (isTenantAdmin(session) && params.type === 'mirrored-database')
    ? null : await assertItemAccess(session, params.id, params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R2 the same, via an ALIASED import (the rename evasion)',
    violates: true,
    src: `import { isTenantAdmin as isAdmin } from '@/lib/auth/feature-gate';
export const DELETE = withSession(async (req, ctx) => {
  const deniedDel = isAdmin(session) ? null : await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R3 the env-oid re-derivation, which carries NO isTenantAdmin token',
    violates: true,
    src: `export const DELETE = withSession(async (req, ctx) => {
  if (session.claims.oid === process.env.LOOM_TENANT_ADMIN_OID) return NextResponse.json({ ok: true });
  const deniedDel = await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R4 the gate DELETED outright (no admin token anywhere)',
    violates: true,
    src: `export const DELETE = withSession(async (req, ctx) => {
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R5 CONTROL — the repaired shape, plus an alias export',
    violates: false,
    src: `export const POST = withSession(async (req, ctx) => {
  const denied = await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (denied) return denied;
  return NextResponse.json({ ok: true });
});
export const PUT = POST;
export const DELETE = withSession(async (req, ctx) => {
  const deniedDel = await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R6 CONTROL — the rule is not tripped by the word in a COMMENT',
    violates: false,
    src: `// The old code read \`if (isTenantAdmin(session)) return null;\` — see #3855.
export const DELETE = withSession(async (req, ctx) => {
  const deniedDel = await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  // R7/R8 were both MEASURED to pass arms 1+2 and check-route-guards before the
  // third arm existed — i.e. two guards green over a live cross-tenant ACL
  // deletion, which is the same failure R1 records. They are the controls for
  // the third arm; if either stops firing, that arm has gone decorative.
  {
    label: 'R7 the gate is CALLED but its answer is DISCARDED (arms 1+2 both satisfied)',
    violates: true,
    src: `export const DELETE = withSession(async (req, ctx) => {
  const deniedDel = await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (false && deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
  {
    label: 'R8 admin re-derived from the GROUPS claim — no token, no env var, gate present',
    violates: true,
    src: `export const DELETE = withSession(async (req, ctx) => {
  const deniedDel = (session.claims.groups?.includes('platform-operators') && ctx.params.type === 'mirrored-database')
    ? null : await assertItemAccess(session, ctx.params.id, ctx.params.type);
  if (deniedDel) return deniedDel;
  return NextResponse.json({ ok: true });
});`,
  },
];

let adminVerdictFreeProbesPassed = 0;
for (const p of ADMIN_VERDICT_FREE_PROBES) {
  const hits = adminVerdictFreeViolations('probe.ts', p.src, {
    gate: 'assertItemAccess',
    why: '(probe)',
  });
  if (hits.length > 0 === p.violates) {
    adminVerdictFreeProbesPassed += 1;
    continue;
  }
  fail(
    `8j EMBEDDED CONTROL ${p.label} — expected ${p.violates ? 'a VIOLATION' : 'NO violation'} and ` +
      `got ${hits.length}. Arm R1 is the bypass that put the chokepoint, route-guards AND vitest ` +
      'all back to green over a live cross-tenant ACL deletion; if it stops firing, this section ' +
      'is decorative. Fix the section, never the probe.',
  );
}


// ════════════════════════════════════════════════════════════════════════════
// 10: NO PRIVATE COPY OF THE TENANT COMPARISON (#3843 / #3840 / #3834)
// ════════════════════════════════════════════════════════════════════════════
//
// WHY THIS SECTION EXISTS, MEASURED. Sections 1-9 verify that every call site
// SUPPLIES the tenant discriminant (1-7) and that every AUTHORIZER DELEGATES its
// verdict (8). Neither of them looks for the thing that actually keeps shipping:
// a SECOND COPY of the comparison, written somewhere that is not an authorizer
// and therefore is not in section 8's population at all.
//
// Proof, run against this tree on 2026-08-21 with the whole of sections 1-9
// intact — a new file `apps/fiab-console/lib/__tid-mutation-scratch.ts`:
//
//     export function scratchTenantCheck(a: { tid?: string }, b: { tid?: string }) {
//       if (a.tid && b.tid && a.tid !== b.tid) return false;
//       return true;
//     }
//
//     node scripts/ci/check-tid-boundary-chokepoint.mjs   ->  exit 0
//
// The guard printed "OK — the tenant boundary is required at every call site."
// over a live new copy of the decision. That silence is the finding this section
// removes: three of the four copies #3823/#3825/#3840/#3843 were filed against
// were introduced exactly that way, and none of them was ever an authorizer by
// section 8's definition (`items/by-type/route.ts` is a ROUTE; `workspace-role.ts`
// was classified a NON_AUTHORIZER by an exemption whose own text called it "a
// finding, not a clearance").
//
// WHAT IT KEYS ON. An equality/inequality operator one of whose OPERANDS names a
// TENANT id. The operand is extracted by BRACKET-BALANCED SCANNING outward from
// the operator, not by a regex anchored at it, and then every identifier, member
// name and bracket-quoted key INSIDE that operand is classified.
//
// THAT IS ROUND 2 OF THIS SECTION, AND IT IS MEASURED. The first version used
// `/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*$/` on the left and its mirror on
// the right, so the operand had to END (or START) at a bare identifier path.
// Four ordinary spellings were therefore INVISIBLE — control first, one new file
// under `lib/`:
//
//     doc.tid !== callerTid                                     (control) RC=1
//     String(doc.tid).toLowerCase() !== String(callerTid).toLowerCase()  RC=0
//     (doc.tid ?? '') !== (callerTid ?? '')                               RC=0
//     (doc as any)['tid'] !== (claims as any)['tid']                      RC=0
//     doc.tid?.trim() !== callerTid?.trim()                               RC=0
//
// Two of those are the LIKELY spellings, not exotic ones. `tenant-boundary.ts`
// normalises with exactly `.trim().toLowerCase()`, so a developer inlining "the
// same thing the canonical module does" writes the invisible form by default.
// And `(a ?? '') !== (b ?? '')` is WORSE than the shape this section was written
// to delete: with both tids absent it evaluates `'' !== ''`, i.e. it POSITIVELY
// manufactures a same-tenant answer, where the truthiness shape at least needed
// a grant below it.
//
// The escape also defeated the per-expression contract INSIDE the chokepoint:
// keeping `workspace-access.ts:358`'s pinned text byte-identical and adding
// `|| (callerTid ?? '') === (wsDoc.tid ?? '')` restored the #3823 cross-tenant
// admin grant verbatim at RC=0. (`workspace-access-admin-tid.test.ts` would have
// caught that one — but outside `lib/auth` there is no such spec, which is
// exactly the population this section exists for.)
//
// TIERS. A tenant operand is STRONG or WEAK, and the tiers are not a style
// choice — they are what the measured population forced:
//
//   STRONG  a MEMBER name (`x.tid`, `x?.tid`, `x['tid']`, `s.claims.tid`) or an
//           identifier ending in a CAPITAL-T `Tid` (`callerTid`, `docTid`,
//           `ownerTid`) ANYWHERE inside the operand. Counts on its own.
//   WEAK    a bare lowercase `tid`. Counts ONLY opposite a STRONG operand.
//
// WHY THE WEAK TIER IS NOT STRONG. `tid` is an overloaded local in this console
// and the census proves it: `lib/editors/ai-red-team-editor.tsx` compares a
// TECHNIQUE id (`cur.filter((t) => t !== tid)`) and
// `lib/editors/copilot-studio-editors.tsx` a TOPIC id (`if (selectedId === tid)`).
// Neither is a tenancy decision and neither could be — they are client
// components. Pinning them would put two permanent non-security entries in a
// security allowlist and turn an unrelated UI edit into a red tenant-boundary
// build, which is how a check gets weakened later.
//
// `tenantId` IS DELIBERATELY NOT A TENANT ID HERE: in the `workspaces` container
// that field holds the CREATOR'S ENTRA OID, not a tenant, and
// `resource.tenantId === session.claims.oid` is the legitimate owner point-read
// that appears throughout the console.
//
// EVERY HIT MUST BE PINNED, WITH A REASON, and the pin is the EXPRESSION TEXT.
// Adding one to a new file, ADDING A SECOND TO AN ALREADY-PINNED FILE, and
// DELETING a pinned one are each a red build.
//
// KNOWN LIMITS, stated rather than implied:
//   - IT IS NAME-BASED. Two anonymous locals defeat it —
//     `const a = doc.tid, b = s.claims.tid; if (a !== b)` — and so does a bare
//     lowercase `tid` opposite an operand whose name says nothing about tenancy
//     (`if (docTenant !== tid)`). Inside `lib/auth/**` section 8 is the
//     structural backstop (an authorizer must delegate whatever it calls its
//     variables); outside it, the specs are.
//   - A comparison performed in a Cosmos WHERE clause inside a TEMPLATE LITERAL
//     is invisible: string literals are MASKED before any scan, which is what
//     makes the M9/N21 negative controls pass.
//   - The operand span stops at the first depth-zero OPERAND_STOP character —
//     whitespace, an arithmetic or bitwise operator, `:`, `?`, `!`. That set is
//     wider than "whitespace", which is what this clause used to say, and the
//     difference was measurable: `doc.tid! !== expected` (an ordinary TypeScript
//     non-null assertion on an optional field) ended the span at the `!` and
//     erased the only strong operand — RC=0 one character away from RC=1. A
//     postfix `!` is now CONSUMED (see `leftOperandSpan`), and so is a prefix one
//     on the right. Anything else in that set still truncates, which only ever
//     SHORTENS an operand — it can hide a name, so it is a limit, not zero.
//   - Operand token extraction reads the RAW source of the span (masked source
//     blanks a string literal's interior, which would hide `['tid']`). A tid-ish
//     name inside a string literal in an operand therefore counts. That is the
//     over-matching direction, not the under-matching one.
//   - it scans `apps/fiab-console/{app,lib}` only — the same `files` population
//     sections 5-6 and 8h use. `walk()` skips `__tests__` and `*.test.ts`, so a
//     spec may write the shape freely, which is what lets the specs assert on it.

/** Terminates an operand at bracket depth zero. `?.` is handled before this. */
const OPERAND_STOP = /[\s;,=<>+\-*\/%&|^!~:?]/;
const QUOTES = new Set(["'", '"', '`']);

/** `[start, end)` of the operand ENDING just before `at`, bracket-balanced. */
function leftOperandSpan(masked, at) {
  let i = at - 1;
  while (i >= 0 && /\s/.test(masked[i])) i -= 1;
  // POSTFIX NON-NULL ASSERTION — `doc.tid! !== callerTid`. `!` is an
  // OPERAND_STOP character, so without this the span ended at the `!` and the
  // operand was EMPTY, erasing the only strong operand on that side. Measured,
  // the same file one character apart:
  //     doc.tid  !== expected    RC=1
  //     doc.tid! !== expected    RC=0
  // `doc.tid!` on an optional field is ordinary TypeScript, and unlike the
  // two-anonymous-locals limit it needs only ONE side changed. The `!` is
  // excluded from the span text, so `x.tid! !== y` and `x.tid !== y` normalise
  // to the SAME pin key — they are the same comparison (the assertion is erased
  // at compile time), so a pin should not churn on it.
  // Only the FIRST significant character is consumed this way: a `!` met later
  // in the walk is a PREFIX operator and still terminates the operand.
  if (i >= 0 && masked[i] === '!') i -= 1;
  const end = i + 1;
  let depth = 0;
  for (; i >= 0; i -= 1) {
    const c = masked[i];
    // A STRING LITERAL is part of the operand, not a boundary — `mask` blanks its
    // interior (so no quote can hide inside) but keeps both delimiters, which is
    // what makes this walk safe.
    if (QUOTES.has(c)) {
      i -= 1;
      while (i >= 0 && masked[i] !== c) i -= 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') { depth += 1; continue; }
    if (c === '(' || c === '[' || c === '{') {
      if (depth === 0) break;
      depth -= 1;
      continue;
    }
    if (depth > 0) continue;
    if (c === '.') continue;
    if (c === '?' && masked[i + 1] === '.') continue; // optional chaining
    if (OPERAND_STOP.test(c)) break;
  }
  return [i + 1, end];
}

/** `[start, end)` of the operand STARTING at `from`, bracket-balanced. */
function rightOperandSpan(masked, from) {
  let i = from;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  // A leading PREFIX `!` (`x !== !doc.tid`) is not part of the operand's value
  // but must not terminate it at length zero, which is what an OPERAND_STOP hit
  // on the very first character would do.
  while (i < masked.length && masked[i] === '!') i += 1;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  const start = i;
  let depth = 0;
  for (; i < masked.length; i += 1) {
    const c = masked[i];
    if (QUOTES.has(c)) {
      i += 1;
      while (i < masked.length && masked[i] !== c) i += 1;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') { depth += 1; continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break;
      depth -= 1;
      continue;
    }
    if (depth > 0) continue;
    if (c === '.') continue;
    if (c === '?' && masked[i + 1] === '.') continue; // optional chaining
    if (OPERAND_STOP.test(c)) break;
  }
  return [start, i];
}

/** `tid` (any case) or `<something>Tid`. Never `tenantId` — that is a creator oid. */
function isTidName(name) {
  return /^tid$/i.test(name) || /[a-z0-9_$]Tid$/.test(name);
}

/**
 * `'strong'` | `'weak'` | `null` for a whole operand — see the tier note above.
 * Every member name (`.tid`, `?.tid`), bracket-quoted key (`['tid']`) and bare
 * identifier inside the operand is classified, so wrapping the tid in a call, a
 * paren or a `??` fallback no longer hides it.
 */
function tenantTierOfOperand(raw) {
  const re = /(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"\]]+)['"]\s*\]|([A-Za-z_$][\w$]*)/g;
  let tier = null;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const member = m[1] ?? m[2];
    const name = member ?? m[3];
    if (!name || !isTidName(name)) continue;
    if (member !== undefined || /[a-z0-9_$]Tid$/.test(name)) return 'strong';
    tier = tier ?? 'weak';
  }
  return tier;
}

/**
 * Files permitted to compare two tenant ids, each with the reason a reviewer can
 * check against the file, and each pinned to the EXACT expressions it may carry.
 *
 * THE POINT OF THIS LIST IS THAT IT IS SHORT. "The tenant decision has one
 * implementation" is the whole of #3825; every entry here is a place that
 * genuinely holds two tids and no access resolution, and every one of them is
 * reachable from the canonical resolver rather than instead of it.
 */
const TID_COMPARISON_PINS = new Map([
  [
    'lib/auth/tenant-boundary.ts',
    {
      reason:
        'THE ONE IMPLEMENTATION. `classifyTenantMatch` is the comparison every other site ' +
        'delegates to; `normalizeTid` is its input guard; `sameTenantConfirmed` and ' +
        '`tenantUnconfirmedCause` are the two readings of its result that this module ' +
        'publishes. It takes two strings — no session, no oid, no document, no workspace id — ' +
        'precisely so it cannot become a place that decides access. Deleting these is ' +
        'deleting the boundary itself. NOTE WHAT IS NOT PINNED AND WHY: a CALL to ' +
        '`sameTenantConfirmed(a, b)` carries no operator and so is invisible to this section — ' +
        'that is the blessed form. Any COMPARISON, including one against ' +
        '`classifyTenantMatch(...)`, needs an entry, which is what keeps the lenient reading ' +
        "(`… !== 'different-tenant'`) from being written anywhere without a review. " +
        'WHAT THIS PIN HOLDS IS THE SHAPE OF THE BOUNDARY, NOT ITS SEMANTICS, and the ' +
        'difference is measured rather than assumed: making `normalizeTid` return the string ' +
        "`'unknown'` instead of `null` for an absent tid — a fail-open that makes both-absent " +
        "read as `'same-tenant'` — leaves EVERY pinned expression here byte-identical and " +
        'exits 0. `__tests__/tenant-boundary.test.ts` is what caught it (8 failed / 8 passed). ' +
        'That is the same "the specs are the backstop" division this file states elsewhere; ' +
        'read a green section 10 as "no unreviewed COPY of the comparison", never as "the ' +
        'comparison is correct".',
      exprs: [
        'callerNormTid === null',
        'resourceNormTid === null',
        'callerNormTid === resourceNormTid',
        "classifyTenantMatch(callerTid, resourceTid) === 'same-tenant'",
        "classifyTenantMatch(callerTid, resourceTid) !== 'unconfirmed'",
        'normalizeTid(callerTid) === null',
        'normalizeTid(resourceTid) === null',
      ],
    },
  ],
  [
    'lib/auth/workspace-access.ts',
    {
      reason:
        'THE CANONICAL RESOLVER — AND AFTER #3900 THIS PIN HOLDS ONE LINE, NOT THREE. Step 4 ' +
        '(the shared ACL boundary) and the same step-4 filter applied per document by ' +
        '`listAccessibleWorkspaces` were CONSOLIDATED onto `sameTenantConfirmed(...)`, which ' +
        'carries no operator and is therefore invisible to this section BY DESIGN (see the ' +
        'tenant-boundary reason above: a CALL is the blessed form). Their two entries were ' +
        'deleted here in the same commit, which is exactly what this section NOTE asked for ' +
        'once per expression. WHAT REMAINS IS STEP 6, the admin-open bypass #3823 tightened ' +
        'to require a POSITIVE match, still spelled out because it is a SECOND and NARROWER ' +
        'test layered on top of step 4 rather than a copy of it. Sections 1-4 of this guard ' +
        'govern that line directly — its ORDER relative to the ACL and admin steps is ' +
        'asserted there — so it is pinned here as the SET that may exist, not as an ' +
        'exemption from checking. Re-adding either deleted spelling to this file is a red ' +
        'build until someone re-pins it, which is the property this entry exists to hold.',
      exprs: [
        'wsDoc.tid === callerTid',
      ],
    },
  ],
  [
    'app/api/marketplace/products/[id]/certify/route.ts',
    {
      reason:
        'THE PARTITION-IDENTITY FALLBACK, AND IT IS A NARROWING OF A DEAD END, NOT A LENIENT ' +
        'READING (#4010). What was MEASURED before it: `getProduct(tenantScopeId(session), id)` ' +
        'is a STRICT POINT READ on a container whose partition key IS `/tenantId` ' +
        '(cosmos-client.ts), so `product.tenantId === tenantScopeId(session)` holds BY ' +
        'CONSTRUCTION — the document could not have been read otherwise — and `tenantScopeId` ' +
        'is `tid || oid`. So the `sameTenantConfirmed(session.claims.tid, product.tenantId)` ' +
        'conjunct never discriminated: ALWAYS TRUE for a tid-bearing session (the partition key ' +
        'WAS the tid) and ALWAYS FALSE for a tid-less one. The second branch is the ' +
        'single-operator bootstrap `lib/auth/session.ts` names as the reason the `|| oid` ' +
        'fallback exists, and there an orphaned product (no `ownerOid`) was a PERMANENT 403 ' +
        'whose remediation — supply a tid — the operator cannot act on. THE PINNED EXPRESSION ' +
        'admits `unconfirmed` ONLY when partition identity stands in for the comparison: the ' +
        'row was read out of the caller\'s OWN scope partition, which on the tid-less path is ' +
        'their own `oid`. `different-tenant` still refuses, and on the tid-bearing path ' +
        '`sameTenantConfirmed` still carries the decision — so nothing cross-tenant is admitted ' +
        'that the point read had not already bounded. This is a COMPARISON against ' +
        '`classifyTenantMatch(...)` rather than a private re-implementation of it, which is why ' +
        'it needs an entry here at all (see the tenant-boundary reason above: a CALL is ' +
        'invisible, a comparison is not). Read a green section 10 as "this exact expression was ' +
        'reviewed", never as "the widening is correct" — ' +
        'ADMIN_SHAPE_UNSCOPED\'s entry for this route carries the behavioural claim.',
      exprs: [
        "classifyTenantMatch(session.claims.tid, product.tenantId) === 'unconfirmed'",
      ],
    },
  ],
  // `lib/auth/item-access.ts` HAD AN ENTRY HERE AND NO LONGER NEEDS ONE (#3840).
  //
  // It pinned a raw `wsDoc.tid !== tid` — the last LENIENT tenant comparison in
  // the tree, truthiness-guarded and sitting under an outer `if (tid)`, so a
  // caller with no tid never read the workspace doc and the item grant stood
  // alone. That site now calls the shared `sameTenantConfirmed` as a VALUE, so
  // there is no private comparison left to pin, and this map's own
  // `onConsolidation` note named deleting this entry as the required step of
  // that consolidation. Leaving it would be the stale-pin failure the map
  // guards against one level up: an entry that pre-clears a comparison the file
  // no longer contains, and would silently bless a DIFFERENT one added later.
  //
  // The file is still pinned — by POSITION, in POST_DELEGATION_PINS above,
  // whose `cond` now carries the `sameTenantConfirmed` term itself. So adding a
  // second comparison to this file, or deleting the boundary, is still red;
  // it is caught by the position pin rather than by an expression pin here.
]);

const tidPinsUsed = new Set();
const tidComparisonCensus = [];
for (const file of files) {
  const rel = file.slice(CONSOLE_ROOT.length + 1);
  const src = readSource(file);
  if (!/\btid\b|Tid\b/.test(src)) continue;
  const masked = mask(src);
  const eq = /!==|===|!=|==/g;
  let m;
  while ((m = eq.exec(masked)) !== null) {
    // Operands are read from the RAW source over spans located on the MASKED
    // source: masked blanks a string literal's interior, which would hide the
    // bracket-index form `doc['tid']` entirely.
    const [ls, le] = leftOperandSpan(masked, m.index);
    const [rs, re2] = rightOperandSpan(masked, m.index + m[0].length);
    const left = norm(src.slice(ls, le));
    const right = norm(src.slice(rs, re2));
    const lt = tenantTierOfOperand(left);
    const rt = tenantTierOfOperand(right);
    // A hit needs at least one STRONG operand; a bare lowercase `tid` counts
    // only opposite one (see the tier note above — measured against the two
    // editor false positives, a technique id and a topic id).
    if (lt !== 'strong' && rt !== 'strong') continue;
    const expr = norm(`${left} ${m[0]} ${right}`);
    const line = masked.slice(0, m.index).split('\n').length;
    tidComparisonCensus.push({ rel, line, expr });

    const pin = TID_COMPARISON_PINS.get(rel);
    if (!pin) {
      fail(
        `${rel}:${line}: a PRIVATE copy of the cross-tenant comparison — \`${expr}\`. The ` +
          'tenant decision has ONE implementation (`resolveWorkspaceAccessByOid`) and ONE ' +
          'comparison primitive (`sameTenantConfirmed` / `classifyTenantMatch`, ' +
          '`lib/auth/tenant-boundary.ts`). Call one of those. Every private copy that has ' +
          'shipped was the truthiness-guarded shape `a.tid && b.tid && a.tid !== b.tid`, ' +
          'which decides NOTHING when either side is absent and falls through to the grant ' +
          'below it — that is #3823, #3825, #3840 and #3843, four times over. If this site ' +
          'genuinely holds two tids and no access resolution, add it to TID_COMPARISON_PINS ' +
          'in this guard WITH the reason and the exact expression.',
      );
      continue;
    }
    tidPinsUsed.add(`${rel}|${expr}`);
    if (!pin.exprs.some((e) => norm(e) === expr)) {
      fail(
        `${rel}:${line}: a NEW tenant comparison — \`${expr}\` — in a file whose pinned set ` +
          `is [${pin.exprs.map((e) => `\`${norm(e)}\``).join(', ')}]. The pin is per ` +
          'EXPRESSION, not per file, so a second copy inside an already-pinned module is a ' +
          'review like any other. Pinned reason: ' +
          pin.reason,
      );
    }
  }
}
/**
 * Does this module IMPORT the shared comparison, AS A VALUE? A pinned expression
 * that has disappeared from a file which now imports `tenant-boundary` is the
 * INTENDED end state — the site consolidated — not a deleted boundary.
 *
 * SHOULD-FIX 3. Without this arm the stale-pin rule made the correct fix a RED
 * build and then told the author not to fix it: applying exactly the
 * consolidation a pin's own reason named as the follow-up produced
 * "…which no longer appears … Do not delete the entry to make the build green."
 * A guard that blocks the end state it asks for is a guard people route around.
 *
 * IT KEYS ON THE IMPORT, NOT ON THE NAME, and that is deliberate: mentioning
 * `sameTenantConfirmed` anywhere would let a boundary be deleted next to an
 * unrelated call. `tenant-boundary.ts` does not import itself, so gutting the
 * canonical comparison stays a hard failure (measured — see the mutation list).
 *
 * IT READS THE RAW SOURCE, RESTRICTED TO `importRanges(masked)`, AND THAT IS THE
 * WHOLE POINT OF THE FUNCTION. The first version took only the MASKED source and
 * tested the specifier against it — but `mask` blanks string-literal INTERIORS,
 * so by the time the regex ran, `'./tenant-boundary'` was spaces and THE ARM
 * COULD NEVER FIRE. Measured: applying exactly the consolidation this rule exists
 * to bless (`item-access.ts` imports `sameTenantConfirmed` on line 39 and drops
 * its comparison) produced RC=1 with "…and that file does NOT import
 * `lib/auth/tenant-boundary`" — the guard asserting as fact something it never
 * established, which is the R7 defect this file's own round-4 section condemns,
 * and it left "the guard blocks the end state it asks for" fully in place. The
 * companion claim "it keys on the IMPORT, not the name, so `tenant-boundary.ts`
 * cannot clear itself" was true but VACUOUS: nothing could clear anything.
 *
 * Restricting to `importRanges` is what keeps the raw read honest — a
 * commented-out or string-mentioned specifier is outside every import range, so
 * it still cannot satisfy this.
 *
 * ── #3877-f1, TWO REPAIRS ────────────────────────────────────────────────────
 *
 * 1. IT TOOK `(masked, raw)`, AND NOTHING MADE THE SECOND ARGUMENT RAW. The
 *    entire defect above was one call site passing the wrong thing, and the
 *    repaired version left that call site free to pass it again — the arity WAS
 *    the hazard. `check-tid-boundary-chokepoint.selftest.mjs` pinned the call's
 *    exact text, which detects the regression but does not prevent it, and a pin
 *    on a formatted expression breaks on a reflow. THE MASK IS NOW COMPUTED
 *    INSIDE, from the one raw string this function takes, so "pass masked source
 *    where raw was meant" is no longer expressible. The selftest's CASE 2 pins
 *    the mechanism INSIDE this function instead of the shape of its call.
 *
 * 2. A TYPE-ONLY IMPORT USED TO BLESS A REMOVAL. The regex matched any import
 *    whose specifier ended in `tenant-boundary`, and `import type { TenantMatch }
 *    from './tenant-boundary';` satisfied it. A type-only import is ERASED at
 *    compile time: it brings no comparison into the module and cannot be the
 *    consolidation this arm exists to recognise, so it made "delete the boundary,
 *    add a type import" a green build with an approving NOTE. All three spellings
 *    are refused now — a leading `import type`, an all-`{ type X }` specifier
 *    list, and a bindingless side-effect `import './tenant-boundary';`, which
 *    likewise brings nothing in. A list with at least ONE value specifier still
 *    blesses, so `import { sameTenantConfirmed, type TenantMatch } from …` — the
 *    ordinary spelling of the real fix — is unaffected.
 *
 * 3. AN IMPORT IS NOT A COMPARISON — #3877 findings 1 and 3, closed here. Two
 *    holes survived round 2, and both blessed a REMOVAL as a consolidation:
 *
 *      import { tenantUnconfirmedCause } from './tenant-boundary';  // for a log
 *      export { sameTenantConfirmed } from './tenant-boundary';     // re-export
 *
 *    The first is a VALUE import of a symbol that is not a verdict at all —
 *    `tenantUnconfirmedCause` returns `string | null`, a diagnostic for logs and
 *    R7-honest refusals; a module can import and call it while having deleted
 *    every access decision it ever made. The second binds NOTHING in this
 *    module: a re-export forwards a symbol to somebody else, so the file that
 *    carries it performs no comparison whatsoever. Both satisfied "a list with
 *    at least one value specifier", and the arm then printed a NOTE telling the
 *    author to DELETE the pin that recorded why the boundary existed.
 *
 *    Three things are required now, and each closes one of those:
 *      a. the statement must be an `import` — an `export … from` is a re-export
 *         and binds no local name.
 *      b. it must bind at least one COMPARISON export, and that set is DERIVED
 *         from `lib/auth/tenant-boundary.ts` rather than listed here: an
 *         exported function of that module whose return type is `TenantMatch`
 *         or `boolean`, i.e. something a grant can branch on. That is what
 *         separates `classifyTenantMatch` / `sameTenantConfirmed` from
 *         `tenantUnconfirmedCause` WITHOUT a hard-coded name list that would go
 *         stale the moment the module gained a fourth export. The derivation
 *         failing to find any comparison export is itself a RED build — a
 *         derived list that silently empties is the zero-population shape.
 *      c. the bound local must be CALLED in this module's masked source. An
 *         import that nothing invokes is dead weight, not a tenant decision, and
 *         `masked` means a mention in a comment or a string cannot satisfy it.
 *
 *    THE ALIAS IS FOLLOWED, not the exported name: `import { sameTenantConfirmed
 *    as sameTenant }` requires a `sameTenant(` call site. A namespace import
 *    requires `ns.<comparison>(`.
 *
 * THE NEGATIVE CONTROL THAT PROVES THIS ARM FIRES IS
 * `scripts/ci/check-tid-boundary-chokepoint.selftest.mjs`, and its absence is
 * precisely what let the dead version ship: it consolidates a pinned site for
 * real and asserts the NOTE, reintroduces the dead arm and asserts the control
 * NOTICES, and (round 2) consolidates with a TYPE-ONLY import and asserts that
 * the arm REFUSES. Run it whenever this function changes. The four cases of
 * finding 1 are additionally pinned in-process by
 * {@link CONSOLIDATION_PROBES} below, with both controls, so the arm cannot go
 * back to blessing what it cannot verify.
 */
const TENANT_BOUNDARY_SPECIFIER =
  /['"](?:@\/lib\/auth\/tenant-boundary|\.{1,2}(?:\/[\w.-]+)*\/?tenant-boundary)['"]/;

const TENANT_BOUNDARY_FILE = `${CONSOLE_ROOT}/lib/auth/tenant-boundary.ts`;

/**
 * The exports of `tenant-boundary.ts` a GRANT can branch on — DERIVED from the
 * module, never listed. See point 3b above for why the return type is the
 * discriminator and why a hard-coded list would be the wrong shape.
 */
const TENANT_COMPARISON_EXPORTS = (() => {
  const out = new Set();
  try {
    for (const fn of exportedFunctions(mask(readSource(TENANT_BOUNDARY_FILE)))) {
      if (/\bTenantMatch\b|\bboolean\b/.test(fn.returnType || '')) out.add(fn.name);
    }
  } catch (e) {
    fail(
      `${TENANT_BOUNDARY_FILE} could not be read (${e && e.code ? e.code : 'unknown error'}), so the ` +
        "set of comparison exports could not be DERIVED. That is not 'there are none' — it is " +
        'an unknown, and section 10\'s stale-pin arm would silently refuse every consolidation ' +
        'with an unrelated reason (R7). Point this at the module or say why it moved.',
    );
  }
  return out;
})();
if (TENANT_COMPARISON_EXPORTS.size === 0) {
  fail(
    `${TENANT_BOUNDARY_FILE} exports NO function returning \`TenantMatch\` or \`boolean\`, so the ` +
      'derived comparison set is EMPTY and section 10\'s stale-pin arm can never bless a genuine ' +
      'consolidation — every pinned removal would fail with a reason that is not the real one. ' +
      'Either the module was restructured (re-derive against its new shape) or the return-type ' +
      'discriminator stopped matching. A derived list that silently empties is a guard with zero ' +
      'population (#3877).',
  );
}

function importsTenantBoundary(raw) {
  const masked = mask(raw);
  return importRanges(masked).some(([a, b]) => {
    const stmt = raw.slice(a, b);
    if (!TENANT_BOUNDARY_SPECIFIER.test(stmt)) return false;
    // `import type { … } from '…'` — erased at compile time, so it consolidates
    // nothing. Same for `export type { … } from '…'`, which `importRanges` also
    // spans.
    if (/^\s*(?:import|export)\s+type\b/.test(stmt)) return false;
    // A RE-EXPORT BINDS NOTHING HERE (#3877-1). `export { x } from '…'` forwards
    // a symbol to somebody else; this module performs no comparison.
    if (/^\s*export\b/.test(stmt)) return false;
    const locals = [];
    const braces = /\{([\s\S]*?)\}/.exec(stmt);
    if (braces) {
      for (const spec of braces[1].split(',')) {
        const m = /^\s*(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(spec);
        if (!m || m[1]) continue;                              // `type X` erases
        if (!TENANT_COMPARISON_EXPORTS.has(m[2])) continue;    // not a verdict (#3877-1)
        locals.push(m[3] || m[2]);                             // follow the alias
      }
    }
    // A default or namespace binding brings the whole module in; require a call
    // on one of its comparison members. A bare `import './tenant-boundary';`
    // binds nothing and matches neither branch.
    const ns = /^\s*import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)/.exec(stmt);
    if (ns) for (const cmp of TENANT_COMPARISON_EXPORTS) locals.push(`${ns[1]}.${cmp}`);
    // THE BINDING MUST BE CALLED (#3877-1). An import is not a comparison, and
    // `masked` is what stops a comment or a string literal standing in for one.
    return locals.some((local) =>
      new RegExp(`(?<![\\w$.])${escapeRe(local)}\\s*\\(`).test(masked),
    );
  });
}

// ── SECTION 10 CONSOLIDATION CONTROLS — #3877's own receipt, run in-process ──
//
// THE ARM HAS ZERO POPULATION ON A GREEN TREE. Every `TID_COMPARISON_PINS`
// expression is currently PRESENT, so this arm is never reached by the tree scan
// and `importsTenantBoundary` could be deleted outright without moving a single
// number the guard prints. The selftest exercises it end-to-end for two cases by
// mutating real files; these are the rest of #3877's table, in-process, so the
// four HOLES it measured cannot reopen quietly.
//
// THE CONTROLS ARE WHAT MAKE THE HOLES MEANINGFUL. #3877 says so explicitly —
// "a checker that returns `true` for everything would show 4 holes too" — so the
// genuine consolidations are pinned as `true` in the same table.
const CONSOLIDATION_PROBES = [
  {
    label: 'C1 CONTROL genuine consolidation, relative specifier + a call',
    consolidated: true,
    src: `import { sameTenantConfirmed } from './tenant-boundary';
export function f(a, b) { if (!sameTenantConfirmed(a, b)) return null; return a; }`,
  },
  {
    label: 'C2 CONTROL genuine consolidation, @/ alias + a call',
    consolidated: true,
    src: `import { sameTenantConfirmed, type TenantMatch } from '@/lib/auth/tenant-boundary';
export function f(a: string, b: string): TenantMatch | null { if (!sameTenantConfirmed(a, b)) return null; return null; }`,
  },
  {
    label: 'C3 CONTROL consolidation via an ALIASED specifier + a call on the alias',
    consolidated: true,
    src: `import { sameTenantConfirmed as sameTenant } from '@/lib/auth/tenant-boundary';
export function f(a, b) { return sameTenant(a, b); }`,
  },
  {
    label: 'C4 CONTROL namespace import + a call on the comparison member',
    consolidated: true,
    src: `import * as tb from '@/lib/auth/tenant-boundary';
export function f(a, b) { return tb.classifyTenantMatch(a, b) === 'same-tenant'; }`,
  },
  {
    label: 'C5 CONTROL no import at all — must FAIL the build, not bless it',
    consolidated: false,
    src: 'export function f(a, b) { return a === b; }',
  },
  {
    label: 'C6 CONTROL the import appears only in a COMMENT',
    consolidated: false,
    src: `// import { sameTenantConfirmed } from './tenant-boundary';
export function f(a, b) { return a === b; }`,
  },
  {
    label: 'C7 CONTROL a similarly-named module',
    consolidated: false,
    src: `import { sameTenantConfirmed } from './tenant-boundary-helpers';
export function f(a, b) { return sameTenantConfirmed(a, b); }`,
  },
  {
    label: 'H1 HOLE — removed, UNRELATED symbol imported (the realistic one)',
    consolidated: false,
    src: `import { tenantUnconfirmedCause } from './tenant-boundary';
export function f(a, b) { log(tenantUnconfirmedCause(a, b)); return a; }`,
  },
  {
    label: 'H2 HOLE — removed, TYPE-ONLY import (erased at compile time)',
    consolidated: false,
    src: `import type { TenantMatch } from './tenant-boundary';
export function f(a: string, b: string): TenantMatch { return 'unconfirmed'; }`,
  },
  {
    label: 'H3 HOLE — removed, pure RE-EXPORT (binds nothing in this module)',
    consolidated: false,
    src: `export { sameTenantConfirmed } from './tenant-boundary';
export function f(a, b) { return a === b; }`,
  },
  {
    // H3 AND H7 ARE BOTH HERE BECAUSE H3 ALONE COULD NOT DISCRIMINATE THE ARM
    // IT WAS WRITTEN FOR. Measured while building this table: deleting the
    // re-export refusal left H3 still passing, because H3 never calls the
    // symbol and the call-site arm caught it anyway — a mutation that does not
    // move the verdict, which is this repo's own name for a control that is not
    // watching. H7 is the case only the re-export refusal catches: a re-export
    // binds NOTHING locally, so a call to that name is a ReferenceError at
    // runtime, and without this arm the guard blesses code that cannot run and
    // tells the author to delete the pin.
    label: 'H7 HOLE — RE-EXPORT plus a call site (the arm H3 alone cannot discriminate)',
    consolidated: false,
    src: `export { sameTenantConfirmed } from './tenant-boundary';
export function f(a, b) { return sameTenantConfirmed(a, b); }`,
  },
  {
    label: 'H4 HOLE — removed, SIDE-EFFECT-only import (binds nothing)',
    consolidated: false,
    src: `import './tenant-boundary';
export function f(a, b) { return a === b; }`,
  },
  {
    label: 'H5 HOLE — comparison IMPORTED but never CALLED (an import is not a comparison)',
    consolidated: false,
    src: `import { sameTenantConfirmed } from './tenant-boundary';
export function f(a, b) { return a === b; }`,
  },
  {
    label: 'H6 HOLE — the comparison is CALLED only inside a comment',
    consolidated: false,
    src: `import { sameTenantConfirmed } from './tenant-boundary';
// the fix would be: if (!sameTenantConfirmed(a, b)) return null;
export function f(a, b) { return a === b; }`,
  },
];

let consolidationProbesPassed = 0;
for (const p of CONSOLIDATION_PROBES) {
  if (importsTenantBoundary(p.src) === p.consolidated) {
    consolidationProbesPassed += 1;
    continue;
  }
  fail(
    `SECTION 10 CONSOLIDATION CONTROL ${p.label} — the arm said ` +
      `${!p.consolidated} where ${p.consolidated} was required. This arm's TRUE is a SEMANTIC ` +
      'CLAIM — "this file consolidated its tid comparison onto the shared module" — and on that ' +
      'claim the guard prints a NOTE, exits 0, and instructs the author to DELETE the pin that ' +
      'recorded why the boundary existed. It has zero population on a green tree, so these probes ' +
      'are the only thing that can notice it drifting. Fix the arm, never the probe.',
  );
}

for (const [rel, pin] of TID_COMPARISON_PINS) {
  for (const e of pin.exprs) {
    if (tidPinsUsed.has(`${rel}|${norm(e)}`)) continue;
    const file = `${CONSOLE_ROOT}/${rel}`;
    let consolidated = false;
    try {
      consolidated = importsTenantBoundary(readSource(file));
    } catch {
      consolidated = false; // the file is gone — that is not a consolidation
    }
    if (consolidated) {
      // #3877-f2 — THIS NOTE USED TO BE A SINGLE TEMPLATE FOR EVERY PIN, AND FOR
      // ONE OF THEM IT SAID THE OPPOSITE OF THAT PIN'S OWN REASON. It read, of
      // any file: "That is the intended end state; DELETE its
      // TID_COMPARISON_PINS entry in the same commit."
      //
      // For `lib/auth/workspace-access.ts` and `lib/auth/tenant-boundary.ts`
      // that is right. For `lib/auth/item-access.ts` it is not, and the
      // contradiction is inside this file: that pin's reason says its lenient
      // boundary is deliberate, that tightening it "is the item-access owner's
      // call — a residual, not a clearance", and that it is ALSO pinned by
      // POSITION in POST_DELEGATION_PINS, "which is what makes DELETING it a red
      // build". Consolidating it is therefore not a no-op rename onto a shared
      // helper: `sameTenantConfirmed` is a POSITIVE match, so it CHANGES the
      // access outcome for every caller whose session or workspace doc carries
      // no `tid`, and the POST_DELEGATION region pin must move in the same
      // commit. A NOTE congratulating the author and telling them to delete the
      // entry would have walked them straight past both facts.
      //
      // A pin may now carry `onConsolidation`, and the templated sentence is
      // what a pin gets when it has nothing more specific to say.
      console.log(
        `[tid-boundary-chokepoint] NOTE — \`${rel}\` no longer carries \`${norm(e)}\` and now ` +
          'imports the shared comparison (`lib/auth/tenant-boundary.ts`) as a VALUE. That is the ' +
          'intended end state; DELETE its TID_COMPARISON_PINS entry in the same commit and say so ' +
          'in the PR body.' +
          (pin.onConsolidation ? `\n        READ THIS FIRST — ${pin.onConsolidation}` : ''),
      );
      continue;
    }
    fail(
      `TID_COMPARISON_PINS entry \`${rel}\` pins \`${norm(e)}\`, which no longer appears, and ` +
        'that file does NOT import `lib/auth/tenant-boundary` as a VALUE (a `import type { … }` ' +
        'is erased at compile time and consolidates nothing — #3877-f1). So the comparison was ' +
        'REMOVED rather than consolidated — removing the boundary is the change to re-review, ' +
        'not the pin — or this scanner stopped seeing it, which is the failure mode the pin ' +
        'exists to catch. Do not delete the entry to make the build green.',
    );
  }
}

// ── 8i: THE DERIVED SET STILL CONTAINS THE KNOWN AUTHORIZERS ────────────────
//
// Not "did the derivation find things", but "did it find THESE". A count is no
// help here: blocker 1 moved the total from 14 to 13 and the checked set from 6
// to 5, and nothing anywhere said which one left. This names it.
//
// Ordered BEFORE the stale-exemption reports so that when the derivation does go
// blind, the first line of the failure is the authorizer that vanished rather
// than the pins that consequently matched nothing.
const missingRequired = [...REQUIRED_AUTHORIZERS.keys()].filter((k) => !checkedKeys.has(k));
for (const k of missingRequired) {
  const derived = candidates.some((c) => `${c.rel}:${c.fn.name}` === k);
  fail(
    `REQUIRED AUTHORIZER \`${k}\` IS NOT BEING CHECKED. ${REQUIRED_AUTHORIZERS.get(k).why}` +
      `\n        derived as a candidate: ${derived ? 'YES — but then classified a NON_AUTHORIZER' : 'NO — section 8a never saw it'}` +
      `\n        checked this run:       ${[...checkedKeys].sort().join(', ') || '(none)'}` +
      '\n        This is the failure mode section 8 is most vulnerable to and least likely ' +
      'to announce: the derivation goes blind and the guard still prints OK over a live ' +
      'bypass. If the function was genuinely renamed or removed, update REQUIRED_AUTHORIZERS ' +
      'in this guard as part of that change and say so in the PR. If it still exists, the ' +
      'DERIVATION is broken — fix that, do not delete the entry.',
  );
}

// #3850 residual 3 — …AND IT IS STILL THE SAME FUNCTION.
//
// The loop above asks whether something answered to `file:name`. That is a
// string, and a string is satisfied by any body: gut `authorizeWorkspace` to
// `return null;` in place and every assertion above stays green, because the key
// never moved. So each required entry also carries the digest of the body it was
// written about, and a mismatch is reported HERE rather than being absorbed as
// "checked". Same mechanism, same review obligation, as NON_AUTHORIZER_BODY_PINS.
for (const [k, spec] of REQUIRED_AUTHORIZERS) {
  const actual = checkedDigests.get(k);
  if (actual === undefined) continue; // already reported by the loop above
  if (actual === spec.pin) continue;
  fail(
    `REQUIRED AUTHORIZER \`${k}\` is pinned to body \`${spec.pin}\` but the function now ` +
      `digests to \`${actual}\`. The entry says: ${spec.why}` +
      '\n        The name still resolves, so 8i above is satisfied — which is exactly why this ' +
      'second check exists. A `file:name` key is cleared by ANY body, including one with the ' +
      'authorization removed. Re-read the function against 8a-8e: does it still make the ' +
      'tenant decision this entry says it makes? Only then update `pin` here, in the same ' +
      'commit as the change that moved it, and say so in the PR body. Do not paste the ' +
      'digest to make the build green.',
  );
}

// ── stale exemptions ────────────────────────────────────────────────────────
for (const k of [...NON_AUTHORIZERS.keys()].filter((x) => !usedNonAuthorizers.has(x))) {
  fail(
    `NON_AUTHORIZERS entry \`${k}\` matches no derived candidate. The function was renamed, ` +
      'removed, or its return type changed so it is no longer seen as a verdict — re-review ' +
      'it rather than leaving an exemption that would clear a DIFFERENT function later.',
  );
}
// #3850, the other direction: a body pin that clears nothing. Either it is stale
// (the exemption went away and the pin was left behind, where it would silently
// pre-clear a function re-added under the same key later), or the derivation
// stopped producing the candidate — the 8i failure mode, one level down.
for (const k of [...NON_AUTHORIZER_BODY_PINS.keys()].filter((x) => !nonAuthorizerPinsUsed.has(x))) {
  fail(
    `NON_AUTHORIZER_BODY_PINS entry \`${k}\` was never consulted — there is no NON_AUTHORIZERS ` +
      'exemption using it on this run. A content pin with nothing to pin is either a leftover ' +
      '(delete it in the same commit as the exemption) or a sign the candidate derivation no ' +
      'longer reaches that function, which is the failure this pin exists to make loud.',
  );
}
for (const k of [...PROLOGUE_PINS.keys()].filter((x) => !usedProloguePins.has(x))) {
  fail(
    `PROLOGUE_PINS entry \`${k}\` matches no pre-delegation ALLOW. Either the ALLOW is gone ` +
      '(remove the pin) or the guard no longer sees it (which is the failure mode this pin ' +
      'exists to prevent) — re-review before deleting.',
  );
}
for (const [k, arr] of POST_DELEGATION_PINS) {
  for (const p of arr) {
    if (!usedPostPins.has(`${k}|${norm(p.cond)}`)) {
      fail(
        `POST_DELEGATION_PINS entry \`${k}\` (cond \`${norm(p.cond)}\`) matched no ALLOW. The ` +
          'conditions that lead to that grant changed — re-review it rather than leaving a ' +
          'stale exemption.',
      );
    }
  }
}

// ── report ──────────────────────────────────────────────────────────────────
// EVERY COUNT BELOW IS QUALIFIED BY WHAT PRODUCED IT. Round 4 printed
// `skipTidBoundary users: 0` over a live `{ skipTidBoundary: true }` in
// `ambientAccessOptsFor` (R5) — a bare zero the guard had not established. The
// range exemption fixed THAT instance; the affirmative PHRASING was still wrong,
// because a key reached through a computed string
// (`const K = 'skipTid' + 'Boundary'; return { [K]: true }`) is invisible to a
// scan that runs on MASKED source, and masking string literals is what makes the
// M9/N21 negative controls pass. MEASURED: that spelling exits 0 today with the
// count line reading zero. So the line now says what it counted — literal
// mentions — and never asserts the absence of the thing it cannot see. The specs
// are the backstop for the computed-key shape, not this file.
console.log(`[tid-boundary-chokepoint] guarded call sites: ${callSites}  ` +
            `(files naming skipTidBoundary LITERALLY: ${skipUsers.length}, allowlisted: ${used.size}` +
            '; a computed-string key is NOT counted — see the note above this line)');
const tier1 = candidates.filter((c) => c.tier === 'verdict').length;
console.log(`[tid-boundary-chokepoint] authorizers DERIVED from ${AUTHZ_DIR}: ` +
            `${candidates.length} candidate export(s) (${tier1} verdict-typed or unannotated, ` +
            `${candidates.length - tier1} other-typed — the return type selects a TIER, it no ` +
            `longer filters) — ${authorizerNames.length} checked for delegation + ALLOW ` +
            `implication, ${usedNonAuthorizers.size} classified ` +
            `non-authorizer(s); pins in use: ${usedProloguePins.size} prologue, ` +
            `${usedPostPins.size} post-delegation (#3825)`);
console.log(`[tid-boundary-chokepoint]   checked: ${authorizerNames.join(', ')}`);
// QUALIFIED BY WHAT PRODUCED IT (#3877). The middle number is 8h's ENTIRE JUDGED
// POPULATION, and until this change the line printed it as if a low value were a
// clean bill of health: it read 1 on the tree that carried #3855, and that 1 was
// `resolveAdminWorkspace`, which the `lib/auth/` skip then hands to 8a-8e. So
// section 8h judged NOTHING and said OK. The line now names the blind set too,
// and the probe count is what makes a zero-population run mean anything at all.
console.log(`[tid-boundary-chokepoint] repo-wide admin-shape scan: ${adminShapeFunctions} ` +
            `function(s) whose OWN body grants on an isTenantAdmin-bearing condition, of ` +
            `which ${adminShapeWorkspaceScoped} are workspace/item-scoped by signature and so ` +
            `JUDGED by 8h (#3825); ${adminShapeUnscopedSeen.size} outside lib/auth are NOT ` +
            `reached by the scope net and are pinned in ADMIN_SHAPE_UNSCOPED — a census, not a ` +
            `clearance (#3877)`);
console.log(`[tid-boundary-chokepoint]   8h embedded controls passed: ${adminProbesPassed}/` +
            `${ADMIN_SHAPE_PROBES.length} — each runs the REAL judgement on a synthetic module, ` +
            'so a re-narrowed scope net goes RED even while the tree scan judges zero functions');
// 8i REPORTS ITS MATCHED POPULATION, NOT JUST ITS VERDICT (#3891 acceptance 3).
// The middle number is the one that matters and it is a FINDING count: how many
// admin-granting functions reach a workspace read with no comparison. Zero there
// is only meaningful next to the denominator and the control count beside it —
// the same reason 8h's line was rewritten in #3877.
console.log(`[tid-boundary-chokepoint]   8i admin-bypass FAMILY shape (#3833/#3825/#3891): ` +
            `${adminShapeSeen.length} admin-granting function(s) examined, ${familyShapeReaders} ` +
            `reaching a workspace-document read with NO tenant comparison and no delegation; ` +
            `controls passed: ${familyProbesPassed}/${FAMILY_SHAPE_PROBES.length} — three known ` +
            'spellings, a FOURTH nobody has written, and two safe patterns asserted NOT to fire, ' +
            'each through the real judgement so the section is not blind when the tree is clean');
// #4004: THE WRAPPER-MEDIATED POPULATION, reported with the same shape as 8i's
// line above — examined / findings / exemptions / controls — because a grant
// that is admitted only to be silently cleared is the same unqualified-zero
// failure #3877 and #4007 both name.
console.log(`[tid-boundary-chokepoint]   8i-W wrapper-mediated admin grants — withTenantAdmin ` +
            `(#4004): ${wrapperHandlersExamined} handler(s) examined, ${wrapperFamilyFindings} ` +
            `reaching the same unsubjected workspace-document read, ${wrapperExemptSeen.size} ` +
            `reviewed-exempt (pins checked: ${wrapperExemptPinsChecked}, failed: ` +
            `${wrapperExemptPinFailures}); controls passed: ${wrapperFamilyProbesPassed}/` +
            `${WRAPPER_FAMILY_PROBES.length} — positive, subjected-negative, and a wrapper-scope ` +
            'bound (a different wrapper must not enter this population at all)');
// PRINTED BECAUSE A CONTENT PIN NOBODY CAN SEE IS A MEMBERSHIP TEST AGAIN
// (#4007). The count is the number of TOKENS checked against real function
// bodies this run, not the number of entries — an entry with no `requires`
// contributes nothing here and that is visible in the difference.
console.log(`[tid-boundary-chokepoint]   ADMIN_SHAPE_UNSCOPED content pins: ` +
            `${adminShapeContentPinsChecked} token(s) across ${adminShapePinnedEntries} of ` +
            `${ADMIN_SHAPE_UNSCOPED.size} entries verified present in the named function's MASKED ` +
            `body, ${adminShapeContentPinFailures} missing — an entry used to be MEMBERSHIP only, ` +
            'so deleting the exact conjunct an entry argues is load-bearing left this guard at ' +
            'RC=0 printing OK (#4007)');
// PROBE COUNTS FOR THE OTHER TWO REPAIRS IN THE SAME CHANGE, for the same
// reason: the tree cannot demonstrate either of them. #4008's widened walk
// filter admits zero extra `.js` files today, and #4006's shape-keyed detector
// is only observable where a rewrite exists to be caught.
console.log(`[tid-boundary-chokepoint]   walk-filter controls passed: ` +
            `${sourceFilterProbesPassed}/${SOURCE_FILTER_PROBES.length} (#4008 — zero .js/.jsx ` +
            'under app/ or lib/ today, so the tree scan reports the same numbers either way); ' +
            `admin-verdict SHAPE controls passed: ${adminVerdictProbesPassed}/` +
            `${ADMIN_VERDICT_SHAPE_PROBES.length} (#4006 — hoist / alias / namespace / env / ` +
            'ternary / bracket-notation / destructure / wrapper / bare-reference, each asserted ' +
            'to be SEEN and five safe shapes asserted NOT to be); ' +
            `re-export closure controls passed: ${reexportControlsPassed}/` +
            `${REEXPORT_CONTROLS.length} over a SYNTHETIC module graph (the tree's closure names ` +
            `${ADMIN_VERDICT_EXPORTERS.size} module(s), so the tree cannot demonstrate a barrel hop); ` +
            `prefilter controls passed: ${prefilterControlsPassed}/${PREFILTER_CONTROLS.length}`);
// THE UNRESOLVED ENTRIES ARE PRINTED, NOT MERELY COMMENTED. Review measured that
// the previous run's stdout contained neither `folders` nor `UNRESOLVED` — only
// the aggregate "11 outside lib/auth" — while the PR body claimed the finding was
// "named on every CI run". It was a source comment at the census, which nobody
// reads on a green build. An aggregate count is exactly the kind of number this
// file elsewhere refuses to let stand unqualified, so the ones that are FINDINGS
// are named here every run, green or red.
const adminShapeUnresolved = [...ADMIN_SHAPE_UNSCOPED]
  // DECLARED, not parsed back out of the prose (#4007). This read
  // `/^UNRESOLVED\b/.test(reason)`, so an author who reworded a first line
  // dropped a FINDING out of the list this guard prints on every run — silently,
  // and while the entry still said UNRESOLVED three words later. The verdict is
  // now a field, and the entry-integrity loop above cross-checks it against the
  // prose so the two cannot answer the question differently.
  .filter(([, e]) => e.verdict === 'UNRESOLVED')
  .map(([k]) => k);
console.log(`[tid-boundary-chokepoint]   of those ${adminShapeUnscopedSeen.size}, ` +
            `${adminShapeUnresolved.length} are recorded UNRESOLVED — a FINDING, not a clearance, ` +
            'and not fixed by this guard:');
for (const k of adminShapeUnresolved) {
  console.log(`[tid-boundary-chokepoint]     UNRESOLVED  ${k}`);
}
console.log(`[tid-boundary-chokepoint]   8j admin-verdict-free routes: ${adminVerdictFreeChecked} ` +
            `checked, ${adminVerdictFreeProbesPassed}/${ADMIN_VERDICT_FREE_PROBES.length} embedded ` +
            "controls passed (R1 is review's exact ternary bypass, which defeated 8h, route-guards " +
            'and vitest simultaneously)');
// PRINTED, not merely counted. `resolverProbesPassed` was computed and then read
// by nothing — a control whose result never reaches stdout is one nobody can
// check on a green build, which is the same defect the UNRESOLVED census above
// was fixed for.
console.log(`[tid-boundary-chokepoint]   sections 1-4 tenant-comparison controls passed: ` +
            `${resolverProbesPassed}/${RESOLVER_COMPARISON_PROBES.length} — the boundary is read by ` +
            'CONTROL-FLOW POSITION, not by distance; G/H pin both directions of that (#3900)');

// QUALIFIED BY WHAT PRODUCED IT, like every other count here. This is a SYNTACTIC
// scan over masked source keyed on OPERAND NAMES, so it counts the comparisons it
// can see and asserts nothing about the ones it cannot — the weak-tier evasion and
// the two-anonymous-locals shape are named as limits on section 10, not rounded to
// zero here.
console.log(`[tid-boundary-chokepoint] tenant comparisons found by NAME outside the ` +
            `chokepoint: ${tidComparisonCensus.length} in ` +
            `${new Set(tidComparisonCensus.map((h) => h.rel)).size} file(s), all pinned ` +
            `(#3843) — ${tidComparisonCensus.map((h) => `${h.rel}:${h.line}`).join(', ') || 'none'}`);
// SECTION 10's STALE-PIN ARM HAS ZERO POPULATION ON A GREEN TREE — every pinned
// expression is present, so the arm is never reached and deleting it outright
// would move none of the numbers above. These probes are therefore the only
// standing evidence it still discriminates, and the derived comparison set is
// printed with them because an EMPTY derivation would make the arm refuse every
// genuine consolidation with a reason that is not the real one (#3877).
console.log(`[tid-boundary-chokepoint]   section 10 consolidation controls passed: ` +
            `${consolidationProbesPassed}/${CONSOLIDATION_PROBES.length} — over comparison ` +
            `exports DERIVED from lib/auth/tenant-boundary.ts: ` +
            `${[...TENANT_COMPARISON_EXPORTS].join(', ') || 'NONE — see the failure above'}`);

const stale = [...SKIP_ALLOWLIST.keys()].filter((k) => !used.has(k));
if (stale.length > 0) {
  console.log(`[tid-boundary-chokepoint] NOTE — ${stale.length} allowlist entr(ies) match no file that uses skipTidBoundary. Harmless today; remove when confirmed obsolete:`);
  for (const k of stale) console.log(`    ${k}`);
}

if (failures.length > 0) {
  console.error('\n[tid-boundary-chokepoint] FAIL — the cross-tenant tid boundary can be skipped again (#2703).\n');
  for (const f of failures) console.error(`    ${f}`);
  console.error('\n  The boundary must be a decision every caller makes, not an option they can');
  console.error('  omit. Pass `{ callerTid: session?.claims.tid }` (undefined is fine — the');
  console.error('  resolver recovers it from the request session for the same principal), or');
  console.error('  declare `{ skipTidBoundary: true, skipTidBoundaryReason: "…" }` and pin it.\n');
  process.exit(1);
}

console.log('[tid-boundary-chokepoint] OK — the tenant boundary is required at every call site.');
