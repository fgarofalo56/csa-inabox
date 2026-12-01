#!/usr/bin/env node
/**
 * GUARDRAIL: a Container App is never pointed at a MUTABLE image tag (refs #5524)
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS. Measured 2026-11-28 (Resource Graph, rg-csa-loom-admin-
 * centralus): 14 of 29 Commercial admin-plane Container Apps referenced
 * `<acr>/loom-*:v0.1`. A Container App pins the DIGEST a tag resolved to when
 * the revision was created, but a replica that starts LATER (scale from zero,
 * a node move) pulls the tag again. So a build that overwrites `:v0.1` rolls
 * every min-0 app onto bytes nobody verified: no roll, no health gate, no
 * cosign verify-at-roll, nothing in /build-marker.txt, and a revision whose
 * recorded image is the same string as before. deploy-integrity.md R3.
 *
 * The producer of five of those references was full-app-deploy-commercial.yml
 * rolling `--image "$ACR/$app:$TAG"` with `TAG='${{ inputs.tag || 'v0.1' }}'`.
 *
 * WHAT IT ENFORCES. Every `az containerapp update|create` in a workflow or a
 * shell script that passes `--image` must name an IMMUTABLE reference:
 *   - a `@sha256:` digest (literal, or a variable whose name ends in DIGEST), or
 *   - a tag that is a full 40-hex commit SHA: a literal, `${{ github.sha }}`,
 *     `${{ github.event.workflow_run.head_sha }}`, or a shell variable whose
 *     every assignment in that file resolves to one of those — or which the
 *     same file asserts at RUN time with `--assert-tag "$VAR"` (this script's
 *     own CLI, below). A tag that comes from a dispatch input is only immutable
 *     if it is checked; the check is the run-time half of this guard.
 *
 * The references are LIFTED FROM THE SOURCE at run time — every `--image`
 * argument of every such command, followed through shell assignments,
 * `${{ steps.<id>.outputs.<name> }}` writes and `env:` keys in the same file —
 * so the guard reads what the workflow actually passes rather than a list
 * someone transcribed (assertion-design.md, "done" #3).
 *
 * WHAT IT DOES NOT COVER, DISCLOSED. Container App JOBS (`az containerapp job
 * …`) re-pull per execution and are a different lifecycle; bicep image
 * expressions (`appImageTags.<key>` with a `'v0.1'` default) are deploy-time
 * fallbacks that deploy-fiab-*'s pin-refresh overrides with the tag each app
 * is already running. Neither is scanned here.
 *
 * A site whose reference cannot be resolved statically must be DECLARED in
 * container-app-image-immutability-allowlist.json with the reason it is
 * immutable (or `knownMutable` + a tracking issue). An entry that matches no
 * site is a failure: an allowlist that outlives its site is how a guard stops
 * watching.
 *
 * Run:  node scripts/ci/check-container-app-image-immutable.mjs
 *       node scripts/ci/check-container-app-image-immutable.mjs --assert-tag "$TAG"
 * Test: node --test scripts/ci/__tests__/container-app-image-immutable.test.mjs
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A commit SHA, full or abbreviated (gov-console-roll tags loom-console with
 * `git rev-parse --short=8`) — the only tag shape treated as immutable. `v0.1`,
 * `latest`, `h1`, `7` all fail it.
 */
export const IMMUTABLE_TAG_RE = /^[0-9a-f]{7,40}$/;
/** Actions expressions that always evaluate to a full commit SHA. */
export const SHA_EXPRESSIONS = Object.freeze([
  'github.sha',
  'github.event.workflow_run.head_sha',
]);

const DIGEST_RE = /@sha256:[0-9a-f]{64}|@\$\{?[A-Za-z_]*DIGEST\}?|@sha256:\$/;
const COMMAND_RE = /\baz\s+containerapp\s+(update|create)\b/;
const ALLOWLIST = 'scripts/ci/container-app-image-immutability-allowlist.json';

/** @returns {boolean} true when `tag` is an immutable (full-SHA) tag. */
export function isImmutableTag(tag) {
  return IMMUTABLE_TAG_RE.test(String(tag ?? '').trim());
}

function stripQuotes(s) {
  const t = String(s).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Index of the last `:` that is not inside a `${{ … }}` or `${ … }`. */
function lastTagColon(expr) {
  let depth = 0;
  let at = -1;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '$' && expr[i + 1] === '{') { depth++; i++; continue; }
    if (expr[i] === '}' && depth > 0) { depth--; continue; }
    if (expr[i] === ':' && depth === 0) at = i;
  }
  return at;
}

/** Every right-hand side assigned to shell variable `name` in `src`. */
export function assignmentsOf(src, name) {
  const out = [];
  const shell = new RegExp(`(?:^|[\\s;(])(?:export\\s+|local\\s+|readonly\\s+)?${name}=("[^"\\n]*"|'\\$\\{\\{[^}\\n]*\\}\\}'|'[^'\\n]*'|\\$\\([^\\n]*\\)|[^\\s;]*)`, 'gm');
  for (const m of src.matchAll(shell)) {
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    if (/^\s*#/.test(src.slice(lineStart, m.index + 1))) continue;
    out.push(m[1]);
  }
  const env = new RegExp(`^\\s+${name}:\\s*(.+?)\\s*$`, 'gm');
  for (const m of src.matchAll(env)) out.push(m[1]);
  const read = new RegExp(`\\bread\\s+(?:-[a-z]+\\s+)*[^\\n]*\\b${name}\\b[^\\n]*`, 'g');
  for (const m of src.matchAll(read)) {
    if (/\bread\s/.test(m[0]) && !/^\s*#/.test(m[0])) out.push('$(read)');
  }
  return out;
}

function stepOutputWrites(src, name) {
  const re = new RegExp(`echo\\s+["']?${name}=([^"'\\n>]*)["']?\\s*>>\\s*"?\\$GITHUB_OUTPUT`, 'g');
  return [...src.matchAll(re)].map((m) => m[1]);
}

function isRuntimeAsserted(src, name) {
  return new RegExp(`--assert-tag\\s+"?\\$\\{?${name}\\}?"?`).test(src);
}

const RANK = { immutable: 0, unresolved: 1, mutable: 2 };
function worst(verdicts) {
  // A cyclic reference (SHA -> steps.x.outputs.sha -> $SHA) adds no information.
  const real = verdicts.filter((v) => v.verdict !== 'cycle');
  if (!real.length) return { verdict: 'unresolved', why: 'only a cyclic assignment' };
  return real.reduce((a, b) => (RANK[b.verdict] > RANK[a.verdict] ? b : a));
}

/**
 * Classify a TAG expression (the part after the last `:`).
 * @returns {{verdict:'immutable'|'mutable'|'unresolved', why:string}}
 */
export function classifyTag(expr, src, depth = 0, seen = new Set()) {
  const e = stripQuotes(expr);
  if (depth > 8) return { verdict: 'unresolved', why: `resolution depth exceeded at ${e}` };
  const actions = /^\$\{\{\s*([^}]*?)\s*\}\}$/.exec(e);
  if (actions) {
    const inner = actions[1];
    if (SHA_EXPRESSIONS.includes(inner)) return { verdict: 'immutable', why: `${inner} is a commit SHA` };
    const fallback = /\|\|\s*'([^']*)'/.exec(inner);
    if (fallback && !isImmutableTag(fallback[1])) return { verdict: 'mutable', why: `falls back to the mutable tag '${fallback[1]}'` };
    const out = /^steps\.[\w-]+\.outputs\.([\w-]+)$/.exec(inner);
    if (out) {
      if (seen.has(inner)) return { verdict: 'cycle', why: inner };
      const next = new Set(seen).add(inner);
      const writes = stepOutputWrites(src, out[1]);
      if (!writes.length) return { verdict: 'unresolved', why: `${inner} is never written in this file` };
      return worst(writes.map((w) => classifyTag(w, src, depth + 1, next)));
    }
    return { verdict: 'unresolved', why: `Actions expression ${inner}` };
  }
  const v = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)(:?-([^}]*))?\}?$/.exec(e);
  if (v) {
    const [, name, , dflt] = v;
    if (dflt && !isImmutableTag(dflt)) return { verdict: 'mutable', why: `$${name} defaults to the mutable tag '${dflt}'` };
    if (seen.has(name)) return { verdict: 'cycle', why: name };
    const next = new Set(seen).add(name);
    // An empty assignment (`X=""` before a guarded read) names no image.
    const rhs = assignmentsOf(src, name).filter((r) => stripQuotes(r) !== '');
    const resolved = rhs.length ? worst(rhs.map((r) => classifyTag(r, src, depth + 1, next))) : { verdict: 'unresolved', why: `$${name} is never assigned in this file` };
    if (resolved.verdict === 'unresolved' && isRuntimeAsserted(src, name)) {
      return { verdict: 'immutable', why: `$${name} is asserted immutable at run time (--assert-tag)` };
    }
    return resolved;
  }
  if (/^\$\(git rev-parse (--short(=\d+)? )?HEAD\)$/.test(e)) return { verdict: 'immutable', why: 'the checked-out commit SHA' };
  if (/\$\(|`/.test(e)) return { verdict: 'unresolved', why: `command substitution ${e}` };
  if (/\$/.test(e)) return { verdict: 'unresolved', why: `compound expression ${e}` };
  return isImmutableTag(e)
    ? { verdict: 'immutable', why: `literal commit SHA ${e}` }
    : { verdict: 'mutable', why: `literal mutable tag '${e}'` };
}

/** Classify a full IMAGE expression passed to `--image`. */
export function classifyImage(expr, src, depth = 0, seen = new Set()) {
  const e = stripQuotes(expr);
  if (DIGEST_RE.test(e)) return { verdict: 'immutable', why: 'digest reference' };
  if (depth > 8) return { verdict: 'unresolved', why: `resolution depth exceeded at ${e}` };
  const whole = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(e);
  if (whole) {
    if (seen.has(whole[1])) return { verdict: 'cycle', why: whole[1] };
    const next = new Set(seen).add(whole[1]);
    const rhs = assignmentsOf(src, whole[1]).filter((r) => stripQuotes(r) !== '');
    if (!rhs.length) return { verdict: 'unresolved', why: `$${whole[1]} is never assigned in this file` };
    return worst(rhs.map((r) => classifyImage(r, src, depth + 1, next)));
  }
  const out = /^\$\{\{\s*steps\.[\w-]+\.outputs\.([\w-]+)\s*\}\}$/.exec(e);
  if (out) {
    if (seen.has(e)) return { verdict: 'cycle', why: e };
    const next = new Set(seen).add(e);
    const writes = stepOutputWrites(src, out[1]);
    if (!writes.length) return { verdict: 'unresolved', why: `step output ${out[1]} is never written in this file` };
    return worst(writes.map((w) => classifyImage(w, src, depth + 1, next)));
  }
  if (/^\$\(/.test(e) || /^\$\{\{[^}]*\}\}$/.test(e)) return { verdict: 'unresolved', why: `computed image ${e}` };
  const at = lastTagColon(e);
  if (at < 0 || e.slice(at + 1).includes('/')) return { verdict: 'mutable', why: `no tag at all (implicit :latest) in ${e}` };
  return classifyTag(e.slice(at + 1), src, depth, seen);
}

/** Every `az containerapp update|create … --image X` site in one file. PHYSICAL-LINES-OK: this joins its own backslash continuations (the while loop below) and reports 1-based physical line numbers. */
export function findImageSites(src) {
  const lines = src.split(/\r?\n/);
  const sites = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = COMMAND_RE.exec(line);
    if (!m || /^\s*#/.test(line)) continue;
    // An `az …` inside a quoted string is advice text, not an executed command.
    const before = line.slice(0, m.index);
    if ((before.match(/"/g) || []).length % 2 === 1 || (before.match(/'/g) || []).length % 2 === 1) continue;
    let cmd = line.slice(m.index);
    let j = i;
    while (/\\\s*$/.test(lines[j]) && j + 1 < lines.length) { j++; cmd += `\n${lines[j]}`; }
    const img = /--image[\s=]+("[^"]*"|'[^']*'|\$\{\{[^}]*\}\}|\S+)/.exec(cmd);
    if (!img) continue;
    sites.push({ line: i + 1, image: stripQuotes(img[1]) });
  }
  return sites;
}

function walk(dir, pred, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name.startsWith('.git') && name !== '.github') continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, pred, acc);
    else if (pred(p)) acc.push(p);
  }
  return acc;
}

/** The files this guard scans, relative to `root`. */
export function scannedFiles(root) {
  const wf = walk(path.join(root, '.github', 'workflows'), (p) => /\.ya?ml$/.test(p));
  const sh = [
    ...walk(path.join(root, '.github', 'scripts'), (p) => p.endsWith('.sh')),
    ...walk(path.join(root, 'scripts'), (p) => p.endsWith('.sh')),
  ];
  return [...wf, ...sh].map((p) => path.relative(root, p).split(path.sep).join('/')).sort();
}

/**
 * Scan `root`. Returns every site with its verdict, and the problems.
 * @param {string} root
 * @param {{allowlist?: Array<{file:string,image:string,why:string,knownMutable?:boolean,tracking?:string}>}} [o]
 */
export function scan(root, { allowlist = [] } = {}) {
  const sites = [];
  for (const rel of scannedFiles(root)) {
    const src = readFileSync(path.join(root, rel), 'utf8');
    for (const s of findImageSites(src)) sites.push({ file: rel, ...s, ...classifyImage(s.image, src) });
  }
  const used = new Set();
  const problems = [];
  for (const s of sites) {
    if (s.verdict === 'immutable') continue;
    const idx = allowlist.findIndex((a) => a.file === s.file && a.image === s.image);
    const entry = idx >= 0 ? allowlist[idx] : null;
    if (entry) used.add(idx);
    if (s.verdict === 'mutable' && !(entry && entry.knownMutable === true && entry.tracking)) {
      problems.push(`${s.file}:${s.line} sets a Container App image to a MUTABLE reference "${s.image}" (${s.why}). Roll to the commit-SHA tag the build pushed, or to <repo>@<digest>.`);
    } else if (s.verdict === 'unresolved' && !entry) {
      problems.push(`${s.file}:${s.line} passes --image "${s.image}", which this guard cannot resolve (${s.why}). Make it resolvable (assert it with --assert-tag) or declare it, with the reason it is immutable, in ${ALLOWLIST}.`);
    }
  }
  allowlist.forEach((a, i) => {
    if (!used.has(i)) problems.push(`${ALLOWLIST}: entry ${a.file} "${a.image}" matches no non-immutable site — delete it (a dead entry is a guard that stopped watching).`);
    if (!a.why || String(a.why).trim().length < 20) problems.push(`${ALLOWLIST}: entry ${a.file} "${a.image}" carries no real reason.`);
  });
  return { sites, problems };
}

function main(argv) {
  const ai = argv.indexOf('--assert-tag');
  if (ai >= 0) {
    const tag = String(argv[ai + 1] ?? '').trim();
    if (isImmutableTag(tag)) return 0;
    console.error(`::error::'${tag}' is a MUTABLE image tag. A Container App pointed at it pulls whatever that tag names when a replica next starts (scale from zero), which is an unverified roll (#5524). Pass the full 40-character commit SHA the build pushed instead.`);
    return 1;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const allowlist = JSON.parse(readFileSync(path.join(root, ALLOWLIST), 'utf8')).entries;
  const { sites, problems } = scan(root, { allowlist });
  // ANTI-HOLLOW: a scan that finds no site cannot pass.
  if (sites.length < 5) problems.push(`found only ${sites.length} az containerapp --image sites; the scanner is broken or the tree moved.`);
  const counts = sites.reduce((a, s) => ({ ...a, [s.verdict]: (a[s.verdict] || 0) + 1 }), {});
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    return 1;
  }
  console.log(`container-app-image-immutable: ${sites.length} sites — ${counts.immutable || 0} immutable, ${counts.unresolved || 0} declared, ${counts.mutable || 0} known-mutable (tracked).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
