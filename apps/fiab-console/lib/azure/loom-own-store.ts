/**
 * Which Cosmos account and databases are Loom's OWN store, and the refusal the
 * two navigator clients raise for them.
 *
 * A leaf module (no Azure SDK imports) so the Loom Cosmos client, the navigator
 * clients and the routes resolve the same answer from the same configuration.
 */

/** Raised before any network call. Routes turn it into a 403 `loom_own_store`. */
export class LoomOwnStoreError extends Error {
  readonly status = 403 as const;
  readonly code: 'loom_own_store' | 'database_list_unreadable' = 'loom_own_store';
  constructor(message: string) {
    super(message);
    this.name = 'LoomOwnStoreError';
  }
}

/**
 * The refusal when the account's database list cannot be read. It says nothing
 * about whose database was named; callers treat it like any other refusal.
 */
export class DatabaseListUnreadableError extends LoomOwnStoreError {
  override readonly code = 'database_list_unreadable' as const;
}

/** Only the tenant-admin navigator routes pass this, and it covers reads only. */
export interface OwnStoreAccess {
  ownStoreRead?: boolean;
}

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
export function navigatorUsesLoomAccount(): boolean {
  const own = accountOfEndpoint(process.env.LOOM_COSMOS_ENDPOINT);
  if (!own) return false;
  return (
    process.env.LOOM_COSMOS_ACCOUNT?.toLowerCase() === own ||
    accountOfEndpoint(process.env.LOOM_COSMOS_ACCOUNT_ENDPOINT) === own
  );
}

/** True when `db`, reached through the navigator, is one of Loom's own databases. */
export function isLoomOwnedDatabase(db: string): boolean {
  if (!navigatorUsesLoomAccount()) return false;
  const wanted = db.trim().toLowerCase();
  return loomOwnedDatabaseIds().some((id) => id.toLowerCase() === wanted);
}

/** Undo any layers of percent-encoding and padding before judging a shape. */
function canonical(value: string): string {
  let current = value;
  for (let i = 0; i < 5; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return current.trim().replace(/\/+$/, '');
}

/** A database `_rid` is base64 of 4 bytes; a container `_rid` of 8 bytes. */
const DATABASE_RID = /^[A-Za-z0-9+-]{6}==$/;
const CONTAINER_RID = /^[A-Za-z0-9+-]{11}=$/;

/**
 * The synchronous half of the check, for one database (and container) named in a
 * request. Throws for a refusal. Returns true when the account is Loom's and the
 * database is not one of Loom's, so a caller that addresses the data plane must
 * still confirm the name against the account's database list.
 */
export function checkLoomStoreTarget(
  target: { db: string; container?: string },
  access: { write: boolean } & OwnStoreAccess,
): boolean {
  const { db, container } = target;
  if (!navigatorUsesLoomAccount()) return false;
  if (isLoomOwnedDatabase(db)) {
    if (!access.write && access.ownStoreRead) return false;
    throw new LoomOwnStoreError(
      access.write
        ? `"${db}" is a database CSA Loom stores its own data in. It cannot be changed here.`
        : `"${db}" is a database CSA Loom stores its own data in. It cannot be opened here.`,
    );
  }
  if (DATABASE_RID.test(canonical(db)) || (container !== undefined && CONTAINER_RID.test(canonical(container)))) {
    throw new LoomOwnStoreError('On this account, databases and containers are addressed by name, not by resource id.');
  }
  return true;
}
