'use client';

/**
 * The /admin "AI Search indexes" page: which indexes data agents and chat may
 * ground on. Real data from GET /api/admin/search-indexes; every button posts
 * to the same route.
 */
import { useState } from 'react';
import NextLink from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  makeStyles, tokens, Badge, Body1, Button, Caption1, Spinner, Subtitle2,
  Dialog, DialogSurface, DialogBody, DialogTitle, DialogContent, DialogActions,
  MessageBar, MessageBarBody, MessageBarTitle, MessageBarActions,
} from '@fluentui/react-components';
import { DatabaseSearch24Regular, ShieldCheckmark24Regular } from '@fluentui/react-icons';
import { clientFetch } from '@/lib/client-fetch';
import { EmptyState } from '@/lib/components/empty-state';
import { LoomDataTable, type LoomColumn } from '@/lib/components/ui/loom-data-table';
import { SignInRequired } from '@/lib/components/sign-in-required';
import type { IndexInventory, IndexRow } from '@/lib/azure/search-index-discovery';

const ENDPOINT = '/api/admin/search-indexes';

type Inventory = IndexInventory & { ok: boolean };

const useStyles = makeStyles({
  root: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM, minWidth: 0 },
  mode: {
    display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: tokens.spacingHorizontalL,
    paddingTop: tokens.spacingVerticalM, paddingBottom: tokens.spacingVerticalM,
    paddingLeft: tokens.spacingHorizontalL, paddingRight: tokens.spacingHorizontalL,
    borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
    minWidth: 0,
  },
  modeIcon: { display: 'flex', flexShrink: 0, color: tokens.colorBrandForeground1 },
  modeText: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS, flexGrow: 1, minWidth: 0 },
  cell: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXXS, minWidth: 0 },
  badges: { display: 'flex', flexWrap: 'wrap', gap: tokens.spacingHorizontalXS, minWidth: 0 },
  hint: { color: tokens.colorNeutralForeground3, overflowWrap: 'anywhere' },
  list: { marginTop: tokens.spacingVerticalS, marginBottom: 0 },
});

/** In use without an approval: what Enforce would start skipping. */
export function unapprovedInUse(rows: IndexRow[]): IndexRow[] {
  return rows.filter((r) => !r.approval && r.users.length > 0);
}

function statusOf(r: IndexRow): string {
  if (r.approval) return 'Approved';
  return r.users.length > 0 ? 'In use, not approved' : 'Not approved';
}

function ReadFailure({ reason, onRetry }: { reason?: string; onRetry: () => void }) {
  if (reason === 'unauthenticated') return <SignInRequired />;
  const forbidden = reason === 'forbidden';
  return (
    <MessageBar intent={forbidden ? 'warning' : 'error'} layout="multiline">
      <MessageBarBody>
        <MessageBarTitle>{forbidden ? 'Tenant admins only' : 'Search indexes unavailable'}</MessageBarTitle>
        {forbidden ? 'Only a tenant admin can see and change this list.' : reason || 'The list could not be read.'}
      </MessageBarBody>
      <MessageBarActions>
        <Button onClick={onRetry}>Retry</Button>
      </MessageBarActions>
    </MessageBar>
  );
}

export function AdminSearchIndexesPane() {
  const s = useStyles();
  const q = useQuery({
    queryKey: ['admin-search-indexes'],
    queryFn: async () => {
      const r = await clientFetch('/api/admin/search-indexes');
      const j = await r.json();
      if (!j?.ok) throw new Error(j?.error || 'The list could not be read.');
      return j as Inventory;
    },
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const post = async (body: { action: string; index?: string }) => {
    setBusy(body.index || body.action);
    setFailure(null);
    try {
      const res = await clientFetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.ok !== true) throw new Error(json?.error || `HTTP ${res.status}`);
      await q.refetch();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (q.isLoading) return <Spinner label="Reading indexes and who uses them…" />;
  if (q.isError || !q.data) {
    return <ReadFailure reason={q.error?.message} onRetry={() => void q.refetch()} />;
  }
  const data = q.data;

  const rows = data.indexes ?? [];
  const incomplete = data.incomplete ?? [];
  const complete = incomplete.length === 0;
  const affected = unapprovedInUse(rows);

  const columns: LoomColumn<IndexRow>[] = [
    {
      key: 'name', label: 'Index', filterType: 'text', getValue: (r) => r.name,
      render: (r) => (
        <div className={s.cell}>
          <Body1>{r.name}</Body1>
          {!r.live && complete && <Caption1 className={s.hint}>Not on the search service</Caption1>}
          {r.builtFrom && (
            <Caption1 className={s.hint}>
              Built from {r.builtFrom.itemType} &ldquo;{r.builtFrom.name}&rdquo;; people who can read it can use it
            </Caption1>
          )}
        </div>
      ),
    },
    {
      key: 'status', label: 'Status', filterType: 'select', getValue: statusOf,
      render: (r) => (
        <div className={s.cell}>
          <div className={s.badges}>
            <Badge appearance="tint" color={r.approval ? 'success' : r.users.length ? 'warning' : 'informative'}>
              {statusOf(r)}
            </Badge>
          </div>
          {r.approval && (
            <Caption1 className={s.hint}>
              {r.approval.approvedByName || r.approval.approvedBy}, {new Date(r.approval.approvedAt).toLocaleDateString()}
            </Caption1>
          )}
        </div>
      ),
    },
    {
      key: 'users', label: 'Used by', filterType: 'text', getValue: (r) => r.users.map((u) => `${u.name} ${u.owner || ''}`).join(' '),
      render: (r) => (
        <div className={s.cell}>
          {r.users.length === 0 && (
            <Caption1 className={s.hint}>{complete ? 'No use found' : 'Unknown: the scan is incomplete'}</Caption1>
          )}
          {r.users.map((u, i) => (
            <Caption1 key={`${u.kind}-${u.itemId || u.name}-${i}`}>
              {u.itemId
                ? <NextLink href={`/items/${u.kind}/${u.itemId}`}>{u.name}</NextLink>
                : u.name}
              <span className={s.hint}> {u.kind}{u.owner ? `, ${u.owner}` : ''}</span>
            </Caption1>
          ))}
        </div>
      ),
    },
    {
      key: 'action', label: 'Action', sortable: false, filterable: false,
      render: (r) => r.approval ? (
        <Button size="small" disabled={busy !== null} onClick={() => void post({ action: 'remove', index: r.name })}>
          Remove approval
        </Button>
      ) : r.live ? (
        <Button size="small" appearance="primary" disabled={busy !== null} onClick={() => void post({ action: 'approve', index: r.name })}>
          Approve
        </Button>
      ) : null,
    },
  ];

  return (
    <div className={s.root}>
      {data.missing && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>Azure AI Search not configured</MessageBarTitle>
            Set {data.missing} to list the indexes on the search service.
          </MessageBarBody>
          <MessageBarActions>
            <NextLink href="/admin/gates"><Button>Fix it</Button></NextLink>
          </MessageBarActions>
        </MessageBar>
      )}
      {!complete && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>This scan is incomplete</MessageBarTitle>
            Could not read: {incomplete.join('; ')}. Indexes may be in use that are not shown here.
          </MessageBarBody>
          <MessageBarActions>
            <Button onClick={() => void q.refetch()}>Scan again</Button>
          </MessageBarActions>
        </MessageBar>
      )}
      {failure && (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>The change was not saved</MessageBarTitle>
            {failure}
          </MessageBarBody>
        </MessageBar>
      )}

      <div className={s.mode}>
        <span className={s.modeIcon} aria-hidden><ShieldCheckmark24Regular /></span>
        <div className={s.modeText}>
          <Subtitle2>{data.enforced ? 'Enforced' : 'Report only'}</Subtitle2>
          <Body1>
            {data.enforced
              ? 'Data agents and chat search approved indexes only. Anything else is skipped and the answer says so.'
              : 'Data agents and chat still search any index. Use of an unapproved one is recorded and listed below.'}
          </Body1>
        </div>
        {data.enforced ? (
          <Button disabled={busy !== null} onClick={() => void post({ action: 'report-only' })}>Return to report only</Button>
        ) : (
          <Button appearance="primary" disabled={busy !== null} onClick={() => setConfirming(true)}>Enforce</Button>
        )}
      </div>

      {q.data.indexes.length === 0 ? (
        <EmptyState
          icon={<DatabaseSearch24Regular />}
          title={complete ? 'No search indexes' : 'No indexes to show from this scan'}
          body={complete
            ? 'The search service has no index besides the ones Loom builds for itself, and no agent names one.'
            : 'Part of the scan failed, so this is not a statement that there are none.'}
        />
      ) : (
        <LoomDataTable
          ariaLabel="AI Search indexes and their approval"
          columns={columns}
          rows={rows}
          getRowId={(r) => r.name}
        />
      )}

      <Dialog open={confirming} onOpenChange={(_e, d) => setConfirming(d.open)}>
        <DialogSurface>
          <DialogBody>
            <DialogTitle>Enforce the approved list?</DialogTitle>
            <DialogContent>
              {!complete && (
                <Body1 block>The scan is incomplete, so more agents may be affected than are listed.</Body1>
              )}
              {affected.length > 0 ? (
                <>
                  <Body1 block>Agents and chat will stop searching these indexes, which are in use and not approved:</Body1>
                  <ul className={s.list}>
                    {affected.map((r) => (
                      <li key={r.name}>{r.name} ({r.users.length} {r.users.length === 1 ? 'user' : 'users'} of it)</li>
                    ))}
                  </ul>
                </>
              ) : (
                <Body1 block>
                  {complete
                    ? 'The scan found no unapproved index in use. Agents and chat will search approved indexes only.'
                    : 'Agents and chat will search approved indexes only.'}
                </Body1>
              )}
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setConfirming(false)}>Cancel</Button>
              <Button appearance="primary" onClick={() => { setConfirming(false); void post({ action: 'enforce' }); }}>
                Enforce
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}
