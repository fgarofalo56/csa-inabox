import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refuseCaller } from '../src/caller.mjs';

test('only the right key opens the service', () => {
  assert.equal(refuseCaller('k', 'k'), null);
  // BREAKS IF the comparison is dropped, or an unset key means open.
  assert.equal(refuseCaller('other', 'k').status, 401);
  assert.equal(refuseCaller(undefined, 'k').status, 401);
  assert.equal(refuseCaller('', '').status, 503);
});
