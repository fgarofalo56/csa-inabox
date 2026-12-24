/**
 * The purge preview re-derives the shared workspace hub name in plain node
 * (scripts/csa-loom/shared-hub-name.mjs). This pins it to the source of truth:
 * a different prefix, sanitiser, length cap or hash on either side fails here.
 */
import { describe, expect, it } from 'vitest';

import { sharedWorkspaceEventHubName, sharedWorkspaceHubOrdinal } from '@/lib/azure/backing-name';
// @ts-expect-error -- plain .mjs script with no type declarations
import { isWorkspaceHub, sharedHubBase } from '../../../../../scripts/csa-loom/shared-hub-name.mjs';

const IDS = [
  '11111111-aaaa-bbbb-cccc-000000000001',
  'ABC_Def 9', // changed by the sanitiser -> hash suffix
  '--edge--',
  'w'.repeat(80), // over the 64-char segment cap
];

describe('purge hub-name parity', () => {
  it.each(IDS)('derives the same base name for %s', (id) => {
    expect(sharedHubBase(id)).toBe(sharedWorkspaceEventHubName(id));
  });

  it('agrees on which names belong to a workspace', () => {
    const ws = IDS[0];
    const base = sharedWorkspaceEventHubName(ws);
    for (const n of [base, `${base}-2`, `${base}-10`, `${base}-1`, `${base}-x`, 'loom-ws-other']) {
      expect(isWorkspaceHub(n, ws), n).toBe(sharedWorkspaceHubOrdinal(n, ws) !== null);
    }
  });
});
