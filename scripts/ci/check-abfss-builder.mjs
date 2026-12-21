#!/usr/bin/env node
/**
 * GUARDRAIL: abfss-builder (merge-blocker) — per-workspace-spark-identity W01
 * ---------------------------------------------------------------------------
 * RULE: an abfss/DFS hostname is never written as a literal Commercial or Gov
 * suffix. It comes from the active boundary's `dfsSuffix()`, and sites that
 * compose an abfss URI from parts use
 *   apps/fiab-console/lib/azure/lakehouse-abfss.ts  buildLakehouseAbfssUri
 *
 * Two checks:
 *   1. SITES (strict, zero tolerance): the six W01 sites must contain no
 *      literal DFS suffix in code, and the sites that compose a URI must still
 *      call the builder (REQUIRES). Deleting the builder call, or replacing it
 *      with a literal, goes RED.
 *   2. REPO (shrink-only): every other non-test source file under
 *      apps/fiab-console/{lib,app} may hold at most its baselined count of
 *      literal suffixes (scripts/ci/abfss-builder-baseline.json). Most are UI
 *      placeholders and doc strings; they are baselined, not fixed here.
 *
 * A line is skipped when it is a comment line or carries the inline marker
 * `cloud-endpoint-literal-ok` (the marker check-cloud-endpoint-literals uses).
 *
 * Usage: node scripts/ci/check-abfss-builder.mjs [--root <repo>] [--update-baseline]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const FORBIDDEN_SUFFIXES = ['dfs.core.windows.net', 'dfs.core.usgovcloudapi.net'];
export const LITERAL_RE = new RegExp(
  FORBIDDEN_SUFFIXES.map((s) => s.replace(/[.]/g, '\\.')).join('|'),
);
export const ALLOW_MARKER = 'cloud-endpoint-literal-ok';

const BUILDER_CALL = /buildLakehouseAbfssUri\(/;
const DFS_SUFFIX_CALL = /dfsSuffix\(\)/;

const CONSOLE = 'apps/fiab-console';
/** The files that DEFINE the suffix; literals are legitimate there. */
export const DEFINITION_FILES = [
  `${CONSOLE}/lib/azure/cloud-endpoints.ts`,
  `${CONSOLE}/lib/azure/lakehouse-abfss.ts`,
];

/** The six W01 sites. `requires` null = the host comes from another resolver. */
export const SITES = [
  { file: `${CONSOLE}/app/api/lakehouse/transform-preview/route.ts`, requires: null },
  { file: `${CONSOLE}/app/api/lakehouse/table-stats/route.ts`, requires: null },
  { file: `${CONSOLE}/app/api/lakehouse/settings/route.ts`, requires: null },
  { file: `${CONSOLE}/lib/azure/delta-maintenance.ts`, requires: DFS_SUFFIX_CALL },
  { file: `${CONSOLE}/app/api/lakehouse/upload/route.ts`, requires: DFS_SUFFIX_CALL },
  { file: `${CONSOLE}/app/api/items/spark-job-definition/[id]/files/route.ts`, requires: BUILDER_CALL },
];

const SCAN_DIRS = [`${CONSOLE}/lib`, `${CONSOLE}/app`];
const BASELINE_FILE = path.join(__dirname, 'abfss-builder-baseline.json');

/** Count literal suffixes on code lines (comment lines and marked lines skipped). */
export function countLiterals(text) {
  let n = 0;
  let inBlock = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (inBlock) {
      if (line.includes('*/')) inBlock = false;
      continue;
    }
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlock = true;
      continue;
    }
    if (line.startsWith('//') || line.startsWith('*')) continue;
    if (raw.includes(ALLOW_MARKER)) continue;
    if (LITERAL_RE.test(raw)) n += 1;
  }
  return n;
}

function isTestFile(rel) {
  return /(^|\/)__tests__\//.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
}

/** Returns { violations: string[], counts: Record<relPath, number> }. */
export function scan(root, baseline) {
  const violations = [];
  for (const site of SITES) {
    const abs = path.join(root, site.file);
    if (!fs.existsSync(abs)) {
      violations.push(`${site.file}: site file is missing (moved? update SITES)`);
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    const n = countLiterals(text);
    if (n > 0) violations.push(`${site.file}: ${n} literal DFS suffix(es); use buildLakehouseAbfssUri / dfsSuffix()`);
    if (site.requires && !site.requires.test(text)) {
      violations.push(`${site.file}: no builder call found (expected ${site.requires}); the site no longer routes through the builder`);
    }
  }
  const siteSet = new Set(SITES.map((s) => s.file));
  const defSet = new Set(DEFINITION_FILES);
  const counts = {};
  const files = [];
  for (const d of SCAN_DIRS) walk(path.join(root, d), files);
  for (const abs of files) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (isTestFile(rel) || siteSet.has(rel) || defSet.has(rel)) continue;
    const n = countLiterals(fs.readFileSync(abs, 'utf8'));
    if (n > 0) counts[rel] = n;
  }
  if (baseline) {
    for (const [rel, n] of Object.entries(counts)) {
      const allowed = baseline[rel] ?? 0;
      if (n > allowed) violations.push(`${rel}: ${n} literal DFS suffix(es), baseline ${allowed} (shrink-only)`);
    }
  }
  return { violations, counts };
}

function main() {
  const argv = process.argv.slice(2);
  const ri = argv.indexOf('--root');
  const root = ri >= 0 ? path.resolve(argv[ri + 1]) : path.resolve(__dirname, '..', '..');
  if (argv.includes('--update-baseline')) {
    const { counts } = scan(root, null);
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    fs.writeFileSync(BASELINE_FILE, JSON.stringify({ entries: sorted }, null, 2) + '\n');
    console.log(`abfss-builder: baseline written, ${Object.keys(sorted).length} files`);
    return;
  }
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')).entries;
  const { violations, counts } = scan(root, baseline);
  if (violations.length) {
    console.error('abfss-builder: FAIL');
    for (const v of violations) console.error('  ' + v);
    process.exit(1);
  }
  console.log(`abfss-builder: OK (${SITES.length} sites clean, ${Object.keys(counts).length} baselined files)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
