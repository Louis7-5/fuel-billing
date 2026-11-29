'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeBalance } = require('../src/loyalty');

test('loyalty balances retain remainder and count each repeatable target', () => {
  assert.deepEqual(summarizeBalance('11999', '12000'), {
    points_balance: '11999',
    rewards_reached: '0',
    points_into_target: '11999',
    points_to_next: '1'
  });
  assert.deepEqual(summarizeBalance('32000', '12000'), {
    points_balance: '32000',
    rewards_reached: '2',
    points_into_target: '8000',
    points_to_next: '4000'
  });
});
