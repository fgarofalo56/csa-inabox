/**
 * `loom-snowflake` — Snowflake browse, bounded read-only query and mirroring
 * through the Loom console. Composes the shared core factory; auth, scope,
 * scrub, audit and error normalization are the core's, unchanged.
 *
 * One tool mutates (`loom.snowflake.mirror.apply`), so the policy allows
 * mutations: that tool needs `read-write` and is a dry run unless `apply:true`.
 */
import { createLoomMcpServer } from '../../core/server.js';
import { resolveAuth } from '../../core/auth.js';
import { snowflakeTools } from './tools.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuditSink, AuthContext } from '../../core/types.js';
import type { AuthzPolicy } from '../../core/authz.js';

export const SNOWFLAKE_SERVER_NAME = 'loom-snowflake';
export const SNOWFLAKE_SERVER_VERSION = '0.1.0';

export const SNOWFLAKE_AUTHZ: AuthzPolicy = { allowMutations: true, server: SNOWFLAKE_SERVER_NAME };

export interface CreateSnowflakeServerOptions {
  /** Pre-resolved auth (tests). When omitted, {@link resolveAuth} runs. */
  auth?: AuthContext | null;
  /** Audit sink override (tests). */
  audit?: AuditSink;
}

/** Build (but do not connect) the loom-snowflake MCP server. */
export async function createSnowflakeServer(opts: CreateSnowflakeServerOptions = {}): Promise<McpServer> {
  const auth = opts.auth !== undefined ? opts.auth : await resolveAuth();
  return createLoomMcpServer({
    name: SNOWFLAKE_SERVER_NAME,
    version: SNOWFLAKE_SERVER_VERSION,
    tools: snowflakeTools(),
    auth,
    audit: opts.audit,
    authz: SNOWFLAKE_AUTHZ,
  });
}
