/**
 * N4 — plan/apply wizard render tests.
 *
 * Covers the three things the UX rules make blocking for this surface:
 *   • FIRST OPEN IS CLEAN — an unplanned project shows a guided empty state,
 *     never a red error banner (ux-baseline "no red on first open").
 *   • The wizard's copy is honest per engine — dbt is told it has targets, not
 *     virtual environments, and that apply is `dbt build`.
 *   • Applying to production is gated behind an explicit confirmation.
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { clientFetch } from '@/lib/client-fetch';
import { PlanApplyWizard } from '../plan-apply-wizard';
import {
  emptyTransformProject, type TransformProject,
} from '@/lib/transform/transform-project-model';

// The wizard only calls the BFF on a button press; stub it so nothing escapes.
vi.mock('@/lib/client-fetch', () => ({
  clientFetch: vi.fn(async () => new Response(JSON.stringify({ ok: true, environments: [] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })),
}));

afterEach(cleanup);

function project(overrides: Partial<TransformProject> = {}): TransformProject {
  return {
    ...emptyTransformProject('loom_sales'),
    models: [{ name: 'fct_orders', layer: 'silver', materialized: 'table', sql: 'SELECT 1' }],
    ...overrides,
  };
}

function wrap(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

describe('PlanApplyWizard', () => {
  it('renders the three guided steps', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="dbt" />);
    expect(screen.getByText('Environment')).toBeInTheDocument();
    expect(screen.getByText('Impact')).toBeInTheDocument();
    expect(screen.getByText('Apply')).toBeInTheDocument();
  });

  it('opens CLEAN — a guided empty state, no error banner', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="sqlmesh" />);
    expect(screen.getByText('No plan yet')).toBeInTheDocument();
    expect(screen.queryByText('Could not complete that step')).not.toBeInTheDocument();
    // No impact is CLAIMED before a plan exists — the grid is simply absent.
    expect(screen.queryByRole('table', { name: /Plan impact/i })).not.toBeInTheDocument();
  });

  it('tells a dbt project the truth about environments and apply', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project({ backend: 'dbt' })} backend="dbt" />);
    expect(screen.getByText(/dbt has targets rather than virtual environments/i)).toBeInTheDocument();
    expect(screen.getByText(/dbt has no view swap/i)).toBeInTheDocument();
  });

  it('describes the virtual-environment view swap for a SQLMesh project', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project({ backend: 'sqlmesh' })} backend="sqlmesh" />);
    expect(screen.getByText(/views over shared physical tables/i)).toBeInTheDocument();
    expect(screen.getByText(/backfills only the intervals the plan listed/i)).toBeInTheDocument();
  });

  it('defaults to the project default environment and disables Apply until a plan exists', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="sqlmesh" />);
    const apply = screen.getByRole('button', { name: /Apply to dev/i });
    expect(apply).toBeDisabled();
    expect(screen.getByText('Run a plan first.')).toBeInTheDocument();
  });

  it('requires an explicit production confirmation when the target is prod', () => {
    wrap(
      <PlanApplyWizard
        itemId="i1"
        project={project({ defaultEnvironment: 'prod' })}
        backend="sqlmesh"
      />,
    );
    const confirm = screen.getByLabelText(/I understand this changes production/i);
    expect(confirm).not.toBeChecked();
    fireEvent.click(confirm);
    expect(confirm).toBeChecked();
    // Still disabled — a confirmation is necessary but not sufficient; a plan
    // with changes is required too.
    expect(screen.getByRole('button', { name: /Apply to prod/i })).toBeDisabled();
  });

  it('does not offer a production confirmation for a non-prod environment', () => {
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="sqlmesh" />);
    expect(screen.queryByLabelText(/I understand this changes production/i)).not.toBeInTheDocument();
  });

  it('saves the project before a plan, and sends none of it', async () => {
    const calls: string[] = [];
    vi.mocked(clientFetch).mockImplementation(async (url: any, init?: any) => {
      calls.push(`${url} ${init?.body}`);
      return new Response(JSON.stringify({ ok: true, environments: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const beforeRun = vi.fn(async () => { calls.push('saved'); });
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="dbt" beforeRun={beforeRun} />);
    calls.length = 0;
    fireEvent.click(screen.getAllByRole('button', { name: /plan/i })[0]);
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    expect(calls[0]).toBe('saved');
    expect(calls[1]).toMatch(/\/plan/);
    expect(calls[1]).not.toContain('fct_orders');
    // When it cannot be saved, nothing runs.
    for (const name of [/^plan$/i, /refresh from engine/i]) {
      await waitFor(() => expect(screen.getAllByRole('button', { name })[0]).toBeEnabled());
      calls.length = 0;
      beforeRun.mockRejectedValueOnce(new Error(`could not save ${name}`));
      fireEvent.click(screen.getAllByRole('button', { name })[0]);
      expect(await screen.findByText(`could not save ${name}`)).toBeInTheDocument();
      expect(calls).toEqual([]);
    }
  });

  it('saves the project before it applies a plan', async () => {
    const calls: string[] = [];
    vi.mocked(clientFetch).mockImplementation(async (url: any) => {
      calls.push(String(url));
      const impact = { engine: 'sqlmesh', environment: 'dev', hasChanges: true, rows: [], summary: { added: 1, modified: 0, removed: 0, unchanged: 0, breaking: 0, backfills: 0 } };
      return new Response(JSON.stringify({ ok: true, impact }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const beforeRun = vi.fn(async () => {});
    wrap(<PlanApplyWizard itemId="i1" project={project()} backend="sqlmesh" beforeRun={beforeRun} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^plan$/i })[0]);
    const apply = screen.getByRole('button', { name: /Apply to dev/i });
    await waitFor(() => expect(apply).toBeEnabled());
    calls.length = 0;
    beforeRun.mockRejectedValueOnce(new Error('could not save'));
    fireEvent.click(apply);
    expect(await screen.findByText('could not save')).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
});
