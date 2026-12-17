import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { SPARK_LEDGER_CONTAINER, SPARK_LEDGER_TTL_SECONDS } from '../spark-run-ledger';

/**
 * #5804 - the ARM rows for `spark-run-ledger` must agree with the code. Both Cosmos accounts set
 * disableLocalAuth=true, so the console cannot create the container itself: if a row is dropped or
 * its partition key / TTL drifts, tagged UAT requests fail at the intent write (or entries never expire).
 *
 * Values are lifted out of the bicep source, not retyped here. Each read is scoped to this container's
 * declaration so a neighbouring container's `ttl` can never be matched by mistake. Input that breaks
 * each test: change that row's TTL or partition key, or delete the row.
 */
const read = (rel: string) => readFileSync(resolve(__dirname, '../../../../../platform/fiab/bicep/modules', rel), 'utf8');
const adminPlane = () => read('admin-plane/loom-console-cosmos.bicep');
const landingZone = () => read('landing-zone/cosmos.bicep');

function sliceBetween(src: string, startNeedle: string, endNeedle: string): string {
  const start = src.indexOf(startNeedle);
  expect(start, `missing declaration ${startNeedle}`).toBeGreaterThan(-1);
  const rest = src.slice(start);
  const end = rest.indexOf(endNeedle);
  expect(end).toBeGreaterThan(-1);
  return rest.slice(0, end + endNeedle.length);
}

describe('#5804 - spark-run-ledger: ARM declarations agree with the code', () => {
  it('the code constants are the ones the ARM rows are written against', () => {
    expect(SPARK_LEDGER_CONTAINER).toBe('spark-run-ledger');
    expect(SPARK_LEDGER_TTL_SECONDS).toBe(24 * 60 * 60);
  });

  it('admin-plane: container name, defaultTtl and partition key', () => {
    const block = sliceBetween(adminPlane(), "resource sparkRunLedger '", '\n}\n');
    expect(block).toContain(`name: '${SPARK_LEDGER_CONTAINER}'`);
    expect(block).toContain(`id: '${SPARK_LEDGER_CONTAINER}'`);
    expect(Number(block.match(/defaultTtl:\s*(\d+)/)?.[1])).toBe(SPARK_LEDGER_TTL_SECONDS);
    expect(block).toMatch(/partitionKey:\s*\{\s*paths:\s*\['\/runTag'\]/);
  });

  it('landing-zone: container row ttl and partition key', () => {
    const block = sliceBetween(landingZone(), `{ name: '${SPARK_LEDGER_CONTAINER}'`, '}');
    expect(Number(block.match(/ttl:\s*(\d+)/)?.[1])).toBe(SPARK_LEDGER_TTL_SECONDS);
    expect(block).toMatch(/partitionKey:\s*'\/runTag'/);
  });
});
