/**
 * Which data source of a paginated report (RDL) a caller may run.
 *
 * Loom runs the queries of a report with its own identity, and people write them:
 *
 *   - Analysis Services (`asazure://`): tenant admins;
 *   - SQL, on serverless and on the shared pool: the person who wrote it needs the
 *     Scale role. For a definition from the request that is the caller; for the
 *     stored one it is the person who last saved it, and then everyone who can
 *     open the report may run it;
 *   - a Power BI dataset is read with the caller's own account
 *     (`lib/auth/own-account`), so it needs no rule here.
 */
import { denyReportSaver, type ProjectItem } from '@/lib/api/project-saver';
import { denyUnlessTenantAdmin, denyWithoutScaleRole } from '@/lib/api/scale-role';
import type { SessionPayload } from '@/lib/auth/session';
import type { RdlSourceKind } from '@/lib/azure/paginated-report-renderer';

/**
 * A refusal, or null when `session` may run the queries of a report on this kind
 * of source. `stored` is the saved report; null for a definition from the request.
 */
export const denyReportSource = (session: SessionPayload, stored: ProjectItem | null) => async (kind: RdlSourceKind): Promise<Response | null> => {
  if (kind === 'analysis-services') {
    return denyUnlessTenantAdmin(
      session,
      'This report reads an Analysis Services model with Loom\'s own identity, so only a tenant admin can render it.',
      'Ask a tenant admin to render it.',
    );
  }
  const writer = (s: SessionPayload) =>
    denyWithoutScaleRole(s, 'This definition runs SQL with Loom\'s own identity, so rendering it needs the Scale role.');
  return stored ? denyReportSaver(session, stored, writer) : writer(session);
};
