/**
 * Workspace objects (notebooks / folders / files) on the deployment-default
 * Databricks workspace (the Workspace Resources navigator → Notebooks group).
 * Lists a workspace path and creates/deletes notebooks + folders via the real
 * Databricks Workspace REST (api 2.0).
 *
 *   GET    /api/databricks/notebooks?path=/Workspace
 *            → { ok, objects: [{path, object_type, language}] }
 *   POST   /api/databricks/notebooks  body { name, path?, language? }
 *            → import an empty notebook   ( /Workspace/<name> by default )
 *          /api/databricks/notebooks  body { mkdirs:true, path }
 *            → create a folder
 *   DELETE /api/databricks/notebooks?path=/Workspace/foo[&recursive=true]
 *
 * Honest 503 gate when LOOM_DATABRICKS_HOSTNAME is unset. Real REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  databricksConfigGate, listWorkspace, importNotebook, mkdirsWorkspace,
  deleteWorkspaceObject,
} from '@/lib/azure/databricks-client';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import {
  FORCE_DELETE_ADMIN_ONLY, createDatabricksObject, deleteDatabricksObject, denyDatabricksObject, denyDatabricksWork,
} from '@/lib/api/databricks-access';
import { normalizeDbxPath } from '@/app/api/items/databricks-notebook/_lib/notebook-path-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = databricksConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Databricks workspace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  return null;
}

const LANGS = new Set(['PYTHON', 'SQL', 'SCALA', 'R']);
const STARTER: Record<string, string> = {
  PYTHON: '# Databricks notebook source\n',
  SQL: '-- Databricks notebook source\n',
  SCALA: '// Databricks notebook source\n',
  R: '# Databricks notebook source\n',
};

export const GET = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const path = req.nextUrl.searchParams.get('path') || '/Workspace';
  try {
    const raw = await listWorkspace(path);
    const objects = raw.map((o) => ({
      path: o.path,
      // derive a friendly leaf name from the path
      name: o.path.split('/').filter(Boolean).pop() || o.path,
      object_type: o.object_type,
      language: o.language,
    }));
    return NextResponse.json({ ok: true, path, objects });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));

  // Folder create
  if (body?.mkdirs === true) {
    const path = normalizeDbxPath(body?.path);
    if (!path) return NextResponse.json({ ok: false, error: 'an absolute path is required for mkdirs' }, { status: 400 });
    const denied = await denyDatabricksWork(req, session); if (denied) return denied;
    try {
      await mkdirsWorkspace(path);
      return NextResponse.json({ ok: true, path });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  }

  // Notebook import (empty starter)
  const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
  const parent: string = (typeof body?.path === 'string' && body.path.trim()) || '/Workspace';
  const language = (typeof body?.language === 'string' ? body.language.toUpperCase() : 'PYTHON');
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  if (!LANGS.has(language)) return NextResponse.json({ ok: false, error: 'language must be PYTHON|SQL|SCALA|R' }, { status: 400 });
  const nbPath = normalizeDbxPath(`${parent}/${name}`);
  if (!nbPath) return NextResponse.json({ ok: false, error: 'path must be absolute, without ".."' }, { status: 400 });
  try {
    const r = await createDatabricksObject(req, session, 'path', nbPath, () => importNotebook(nbPath, language as any, STARTER[language], false));
    if ('denied' in r) return r.denied;
    return NextResponse.json({ ok: true, notebook: { path: nbPath, language } });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const path = normalizeDbxPath(req.nextUrl.searchParams.get('path'));
  const recursive = req.nextUrl.searchParams.get('recursive') === 'true';
  if (!path) return NextResponse.json({ ok: false, error: 'an absolute path query param is required' }, { status: 400 });
  const denied = recursive
    ? requireTenantAdmin(session, FORCE_DELETE_ADMIN_ONLY)
    : await denyDatabricksObject(session, 'path', path);
  if (denied) return denied;
  try {
    await deleteDatabricksObject('path', path, () => deleteWorkspaceObject(path, recursive));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
