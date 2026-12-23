/**
 * Access steps of POST /api/dab/deploy-source: the server's Entra admin, and
 * the Console identity's own access inside the new database.
 */
import { executeQuery, getAadAdmin, getDatabase, setAadAdmin, type AadAdmin } from '@/lib/azure/azure-sql-client';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A registration / permission step result the UI lists honestly. */
export interface StepResult {
  step: string;
  state: 'done' | 'gated' | 'error' | 'skipped';
  detail: string;
  gate?: { missing: string };
}

/** Why the requested admin group cannot be applied; `null` when nothing would be replaced. */
export function adminConflict(existing: AadAdmin | null, requestedSid: string | undefined, server: string): string | null {
  if (!existing?.sid || !requestedSid || existing.sid.toLowerCase() === requestedSid.toLowerCase()) return null;
  return `Server ${server} already has the Entra admin '${existing.login || existing.sid}', and Loom does not replace it. `
    + 'Leave the admin group blank to create the database under the existing admin, or change the admin in the Azure portal first.';
}

/**
 * Set the server's Entra admin when it has none; otherwise leave it as it is.
 * The admin is read right before the write, and again after it.
 */
export async function applyServerAdmin(
  server: string,
  requested: AadAdmin | null,
): Promise<StepResult> {
  const step = 'grant-admin';
  let existing: AadAdmin | null;
  try {
    existing = await getAadAdmin(server);
  } catch (e: any) {
    return { step, state: 'error', detail: `The Entra admin of server ${server} was not changed, because Loom could not read it: ${e?.message || e}` };
  }
  if (existing?.sid) {
    return { step, state: 'skipped', detail: `Server ${server} keeps its Entra admin '${existing.login || existing.sid}'.` };
  }
  if (!requested || !GUID_RE.test(requested.sid)) {
    return {
      step, state: 'gated', gate: { missing: 'adminGroupSid' },
      detail: 'Your session has no Entra object id to use as admin; supply an admin group object id instead.',
    };
  }
  try {
    await setAadAdmin(server, requested);
  } catch (e: any) {
    return { step, state: 'error', detail: `Setting the Entra admin failed: ${e?.message || e}` };
  }
  let after: AadAdmin | null;
  try {
    after = await getAadAdmin(server);
  } catch (e: any) {
    return { step, state: 'error', detail: `Azure accepted '${requested.login}' as the Entra admin of server ${server}, but Loom could not read it back: ${e?.message || e}` };
  }
  if (after?.sid?.toLowerCase() !== requested.sid.toLowerCase()) {
    return {
      step, state: 'error',
      detail: `Loom set the Entra admin of server ${server} to '${requested.login}', but Azure now reports ${after?.sid ? `'${after.login || after.sid}'` : 'none'}. Check the server's Entra admin in the Azure portal.`,
    };
  }
  return {
    step, state: 'done',
    detail: `Set the Entra admin of server ${server} to '${requested.login}'. It had none when Loom checked just before; an admin set by someone else between that check and this change would have been replaced.`,
  };
}

/** The SID Azure SQL derives from an application's client id. */
export function clientIdToSqlSid(clientId: string): string {
  const [a, b, c, d, e] = clientId.toLowerCase().split('-');
  const swap = (h: string) => (h.match(/../g) ?? []).reverse().join('');
  return `0x${swap(a)}${swap(b)}${swap(c)}${d}${e}`;
}

function consoleIdentityName(): string {
  const fromId = (process.env.LOOM_UAMI_RESOURCE_ID || '').trim().split('/').pop() || '';
  return fromId || (process.env.LOOM_UAMI_NAME || '').trim();
}

/** ARM accepts the create before the database takes connections: wait up to a minute for it. */
async function waitUntilOnline(server: string, database: string, pollMs: number): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    const status = await getDatabase(server, database).then((d) => d.status, () => undefined);
    if (status === 'Online') return;
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}

/**
 * Give the Console identity its own user in the new database. This works when
 * that identity can already administer the server (it is the Entra admin or a
 * member of the admin group). When it cannot sign in, the step carries the SQL
 * for the server's admin to run.
 */
export async function grantConsoleAccess(server: string, database: string, pollMs = 5_000): Promise<StepResult> {
  const step = 'database-access';
  const name = consoleIdentityName();
  const clientId = (process.env.LOOM_UAMI_CLIENT_ID || '').trim();
  await waitUntilOnline(server, database, pollMs);
  try {
    await executeQuery(server, database, 'SELECT 1 AS ok');
  } catch (e: any) {
    return {
      step, state: 'gated', gate: { missing: 'a database user for the Loom identity' },
      detail: `The database exists, but Loom could not sign in to it (${e?.message || e}). `
        + `As the server's Entra admin, run on '${database}': `
        + `CREATE USER ${name ? bracket(name) : '[<Loom managed identity name>]'} FROM EXTERNAL PROVIDER; then add it to db_datareader and db_datawriter.`,
    };
  }
  if (!name || !GUID_RE.test(clientId)) {
    return { step, state: 'done', detail: `Loom can use '${database}' through the server's Entra admin.` };
  }
  const user = bracket(name);
  try {
    await executeQuery(
      server,
      database,
      `IF DATABASE_PRINCIPAL_ID(N'${escapeSqlLiteral(name)}') IS NULL CREATE USER ${user} WITH SID = ${clientIdToSqlSid(clientId)}, TYPE = E;\n`
        + `ALTER ROLE db_datareader ADD MEMBER ${user};\nALTER ROLE db_datawriter ADD MEMBER ${user};`,
    );
    return { step, state: 'done', detail: `Added the Loom identity '${name}' to '${database}' with read and write access.` };
  } catch (e: any) {
    return {
      step, state: 'done',
      detail: `Loom can use '${database}' through the server's Entra admin. It has no database user of its own: ${e?.message || e}`,
    };
  }
}
