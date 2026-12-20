/**
 * #4806 — a route guarded by an authorizing route-toolkit wrapper must keep an
 * authorization node in the graph. `withCapability(...)` performs
 * `enforceCapability` inside the toolkit, so the route file has no
 * `enforceCapability(` token; before this fix the route had NO node at all and
 * read as unguarded.
 *
 * What value breaks each test: the `symbol` equality fails (node absent, count 0)
 * if the wrapper recognition is removed from `emitVerdictCalls`.
 */
import { describe, expect, it } from 'vitest';
import { extractRouteNodes } from '../route-nodes';
import type { SourceFile } from '../types';

function route(path: string, text: string): SourceFile {
  return { path: `apps/fiab-console/app/api/${path}/route.ts`, text };
}

const verdictNodes = (files: SourceFile[]) =>
  extractRouteNodes(files, []).nodes.filter((n) => n.kind === 'verdict-call');

describe('authorizing wrappers emit a verdict-call node', () => {
  const cases: [string, string, string][] = [
    [
      'withCapability',
      'admin/gates',
      `import { withCapability } from '@/lib/api/route-toolkit';
export const GET = withCapability('admin.env-config', 'Admin', async (_req, { session }) => {
  return ok({});
});`,
    ],
    [
      'withDlzAccess',
      'dlz/things',
      `import { withDlzAccess } from '@/lib/api/route-toolkit';
export const GET = withDlzAccess(async (_req, { session }) => {
  return ok({});
});`,
    ],
    [
      'withApprovalAuthority',
      'governance/approvals',
      `import { withApprovalAuthority } from '@/lib/api/route-toolkit';
export const POST = withApprovalAuthority(async (_req, { session }) => {
  return ok({});
});`,
    ],
  ];

  for (const [wrapper, path, text] of cases) {
    it(`${wrapper} -> one verdict-call, symbol ${wrapper}, consumed as a refusal`, () => {
      const nodes = verdictNodes([route(path, text)]);
      expect(nodes).toHaveLength(1);
      const facet = nodes[0].facet as { symbol: string; consumption: string };
      expect(facet.symbol).toBe(wrapper);
      expect(facet.consumption).toBe('returned');
    });
  }

  it('a sink behind the wrapper is counted as consumed, not as an escaping path', () => {
    const nodes = verdictNodes([
      route(
        'admin/x',
        `export const PUT = withCapability('admin.env-config', 'Admin', async () => {
  await c.items.upsert({ v: 1 });
  return ok();
});`,
      ),
    ]);
    const facet = nodes[0].facet as { pathsToPrivilegedSink: number; pathsConsumingAsRefusal: number };
    expect(facet.pathsToPrivilegedSink).toBe(1);
    expect(facet.pathsConsumingAsRefusal).toBe(1);
  });

  it('control: a route with no authorizing wrapper and no verdict call emits none', () => {
    expect(verdictNodes([route('open/thing', `export const GET = async () => ok();`)])).toHaveLength(0);
  });

  it('a migration from enforceCapability to withCapability keeps one node', () => {
    const before = verdictNodes([
      route('m/a', `export const GET = async (req) => {\n  const gate = await enforceCapability(s, 'x');\n  if (gate) return gate;\n  return ok();\n};`),
    ]);
    const after = verdictNodes([
      route('m/a', `export const GET = withCapability('x', 'Admin', async () => ok());`),
    ]);
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
  });
});
