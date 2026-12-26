'use client';

/**
 * The value of a stage rule. An Azure resource is picked from the resources of
 * the deployment; a database or container name is typed.
 */
import { Input } from '@fluentui/react-components';
import { AzureBackedField, type AzureBackedKind } from '@/lib/components/azure/azure-backed-field';

/** The Azure resource each rule key names, by the picker that lists it. */
export const RULE_RESOURCE: Record<string, AzureBackedKind> = {
  warehouseServer: 'sql-host',
  adlsAccount: 'storage',
  synapseWorkspace: 'synapse',
  kustoClusterUri: 'adxUri',
  aiSearchService: 'aisearch',
};

export function StageRuleValue({ ruleKey, value, onChange }: {
  ruleKey: string; value: string; onChange: (value: string) => void;
}) {
  const kind = RULE_RESOURCE[ruleKey];
  if (kind) {
    return <AzureBackedField key={ruleKey} kind={kind} value={value} onChange={(v) => onChange(v ?? '')} surface="Stage rules" />;
  }
  const label = ruleKey === 'adlsContainer' ? 'Container name' : 'Database name';
  return <Input aria-label={label} placeholder={label} value={value} onChange={(_, d) => onChange(d.value)} style={{ minWidth: 200 }} />;
}
