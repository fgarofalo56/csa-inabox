/**
 * The header that proves to an internal service that the Console is calling.
 *
 * Each service has its own key, `guid(<internal token>, 'loom-caller-<app name>-v1')`. Bicep
 * gives a service only its own (admin-plane/main.bicep, `callerKey`), and the Console works it
 * out from LOOM_INTERNAL_TOKEN, so code that runs inside one service cannot call another.
 * `scripts/csa-loom/ensure-caller-keys.mjs` writes the same values on an image roll.
 */
import { createHash } from 'node:crypto';

export const SERVICE_CALLER_HEADER = 'x-loom-caller';

export type InternalService =
  | 'loom-dbt-runner' | 'loom-transform-runner' | 'loom-wrangler-host' | 'loom-migrate'
  | 'loom-prpt-renderer' | 'loom-directlake' | 'loom-onelake';

/** Bicep's `guid(...)`: a version 5 UUID of the values joined with `-`. */
function armGuid(...values: string[]): string {
  const namespace = Buffer.from('11fb06fb712d4ddd98c7e71bbd588830', 'hex');
  const h = createHash('sha1').update(namespace).update(values.join('-'), 'utf8').digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  return h.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Empty when this Console has no internal token. The service then refuses the call and says why. */
export function serviceCallerHeader(service: InternalService): Record<string, string> {
  const token = (process.env.LOOM_INTERNAL_TOKEN || '').trim();
  return token ? { [SERVICE_CALLER_HEADER]: armGuid(token, `loom-caller-${service}-v1`) } : {};
}
