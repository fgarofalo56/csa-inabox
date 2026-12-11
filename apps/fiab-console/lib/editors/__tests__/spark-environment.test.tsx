/**
 * SparkEnvironmentEditor — vitest render + interaction.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { SparkEnvironmentEditor } from '../spark-environment-editor';
import { makeItem, installFetchMock } from './test-helpers';
import { AZURE_SERVICES_DEDICATED_OPT_INS } from '@/lib/gates/registry/azure-services';

describe('SparkEnvironmentEditor', () => {
  beforeEach(() => {
    installFetchMock({
      '/api/items/synapse-spark-pool/list': () => ({
        ok: true,
        pools: [{ name: 'loompool', properties: { sparkVersion: '3.5' } }],
      }),
      '/api/items/spark-environment/env-1': () => ({
        ok: true,
        item: {
          id: 'env-1',
          workspaceId: 'ws-1',
          displayName: 'env-fixture',
          state: {
            sparkVersion: '3.5',
            nodeSize: 'Small',
            autoscaleEnabled: true,
            requirementsType: 'pip',
            requirementsContent: 'pandas==2.2.2',
            customLibraries: [{ name: 'udf.whl', path: 'spark-env-libs/env-1/udf.whl', containerName: 'landing', type: 'whl' }],
            sparkProperties: { 'spark.sql.shuffle.partitions': '200' },
          },
        },
      }),
    });
  });
  // vitest.config sets globals:false → RTL does not auto-cleanup. Unmount here.
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('renders editor chrome', async () => {
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => {
      expect(screen.getByTestId('chrome')).toBeInTheDocument();
    });
  });

  it('exposes ribbon actions', async () => {
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => {
      expect(screen.getByTestId('ribbon').querySelectorAll('button').length).toBeGreaterThan(0);
    });
  });

  it('renders the five lifecycle tabs', async () => {
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Runtime' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Compute' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Public libraries' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Custom libraries' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: 'Spark properties' })).toBeInTheDocument();
    });
  });

  it('#5614: a session publish that skipped packages warns (not plain success) and offers a dedicated pool', async () => {
    // Breaking input: a publish response carrying `notAppliedAtSessionLevel`.
    // Red if the editor ignored it (no warning, entries absent), still showed
    // the green "Published at session level" bar alone, or if "Use a dedicated
    // pool" did not switch the publish target.
    let published = false;
    const baseState = {
      sparkVersion: '3.5', requirementsType: 'pip', requirementsContent: 'pandas==2.2.2',
      customLibraries: [], sparkProperties: {},
    };
    installFetchMock({
      '/api/items/synapse-spark-pool/list': () => ({ ok: true, pools: [] }),
      '/api/items/spark-environment/env-1': () => ({
        ok: true,
        item: {
          id: 'env-1', workspaceId: 'ws-1', displayName: 'env-fixture',
          state: published
            ? { ...baseState, publishTarget: 'session', publishedAt: '2026-12-10T00:00:00Z', publishStatus: 'succeeded' }
            : baseState,
        },
      }),
      '/api/spark-environment/env-1/publish': () => {
        published = true;
        return {
          ok: true, target: 'session', publishedAt: '2026-12-10T00:00:00Z', publishStatus: 'succeeded',
          notAppliedAtSessionLevel: ['requirements.txt: package requirements cannot be applied as Spark session conf on Synapse'],
        };
      },
    });
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Session (default)' })).toBeChecked());
    const publishButtons = screen.getAllByRole('button', { name: 'Publish' });
    fireEvent.click(publishButtons[publishButtons.length - 1]);
    await waitFor(() => {
      expect(screen.getByText(/some libraries were not applied/)).toBeInTheDocument();
    });
    expect(screen.getByText(/requirements\.txt: package requirements cannot be applied/)).toBeInTheDocument();
    expect(screen.queryByText('Published at session level')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use a dedicated pool' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Dedicated pool' })).toBeChecked());
  });

  it('the Dedicated pool cost hint is the gate registry\'s Spark opt-in note (#5614)', async () => {
    // Breaking input: hard-code different cost text in the editor, or drop the hint.
    const expected = AZURE_SERVICES_DEDICATED_OPT_INS.find((o) => o.id === 'opt-in-dedicated-spark-pool')!.costNote;
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Dedicated pool' })).toBeInTheDocument());
    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(expected).toContain('2–4 min cold start');
  });

  it('shows the Publish action', async () => {
    render(<SparkEnvironmentEditor item={makeItem('spark-environment', 'Spark environment')} id="env-1" />);
    await waitFor(() => {
      expect(screen.getAllByText('Publish').length).toBeGreaterThan(0);
    });
  });
});
