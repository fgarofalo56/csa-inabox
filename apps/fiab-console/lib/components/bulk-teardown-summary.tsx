/**
 * What a "Delete everything" did in Azure, for the message bar shown after
 * workspaces are deleted. A resource that could not be removed is named with its
 * reason: once the workspace is gone, this is the only place the user can see it.
 */
import type { TeardownOutcome, TeardownResourceResult } from '@/lib/azure/resource-teardown';

type Teardown = Record<string, TeardownOutcome[]> | undefined;

function rows(teardown: Teardown): TeardownResourceResult[] {
  return Object.values(teardown ?? {}).flat().flatMap((o) => o.resources);
}

/** The Azure resources that are still there because removing them failed. */
export function teardownFailures(teardown: Teardown): TeardownResourceResult[] {
  return rows(teardown).filter((r) => r.result === 'error');
}

export function BulkTeardownSummary({ teardown }: { teardown: Teardown }) {
  if (!teardown) return null;
  const all = rows(teardown);
  const count = (result: TeardownResourceResult['result']) => all.filter((r) => r.result === result).length;
  const failures = teardownFailures(teardown);
  return (
    <>
      {' '}Azure teardown: {count('deleted')} deleted
      {count('not_found') > 0 ? `, ${count('not_found')} already gone` : ''}
      {count('skipped') > 0 ? `, ${count('skipped')} retained` : ''}
      {failures.length > 0 ? `, ${failures.length} failed` : ''}.
      {failures.length > 0 && (
        <> Still in Azure: {failures.map((r) => `${r.kind} ${r.ref} (${r.error || 'no reason given'})`).join('; ')}.</>
      )}
    </>
  );
}
