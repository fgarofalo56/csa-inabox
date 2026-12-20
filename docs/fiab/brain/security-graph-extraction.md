# The Loom Brain security graph — a build-time artifact

**Status:** merged, not deployed. The extractor, the artifact and the runtime
loader are on `main`; nothing has been rolled to any estate. See
[Cloud coverage](#cloud-coverage) for what was and was not verified per boundary.

---

## Why this exists

`apps/fiab-console/lib/brain/security/**` is nine pure detectors of the shape
`SecurityGraph -> { findings, population }`. They were complete, tested and
**inert**, because nothing produced their input. Measured on `main`,
2026-08-24:

```
$ grep -rn "SecurityGraph" --include=*.ts lib app | grep -v "lib/brain/security/"
lib/brain/__tests__/security/fixtures/corpus.ts:53:  SecurityGraph,
lib/brain/__tests__/security/fixtures/corpus.ts:723:export function cleanBaseline(): SecurityGraph {
lib/brain/__tests__/security/fixtures/corpus.ts:847:): SecurityGraph {
```

Three matches, all in one **test fixture**. `SecurityGraph.source` carries the
values `'modelled' | 'extracted' | 'observed'` precisely so a fixture cannot be
mistaken for a measurement — a fixture is `'modelled'` by construction. So no
`'extracted'` graph existed, the detectors had never run against this
repository, and the risk lane of the synapses view (#3992) shipped permanently
NOT EVALUATED.

## Why it must be a build-time artifact

The detectors reason about **source**: which function reads an admin claim,
whether a caller consumed a verdict as a refusal, which access path reaches a
publication sink.

The deployed console can read Azure Resource Graph. It has **no checkout of the
repository it was built from**, and never will. So the extraction cannot happen
at request time, at start-up, or on a schedule inside the container. It happens
once, at build time, over the real tree; the result is committed as JSON and
imported statically into the image.

That shape has a second consequence worth stating explicitly, because
`cloud-parity.md` is die-hard: **the artifact is cloud-neutral by
construction.** It is resolved at build time, before any cloud exists. There is
no endpoint, no ARM call, no env var and no filesystem layout that could differ
between Commercial, GCC, GCC-High, IL5 and DoD. The property is asserted on the
real bytes by `__tests__/no-estate-identifiers.test.ts`, not merely claimed
here.

## Layout

| Path | Role |
|---|---|
| `scripts/brain/extract-security-graph.mjs` | The build step. Walks the tree, compiles the extractor with `tsc`, writes the artifact. |
| `lib/brain/security/extract/source-facts.ts` | Pure lexical primitives (comment/string blanking, handler discovery). |
| `lib/brain/security/extract/sinks.ts` | Privileged sinks + session-derived scope. |
| `lib/brain/security/extract/consumption.ts` | How a verdict is consumed (C3's whole mechanism). |
| `lib/brain/security/extract/route-nodes.ts` | `authorizer` (C1) and `verdict-call` (C3) nodes. |
| `lib/brain/security/extract/publications.ts` | `publication` (C4) nodes. |
| `lib/brain/security/extract/population-contract.ts` | The extractor's own `judged / candidates` discipline — a loop-level skip throws. |
| `lib/brain/security/extract/join.ts` | The estate join — painted / unjoined. |
| `lib/brain/security/extract/artifact.ts` | Refuses an artifact that cannot be trusted. |
| `lib/brain/security/extract/runtime.ts` | `loadExtractedSecurityGraph()` — the runtime half. |
| `lib/brain/security/extract/__generated__/security-graph.json` | The committed artifact. |

## Running it

```bash
node scripts/brain/extract-security-graph.mjs           # regenerate + write
node scripts/brain/extract-security-graph.mjs --check    # CI drift gate, exit 1 on drift
```

`--check` does four things, in order, and exits 1 on the first that fails:

1. **Refuses run-only fields in the committed bytes.** `generatedAt`, `commit`,
   `inputsDigest`, `filesScanned` and the per-scope `filesMatched` /
   `nodesEmitted` moved whenever any file under a scanned root was added, so
   every pair of open PRs that touched the artifact conflicted (#4798). They are
   now printed by each run and never committed, and `--check` refuses them if
   they come back.
2. **Floors the population** on both sides, so two empty artifacts cannot
   compare equal.
3. **Reconciles the builder's input against `git ls-files`.** The counts the
   builder received are compared, scope by scope and in total, against a
   separate `git ls-files` census taken inside `--check`
   (`_artifact-drift.mjs#censusRefusals`). This is what catches a file dropped
   between the enumeration and the build. For a file that emits no node, that
   drop would leave both sides of the comparison unchanged. The per-root counts
   of files the extractor cannot lex (`.sh`, `.ps1`, `.psm1`, `.py`, `.yml`,
   `.yaml`) are reconciled the same way (`#unreadCensusRefusals`), because
   they are no longer committed either.
4. **Compares the whole artifact**: every field, not the inputs digest and not
   a list of watched fields. Measured 2026-08-24: fixing the generic-call
   matcher moved the node count 905 → 908 with a **byte-identical** digest,
   because only the extractor had changed. A digest-only check would have called
   a stale artifact current.

CI runs `--check` in the job named
`brain security graph — committed artifact matches the tree`, on pull requests
and on push to `main`. That context is listed as required in
`tools/drain/required_contexts.json` (a snapshot of `main`'s branch protection,
taken 2026-09-18). Branch protection is `strict: false`, so a PR's green run is
against the base it last merged, not against the `main` it lands on. Two PRs that
each regenerate can therefore merge cleanly into bytes that no regeneration
produces. The push-to-`main` run turns red when that happens, **after** the
merge. It does not gate the console roll. That exposure is tracked in #4807.

## What is measured today

Over 2,044 scanned files (1,692 console route modules, 352 JavaScript modules
under `scripts/` and `.github/`):

| Node kind | Count | Detector |
|---|---:|---|
| `verdict-call` | 403 | C3 |
| `authorizer` | 298 | C1 |
| `publication` | 210 | C4 |
| **total nodes** | **911** | |
| edges | 174 | `calls` (authorizer → verdict-call) |

The edge count is low **by design**, not by omission. `substrate.ts` argues at
length that security detection needs facts a call graph cannot carry, and none
of the nine detectors traverses `edges` — they all read facets. Emitting more
edges would add weight and no fact.

### The scan scope, and why it is DERIVED rather than declared

Two scopes are scanned, and both are NAMED in the committed `meta.scanScopes`.
Their counts are run values since #4798: printed by every extractor run
and by `--check`, and not committed. The figures below come from one earlier
run and are not the current tree:

| Scope | Files matched | Nodes |
|---|---:|---:|
| `app/**/route.ts` (console BFF routes) | 1,692 | 701 |
| `.github/**`, `scripts/**` (CI publication surfaces) | 352 | 210 |

The publication roots are declared **once**, in the CLI, and passed into
`buildSecurityGraphArtifact`, which derives both the file partition and the
scope string from them. A root that matched no file throws.

That is not tidiness — it is the fix for a measured defect. Until 2026-08-24
those were two independent literals in two files, and they disagreed: the
artifact declared `scripts/**, .github/**` while the CLI walked `scripts/`
alone. Measured on the committed bytes, **0** `.github` nodes and **0**
`skipped` entries naming it, with `.github/scripts/deploy-notify-failure.mjs` —
a failure *notifier*, i.e. exactly the publication surface C4 exists to find —
silently outside the population the artifact claimed to cover. Widening the walk
added 3 files, 2 publication nodes and 2 C4 findings.

What remains genuinely unread under those roots is everything that is not
JavaScript/TypeScript — 177 files under `scripts/` and 141 under `.github/`
(`.sh`, `.ps1`, `.py`, `.yml`, `.yaml`). A workflow `run:` block publishes into
the same public Actions log a `console.log` does, and this extractor does not
lex it. That narrowing is written into `meta.skipped` per root, naming the
extensions. The count is printed by every run and is not committed (#4798),
because a count there moved with every file added under the root.
A narrowed scope is fine; an undeclared one is the defect.

**Reasoning about whether a change drifts the artifact (#4522).** `scripts/` and
`.github/` are *publication roots*; together with `apps/fiab-console/app/api`
they are the *scan roots*. A `.yml` under a publication root is **in scope**: it
is not ignored, it is counted into `meta.skipped` with its extension list. The
extension list decides how a file is *counted*, never whether it is *in scope*.
Reason from adds, deletes and renames under the scan roots, not from
extensions: modifying an existing in-scope file does not change the node set,
while adding or removing one (a `.yml` under `.github/` included) does, and
`--check` will then report drift.

**Case of directory names (#4411).** The walk is intersected with
`git ls-files`. Where the on-disk case of a directory differs from the case git
records (a case-insensitive checkout), files are resolved to git's spelling
rather than dropped, so a local derivation matches CI. A path git carries under
no case stays excluded.

**Wrapper verdict nodes (#4806).** A `verdict-call` node emitted for
`withCapability`, `withDlzAccess` or `withApprovalAuthority` records that the
route's refusal runs inside the toolkit. It does not judge the capability id or
role, the same as the `enforceCapability` node.

### The extractor's own population contract

`population.ts` makes a *detector* unable to report a narrowed sweep as clean.
`population-contract.ts` does the same for the *producer*, because on 2026-08-24
a review measured that it could not:

```
one `continue` on `/admin/` inside extractRouteNodes, then regenerate:
  nodes        909 -> 511  (-44%; authorizers -65%)
  inputsDigest, filesScanned, skipped   ALL IDENTICAL
  generator RC=0 · --check RC=0 ("OK — 511 nodes") · vitest RC=0 (77/77)
```

Three answers, the first two mirroring what the detectors already do:

1. **`judged` after a verdict.** `candidates` is appended when a file enters
   scope; `judged` only once nodes were emitted or a `SkippedSubject` recorded.
   A `continue` between the two aborts the build. (C1 uses exactly this shape.)
2. **An independent denominator.** Both sides of (1) descend from the same loop,
   so a narrowing applied while `candidates` is *built* would balance. `build.ts`
   therefore recounts the population with a predicate that does **not** call
   `routePathOf`, and throws when the two disagree. (`population.ts` point 4
   makes the same move on the detector side.)
3. **A per-*node* ledger (#4027).** (1) and (2) are per-FILE while the emitted
   unit is per-HANDLER, so a narrowing below the loop balanced both. Measured on
   this tree, with the exact `if (a.file.path.includes('/admin/')) return;` at
   the top of `emitAuthorizer`:

   ```
   nodes        920 -> 722   (-198, 21.5%; console BFF scope 706 -> 508)
   edges        174 -> 37
   inputsDigest, filesScanned, skipped   ALL IDENTICAL
   generator RC=0 · --check RC=0 ("OK — 722 nodes") · vitest RC=0 (114/114)
   ```

   `assertEveryEmitAccounted` takes one entry per `(file, handler, emit kind)`
   triple the loop *attempts* — the denominator is the handler enumeration
   `findExportedHandlers` already returns — and every entry must be accounted for
   by an emitted node or by a reason from a **closed** set
   (`no-admin-claim-spelling`, `no-verdict-call`). The emitted count is read from
   the OUTPUT ARRAY either side of the call, so the ledger never takes the emit's
   word for what it did.

**The residual, measured rather than assumed.** Three mutation shapes were run:

| # | mutation | result |
|---|---|---|
| A | `return;` | ledger RC=1 — *329 of 5280 attempted emit(s) produced NO node and declared NO reason* |
| B | `return null;` (type-correct) | ledger RC=1, same message — the count comes from the output array |
| C | `return 'no-admin-claim-spelling';` | ledger **balances**. Caught one layer over: `population-contract.test.ts` asserts the `/admin/` corpus route *emits* its authorizer node (vitest RC=1) |

C is the residual and it is not free — it requires knowingly mislabelling a
subject with a code that means something else, in a closed enumeration validated
at runtime. The cheapest evasion, inventing a plausible-sounding reason, is
refused outright.

The file census is independent of the extractor's own loop in two places.
`scripts/ci/__tests__/security-graph-drift-shape.test.mjs` (the required
`guardrails` lane) counts the CLI's enumeration against `git ls-files`, and
`--check` reconciles the counts the builder actually received against its own
`git ls-files` census (step 3 above). Until #4798 this census was recomputed in
`__tests__/no-estate-identifiers.test.ts` against the COMMITTED counts. Those
counts are no longer committed. That file now checks only that every path the
artifact names still exists.

### Findings on this tree

| Class | Count |
|---|---:|
| C1 unauthorized inbound edge | 29 |
| C4 unbounded publication | 16 |
| C3 discarded verdict | 3 |
| `POP-population-integrity` | 6 |

Coverage: `judged 911 / candidates 911`, ratio `1.0`, no incomplete detectors.

**That ratio is population-weighted, not class-weighted, and the distinction is
load-bearing.** `index.ts` gates `incomplete` on `candidates > 0 && ratio < 1`,
so a zero-candidate detector can never be incomplete — the sweep reports `1.0`
while **6 of the 9 classes measured nothing**. Class coverage is **3 of 9 kinds
extracted**. The six POP findings carry that truth to the wire (which is the
mitigation that matters, and it is asserted by an exact-count test), but a reader
quoting the ratio alone would be quoting the wrong number. #3992's surface should
render class coverage next to it.

Two of the 16 C4 findings are the `.github` root's, both on
`.github/scripts/__tests__/deploy-notify-failure.test.mjs`. They are the same
shape as 6 of the pre-existing 14 (a `stdio: [… 'inherit' …]` literal inside a
test's own control fixture): the inherited-fd analyzer reads
comments-blanked-but-strings-KEPT text, because the evidence for a real
inherited-fd sink *is* a string literal, so a quoted example is not lexically
distinguishable from a spawn. Widening the scope did not introduce that
imprecision; it inherited it.

### The gap this closes

`scripts/ci/check-tid-boundary-chokepoint.mjs` matches the token
`isTenantAdmin(` and reports a repo-wide census of **15** candidates. Measured
on this tree, **72 route files** consume `withTenantAdmin`, which does not
contain that token. Those files are structurally outside that guard's
population — the "adoption removes the file from the population" failure
`population.ts` documents, applied to a wrapper.

This extractor **resolves the wrapper**: a route wrapped in `withTenantAdmin`
is emitted as an authorizer whose condition predicate is `isTenantAdmin`,
because that is the claim actually read. C1 is explicit that naming the
predicate is the extractor's job.

The concrete instance it surfaces:
`app/api/copilot/sessions/[id]/trace/route.ts` is `withTenantAdmin`-gated and
performs `c.item(id, id).read<T>()` — a point-read whose partition key **is the
caller's URL segment**, against a container with no tenant partition and no
`oid` comparison anywhere in the handler.

## What is NOT extracted, and how you can tell

Six of the nine node kinds have no extractor: `scoped-handler` (C2),
`verdict-totality` (C5), `credential-egress` (C6), `principal` (C7),
`emitted-command` (C8), `predicate-impl` (C9).

This is a **reported** gap, not a hidden one. `Population.emptyIsExpected`
defaults to `false` on every detector, so each of those six runs over an empty
candidate set and synthesises a `POP-population-integrity` finding reading
*"examined an EMPTY population — green and blind"*. The sweep says out loud,
per detector, that six classes were not measured.

That is strictly better than an extractor that emits a plausible node of each
kind so the numbers look complete — which would report a verdict over an estate
nobody examined.

### Known inert arms

- **C4's expression arm.** `carriesSensitive` matched **0 of 2,184** non-spawn
  publication sinks. Every C4 finding on this tree comes from the spawn-stdio
  arm (`stdio: ['inherit', …]`, where the child is not proven to redact). The
  expression arm is therefore unexercised by the real corpus, and C4's output is
  **not** evidence that no unbounded sensitive write exists. Recorded in the
  artifact's `meta.skipped` so it is countable, and **asserted** by
  `__tests__/no-estate-identifiers.test.ts` so the day the arm goes live is red
  rather than silent.
- **The alias / destructured / bracket access paths** (#3876 bypasses 2–4) have
  **zero population** on this tree — 2,184 of 2,200 sinks are plain `member`
  access. The detection exists and is unit-tested, but no real file exercises it.
- **`declaredSinkCount` drift.** No module in this repo carries a
  `PUBLICATION-SINKS: N` marker, so C4's declared-count drift check is inert for
  all of them. The extractor records each such module in `meta.skipped` rather
  than manufacturing agreement — setting `declaredSinkCount = sinks.length`
  unconditionally would produce a check that cannot fail.
- **Non-JavaScript publication surfaces** under the scanned roots — 318 files in
  total (`.sh`, `.ps1`, `.py`, `.yml`, `.yaml`). Counted, per root, in
  `meta.skipped`. See the scan-scope section above.

### The `ALLOWLIST_PREFIXES` parse

`route-nodes.ts#parseAllowlistPrefixes` reads the real prefixes out of
`scripts/ci/check-route-guards.mjs` so `verdict-call.allowlisted` reflects the
repo's actual allowlist (23 nodes today). It returns `[]` both when the guard
declares nothing and when the declaration was renamed out from under it, and
until 2026-08-24 only the *absent-source* case was recorded. Measured: an
upstream rename took the allowlisted count 23 → 0 while the node count, the
skipped count and the digest all held identical and the suite stayed green.

A present-but-empty parse now writes its own `SkippedSubject`, stating that it
does **not** establish which of the two causes applies (`deploy-integrity.md`
R7), and the live state is asserted in both directions on the shipped bytes.

## The estate join

The two halves of the Brain have **disjoint id spaces**. The waste side keys on
`azure:/subscriptions/…`; the security side keys on source coordinates. Nothing
mapped one to the other, so a finding could be listed but not painted.

The join records the **logical** deployable unit that serves each module —
`loom-console`, the name the bicep gives the Container App — and stops there.
Resolving that to a live `azure:` node is the runtime's job, where the estate is
actually known and nothing is published. At build time no subscription exists,
and writing one into a committed file in a **public** repo would publish it.

| Lane | Count | Meaning |
|---|---:|---|
| painted | 701 | console route modules → `loom-console` |
| unjoined | 210 | CI scripts and `.github` Actions surfaces — they run in GitHub Actions and have **no** Azure estate presence |

`unjoined` is a **result, not a failure**. Painting a CI guard script onto a
Container App would assert an edge that does not exist.
`assertJoinCoversGraph()` refuses a join whose two lanes do not add up to the
node count, so a node cannot silently vanish between the extractor and the
surface — the population discipline of `population.ts`, applied to the join.

Every prefix in `join.ts#NO_ESTATE_PRESENCE` must match at least one node in the
committed artifact, asserted by `__tests__/join.test.ts` with a negative
control. The `.github/workflows/` entry was dead for the life of PR #4022 —
nothing under `.github/` was walked — and to anyone auditing the join it read as
coverage of a scope the extractor did not have. An entry added ahead of its scan
is now a red test rather than an implied reach.

## Not evaluated, and why

`resolveSecurityGraph(artifact, { now, imageBuiltAt })` refuses an artifact it
cannot trust and returns a **reason**, never a zero. Every branch below is
reachable and is entered by `__tests__/artifact.test.ts`:

| Refusal | Cause |
|---|---|
| missing | no artifact shipped with this build |
| version | produced by a different extractor version |
| provenance | `source` is not `'extracted'` |
| **zero nodes** | a sweep would report zero findings, indistinguishable from clean |
| **stale** | the IMAGE was built more than 90 days ago (`MAX_ARTIFACT_AGE_DAYS`) |
| **built image, no build date** | the server's directory holds a built image (`server.js` or `public/build-marker.txt`) but no build date. Its graph's age cannot be established |
| unreadable / unparseable build date | the image carries a build date that cannot be read, or is not exactly `YYYY-MM-DDTHH:MM:SSZ`. An unknown age must not be reported as fresh |
| future build date | the build date is more than a day ahead of the clock |
| malformed | shape does not carry graph/join/meta |
| incoherent join | some node is on no surface |

**Intentional refusal, not a bug**: running the standalone bundle locally from its own directory (`cd .next/standalone && node server.js`) puts `server.js` beside the server process — one of the image-context markers — even on a build with no date file. That trips **built image, no build date** and refuses, same as it would for a genuinely incomplete deployed image. Refusing is the safe direction here: the check cannot distinguish "a real image missing its date" from "a local run that happens to share one marker," so it refuses rather than guessing fresh (#4819).


**Where the age comes from.** The artifact carries no clock (#4798: a committed
timestamp conflicted between every pair of PRs). Instead, the console
`Dockerfile`'s runner stage writes `/app/loom-image-built-at.txt`, an ISO-8601
UTC date taken with `date -u` at build time. That file is never committed, and
`build-date.ts#readImageBuildDate` reads it at runtime. Every console image
path builds that `Dockerfile`: `build-fiab-images-acr-tasks.yml`,
`build-fiab-images.yml`, `full-app-deploy-commercial.yml`,
`console-bluegreen-roll.yml`, `gov-build-images.yml`, `gov-console-roll.yml` and
`publish-ghcr-images.yml`. So the date reaches Commercial and Gov images alike,
with no workflow change. In Gov the console cannot reach GitHub, so this date is
the runtime's only staleness signal for the `.github/**` and `scripts/**` half
of the graph.

**What the date does and does not establish.** The graph is committed and baked
into the image, so a graph in an image built N days ago is at least N days old,
and the stale refusal is sound. The bound runs one way only: a pass is not a
freshness proof, because a fresh build of an old ref passes. Nor does the
runtime establish that the graph matches the image's source. That is CI's
`--check`, which does not gate the roll (#4807).

A layer-cache hit reuses an older date. That can refuse too early, but it can
never report an image as newer than it is. A read that fails (`unreadable`) is
not cached, so a transient error is retried on the next load.

When there is **no date and no built-image marker** (a local `next dev`, a test
run), the graph is still available, with `ageChecked: false` and an `ageNote`
saying its age was NOT checked. The synapses panel renders that as a warning
MessageBar (`risk-age-unchecked`) above the provenance line. It does not refuse,
because a local run has no image age to judge, and it does not claim the graph
is fresh. A directory that **does** hold a built image without the date is
refused (the table above). So a runtime that stopped finding the date in a
deployed image fails closed rather than serving an unchecked graph.

A zero-node graph is refused rather than swept. Handing it to the detectors is
tempting — all nine would raise "green and blind" population findings — but a
consumer that filters to *security* findings (which any "how many risks?" count
does) gets zero, and zero reads as clean.

## Wiring it to the surface

#3992 left the seam at
`app/api/admin/brain/_lib/security-source.ts#loadSecurityGraph`, which returns
`{ available: false, reason: … }` unconditionally. With this package present
that becomes one line:

```ts
export function loadSecurityGraph(): SecurityGraphSource {
  return loadExtractedSecurityGraph();
}
```

Same return type; every downstream consumer unchanged. That file lives on
#3992's branch and not on `main`, so this PR does **not** edit it — doing so
would create an add/add conflict on an unmerged PR.

## Cloud coverage

| Boundary | Status |
|---|---|
| Commercial | Extractor + loader verified locally and in CI. **Not deployed**, so not verified live. |
| GCC / GCC-High / IL5 / DoD | **Not deployed, not verified live.** |

The artifact is cloud-neutral *by construction* (static import, resolved at
build time, no cloud named anywhere in it — asserted by test). That is a
structural argument, and a strong one, but it is **not** a per-cloud deploy
receipt. Per `cloud-parity.md` a parity claim needs a receipt per boundary, and
per the Gov access rule that receipt comes from a GitHub Actions run. Neither
exists yet for this artifact.
