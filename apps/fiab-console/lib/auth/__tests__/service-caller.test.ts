/** The Console and an internal service must work out the same key. */
import { afterEach, describe, expect, it } from 'vitest';
import { serviceCallerHeader, type InternalService } from '../service-caller';

const prior = process.env.LOOM_INTERNAL_TOKEN;
afterEach(() => { if (prior === undefined) delete process.env.LOOM_INTERNAL_TOKEN; else process.env.LOOM_INTERNAL_TOKEN = prior; });

describe('serviceCallerHeader', () => {
  // Values from scripts/csa-loom/ensure-caller-keys.mjs for the made-up token 'tok-1'.
  // BREAKS IF the Console derives a key in another way: the service would refuse it.
  it.each<[InternalService, string]>([
    ['loom-dbt-runner', '1ca01514-8435-5b6d-94d1-d3e735d04b32'],
    ['loom-transform-runner', 'e25d29fe-722f-54ca-aacc-1e9e28475c2c'],
    ['loom-wrangler-host', '528c1d2f-bdb7-5464-aace-339182a83ac8'],
    ['loom-migrate', 'ac17df6c-51ea-53be-9328-eb0624387a7c'],
    ['loom-prpt-renderer', '7b97f010-accd-5107-82fc-8290798d45d3'],
    ['loom-directlake', '14038b35-4129-56dd-add4-9bc4555ca1dd'],
    ['loom-onelake', 'c4939289-c0ca-5458-ab2f-df097312732e'],
  ])('sends %s the key the deployment gave it', (service, key) => {
    process.env.LOOM_INTERNAL_TOKEN = 'tok-1';
    expect(serviceCallerHeader(service)).toEqual({ 'x-loom-caller': key });
  });
  it('sends nothing without a token', () => {
    delete process.env.LOOM_INTERNAL_TOKEN;
    expect(serviceCallerHeader('loom-migrate')).toEqual({});
  });
});
