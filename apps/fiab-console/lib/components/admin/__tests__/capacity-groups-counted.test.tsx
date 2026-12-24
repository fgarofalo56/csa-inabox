/** @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { CapacityGroupsCounted, deployedLabel } from '../capacity-groups-counted';

afterEach(cleanup);

describe('capacity groups counted', () => {
  it('labels an incomplete total as incomplete (input: one label for both)', () => {
    expect(deployedLabel(true)).toBe('Resources deployed');
    expect(deployedLabel(false)).toBe('Resources deployed (incomplete)');
  });

  it('names the unread group and does not show 0 for it (input: render null as 0)', () => {
    render(<CapacityGroupsCounted
      groups={[
        { resourceGroup: 'rg-admin', subscription: 's', resources: 519 },
        { resourceGroup: 'rg-dlz', subscription: 't', resources: null },
      ]}
      errors={['rg-dlz (subscription t): 403']}
    />);
    expect(screen.getByText('Incomplete count: could not read rg-dlz')).toBeTruthy();
    expect(screen.getByText(/rg-admin: 519/)).toBeTruthy();
    expect(screen.getByText(/rg-dlz: not read/)).toBeTruthy();
    expect(screen.queryByText(/rg-dlz: 0/)).toBeNull();
  });
});
