#!/usr/bin/env node
/**
 * Every file of the Console that sends SQL or KQL with the Console's own
 * identity has a rule for whose text it may be.
 *
 * WHAT IS FOUND. Every mention of a function that takes query text and runs it
 * as the Console (SINKS, also under an import alias, as `client['name']`, passed
 * on or assigned) in `lib` and `app` of apps/fiab-console, tests and imports
 * excluded. A file with such a mention needs an entry
 * in `console-sql-admission.json`, with the number of mentions: a new call in
 * a listed file fails until somebody looks at it.
 *
 * WHAT AN ENTRY SAYS. One of:
 *   by       the admission helpers that the file calls. Each is in HELPERS, is
 *            defined in the Console, and is called in the file.
 *   fixed    why the text holds nothing that a request chooses except escaped
 *            values: at least 20 characters.
 *   engine   the client that defines a sink. Only the files in ENGINES.
 *   callers  the exported functions of a library that lead to its query. Every
 *            file that uses one of them is listed under `via`, with its helpers
 *            or its fixed text, or has an entry of its own.
 *
 * A file that calls `dedicatedTarget` reaches the pool that all warehouse items
 * share, so one of its helpers is in POOL_HELPERS: access to an item is not enough.
 *
 * WHAT IT CANNOT SEE. It proves that a helper is called in the file, not that it
 * is called before the query or with the right table: the route tests do that.
 * A name that is put together while the program runs is not seen either, as in
 * `client['execute' + 'Query']`. The source is split into tokens without a
 * parser, so these forms can hide a mention that follows them: a regular
 * expression with a quote, a backtick or `//` in it after `)` or `}`, which is
 * read as a division; a division after `x!`, which is read as a regular
 * expression; and a `//`, a quote or a backtick in the text of a JSX element,
 * which is read as a comment or a string.
 * Typed commands of an engine client (create a table, set a policy) are not
 * sinks; check-route-guards.mjs covers their routes.
 *
 * Usage: node scripts/ci/check-console-sql-admission.mjs [--list]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '../../apps/fiab-console');
const RULES = join(HERE, 'console-sql-admission.json');

/** Functions that run the text of their caller as the Console identity. */
export const SINKS = [
  'executeStatement', 'runWarehouseStatement', 'ucSql',
  'executeQuery', 'executeQueryBatch', 'executeQueryCached', 'executeQueryAsUser', 'explainQuery',
  'executeParameterized', 'executeParameterizedWithAuth', 'executeWithCredential',
  'executeMgmtCommand', 'queryLogs',
  'duckdbQueryJson', 'duckdbQueryArrow', 'runSqlLabQuery',
];

/** The clients that define the sinks. */
export const ENGINES = [
  'lib/azure/azure-sql-client.ts', 'lib/azure/databricks-client.ts', 'lib/azure/duckdb-client.ts',
  'lib/azure/kusto-client.ts', 'lib/azure/monitor-client.ts', 'lib/azure/synapse-sql-client.ts', 'lib/azure/uc-sql.ts',
];

/** What decides whether a caller may run a text or read a table. */
export const HELPERS = [
  // tenant admin, Scale role
  'requireTenantAdmin', 'withTenantAdmin', 'isTenantAdmin', 'denyIfNoDlzAccess', 'denyWithoutScaleRole', 'withDlzAccess',
  // the item of the request
  'guardSynapseItemRequest', 'guardSqlPoolQueryItem', 'guardAdxItemRequest', 'guardSqlDbRequest', 'withBoundSqlServer',
  'withWorkspaceOwner', 'loadOwnedItem', 'loadOwnedSqlItem', 'resolveOwnedSqlTarget', 'authorizeItemWorkspace', 'authorizeItem', 'denyWorkspaceEdit',
  // SQL on Synapse
  'denyPoolSql', 'admitPoolSql', 'mayRunPoolSql', 'mayRunAnySqlAt', 'denyPoolTable', 'admitPoolTable', 'withPoolSql', 'openPoolTables',
  'confineToWorkspaceLakehouses', 'confineToItem', 'runOverWorkspaceLakehouses', 'refuseItemSql', 'admitReportRead', 'denyReportSource', 'admitModelRead',
  'denyItemSqlTarget', 'refuseItemSqlTargetById', 'denyDabSqlSource', 'admitConnectionRead',
  // SQL on Databricks
  'admitDatabricksSql', 'admitDatabricksRead', 'denyTables', 'denyWarehouseUse', 'usableWarehouse', 'authorizeWarehouseTarget',
  'authorizeUcSecurityRequest', 'denyFeatureTable', 'readablePage',
  // files of the lake
  'admitLakePath', 'admitStorageRead', 'scopeItemPath', 'scopeReferencePath', 'denyMlvFolder', 'authorizeAndBindItem', 'admitActivationSource',
  // KQL
  'refuseOtherDatabaseKql', 'refuseCallerCommand', 'refuseRawDatabaseName', 'refuseDashboardSource', 'refuseLoadedItemDatabase',
  'refuseContractDatabase', 'resolveItemDatabase', 'scopeRequestedDatabase', 'scopeAdxDatabase', 'scopeDataSourceRequest',
  'admitCallerDatabase', 'admitCallerCommand', 'admitAdxRule', 'contextlessDatabaseRefusal', 'guardAdxRequest',
  // Log Analytics
  'denyLogQuery', 'admitQueryText', 'maySeeLogs',
  // data quality
  'denyDqTarget', 'resolveEntitledDqTarget', 'resolveContractDatabase',
];

/**
 * What decides about the dedicated SQL pool. All warehouse items share it, so
 * access to an item alone (`guardSynapseItemRequest`) decides nothing about the
 * tables in it.
 */
export const POOL_HELPERS = [
  'requireTenantAdmin', 'withTenantAdmin', 'isTenantAdmin', 'denyIfNoDlzAccess', 'denyWithoutScaleRole', 'withDlzAccess',
  'denyPoolSql', 'admitPoolSql', 'mayRunPoolSql', 'mayRunAnySqlAt', 'denyPoolTable', 'admitPoolTable', 'withPoolSql', 'openPoolTables',
  'admitReportRead', 'denyReportSource', 'admitModelRead', 'admitConnectionRead', 'denyItemSqlTarget', 'refuseItemSqlTargetById', 'denyDabSqlSource', 'denyDqTarget',
];

const read = (file) => readFileSync(file, 'utf8');

/** After these words, and after an operator, a slash starts a regular expression. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'yield', 'await', 'instanceof']);

const lexed = new Map();

/**
 * The tokens of a TypeScript source without comments: words, strings with their
 * contents, and single punctuation characters, each with its place. A template is
 * its text parts and the tokens of its `${}`. This runs without node_modules, as
 * the job of the guards does; the test compares it with the TypeScript compiler
 * over the whole Console where that is installed.
 */
export function tokens(source) {
  const known = lexed.get(source);
  if (known) return known;
  const out = [];
  const braces = []; // for each open `{`: whether it belongs to a template
  let i = 0;
  const push = (t, v, at) => out.push({ t, v, at, end: i });
  const template = (at) => {
    let v = '';
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') { v += source.slice(i, i + 2); i += 2; continue; }
      if (c === '`') { i += 1; push('str', v, at); return; }
      if (c === '$' && source[i + 1] === '{') { i += 2; push('part', v, at); braces.push(true); return; }
      v += c; i += 1;
    }
    push('part', v, at);
  };
  while (i < source.length) {
    const at = i;
    const c = source[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (source.startsWith('//', i)) { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    if (source.startsWith('/*', i)) { const e = source.indexOf('*/', i + 2); i = e < 0 ? source.length : e + 2; continue; }
    if (/[A-Za-z_$]/.test(c) || c > '\x7f') {
      while (i < source.length && (/[\w$]/.test(source[i]) || source[i] > '\x7f')) i += 1;
      push('word', source.slice(at, i), at); continue;
    }
    if (/\d/.test(c)) { while (i < source.length && /[\w.]/.test(source[i])) i += 1; push('num', source.slice(at, i), at); continue; }
    if (c === '`') { i += 1; template(at); continue; }
    if (c === "'" || c === '"') {
      let e = i + 1;
      while (e < source.length && source[e] !== c && source[e] !== '\n') e += source[e] === '\\' ? 2 : 1;
      if (source[e] === c) { i = e + 1; push('str', source.slice(at + 1, e), at); continue; }
    }
    if (c === '/') {
      const p = out[out.length - 1];
      const value = p && (p.t === 'num' || p.t === 'str' || (p.t === 'word' && !BEFORE_REGEX.has(p.v)) || (p.t === 'p' && ')]}'.includes(p.v)));
      if (!value && !is(p, '<')) {
        let e = i + 1;
        let set = false;
        while (e < source.length && source[e] !== '\n' && (set || source[e] !== '/')) {
          if (source[e] === '\\') e += 1;
          else if (source[e] === '[') set = true;
          else if (source[e] === ']') set = false;
          e += 1;
        }
        if (source[e] === '/') { i = e + 1; while (/[a-z]/.test(source[i] ?? '')) i += 1; push('regex', source.slice(at, i), at); continue; }
      }
    }
    i += 1;
    if (c === '{') braces.push(false);
    if (c === '}' && braces.pop()) { template(at); continue; }
    push('p', c, at);
  }
  lexed.set(source, out);
  return out;
}

/** Source without comments. Everything else stays as it is. */
export function code(source) {
  let out = '';
  let last = 0;
  for (const t of tokens(source)) {
    out += /\n/.test(source.slice(last, t.at)) ? `\n${/[ \t]*$/.exec(source.slice(last, t.at))[0]}` : last < t.at ? ' ' : '';
    out += source.slice(t.at, t.end);
    last = t.end;
  }
  return out;
}

const is = (t, v) => !!t && t.t !== 'str' && t.v === v;

/** The index of the bracket that closes the one at `i`. */
function closed(toks, i) {
  let depth = 0;
  for (let at = i; at < toks.length; at += 1) {
    if (toks[at].t !== 'p') continue;
    if ('([{'.includes(toks[at].v)) depth += 1;
    else if (')]}'.includes(toks[at].v) && (depth -= 1) === 0) return at;
  }
  return toks.length;
}

/** The tokens outside of import statements and `const { .. } = await import(..)`; with `doors`, without `export .. from` as well. */
function body(toks, doors) {
  const out = [];
  for (let i = 0; i < toks.length; i += 1) {
    const next = toks[i + 1];
    if (is(toks[i], 'import') && !is(toks[i - 1], '.') && !is(next, '(') && !is(next, '.')) {
      while (i < toks.length && toks[i].t !== 'str') i += 1;
      continue;
    }
    if (doors && is(toks[i], 'export')) {
      const open = is(next, 'type') ? i + 2 : i + 1;
      const from = is(toks[open], '{') ? closed(toks, open) + 1 : is(toks[open], '*') ? toks.findIndex((t, k) => k > open && is(t, 'from')) : -1;
      if (from > 0 && is(toks[from], 'from') && toks[from + 1]?.t === 'str') { i = from + 1; continue; }
    }
    if (is(toks[i], '{')) {
      const end = closed(toks, i);
      if (is(toks[end + 1], '=') && is(toks[end + 2], 'await') && is(toks[end + 3], 'import')) { i = end; continue; }
    }
    out.push(toks[i]);
  }
  return out;
}

/** The names under which the tokens can call one of `names`: `x as y`, and `{ x: y }` that takes an object apart. */
function aliases(toks, names) {
  const out = new Set(names);
  const open = [];
  toks.forEach((t, i) => {
    if (is(t, '{')) open.push(i);
    if (is(t, '}')) open.pop();
    if (t.t !== 'word' || !names.includes(t.v)) return;
    const name = toks[i + 2];
    if (name?.t !== 'word') return;
    if (is(toks[i + 1], 'as') && !['any', 'unknown', 'never', 'typeof'].includes(name.v)) out.add(name.v);
    if (is(toks[i + 1], ':') && open.length && (is(toks[i - 1], '{') || is(toks[i - 1], ','))) {
      const after = toks[closed(toks, open[open.length - 1]) + 1];
      if (after && '=,])'.includes(after.v)) out.add(name.v);
    }
  });
  return out;
}

/**
 * How often `source` mentions one of `names`, as a word or as the string of
 * `client['name']`, except to import or define it. A function that is passed on,
 * assigned or called in any form is mentioned; with `doors: false`, so is one
 * that `export .. from` hands on.
 */
export function references(source, names, { doors = true } = {}) {
  const toks = tokens(source);
  const known = aliases(toks, names);
  const rest = body(toks, doors);
  return rest.filter((t, i) => (t.t === 'word' ? known.has(t.v) : t.t === 'str' && names.includes(t.v))
    && !(t.t === 'word' && (is(rest[i - 1], 'function') || (is(rest[i - 1], '*') && is(rest[i - 2], 'function'))))).length;
}

/** Mentions of a function that runs a query, in a file of the Console. */
export const queries = (source) => references(source, SINKS, { doors: false });

function calls(source, name) {
  const toks = body(tokens(source), true);
  return toks.some((t, i) => {
    if (t.t !== 'word' || t.v !== name || is(toks[i - 1], 'function')) return false;
    let at = i + 1;
    if (is(toks[at], '<')) {
      let depth = 0;
      for (; at < toks.length && at < i + 80; at += 1) {
        if (is(toks[at], '<')) depth += 1;
        else if (is(toks[at], '>') && !is(toks[at - 1], '=') && (depth -= 1) === 0) { at += 1; break; }
      }
    }
    return is(toks[at], '(');
  });
}

/** Every source file under lib and app, by its path in the Console. */
export function sources(app = APP) {
  const out = new Map();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!['__tests__', '__mocks__', '__generated__', 'node_modules'].includes(e.name)) walk(join(dir, e.name));
      } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec|d)\.tsx?$/.test(e.name)) {
        const text = read(join(dir, e.name));
        // A client component runs in the browser and sends no query itself.
        if (!/^\s*['"]use client['"]/.test(code(text))) out.set(relative(app, join(dir, e.name)).split(sep).join('/'), text);
      }
    }
  };
  for (const root of ['lib', 'app']) if (existsSync(join(app, root))) walk(join(app, root));
  return out;
}

/** Whether `source`, the file `file`, re-exports names of the module `target`. */
const reexports = (file, source, target) =>
  imports(file, [...source.matchAll(/^\s*export\s+(?:\*|\{[^}]*\})\s*from\s*['"][^'"]+['"]/gm)].join('\n'), target);

/** Whether `source`, the file `file`, imports the module `target`. */
function imports(file, source, target) {
  const bare = target.replace(/\.tsx?$/, '').replace(/\/index$/, '');
  return [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].some(([, spec]) => {
    const at = spec.startsWith('@/') ? spec.slice(2)
      : spec.startsWith('.') ? join(dirname(file), spec).split(sep).join('/') : null;
    return at === bare;
  });
}

/** @returns {string[]} what is wrong; empty when every query has a rule. */
export function check(files, rules, { helpers = HELPERS, engines = ENGINES } = {}) {
  const problems = [];
  const all = [...files.values()].map(code).join('\n');
  const defined = new Set(helpers.filter((h) => new RegExp(`\\b(?:function|const)\\s+${h}\\b`).test(all)));

  const ruled = (file, rule, where) => {
    if (typeof rule.fixed === 'string') {
      if (rule.fixed.trim().length < 20) problems.push(`${where}: say why the text is fixed`);
      if (/\b(todo|to do|open|later|tbd|fixme)\b/i.test(rule.fixed)) problems.push(`${where}: "${rule.fixed}" is not a rule`);
      return;
    }
    if (!Array.isArray(rule.by) || !rule.by.length) { problems.push(`${where}: no rule`); return; }
    for (const h of rule.by) {
      if (!defined.has(h)) problems.push(`${where}: ${h} is not an admission helper of the Console`);
      else if (!calls(files.get(file), h)) problems.push(`${where}: ${h} is not called there`);
    }
    if (calls(files.get(file), 'dedicatedTarget') && !rule.by.some((h) => POOL_HELPERS.includes(h))) {
      problems.push(`${where}: uses the shared SQL pool, and none of its helpers decides about that`);
    }
  };

  for (const [file, source] of files) {
    const all = [...code(source).matchAll(/\bexport\s+\*(?:\s+as\s+\w+)?\s+from\s*['"][^'"]+['"]/g)].map((m) => m[0]).join('\n');
    for (const e of engines) if (all && imports(file, all, e)) problems.push(`${file}: hands on every function of ${e}; export the ones it needs by name`);
    const n = queries(source);
    const rule = rules[file];
    if (!n) continue;
    if (!rule) problems.push(`${file}: runs SQL or KQL as the Console (${n}) and has no entry`);
    else if (!rule.engine && rule.calls !== n) problems.push(`${file}: ${n} mentions of a query function, the entry says ${rule.calls}. Check the new one, then change the number`);
  }
  for (const [file, rule] of Object.entries(rules)) {
    if (!files.has(file)) { problems.push(`${file}: the file does not exist`); continue; }
    if (!queries(files.get(file))) { problems.push(`${file}: runs no query any more; remove the entry`); continue; }
    const kinds = ['by', 'fixed', 'engine', 'callers'].filter((k) => rule[k] !== undefined);
    if (kinds.length !== 1) { problems.push(`${file}: needs exactly one of by, fixed, engine and callers`); continue; }
    if (rule.engine) {
      if (!engines.includes(file)) problems.push(`${file}: is not an engine client`);
    } else if (rule.callers) {
      const via = rule.via ?? {};
      for (const fn of rule.callers) {
        if (!new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${fn}\\b`).test(code(files.get(file)))) problems.push(`${file}: does not export ${fn}`);
      }
      // A module that re-exports from this one is another way to import it.
      const doors = [file, ...[...files].filter(([f, s]) => f !== file && reexports(f, code(s), file)).map(([f]) => f)];
      const using = [...files].filter(([f, s]) => f !== file && doors.some((d) => imports(f, code(s), d)) && references(s, rule.callers) > 0).map(([f]) => f);
      if (!using.length) problems.push(`${file}: nothing uses ${rule.callers.join(', ')}`);
      for (const f of using) {
        if (via[f]) ruled(f, via[f], `${file} via ${f}`);
        else if (!rules[f]) problems.push(`${file}: ${f} uses it and has no rule`);
      }
      for (const f of Object.keys(via)) if (!using.includes(f)) problems.push(`${file}: ${f} does not use it any more; remove it`);
    } else ruled(file, rule, file);
  }
  return problems;
}

function main() {
  const files = sources();
  if (process.argv.includes('--list')) {
    for (const [f, s] of files) { const n = queries(s); if (n) console.log(`${n}\t${f}`); }
    return;
  }
  const rules = JSON.parse(read(RULES));
  const problems = check(files, rules);
  const found = [...files.values()].filter((s) => queries(s)).length;
  if (found < 100) problems.push(`only ${found} files with a query were found; the search itself is broken`);
  if (problems.length) {
    console.error(`console-sql-admission: ${problems.length} problem(s)\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`console-sql-admission: ${found} files run SQL or KQL as the Console, and each has a rule`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
