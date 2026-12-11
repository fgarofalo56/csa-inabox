/**
 * #5614 - the Dedicated Event Hub toggle's pure copy and its cost note source.
 */
import { describe, it, expect } from 'vitest';
import { placementSummary } from '../dedicated-hub-toggle';
import {
  AZURE_SERVICES_DEDICATED_OPT_INS,
  DEDICATED_EVENT_HUB_COST_NOTE,
  DEDICATED_SPARK_POOL_COST_NOTE,
} from '@/lib/gates/registry/azure-services';

describe('DedicatedHubToggle copy', () => {
  it('names the shared hub for a shared item and the own hub for a dedicated one', () => {
    // Breaks if the summary stops distinguishing the modes (e.g. always "shared").
    expect(placementSummary({ dedicated: false, mode: 'shared', hub: 'loom-ws-w', bound: true })).toContain("Shared workspace Event Hub 'loom-ws-w'");
    expect(placementSummary({ dedicated: true, mode: 'dedicated', hub: 'mine', bound: true })).toBe("This eventstream's own Event Hub 'mine'.");
    expect(placementSummary({ dedicated: false, mode: 'legacy', hub: 'old', bound: true })).toContain('created before shared hubs');
  });
});

describe('dedicated opt-in cost notes (gate registry)', () => {
  it('every dedicated opt-in carries a non-empty costNote and a provisioning receipt key', () => {
    expect(AZURE_SERVICES_DEDICATED_OPT_INS.map((o) => o.id)).toEqual(['opt-in-dedicated-event-hub', 'opt-in-dedicated-spark-pool']);
    for (const o of AZURE_SERVICES_DEDICATED_OPT_INS) {
      expect(o.costNote.trim().length).toBeGreaterThan(40);
      expect(o.receiptKey).toMatch(/^dedicated[A-Z]/);
    }
    expect(AZURE_SERVICES_DEDICATED_OPT_INS[0].costNote).toBe(DEDICATED_EVENT_HUB_COST_NOTE);
  });

  it('the Spark pool note is the operator-specified text', () => {
    expect(DEDICATED_SPARK_POOL_COST_NOTE).toBe(
      'Dedicated Spark environment pool: opting in creates a separate Synapse Spark pool (envp…) for one environment. '
      + 'It bills its own vCore-hours whenever it runs, and each session after auto-pause pays a 2–4 min cold start. '
      + 'The session-level default adds no pool.',
    );
  });
});
