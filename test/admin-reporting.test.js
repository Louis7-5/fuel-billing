'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { strFromU8, unzipSync } = require('fflate');
const { validReportRange } = require('../src/admin-reporting');
const { createReportExport } = require('../src/report-exports');

const report = {
  from: '2025-01-01',
  to: '2025-01-07',
  summary: {
    paid_orders: 1,
    matched_gross_tambala: '250000',
    prepaid_litres_milli: '10000',
    currently_reserved: 1,
    redemptions: 0,
    redeemed_litres_milli: '0',
    externally_recorded_refunds: 0,
    refunds_tambala: '0',
    manager_usage_entries: 0,
    audit_events: 0
  },
  prepaidOrders: [{
    paid_at: new Date('2025-01-02T12:00:00Z'),
    order_reference: 'ORDER-1',
    customer_name: 'Test <Customer>',
    station_name: 'Station',
    fuel_grade: 'petrol',
    package_name: '10 L',
    litres_milli: '10000',
    total_tambala: '250000',
    provider_reference: 'PAY-1',
    voucher_reference: 'VOUCHER-1',
    reservation_status: 'reserved',
    reserved_by: 'Attendant',
    reserved_at: null
  }],
  redemptions: [],
  refunds: [],
  usage: [],
  audit: [],
  fuel: { range: { from: '2024-12-25', to: '2024-12-31' }, stations: [] },
  loyalty: { progress: [] }
};

test('report date validation caps custom ranges at 366 inclusive days', () => {
  assert.equal(validReportRange('2025-01-01', '2026-01-01'), true);
  assert.equal(validReportRange('2025-01-01', '2026-01-02'), false);
  assert.equal(validReportRange('2025-02-29', '2025-03-01'), false);
  assert.equal(validReportRange('2025-02-02', '2025-02-01'), false);
});

test('Excel export is a valid multi-sheet OOXML archive with escaped text', async () => {
  const file = await createReportExport('excel', report);
  assert.equal(file.extension, 'xlsx');
  const archive = unzipSync(file.body);
  assert.ok(archive['[Content_Types].xml']);
  const workbook = strFromU8(archive['xl/workbook.xml']);
  assert.match(workbook, /name="Prepaid orders"/);
  const orders = strFromU8(archive['xl/worksheets/sheet2.xml']);
  assert.match(orders, /Test &lt;Customer&gt;/);
});

test('Word and PDF exports return their expected document formats', async () => {
  const word = await createReportExport('word', report);
  assert.equal(word.extension, 'docx');
  assert.ok(unzipSync(word.body)['word/document.xml']);
  const pdf = await createReportExport('pdf', report);
  assert.equal(pdf.extension, 'pdf');
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.equal(await createReportExport('csv', report), null);
});
