/** This service acts as the user it is told, so only the Console may tell it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refuseCaller } from '../src/caller.ts';

test('only the internal token opens the service', () => {
  assert.equal(refuseCaller('t', 't'), null);
  // BREAKS IF naming a user is enough again.
  assert.equal(refuseCaller(undefined, 't')?.status, 401);
  assert.equal(refuseCaller('x', 't')?.status, 401);
  assert.equal(refuseCaller(['t', 't'], 't')?.status, 401);
  assert.equal(refuseCaller('', '')?.status, 503);
});
