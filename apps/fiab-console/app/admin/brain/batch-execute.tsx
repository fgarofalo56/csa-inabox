'use client';

/**
 * BRAIN — batch select + execute (#4255 W6).
 *
 * This adds NO new mutation path. A batch is N runs of the SAME two-step
 * `POST /api/admin/brain/perform` flow the single-card button uses: each
 * selected finding is staged on its own (server mints one single-use token per
 * finding+subject), and only after the operator confirms does each token travel
 * back on its own request. Every guard is therefore re-derived per item on the
 * server, and every item writes its own audit row. Selecting 2 executes exactly
 * those 2; an unselected third is never sent anywhere.
 *
 * What the client adds is a speed bump, not authority: staging changes nothing,
 * the dialog lists every staged item by resource name, and the confirm needs the
 * operator to type the item count.
 *
 * A refusal at staging (stale finding, guard refusal, 503) takes THAT item out
 * of the batch and says why; the rest can still be confirmed. A failure while
 * executing one item does not stop the others, because each was individually
 * staged and listed — and each result is rendered with the same honest outcome
 * view as a single perform (R7: no "nothing changed" on an unestablished write).
 */

import * as React from 'react';
import {
  Badge,
  Body1,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  makeStyles,
  tokens,
} from '@fluentui/react-components';
import { CheckmarkCircle20Regular, PlayCircle20Regular } from '@fluentui/react-icons';
import {
  PerformOutcomeView,
  subjectResourceName,
  type PerformOutcomeResult,
  type PerformRequestBody,
} from './perform-actions';

export interface BatchItem {
  readonly findingId: string;
  readonly detector: string;
  readonly subjectNodeId: string;
  readonly title: string;
}

export interface StagedItem {
  readonly item: BatchItem;
  readonly confirmToken: string;
  readonly expiresAt: string;
  readonly executor: string;
}

export interface BatchStaging {
  readonly staged: readonly StagedItem[];
  readonly rejected: readonly { readonly item: BatchItem; readonly outcome: PerformOutcomeResult }[];
}

export interface BatchResult {
  readonly item: BatchItem;
  readonly outcome: PerformOutcomeResult;
}

type Perform = (body: PerformRequestBody) => Promise<PerformOutcomeResult>;

/**
 * Stage every item, one request each, in order. Sends NO token: this leg cannot
 * change Azure. A perform seam that throws becomes an `indeterminate` rejection
 * for that item instead of aborting the rest.
 */
export async function stageBatch(perform: Perform, items: readonly BatchItem[]): Promise<BatchStaging> {
  const staged: StagedItem[] = [];
  const rejected: { item: BatchItem; outcome: PerformOutcomeResult }[] = [];
  for (const item of items) {
    const outcome = await safePerform(perform, {
      findingId: item.findingId,
      detector: item.detector,
      subjectNodeId: item.subjectNodeId,
    });
    if (outcome.kind === 'staged') {
      staged.push({
        item,
        confirmToken: outcome.confirmToken,
        expiresAt: outcome.expiresAt,
        executor: outcome.executor,
      });
    } else {
      rejected.push({ item, outcome });
    }
  }
  return { staged, rejected };
}

/** Confirm each staged item with ITS OWN server-minted token. */
export async function confirmBatch(
  perform: Perform,
  staged: readonly StagedItem[],
): Promise<BatchResult[]> {
  const results: BatchResult[] = [];
  for (const s of staged) {
    const outcome = await safePerform(perform, {
      findingId: s.item.findingId,
      detector: s.item.detector,
      subjectNodeId: s.item.subjectNodeId,
      confirmToken: s.confirmToken,
    });
    results.push({ item: s.item, outcome });
  }
  return results;
}

async function safePerform(perform: Perform, body: PerformRequestBody): Promise<PerformOutcomeResult> {
  try {
    return await perform(body);
  } catch (e) {
    return {
      kind: 'indeterminate',
      reason:
        `the request threw (${e instanceof Error ? e.message : String(e)}). Whether this item ` +
        'reached Azure was NOT established by this call.',
    };
  }
}

const useStyles = makeStyles({
  bar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: tokens.spacingHorizontalS,
    minWidth: 0,
    padding: tokens.spacingVerticalS,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground3,
    boxShadow: tokens.shadow4,
  },
  grow: { flexGrow: 1, minWidth: 0, overflowWrap: 'anywhere' },
  block: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS, minWidth: 0 },
  item: {
    display: 'flex',
    flexDirection: 'column',
    gap: tokens.spacingVerticalXS,
    minWidth: 0,
  },
  mono: { fontFamily: tokens.fontFamilyMonospace, overflowWrap: 'anywhere' },
  hint: { color: tokens.colorNeutralForeground3, minWidth: 0, overflowWrap: 'anywhere' },
  input: { width: '100%' },
});

type Phase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'staging' }
  | { readonly kind: 'review'; readonly staging: BatchStaging }
  | { readonly kind: 'running' }
  | { readonly kind: 'done'; readonly rejected: BatchStaging['rejected']; readonly results: readonly BatchResult[] };

export function BatchExecuteBar({
  items,
  perform,
  onPerformed,
  onClear,
}: {
  readonly items: readonly BatchItem[];
  readonly perform: Perform;
  readonly onPerformed: (findingId: string) => void;
  readonly onClear: () => void;
}) {
  const s = useStyles();
  const [phase, setPhase] = React.useState<Phase>({ kind: 'idle' });
  const [typed, setTyped] = React.useState('');

  const stage = async () => {
    setTyped('');
    setPhase({ kind: 'staging' });
    const staging = await stageBatch(perform, items);
    setPhase({ kind: 'review', staging });
  };

  const run = async (staging: BatchStaging) => {
    setPhase({ kind: 'running' });
    const results = await confirmBatch(perform, staging.staged);
    for (const r of results) if (r.outcome.kind === 'performed') onPerformed(r.item.findingId);
    setPhase({ kind: 'done', rejected: staging.rejected, results });
  };

  const close = () => {
    const wasDone = phase.kind === 'done';
    setPhase({ kind: 'idle' });
    if (wasDone) onClear();
  };

  if (items.length === 0 && phase.kind === 'idle') return null;

  const busy = phase.kind === 'staging' || phase.kind === 'running';

  return (
    <div className={s.block} data-testid="batch-bar-wrap">
      {items.length > 0 || phase.kind !== 'idle' ? (
        <div className={s.bar} data-testid="batch-bar" data-selected={items.length}>
          <Badge appearance="tint" color="brand" data-testid="batch-count">
            {items.length} selected
          </Badge>
          <Caption1 className={`${s.hint} ${s.grow}`}>
            Staging changes nothing. You review every item, then confirm once; each item still
            runs its own server guards and writes its own audit row.
          </Caption1>
          <Button
            appearance="primary"
            size="small"
            icon={<PlayCircle20Regular />}
            disabled={busy || items.length === 0}
            onClick={() => void stage()}
            data-testid="batch-execute"
          >
            Execute selected ({items.length})
          </Button>
          <Button appearance="subtle" size="small" disabled={busy} onClick={onClear} data-testid="batch-clear">
            Clear
          </Button>
          {busy ? <Spinner size="tiny" label="Working…" /> : null}
        </div>
      ) : null}

      {phase.kind === 'review' ? (
        <ReviewDialog
          staging={phase.staging}
          typed={typed}
          onTyped={setTyped}
          onCancel={close}
          onConfirm={() => void run(phase.staging)}
        />
      ) : null}

      {phase.kind === 'done' ? (
        <Dialog open modalType="alert" onOpenChange={(_, d) => !d.open && close()}>
          <DialogSurface data-testid="batch-results">
            <DialogBody>
              <DialogTitle>Batch result</DialogTitle>
              <DialogContent>
                <div className={s.block}>
                  {phase.results.map((r) => (
                    <div key={r.item.findingId} className={s.item} data-testid="batch-result" data-finding-id={r.item.findingId} data-kind={r.outcome.kind}>
                      <Body1>{r.item.title}</Body1>
                      <PerformOutcomeView outcome={r.outcome} />
                    </div>
                  ))}
                  {phase.rejected.map((r) => (
                    <div key={r.item.findingId} className={s.item} data-testid="batch-rejected" data-finding-id={r.item.findingId}>
                      <Body1>{r.item.title}</Body1>
                      <PerformOutcomeView outcome={r.outcome} />
                    </div>
                  ))}
                </div>
              </DialogContent>
              <DialogActions>
                <Button appearance="primary" onClick={close} data-testid="batch-done">
                  Close
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
      ) : null}
    </div>
  );
}

function ReviewDialog({
  staging,
  typed,
  onTyped,
  onCancel,
  onConfirm,
}: {
  staging: BatchStaging;
  typed: string;
  onTyped: (v: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const s = useStyles();
  const count = String(staging.staged.length);
  return (
    <Dialog open modalType="alert" onOpenChange={(_, d) => !d.open && onCancel()}>
      <DialogSurface data-testid="batch-review">
        <DialogBody>
          <DialogTitle>Confirm {staging.staged.length} change(s)</DialogTitle>
          <DialogContent>
            <div className={s.block}>
              {staging.staged.length > 0 ? (
                <MessageBar intent="warning">
                  <MessageBarBody>
                    <MessageBarTitle>Staged. Nothing has changed yet.</MessageBarTitle>
                    Each item below holds its own single-use confirmation from the server.
                    Cancelling leaves the estate untouched.
                  </MessageBarBody>
                </MessageBar>
              ) : (
                <MessageBar intent="warning" data-testid="batch-none-staged">
                  <MessageBarBody>
                    <MessageBarTitle>Nothing could be staged.</MessageBarTitle>
                    Every selected item was refused before staging, so there is nothing to
                    confirm. The reasons are below.
                  </MessageBarBody>
                </MessageBar>
              )}
              {staging.staged.map((st) => (
                <div key={st.item.findingId} className={s.item} data-testid="batch-staged" data-finding-id={st.item.findingId}>
                  <Body1>{st.item.title}</Body1>
                  <Caption1 className={s.hint}>
                    <Badge appearance="outline">{st.executor}</Badge>{' '}
                    <span className={s.mono}>{subjectResourceName(st.item.subjectNodeId)}</span>
                    {' · expires '}
                    {st.expiresAt}
                  </Caption1>
                </div>
              ))}
              {staging.rejected.map((r) => (
                <div key={r.item.findingId} className={s.item} data-testid="batch-rejected" data-finding-id={r.item.findingId}>
                  <Body1>{r.item.title}</Body1>
                  <PerformOutcomeView outcome={r.outcome} />
                </div>
              ))}
              {staging.staged.length > 0 ? (
                <>
                  <Caption1 className={s.hint}>
                    Type <span className={s.mono}>{count}</span> to confirm this many changes.
                  </Caption1>
                  <Input
                    className={s.input}
                    value={typed}
                    placeholder={count}
                    aria-label="Type the number of changes to confirm"
                    data-testid="batch-confirm-input"
                    onChange={(_, d) => onTyped(d.value)}
                  />
                </>
              ) : null}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onCancel} data-testid="batch-cancel">
              Cancel
            </Button>
            {staging.staged.length > 0 ? (
              <Button
                appearance="primary"
                icon={<CheckmarkCircle20Regular />}
                disabled={typed.trim() !== count}
                onClick={onConfirm}
                data-testid="batch-confirm"
              >
                Confirm and perform {count}
              </Button>
            ) : null}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
