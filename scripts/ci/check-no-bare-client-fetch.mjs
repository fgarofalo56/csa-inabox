#!/usr/bin/env node
/**
 * GUARDRAIL: no-bare-client-fetch  (merge-blocker, RATCHETING)
 * ------------------------------------------------------------------------
 * RULE (rel-T61): every browser→BFF call to a first-party `/api` route from a
 *   CLIENT component MUST go through `clientFetch` (lib/client-fetch.ts), the
 *   client half of the timeout fix. clientFetch carries same-session
 *   credentials (so the loom_session cookie reaches the BFF behind Front Door
 *   instead of a spurious 401), bounds the browser→BFF hop at 6s so a stalled
 *   route can't pin a spinner forever, and transparently refreshes an expired
 *   session. A bare `fetch('/api…')` reintroduces those defects.
 *
 * Mirror of scripts/no-bare-server-fetch.mjs, for the client side.
 *
 * ALLOWED (never flagged):
 *   - STREAMING call sites — clientFetch's 6s abort is wrong for SSE/token
 *     streams, so a `fetch('/api…')` whose URL names a streaming endpoint
 *     (copilot / chat / orchestrate / dax / *-assist / stream) or whose response
 *     is drained via `getReader()` / `text/event-stream` / `EventSource` stays
 *     raw. These are NOT counted.
 *   - Non-`/api` fetches (third-party/absolute URLs), `.fetch(`, `refetch(`,
 *     `window.fetch`, and calls in non-`'use client'` files (server code, which
 *     no-bare-server-fetch.mjs governs).
 *
 * OPEN-ITEM ROUTES (no baseline, streaming included): the rule of some routes
 *   reads the open item from the header that only clientFetch adds. A bare
 *   `fetch` that changes something on such a route, or calls a Copilot tool
 *   route, fails here, also when the path is in a variable. The routes are read
 *   from the access helpers that app/api imports, not from a list.
 *
 * RATCHET: a backlog of non-streaming bare client `/api` fetches predates the
 * rel-T61 codemod (variable-URL calls the codemod couldn't rewrite). Their
 * per-file counts are frozen as BASELINE; CI fails only when a file's count
 * RISES (a NEW bare client fetch). Convert it to clientFetch to clear.
 *
 * HOW TO CLEAR A NEW FAILURE:
 *   import { clientFetch } from '@/lib/client-fetch'; and call clientFetch(...)
 *   instead of fetch(...). Bulk codemod for literal-URL calls:
 *     node apps/fiab-console/scripts/codemod-client-fetch.mjs --apply
 *   then refresh the baseline:
 *     node scripts/ci/check-no-bare-client-fetch.mjs --update-baseline
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const APP_ROOT = path.join(REPO_ROOT, 'apps', 'fiab-console');
const SCOPE_DIRS = ['lib/editors', 'lib/panes', 'lib/components'];

const FETCH_RE = /(?<![\w.$])fetch\(\s*([`'"])\/api/g;
const STREAM_WINDOW = 3500;
const STREAM_URL_RE = /\/api\/[^`'"]*(copilot|\/chat\b|orchestrate|\/dax\b|-assist|\/stream\b)/i;

function isStreaming(src, from) {
  if (STREAM_URL_RE.test(src.slice(from, from + 160))) return true;
  return /getReader\(|text\/event-stream|EventSource/.test(src.slice(from, from + STREAM_WINDOW));
}

/** Count non-streaming bare client `/api` fetches in a 'use client' file. */
function countViolations(src) {
  if (!/^\s*['"]use client['"]/m.test(src.slice(0, 200))) return 0;
  let n = 0, m;
  FETCH_RE.lastIndex = 0;
  while ((m = FETCH_RE.exec(src))) {
    if (!isStreaming(src, m.index)) n++;
  }
  return n;
}

function listFiles() {
  const files = [];
  try {
    const out = execSync(`git ls-files ${SCOPE_DIRS.join(' ')}`, { cwd: APP_ROOT, encoding: 'utf8' });
    for (const f of out.split('\n').map((s) => s.trim())) {
      if (f.endsWith('.tsx') && !f.includes('__tests__')) files.push(path.join(APP_ROOT, f));
    }
  } catch { /* ignore */ }
  const appDir = path.join(APP_ROOT, 'app');
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.next') walk(full); }
      else if (ent.name === 'page.tsx') files.push(full);
    }
  };
  if (fs.existsSync(appDir)) walk(appDir);
  return files;
}

const rel = (f) => path.relative(REPO_ROOT, f).split(path.sep).join('/');

/** Calls in a route file that make its rule read the open item. */
const ITEM_RULE_RE = /\b(pageItemAccess|itemOfRequest|denyAdfAccess|withAdfAccess|denySynapseWork|saveSynapseObject|createEntityForItem|denyDatabricksWork|createDatabricksObject|denyAsaTarget|refItemAccess)\b|'addReader'/;
/** Routes whose Copilot tools fall back to the open item. */
const COPILOT_ITEM_ROUTES = ['/api/copilot/orchestrate', '/api/copilot/tools/[name]/invoke'];

/** Matchers for every route whose rule reads the open item. */
export function openItemRoutes(appRoot = APP_ROOT) {
  const found = [...COPILOT_ITEM_ROUTES];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (ent.name !== '__tests__') walk(full); }
      else if (ent.name === 'route.ts' && ITEM_RULE_RE.test(fs.readFileSync(full, 'utf8'))) {
        found.push('/' + path.relative(path.join(appRoot, 'app'), dir).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(appRoot, 'app', 'api'));
  return found.map((r) => new RegExp(`^${r.split(/\[[^\]]+\]/).join('[^/]+')}$`));
}

const LITERAL_RE = /'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g;

/**
 * Every `/api` path an expression can name, following variables of the same
 * file. `seen` holds the paths of the names already followed.
 */
function pathsOf(expr, src, seen = new Map()) {
  const out = new Set();
  for (const m of expr.matchAll(LITERAL_RE)) {
    const text = m[1] ?? m[2] ?? m[3];
    const lead = /^\$\{(\w+)\}/.exec(text);
    const heads = lead ? valuesOf(lead[1], src, seen) : [''];
    const rest = (lead ? text.slice(lead[0].length) : text).replace(/\$\{[^}]*\}+/g, 'x').replace(/[?#].*$/s, '');
    for (const head of heads) if ((head + rest).startsWith('/api/')) out.add(head + rest);
  }
  for (const [name] of expr.replace(LITERAL_RE, ' ').matchAll(/(?<![\w.$])[A-Za-z_]\w*/g)) for (const v of valuesOf(name, src, seen)) out.add(v);
  return [...out];
}

/** The `/api` paths a variable is set to. */
function valuesOf(name, src, seen) {
  if (seen.has(name)) return seen.get(name);
  seen.set(name, []); // a variable set from itself
  const set = new RegExp(`(?<![\\w.$])${name}(?:: *\\w+)? *=(?![=>])\\s*([^;\\n]+(?:\\n\\s*[?:][^;\\n]+)*)`, 'g');
  seen.set(name, [...src.matchAll(set)].flatMap(([, value]) => (/=>/.test(value) ? [] : pathsOf(value, src, seen))));
  return seen.get(name);
}

/** The arguments of the call whose `(` is at `open`: the first one, and all of them. */
function argsOf(src, open) {
  let depth = 0, first = -1, i = open;
  for (; i < src.length; i++) {
    if ('([{'.includes(src[i])) depth++;
    else if (')]}'.includes(src[i]) && --depth === 0) break;
    else if (src[i] === ',' && depth === 1 && first < 0) first = i;
  }
  return { first: src.slice(open + 1, first < 0 ? i : first), all: src.slice(open + 1, i) };
}

/** Lines of `src` that change something on an open-item route through a bare fetch. */
export function openItemViolations(src, routes) {
  const lines = [];
  for (const m of src.matchAll(/(?<![\w.$])(?:(?:window|globalThis)\.)?fetch\(/g)) {
    const { first, all } = argsOf(src, m.index + m[0].length - 1);
    if (!/\bmethod\b/.test(all) || /method:\s*['"]GET['"]/.test(all)) continue;
    if (pathsOf(first, src).some((p) => routes.some((r) => r.test(p)))) lines.push(src.slice(0, m.index).split('\n').length);
  }
  return lines;
}

function scan() {
  const counts = {};
  for (const f of listFiles()) {
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const n = countViolations(src);
    if (n > 0) counts[rel(f)] = n;
  }
  return counts;
}

// __BASELINE_START__  (regenerate with --update-baseline)
// Two INTENTIONAL pre-auth bare fetches (#2009), NOT convertible to clientFetch:
// the /welcome landing probe (`/api/me`) and the Request-access POST
// (`/api/access-requests/public`) both run BEFORE the visitor has a session, so
// routing them through clientFetch would (wrongly) invoke its session-refresh +
// top-level reauth navigation on an unauthenticated 401. Both call sites document
// this inline. These are a sanctioned carve-out alongside streaming; every OTHER
// new bare client /api fetch still fails CI (the ratchet holds at these counts).
const BASELINE = {
  'apps/fiab-console/lib/components/access/request-access-button.tsx': 1,
  'apps/fiab-console/app/welcome/page.tsx': 1,
};
// __BASELINE_END__

function main() {
  const counts = scan();
  if (process.argv.includes('--update-baseline')) {
    const ordered = Object.keys(counts).sort().reduce((o, k) => { o[k] = counts[k]; return o; }, {});
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    console.log(`// ${Object.keys(counts).length} files, ${total} grandfathered bare client /api fetches`);
    console.log(JSON.stringify(ordered, null, 2));
    process.exit(0);
  }

  const regressions = [];
  for (const [file, n] of Object.entries(counts)) {
    const allowed = BASELINE[file] ?? 0;
    if (n > allowed) regressions.push({ file, n, allowed });
  }
  const totalNow = Object.values(counts).reduce((a, b) => a + b, 0);
  const totalBase = Object.values(BASELINE).reduce((a, b) => a + b, 0);
  console.log(`[no-bare-client-fetch] scanned 'use client' files in lib/editors + lib/panes + lib/components + app pages`);
  console.log(`[no-bare-client-fetch] grandfathered baseline: ${totalBase} across ${Object.keys(BASELINE).length} files`);
  console.log(`[no-bare-client-fetch] current: ${totalNow} across ${Object.keys(counts).length} files`);
  const routes = openItemRoutes();
  const unnamed = listFiles().flatMap((f) => openItemViolations(fs.readFileSync(f, 'utf8'), routes).map((line) => `${rel(f)}:${line}`));
  console.log(`[no-bare-client-fetch] routes that read the open item: ${routes.length}`);
  if (unnamed.length) {
    console.error('\n✖ no-bare-client-fetch: this route reads the open item, which only clientFetch sends:');
    for (const at of unnamed) console.error(`   - ${at}`);
    console.error('\n  Call clientFetch (pass a longer limit as third argument for slow or streamed answers).');
    process.exit(1);
  }
  if (regressions.length) {
    console.error('\n✖ no-bare-client-fetch: NEW bare client /api fetch above the ratchet baseline:');
    for (const r of regressions) console.error(`   - ${r.file}: ${r.n} (baseline ${r.allowed})`);
    console.error('\n  Route it through clientFetch (import { clientFetch } from \'@/lib/client-fetch\')');
    console.error('  so it carries credentials + a 6s timeout. Streaming (copilot/SSE) stays raw.');
    console.error('  Bulk: node apps/fiab-console/scripts/codemod-client-fetch.mjs --apply');
    process.exit(1);
  }
  console.log('✓ no-bare-client-fetch: no new bare client /api fetches above baseline.');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
