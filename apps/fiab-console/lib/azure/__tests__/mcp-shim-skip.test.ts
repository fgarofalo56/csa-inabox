/** A tool server that does not answer must not slow down every question. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const listMcpTools = vi.fn();
vi.mock('../mcp-client', () => ({
  listMcpTools: (...a: unknown[]) => listMcpTools(...a),
  callMcpTool: vi.fn(),
}));
vi.mock('../mcp-config-store', () => ({
  listMcpServers: async () => [
    { name: 'Down', endpoint: 'https://down.example/mcp', authMethod: 'none' },
    { name: 'Up', endpoint: 'https://up.example/mcp', authMethod: 'none' },
  ],
}));
vi.mock('../pbi-user-token-store', () => ({ getPbiUserToken: vi.fn() }));
vi.mock('../mcp-obo-token-store', () => ({ getUserOboToken: vi.fn() }));

import { buildMcpShim, _resetMcpSkips } from '../mcp-shim';

const asked = () => listMcpTools.mock.calls.map((c) => c[0]);

describe('buildMcpShim: a server that failed', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    _resetMcpSkips();
    listMcpTools.mockReset().mockImplementation(async (endpoint: string) => {
      if (endpoint.startsWith('https://down.')) throw new Error('This operation was aborted');
      return [{ name: 'search' }];
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is left out for ten minutes, for that user only, while the others keep working', async () => {
    const register = vi.fn();
    const reg = { register } as never;
    await buildMcpShim(reg, 'user-1');
    expect(asked()).toEqual(['https://down.example/mcp', 'https://up.example/mcp']);

    listMcpTools.mockClear();
    await buildMcpShim(reg, 'user-1');
    // Breaks if the failure is not remembered: 'down' would be asked, and waited for, again.
    expect(asked()).toEqual(['https://up.example/mcp']);
    expect(register.mock.calls.map((c) => c[0].name)).toEqual(['mcp_Up_search', 'mcp_Up_search']);

    listMcpTools.mockClear();
    await buildMcpShim(reg, 'user-2');
    expect(asked()).toContain('https://down.example/mcp');

    listMcpTools.mockClear();
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await buildMcpShim(reg, 'user-1');
    // Breaks if a failure is remembered for good.
    expect(asked()).toContain('https://down.example/mcp');
  });
});
