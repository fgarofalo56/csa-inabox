/**
 * Settings forms the server will not apply are shown read-only, with the reason.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CosmosAccountEditor } from '../cosmos-account-editor';
import { CosmosSettingsPanel } from '@/lib/components/cosmos/cosmos-settings-panel';
import { makeItem, installFetchMock } from './test-helpers';

const REASON = 'Managed by the deployment.';

const management = {
  name: 'cosmos-loom',
  locations: [
    { locationName: 'East US', failoverPriority: 0, isZoneRedundant: false },
    { locationName: 'West US', failoverPriority: 1, isZoneRedundant: false },
  ],
  enableMultipleWriteLocations: false,
  enableAutomaticFailover: false,
  consistencyPolicy: { defaultConsistencyLevel: 'BoundedStaleness', maxStalenessPrefix: 100000, maxIntervalInSeconds: 300 },
  backupPolicy: { type: 'Periodic', backupIntervalInMinutes: 240, backupRetentionIntervalInHours: 8, backupStorageRedundancy: 'Geo' },
  publicNetworkAccess: 'Enabled',
  isVirtualNetworkFilterEnabled: false,
  ipRules: ['10.0.0.1'],
  virtualNetworkRules: [],
  privateEndpointConnections: [],
};

const container = {
  partitionKey: '/id',
  defaultTtl: 3600,
  throughput: { mode: 'manual', ru: 400 },
  indexingPolicy: {
    indexingMode: 'consistent', automatic: true,
    includedPaths: [{ path: '/*' }], excludedPaths: [{ path: '/a/?' }], compositeIndexes: [],
  },
};

afterEach(() => { vi.restoreAllMocks(); });

/** Every form control below the accordion headers, which stay usable. */
function controls(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('fieldset input, fieldset button'));
}

describe('container Scale & Settings', () => {
  const mount = async (readOnlyReason?: string) => {
    installFetchMock({
      '/api/cosmos/container-settings': () => ({ ok: true, container, readOnlyReason }),
    });
    const view = render(<CosmosSettingsPanel db="control-db" container="c" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save TTL' })).toBeInTheDocument());
    return view.container;
  };

  // Breaks on: ignoring the reason (controls enabled, no message).
  it('disables every control and shows the reason', async () => {
    const root = await mount(REASON);
    expect(screen.getByText(REASON)).toBeInTheDocument();
    expect(controls(root).length).toBeGreaterThan(8);
    for (const el of controls(root)) expect(el).toBeDisabled();
  });

  // Breaks on: a panel that is always read-only.
  it('stays editable without a reason', async () => {
    await mount();
    expect(screen.queryByText('Read-only')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save TTL' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save indexing policy' })).toBeEnabled();
  });
});

describe('account settings', () => {
  const open = async (tab: string, save: string, readOnlyReason?: string) => {
    installFetchMock({
      '/api/cosmos/account': () => ({ ok: true, account: { name: 'cosmos-loom', capabilities: [] } }),
      '/api/cosmos/account-management': () => ({ ok: true, management, readOnlyReason }),
      '/api/cosmos/databases': () => ({ ok: true, databases: [] }),
    });
    const view = render(<CosmosAccountEditor item={makeItem('azure-cosmos-account', 'Cosmos DB account')} id="acct1" />);
    fireEvent.click(within(screen.getByTestId('ribbon')).getByRole('button', { name: new RegExp(tab) }));
    await waitFor(() => expect(screen.getByRole('button', { name: save })).toBeInTheDocument(), { timeout: 5000 });
    return view.container;
  };

  const TABS = [
    ['Replicate data globally', 'Save regions'],
    ['Default consistency', 'Save consistency'],
    ['Backup & Restore', 'Save backup policy'],
    ['Networking', 'Save networking'],
  ] as const;

  // Breaks on: a panel that leaves one region or Save button enabled.
  it.each(TABS)('%s is read-only when the server sends a reason', async (tab, save) => {
    const root = await open(tab, save, REASON);
    expect(screen.getByText(REASON)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: save })).toBeDisabled();
    expect(controls(root).length).toBeGreaterThan(1);
    for (const el of controls(root)) expect(el).toBeDisabled();
  });

  // Breaks on: a panel that is always read-only.
  it('stays editable without a reason', async () => {
    await open('Default consistency', 'Save consistency');
    expect(screen.queryByText('Read-only')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save consistency' })).toBeEnabled();
  }, 15_000);
});
