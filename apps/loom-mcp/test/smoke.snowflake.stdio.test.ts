/**
 * Smoke test for the shipped `loom-snowflake` binary over real stdio, against a
 * console stand-in on localhost that counts the requests it receives.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(here, '../dist/servers/loom-snowflake/bin.js');

test('stdio: loom-snowflake lists its tools, sends a SELECT and not a CREATE', { timeout: 30_000 }, async () => {
  let requests = 0;
  const consoleStub = createServer((_req, res) => {
    requests++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, data: { columns: [{ name: 'X' }], rows: [['from-stub']] }, truncated: false }));
  });
  await new Promise<void>((resolve) => consoleStub.listen(0, '127.0.0.1', resolve));
  const { port } = consoleStub.address() as AddressInfo;
  const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-mcp-snowflake-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: {
      ...getDefaultEnvironment(),
      LOOM_CONFIG_DIR: emptyHome,
      LOOM_API_URL: `http://127.0.0.1:${port}`,
      LOOM_TOKEN: 'loom_pat_TESTID_secret',
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'loom-mcp-smoke', version: '0.0.0' });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 12);
    assert.ok(tools.every((t) => t.name.startsWith('loom.snowflake.')));
    assert.ok(!tools.some((t) => /credential/i.test(t.name)));

    const refused = await client.callTool({
      name: 'loom.snowflake.query',
      arguments: { connectionId: 'c', sql: 'CREATE TABLE t (id int)' },
    });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /Statement refused/);
    assert.equal(requests, 0);

    const read = await client.callTool({
      name: 'loom.snowflake.query',
      arguments: { connectionId: 'c', sql: 'SELECT 1' },
    });
    assert.notEqual(read.isError, true);
    assert.match(JSON.stringify(read.content), /from-stub/);
    assert.equal(requests, 1);
  } finally {
    await client.close().catch(() => {});
    consoleStub.close();
    await fs.rm(emptyHome, { recursive: true, force: true }).catch(() => {});
  }
});
