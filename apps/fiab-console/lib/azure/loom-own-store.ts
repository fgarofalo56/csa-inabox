/**
 * Which Cosmos account and databases are Loom's OWN store.
 *
 * A leaf module (no Azure SDK imports) so the Loom Cosmos client and the Cosmos
 * navigator routes resolve the same answer from the same configuration.
 */

/** The database the Loom Cosmos client opens. */
export function loomStoreDatabaseId(): string {
  return process.env.LOOM_COSMOS_DATABASE || 'loom';
}

/** Every database a Loom store opens on the `LOOM_COSMOS_ENDPOINT` account. */
function loomOwnedDatabaseIds(): string[] {
  return [
    loomStoreDatabaseId(),
    // lib/azure/scheduler-store.ts and business-events-store.ts
    process.env.LOOM_COSMOS_DB || 'loom',
    // lib/azure/direct-lake-config-store.ts
    process.env.LOOM_DIRECT_LAKE_COSMOS_DB || 'direct-lake-config',
  ];
}

/** The account name is the first host label of a Cosmos endpoint. */
function accountOfEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    return url.hostname.split('.')[0].toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when the navigator's account is the one holding Loom's store. The control
 * plane addresses the account by `LOOM_COSMOS_ACCOUNT` and the data plane may be
 * pinned by `LOOM_COSMOS_ACCOUNT_ENDPOINT`; a match on either counts.
 */
function navigatorTargetsLoomAccount(): boolean {
  const own = accountOfEndpoint(process.env.LOOM_COSMOS_ENDPOINT);
  if (!own) return false;
  return (
    process.env.LOOM_COSMOS_ACCOUNT?.toLowerCase() === own ||
    accountOfEndpoint(process.env.LOOM_COSMOS_ACCOUNT_ENDPOINT) === own
  );
}

/** True when `db`, reached through the navigator, is one of Loom's own databases. */
export function isLoomOwnedDatabase(db: string): boolean {
  if (!navigatorTargetsLoomAccount()) return false;
  const wanted = db.trim().toLowerCase();
  return loomOwnedDatabaseIds().some((id) => id.toLowerCase() === wanted);
}
