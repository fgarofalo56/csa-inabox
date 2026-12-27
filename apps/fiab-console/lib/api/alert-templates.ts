/**
 * Alerts that an editor of an item may create on Azure Monitor: a request names a
 * template and gives one number, and Loom writes the query. Each query reads the
 * logs of one resource, the dedicated SQL pool behind the item, and returns a row
 * when the alert should fire. Own query text needs the Scale role
 * (`alert-queries.ts`).
 *
 * The rows come from the diagnostic settings that
 * `platform/fiab/bicep/modules/landing-zone/synapse.bicep` puts on the pool.
 */
import { dedicatedPoolResourceId } from '@/lib/azure/synapse-pool-arm';
import { kqlEscapeSingle } from '@/lib/azure/kql-escape';

export interface AlertTemplate {
  id: string;
  label: string;
  description: string;
  /** The number the caller gives. */
  value: { label: string; min: number; max: number; default: number };
}

const REQUESTS = "AzureDiagnostics\n| where Category == 'ExecRequests'";
const metric = (name: string) => (from: string, n: number) =>
  `AzureMetrics\n| ${from}\n| where MetricName =~ '${name}'\n| summarize Value = max(Maximum)\n| where Value > ${n}`;

const POOL_TEMPLATES: (AlertTemplate & { kql: (from: string, n: number) => string })[] = [
  {
    id: 'failed-queries', label: 'Failed queries',
    description: 'Fires when more queries than this failed on the SQL pool in the look-back window.',
    value: { label: 'Failed queries', min: 0, max: 100_000, default: 5 },
    kql: (from, n) => `${REQUESTS}\n| ${from}\n| where column_ifexists('Status_s', '') =~ 'Failed'\n| summarize Value = dcount(column_ifexists('RequestId_s', ''))\n| where Value > ${n}`,
  },
  {
    id: 'long-queries', label: 'Long-running queries',
    description: 'Fires when a query that ended in the look-back window took longer than this.',
    value: { label: 'Minutes', min: 1, max: 1_440, default: 30 },
    kql: (from, n) => `${REQUESTS}\n| ${from}\n| where column_ifexists('Status_s', '') =~ 'Completed'\n| extend Minutes = datetime_diff('second', column_ifexists('EndTime_t', datetime(null)), column_ifexists('StartTime_t', datetime(null))) / 60.0\n| summarize Value = max(Minutes)\n| where Value > ${n}`,
  },
  {
    id: 'queued-queries', label: 'Queued queries',
    description: 'Fires when more queries than this waited at the same time for the SQL pool.',
    value: { label: 'Queued queries', min: 0, max: 1_000, default: 10 },
    kql: metric('QueuedQueries'),
  },
  {
    id: 'compute-use', label: 'Compute use',
    description: 'Fires when the SQL pool used more than this share of its compute (DWU).',
    value: { label: 'Percent', min: 1, max: 99, default: 90 },
    kql: metric('DWUUsedPercent'),
  },
];

const byType = (itemType: string) => (['warehouse', 'synapse-dedicated-sql-pool'].includes(itemType) ? POOL_TEMPLATES : []);

/** The templates an item of this type offers. */
export function alertTemplates(itemType: string): AlertTemplate[] {
  return byType(itemType).map(({ id, label, description, value }) => ({ id, label, description, value }));
}

/** The query of a template for the resource behind the item, or why the request is not valid. */
export async function templateQuery(itemType: string, template: string, value: unknown): Promise<{ query: string } | { error: string }> {
  const t = byType(itemType).find((x) => x.id === template);
  if (!t) return { error: 'This item has no alert template with that name.' };
  if (typeof value !== 'number' || !Number.isFinite(value) || value < t.value.min || value > t.value.max) {
    return { error: `${t.value.label}: give a number from ${t.value.min} to ${t.value.max}.` };
  }
  return { query: t.kql(`where _ResourceId =~ '${kqlEscapeSingle(await dedicatedPoolResourceId())}'`, value) };
}
