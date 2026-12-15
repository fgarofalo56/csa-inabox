/** #5691: synthetic-monitor estate-pause recognition. Each case names the input that breaks it. */
import { describe, it, expect } from 'vitest';
import { estatePausedFromState, estatePausedFromFailure } from '../estate-paused-recognition';

describe('estate-paused-recognition', () => {
  it('estatePausedFromState is true only for PAUSING/PAUSED', () => {
    expect(estatePausedFromState({ state: 'PAUSED' })).toBe(true);
    expect(estatePausedFromState({ state: 'PAUSING' })).toBe(true);
    for (const s of ['RUNNING', 'RESUMING', 'RESUME_FAILED', 'UNKNOWN']) expect(estatePausedFromState({ state: s })).toBe(false);
    expect(estatePausedFromState(null)).toBe(false);
    expect(estatePausedFromState({})).toBe(false);
  });

  it('estatePausedFromFailure needs the code or flag: free text saying "paused" does not excuse a failure', () => {
    expect(estatePausedFromFailure({ code: 'ESTATE_PAUSED' })).toBe(true);
    expect(estatePausedFromFailure({ estatePaused: true })).toBe(true);
    expect(estatePausedFromFailure({ error: 'the pool is paused' })).toBe(false);
    expect(estatePausedFromFailure({ code: 'not_configured' })).toBe(false);
    expect(estatePausedFromFailure(null)).toBe(false);
  });
});
