'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimate, formatMoney } = require('../public/fuel-math');

test('custom budget uses the selected rate and rounds litres down to 3 decimals', () => {
  assert.deepEqual(estimate('10000', 561900), { tambala: '1000000', litres: '1.779' });
  assert.deepEqual(estimate('10000', 686300), { tambala: '1000000', litres: '1.457' });
  assert.deepEqual(estimate('5619', 561900), { tambala: '561900', litres: '1.000' });
  assert.equal(formatMoney('1000001'), 'MWK 10,000.01');
});

test('invalid, unpriced and too-small amounts cannot produce an estimate', () => {
  for (const value of ['', '0', '-1', '1.001', '1e4', '100000000', '0.01']) {
    assert.ok(estimate(value, 561900).error, value);
  }
  assert.ok(estimate('1000', null).error);
  assert.ok(estimate('1000', 0).error);
});
