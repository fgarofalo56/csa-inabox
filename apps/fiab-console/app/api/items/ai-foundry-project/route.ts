/**
 * GET  /api/items/ai-foundry-project — list Foundry projects under the hub
 * POST /api/items/ai-foundry-project — create project { name, displayName, description? }
 */
import { NextResponse, type NextRequest } from 'next/server';
import { withSession, withTenantAdmin } from '@/lib/api/route-toolkit';
import { listProjects, createProject, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PROJECT_ADMIN_ONLY = {
  reason: 'AI Foundry projects belong to the hub the whole deployment shares, so only a tenant admin can create or delete them.',
  remediation: 'Ask a tenant admin to do this.',
};

function err(e: any) {
  if (e instanceof NotDeployedError) {
    return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  }
  const status = e instanceof FoundryError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession(async (_req) => {
  try {
    const projects = await listProjects();
    return NextResponse.json({ ok: true, projects });
  } catch (e: any) { return err(e); }
});

export const POST = withTenantAdmin(async (req: NextRequest) => {
  try {
    const body = await req.json();
    if (!body?.name || !body?.displayName) {
      return NextResponse.json({ ok: false, error: 'name and displayName required' }, { status: 400 });
    }
    const project = await createProject(body.name, body.displayName, body.description);
    return NextResponse.json({ ok: true, project });
  } catch (e: any) { return err(e); }
}, PROJECT_ADMIN_ONLY);
