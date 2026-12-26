/**
 * The access rule of the dedicated SQL pool that every warehouse item shares.
 *
 * The Console runs statements there with its own rights, so SQL that a caller
 * writes needs the Scale role.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { denyWithoutScaleRole } from '@/lib/api/scale-role';

/** True for the Scale role, which tenant admins hold. */
export const mayRunPoolSql = async (session: SessionPayload | null): Promise<boolean> =>
  !!session && !(await denyIfNoDlzAccess(session, 'scaling'));

/** A refusal, or null when `session` may run its own SQL on the shared pool as the Console. */
export const denyPoolSql = (session: SessionPayload): Promise<NextResponse | null> =>
  denyWithoutScaleRole(session, 'Running SQL on the shared pool needs the Scale role.');
