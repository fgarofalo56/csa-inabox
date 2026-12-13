/**
 * #5614 - the Dedicated Event Hub toggle's pure copy and its cost note source.
 */
import { describe, it, expect } from 'vitest';
import { placementSummary } from '../dedicated-hub-toggle';
import {
  AZURE_SERVICES_DEDICATED_OPT_INS,
  DEDICATED_EVENT_HUB_COST_NOTE,
  DEDICATED_KQL_DATABASE_COST_NOTE,
  DEDICATED_SPARK_POOL_COST_NOTE,
  dedicatedOptInCostNote,
} from '@/lib/gates/registry/azure-services';
import { PUBLISHED_ENVIRONMENT_RECEIPT_KEY } from '@/lib/spark/spark-environment-session';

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
    expect(AZURE_SERVICES_DEDICATED_OPT_INS.map((o) => o.id)).toEqual([
      'opt-in-dedicated-event-hub',
      'opt-in-dedicated-kql-database',
      'opt-in-dedicated-spark-pool',
    ]);
    for (const o of AZURE_SERVICES_DEDICATED_OPT_INS) {
      expect(o.costNote.trim().length).toBeGreaterThan(40);
      expect(o.receiptMarker).toContain(`provisioning.${o.receiptKey}`);
    }
    expect(AZURE_SERVICES_DEDICATED_OPT_INS[0].costNote).toBe(DEDICATED_EVENT_HUB_COST_NOTE);
    expect(dedicatedOptInCostNote('opt-in-dedicated-spark-pool')).toBe(DEDICATED_SPARK_POOL_COST_NOTE);
    expect(dedicatedOptInCostNote('opt-in-dedicated-kql-database')).toBe(DEDICATED_KQL_DATABASE_COST_NOTE);
    expect(() => dedicatedOptInCostNote('opt-in-nope')).toThrow(/No dedicated opt-in/);
  });

  it('receipt keys match what the server routes actually write in state.provisioning', () => {
    // Breaks if a key drifts from the writer: the eventstream route writes
    // provisioning.dedicatedEventHub (eventstream-dedicated-hub.ts); the Spark
    // publish route writes provisioning[PUBLISHED_ENVIRONMENT_RECEIPT_KEY]
    // (= 'sparkEnvironment', #5708). The old guess 'dedicatedSparkPool' fails here.
    const byId = Object.fromEntries(AZURE_SERVICES_DEDICATED_OPT_INS.map((o) => [o.id, o.receiptKey]));
    expect(byId['opt-in-dedicated-event-hub']).toBe('dedicatedEventHub');
    expect(byId['opt-in-dedicated-spark-pool']).toBe(PUBLISHED_ENVIRONMENT_RECEIPT_KEY);
    expect(byId['opt-in-dedicated-kql-database']).toBe('dedicatedKqlDatabase');
  });

  it('the Spark pool note is the operator-specified text', () => {
    expect(DEDICATED_SPARK_POOL_COST_NOTE).toBe(
      'Dedicated Spark environment pool: opting in creates a separate Synapse Spark pool (envp…) for one environment. '
      + 'It bills its own vCore-hours whenever it runs, and each session after auto-pause pays a 2–4 min cold start. '
      + 'The session-level default adds no pool.',
    );
  });
});
