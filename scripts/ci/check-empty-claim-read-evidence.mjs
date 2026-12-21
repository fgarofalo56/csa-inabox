#!/usr/bin/env node
/**
 * GUARDRAIL: empty-claim-read-evidence  (merge-blocker)  — issue #3281
 * ===========================================================================
 * RULE
 *
 *   AN EMPTY-STATE CLAIM MUST BE GATED ON EVIDENCE THAT THE READ SUCCEEDED.
 *
 * Not "the surface has an error bar somewhere". Not "the catch is non-empty".
 * The property is reachability: if the render path that emits "there is nothing
 * here" is still reachable when the read FAILED, the surface asserts as fact
 * something it never established (deploy-integrity.md R7), and the user cannot
 * tell an empty tenant from a broken one.
 *
 * ---------------------------------------------------------------------------
 * WHY A SECOND GUARD, AND NOT A WIDER `check-editor-read-failure-honesty`
 * ---------------------------------------------------------------------------
 * #3281 measured the sibling guard's reach:
 *
 *     surfaces using useQuery                  :  34   <- the sibling judges these
 *     surfaces using useState+useEffect+fetch  : 506   <- INVISIBLE to it
 *
 * Its RULE 2 resolves `useQuery` fetchers, so the dominant shape in this console
 * — `useState` + `useEffect` + `clientFetch` — was never judged, and the gate
 * still printed OK over 4058 scanned files. The live example was
 * `app/catalog/domains`: an honest "could not reach the route" banner rendered
 * three DOM nodes above a grid asserting "No business domains defined for this
 * tenant yet."
 *
 * WIDENING BY REGEX WAS TRIED FIRST AND FAILED. The attempt is recorded in
 * `check-loaded-flag-honesty.mjs`: 161 candidates -> 35 -> 20 -> 2, and both
 * survivors were false positives (a variable name reused across two components
 * in one file; a proximity window linking a setter to an unrelated fetch chain).
 * Regex proximity cannot express *this failure feeds that claim*.
 *
 * Worse, a token rule keyed to the UNSAFE spelling goes quiet on exactly the
 * files that adopt the fix — this repo has already paid for that
 * (`csa_loom_guard_keyed_to_the_unsafe_pattern`). So this guard is built to make
 * that impossible by construction:
 *
 *   POPULATION MEMBERSHIP IS INDEPENDENT OF THE FIX.
 *
 *   A component is judged because it (a) performs a client read and (b) renders
 *   an EmptyState-family claim. Adopting the fix removes NEITHER. Adoption
 *   changes the VERDICT on a claim; it can never remove the claim from the set
 *   being judged. A new unguarded claim added to an already-fixed file is
 *   therefore still caught — proved mechanically on every run by the embedded
 *   ADOPTER control below.
 *
 * ---------------------------------------------------------------------------
 * HOW IT DECIDES (structural, not textual)
 * ---------------------------------------------------------------------------
 * No dependency is available: the guardrails job runs `node scripts/ci/*.mjs`
 * on a bare checkout with no `pnpm install`, so `typescript` cannot be
 * imported. The analysis is therefore a hand-written structural pass:
 *
 *   1. Blank comments and string/template TEXT while preserving every byte
 *      offset (so `${...}` code inside a template is still analysed and every
 *      reported line number is true). A rule a COMMENT can satisfy measures
 *      nothing.
 *   2. Bracket-match the whole file once -> the ( ) [ ] { } span tree.
 *   3. Split the file into COMPONENT SCOPES at top-level declarations, so a
 *      variable named `err` in one component cannot answer for a claim in its
 *      neighbour (the exact false positive that killed the regex attempt).
 *   4. Per scope, resolve:
 *        - every `useState` -> { var, setter, initial-value class }
 *        - every FAILURE REGION -> `catch` blocks, `.catch(...)` handlers, and
 *          the branch of an `if` on `res.ok` / HTTP status that runs when the
 *          response was NOT ok
 *        - every PROMOTION REGION -> `finally` blocks and `.finally(...)`
 *        - ERROR SIGNALS  = state vars whose setter runs in a failure region
 *          with a NON-TRIVIAL argument (`setErr(e.message)` counts;
 *          `setLoading(false)` does not — that is the promotion, not a signal)
 *        - LOAD SENTINELS = nullish-initialised state vars never written on a
 *          failure path (their truthiness IS the proof the read returned)
 *   5. For each `<EmptyState>` / `<GuidedEmptyState>` / `<GuidedEmptyStateLauncher>`,
 *      compute the conditions that must hold FOR IT TO RENDER, with polarity:
 *        `A && claim`            -> A required TRUE
 *        `A ? claim : _`         -> A required TRUE
 *        `A ? _ : claim`         -> A required FALSE
 *        `if (A) return _;` above it, same function body -> A required FALSE
 *      Conjunctions decompose under a true requirement, disjunctions under a
 *      false one; `!` flips polarity. POLARITY IS LOAD-BEARING: in the original
 *      /catalog/domains defect the empty grid sat in the ALTERNATE of
 *      `loading && !error ? <Spinner/> : …`, so `error` was mentioned in a
 *      dominating test and still could not stop the claim. A guard that merely
 *      looked for the identifier would have called that surface safe.
 *   6. VERDICT. The claim is SAFE if any required literal is evidence the read
 *      succeeded (see EVIDENCE below); UNGUARDED if none is; UNKNOWN if the
 *      scope could not be resolved. UNKNOWN IS NOT SAFE — it is ratcheted
 *      separately and reported separately.
 *
 * EVIDENCE (the only things that count)
 *   E1  required-TRUE  `X`            X is a nullish-init state var never written
 *                                     on a failure path  (`domains && …`)
 *   E2  required-FALSE `X`            X is an error signal              (`!err && …`)
 *   E4  required-TRUE  `X.a…`         a nested field of a state var that the
 *                                     failure path rewrites or that starts
 *                                     nullish (`state.data?.ok && …`)
 *   E5  `X !== null` / `X === null` etc. — resolved to E1/E2 with polarity
 *   E6  required-FALSE `Q.isError` or `W(Q).isError` — a react-query outcome.
 *       ALL of these must hold, or it is not evidence:
 *         a. Q is bound in the SAME component as `const Q = useQuery({…})` —
 *            `const` only (a `let` can be rebound after the call), and the
 *            options object is the whole argument list and uses ONLY
 *            E6_OPTION_KEYS: `select` can rewrite the folded status,
 *            `initialData` / `placeholderData` show data no read produced, and
 *            `enabled` can leave the query pending with nothing fetched.
 *         b. the literal is required FALSE — the claim is on the not-errored
 *            side (never inside `if (…isError) return <EmptyState/>`, which is
 *            required TRUE there (#4800), and never under a return that is
 *            itself CONDITIONAL inside `if (…isError) { … }`; E6 refuses both
 *            by flag).
 *         c. the isError is COMPLETE — decided by an ALLOW-LIST, not a
 *            refuse-list (#4771 round 8). The read must be, token for token,
 *            one of the TWO shapes the six real E6 claims use; anything else,
 *            however honest, is unguarded. See E6_SHAPE_L / E6_SHAPE_W below
 *            for the exact text and the sites each is lifted from.
 *              `Q.isError`    — Shape L: Q's queryFn is exactly
 *                                 async () => { const R = await clientFetch(URL);
 *                                   const J = await R.json();
 *                                   if (!J?.ok) throw new Error(J?.error || MSG);
 *                                   return J [as T]; }
 *                               (prompt-registry, search-quality, token-budget).
 *              `W(Q).isError` — Shape W: Q's queryFn is exactly `() => H(URL)`,
 *                               H is the cockpit's `getJson` (it merges the
 *                               HTTP status last) and W is the cockpit's
 *                               `readState` (it ORs `status >= 400` into
 *                               isError), each matched against its WHOLE text.
 *            Around both: `clientFetch` is bound by exactly one
 *            `import { clientFetch } from '@/lib/client-fetch';`, and every
 *            other mention of clientFetch, H and W in the file is a call — no
 *            second declaration, no reassignment, no parameter shadowing it.
 *            Whitespace is ignored; comments inside a shape refuse it. URL is
 *            one string literal, or a template whose holes are bare
 *            identifiers; MSG is one string literal, or a template whose holes
 *            are member chains — never a call, so it cannot hide a statement.
 *         d. SETTLED: the claim also requires `!Q.isPending`, `Q.isSuccess` or
 *            `Q.data`. `isLoading` is NOT enough — in react-query v5 it is
 *            `isPending && isFetching`, so a paused (offline) query is neither
 *            loading nor errored and has no data.
 *         e. REACH: the claim is not inside a `useMemo` / `useCallback` body,
 *            nor inside an arrow or `function` expression whose parameters
 *            rebind Q.
 *         f. DATA LINK: every emptiness test on the claim's render path (a
 *            condition reading `.length` / `.size`) reads ONLY Q's data —
 *            `Q.data`, `W(Q).data`, or a const in the component derived PURELY
 *            from Q's data (every free identifier is Q or such a const) — and
 *            there is at least one such test. This is the rule implemented for
 *            "the claim's data comes from Q"; it is stricter than "Q is the
 *            only useQuery feeding the branch".
 *       (#4771. Before E6 a react-query surface could only be baselined, even
 *       when gated correctly. Six claims are now SAFE under E6: 5 that main
 *       baselined, across 4 files, plus 1 this PR adds — the cockpit's
 *       breakdown claim.)
 *
 * (E3 — "a loaded flag set only on success" — was measured, judged
 * indefensible, and REMOVED. See verdictFor().)
 *
 * `X.length === 0` is deliberately NOT evidence: emptiness is the CLAIM, never
 * the proof.
 *
 * ---------------------------------------------------------------------------
 * KNOWN IMPRECISION, STATED RATHER THAN HIDDEN
 * ---------------------------------------------------------------------------
 *   - An `<EmptyState>` used AS the error surface (rendered only WHEN the error
 *     state is truthy, e.g. `error.status === 404 ? <EmptyState title="App not
 *     found"/> : …`) is reported UNGUARDED. The guard cannot read the status
 *     comparison, and it refuses to key on the message text. These are
 *     baselined; they are also worth a human look, because the same branch
 *     after a 500 would be a false claim.
 *   - A claim whose data arrives by PROP from a fetching ancestor is NOT judged
 *     at all — the component holds no read of its own. That population is
 *     counted and reported separately on every run, never folded into "OK".
 *   - A read held in a CUSTOM HOOK's return value can never be classified SAFE,
 *     however honestly it is gated. `states` is collected by `stRe` (§5) which
 *     matches `= useState` only, so a root bound as `const [stores, reload] =
 *     useApi(url)` is not in `info.states` and `verdictFor()` skips every
 *     literal rooted at it. Measured on 2026-09-05 in
 *     `foundry-sub-editors.tsx#DatastoreBrowsePanel`: after adding the
 *     dominating `if (!stores.data) return <TableSkeleton/>` the required
 *     literals became `[!stores.loading, !stores.error, stores.data,
 *     rows.length]` — the evidence IS required and IS visible in the literal
 *     list — and the verdict stayed `unguarded`. That claim is baselined for
 *     this reason, not because the read is unproven. Admitting custom-hook
 *     roots would reclassify a large share of the existing `unguarded`
 *     population at once and strand the baseline as stale everywhere, so it is
 *     a deliberate deferral rather than an oversight. `useQuery` is the ONE
 *     hook admitted, and only under E6's conditions.
 *   - E6 is conservative BY CONSTRUCTION. It accepts two shapes, lifted from
 *     the six real claims, and nothing else: an honest `if (!r.ok) throw`, a
 *     `.catch` that rethrows, a helper that throws, a builtin in the URL, a
 *     different option or formatting inside a comment — all UNGUARDED. So are
 *     a destructured `const { data, isError } = useQuery(…)`, a shorthand or
 *     positional `queryFn`, any option outside E6_OPTION_KEYS, a fetcher in
 *     another file, and a derived const whose initialiser mentions anything
 *     but the gated query's data. Widening the allow-list for one of these is
 *     a design change, not a bug fix: three refuse-list rounds each found new
 *     false-SAFE shapes, which is why the list is positive now.
 *     What the allow-list relies on, and does not check: react-query's
 *     contract that `isError` is true after a rejected queryFn; the real
 *     `@/lib/client-fetch` rejecting on transport failure and resolving the
 *     Response otherwise; the route answering `{ ok: false }` (Shape L)
 *     or a non-2xx status (Shape W) when its read failed; and that the cache
 *     entry is written only by Q's queryFn. That last one is checked IN THE
 *     FILE (a cache-writing call such as `setQueryData`, or a second
 *     `useQuery` whose key is unreadable or textually equal to Q's, refuses
 *     E6), but NOT in other files, and not for two keys that differ in text
 *     yet coincide at runtime (`['r', a]` vs `['r', b]` with `a === b`). A gated 200
 *     (`{ items: [], gate }`) is not an error to E6 — the component must
 *     refuse the claim under the gate itself (the cockpit does, #4771).
 *     `as T` on Shape L's return is accepted because a type assertion is
 *     erased at runtime.
 *   - E2 does not yet carry E6's round-6 tightening: its useState analogs of
 *     the #4771 re-review shapes (a catch or not-ok branch that returns, two
 *     fetches, a conditional return under the error test, a claim in a
 *     useMemo, no settled gate) are tracked on #4800, not fixed here, because
 *     tightening E2 moves real claims and needs a baseline decision.
 *   - FIXED (#4800): the early-return pass used to read `if (COND) return
 *     <EmptyState/>` — where the claim IS the returned value — as if COND were
 *     required FALSE. It is now required TRUE. The three claims that were SAFE
 *     only by that misreading (agent-quality-panel.tsx twice,
 *     data-product-detail.tsx once) were given real evidence in the components
 *     (an `if (err)` branch before the "Select an agent" claim; the load-error
 *     surface is a MessageBar, not an EmptyState), so the baseline did not rise.
 *   - FEATURE GATES (#4928): a claim whose ONLY render condition is `!X`, with
 *     X a `useRuntimeFlag(...)` const or the `enabled:` value of the component's
 *     own query and not a useState variable, asserts no data emptiness and is
 *     skipped (counted in the summary, never silent). `!X && more`, `X`, and any
 *     other identifier stay judged. KNOWN LIMIT: the `enabled:` match is textual
 *     inside the component; it does not check the enclosing object is a
 *     `useQuery` options object.
 *   - E6's file-level provenance is a POSITIVE rule (#4836): one
 *     `@tanstack/react-query` import naming only useQuery / useMutation /
 *     useQueryClient with no alias, and every useQueryClient() binding used
 *     only as `X.invalidateQueries(`. The old cache-writer name list is kept
 *     behind it as defence in depth. NOT done (optional in #4836): treating two
 *     keys as distinct only when their first elements are different string
 *     literals.
 *
 * ---------------------------------------------------------------------------
 * EMBEDDED CONTROLS (run on EVERY invocation, not behind a flag)
 * ---------------------------------------------------------------------------
 * A ratchet whose population can drain to zero can end up protecting nothing,
 * and an analyser that silently stops parsing reports a clean tree. So a set of
 * fixtures is analysed in memory before the repo is — among them:
 *
 *   DEFECT  the real pre-fix /catalog/domains shape  -> must be UNGUARDED
 *   FIXED   the shipped /admin/domains shape         -> must be SAFE
 *   ADOPTER the FIXED shape PLUS one new unguarded claim in the SAME component
 *           -> must be SAFE for the old claim AND UNGUARDED for the new one
 *   QUERY / QUERY_SWAP  the finops cockpit's react-query shape -> SAFE (E6),
 *           and the same shape reading ANOTHER query's data -> UNGUARDED
 *   QUERY_BARE  the same RESOLVING fetcher gated on a bare `Q.isError`
 *           -> UNGUARDED (a resolved non-2xx never sets isError)
 *
 * The full list is CONTROLS (§8); the CLI prints its size on every run.
 *
 * The ADOPTER control is the anti-blindness proof: it fails the build if
 * adopting the fix ever makes the analyser stop judging the file.
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const REPO = process.cwd();
const CONSOLE_DIR = join(REPO, 'apps', 'fiab-console');
const SCAN_ROOTS = [join(CONSOLE_DIR, 'lib'), join(CONSOLE_DIR, 'app')].filter(existsSync);
const BASELINE_PATH = join(REPO, 'scripts', 'ci', 'empty-claim-read-evidence-baseline.json');

/** The shared empty-state primitives. web3-ui.md forbids hand-rolled empties. */
const CLAIM_TAGS = ['EmptyState', 'GuidedEmptyState', 'GuidedEmptyStateLauncher'];

/** Files that DEFINE the primitives, not consumers of them. */
const CLAIM_DEFINITION_FILES = new Set([
  'apps/fiab-console/lib/components/empty-state.tsx',
  'apps/fiab-console/lib/components/shared/guided-empty-state.tsx',
  'apps/fiab-console/lib/components/pipeline/guided-empty-state.tsx',
]);

const rel = (p) => relative(REPO, p).split(sep).join('/');

// ===========================================================================
// 1. Offset-preserving blanking of comments and string/template TEXT.
// ===========================================================================

/**
 * Replace comment bodies and string contents with spaces, keeping every other
 * byte (and every newline) exactly where it was.
 *
 * Template literals keep their `${ … }` code — a guard condition can live
 * inside an interpolation, and blanking it would make the analyser hallucinate
 * a simpler expression than the one that ships.
 *
 * Regex literals are recognised by the standard "what can precede a regex"
 * heuristic, because an unrecognised `/…'…/` would otherwise open a phantom
 * string and desynchronise every offset after it.
 */
export function blankNonCode(src) {
  const out = src.split('');
  const n = src.length;
  const blank = (i) => { if (src[i] !== '\n') out[i] = ' '; };

  /**
   * Could the `/` at `i` be starting a regex literal?
   *
   * `<` and `}` are DELIBERATELY absent from the predecessor set. Both are legal
   * regex predecessors in JS, and both are far more often JSX here:
   * `</Badge>)}</TableCell>` and `{c.correct}/{c.total})` each parsed as a regex,
   * swallowed brackets, and desynchronised the brace depth for the rest of the
   * file — which collapsed five sibling components into one scope on
   * dlp-panel.tsx. Nor can a regex start `/>`, `/{`, `/ `, `/=` or `//` here:
   * those are the self-closing tag, JSX interpolation, division, divide-assign
   * and a comment.
   *
   * This predicate is shared with the template-interpolation scanner. When it
   * was NOT — the interpolation used a looser "any `/` that is not a comment" —
   * `${(d.sessions / maxDaily) * 100}%` read as a regex and ate the rest of the
   * line, unbalancing eight more files.
   */
  // Deliberately SHORT. `in`, `of`, `case`, `do` and `else` are common English
  // words, and JSX prose puts them right before a slash: the header cell
  // `Tokens (in/out)` in foundry-sub-editors.tsx read as `in` + a regex and ate
  // the closing paren. Only keywords that never appear as prose immediately
  // before `/` stay in.
  const KEYWORD_BEFORE_REGEX = new Set(['return', 'typeof', 'throw', 'await', 'yield']);
  const looksLikeRegexStart = (i) => {
    if (src[i] !== '/') return false;
    if ('>{/= \t\n'.includes(src[i + 1] ?? '')) return false;
    let j = i - 1;
    while (j >= 0 && /\s/.test(src[j])) j--;
    const prev = j >= 0 ? src[j] : '';
    if ('(,=:[!&|?;'.includes(prev)) return true;
    // `return /[",\n\r]/.test(s)` — a keyword may precede a regex, and missing
    // that one let the `[` and the `"` inside it corrupt share-explorer.tsx.
    if (/[A-Za-z0-9_$]/.test(prev)) {
      let s = j;
      while (s >= 0 && /[A-Za-z0-9_$]/.test(src[s])) s--;
      return KEYWORD_BEFORE_REGEX.has(src.slice(s + 1, j + 1));
    }
    return false;
  };


  let i = 0;
  const scanTemplate = (start) => {
    // start points at the opening backtick.
    let k = start + 1;
    while (k < n) {
      if (src[k] === '\\') { blank(k); if (k + 1 < n) blank(k + 1); k += 2; continue; }
      if (src[k] === '`') return k + 1;
      if (src[k] === '$' && src[k + 1] === '{') {
        // Keep the interpolation's code; recurse for nested strings, templates
        // and REGEX LITERALS. The regex case is not hypothetical: warehouse-editor
        // has `${ctasSchema.replace(/]/g, '')}` inside a template, and counting
        // that `]` as a bracket unbalanced the file.
        k += 2;
        let depth = 1;
        while (k < n && depth > 0) {
          const c = src[k];
          if (c === '{') { depth++; k++; continue; }
          if (c === '}') { depth--; k++; continue; }
          if (c === '`') { k = scanTemplate(k); continue; }
          if (c === '"' || c === "'") { k = scanQuoted(k); continue; }
          if (c === '/' && looksLikeRegexStart(k)) {
            const end = scanRegex(k);
            if (end > k) { k = end; continue; }
          }
          k++;
        }
        continue;
      }
      blank(k);
      k++;
    }
    return k;
  };

  const scanQuoted = (start) => {
    const q = src[start];
    let k = start + 1;
    while (k < n) {
      if (src[k] === '\\') { blank(k); if (k + 1 < n) blank(k + 1); k += 2; continue; }
      if (src[k] === q) return k + 1;
      blank(k);
      k++;
    }
    return k;
  };

  /**
   * Is the quote at `start` really opening a STRING LITERAL, or is it an
   * apostrophe in JSX text?
   *
   * This is not a nicety. `Author vector algorithms + profiles that vector
   * fields bind to (a field's <em>Vector profile</em> …)` in
   * foundry-sub-editors.tsx opened a phantom string that ran 900 lines to the
   * next apostrophe, swallowing four brackets and every component boundary in
   * between. Two independent tests, either of which is sufficient:
   *
   *   1. A string literal is never preceded by an identifier character or by
   *      `)` / `]` — but English possessives and contractions always are
   *      (`field's`, `don't`). JS keywords that legally precede a literal
   *      (`return 'x'`, `case 'y'`) are allowed back in explicitly.
   *   2. A single- or double-quoted literal cannot span a newline. If no
   *      closing quote appears before the line ends, it was never a string.
   */
  const KEYWORD_BEFORE_STRING = new Set([
    'return', 'case', 'typeof', 'in', 'of', 'do', 'else', 'new', 'await', 'yield',
    'delete', 'void', 'throw', 'instanceof', 'extends', 'from', 'import', 'export',
    'as', 'default', 'satisfies', 'key', 'startsWith', 'endsWith', 'includes',
  ]);
  const opensString = (start) => {
    let j = start - 1;
    while (j >= 0 && /\s/.test(src[j])) j--;
    const prev = j >= 0 ? src[j] : '';
    if (/[A-Za-z0-9_$]/.test(prev)) {
      let s = j;
      while (s >= 0 && /[A-Za-z0-9_$]/.test(src[s])) s--;
      if (!KEYWORD_BEFORE_STRING.has(src.slice(s + 1, j + 1))) return false;
    } else if (prev === ')' || prev === ']') {
      return false;
    }
    const q = src[start];
    for (let k = start + 1; k < n; k++) {
      if (src[k] === '\\') { k++; continue; }
      if (src[k] === q) return true;
      if (src[k] === '\n') return false;
    }
    return false;
  };

  /**
   * Blank a regex literal starting at `start` (the `/`). Returns the index just
   * past the closing `/`, or `start` when this is not a regex after all.
   *
   * It probes for the closing delimiter BEFORE blanking anything: an earlier
   * draft blanked as it scanned and then gave up on a newline, leaving a half-
   * blanked line behind — which is a corruption the balance check would report
   * as UNKNOWN forever.
   */
  const scanRegex = (start) => {
    let k = start + 1; let inClass = false; let end = -1;
    while (k < n) {
      if (src[k] === '\\') { k += 2; continue; }
      if (src[k] === '\n') break;
      if (src[k] === '[') inClass = true;
      else if (src[k] === ']') inClass = false;
      else if (src[k] === '/' && !inClass) { end = k; break; }
      k++;
    }
    if (end < 0) return start;
    for (let j = start + 1; j < end; j++) blank(j);
    return end + 1;
  };

  while (i < n) {
    const c = src[i];
    // `//` is a line comment UNLESS it is a URL scheme separator. JSX text
    // carries real URLs (`<code>https://airflow.contoso.com</code>)`), and
    // treating that as a comment blanked the rest of the line — including a
    // closing paren — which unbalanced airflow-job-editor.tsx.
    //
    // The `:` must be IMMEDIATELY adjacent. An earlier draft skipped whitespace
    // first, and since the look-back reads the ORIGINAL source (not the blanked
    // copy), a comment line ending in `:` made the NEXT comment line look like a
    // URL — so `// everyone lands on THEIR compute), then …` was parsed as code
    // and donated a stray `)`. A URL scheme never has a space before its `//`.
    if (c === '/' && src[i + 1] === '/' && src[i - 1] !== ':') {
      while (i < n && src[i] !== '\n') { blank(i); i++; }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { i += 2; continue; }
    // `/*` opens a block comment only when it does NOT follow an identifier
    // character. JSX prose carries glob paths — `<code>platform/fiab/bicep/
    // modules/synapse/*.bicep</code>` — and treating that `/*` as a comment ran
    // to the NEXT `*/`, twenty lines away inside a real `{/* … */}`, swallowing
    // four brackets of live JSX in between.
    if (c === '/' && src[i + 1] === '*' && !/[A-Za-z0-9_$]/.test(src[i - 1] ?? ' ')) {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (; i < stop; i++) blank(i);
      continue;
    }
    if ((c === '"' || c === "'") && opensString(i)) { i = scanQuoted(i); continue; }
    if (c === '"' || c === "'") { i++; continue; }
    if (c === '`') { i = scanTemplate(i); continue; }
    if (looksLikeRegexStart(i)) {
      const end = scanRegex(i);
      if (end > i) { i = end; continue; }
    }
    i++;
  }
  return out.join('');
}

// ===========================================================================
// 2. Bracket span tree.
// ===========================================================================

/**
 * Every matched ( ) [ ] { } pair in the file. Angle brackets are deliberately
 * NOT tracked: `<` is also a comparison and a generic, and a mis-paired angle
 * bracket would corrupt the whole tree. Every construct this guard reasons
 * about — JSX expression containers, call arguments, arrow bodies — is
 * brace/paren delimited.
 */
export function bracketPairs(text) {
  const pairs = [];
  const stack = [];
  const OPEN = { '(': ')', '[': ']', '{': '}' };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (OPEN[c]) { stack.push({ open: i, ch: c }); continue; }
    if (c === ')' || c === ']' || c === '}') {
      // Tolerate a stray closer (JSX text can contain one) rather than
      // desynchronising: pop only when it matches.
      for (let s = stack.length - 1; s >= 0; s--) {
        if (OPEN[stack[s].ch] === c) {
          const top = stack.splice(s, 1)[0];
          pairs.push({ open: top.open, close: i, ch: top.ch });
          break;
        }
      }
    }
  }
  pairs.sort((a, b) => a.open - b.open);
  return pairs;
}

/**
 * Is the blanked text bracket-balanced?
 *
 * A well-formed .tsx file always is: JSX text cannot contain a bare `{` or `}`
 * (they must be written `{'{'}`), and every other bracket is code. So an
 * imbalance means THE ANALYSER lost sync — a string, template, comment or
 * regex it mis-scanned — not that the file is odd.
 *
 * That distinction is the whole point. When the analyser cannot parse a file it
 * must say UNKNOWN, never "no violations here": an unparsed file reported as
 * clean is the "UNKNOWN reported as a negative" failure this repo keeps paying
 * for. This check is what makes the UNKNOWN bucket real rather than decorative.
 */
function balanced(text) {
  let d = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') { d--; if (d < 0) return false; }
  }
  return d === 0;
}

/** Spans enclosing `idx`, outermost first, restricted to [lo, hi). */
function enclosing(pairs, idx, lo, hi) {
  return pairs
    .filter((p) => p.open >= lo && p.close <= hi && p.open < idx && p.close > idx)
    .sort((a, b) => a.open - b.open);
}

/** The innermost span enclosing `idx`, or null. */
function innermost(pairs, idx) {
  let best = null;
  for (const p of pairs) {
    if (p.open < idx && p.close > idx) {
      if (!best || p.open > best.open) best = p;
    }
  }
  return best;
}

/**
 * Positions of the operators this analyser cares about, at depth 0 of
 * [lo, hi). `?.` and `??` are excluded (optional chaining / nullish coalescing
 * are not ternaries), as is a `?` immediately followed by `:` (a TS optional).
 */
function depth0Ops(text, lo, hi) {
  const ops = [];
  let depth = 0;
  for (let i = lo; i < hi; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth !== 0) continue;
    if (c === '&' && text[i + 1] === '&') { ops.push({ op: '&&', at: i }); i++; continue; }
    if (c === '|' && text[i + 1] === '|') { ops.push({ op: '||', at: i }); i++; continue; }
    if (c === '?') {
      if (text[i + 1] === '.' || text[i + 1] === '?') { i++; continue; }
      let j = i + 1; while (j < hi && /\s/.test(text[j])) j++;
      if (text[j] === ':') { i = j; continue; }
      ops.push({ op: '?', at: i });
      continue;
    }
    if (c === ':') { ops.push({ op: ':', at: i }); continue; }
    if (c === ',') { ops.push({ op: ',', at: i }); continue; }
    if (c === ';') { ops.push({ op: ';', at: i }); continue; }
  }
  return ops;
}

// ===========================================================================
// 3. Component scopes.
// ===========================================================================

/**
 * Split a file into top-level declaration scopes. A scope runs from its own
 * declaration to the start of the next one, which is exactly the text of one
 * component in this codebase's file layout (declarations do not interleave).
 *
 * Scoping is what stops `err` in one component answering for a claim in the
 * next — the false positive that ended the regex attempt recorded in
 * check-loaded-flag-honesty.mjs.
 */
export function componentScopes(text) {
  const starts = [];
  const depth = new Int32Array(text.length + 1);
  let d = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') d++;
    else if (c === ')' || c === ']' || c === '}') d--;
    depth[i] = d;
  }
  const declRe = /(?:^|\n)\s*(?:export\s+)?(?:export\s+default\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = declRe.exec(text))) {
    const at = m.index + m[0].indexOf(m[1]);
    // Only genuine top-level declarations (nothing open around them).
    if (depth[m.index] !== 0) continue;
    starts.push({ name: m[1], start: m.index });
  }
  if (starts.length === 0) return [{ name: '<file>', start: 0, end: text.length }];
  const out = [];
  for (let i = 0; i < starts.length; i++) {
    out.push({
      name: starts[i].name,
      start: starts[i].start,
      end: i + 1 < starts.length ? starts[i + 1].start : text.length,
    });
  }
  return out;
}

// ===========================================================================
// 4. Per-scope resolution: state, failure regions, evidence classes.
// ===========================================================================

const TRIVIAL_ARG = /^(?:true|false|null|undefined|0|-1|''|""|``|\[\]|\{\})$/;

/** Argument text of the call whose `(` is at `openIdx`. */
function callArgs(text, openIdx, pairs) {
  const p = pairs.find((x) => x.open === openIdx && x.ch === '(');
  return p ? text.slice(p.open + 1, p.close) : null;
}

/** Classify a `useState` initial value. */
function classifyInit(argText) {
  const t = (argText ?? '').trim();
  if (t === '' ) return 'unknown';
  if (/^(?:null|undefined)$/.test(t)) return 'nullish';
  if (/^\[\s*\]$/.test(t)) return 'empty-array';
  if (/^\{\s*\}$/.test(t)) return 'empty-object';
  if (/^(?:''|""|``)$/.test(t)) return 'empty-string';
  if (/^(?:0|false)$/.test(t)) return 'falsy-scalar';
  if (/^true$/.test(t)) return 'true';
  if (/^new\s+(?:Map|Set)\s*\(\s*\)$/.test(t)) return 'empty-collection';
  return 'other';
}

/**
 * Regions of `[lo,hi)` in which a read FAILURE is being handled, and regions
 * that run regardless of outcome.
 *
 * FAILURE
 *   - `catch (…) { … }` blocks
 *   - `.catch(…)` handler arguments
 *   - the branch of `if (…)` that runs when a response was NOT ok:
 *     the consequent when the test negates ok-ness, the `else` when it asserts it
 * PROMOTION (neither failure nor success)
 *   - `finally { … }` blocks and `.finally(…)` handler arguments
 */
function regionsOf(text, lo, hi, pairs) {
  const failure = [];
  const promotion = [];

  const blockAfter = (from) => {
    let i = from;
    while (i < hi && /\s/.test(text[i])) i++;
    if (text[i] !== '{') return null;
    const p = pairs.find((x) => x.open === i);
    return p ? { lo: p.open, hi: p.close } : null;
  };

  // catch / finally blocks
  const kwRe = /\b(catch|finally)\b/g;
  kwRe.lastIndex = 0;
  let m;
  const region = text.slice(lo, hi);
  while ((m = kwRe.exec(region))) {
    const at = lo + m.index;
    let i = at + m[0].length;
    while (i < hi && /\s/.test(text[i])) i++;
    if (text[i] === '(') { const p = pairs.find((x) => x.open === i); if (p) i = p.close + 1; }
    const blk = blockAfter(i);
    if (!blk) continue;
    (m[1] === 'catch' ? failure : promotion).push(blk);
  }

  // .catch( … ) / .finally( … ) handlers
  const mrRe = /\.\s*(catch|finally)\s*\(/g;
  mrRe.lastIndex = 0;
  while ((m = mrRe.exec(region))) {
    const openIdx = lo + m.index + m[0].length - 1;
    const p = pairs.find((x) => x.open === openIdx);
    if (!p) continue;
    (m[1] === 'catch' ? failure : promotion).push({ lo: p.open, hi: p.close });
  }

  // if (…) on response ok-ness / HTTP status
  const ifRe = /\bif\s*\(/g;
  ifRe.lastIndex = 0;
  while ((m = ifRe.exec(region))) {
    const openIdx = lo + m.index + m[0].length - 1;
    const p = pairs.find((x) => x.open === openIdx);
    if (!p) continue;
    const test = text.slice(p.open + 1, p.close);
    const mentionsOk = /\.\s*ok\b/.test(test);
    const mentionsStatus = /\.\s*status\s*(?:>=|>|!==|!=|===|==)\s*\d{3}/.test(test);
    if (!mentionsOk && !mentionsStatus) continue;
    const negated = /!\s*[A-Za-z_$(]/.test(test)
      || /\.\s*ok\s*(?:!==|!=)\s*true\b/.test(test)
      || /\.\s*ok\s*(?:===|==)\s*false\b/.test(test)
      || /\.\s*status\s*(?:>=|>)\s*\d{3}/.test(test)
      || /\.\s*status\s*(?:!==|!=)\s*200\b/.test(test);
    // consequent
    let i = p.close + 1;
    while (i < hi && /\s/.test(text[i])) i++;
    let cons = null; let after = i;
    if (text[i] === '{') {
      const b = pairs.find((x) => x.open === i);
      if (b) { cons = { lo: b.open, hi: b.close }; after = b.close + 1; }
    } else {
      const semi = text.indexOf(';', i);
      const stop = semi < 0 || semi > hi ? Math.min(i + 200, hi) : semi;
      cons = { lo: i, hi: stop }; after = stop + 1;
    }
    if (negated) { if (cons) failure.push(cons); continue; }
    // positive ok-test -> the ELSE branch handles the failure
    let j = after;
    while (j < hi && /\s/.test(text[j])) j++;
    if (text.slice(j, j + 4) === 'else') {
      let k = j + 4;
      while (k < hi && /\s/.test(text[k])) k++;
      if (text[k] === '{') {
        const b = pairs.find((x) => x.open === k);
        if (b) failure.push({ lo: b.open, hi: b.close });
      } else {
        const semi = text.indexOf(';', k);
        failure.push({ lo: k, hi: semi < 0 || semi > hi ? Math.min(k + 200, hi) : semi });
      }
    }
  }
  return { failure, promotion };
}

const inAny = (regions, idx) => regions.some((r) => idx >= r.lo && idx < r.hi);

/** Everything this analyser knows about one component scope. */
export function analyseScope(text, scope, pairs, helpers = new Map()) {
  const { start, end } = scope;
  const slice = text.slice(start, end);

  // --- state declarations -------------------------------------------------
  const states = new Map();       // varName -> { setter, init }
  const setterToVar = new Map();
  const stRe = /(?:const|let)\s*\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]\s*=\s*useState\s*/g;
  let m;
  while ((m = stRe.exec(slice))) {
    const at = start + m.index + m[0].length;
    // Skip a generic argument, then read the call's own parentheses.
    let i = at;
    while (i < end && /\s/.test(text[i])) i++;
    if (text[i] === '<') {
      let d = 0;
      for (; i < end; i++) {
        if (text[i] === '<') d++;
        else if (text[i] === '>') { d--; if (d === 0) { i++; break; } }
      }
      while (i < end && /\s/.test(text[i])) i++;
    }
    if (text[i] !== '(') continue;
    const args = callArgs(text, i, pairs);
    states.set(m[1], { setter: m[2], init: classifyInit(args) });
    setterToVar.set(m[2], m[1]);
  }

  // --- reads --------------------------------------------------------------
  //
  // Either the component fetches directly, or it delegates to a helper defined
  // in the SAME FILE. The delegating shape is common here — dlp-panel's five
  // sections all do `setState(await fetchJson(url))` against a module-level
  // helper — and treating it as "no read" would drop five real surfaces out of
  // the judged population while the guard still printed OK.
  const callsHelper = (names) => [...names].some(
    (h) => new RegExp(`\\b${h}\\s*[(<]`).test(slice),
  );
  const readingHelpers = new Set([...helpers].filter(([n, f]) => f.hasFetch && n !== scope.name).map(([n]) => n));
  const failingHelpers = new Set([...helpers].filter(([n, f]) => f.hasFetch && f.hasFailure && n !== scope.name).map(([n]) => n));
  const hasRead = /\b(?:clientFetch|fetch)\s*\(/.test(slice) || callsHelper(readingHelpers);

  // --- failure / promotion regions ---------------------------------------
  //
  // No verdict currently reads `promotion`. The split still has to exist: a
  // `finally` runs on BOTH outcomes, so routing it into `failure` would make
  // `setLoading(false)` look like a recorded error, and every surface with a
  // `finally` would go quietly safe. It is returned for diagnostics.
  const { failure, promotion } = regionsOf(text, start, end, pairs);

  // --- setter call sites --------------------------------------------------
  const errorSignals = new Set();
  const writtenOnFailure = new Set();
  const setRe = /\b(set[A-Z][\w$]*)\s*\(/g;
  while ((m = setRe.exec(slice))) {
    const varName = setterToVar.get(m[1]);
    if (!varName) continue;
    const openIdx = start + m.index + m[0].length - 1;
    const args = (callArgs(text, openIdx, pairs) ?? '').trim();
    if (inAny(failure, openIdx)) {
      writtenOnFailure.add(varName);
      // `setLoading(false)` in a catch is the PROMOTION, not a signal — it
      // takes the spinner down without recording anything. Only a setter
      // carrying real content counts.
      if (!TRIVIAL_ARG.test(args)) errorSignals.add(varName);
    }
    // `setState(await fetchJson(url))` — the helper's failure branches return a
    // value, so this state variable CARRIES the failure outcome even though no
    // setter runs inside a catch here.
    if ([...failingHelpers].some((h) => new RegExp(`\\b${h}\\s*[(<]`).test(args))) {
      writtenOnFailure.add(varName);
    }
  }

  const loadSentinels = new Set();
  for (const [v, s] of states) {
    if (s.init === 'nullish' && !writtenOnFailure.has(v)) loadSentinels.add(v);
  }

  const queries = queryBindings(text, start, end, pairs);
  const derived = derivedFromQueries(text, start, end, queries);

  return {
    states, setterToVar, hasRead, failure, promotion,
    errorSignals, writtenOnFailure, loadSentinels, queries, derived,
  };
}

// ---------------------------------------------------------------------------
// E6 support — a react-query result as the read's outcome.
//
// Every rule below exists because a fixture in #4771's round-6 re-review
// (5898687296) got through the looser round-5 version. The fixture ids (1a …
// 11) are pinned in scripts/ci/__tests__/empty-claim-read-evidence.test.mjs.
// ---------------------------------------------------------------------------

/** Identifiers E6 treats as inert inside an emptiness test or a derived const. */
const E6_IGNORABLE = new Set(['Object', 'Array', 'Math', 'Number', 'String', 'Boolean', 'JSON',
  'undefined', 'null', 'true', 'false', 'typeof', 'void', 'new', 'in', 'instanceof']);

/**
 * react-query options that do NOT change what `data` / `isError` mean. Anything
 * else declines E6: `select` can strip or rewrite the folded status (7a, 7b),
 * `initialData` / `placeholderData` put data on screen that no read produced
 * (9b, 9a), and `enabled: false` leaves the query pending with no fetch (8a).
 */
const E6_OPTION_KEYS = new Set(['queryKey', 'queryFn', 'staleTime', 'gcTime', 'refetchInterval',
  'refetchIntervalInBackground', 'refetchOnWindowFocus', 'refetchOnMount', 'refetchOnReconnect',
  'retry', 'retryDelay']);

/**
 * `const Q = useQuery(…)` / `useQuery<T>(…)` bindings in [start, end), as
 * name -> the call's `( … )` span. `const` ONLY: a `let` binding can be
 * rebound after the call (`q = { ...q, isError: false }`, fixture 11).
 * Destructured bindings are NOT resolved: their isError has no name to tie to a
 * data read.
 */
function queryBindings(text, start, end, pairs) {
  const out = new Map();
  const re = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*useQuery\b/g;
  const slice = text.slice(start, end);
  let m;
  while ((m = re.exec(slice))) {
    let i = start + m.index + m[0].length;
    while (i < end && /\s/.test(text[i])) i++;
    if (text[i] === '<') {
      let d = 0;
      for (; i < end; i++) {
        if (text[i] === '<') d++;
        else if (text[i] === '>') { d--; if (d === 0) { i++; break; } }
      }
      while (i < end && /\s/.test(text[i])) i++;
    }
    if (text[i] !== '(') continue;
    const p = pairs.find((x) => x.open === i && x.ch === '(');
    if (p) out.set(m[1], { lo: p.open, hi: p.close });
  }
  return out;
}

/** Identifiers in `s` that are not a property access (`.x` / `?.x`). */
const freeIdents = (s) => {
  const ids = [];
  const re = /[A-Za-z_$][\w$]*/g;
  let m;
  while ((m = re.exec(s))) {
    let j = m.index - 1;
    while (j >= 0 && /\s/.test(s[j])) j--;
    if (s[j] === '.' || /[0-9]/.test(s[m.index - 1] ?? '')) continue;
    ids.push({ id: m[0], at: m.index });
  }
  return ids;
};

/** Is the identifier at `at` in `s` read as `.data` / `?.data`? */
const readsDataAt = (s, at, id) => /^\s*!?\s*\??\.\s*data\b/.test(s.slice(at + id.length));

/**
 * Same-scope consts whose value is PURELY one query's data: name -> query.
 *
 * Every free identifier in the initialiser must be the query (read as
 * `.data`), a const already derived purely from that same query, or in
 * E6_IGNORABLE. Anything else — another query, destructured `useQuery` data,
 * a prop, a memo, a useState var, a call — and the const is derived from
 * nothing (fixture 4a). A name declared twice counts only if every
 * declaration agrees.
 */
function derivedFromQueries(text, start, end, queries) {
  const derived = new Map();
  if (queries.size === 0) return derived;
  const decls = [];
  const re = /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+?)?=(?![=>])/g;
  const slice = text.slice(start, end);
  let m;
  while ((m = re.exec(slice))) {
    let i = start + m.index + m[0].length;
    const lo = i;
    let depth = 0;
    for (; i < end; i++) {
      const c = text[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; }
      else if ((c === ';' || c === '\n') && depth === 0) break;
    }
    decls.push({ name: m[1], init: text.slice(lo, i), isLet: /^let\b/.test(m[0]) });
  }
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    const byName = new Map();
    for (const d of decls) {
      if (queries.has(d.name)) continue;
      let src = null; let bad = d.isLet;
      for (const { id, at } of freeIdents(d.init)) {
        if (E6_IGNORABLE.has(id)) continue;
        if (queries.has(id) && readsDataAt(d.init, at, id)) {
          if (src && src !== id) bad = true;
          src = src || id;
          continue;
        }
        if (derived.has(id)) {
          const q = derived.get(id);
          if (src && src !== q) bad = true;
          src = src || q;
          continue;
        }
        bad = true;
      }
      const verdict = !bad && src ? src : null;
      if (byName.has(d.name) && byName.get(d.name) !== verdict) byName.set(d.name, null);
      else if (!byName.has(d.name)) byName.set(d.name, verdict);
    }
    for (const [name, q] of byName) {
      if (q && derived.get(name) !== q) { derived.set(name, q); changed = true; }
      if (!q && derived.has(name)) { derived.delete(name); changed = true; }
    }
    if (!changed) break;
  }
  return derived;
}

/**
 * The `queryFn` span of a query whose options object uses ONLY E6_OPTION_KEYS,
 * or null. The object must be the call's whole argument list, every property
 * a plain `key: value` (no spread, no shorthand, no method).
 */
function queryFnOf(text, pairs, call) {
  let i = call.lo + 1;
  while (i < call.hi && /\s/.test(text[i])) i++;
  if (text[i] !== '{') return null;
  const obj = pairs.find((x) => x.open === i && x.ch === '{');
  if (!obj) return null;
  let k = obj.close + 1;
  while (k < call.hi && /\s/.test(text[k])) k++;
  if (k !== call.hi) return null;
  const bounds = [...depth0Ops(text, obj.open + 1, obj.close).filter((o) => o.op === ',').map((o) => o.at), obj.close];
  let segLo = obj.open + 1;
  let queryFn = null;
  for (const b of bounds) {
    const seg = text.slice(segLo, b);
    if (seg.trim()) {
      const mm = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(seg);
      if (!mm || !E6_OPTION_KEYS.has(mm[1])) return null;
      if (mm[1] === 'queryFn') queryFn = { lo: segLo + mm[0].length, hi: b };
    }
    segLo = b + 1;
  }
  return queryFn;
}

// ---------------------------------------------------------------------------
// E6 ALLOW-LIST (#4771 round 8).
//
// Three refuse-list rounds each found new false-SAFE shapes: a helper that
// catches and returns empty, Promise.allSettled / any / race with a fallback,
// a never-invoked throwing arrow, a decoy `{ ok: true }` receiver. A blocklist
// that keeps generating instances of its own defect class is replaced here by
// a POSITIVE grammar: E6 accepts a read only when it is, token for token, one
// of the two shapes the six real E6 claims use. Everything else is unguarded.
//
// Matching is on the ORIGINAL source (strings kept, so a URL or a message is
// a real literal) after e6Norm, which drops whitespace that does not separate
// two word characters. A comment inside a shape is not dropped, so it refuses
// the match.
// ---------------------------------------------------------------------------

const E6_ID = String.raw`[A-Za-z_$][\w$]*`;
/** One single- or double-quoted literal, no escapes, one line. */
const E6_QUOTED = String.raw`'[^'\\\n]*'|"[^"\\\n]*"`;
/** A template literal whose every `${…}` hole matches `hole`; no escapes. */
const e6Template = (hole) => String.raw`\x60(?:[^\x60\\$]|\$(?!\{)|\$\{` + hole + String.raw`\})*\x60`;
/** URL slot: a literal, or a template whose holes are bare identifiers. */
const E6_URL = `(?:${E6_QUOTED}|${e6Template(E6_ID)})`;
/**
 * MSG slot: a literal, or a template whose holes are member chains. Never a
 * call and never a `)`-bearing expression, so the slot cannot close the
 * `new Error(` and smuggle a statement after the throw (fixture M-slot).
 */
const E6_MSG = `(?:${E6_QUOTED}|${e6Template(`${E6_ID}(?:\\??\\.${E6_ID})*`)})`;

/** Collapse whitespace, then drop every space that does not sit between two word characters. */
export const e6Norm = (s) => s.replace(/\s+/g, ' ').trim().replace(/ (?=[^\w$])|(?<=[^\w$]) /g, '');

/**
 * `s` with EVERY regex metacharacter escaped, so it matches only itself inside
 * a `new RegExp(…)`. The same class as the console's `escapeRegExp`
 * (`lib/azure/__tests__/unity-audit-guard.test.ts`), which a `.mjs` script
 * cannot import. Escaping only `$` was enough for the identifiers E6 passes
 * today, but an incomplete escape stops covering a name the day one carries
 * another metacharacter (CodeQL js/incomplete-sanitization, #4771 round 9).
 */
export const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Shape L — the queryFn is its own loud read. Lifted from, and identical at:
 *   prompt-registry-panel.tsx `q`  (queryFn :148-153, claim :209)
 *   search-quality-panel.tsx  `q`  (queryFn :92-97,   claim :153)
 *   token-budget-panel.tsx    `q`  (queryFn :138-143, claim :249)
 *     async () => {
 *       const r = await clientFetch('/api/admin/copilot-quality/prompts');
 *       const j = await r.json();
 *       if (!j?.ok) throw new Error(j?.error || `load failed (${r.status})`);
 *       return j as PromptsResponse;
 *     }
 * The route answers `{ ok: false }` on every failed read, so `!j?.ok` is the
 * whole failure test; the throw is unconditional under it; the only return is
 * the parsed body. `as T` is erased at runtime.
 */
export const E6_SHAPE_L = new RegExp('^'
  + String.raw`async\(\)=>\{`
  + String.raw`const (?<R>${E6_ID})=await clientFetch\(${E6_URL}\);`
  + String.raw`const (?<J>${E6_ID})=await \k<R>\.json\(\);`
  + String.raw`if\(!\k<J>\?\.ok\)throw new Error\(\k<J>\?\.error\|\|${E6_MSG}\);`
  + String.raw`return \k<J>(?: as ${E6_ID})?;`
  + String.raw`\}$`);

/**
 * Shape W, part 1 — the queryFn only hands one URL to the fetch helper.
 * finops-cockpit-pane.tsx :234 / :235 / :236 (budgetsQ, anomaliesQ,
 * breakdownQ): `queryFn: () => getJson('/api/admin/finops/budgets')`.
 */
export const E6_SHAPE_W_QUERYFN = new RegExp(String.raw`^\(\)=>(?<H>${E6_ID})\(${E6_URL}\)$`);

/**
 * Shape W, part 2 — the fetch helper RESOLVES every HTTP answer and merges its
 * status LAST, so a non-2xx reaches the wrapper as `data.status`.
 * finops-cockpit-pane.tsx :77-81:
 *   async function getJson(url: string, timeout = 90_000): Promise<any> {
 *     const res = await clientFetch(url, { cache: 'no-store' }, timeout);
 *     const json = await res.json().catch(() => ({}));
 *     return { ...json, status: res.status };
 *   }
 * The one `.catch` is on the BODY parse; a transport failure or the timeout
 * still rejects out of clientFetch.
 */
export const E6_SHAPE_W_HELPER = new RegExp('^'
  + String.raw`async function (?<H>${E6_ID})\((?<P>${E6_ID}):string,(?<T>${E6_ID})=\d[\d_]*\):Promise<any>\{`
  + String.raw`const (?<R>${E6_ID})=await clientFetch\(\k<P>,\{cache:'no-store'\},\k<T>\);`
  + String.raw`const (?<J>${E6_ID})=await \k<R>\.json\(\)\.catch\(\(\)=>\(\{\}\)\);`
  + String.raw`return\{\.\.\.\k<J>,status:\k<R>\.status\};`
  + String.raw`\}$`);

/**
 * Shape W, part 3 — the wrapper ORs an HTTP failure into isError, once, with
 * nothing after it that could overwrite it. finops-cockpit-pane.tsx :100-112
 * (`readState`, claims :377 anomaliesQ, :416 breakdownQ, :479 budgetsQ):
 *   function readState(q: { isError: boolean; error: unknown; data: any; refetch: () => unknown }) {
 *     const status = typeof q.data?.status === 'number' ? q.data.status : null;
 *     const httpFailed = status !== null && status >= 400;
 *     return {
 *       isError: q.isError || httpFailed,
 *       error: q.isError ? q.error : httpFailed ? new Error(q.data?.error || `…HTTP ${status}.`) : null,
 *       refetch: q.refetch,
 *     };
 *   }
 */
export const E6_SHAPE_W_WRAPPER = new RegExp('^'
  + String.raw`function (?<W>${E6_ID})\((?<P>${E6_ID}):\{isError:boolean;error:unknown;data:any;refetch:\(\)=>unknown\}\)\{`
  + String.raw`const status=typeof \k<P>\.data\?\.status==='number'\?\k<P>\.data\.status:null;`
  + String.raw`const httpFailed=status!==null&&status>=400;`
  + String.raw`return\{isError:\k<P>\.isError\|\|httpFailed,`
  + String.raw`error:\k<P>\.isError\?\k<P>\.error:httpFailed\?new Error\(\k<P>\.data\?\.error\|\|${E6_MSG}\):null,`
  + String.raw`refetch:\k<P>\.refetch,?\};`
  + String.raw`\}$`);

/** The one import that binds clientFetch in all four real files. */
const E6_CLIENT_FETCH_IMPORT = /^import \{ clientFetch \} from '@\/lib\/client-fetch';[ \t]*\r?$/gm;

/**
 * Is every mention of `name` in the file's CODE a call of the binding — other
 * than the offsets in `allowed` (its one declaration or import)? A property
 * (`x.name`) is not the binding and is skipped. Anything else — a second
 * declaration, `name = …`, a parameter or destructuring that shadows it, a
 * `typeof name`, a spread — refuses, because the binding the shape was
 * matched against might not be the one that runs.
 */
function e6OnlyCalled(text, name, allowed) {
  const re = new RegExp(String.raw`(?<![\w$])${escapeRegExp(name)}(?![\w$])`, 'g');
  let m;
  while ((m = re.exec(text))) {
    if (allowed.has(m.index)) continue;
    let j = m.index - 1;
    while (j >= 0 && /\s/.test(text[j])) j--;
    if (text[j] === '.' && text[j - 1] !== '.') continue;
    if (/(?:^|[^\w$])(?:new|const|let|var|class|function|async)\s*\*?\s*$/.test(text.slice(Math.max(0, m.index - 16), m.index))) return false;
    let k = m.index + name.length;
    while (k < text.length && /\s/.test(text[k])) k++;
    if (text[k] !== '(') return false;
  }
  return true;
}

/** Is clientFetch bound by exactly the real import, and only ever called? */
function e6ClientFetchBound(ctx) {
  const { text, src } = ctx;
  const hits = [...src.matchAll(E6_CLIENT_FETCH_IMPORT)];
  if (hits.length !== 1) return false;
  const at = hits[0].index;
  const head = 'import { clientFetch } from';
  // In code, not inside a comment (blankNonCode blanks comments in `text`).
  if (text.slice(at, at + head.length) !== head) return false;
  return e6OnlyCalled(text, 'clientFetch', new Set([at + 'import { '.length]));
}

/**
 * The ORIGINAL text of the one top-level `function name(…) … { … }` in the
 * file (with its leading `async`, if any), or null. Exactly one declaration,
 * at the top level, and every other mention a call.
 */
function e6TopFunction(ctx, name) {
  const { text, src, pairs } = ctx;
  const re = new RegExp(String.raw`(?<![\w$.])function\s*\*?\s*${escapeRegExp(name)}(?![\w$])`, 'g');
  const hits = [...text.matchAll(re)];
  if (hits.length !== 1) return null;
  const at = hits[0].index;
  if (enclosing(pairs, at, 0, text.length).length) return null;
  const nameAt = at + hits[0][0].length - name.length;
  if (!e6OnlyCalled(text, name, new Set([nameAt]))) return null;
  let i = nameAt + name.length;
  while (i < text.length && /\s/.test(text[i])) i++;
  const params = pairs.find((x) => x.open === i && x.ch === '(');
  if (!params) return null;
  const open = text.indexOf('{', params.close);
  if (open < 0) return null;
  const body = pairs.find((x) => x.open === open && x.ch === '{');
  if (!body) return null;
  const lead = /async\s+$/.exec(text.slice(Math.max(0, at - 12), at));
  const start = lead ? at - lead[0].length : at;
  return src.slice(start, body.close + 1);
}

/** Shape L: the queryFn at `fn` is the real loud read, over the real clientFetch. */
function e6ShapeL(ctx, fn) {
  const m = E6_SHAPE_L.exec(e6Norm(ctx.src.slice(fn.lo, fn.hi)));
  if (!m || m.groups.R === m.groups.J) return false;
  return e6ClientFetchBound(ctx);
}

/** Shape W: `() => H(URL)` + the real getJson + the real readState as `wrapper`. */
function e6ShapeW(ctx, fn, wrapper) {
  const q = E6_SHAPE_W_QUERYFN.exec(e6Norm(ctx.src.slice(fn.lo, fn.hi)));
  if (!q) return false;
  const H = q.groups.H;
  if (H === wrapper || H === 'clientFetch' || wrapper === 'clientFetch') return false;
  const helper = e6TopFunction(ctx, H);
  const hm = helper && E6_SHAPE_W_HELPER.exec(e6Norm(helper));
  if (!hm || hm.groups.H !== H) return false;
  if (new Set([hm.groups.P, hm.groups.T, hm.groups.R, hm.groups.J]).size !== 4) return false;
  const w = e6TopFunction(ctx, wrapper);
  const wm = w && E6_SHAPE_W_WRAPPER.exec(e6Norm(w));
  if (!wm || wm.groups.W !== wrapper || ['status', 'httpFailed'].includes(wm.groups.P)) return false;
  return e6ClientFetchBound(ctx);
}

// ---------------------------------------------------------------------------
// E6 CACHE PROVENANCE (#4771 round 9, re-review 5910871985 A).
//
// Shape L / W prove what Q's OWN queryFn does. But `q.data` and `q.isError`
// are the react-query CACHE ENTRY for Q's key, and anything else that writes
// that entry — an optimistic `setQueryData`, a second `useQuery` on the same
// key with a swallowing queryFn — puts data on screen that Q's queryFn never
// produced, with `isError` false. E6 checks the file for both and refuses.
// ---------------------------------------------------------------------------

/**
 * Names that write a react-query cache entry other than through the query's
 * own queryFn. Matched against the ORIGINAL source — comments and strings
 * included — so `qc['setQueryData']` and an aliasing destructure refuse too;
 * a mention in a comment is a false alarm, never a false SAFE.
 */
const E6_CACHE_WRITERS = /(?<![\w$])(?:setQueryData|setQueriesData|fetchQuery|prefetchQuery|ensureQueryData|fetchInfiniteQuery|prefetchInfiniteQuery|useQueries|useSuspenseQuery|useSuspenseQueries|useInfiniteQuery|useSuspenseInfiniteQuery|usePrefetchQuery|usePrefetchInfiniteQuery)(?![\w$])/;

const E6_RQ_MODULE = /@tanstack\/react-query/g;
const E6_RQ_IMPORT = /^import\s*\{([^}]*)\}\s*from\s*'@tanstack\/react-query'\s*;?[ \t]*\r?$/gm;
const E6_RQ_NAMES = new Set(['useQuery', 'useMutation', 'useQueryClient']);

/**
 * #4836 — the POSITIVE rule that replaced the cache-writer refuse-list as E6's
 * first gate. A file passes only when react-query reaches it in the one way
 * that cannot write a cache entry behind Q's queryFn:
 *   1. `@tanstack/react-query` is named exactly once in the file, by one
 *      `import { … } from` whose names are all in {useQuery, useMutation,
 *      useQueryClient} with no `as` alias, no `type` marker, no default or
 *      namespace import (so no HydrationBoundary, QueryClient, useQueries,
 *      aliased `useQuery as useLite`, dehydrate, devtools or dynamic import);
 *   2. every `useQueryClient` mention after the import is a
 *      `const X = useQueryClient()` binding, and every other mention of X is
 *      `X.invalidateQueries(` (so no setQueryDefaults, setQueryData, getQueryCache,
 *      or hand-off of the client to a helper).
 * Matched on the ORIGINAL source: a mention in a comment is a false alarm,
 * never a false SAFE.
 */
function e6ReactQueryClean(src) {
  const mentions = src.match(E6_RQ_MODULE) || [];
  const imports = [...src.matchAll(E6_RQ_IMPORT)];
  if (mentions.length !== 1 || imports.length !== 1) return false;
  const names = imports[0][1].split(',').map((n) => n.trim()).filter(Boolean);
  if (names.length === 0 || !names.every((n) => E6_RQ_NAMES.has(n))) return false;
  const after = src.slice(imports[0].index + imports[0][0].length);
  const bindRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*useQueryClient\s*\(\s*\)/g;
  const binds = [...after.matchAll(bindRe)];
  if ((after.match(/(?<![\w$])useQueryClient(?![\w$])/g) || []).length !== binds.length) return false;
  for (const name of new Set(binds.map((b) => b[1]))) {
    const decls = new Set(binds.filter((b) => b[1] === name).map((b) => b.index + b[0].indexOf(name, 5)));
    const use = new RegExp(String.raw`(?<![\w$.])${name.replace(/\$/g, '\\$')}(?![\w$])`, 'g');
    let u;
    while ((u = use.exec(after))) {
      if (decls.has(u.index)) continue;
      if (!/^\s*\.\s*invalidateQueries\s*\(/.test(after.slice(u.index + name.length))) return false;
    }
  }
  return true;
}

/** Every `useQuery(…)` / `useQuery<T>(…)` CALL in the file, as its `( … )` span. */
function e6QueryCalls(ctx) {
  const { text, pairs } = ctx;
  const out = [];
  const re = /(?<![\w$])useQuery\b/g;
  let m;
  while ((m = re.exec(text))) {
    let i = m.index + m[0].length;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '<') {
      let d = 0;
      for (; i < text.length; i++) {
        if (text[i] === '<') d++;
        else if (text[i] === '>') { d--; if (d === 0) { i++; break; } }
      }
      while (i < text.length && /\s/.test(text[i])) i++;
    }
    if (text[i] !== '(') continue;
    const p = pairs.find((x) => x.open === i && x.ch === '(');
    if (p) out.push({ lo: p.open, hi: p.close });
  }
  return out;
}

/**
 * The `queryKey` of the options object that opens call `span`, as normalised
 * ORIGINAL source (so `['a']` and `['b']` differ — in `text` both strings are
 * blanked alike), or null when it cannot be read: no inline object, a spread
 * (it may carry a key that overrides the literal one), or a quoted or
 * shorthand key. Two `queryKey`s keep the last, as JavaScript does.
 */
function e6QueryKeyOf(ctx, span) {
  const { text, src, pairs } = ctx;
  let i = span.lo + 1;
  while (i < span.hi && /\s/.test(text[i])) i++;
  if (text[i] !== '{') return null;
  const obj = pairs.find((x) => x.open === i && x.ch === '{');
  if (!obj) return null;
  const bounds = [...depth0Ops(text, obj.open + 1, obj.close).filter((o) => o.op === ',').map((o) => o.at), obj.close];
  let segLo = obj.open + 1;
  let key = null;
  for (const b of bounds) {
    const seg = text.slice(segLo, b);
    if (/^\s*\.\.\./.test(seg)) return null;
    const mm = /^\s*queryKey\s*:/.exec(seg);
    if (mm) key = e6Norm(src.slice(segLo + mm[0].length, b));
    segLo = b + 1;
  }
  return key;
}

/**
 * Is Q's cache entry written ONLY by Q's queryFn, as far as this file shows?
 * No cache-writing call anywhere in the file, Q's key readable, and every
 * other `useQuery` call's key readable and textually different. A key built
 * from variables that coincide at runtime, and writers in OTHER files, are not
 * checked (guard header).
 */
function e6SoleCacheWriter(ctx, call) {
  if (!e6ReactQueryClean(ctx.src)) return false;
  // Defence in depth: a client that reaches the file by another route (a prop,
  // a module-level `queryClient`) still has to spell a writer's name.
  if (E6_CACHE_WRITERS.test(ctx.src)) return false;
  const own = e6QueryKeyOf(ctx, call);
  if (own === null) return false;
  for (const span of e6QueryCalls(ctx)) {
    if (span.lo === call.lo) continue;
    const k = e6QueryKeyOf(ctx, span);
    if (k === null || k === own) return false;
  }
  return true;
}

/**
 * The claim's DATA LINK to query `q`: every emptiness test on its render path
 * (a condition reading `.length` / `.size`) must read ONLY `q.data` or consts
 * derived purely from it, and there must be at least one.
 */
function dataLinked(q, conds, info) {
  const tests = conds.filter((c) => /\.\s*(?:length|size)\b/.test(c));
  if (tests.length === 0) return false;
  for (const c of tests) {
    let linked = false;
    for (const { id, at } of freeIdents(c)) {
      if (E6_IGNORABLE.has(id)) continue;
      if (id === q && readsDataAt(c, at, id)) { linked = true; continue; }
      if (info.derived.get(id) === q) { linked = true; continue; }
      return false;
    }
    if (!linked) return false;
  }
  return true;
}

/**
 * Does the claim's path require that `q` has SETTLED — `!q.isPending`,
 * `q.isSuccess` or `q.data`? `isLoading` is deliberately NOT enough: in
 * react-query v5 it is `isPending && isFetching`, so a paused (offline) query
 * is not loading, not errored, and has no data. Without a settled gate the
 * claim renders before any read returned (fixture 10).
 */
function querySettled(q, literals) {
  return literals.some((l) => !l.conditionalReturn && (
    (!l.polarity && new RegExp(`^${q}\\??\\.isPending$`).test(l.expr))
    || (l.polarity && new RegExp(`^${q}\\??\\.(?:isSuccess|data)$`).test(l.expr))));
}

/**
 * Is the claim somewhere E6 cannot follow: inside a `useMemo` / `useCallback`
 * body (its deps can omit isError and serve a stale verdict, fixture 6a), or
 * inside an arrow (fixture 6b) or a `function` expression (fixture 6c) whose
 * parameters rebind `q`?
 */
function claimOutOfReach(ctx, scope, claimIdx, q) {
  const { text, pairs } = ctx;
  for (const p of enclosing(pairs, claimIdx, scope.start, scope.end)) {
    const before = text.slice(Math.max(scope.start, p.open - 80), p.open);
    if (p.ch === '(' && /\b(?:useMemo|useCallback)\s*(?:<[^<>]*>)?\s*$/.test(before)) return true;
  }
  const shadow = new RegExp(`(?<![\\w$.])${q}(?![\\w$])`);
  const arrowRe = /=>/g;
  const hay = text.slice(scope.start, claimIdx);
  let m;
  while ((m = arrowRe.exec(hay))) {
    const at = scope.start + m.index;
    const owner = innermost(pairs, at);
    if (!owner || !(owner.open < claimIdx && owner.close > claimIdx)) continue;
    let j = at - 1;
    while (j > owner.open && /\s/.test(text[j])) j--;
    let params = '';
    if (text[j] === ')') {
      const pp = pairs.find((x) => x.close === j && x.ch === '(');
      if (pp) params = text.slice(pp.open + 1, pp.close);
    } else {
      const im = /([A-Za-z_$][\w$]*)$/.exec(text.slice(owner.open + 1, j + 1));
      if (im) params = im[1];
    }
    if (shadow.test(params)) return true;
  }
  // The same for a `function (…) { … }` expression enclosing the claim
  // (fixture 6c): its parameters rebind Q exactly as an arrow's do.
  const fnRe = /\bfunction\b\s*\*?\s*[\w$]*\s*(?:<[^<>]*>)?\s*\(/g;
  while ((m = fnRe.exec(hay))) {
    const open = scope.start + m.index + m[0].length - 1;
    const pp = pairs.find((x) => x.open === open && x.ch === '(');
    if (!pp) continue;
    let k = pp.close + 1;
    while (k < claimIdx && text[k] !== '{') k++;
    const b = pairs.find((x) => x.open === k && x.ch === '{');
    if (!b || !(b.open < claimIdx && b.close > claimIdx)) continue;
    if (shadow.test(text.slice(pp.open + 1, pp.close))) return true;
  }
  return false;
}

/**
 * E6 — a react-query read outcome required FALSE: `Q.isError` or `W(Q).isError`
 * on the not-errored side of the claim. Every condition is necessary; see the
 * header's EVIDENCE list.
 */
function queryErrorEvidence(info, literals, ctx) {
  for (const lit of literals) {
    if (lit.polarity || lit.conditionalReturn) continue;
    let q = null; let wrapper = null;
    if (lit.kind === 'query-error') { q = lit.root; wrapper = lit.wrapper; }
    else {
      const mm = /^([A-Za-z_$][\w$]*)\??\.isError$/.exec(lit.expr);
      if (!mm) continue;
      q = mm[1];
    }
    const call = info.queries.get(q);
    if (!call) continue;
    const fn = queryFnOf(ctx.text, ctx.pairs, call);
    if (!fn) continue;
    // The ALLOW-LIST: a bare `Q.isError` needs Shape L; `W(Q).isError` needs
    // Shape W. A wrapper over Shape L, or a bare isError over Shape W (whose
    // fetcher RESOLVES a non-2xx), is unguarded.
    const complete = wrapper ? e6ShapeW(ctx, fn, wrapper) : e6ShapeL(ctx, fn);
    if (!complete) continue;
    if (!e6SoleCacheWriter(ctx, call)) continue;
    if (!querySettled(q, literals)) continue;
    if (claimOutOfReach(ctx, ctx.scope, ctx.claimIdx, q)) continue;
    if (!dataLinked(q, ctx.conds, info)) continue;
    return { safe: true, why: `E6 !${lit.expr}` };
  }
  return { safe: false, why: null };
}

/**
 * Extra fix advice for a failing claim whose conditions read a react-query
 * `isError`, or '' for any other claim. E6 accepts only the two shapes lifted
 * from the six real sites, so an author who breaks one of them (or writes a
 * new one) is pointed at the sites to copy, not at the useState advice.
 */
export function e6FixAdvice(literals) {
  if (!(literals || []).some((l) => /\.isError$/.test(String(l)))) return '';
  return '    react-query: E6 accepts a useQuery claim only when its read is, token for token, one of two '
    + 'shapes (E6_SHAPE_L and E6_SHAPE_W_* in this script), each copied from real sites:\n'
    + '      Shape L, a queryFn that throws on a not-ok body, read as `!q.isError`: the `q` in '
    + 'prompt-registry-panel.tsx, search-quality-panel.tsx and token-budget-panel.tsx.\n'
    + '      Shape W, `() => getJson(URL)` over the getJson helper, read as `!readState(Q).isError`: '
    + 'anomaliesQ, breakdownQ and budgetsQ in finops-cockpit-pane.tsx.\n'
    + '    Match one exactly, import clientFetch from @/lib/client-fetch, and let only the query\'s own '
    + 'queryFn write its cache (no setQueryData, no second useQuery on its key). Any other shape is '
    + 'unguarded by design (#4771).\n';
}

// ===========================================================================
// 5. Required conditions for a claim to render, with polarity.
// ===========================================================================

/** Strip one layer of wrapping parentheses. */
function unwrap(t) {
  let s = t.trim();
  for (;;) {
    if (s.length < 2 || s[0] !== '(') return s;
    const inner = bracketPairs(s).find((p) => p.open === 0);
    if (!inner || inner.close !== s.length - 1) return s;
    s = s.slice(1, -1).trim();
  }
}

/** Split `t` on a depth-0 binary operator (`&&` / `||`). */
function splitTop(t, op) {
  const parts = [];
  let depth = 0; let last = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; continue; }
    if (depth === 0 && c === op[0] && t[i + 1] === op[1]) {
      parts.push(t.slice(last, i)); last = i + 2; i++;
    }
  }
  parts.push(t.slice(last));
  return parts;
}

/**
 * Decompose a condition into the literals it forces, given the polarity the
 * condition itself must hold at.
 *
 *   polarity true : `A && B` forces both A and B
 *   polarity false: `A || B` forces neither A nor B
 *   `!X`          : flips
 *
 * A conjunction under a FALSE requirement forces nothing (¬(A∧B) says only that
 * one of them is false), and that asymmetry is exactly what caught the
 * /catalog/domains defect: the empty grid lived in the alternate of
 * `loading && !error ? … : …`, so `!error` forced nothing at all.
 */
function literalsOf(cond, polarity, out = []) {
  const t = unwrap(cond);
  if (!t) return out;
  const parts = splitTop(t, polarity ? '&&' : '||');
  if (parts.length > 1) {
    for (const p of parts) literalsOf(p, polarity, out);
    return out;
  }
  // A mixed expression we cannot decompose at this polarity.
  if (splitTop(t, polarity ? '||' : '&&').length > 1) return out;
  if (t[0] === '!' && t[1] !== '=') return literalsOf(t.slice(1), !polarity, out);

  let mm = /^([A-Za-z_$][\w$.?[\]]*?)\s*(===|!==|==|!=)\s*(null|undefined)$/.exec(t);
  if (mm) {
    const truthy = mm[2] === '!==' || mm[2] === '!=' ? polarity : !polarity;
    out.push({ expr: mm[1], root: rootOf(mm[1]), polarity: truthy });
    return out;
  }
  mm = /^Array\.isArray\s*\(\s*([A-Za-z_$][\w$.?[\]]*)\s*\)$/.exec(t);
  if (mm) { out.push({ expr: mm[1], root: rootOf(mm[1]), polarity }); return out; }

  // `W(Q).isError` — a same-file wrapper over a useQuery result. Tagged so the
  // useState rules (E1/E2/E4) never read it: only E6 may, and only after it has
  // proved W, Q and the data link (see queryErrorEvidence()).
  mm = /^([A-Za-z_$][\w$]*)\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\??\.\s*isError$/.exec(t);
  if (mm) {
    out.push({ expr: t.replace(/\s+/g, ''), root: mm[2], wrapper: mm[1], kind: 'query-error', polarity });
    return out;
  }

  // A bare identifier or member chain used for its truthiness.
  if (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(t)) {
    out.push({ expr: t, root: rootOf(t), polarity });
  }
  return out;
}

const rootOf = (expr) => (/^([A-Za-z_$][\w$]*)/.exec(expr) ?? [])[1] ?? null;

/**
 * Every literal that must hold for the claim at `claimIdx` to render.
 * Returns null when the structure could not be resolved (-> UNKNOWN).
 *
 * `conds`, when given, receives the RAW text of every condition on the claim's
 * render path (ternary tests, `&&` operands, earlier `||` disjuncts, dominating
 * early returns). E6 reads it to find the claim's emptiness test, which
 * `literalsOf` cannot represent (`(q.data?.rows || []).length` is not a literal).
 */
export function requiredLiterals(text, pairs, scope, claimIdx, conds = null) {
  const spans = enclosing(pairs, claimIdx, scope.start, scope.end);
  const out = [];
  let resolved = false;

  const regions = [
    ...spans.map((s) => ({ lo: s.open + 1, hi: s.close })),
  ];
  // The scope body itself, so a claim returned directly is still considered.
  regions.unshift({ lo: scope.start, hi: scope.end });

  for (const r of regions) {
    if (claimIdx <= r.lo || claimIdx >= r.hi) continue;
    const ops = depth0Ops(text, r.lo, r.hi);
    // Restrict to the statement/element the claim lives in.
    let lo = r.lo; let hi = r.hi;
    for (const o of ops) {
      if (o.op !== ',' && o.op !== ';') continue;
      if (o.at < claimIdx) lo = Math.max(lo, o.at + 1);
      else hi = Math.min(hi, o.at);
    }
    resolved = true;
    collectFrom(text, lo, hi, claimIdx, out, conds);
  }

  // `if (COND) return …;` earlier in the SAME body dominates the claim.
  const ifRe = /\bif\s*\(/g;
  const hay = text.slice(scope.start, scope.end);
  let m;
  while ((m = ifRe.exec(hay))) {
    const at = scope.start + m.index;
    if (at >= claimIdx) break;
    const openIdx = scope.start + m.index + m[0].length - 1;
    const p = pairs.find((x) => x.open === openIdx);
    if (!p) continue;
    const owner = innermost(pairs, at);
    // The `if` must sit in a block that ALSO encloses the claim — i.e. the same
    // function body — so that returning from it really does skip the claim.
    // Comparing against the claim's own innermost span instead would demand the
    // `if` live inside the JSX expression container, which no early return does.
    if (!owner || !(owner.open < claimIdx && owner.close > claimIdx)) continue;
    const rest = text.slice(p.close + 1, Math.min(p.close + 400, scope.end));
    if (!/^\s*(?:\{[^{}]*)?return\b/.test(rest)) continue;
    // The claim may BE the returned value: `if (err) return <EmptyState …/>`.
    // Then COND is required TRUE for the claim to render (#4800). Reading it as a
    // dominating early exit (required FALSE, below) was the old misreading: it
    // let `if (q.isError) return <EmptyState/>` pass as proof the read did NOT
    // fail. Here the literals carry their true polarity.
    const cond = text.slice(p.open + 1, p.close);
    const inConsequent = claimIdx > p.close && claimIdx < consequentEnd(text, pairs, p.close + 1, scope.end);
    if (inConsequent) {
      literalsOf(cond, true, out);
      continue;
    }
    // `if (COND) { if (x) return …; }` returns only SOMETIMES, so it does not
    // dominate the claim (fixture 5d). The existing E1/E2/E4 reading of it is
    // unchanged (pre-existing, tracked on #4800); E6 refuses literals flagged here.
    if (!/^\s*(?:\{\s*)?return\b/.test(rest)) {
      const partial = literalsOf(cond, false, []);
      for (const l of partial) out.push({ ...l, conditionalReturn: true });
      continue;
    }
    literalsOf(cond, false, out);
    if (conds) conds.push(cond);
  }

  return resolved ? out : null;
}

/** End offset of the statement / block that starts at or after `from`. */
function consequentEnd(text, pairs, from, hi) {
  let i = from;
  while (i < hi && /\s/.test(text[i])) i++;
  if (text[i] === '{') {
    const b = pairs.find((x) => x.open === i);
    return b ? b.close : hi;
  }
  let depth = 0;
  for (; i < hi; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) return i; depth--; }
    else if (c === ';' && depth === 0) return i;
  }
  return hi;
}

/** Walk `&&` / `?:` structure inside [lo,hi) and record what the claim needs. */
function collectFrom(text, lo, hi, claimIdx, out, conds = null) {
  const need = (cond, polarity) => {
    literalsOf(cond, polarity, out);
    // E6's data link reads `conds` as expressions. The statement keyword of an
    // unparenthesised `return c.length === 0 ? <EmptyState/> : …` is not part
    // of the test; left in, it is a free identifier that refuses an honest
    // claim over its formatting (fixture R-S1b). Only `conds` is stripped: the
    // literals feed E1/E2/E4 too, and changing them is out of scope here.
    if (conds) conds.push(cond.replace(/^\s*return\b/, ''));
  };
  const ops = depth0Ops(text, lo, hi).filter((o) => o.op === '&&' || o.op === '||' || o.op === '?' || o.op === ':');
  if (ops.length === 0) return;

  // Ternary first (lowest precedence of the three).
  const q = ops.find((o) => o.op === '?');
  if (q) {
    let level = 0; let colon = -1;
    for (const o of ops) {
      if (o.at < q.at) continue;
      if (o.op === '?') level++;
      else if (o.op === ':') { level--; if (level === 0) { colon = o.at; break; } }
    }
    if (colon >= 0) {
      if (claimIdx < q.at) { collectFrom(text, lo, q.at, claimIdx, out, conds); return; }
      const cond = text.slice(lo, q.at);
      if (claimIdx > q.at && claimIdx < colon) {
        need(cond, true);
        collectFrom(text, q.at + 1, colon, claimIdx, out, conds);
      } else if (claimIdx > colon) {
        need(cond, false);
        collectFrom(text, colon + 1, hi, claimIdx, out, conds);
      }
      return;
    }
  }

  // `||` binds looser than `&&`: find the claim's disjunct.
  const ors = ops.filter((o) => o.op === '||');
  if (ors.length) {
    let dLo = lo; let dHi = hi;
    for (const o of ors) {
      if (o.at < claimIdx) dLo = Math.max(dLo, o.at + 2);
      else dHi = Math.min(dHi, o.at);
    }
    // Earlier disjuncts must have been falsy for this one to be evaluated.
    let prev = lo;
    for (const o of ors) {
      if (o.at >= claimIdx) break;
      need(text.slice(prev, o.at), false);
      prev = o.at + 2;
    }
    collectFrom(text, dLo, dHi, claimIdx, out, conds);
    return;
  }

  // `A && B && claim` — every operand before the claim must be truthy.
  let prev = lo;
  for (const o of ops) {
    if (o.op !== '&&') continue;
    if (o.at >= claimIdx) break;
    need(text.slice(prev, o.at), true);
    prev = o.at + 2;
  }
}

// ===========================================================================
// 6. Verdict.
// ===========================================================================

/**
 * Is any required literal EVIDENCE THAT THE READ SUCCEEDED?
 *
 * A "loaded" boolean is deliberately NOT evidence, and that is a measured
 * decision, not an oversight. `check-loaded-flag-honesty.mjs` exists precisely
 * because a `finally` can promote a FAILED read to loaded, and this analyser
 * cannot tell which of a component's several reads a given flag attests to —
 * `isAdmin` in skills-studio and `configured` in ml-experiment-editor both
 * qualified as "set true only on success" while saying nothing about the read
 * behind the empty claim. Admitting them made exactly 2 of 103 safe verdicts
 * safe for a reason that would not survive review, so the rule was removed and
 * both surfaces are baselined instead.
 */
function verdictFor(info, literals, ctx = null) {
  for (const lit of literals) {
    const root = lit.root;
    // A wrapped query outcome is E6's alone (below); the useState rules must
    // never read it, whatever its root happens to be named.
    if (lit.kind === 'query-error') continue;
    if (!root || !info.states.has(root)) continue;
    const isMemberChain = lit.expr !== root;
    // E1 / E5 — a nullish sentinel required truthy proves the read returned.
    if (lit.polarity && !isMemberChain && info.loadSentinels.has(root)) return { safe: true, why: `E1 ${lit.expr}` };
    // E2 — an error signal required falsy proves no failure was recorded.
    if (!lit.polarity && !isMemberChain && info.errorSignals.has(root)) return { safe: true, why: `E2 !${lit.expr}` };
    // E4 — a nested field of the read payload required truthy. A failed read
    // cannot populate `resp?.ok` / `state.data?.ok` / `qResult.ok`.
    if (lit.polarity && isMemberChain && !/\.length$/.test(lit.expr)
        && (info.writtenOnFailure.has(root) || info.states.get(root).init === 'nullish')) {
      return { safe: true, why: `E4 ${lit.expr}` };
    }
  }
  // E6 runs only after E1/E2/E4 have all declined, so no existing verdict or
  // reason can change because it exists.
  if (ctx && info.queries && info.queries.size) return queryErrorEvidence(info, literals, ctx);
  return { safe: false, why: null };
}

/**
 * #4928 — is the claim a FEATURE GATE rather than a data claim? True only when
 * its sole render condition is `!X` (X required falsy, nothing else) and X is
 * a value this component takes from configuration, not from a read:
 *   - `const X = useRuntimeFlag(…)`, or
 *   - the `enabled:` option of one of the component's own `useQuery` calls,
 *     where X is not a `useState` variable.
 * `!X && more`, `X`, and `!other` (any other identifier) stay judged. The
 * early return that reaches the claim may be `if (!X) return <Claim/>` or the
 * dominating `if (X) return …; <Claim/>`: both render the claim only when the
 * flag is off.
 */
function isFeatureGate(text, scope, info, literals) {
  if (literals.length !== 1) return false;
  const [lit] = literals;
  if (lit.polarity || lit.conditionalReturn || lit.kind || !lit.root || lit.expr !== lit.root) return false;
  const x = lit.root;
  if (info.states.has(x)) return false;
  const body = text.slice(scope.start, scope.end);
  const id = x.replace(/\$/g, '\\$');
  if (new RegExp(String.raw`\bconst\s+${id}\s*=\s*useRuntimeFlag\s*\(`).test(body)) return true;
  // KNOWN LIMIT: the `enabled:` match is textual inside the component; it does
  // not check that the object it sits in is a `useQuery` options object.
  return new RegExp(String.raw`\benabled\s*:\s*${id}\s*(?=[,}\n])`).test(body)
    || (x === 'enabled' && /[{,]\s*enabled\s*(?=[,}])/.test(body));
}

// ===========================================================================
// 7. The pass.
// ===========================================================================

const CLAIM_RE = new RegExp(`<(${CLAIM_TAGS.join('|')})\\b`, 'g');

/**
 * Judge one source text. Returns { claims: [...], scopesWithRead, skipped }.
 * `path` is informational only — nothing about the verdict depends on it.
 */
export function judgeSource(src, path = '<memory>') {
  const text = blankNonCode(src);
  const pairs = bracketPairs(text);
  const scopes = componentScopes(text);
  const claims = [];
  let noReadClaims = 0;
  let featureGates = 0;

  // The analyser lost sync somewhere in this file. Every claim in it is
  // UNKNOWN — not "fine". See balanced().
  const parseOk = balanced(text);

  // Facts about every top-level declaration, so a component that delegates its
  // read to a same-file helper is still judged (and so the helper's own failure
  // branches count as writing the state the component sets from it).
  const helpers = new Map();
  for (const s of scopes) {
    const body = text.slice(s.start, s.end);
    helpers.set(s.name, {
      start: s.start,
      end: s.end,
      hasFetch: /\b(?:clientFetch|fetch)\s*\(/.test(body),
      hasFailure: /\bcatch\b/.test(body) || /\.\s*catch\s*\(/.test(body)
        || /\bif\s*\([^)]*!\s*[A-Za-z_$][\w$.?]*\.\s*ok\b/.test(body),
    });
  }
  const scopeCache = new Map();
  const infoFor = (s) => {
    if (!scopeCache.has(s.name + s.start)) scopeCache.set(s.name + s.start, analyseScope(text, s, pairs, helpers));
    return scopeCache.get(s.name + s.start);
  };

  CLAIM_RE.lastIndex = 0;
  let m;
  while ((m = CLAIM_RE.exec(text))) {
    const at = m.index;
    const line = src.slice(0, at).split('\n').length;
    if (!parseOk) {
      claims.push({
        path, scope: '?', line, tag: m[1], verdict: 'unknown',
        why: 'file did not bracket-balance after blanking — the analyser could not parse it',
      });
      continue;
    }
    const scope = scopes.find((s) => at >= s.start && at < s.end) ?? scopes[scopes.length - 1];
    const info = infoFor(scope);
    if (!info.hasRead) { noReadClaims++; continue; }
    // A component that reads but holds NO useState of its own keeps the read's
    // outcome somewhere this analyser cannot see (a ref, a context, a custom
    // hook). That is unknown, and unknown is not safe.
    if (info.states.size === 0 || scope.name === '<file>') {
      claims.push({
        path, scope: scope.name, line, tag: m[1], verdict: 'unknown',
        why: info.states.size === 0
          ? 'component reads but declares no useState — the read outcome is held somewhere this analyser cannot follow'
          : 'no top-level declaration found, so the claim could not be scoped to a component',
      });
      continue;
    }
    const conds = [];
    const literals = requiredLiterals(text, pairs, scope, at, conds);
    if (literals === null) {
      claims.push({ path, scope: scope.name, line, tag: m[1], verdict: 'unknown', why: 'unresolvable render structure' });
      continue;
    }
    // #4928: a feature-flag-off EmptyState asserts no data emptiness, so it is
    // not a read-success claim. Counted and reported, never silently dropped.
    if (isFeatureGate(text, scope, info, literals)) { featureGates++; continue; }
    const v = verdictFor(info, literals, { text, src, pairs, helpers, conds, scope, claimIdx: at });
    claims.push({
      path,
      scope: scope.name,
      line,
      tag: m[1],
      verdict: v.safe ? 'safe' : 'unguarded',
      why: v.why,
      literals: literals.map((l) => `${l.polarity ? '' : '!'}${l.expr}`),
    });
  }
  return { claims, noReadClaims, featureGates, parseOk };
}

// ===========================================================================
// 8. Embedded controls — a known-true fixture set, run on EVERY invocation.
//
// Every fixture is a REAL shape measured in this repo, with its expected
// verdict AND the expected reason. Asserting the reason matters: a drifted
// analyser can land on the right verdict for the wrong cause, and that is a
// guard that has stopped watching without saying so.
//
// The set is deliberately two-sided. Fixtures that must be UNGUARDED stop the
// analyser going blind; fixtures that must be SAFE stop it going noisy (and a
// noisy rule gets weakened until it passes, which is how a gate ends up
// measuring nothing). The ADOPTER fixture is the anti-blindness proof for
// #3281 specifically: it fails the build if adopting the fix ever stops the
// analyser judging NEW defects in the same file.
// ===========================================================================

const CONTROL_DEFECT = `'use client';
import { useCallback, useEffect, useState } from 'react';
import { clientFetch } from '@/lib/client-fetch';
import { GuidedEmptyState } from '@/lib/components/shared/guided-empty-state';

export default function DomainsPage() {
  const [domains, setDomains] = useState<Domain[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await clientFetch('/api/admin/domains');
      const j = await r.json();
      if (!j.ok) { setError(j.error || 'failed'); return; }
      setDomains(j.domains || []);
    } catch (e: any) { setError(e?.message || String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  return (
    <div>
      {error && <MessageBar intent="error">{error}</MessageBar>}
      {loading && !error ? (
        <Spinner label="Loading domains…" />
      ) : domains.length === 0 ? (
        <GuidedEmptyState title="Organize the estate into domains" />
      ) : (
        <Table rows={domains} />
      )}
    </div>
  );
}
`;

const CONTROL_FIXED = CONTROL_DEFECT
  .replace('useState<Domain[]>([])', 'useState<Domain[] | null>(null)')
  .replace('domains.length === 0 ?', 'domains && domains.length === 0 ?')
  .replace('<Table rows={domains} />', '<Table rows={domains || []} />');

const CONTROL_ADOPTER = CONTROL_FIXED.replace(
  '      {error && <MessageBar intent="error">{error}</MessageBar>}',
  '      {error && <MessageBar intent="error">{error}</MessageBar>}\n'
  + '      {recent.length === 0 && <EmptyState title="No recent activity" />}',
).replace(
  '  const [loading, setLoading] = useState(true);',
  '  const [loading, setLoading] = useState(true);\n  const [recent, setRecent] = useState<Row[]>([]);',
);

/**
 * POLARITY. The empty claim sits in the ALTERNATE of a conjunction that
 * mentions the error state. `¬(error ∧ ready)` does NOT imply `¬error`, so this
 * claim still renders after a failure and must be UNGUARDED.
 *
 * This fixture exists because the first control set MISSED a real drift: making
 * `literalsOf` decompose a false-required condition on `&&` instead of `||`
 * turns `error && ready ? … : claim` into "error is false" and reports the
 * defect as safe. The old DEFECT fixture kept passing through that mutation.
 */
const CONTROL_POLARITY = `'use client';
import { useEffect, useState } from 'react';
import { clientFetch } from '@/lib/client-fetch';

export default function RunsPanel() {
  const [rows, setRows] = useState<Row[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    clientFetch('/api/runs').then((r) => r.json()).then((j) => { setRows(j.rows || []); setReady(true); })
      .catch((e) => setError(e?.message || String(e)));
  }, []);
  return (
    <div>
      {error && ready ? (
        <MessageBar intent="error">{error}</MessageBar>
      ) : rows.length === 0 ? (
        <EmptyState title="No runs" body="Nothing has run yet." />
      ) : (
        <Table rows={rows} />
      )}
    </div>
  );
}
`;

/**
 * COERCION. The nullish sentinel is present and required (`rows !== null &&`),
 * but the failure handler writes `[]` into it — so the sentinel proves nothing
 * and the claim is UNGUARDED. This is items-by-type-pane.tsx, verbatim in
 * shape: `.catch(() => setItems([]))` under `{items !== null && items.length
 * === 0 && <EmptyState title="No items yet" …>}`.
 *
 * It pins the failure-path write tracking. An analyser that only looked at the
 * `useState` initialiser would call this SAFE via E1 — which is exactly the
 * "looks correct, is not" case no textual rule can separate.
 */
const CONTROL_COERCION = `'use client';
import { useEffect, useState } from 'react';
import { clientFetch } from '@/lib/client-fetch';

export function ItemsByTypePane() {
  const [items, setItems] = useState<OwnedItem[] | null>(null);
  useEffect(() => {
    clientFetch('/api/items/by-type').then((r) => r.json())
      .then((d) => setItems(Array.isArray(d?.items) ? d.items : []))
      .catch(() => setItems([]));
  }, []);
  return (
    <div>
      {items === null && <Spinner label="Loading items…" />}
      {items !== null && items.length === 0 && (
        <EmptyState title="No items yet" body="Create your first one." />
      )}
    </div>
  );
}
`;

/**
 * PAYLOAD. The read is delegated to a same-file helper whose failure branches
 * return `{ data: null, error }`, and the claim requires `state.data?.ok`. A
 * failed read cannot populate that field, so this is SAFE via E4. This is
 * dlp-panel.tsx's shape, and it pins the same-file helper resolution — without
 * it these five sections drop out of the judged population entirely while the
 * guard still prints OK.
 */
const CONTROL_PAYLOAD = `'use client';
import { useCallback, useEffect, useState } from 'react';

async function fetchJson<T>(url: string): Promise<ApiState<T>> {
  try {
    const r = await fetch(url);
    const j = await r.json();
    if (!r.ok) return { loading: false, data: null, error: j?.error || 'HTTP ' };
    return { loading: false, data: j as T };
  } catch (e: any) { return { loading: false, data: null, error: e?.message || String(e) }; }
}

export function PoliciesSection() {
  const [state, setState] = useState<ApiState<PoliciesPayload>>(emptyState());
  const load = useCallback(async () => {
    setState({ loading: true, data: null });
    setState(await fetchJson<PoliciesPayload>('/api/admin/security/dlp/policies'));
  }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <div>
      {state.error && <MessageBar intent="error">{state.error}</MessageBar>}
      {state.data?.ok && (state.data.policies || []).length === 0 && (
        <EmptyState title="No DLP policies" body="None are configured for this tenant." />
      )}
    </div>
  );
}
`;

/**
 * QUERY. finops-cockpit-pane.tsx's shape: the read is a react-query whose
 * fetcher RESOLVES on a non-2xx (so `breakdownQ.isError` alone stays false
 * through a 504), and a same-file wrapper folds the HTTP status back into
 * `isError`. The claim sits on the not-errored side of `readState(breakdownQ)`
 * and its emptiness test reads breakdownQ's own data. SAFE via E6 Shape W:
 * getJson and readState are the cockpit's real ones, token for token, so this
 * control goes red the moment the allow-list stops matching the real site.
 */
const CONTROL_QUERY = `'use client';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { clientFetch } from '@/lib/client-fetch';

async function getJson(url: string, timeout = 90_000): Promise<any> {
  const res = await clientFetch(url, { cache: 'no-store' }, timeout);
  const json = await res.json().catch(() => ({}));
  return { ...json, status: res.status };
}

function readState(q: { isError: boolean; error: unknown; data: any; refetch: () => unknown }) {
  const status = typeof q.data?.status === 'number' ? q.data.status : null;
  const httpFailed = status !== null && status >= 400;
  return {
    isError: q.isError || httpFailed,
    error: q.isError
      ? q.error
      : httpFailed
        ? new Error(q.data?.error || \`Cost Management returned HTTP \${status}.\`)
        : null,
    refetch: q.refetch,
  };
}

export function BreakdownPane() {
  const [dimension, setDimension] = useState('service');
  const breakdownQ = useQuery({ queryKey: ['b', dimension], queryFn: () => getJson('/api/b') });
  const budgetsQ = useQuery({ queryKey: ['u'], queryFn: () => getJson('/api/u') });
  return (
    <div>
      {breakdownQ.isPending ? <Spinner /> :
        readState(breakdownQ).isError ? null :
        (breakdownQ.data?.rows || []).length ? <Chart rows={breakdownQ.data.rows} /> : (
          <EmptyState title="No breakdown data" />
        )}
    </div>
  );
}
`;

/**
 * QUERY_SWAP. The QUERY control with ONE change: the emptiness test reads a
 * DIFFERENT query's data. `readState(breakdownQ)` succeeding says nothing about
 * budgetsQ, so the claim is UNGUARDED. This is the data-link half of E6; without
 * it, any isError anywhere above a claim would launder it.
 */
const CONTROL_QUERY_SWAP = CONTROL_QUERY.replace(
  '(breakdownQ.data?.rows || []).length ?',
  '(budgetsQ.data?.rows || []).length ?',
);

/**
 * QUERY_BARE. The QUERY control gated on a BARE `breakdownQ.isError` instead of
 * the fold. `getJson` RESOLVES on a 504, so that isError stays false through a
 * failed read: UNGUARDED. This pins E6's completeness condition on every run —
 * without it, trusting a bare isError (or missing a swallowing catch) left the
 * guard exiting 0 and only the unit tests noticed (#4771 round 6, finding 8).
 */
const CONTROL_QUERY_BARE = CONTROL_QUERY.replace(
  'readState(breakdownQ).isError ? null :',
  'breakdownQ.isError ? null :',
);

/**
 * Each row: [name, source, expected verdicts in order, why-prefix per claim,
 * what a failure of this row means].
 */
const CONTROLS = [
  ['DEFECT', CONTROL_DEFECT, ['unguarded'], [null],
    'The analyser can no longer see the original /catalog/domains defect (#3281), so a clean report from it would mean nothing.'],
  ['FIXED', CONTROL_FIXED, ['safe'], ['E1'],
    'The analyser no longer recognises the shipped fix, so every corrected surface would be reported as a violation — and a rule that cries wolf gets weakened until it passes.'],
  ['ADOPTER', CONTROL_ADOPTER, ['unguarded', 'safe'], [null, 'E1'],
    'ANTI-BLINDNESS: adopting the fix has stopped the analyser judging NEW defects in the same file. That is exactly how the previous attempt at this rule went quiet (csa_loom_guard_keyed_to_the_unsafe_pattern).'],
  ['POLARITY', CONTROL_POLARITY, ['unguarded'], [null],
    'A condition mentioning the error state in a NEGATIVE position is being read as evidence. `¬(error ∧ ready)` does not imply `¬error`, and this is the shape the live /catalog/domains bug had.'],
  ['COERCION', CONTROL_COERCION, ['unguarded'], [null],
    'A failure handler that writes an EMPTY value into the data state is no longer tracked, so a nullish sentinel it destroys is being accepted as proof the read succeeded.'],
  ['PAYLOAD', CONTROL_PAYLOAD, ['safe'], ['E4'],
    'A read delegated to a same-file helper is no longer resolved. Those components silently leave the judged population while the guard keeps printing OK.'],
  ['QUERY', CONTROL_QUERY, ['safe'], ['E6'],
    'A react-query read gated on its folded outcome is no longer recognised, so every correctly-gated useQuery surface reads as a violation again.'],
  ['QUERY_SWAP', CONTROL_QUERY_SWAP, ['unguarded'], [null],
    'E6 has lost its data link: a claim whose emptiness comes from one query is being accepted on ANOTHER query\'s success.'],
  ['QUERY_BARE', CONTROL_QUERY_BARE, ['unguarded'], [null],
    'E6 has lost its completeness check: a bare isError over a fetcher that RESOLVES on a 504 is being accepted as proof the read succeeded.'],
];

function runControls() {
  const problems = [];
  for (const [name, src, wantVerdicts, wantWhy, meaning] of CONTROLS) {
    const got = judgeSource(src, `<control:${name.toLowerCase()}>`)
      .claims.sort((a, b) => a.line - b.line);
    const desc = got.map((c) => `${c.verdict}${c.why ? `(${c.why})` : ''}@${c.line}`).join(', ') || 'no claims judged at all';
    if (got.length !== wantVerdicts.length) {
      problems.push(`${name} control: expected ${wantVerdicts.length} judged claim(s), got ${got.length} — ${desc}. ${meaning}`);
      continue;
    }
    for (let i = 0; i < got.length; i++) {
      if (got[i].verdict !== wantVerdicts[i]) {
        problems.push(`${name} control: claim ${i + 1} expected ${wantVerdicts[i]}, got ${got[i].verdict} — ${desc}. ${meaning}`);
      } else if (wantWhy[i] && !String(got[i].why ?? '').startsWith(wantWhy[i])) {
        problems.push(
          `${name} control: claim ${i + 1} is ${got[i].verdict}, but for the WRONG reason — expected `
          + `${wantWhy[i]}, got ${got[i].why ?? 'none'} (${desc}). A verdict reached by a different `
          + `route is a verdict that will diverge on the next real file. ${meaning}`,
        );
      }
    }
  }
  return problems;
}


// ===========================================================================
// 9. CLI
// ===========================================================================

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (['node_modules', '.next', '__tests__', 'e2e'].includes(entry)) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (p.endsWith('.tsx')) out.push(p);
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const REPORT = argv.includes('--report');
  const WRITE_BASELINE = argv.includes('--write-baseline');
  const SELF_TEST = argv.includes('--self-test');

  const controlProblems = runControls();
  if (controlProblems.length) {
    console.error('\ncheck-empty-claim-read-evidence: EMBEDDED CONTROL FAILED\n');
    for (const p of controlProblems) console.error(`  ${p}\n`);
    console.error(
      '  The controls run on every invocation precisely so that a drifted analyser\n'
      + '  cannot present itself as a clean codebase. Refusing to report on the repo.\n',
    );
    process.exit(2);
  }
  if (SELF_TEST) {
    console.log(`check-empty-claim-read-evidence: embedded controls PASS (${CONTROLS.length} fixtures: ${CONTROLS.map((c) => c[0]).join(', ')} — verdict AND reason)`);
    if (!REPORT) return;
  }

  const files = SCAN_ROOTS.flatMap((r) => walk(r));
  const claims = [];
  let noReadClaims = 0;
  let featureGates = 0;
  let filesWithClaims = 0;

  for (const f of files) {
    const path = rel(f);
    if (CLAIM_DEFINITION_FILES.has(path)) continue;
    const src = readFileSync(f, 'utf8');
    if (!CLAIM_TAGS.some((t) => src.includes(`<${t}`))) continue;
    filesWithClaims++;
    const r = judgeSource(src, path);
    claims.push(...r.claims);
    noReadClaims += r.noReadClaims;
    featureGates += r.featureGates;
  }

  const unguarded = claims.filter((c) => c.verdict === 'unguarded');
  const unknown = claims.filter((c) => c.verdict === 'unknown');
  const safe = claims.filter((c) => c.verdict === 'safe');

  const observed = new Map();
  for (const c of [...unguarded, ...unknown]) {
    const k = `${c.path}#${c.verdict}`;
    observed.set(k, (observed.get(k) || 0) + 1);
  }

  if (WRITE_BASELINE) {
    const known = {};
    for (const k of [...observed.keys()].sort()) known[k] = observed.get(k);
    process.stdout.write(`${JSON.stringify({
      note: 'Per-file ratchet for check-empty-claim-read-evidence.mjs (#3281). '
        + 'Counts may only SHRINK; a file absent from this map must be at ZERO. '
        + 'Delete an entry when the last claim in that file is fixed.',
      generated: new Date().toISOString().slice(0, 10),
      known,
    }, null, 2)}\n`);
    return;
  }

  if (REPORT) {
    console.log('== check-empty-claim-read-evidence census ==');
    console.log(`files scanned (.tsx under lib/ + app/) : ${files.length}`);
    console.log(`files rendering an EmptyState family    : ${filesWithClaims}`);
    console.log(`claims JUDGED (component has a read)    : ${claims.length}`);
    console.log(`  safe                                  : ${safe.length}`);
    console.log(`  unguarded                             : ${unguarded.length}`);
    console.log(`  unknown (structure unresolvable)      : ${unknown.length}`);
    console.log(`claims UNJUDGED (no read in component)  : ${noReadClaims}`);
    console.log(`claims SKIPPED  (feature gate, #4928)   : ${featureGates}`);
    const byFile = new Map();
    for (const c of unguarded) byFile.set(c.path, (byFile.get(c.path) || 0) + 1);
    console.log(`\ntop unguarded files:`);
    for (const [p, n] of [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
      console.log(`  ${n}  ${p}`);
    }
    if (argv.includes('--verbose')) {
      for (const c of claims) {
        console.log(`${c.verdict}\t${c.path}:${c.line}\t${c.scope}\t${c.why ?? ''}\t[${(c.literals || []).join(' ')}]`);
      }
    }
    return;
  }

  let baseline;
  try {
    baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  } catch {
    console.error(`check-empty-claim-read-evidence: baseline missing/unreadable at ${rel(BASELINE_PATH)}.`);
    process.exit(2);
  }

  const failures = [];
  for (const [key, count] of observed) {
    const allowed = baseline.known?.[key] ?? 0;
    if (count > allowed) {
      const [file, verdict] = key.split('#');
      failures.push({ key, count, allowed, sample: claims.find((c) => c.path === file && c.verdict === verdict) });
    }
  }
  const stale = Object.keys(baseline.known || {}).filter((k) => !observed.has(k));

  if (failures.length || stale.length) {
    console.error('\ncheck-empty-claim-read-evidence: FAILED\n');
    console.error('An empty-state claim must be gated on evidence that the READ SUCCEEDED.\n');
    for (const f of failures) {
      console.error(`  ${f.key}: ${f.count} claim(s), baseline allows ${f.allowed}`);
      if (f.sample) {
        console.error(`    first at ${f.sample.path}:${f.sample.line} (${f.sample.scope}, <${f.sample.tag}>)`);
        console.error(`    conditions that must hold for it to render: [${(f.sample.literals || []).join(', ') || 'none'}]`);
        console.error(
          f.sample.verdict === 'unknown'
            ? '    UNKNOWN — the analyser could not resolve this render structure. Unknown is not '
              + 'safe: it means nobody has checked whether this claim survives a failed read.'
            : '    None of those is evidence the read SUCCEEDED, so this claim still renders after '
              + 'a 500 / 401 / timeout and asserts emptiness the code never established '
              + '(deploy-integrity.md R7).',
        );
        console.error(
          '    Fix: gate the claim on the read having returned — keep the data state nullish '
          + 'until it loads and require it (`rows && rows.length === 0 && …`), or require the '
          + 'error state to be absent (`!err && …`). Do not gate on a `loading` flag a '
          + '`finally` clears regardless of outcome.\n',
        );
        const e6Advice = e6FixAdvice(f.sample.literals);
        if (e6Advice) console.error(e6Advice);
      }
    }
    if (stale.length) {
      console.error('  STALE baseline entries (fixed — delete them so the ratchet keeps its teeth):');
      for (const k of stale) console.error(`    ${k}`);
      console.error('');
    }
    process.exit(1);
  }

  console.log(
    `check-empty-claim-read-evidence: OK (${files.length} files scanned, `
    + `${claims.length} empty-state claims JUDGED in components that read — `
    + `${safe.length} gated on read-success evidence, ${unguarded.length} not, `
    + `${unknown.length} unresolvable; all within baseline. `
    + `${noReadClaims} further claim(s) sit in components with no read of their own and are NOT judged. `
    + `${featureGates} feature-gate claim(s) (\`if (!enabled)\` over a runtime flag) are skipped as not data claims. `
    + `${CONTROLS.length} embedded controls intact.)`,
  );
}

// Run as a script, not as an import side effect (#3436). Without this,
// `import`ing this module to unit-test its helpers runs the WHOLE scan and can
// process.exit() inside the test runner — which surfaces as a runner that dies
// with no failed assertion, the same non-diagnostic shape as a `set -u` abort.
if (process.argv[1] && process.argv[1].endsWith('check-empty-claim-read-evidence.mjs')) {
  main();
}
