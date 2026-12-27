/**
 * The `lakehouse_write` Copilot tool writes to the lake containers only, and not
 * in a Delta log folder. Breaks if either check is dropped, or reads `path` alone.
 */
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock('../adls-client', async (orig) => ({ ...(await orig<any>()), uploadFile: h.upload, pathToHttpsUrl: () => 'https://x' }));
// Who may write is covered by lib/copilot/__tests__/data-service-tools.test.ts.
vi.mock('@/lib/auth/feature-gate', async (orig) => ({ ...(await orig<any>()), isTenantAdmin: () => true }));

import { buildDefaultRegistry } from '../copilot-orchestrator';

const write = (container: unknown, path: string) => {
  const tool = buildDefaultRegistry().list().find((t) => t.name === 'lakehouse_write')!;
  return tool.handler({ container, path, content: 'a' } as any, { userOid: 'admin', asker: { tid: 't', groups: [], authVia: null } } as any) as Promise<{ ok: boolean }>;
};
beforeEach(() => { h.upload.mockReset(); });

it.each([
  ['gold/t/_delta_log', '0.json'], ['gold/t', 'a.csv'], ['gold?x', 'a.csv'], ['other', 'a.csv'], ['', 'a.csv'],
  ['gold', 't/_delta_log/0.json'],
])('refuses %s with %s', async (container, path) => {
  expect(await write(container, path)).toMatchObject({ ok: false, error: expect.stringMatching(/^(The container is one of|Loom does not write files in a _delta_log)/) });
  expect(h.upload).not.toHaveBeenCalled();
});

it.each([['gold'], [['gold']]])('writes a file to the lake container %j, by its name', async (container) => {
  expect(await write(container, 't/a.csv')).toMatchObject({ ok: true });
  expect(h.upload.mock.calls[0].slice(0, 2)).toEqual(['gold', 't/a.csv']);
});
