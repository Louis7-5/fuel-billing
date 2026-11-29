'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLitres, validDate, forecast } = require('../src/manager-analytics');

test('tank and daily readings accept bounded, exact thousandths of a litre', () => {
  assert.equal(parseLitres('0'), 0);
  assert.equal(parseLitres('12.034'), 12034);
  assert.equal(parseLitres('10000000'), 10000000000);
  for (const value of ['', '-1', '1e3', '1.0001', '10000000.001', '01', 1]) assert.equal(parseLitres(value), null);
  assert.equal(validDate('2024-02-29'), true);
  assert.equal(validDate('2025-02-29'), false);
});

test('forecast uses measured stock and recorded completed days without treating missing days as zero', () => {
  const now = Date.parse('2026-01-08T12:00:00Z');
  const stock = { litres_milli: '1200000', measured_at: new Date(now) };
  const result = forecast(stock, ['100000', '200000', '300000', null, null, null, null], now);
  assert.equal(result.sampleDays, 3);
  assert.equal(result.averageMilli, 200000);
  assert.equal(result.estimatedEmptyAt, '2026-01-14T12:00:00.000Z');
  assert.equal(forecast(stock, ['0', '0', '0'], now).reason, 'zero_usage');
  assert.equal(forecast(stock, ['0', '0', null], now).reason, 'insufficient_usage');
  assert.equal(forecast(null, [], now).reason, 'no_stock');
  assert.equal(forecast({ ...stock, measured_at: new Date(now - 86400001) }, ['1', '1', '1'], now).reason, 'stale_stock');
  assert.equal(forecast({ ...stock, litres_milli: '0' }, ['1', '1', '1'], now).reason, 'zero_stock');
  assert.equal(forecast(stock, ['1', '1', '1'], now).reason, 'beyond_horizon');
});
