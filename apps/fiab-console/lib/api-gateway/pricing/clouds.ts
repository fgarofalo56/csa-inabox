/** Cloud inference from an endpoint host (W4-4), with an admin override. Unknown hosts stay unknown: no price is guessed. */
import type { GatewayCloud } from '../registry/types';

const SUFFIXES: Array<[string, GatewayCloud]> = [
  ['.openai.azure.com', 'AzureCloud'],
  ['.cognitiveservices.azure.com', 'AzureCloud'],
  ['.services.ai.azure.com', 'AzureCloud'],
  ['.openai.azure.us', 'AzureUSGovernment'],
  ['.cognitiveservices.azure.us', 'AzureUSGovernment'],
  ['.services.ai.azure.us', 'AzureUSGovernment'],
];

export function cloudFromHost(host: string): GatewayCloud | undefined {
  const h = host.trim().toLowerCase();
  return SUFFIXES.find(([s]) => h.endsWith(s))?.[1];
}

/** Override (exact host, case-insensitive) wins over inference. */
export function resolveCloud(host: string, overrides: Record<string, GatewayCloud> = {}): GatewayCloud | undefined {
  return overrides[host.trim().toLowerCase()] ?? cloudFromHost(host);
}
