/**
 * loom-copilot-maf — Microsoft Agent Framework (MAF) orchestration tier for
 * GCC-High / IL5. A tiny node:http server (no framework deps) that exposes the
 * SAME orchestration contract as the Console's /api/copilot/orchestrate route,
 * but runs the agent loop against Gov AOAI direct.
 *
 *   GET  /health      → { ok, tier:'maf', cloud }
 *   POST /orchestrate → SSE stream of OrchestratorStep (event: step) terminated
 *                       by event: done. Caller passes the trusted x-user-oid
 *                       header (VNet-internal; the Console forwards the signed-in
 *                       user's oid). No MSAL session — this app is internal-only.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { orchestrateMaf } from './agent-loop.js';
import { runAgentInspectMaf } from './agent-run.js';
import { publicErrorMessage } from './safe-error.js';
import { refuseCaller } from './caller.js';
import { isGovCloud } from './cloud-scope.js';

const PORT = parseInt(process.env.PORT || '3100', 10);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    return {};
  }
}

async function handleOrchestrate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const userOid = (req.headers['x-user-oid'] as string | undefined)?.trim();
  if (!userOid) {
    sendJson(res, 401, { ok: false, error: 'x-user-oid header required' });
    return;
  }

  const body = await readJsonBody(req);
  const prompt = (body?.prompt || '').trim();
  if (!prompt) {
    sendJson(res, 400, { ok: false, error: 'prompt is required' });
    return;
  }
  const sessionId =
    // CSPRNG, not Math.random: sessionId keys the MAF conversation, so a
    // guessable value is the handle another caller needs to resume it.
    // `randomUUID` rather than the console's lib/util/random-id — copilot-maf
    // is a SEPARATE package with no path alias into apps/fiab-console.
    body?.sessionId || `sess-maf-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const maxIterations =
    typeof body?.maxIterations === 'number' ? body.maxIterations : undefined;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('session', { sessionId });
  try {
    for await (const step of orchestrateMaf({ prompt, sessionId, userOid, asker: body?.asker, maxIterations })) {
      send('step', step);
      if (step.kind === 'final' || step.kind === 'error') break;
    }
  } catch (e) {
    send('step', { kind: 'error', error: publicErrorMessage(e, 'The MAF orchestration run failed.') });
  } finally {
    send('done', { sessionId });
    res.end();
  }
}

/**
 * POST /agent-run — the Gov backstop for the Foundry Agent Service
 * thread/run/step inspector. Runs a single agent turn (system=instructions,
 * user=question) against Gov AOAI direct and returns an `AgentRunInspection`
 * object byte-identical to the Console's Foundry tier, so the Agents playground
 * + data-agent inspector render identically in GCC-High / IL5.
 *
 *   body { instructions, model?, question, enableTools?, maxIterations? }
 *   → 200 { ok, data: AgentRunInspection }
 * Auth: the shared internal token (caller.ts). x-user-oid names the user the Console signed in.
 */
async function handleAgentRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const userOid = (req.headers['x-user-oid'] as string | undefined)?.trim();
  if (!userOid) {
    sendJson(res, 401, { ok: false, error: 'x-user-oid header required' });
    return;
  }
  const body = await readJsonBody(req);
  const instructions = (body?.instructions || '').trim();
  const question = (body?.question || '').trim();
  if (!question) {
    sendJson(res, 400, { ok: false, error: 'question is required' });
    return;
  }
  const data = await runAgentInspectMaf({
    instructions,
    model: typeof body?.model === 'string' ? body.model : undefined,
    question,
    userOid,
    asker: body?.asker,
    enableTools: body?.enableTools !== false,
    maxIterations: typeof body?.maxIterations === 'number' ? body.maxIterations : undefined,
  });
  sendJson(res, 200, { ok: true, data });
}

const server = createServer((req, res) => {
  const url = (req.url || '').split('?')[0];

  if (req.method === 'GET' && url === '/health') {
    sendJson(res, 200, {
      ok: true,
      tier: 'maf',
      cloud: process.env.AZURE_CLOUD || 'AzureUSGovernment',
      gov: isGovCloud(),
    });
    return;
  }

  const refused = refuseCaller(req.headers['x-loom-internal-token']);
  if (refused) {
    sendJson(res, refused.status, { ok: false, error: refused.error });
    return;
  }

  if (req.method === 'POST' && url === '/orchestrate') {
    handleOrchestrate(req, res).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: publicErrorMessage(e, 'The /orchestrate request failed.') });
      else res.end();
    });
    return;
  }

  if (req.method === 'POST' && url === '/agent-run') {
    handleAgentRun(req, res).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: publicErrorMessage(e, 'The /agent-run request failed.') });
      else res.end();
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`loom-copilot-maf listening on :${PORT} (Gov AOAI direct, tier=maf)`);
});
