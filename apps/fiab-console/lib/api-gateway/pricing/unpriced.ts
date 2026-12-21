/** Deployment x price table (W4-4): every registered deployment with the price that applies, or "No price" and why. */
import type { GatewayCloud } from '../registry/types';
import { resolveCloud } from './clouds';
import { matchPrice } from './match';
import type { PriceRow } from './types';

export interface DeploymentInput {
  endpointId: string; endpointName: string; host: string; endpointCloud: string;
  deployment: string; model?: string; deploymentType?: string;
}

export interface DeploymentPrice extends DeploymentInput {
  cloud: GatewayCloud | undefined;
  /** null = no price applies (never 0). */
  price: PriceRow | null;
  /** Why there is no price, in words an administrator can act on. */
  why?: string;
}

export function priceDeployments(items: DeploymentInput[], rows: PriceRow[], overrides: Record<string, GatewayCloud>, at: string): DeploymentPrice[] {
  return items.map((d) => {
    const cloud = resolveCloud(d.host, overrides);
    if (!cloud) return { ...d, cloud, price: null, why: `The cloud for host ${d.host} is not known. Set it under Clouds and endpoints.` };
    if (!d.deploymentType) return { ...d, cloud, price: null, why: 'The deployment type (SKU) is not known for this deployment.' };
    const m = matchPrice(rows, { cloud, model: d.model, deploymentType: d.deploymentType, at });
    if (!m.ok) return { ...d, cloud, price: null, why: `No price row for ${d.model ?? 'this model'} on ${d.deploymentType} in ${cloud}. Record one under Prices.` };
    return { ...d, cloud, price: m.price };
  });
}
