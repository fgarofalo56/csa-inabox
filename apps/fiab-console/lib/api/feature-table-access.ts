/**
 * Who may use the tables of a feature-table item.
 *
 * On Databricks the rule of every other table applies (`denyTables`): an item
 * the caller can open, or edit for a change, created the table or its schema. On
 * PostgreSQL the feature tables share a database with other data of the Console,
 * so an item uses only the tables it recorded creating. Every other table needs
 * a tenant admin.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyTables } from '@/lib/api/databricks-access';
import { itemRecords, objectRef, type OwnerItem } from '@/lib/azure/created-objects';

type Backend = 'databricks' | 'postgres';

/** The online serving tables are named by Loom. */
export const ONLINE_PREFIX = 'loom_online_';

/** The name parts as PostgreSQL resolves them. A catalog can only be the database Loom is connected to. */
const pgParts = (fullName: string): [string, string] => {
  const parts = fullName.split('.');
  return [parts.at(-2) ?? 'public', parts.at(-1) as string];
};

/** The record of the table on the item that created it. PostgreSQL names keep their case, because Loom quotes them. */
export const featureTableRef = (backend: Backend, fullName: string): string =>
  (backend === 'postgres' ? `pg-table:${pgParts(fullName).join('.')}` : objectRef('dbx-table', fullName));

/** What is wrong with the name for this caller, or null. */
export function featureTableNameProblem(session: SessionPayload, backend: Backend, fullName: string): string | null {
  if (backend === 'databricks') {
    // A shorter name depends on the default catalog and schema of the warehouse.
    if (fullName.split('.').length === 3 || isTenantAdmin(session)) return null;
    return `Use the full name of the table (catalog.schema.table) instead of "${fullName}".`;
  }
  if (fullName.split('.').some((p) => p.length > 63)) return 'A PostgreSQL name can have at most 63 characters.';
  return pgParts(fullName)[1].toLowerCase().startsWith(ONLINE_PREFIX)
    ? `Names that start with "${ONLINE_PREFIX}" are for the online serving tables. Choose another name.` : null;
}

/** A refusal, or null when `session` may read (or change) the table from `item`. */
export async function denyFeatureTable(
  session: SessionPayload, item: OwnerItem, backend: Backend, fullName: string, mode: 'read' | 'write',
): Promise<NextResponse | null> {
  if (backend === 'databricks') return denyTables(session, [fullName], mode);
  if (itemRecords(item, featureTableRef(backend, fullName))) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that this item created the PostgreSQL table "${fullName}", so only a tenant admin can use it here.`,
    remediation: 'Create the table from this item, or ask a tenant admin.',
  });
}
