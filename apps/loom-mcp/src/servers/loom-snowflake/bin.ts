#!/usr/bin/env node
/**
 * `loom-snowflake-mcp` — stdio entry point. Diagnostics go to stderr; stdout is
 * the protocol stream.
 *
 * Auth comes from the `loom` CLI credential store or `LOOM_API_URL` +
 * `LOOM_TOKEN`. The console routes behind these tools read only the session
 * cookie, so an API token is refused by the console with HTTP 401.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSnowflakeServer, SNOWFLAKE_SERVER_NAME, SNOWFLAKE_SERVER_VERSION } from './server.js';

async function main(): Promise<void> {
  const server = await createSnowflakeServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[${SNOWFLAKE_SERVER_NAME}] MCP server v${SNOWFLAKE_SERVER_VERSION} ready on stdio\n`);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`[${SNOWFLAKE_SERVER_NAME}] fatal: ${msg}\n`);
  process.exit(1);
});
