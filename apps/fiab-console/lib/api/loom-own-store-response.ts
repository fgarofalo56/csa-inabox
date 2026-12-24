import { NextResponse } from 'next/server';

/** The answer for a `LoomOwnStoreError` (403) or an `EndpointRefusedError` (its status); null for any other error. */
export function ownStoreResponse(e: unknown): NextResponse | null {
  const err = e as { code?: unknown; message?: unknown; status?: unknown } | null | undefined;
  if (err?.code === 'endpoint_refused') {
    const status = typeof err.status === 'number' ? err.status : 403;
    return NextResponse.json({ ok: false, code: err.code, error: String(err.message), status }, { status });
  }
  if (err?.code !== 'loom_own_store' && err?.code !== 'database_list_unreadable') return null;
  return NextResponse.json(
    { ok: false, code: err.code, error: String(err.message), status: 403 },
    { status: 403 },
  );
}
