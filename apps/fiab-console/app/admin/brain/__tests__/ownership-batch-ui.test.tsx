/**
 * BRAIN — owned / observed split and batch execute (#4255 W4, W6).
 *
 * What would break each spec is named at the assertion. The server owns every
 * guard (see `lib/brain-actions/__tests__`); these specs pin what is the
 * CLIENT's alone to lose: which findings are offered selection, that exactly
 * the selected findings are sent, that nothing executes before the typed count,
 * and that a non-Loom finding has no Approve control.
 */

import { describe, expect, it } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { Recommendations } from '../recommendations';
import {
  countByOwnership,
  filterByOwnership,
  findingOwnership,
} from '../ownership-split';
import { confirmBatch, stageBatch, type BatchItem } from '../batch-execute';
import type {
  PerformOutcomeResult,
  PerformRequestBody,
  PerformStateResult,
} from '../perform-actions';
import type { WireFinding } from '@/app/api/admin/brain/_lib/wire';
import type { OwnershipVerdict } from '@/lib/brain/graph/extractors/resource-graph';
import type { PerformReceipt } from '@/lib/brain-actions/types';

const SUB = '00000000-0000-0000-0000-000000000000';
const nodeId = (name: string, type = 'microsoft.app/containerapps') =>
  `azure:/subscriptions/${SUB}/resourcegroups/rg-loom/providers/${type}/${name}`;

const A = nodeId('loom-a');
const B = nodeId('loom-b');
const C = nodeId('loom-c');
const SENTINEL = nodeId('sentinel-ingest');
const UNREAD = nodeId('tags-unreadable');

function finding(id: string, subject: string, owned: boolean): WireFinding {
  return {
    id,
    detector: 'always-on-unused',
    severity: 'medium',
    title: `finding ${id}`,
    summary: 'minReplicas is 1 with no inbound edge.',
    subjects: [subject],
    confidence: 'high',
    remediation: {
      kind: 'proposal',
      summary: 'Drop the floor.',
      proposedChange: 'propose minReplicas 0',
      requiresHumanApproval: true,
      mutatesAzure: false,
    },
    population: {
      subject: 'nodes',
      examined: 5,
      edgesExamined: 9,
      scope: '5 nodes',
      blind: false,
      byProvenance: { declared: 0, configured: 9, imports: 0, observed: 0, owns: 1 },
    },
    evidence: { nodes: [subject], edges: [], query: 'q', notes: ['n'] },
    ownershipConfirmed: owned,
  } as WireFinding;
}

const FA = finding('fa', A, true);
const FB = finding('fb', B, true);
const FC = finding('fc', C, true);
const FS = finding('fs', SENTINEL, false);
const FU = finding('fu', UNREAD, false);

const VERDICTS = new Map<string, OwnershipVerdict>([
  [A, 'owned'],
  [B, 'owned'],
  [C, 'owned'],
  [SENTINEL, 'observed'],
  [UNREAD, 'indeterminate'],
]);

const READY: PerformStateResult = {
  kind: 'ready',
  states: [],
  performability: [
    { detector: 'always-on-unused', performable: true, executor: 'scale-to-zero', destructive: true },
  ],
};

const RECEIPT = (f: string): PerformReceipt => ({
  executor: 'scale-to-zero',
  detector: 'always-on-unused',
  findingId: f,
  resourceId: `/subscriptions/${SUB}/resourceGroups/rg-loom/providers/Microsoft.App/containerApps/${f}`,
  before: { minReplicas: 1 },
  after: { minReplicas: 0 },
  performedAt: '2026-12-21T00:00:00.000Z',
  mutatedAzure: true,
});

/** Real two-step shape: tokenless stages, token performs. Records every body. */
function twoStep() {
  const calls: PerformRequestBody[] = [];
  const perform = async (b: PerformRequestBody): Promise<PerformOutcomeResult> => {
    calls.push(b);
    if (!b.confirmToken) {
      return {
        kind: 'staged',
        executor: 'scale-to-zero',
        confirmToken: `tok-${b.findingId}`,
        expiresAt: '2026-12-21T00:10:00.000Z',
        note: '',
      };
    }
    return { kind: 'performed', receipt: RECEIPT(b.findingId), persisted: true };
  };
  return { calls, perform };
}

function renderList(
  findings: readonly WireFinding[],
  perform: (b: PerformRequestBody) => Promise<PerformOutcomeResult>,
  withVerdicts = true,
) {
  return render(
    <FluentProvider theme={webLightTheme}>
      <Recommendations
        findings={findings}
        onFocusNode={() => {}}
        {...(withVerdicts ? { nodeOwnership: VERDICTS } : {})}
        loadPerformState={async () => READY}
        performRecommendation={perform}
      />
    </FluentProvider>,
  );
}

function cardFor(id: string): HTMLElement {
  const el = document.querySelector(`[data-finding-id="${id}"][data-testid="finding-card"]`);
  if (!el) throw new Error(`no card for ${id}`);
  return el as HTMLElement;
}

describe('ownership split (pure)', () => {
  it('owned comes from the finding flag, observed needs every subject observed', () => {
    expect(findingOwnership(FA, VERDICTS)).toBe('owned');
    expect(findingOwnership(FS, VERDICTS)).toBe('observed');
    // unreadable tags are NOT "someone else's": breaking input = collapsing it to observed
    expect(findingOwnership(FU, VERDICTS)).toBe('indeterminate');
    // no verdict map at all must never claim "observed"
    expect(findingOwnership(FS, undefined)).toBe('indeterminate');
    // a subject the map has never heard of is not-determined, not observed
    expect(findingOwnership(finding('fx', nodeId('ghost'), false), VERDICTS)).toBe('indeterminate');
  });

  it('counts and filters partition the list exactly', () => {
    const all = [FA, FB, FS, FU];
    expect(countByOwnership(all, VERDICTS)).toEqual({ owned: 2, observed: 1, indeterminate: 1 });
    expect(filterByOwnership(all, 'observed', VERDICTS).map((f) => f.id)).toEqual(['fs']);
    expect(filterByOwnership(all, 'owned', VERDICTS).map((f) => f.id)).toEqual(['fa', 'fb']);
    expect(filterByOwnership(all, 'all', VERDICTS)).toHaveLength(4);
  });
});

describe('the owned / observed list', () => {
  it('shows a non-Loom resource as observed with NO Approve, NO Perform and NO checkbox', async () => {
    renderList([FA, FS], twoStep().perform);
    await screen.findAllByTestId('perform');
    const sentinel = cardFor('fs');
    expect(sentinel.querySelector('[data-ownership="observed"]')).not.toBeNull();
    expect(sentinel.querySelector('[data-ownership="indeterminate"]')).toBeNull();
    expect(within(sentinel).queryByTestId('approve')).toBeNull();
    expect(within(sentinel).queryByTestId('perform')).toBeNull();
    expect(within(sentinel).queryByTestId('select-finding')).toBeNull();
    // positive control: the owned card in the SAME render has all three
    const owned = cardFor('fa');
    expect(within(owned).getByTestId('approve')).toBeTruthy();
    expect(within(owned).getByTestId('perform')).toBeTruthy();
    expect(within(owned).getByTestId('select-finding')).toBeTruthy();
  });

  it('the observed notice states why Approve/Perform are absent', async () => {
    renderList([FS], twoStep().perform);
    const bar = await screen.findByTestId('not-approvable');
    expect(bar.getAttribute('data-ownership')).toBe('observed');
    expect(bar.textContent).toContain("not Loom's to act on");
  });

  it('the Observed filter shows only observed findings and the tab counts are the partition', async () => {
    renderList([FA, FB, FS, FU], twoStep().perform);
    await screen.findAllByTestId('perform');
    expect(screen.getByRole('tab', { name: 'All (4)' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Loom-owned (2)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Observed (1)' }));
    const cards = screen.getAllByTestId('finding-card');
    expect(cards.map((c) => c.getAttribute('data-finding-id'))).toEqual(['fs']);
  });

  it('the banner states the approvable count N of M with the split', async () => {
    renderList([FA, FB, FS, FU], twoStep().perform);
    await screen.findAllByTestId('perform');
    const banner = screen.getByTestId('recommend-only-banner');
    expect(banner.textContent).toContain('2 of 4 can be approved');
    expect(banner.textContent).toContain('2 Loom-owned, 1 observed');
    expect(banner.textContent).toContain('1 not determined');
  });
});

describe('batch select + execute', () => {
  async function selectTwoOfThree(t: ReturnType<typeof twoStep>) {
    renderList([FA, FB, FC], t.perform);
    await screen.findAllByTestId('select-finding');
    fireEvent.click(within(cardFor('fa')).getByRole('checkbox'));
    fireEvent.click(within(cardFor('fb')).getByRole('checkbox'));
  }

  it('selecting 2 of 3 stages exactly those 2, then executes exactly those 2 with their own tokens', async () => {
    const t = twoStep();
    await selectTwoOfThree(t);
    expect(screen.getByTestId('batch-count').textContent).toBe('2 selected');

    fireEvent.click(screen.getByTestId('batch-execute'));
    await screen.findByTestId('batch-review');
    // staging legs: 2 calls, no token, only fa + fb
    expect(t.calls.map((c) => [c.findingId, c.confirmToken])).toEqual([
      ['fa', undefined],
      ['fb', undefined],
    ]);

    // nothing executes before the typed count
    const confirm = screen.getByTestId('batch-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('batch-confirm-input'), { target: { value: '3' } });
    expect(confirm.disabled).toBe(true); // wrong count: breaking input is '3'
    fireEvent.change(screen.getByTestId('batch-confirm-input'), { target: { value: '2' } });
    expect(confirm.disabled).toBe(false);
    expect(t.calls.filter((c) => c.confirmToken)).toHaveLength(0);

    fireEvent.click(confirm);
    await screen.findByTestId('batch-results');
    const executed = t.calls.filter((c) => c.confirmToken);
    expect(executed.map((c) => [c.findingId, c.confirmToken])).toEqual([
      ['fa', 'tok-fa'],
      ['fb', 'tok-fb'],
    ]);
    // the unselected third was never sent anywhere (breaking input: 'fc')
    expect(t.calls.some((c) => c.findingId === 'fc')).toBe(false);
    expect(screen.getAllByTestId('batch-result')).toHaveLength(2);
  });

  it('a performed item is withdrawn from the list controls afterwards', async () => {
    const t = twoStep();
    await selectTwoOfThree(t);
    fireEvent.click(screen.getByTestId('batch-execute'));
    await screen.findByTestId('batch-review');
    fireEvent.change(screen.getByTestId('batch-confirm-input'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('batch-confirm'));
    await screen.findByTestId('batch-results');
    fireEvent.click(screen.getByTestId('batch-done'));
    await waitFor(() => expect(within(cardFor('fa')).queryByTestId('perform')).toBeNull());
    expect(within(cardFor('fb')).queryByTestId('perform')).toBeNull();
    // fc, never selected, still offers its control
    expect(within(cardFor('fc')).getByTestId('perform')).toBeTruthy();
  });

  it('a finding hidden by the filter is never staged or sent to perform', async () => {
    // FA and FB are owned, FS observed. Tick fa, switch to Observed (fa hidden):
    // breaking input is the stale selection staging 'fa' from a view that hides it.
    const t = twoStep();
    renderList([FA, FB, FS], t.perform);
    await screen.findAllByTestId('select-finding');
    fireEvent.click(within(cardFor('fa')).getByRole('checkbox'));
    expect(screen.getByTestId('batch-count').textContent).toBe('1 selected');
    fireEvent.click(screen.getByRole('tab', { name: 'Observed (1)' }));
    expect(screen.queryByTestId('batch-execute')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'All (3)' }));
    expect(screen.queryByTestId('batch-execute')).toBeNull();
    expect(t.calls).toHaveLength(0);
  });

  it('Cancel at review executes nothing', async () => {
    const t = twoStep();
    await selectTwoOfThree(t);
    fireEvent.click(screen.getByTestId('batch-execute'));
    await screen.findByTestId('batch-review');
    fireEvent.click(screen.getByTestId('batch-cancel'));
    expect(t.calls.filter((c) => c.confirmToken)).toHaveLength(0);
  });
});

describe('stageBatch / confirmBatch', () => {
  const items: BatchItem[] = [
    { findingId: 'fa', detector: 'always-on-unused', subjectNodeId: A, title: 'a' },
    { findingId: 'fb', detector: 'always-on-unused', subjectNodeId: B, title: 'b' },
  ];

  it('a refusal at staging removes THAT item only, with the server reason kept', async () => {
    const perform = async (b: PerformRequestBody): Promise<PerformOutcomeResult> =>
      b.findingId === 'fb'
        ? { kind: 'refused', reason: 'REFUSED: stale', guard: 'finding-present' }
        : { kind: 'staged', executor: 'scale-to-zero', confirmToken: 't', expiresAt: 'x', note: '' };
    const r = await stageBatch(perform, items);
    expect(r.staged.map((s) => s.item.findingId)).toEqual(['fa']);
    expect(r.rejected.map((s) => s.item.findingId)).toEqual(['fb']);
    expect(r.rejected[0]!.outcome).toMatchObject({ kind: 'refused', guard: 'finding-present' });
  });

  it('a thrown transport error is indeterminate for that item and does not stop the rest', async () => {
    const perform = async (b: PerformRequestBody): Promise<PerformOutcomeResult> => {
      if (b.findingId === 'fa') throw new Error('socket hang up');
      return { kind: 'staged', executor: 'scale-to-zero', confirmToken: 't', expiresAt: 'x', note: '' };
    };
    const r = await stageBatch(perform, items);
    expect(r.rejected[0]!.outcome.kind).toBe('indeterminate');
    expect(r.staged.map((s) => s.item.findingId)).toEqual(['fb']);
  });

  it('a failure confirming one item does not stop the next', async () => {
    const staged = (await stageBatch(
      async () => ({ kind: 'staged', executor: 'scale-to-zero', confirmToken: 't', expiresAt: 'x', note: '' }),
      items,
    )).staged;
    const perform = async (b: PerformRequestBody): Promise<PerformOutcomeResult> =>
      b.findingId === 'fa'
        ? { kind: 'failed', error: 'ARM 500' }
        : { kind: 'performed', receipt: RECEIPT('fb'), persisted: true };
    const out = await confirmBatch(perform, staged);
    expect(out.map((o) => o.outcome.kind)).toEqual(['failed', 'performed']);
  });
});
