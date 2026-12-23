import { NextResponse } from 'next/server';
import { isLoomInternalIndex, LOOM_INTERNAL_INDEX_REFUSAL } from '@/lib/azure/loom-internal-indexes';

/** Applies to every caller and every backend. */
export function internalIndexRefusal(name: string): NextResponse | null {
  if (!isLoomInternalIndex(name)) return null;
  return NextResponse.json({ ok: false, code: 'loom_internal_index', error: LOOM_INTERNAL_INDEX_REFUSAL }, { status: 403 });
}
