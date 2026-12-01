/**
 * GUARD (#5550) — no Copilot AOAI call site may build its own `/openai/...`
 * URL from a RAW endpoint. With LOOM_AOAI_VIA_APIM on, every call must take the
 * endpoint from a RESOLVED call target (`call.endpoint`, produced by
 * `resolveAoaiCallTarget` / `gatewayFetch` in aoai-apim-gateway.ts). A site that
 * interpolates `target.endpoint` / `endpoint` straight into `/openai/deployments`
 * silently bypasses the gateway (token limits, metrics, circuit breaking).
 *
 * Population is derived from the filesystem on every run (lib/ + app/), so a new
 * call site is in scope the moment it lands. Scope is the SHAPE
 * `${<expr>}/openai/(deployments|v1)` on a non-comment line — that is how every
 * AOAI data-plane URL in this app is built. A bypass written without that shape
 * (e.g. a hard-coded host) is NOT caught; that is a known ceiling.
 *
 * What value breaks it: any code line `${target.endpoint}/openai/deployments/...`
 * outside ALLOWED_DIRECT. The positive controls below prove the scanner SEES one.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..', '..');

/** `${expr}/openai/deployments` or `${expr}/openai/v1` — captures expr. */
export const RAW_ENDPOINT_URL = /\$\{\s*([^}]+?)\s*\}\/openai\/(?:deployments|v1)\b/;

/** The only interpolation that is gateway-resolved. */
const RESOLVED = /^call\.endpoint$/;

/**
 * Files that DELIBERATELY call a user-selected Foundry/AOAI account directly
 * (not the Loom gateway pool). Each needs a reason; adding a Copilot site here
 * defeats the guard.
 */
export const ALLOWED_DIRECT: Record<string, string> = {
  'lib/azure/foundry-cs-client.ts':
    'Foundry hub/playground/evals/fine-tuning/images/audio: operator-selected account (AccountSelector), management-plane style calls the loom-aoai gateway API does not expose.',
};

export function findRawEndpointSites(file: string, text: string): Array<{ file: string; line: number; expr: string }> {
  const hits: Array<{ file: string; line: number; expr: string }> = [];
  text.split(/\r?\n/).forEach((ln, i) => {
    if (/^\s*(\*|\/\/|\/\*)/.test(ln)) return; // doc / line comment
    const m = RAW_ENDPOINT_URL.exec(ln);
    if (m && !RESOLVED.test(m[1])) hits.push({ file, line: i + 1, expr: m[1] });
  });
  return hits;
}

function walk(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.next', '__tests__', 'deploy-templates', 'docs'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
}

function scanTree(): Array<{ file: string; line: number; expr: string }> {
  const files: string[] = [];
  walk(path.join(ROOT, 'lib'), files);
  walk(path.join(ROOT, 'app'), files);
  const all: Array<{ file: string; line: number; expr: string }> = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    all.push(...findRawEndpointSites(rel, fs.readFileSync(f, 'utf8')));
  }
  return all;
}

/** The Copilot call sites that must resolve through the gateway (#5550 census). */
const GATEWAY_SITES = [
  'lib/azure/aoai-chat-client.ts',
  'lib/azure/copilot-orchestrator.ts',
  'lib/azure/help-copilot-orchestrator.ts',
  'lib/azure/copilot-router.ts',
  'lib/azure/ai-functions-client.ts',
  'lib/azure/data-agent-client.ts',
  'lib/azure/dataflow-engine-client.ts',
  'lib/copilot/ops-tools.ts',
  'lib/copilot/pipeline-tools.ts',
  'app/api/copilot/complete/route.ts',
  'app/api/items/azure-sql-database/[id]/copilot/route.ts',
];

describe('AOAI gateway bypass guard (#5550)', () => {
  it('scanner POSITIVE CONTROL: sees a planted raw-endpoint call site', () => {
    const planted = 'const url = `${target.endpoint}/openai/deployments/${dep}/chat/completions`;';
    const hits = findRawEndpointSites('planted.ts', planted);
    expect(hits).toHaveLength(1);
    expect(hits[0].expr).toBe('target.endpoint');
    // …and the shape the fix uses is NOT flagged (negative control).
    expect(findRawEndpointSites('ok.ts', 'const u = `${call.endpoint}/openai/deployments/x`;')).toHaveLength(0);
    // …and a comment is not a call site.
    expect(findRawEndpointSites('c.ts', ' * POST {endpoint}/openai/deployments/{d} ${endpoint}/openai/v1')).toHaveLength(0);
  });

  it('no file outside ALLOWED_DIRECT builds /openai/... from a raw endpoint', () => {
    const offenders = scanTree().filter((h) => !(h.file in ALLOWED_DIRECT));
    expect(
      offenders,
      `raw AOAI endpoint interpolation bypasses the APIM gateway — use resolveAoaiCallTarget/gatewayFetch: ${JSON.stringify(offenders)}`,
    ).toEqual([]);
  });

  it('every ALLOWED_DIRECT entry still has a reason and still contains a raw site (no stale allowlist)', () => {
    const live = new Set(scanTree().map((h) => h.file));
    for (const [f, reason] of Object.entries(ALLOWED_DIRECT)) {
      expect(reason.length, `${f} needs a reason`).toBeGreaterThan(20);
      expect(live.has(f), `${f} no longer has a raw site — drop it from ALLOWED_DIRECT`).toBe(true);
    }
  });

  it.each(GATEWAY_SITES)('%s resolves through the gateway resolver', (rel) => {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    expect(text, `${rel} must call resolveAoaiCallTarget or gatewayFetch`).toMatch(/resolveAoaiCallTarget\(|gatewayFetch\(/);
  });
});
