import type { NextResponse } from 'next/server';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';

/** Throw a refusal response as an `EndpointRefusedError`, for code outside a route; nothing for null. */
export async function throwRefusal(denied: NextResponse | null): Promise<void> {
  if (!denied) return;
  const body = (await denied.json()) as { reason?: string; error?: string; remediation?: string };
  throw new EndpointRefusedError([body.reason ?? body.error, body.remediation].filter(Boolean).join(' '), denied.status);
}
