'use client';

/**
 * Whether an AI Search source's index is approved for agents: the badge on a
 * source card and the lookup the source picker filters with.
 */
import { useEffect, useState } from 'react';
import { Badge, Caption1, makeStyles, tokens } from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';

export type IndexApprovalStatus = 'approved' | 'own-source' | 'not-approved';

export interface IndexApprovals {
  enforced: boolean;
  statuses: Record<string, IndexApprovalStatus>;
}

/** The status route's limit on names per request. */
const BATCH = 100;

/** With no names, answers only whether the list is enforced. */
export async function fetchIndexApprovals(names: string[]): Promise<IndexApprovals> {
  const batches = [names.slice(0, BATCH)];
  for (let i = BATCH; i < names.length; i += BATCH) batches.push(names.slice(i, i + BATCH));
  const answers = await Promise.all(batches.map(fetchBatch));
  return {
    enforced: answers.some((a) => a.enforced),
    statuses: Object.assign({}, ...answers.map((a) => a.statuses)),
  };
}

async function fetchBatch(names: string[]): Promise<IndexApprovals> {
  const query = names.map((n) => `name=${encodeURIComponent(n)}`).join('&');
  const r = await clientFetch(`/api/search-indexes/status?${query}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.ok !== true) throw new Error(j?.error || `Could not read index approvals (HTTP ${r.status})`);
  return { enforced: !!j.enforced, statuses: j.statuses || {} };
}

/** Report-only offers everything; enforced offers approved and own-source. */
export function isPickable(a: IndexApprovals, name: string): boolean {
  return !a.enforced || a.statuses[name] === 'approved' || a.statuses[name] === 'own-source';
}

const useStyles = makeStyles({
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: tokens.spacingHorizontalS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3 },
});

export function IndexApprovalBadge({ name }: { name: string }) {
  const s = useStyles();
  const [state, setState] = useState<IndexApprovals | 'unknown' | null>(null);

  useEffect(() => {
    let live = true;
    setState(null);
    fetchIndexApprovals([name]).then(
      (a) => { if (live) setState(a); },
      () => { if (live) setState('unknown'); },
    );
    return () => { live = false; };
  }, [name]);

  if (!state) return null;
  if (state === 'unknown') {
    return <div className={s.row}><Badge appearance="tint" color="informative">Approval unknown</Badge></div>;
  }
  const status = state.statuses[name];
  if (status === 'approved' || status === 'own-source') {
    return (
      <div className={s.row}>
        <Badge appearance="tint" color="success">{status === 'approved' ? 'Approved for agents' : 'Built from your own data'}</Badge>
      </div>
    );
  }
  return (
    <div className={s.row}>
      <Badge appearance="filled" color={state.enforced ? 'danger' : 'warning'}>Not approved for agents</Badge>
      <Caption1 className={s.hint}>
        {state.enforced
          ? 'The agent skips this source. Ask a tenant admin to approve the index.'
          : 'The agent still uses it for now. Ask a tenant admin to approve the index.'}
      </Caption1>
    </div>
  );
}
