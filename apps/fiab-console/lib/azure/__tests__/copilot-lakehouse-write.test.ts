/**
 * The `lakehouse_write` Copilot tool writes to the lake containers only, and not
 * in a Delta log folder. Breaks if either check is dropped, or reads `path` alone.
 */
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock('../adls-client', async (orig) => ({ ...(await orig<any>()), uploadFile: h.upload, pathToHttpsUrl: () => 'https://x' }));

import { buildDefaultRegistry } from '../copilot-orchestrator';

const write = (container: unknown, path: string) => {
  const tool = buildDefaultRegistry().list().find((t) => t.name === 'lakehouse_write')!;
  return tool.handler({ container, path, content: 'a' } as any, {} as any) as Promise<{ ok: boolean }>;
};
beforeEach(() => { h.upload.mockReset(); });

it.each([
  ['gold/t/_delta_log', '0.json'], ['gold/t', 'a.csv'], ['gold?x', 'a.csv'], ['other', 'a.csv'], ['', 'a.csv'], [['gold'], 'a.csv'],
  ['gold', 't/_delta_log/0.json'],
])('refuses %s with %s', async (container, path) => {
  expect(await write(container, path)).toMatchObject({ ok: false });
  expect(h.upload).not.toHaveBeenCalled();
});

it('writes a file to a lake container', async () => {
  expect(await write('gold', 't/a.csv')).toMatchObject({ ok: true });
  expect(h.upload.mock.calls[0].slice(0, 2)).toEqual(['gold', 't/a.csv']);
});
