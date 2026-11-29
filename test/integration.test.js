'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { createApp } = require('../src/app');
const { hashPassword, token, hashToken } = require('../src/security');
const { encryptSecret } = require('../src/voucher-secrets');

test('account, catalogue, authorization, CSRF, and audit flow', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  t.after(() => pool.end());
  const schema = await fs.readFile(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  const migration = await pool.connect();
  try {
    await migration.query('BEGIN');
    await migration.query('CREATE SCHEMA migration_check');
    await migration.query('SET LOCAL search_path TO migration_check');
    await migration.query(`CREATE TABLE users (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, full_name text NOT NULL, phone text NOT NULL UNIQUE,
      password_hash text NOT NULL, role text NOT NULL, station_id bigint, active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now())`);
    await migration.query("INSERT INTO users (full_name,phone,password_hash,role) VALUES ('Existing manager','+26511111111','hash','manager')");
    await migration.query(schema);
    await migration.query(schema);
    assert.equal((await migration.query('SELECT username FROM users')).rows[0].username, 'staff-1');
  } finally {
    await migration.query('ROLLBACK');
    migration.release();
  }
  await pool.query(schema);
  const transaction = async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  };
  const origin = 'http://localhost:3000';
  const app = createApp({ pool, transaction, origin, secureCookies: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let base = `http://127.0.0.1:${server.address().port}`;
  const adminLoginPage = await fetch(`${base}/admin/login`);
  assert.equal(adminLoginPage.status, 200);
  assert.match(await adminLoginPage.text(), /Administrator sign in/);
  assert.equal((await fetch(`${base}/admin`)).status, 200);
  const suffix = crypto.randomInt(10000000, 99999999);
  let cookie = '';
  async function request(url, { method = 'GET', body, csrf, requestOrigin = origin } = {}) {
    const headers = { origin: requestOrigin };
    if (cookie) headers.cookie = cookie;
    if (body) headers['content-type'] = 'application/json';
    if (csrf) headers['x-csrf-token'] = csrf;
    const response = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: response.status, body: await response.json(), cacheControl: response.headers.get('cache-control') };
  }
  const initialSetup = await request('/api/setup/status');
  assert.equal(typeof initialSetup.body.setupRequired, 'boolean');
  const password = 'correct horse battery';
  const phone = `+265${suffix}`;
  assert.equal((await request('/api/customer/history')).status, 401);
  assert.equal((await request('/api/attendant/station')).status, 401);
  let result = await request('/api/register', { method: 'POST', body: { fullName: 'Test Customer', phone, password }, requestOrigin: 'https://attacker.example' });
  assert.equal(result.status, 403);
  result = await request('/api/register', { method: 'POST', body: { fullName: 'Test Customer', phone, password } });
  assert.equal(result.status, 201);
  let current = await request('/api/session');
  assert.equal(current.body.user.role, 'customer');
  const customerId = current.body.user.id;
  assert.deepEqual((await request('/api/customer/history')).body.orders, []);
  assert.equal((await request('/api/attendant/station')).status, 403);
  assert.equal((await request('/api/management/admin/dashboard')).status, 403);
  assert.equal((await request('/api/management/admin/reports?from=2025-01-01&to=2025-01-07')).status, 403);
  assert.equal((await request('/api/management/admin/loyalty', { method: 'PUT', csrf: current.body.csrfToken, body: {} })).status, 403);
  result = await request('/api/admin/stations', { method: 'POST', csrf: current.body.csrfToken, body: { code: `S${suffix}`, name: 'Test station', location: 'Test', active: true } });
  assert.equal(result.status, 403);
  result = await request('/api/admin/rates/petrol', { method: 'PUT', csrf: current.body.csrfToken, body: { priceTambala: 561900 } });
  assert.equal(result.status, 403);
  assert.equal((await request('/api/admin/packages/1/availability', { method: 'PUT', csrf: current.body.csrfToken, body: { active: false } })).status, 403);
  result = await request('/api/logout', { method: 'POST' });
  assert.equal(result.status, 403);
  result = await request('/api/logout', { method: 'POST', csrf: current.body.csrfToken });
  assert.equal(result.status, 200);
  result = await request('/api/login', { method: 'POST', body: { phone, password: 'wrong password' } });
  assert.equal(result.status, 401);
  result = await request('/api/admin/login', { method: 'POST', body: { identifier: phone, password } });
  assert.equal(result.status, 401);
  assert.equal((await request('/api/session')).body.user, null);
  const adminPhone = `+266${suffix}`;
  const adminUsername = `admin-${suffix}`;
  if (initialSetup.body.setupRequired) {
    result = await request('/api/setup/admin', {
      method: 'POST',
      body: { fullName: 'Test Admin', phone: adminPhone, username: adminUsername, password }
    });
    assert.equal(result.status, 201);
    assert.equal((await request('/api/setup/status')).body.setupRequired, false);
  } else {
    await pool.query('INSERT INTO users (full_name, phone, username, password_hash, role) VALUES ($1, $2, $3, $4, $5)',
      ['Test Admin', adminPhone, adminUsername, await hashPassword(password), 'admin']);
  }
  result = await request('/api/admin/login', { method: 'POST', body: { identifier: adminUsername.toUpperCase(), password } });
  assert.equal(result.status, 200);
  current = await request('/api/session');
  assert.equal((await request('/api/customer/history')).status, 403);
  assert.equal((await request('/api/management/admin/dashboard')).status, 200);
  assert.equal((await request('/api/management/admin/reports?from=2025-02-29&to=2025-03-01')).status, 400);
  result = await request('/api/management/admin/reports?from=2020-01-01&to=2020-01-07');
  assert.equal(result.status, 200);
  assert.equal(typeof result.body.summary.paid_orders, 'number');
  result = await request('/api/management/admin/loyalty', {
    method: 'PUT',
    csrf: current.body.csrfToken,
    body: { active: true, pointsPerLitre: 10, thresholdPoints: '12000', rewardLitresMilli: '10000' }
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.claimsEnabled, false);
  assert.equal((await request('/api/management/admin/loyalty', {
    method: 'PUT',
    csrf: current.body.csrfToken,
    body: { active: true, pointsPerLitre: 0, thresholdPoints: '0', rewardLitresMilli: '0' }
  })).status, 400);
  result = await request('/api/admin/rates/petrol', { method: 'PUT', csrf: current.body.csrfToken, body: { priceTambala: 561900 } });
  assert.equal(result.status, 200);
  result = await request('/api/admin/rates/petrol', { method: 'PUT', csrf: current.body.csrfToken, body: { priceTambala: 0 } });
  assert.equal(result.status, 400);
  result = await request('/api/admin/rates/petrol', { method: 'PUT', csrf: current.body.csrfToken, body: { priceTambala: 562000 } });
  assert.equal(result.status, 200);
  const rateAudit = await pool.query('SELECT details FROM audit_log WHERE subject_type = $1 AND subject_id = $2 AND action = $3', ['fuel_rate', 'petrol', 'update']);
  assert.equal(rateAudit.rows[0].details.before.price_tambala, 561900);
  assert.equal(rateAudit.rows[0].details.after.price_tambala, 562000);
  result = await request('/api/catalog');
  assert.ok(result.body.rates.some((item) => item.grade === 'petrol' && item.price_tambala === 562000));
  result = await request('/api/admin/stations', { method: 'POST', csrf: current.body.csrfToken, body: { code: `S${suffix}`, name: 'Test station', location: 'Test', active: true } });
  assert.equal(result.status, 201);
  const stationId = result.body.id;
  result = await request('/api/admin/packages', { method: 'POST', csrf: current.body.csrfToken, body: { name: `Test ${suffix}`, grade: 'Petrol', litres: 10, priceTambala: 250000, validityHours: 24, active: true } });
  assert.equal(result.status, 201);
  const packageId = result.body.id;
  result = await request('/api/catalog');
  assert.equal(result.body.paymentsAvailable, false);
  assert.ok(result.body.packages.some((item) => item.id === packageId));
  const pending = await pool.query('INSERT INTO fuel_packages (name, grade, litres, price_tambala, validity_hours) VALUES ($1, $2, $3, NULL, NULL) RETURNING id', [`Pending ${suffix}`, 'Diesel', 20]);
  result = await request('/api/catalog');
  const pendingPackage = result.body.packages.find((item) => item.id === pending.rows[0].id);
  assert.equal(pendingPackage.price_tambala, null);
  assert.equal(pendingPackage.validity_hours, null);
  assert.equal((await request(`/api/admin/packages/${pending.rows[0].id}/availability`, { method: 'PUT', body: { active: false } })).status, 403);
  assert.equal((await request(`/api/admin/packages/${pending.rows[0].id}/availability`, { method: 'PUT', csrf: current.body.csrfToken, body: { active: false } })).status, 200);
  assert.ok(!(await request('/api/catalog')).body.packages.some((item) => item.id === pending.rows[0].id));
  assert.ok((await request('/api/admin/catalog')).body.packages.some((item) => item.id === pending.rows[0].id && !item.active));
  assert.equal((await request(`/api/admin/packages/${pending.rows[0].id}/availability`, { method: 'PUT', csrf: current.body.csrfToken, body: { active: true } })).status, 200);
  assert.ok((await request('/api/catalog')).body.packages.some((item) => item.id === pending.rows[0].id));
  const availabilityAudit = await pool.query("SELECT action FROM audit_log WHERE subject_type='fuel_package' AND subject_id=$1 ORDER BY id", [pending.rows[0].id]);
  assert.deepEqual(availabilityAudit.rows.map((row) => row.action), ['archive', 'restore']);
  result = await request(`/api/admin/packages/${pending.rows[0].id}`, { method: 'PUT', csrf: current.body.csrfToken, body: { name: `Pending ${suffix}`, grade: 'Diesel', litres: 20, priceTambala: 0, validityHours: 24, active: true } });
  assert.equal(result.status, 400);
  const audit = await pool.query('SELECT action FROM audit_log WHERE subject_type = $1 AND subject_id = $2', ['fuel_package', String(packageId)]);
  assert.equal(audit.rows[0].action, 'create');
  result = await request(`/api/admin/packages/${packageId}`, { method: 'PUT', csrf: current.body.csrfToken, body: { name: `Test ${suffix}`, grade: 'Petrol', litres: 10, priceTambala: 300000, validityHours: 24, active: false } });
  assert.equal(result.status, 200);
  result = await request('/api/catalog');
  assert.ok(!result.body.packages.some((item) => item.id === packageId));
  const changes = await pool.query('SELECT details FROM audit_log WHERE subject_type = $1 AND subject_id = $2 AND action = $3', ['fuel_package', String(packageId), 'update']);
  assert.equal(changes.rows[0].details.before.price_tambala, '250000');
  assert.equal(changes.rows[0].details.after.price_tambala, '300000');
  result = await request('/api/orders', { method: 'POST', csrf: current.body.csrfToken, body: {} });
  assert.equal(result.status, 404);

  const originalKey = process.env.VOUCHER_ENCRYPTION_KEY;
  t.after(() => {
    if (originalKey === undefined) delete process.env.VOUCHER_ENCRYPTION_KEY;
    else process.env.VOUCHER_ENCRYPTION_KEY = originalKey;
  });
  const key = crypto.randomBytes(32);
  process.env.VOUCHER_ENCRYPTION_KEY = key.toString('base64');
  const qrToken = token();
  const pin = '123456';
  const voucherReference = `V-${suffix}`;
  const makeOrder = async (reference) => (await pool.query(
    `INSERT INTO customer_orders
      (reference, customer_id, station_id, station_name, fuel_grade, package_name, litres_milli, total_tambala, payment_method, status, paid_at)
     VALUES ($1, $2, $3, 'Test station', 'Petrol', '10 L', 10000, 250000, 'Card', 'paid', now()) RETURNING id`,
    [reference, customerId, stationId]
  )).rows[0].id;
  const verifiedOrder = await makeOrder(`O-${suffix}`);
  const unverifiedOrder = await makeOrder(`U-${suffix}`);
  await pool.query(
    `INSERT INTO payments (order_id, provider, provider_reference, amount_tambala, status, verified_at)
     VALUES ($1, 'test', $2, 250000, 'confirmed', now()), ($3, 'test', $4, 1, 'confirmed', now())`,
    [verifiedOrder, `P-${suffix}`, unverifiedOrder, `M-${suffix}`]
  );
  await pool.query(
    `INSERT INTO vouchers (order_id, reference, token_hash, token_encrypted, pin_hash, pin_encrypted, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', now() + interval '1 day')`,
    [verifiedOrder, voucherReference, hashToken(qrToken), encryptSecret(qrToken, voucherReference, 'qr', key),
      await hashPassword(pin), encryptSecret(pin, voucherReference, 'pin', key)]
  );
  const otherToken = token();
  const unverifiedReference = `UV-${suffix}`;
  await pool.query(
    `INSERT INTO vouchers (order_id, reference, token_hash, token_encrypted, pin_hash, pin_encrypted, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', now() + interval '1 day')`,
    [unverifiedOrder, unverifiedReference, hashToken(otherToken), encryptSecret(otherToken, unverifiedReference, 'qr', key),
      await hashPassword(pin), encryptSecret(pin, unverifiedReference, 'pin', key)]
  );
  await request('/api/logout', { method: 'POST', csrf: current.body.csrfToken });
  await request('/api/login', { method: 'POST', body: { phone, password } });
  result = await request('/api/customer/history');
  assert.equal(result.status, 200);
  assert.equal(result.cacheControl, 'no-store');
  assert.equal(result.body.orders.find((row) => row.id === unverifiedOrder).status, 'verification_pending');
  assert.equal(result.body.orders.find((row) => row.id === verifiedOrder).receipt_available, true);
  assert.ok(!JSON.stringify(result.body).includes(qrToken));
  assert.equal((await request(`/api/customer/history/${unverifiedOrder}/receipt`)).status, 404);
  result = await request(`/api/customer/history/${verifiedOrder}/receipt`);
  assert.equal(result.status, 200);
  assert.match(result.body.receipt.qrImage, /^data:image\/png;base64,/);
  assert.equal(result.body.receipt.pin, pin);
  assert.ok(!JSON.stringify(result.body).includes(qrToken));
  delete process.env.VOUCHER_ENCRYPTION_KEY;
  assert.equal((await request(`/api/customer/history/${verifiedOrder}/receipt`)).status, 503);
  process.env.VOUCHER_ENCRYPTION_KEY = key.toString('base64');
  const otherPhone = `+267${suffix}`;
  await request('/api/register', { method: 'POST', body: { fullName: 'Another Customer', phone: otherPhone, password } });
  assert.equal((await request(`/api/customer/history/${verifiedOrder}/receipt`)).status, 404);
  assert.deepEqual((await request('/api/customer/history')).body.orders, []);
  await request('/api/login', { method: 'POST', body: { phone, password } });
  await pool.query("UPDATE vouchers SET expires_at = now() - interval '1 minute' WHERE order_id = $1", [verifiedOrder]);
  result = await request(`/api/customer/history/${verifiedOrder}/receipt`);
  assert.equal(result.body.receipt.voucher_status, 'expired');
  assert.equal(result.body.receipt.qrImage, undefined);
  assert.equal(result.body.receipt.pin, undefined);
  await pool.query(
    `INSERT INTO customer_orders (reference, customer_id, station_id, station_name, fuel_grade, package_name, litres_milli, total_tambala, payment_method, status)
     SELECT 'page-' || $1 || '-' || n, $2, $3, 'Test station', 'Diesel', '10 L', 10000, 250000, 'Card', 'pending'
     FROM generate_series(1, 26) AS n`, [String(suffix), customerId, stationId]
  );
  result = await request('/api/customer/history');
  assert.equal(result.body.orders.length, 25);
  assert.ok(result.body.nextBefore);
  result = await request(`/api/customer/history?before=${result.body.nextBefore}`);
  assert.ok(result.body.orders.some((row) => row.id === verifiedOrder));
  assert.equal((await request('/api/customer/history?before=9999999999999999999')).status, 400);

  const attendantPhone = `+268${suffix}`;
  const environment = {
    ...process.env,
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    ATTENDANT_NAME: 'Test Attendant',
    ATTENDANT_PHONE: attendantPhone,
    ATTENDANT_USERNAME: `attendant-${suffix}`,
    ATTENDANT_PASSWORD: password,
    ATTENDANT_STATION_CODE: `S${suffix}`
  };
  const script = path.join(__dirname, '..', 'scripts', 'create-attendant.js');
  const invalidStation = spawnSync(process.execPath, [script], { env: { ...environment, ATTENDANT_STATION_CODE: 'MISSING' }, encoding: 'utf8' });
  assert.notEqual(invalidStation.status, 0);
  assert.equal((await pool.query('SELECT id FROM users WHERE phone=$1', [attendantPhone])).rowCount, 0);
  const created = spawnSync(process.execPath, [script], { env: environment, encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  const createdUser = await pool.query('SELECT id, role, station_id FROM users WHERE phone=$1', [attendantPhone]);
  assert.equal(createdUser.rows[0].role, 'attendant');
  assert.equal(createdUser.rows[0].station_id, stationId);
  const staffAudit = await pool.query('SELECT details FROM audit_log WHERE subject_type=$1 AND subject_id=$2', ['user', createdUser.rows[0].id]);
  assert.equal(staffAudit.rows[0].details.station_id, stationId);
  result = await request('/api/login', { method: 'POST', body: { identifier: environment.ATTENDANT_USERNAME, password } });
  assert.equal(result.status, 200);
  result = await request('/api/attendant/station?stationId=999');
  assert.equal(result.status, 200);
  assert.equal(result.body.station.id, stationId);
  assert.equal((await request('/api/customer/history')).status, 403);
  assert.equal((await request('/api/management/manager/dashboard')).status, 403);
  assert.equal((await request('/api/management/admin/overview')).status, 403);

  await request('/api/login', { method: 'POST', body: { phone: adminPhone, password } });
  current = await request('/api/session');
  const adminCsrf = current.body.csrfToken;
  const adminCookie = cookie;
  const managerPhone = `+269${suffix}`;
  const managerUsername = `manager-${suffix}`;
  const staffBody = { fullName: 'Test Manager', phone: managerPhone, username: managerUsername, role: 'manager', stationId, active: true, password };
  assert.equal((await request('/api/management/admin/staff', { method: 'POST', body: staffBody })).status, 403);
  result = await request('/api/management/admin/staff', { method: 'POST', csrf: adminCsrf, body: staffBody });
  assert.equal(result.status, 201);
  const managerId = result.body.id;
  assert.equal(result.body.username, managerUsername);
  assert.equal((await request('/api/management/admin/staff', { method: 'POST', csrf: adminCsrf, body: { ...staffBody, phone: `+264${suffix}`, username: managerUsername.toUpperCase() } })).status, 409);
  assert.equal((await request('/api/management/admin/staff', { method: 'POST', csrf: adminCsrf, body: { ...staffBody, phone: `+264${suffix}`, username: 'staff-123' } })).status, 400);
  assert.equal((await request('/api/management/admin/staff', { method: 'POST', csrf: adminCsrf, body: { ...staffBody, phone: `+264${suffix}`, stationId: '9999999999999999999' } })).status, 400);
  const otherStation = await pool.query('INSERT INTO stations (code,name,location) VALUES ($1,$2,$3) RETURNING id', [`OTHER${suffix}`, 'Other station', 'Other']);
  const makeRedemption = async (targetStation, reference) => {
    const order = await pool.query(`INSERT INTO customer_orders
      (reference,customer_id,station_id,station_name,fuel_grade,package_name,litres_milli,total_tambala,payment_method,status,paid_at)
      VALUES ($1,$2,$3,'Station','Petrol','10 L',10000,250000,'Card','paid',now()) RETURNING id`, [reference, customerId, targetStation]);
    await pool.query(`INSERT INTO payments (order_id,provider,provider_reference,amount_tambala,status,verified_at)
      VALUES ($1,'test',$2,250000,'confirmed',now())`, [order.rows[0].id, `P-${reference}`]);
    const voucher = await pool.query(`INSERT INTO vouchers (order_id,reference,token_hash,token_encrypted,pin_hash,pin_encrypted,status,expires_at)
      VALUES ($1,$2,$3,'encrypted','hash','encrypted','redeemed',now()+interval '1 day') RETURNING id`,
      [order.rows[0].id, `V-${reference}`, `hash-${reference}`]);
    await pool.query('INSERT INTO redemptions (voucher_id,attendant_id,station_id) VALUES ($1,$2,$3)', [voucher.rows[0].id, createdUser.rows[0].id, targetStation]);
    return `V-${reference}`;
  };
  const redeemedRef = await makeRedemption(stationId, `R-${suffix}`);
  await makeRedemption(otherStation.rows[0].id, `OTHER-${suffix}`);
  result = await request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: { voucherReference: redeemedRef, reason: 'test cancellation', confirmedUndispensed: true } });
  assert.equal(result.status, 409);
  result = await request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: { voucherReference: unverifiedReference, reason: 'test cancellation', confirmedUndispensed: true } });
  assert.equal(result.status, 409);
  result = await request('/api/management/admin/refunds', { method: 'POST', csrf: adminCsrf, body: { orderReference: `O-${suffix}`, externalReference: `REF-${suffix}`, reason: 'test refund', confirmedExternal: true } });
  assert.equal(result.status, 409);

  cookie = '';
  await request('/api/login', { method: 'POST', body: { identifier: managerUsername, password } });
  const managerCookie = cookie;
  const managerSession = await request('/api/session');
  assert.equal(managerSession.body.user.username, managerUsername);
  assert.equal(managerSession.body.user.station_name, 'Test station');
  result = await request(`/api/management/manager/dashboard?stationId=${otherStation.rows[0].id}`);
  assert.equal(result.status, 200);
  assert.equal(result.body.station.id, stationId);
  assert.equal(result.body.salesToday.count, '2');
  assert.equal(result.body.redemptionsToday.count, '1');
  assert.equal(result.body.redemptionsToday.litres_milli, '10000');
  assert.equal(result.body.activity.length, 1);
  assert.equal(result.body.activity[0].voucher_reference, redeemedRef);
  assert.equal(result.body.redemptionAvailable, false);
  assert.equal((await request('/api/management/admin/overview')).status, 403);
  assert.equal((await request('/api/management/admin/refunds', { method: 'POST', csrf: managerSession.body.csrfToken, body: {} })).status, 403);
  const analyticsCsrf = managerSession.body.csrfToken;
  await pool.query(`INSERT INTO station_fuel_stock (station_id,grade,litres_milli,recorded_by) VALUES ($1,'diesel',9000000,$2)`,
    [otherStation.rows[0].id, managerId]);
  assert.equal((await request('/api/manager-analytics/stock', { method: 'PUT', body: { grade: 'petrol', litres: '1200' } })).status, 403);
  assert.equal((await request('/api/manager-analytics/stock', { method: 'PUT', csrf: analyticsCsrf, body: { grade: 'petrol', litres: '-1' } })).status, 400);
  assert.equal((await request('/api/manager-analytics/stock', { method: 'PUT', csrf: analyticsCsrf, body: { grade: 'petrol', litres: '1200', stationId: otherStation.rows[0].id } })).status, 200);
  result = await request('/api/manager-analytics');
  assert.equal(result.body.days.length, 7);
  assert.equal(result.body.grades.find((item) => item.grade === 'petrol').forecast.reason, 'insufficient_usage');
  assert.equal(result.body.grades.find((item) => item.grade === 'diesel').forecast.reason, 'no_stock');
  assert.equal((await pool.query("SELECT id FROM stations s JOIN station_fuel_stock f ON f.station_id=s.id WHERE f.station_id=$1 AND f.grade='petrol'", [otherStation.rows[0].id])).rowCount, 0);
  assert.equal((await request('/api/manager-analytics/usage', { method: 'PUT', csrf: analyticsCsrf, body: { grade: 'petrol', date: '2025-02-29', litres: '1' } })).status, 400);
  assert.equal((await request('/api/manager-analytics/usage', { method: 'PUT', csrf: analyticsCsrf, body: { grade: 'petrol', date: '2000-01-01', litres: '1' } })).status, 400);
  const dates = result.body.days.map((row) => row.day);
  for (const [index, litres] of ['100', '200', '300'].entries()) {
    assert.equal((await request('/api/manager-analytics/usage', { method: 'PUT', csrf: analyticsCsrf,
      body: { grade: 'petrol', date: dates[index], litres } })).status, 200);
  }
  result = await request('/api/manager-analytics');
  const petrol = result.body.grades.find((item) => item.grade === 'petrol');
  assert.equal(petrol.forecast.sampleDays, 3);
  assert.equal(petrol.forecast.averageMilli, 200000);
  assert.equal(new Date(petrol.forecast.estimatedEmptyAt).getTime() - new Date(petrol.stock.measured_at).getTime(), 6 * 86400000);
  assert.equal(result.body.days[3].petrol_litres_milli, null);
  assert.equal((await request('/api/manager-analytics/usage', { method: 'PUT', csrf: analyticsCsrf,
    body: { grade: 'petrol', date: dates[0], litres: '0' } })).status, 200);
  result = await request('/api/manager-analytics');
  assert.equal(result.body.days[0].petrol_litres_milli, '0');
  assert.equal((await pool.query("SELECT id FROM audit_log WHERE actor_id=$1 AND action IN ('record_fuel_stock','record_daily_usage')", [managerId])).rowCount, 5);
  await pool.query("UPDATE station_fuel_stock SET measured_at=now()-interval '25 hours' WHERE station_id=$1", [stationId]);
  assert.equal((await request('/api/manager-analytics')).body.grades.find((item) => item.grade === 'petrol').forecast.reason, 'stale_stock');
  cookie = adminCookie;
  assert.equal((await request('/api/manager-analytics')).status, 403);
  cookie = managerCookie;
  await pool.query('UPDATE stations SET active=false WHERE id=$1', [stationId]);
  assert.equal((await request('/api/management/manager/dashboard')).status, 403);
  assert.equal((await request('/api/manager-analytics')).status, 403);
  await pool.query('UPDATE stations SET active=true WHERE id=$1', [stationId]);

  assert.equal((await request('/api/test-redemption/manager/reservations')).status, 503);
  const testApp = createApp({ pool, transaction, origin, secureCookies: false, testRedemption: true });
  const testServer = testApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => testServer.once('listening', resolve));
  t.after(() => new Promise((resolve) => testServer.close(resolve)));
  const originalBase = base;
  base = `http://127.0.0.1:${testServer.address().port}`;
  const testOrder = await makeOrder(`TEST-REDEEM-${suffix}`);
  const testReference = `TEST-V-${suffix}`;
  const testToken = token();
  await pool.query(`INSERT INTO payments (order_id,provider,provider_reference,amount_tambala,status,verified_at)
    VALUES ($1,'test',$2,250000,'confirmed',now())`, [testOrder, `TEST-P-${suffix}`]);
  const testVoucher = (await pool.query(`INSERT INTO vouchers (order_id,reference,token_hash,token_encrypted,pin_hash,pin_encrypted,status,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,'active',now()+interval '1 day') RETURNING id`,
  [testOrder, testReference, hashToken(testToken), encryptSecret(testToken, testReference, 'qr', key), await hashPassword(pin),
    encryptSecret(pin, testReference, 'pin', key)])).rows[0].id;
  cookie = '';
  await request('/api/login', { method: 'POST', body: { phone: attendantPhone, password } });
  const attendantCookie = cookie;
  const attendantCsrf = (await request('/api/session')).body.csrfToken;
  const verifyBody = { reference: testReference, pin };
  assert.equal((await request('/api/test-redemption/attendant/verify', { method: 'POST', body: verifyBody })).status, 403);
  assert.equal((await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: { qrToken: otherToken } })).status, 409);
  await pool.query("UPDATE vouchers SET expires_at=now()-interval '1 minute' WHERE id=$1", [testVoucher]);
  assert.equal((await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: verifyBody })).status, 409);
  await pool.query("UPDATE vouchers SET expires_at=now()+interval '1 day' WHERE id=$1", [testVoucher]);
  await pool.query('UPDATE customer_orders SET station_id=$1 WHERE id=$2', [otherStation.rows[0].id, testOrder]);
  assert.equal((await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: verifyBody })).status, 403);
  await pool.query('UPDATE customer_orders SET station_id=$1 WHERE id=$2', [stationId, testOrder]);
  for (let attempt = 1; attempt <= 5; attempt++) {
    result = await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: { ...verifyBody, pin: '999999' } });
    assert.equal(result.status, attempt === 5 ? 429 : 401);
  }
  assert.equal((await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: verifyBody })).status, 429);
  await pool.query("UPDATE voucher_pin_attempts SET locked_until=now()-interval '1 second' WHERE reference_hash=$1", [hashToken(testReference)]);
  const reservations = await Promise.all([
    request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: verifyBody }),
    request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: { qrToken: testToken } })
  ]);
  assert.deepEqual(reservations.map((item) => item.status), [200, 200]);
  const reservationId = reservations[0].body.reservation.id;
  assert.equal(reservationId, reservations[1].body.reservation.id);
  assert.equal((await pool.query('SELECT id FROM voucher_reservations WHERE voucher_id=$1', [testVoucher])).rowCount, 1);
  cookie = '';
  await request('/api/login', { method: 'POST', body: { phone, password } });
  result = await request(`/api/customer/history/${testOrder}/receipt`);
  assert.equal(result.body.receipt.voucher_status, 'reserved');
  assert.equal(result.body.receipt.qrImage, undefined);
  assert.equal(result.body.receipt.pin, undefined);
  assert.equal((await request('/api/test-redemption/attendant/reservations')).status, 403);
  cookie = adminCookie;
  assert.equal((await request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf,
    body: { voucherReference: testReference, reason: 'test cancellation', confirmedUndispensed: true } })).status, 409);
  assert.equal((await request('/api/test-redemption/manager/reservations')).status, 403);
  cookie = managerCookie;
  const managerCsrf = managerSession.body.csrfToken;
  assert.ok((await request('/api/test-redemption/manager/reservations')).body.reservations.some((r) => r.id === reservationId));
  await pool.query('UPDATE users SET station_id=$1 WHERE id=$2', [otherStation.rows[0].id, managerId]);
  assert.equal((await request(`/api/test-redemption/manager/reservations/${reservationId}/release`, { method: 'POST', csrf: managerCsrf,
    body: { reason: 'no fuel dispensed', confirmedNoFuel: true } })).status, 403);
  await pool.query('UPDATE users SET station_id=$1 WHERE id=$2', [stationId, managerId]);
  assert.equal((await request(`/api/test-redemption/manager/reservations/${reservationId}/release`, { method: 'POST', csrf: managerCsrf,
    body: { reason: 'no fuel dispensed', confirmedNoFuel: false } })).status, 400);
  assert.equal((await request(`/api/test-redemption/manager/reservations/${reservationId}/release`, { method: 'POST', csrf: managerCsrf,
    body: { reason: 'no fuel dispensed', confirmedNoFuel: true } })).status, 200);
  cookie = attendantCookie;
  assert.equal((await request(`/api/test-redemption/attendant/reservations/${reservationId}/confirm`, { method: 'POST', csrf: attendantCsrf,
    body: { confirmedDispensed: true } })).status, 409);
  result = await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: { qrToken: testToken } });
  assert.equal(result.status, 200);
  const newReservation = result.body.reservation.id;
  await pool.query("UPDATE vouchers SET expires_at=now()-interval '1 minute' WHERE id=$1", [testVoucher]);
  const confirmations = await Promise.all([
    request(`/api/test-redemption/attendant/reservations/${newReservation}/confirm`, { method: 'POST', csrf: attendantCsrf, body: { confirmedDispensed: true } }),
    request(`/api/test-redemption/attendant/reservations/${newReservation}/confirm`, { method: 'POST', csrf: attendantCsrf, body: { confirmedDispensed: true } })
  ]);
  assert.deepEqual(confirmations.map((item) => item.status).sort(), [200, 409]);
  result = await request('/api/test-redemption/attendant/verify', { method: 'POST', csrf: attendantCsrf, body: { qrToken: testToken } });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /already redeemed/i);
  assert.equal((await pool.query('SELECT id FROM redemptions WHERE voucher_id=$1', [testVoucher])).rowCount, 1);
  const redemptionAudit = await pool.query("SELECT action, details FROM audit_log WHERE subject_type='voucher' AND subject_id=$1 ORDER BY id", [testVoucher]);
  assert.ok(redemptionAudit.rows.some((row) => row.action === 'release_reservation' && row.details.confirmed_no_fuel));
  assert.ok(redemptionAudit.rows.some((row) => row.action === 'voucher_reuse_attempt'));
  assert.ok(!JSON.stringify(redemptionAudit.rows).includes(testToken));
  cookie = '';
  await request('/api/login', { method: 'POST', body: { phone, password } });
  result = await request(`/api/customer/history/${testOrder}/receipt`);
  assert.equal(result.body.receipt.voucher_status, 'redeemed');
  assert.equal(result.body.receipt.qrImage, undefined);
  assert.equal(result.body.receipt.pin, undefined);
  base = originalBase;

  cookie = adminCookie;
  result = await request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: { voucherReference, reason: 'test cancellation', confirmedUndispensed: false } });
  assert.equal(result.status, 400);
  const cancelBody = { voucherReference, reason: 'test cancellation', confirmedUndispensed: true };
  const cancellations = await Promise.all([
    request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: cancelBody }),
    request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: cancelBody })
  ]);
  assert.deepEqual(cancellations.map((item) => item.status).sort(), [200, 409]);
  assert.equal((await request('/api/management/admin/vouchers/cancel', { method: 'POST', csrf: adminCsrf, body: { voucherReference, reason: 'test cancellation', confirmedUndispensed: true } })).status, 409);
  const refundBody = { orderReference: `O-${suffix}`, externalReference: `REF-${suffix}`, reason: 'test refund', confirmedExternal: true };
  assert.equal((await request('/api/management/admin/refunds', { method: 'POST', csrf: adminCsrf, body: { ...refundBody, confirmedExternal: false } })).status, 400);
  const concurrent = await Promise.all([
    request('/api/management/admin/refunds', { method: 'POST', csrf: adminCsrf, body: refundBody }),
    request('/api/management/admin/refunds', { method: 'POST', csrf: adminCsrf, body: refundBody })
  ]);
  assert.deepEqual(concurrent.map((item) => item.status).sort(), [201, 409]);
  const recordedRefund = await pool.query('SELECT amount_tambala FROM refunds WHERE order_id=$1', [verifiedOrder]);
  assert.equal(recordedRefund.rowCount, 1);
  assert.equal(recordedRefund.rows[0].amount_tambala, '250000');
  const secondOrder = await makeOrder(`SECOND-${suffix}`);
  await pool.query(`INSERT INTO payments (order_id,provider,provider_reference,amount_tambala,status,verified_at)
    VALUES ($1,'test',$2,250000,'confirmed',now())`, [secondOrder, `SECOND-P-${suffix}`]);
  await pool.query(`INSERT INTO vouchers (order_id,reference,token_hash,token_encrypted,pin_hash,pin_encrypted,status,expires_at)
    VALUES ($1,$2,$3,'encrypted','hash','encrypted','cancelled',now()+interval '1 day')`,
    [secondOrder, `SECOND-V-${suffix}`, `SECOND-H-${suffix}`]);
  assert.equal((await request('/api/management/admin/refunds', { method: 'POST', csrf: adminCsrf, body: { ...refundBody, orderReference: `SECOND-${suffix}` } })).status, 409);
  assert.equal((await pool.query('SELECT id FROM refunds WHERE order_id=$1', [secondOrder])).rowCount, 0);
  result = await request('/api/management/admin/overview');
  assert.ok(result.body.refunds.some((item) => item.order_reference === `O-${suffix}`));
  assert.ok(result.body.audit.some((item) => item.action === 'record_external_refund'));
  result = await request(`/api/management/admin/staff/${managerId}`, { method: 'PUT', csrf: adminCsrf, body: { ...staffBody, active: false, password: '' } });
  assert.equal(result.status, 200);
  cookie = managerCookie;
  assert.equal((await request('/api/management/manager/dashboard')).status, 401);
  await request('/api/login', { method: 'POST', body: { phone, password } });
  result = await request(`/api/customer/history?before=${unverifiedOrder}`);
  assert.equal(result.body.orders.find((row) => row.id === verifiedOrder).status, 'refunded');
  result = await request(`/api/customer/history/${verifiedOrder}/receipt`);
  assert.ok(result.body.receipt.refund_recorded_at);
  assert.equal(result.body.receipt.qrImage, undefined);
  assert.equal((await request('/api/management/manager/dashboard')).status, 403);

  await request('/api/login', { method: 'POST', body: { phone: attendantPhone, password } });
  await pool.query('UPDATE stations SET active=false WHERE id=$1', [stationId]);
  assert.equal((await request('/api/attendant/station')).status, 403);
  await pool.query('UPDATE users SET active=false WHERE id=$1', [createdUser.rows[0].id]);
  assert.equal((await request('/api/attendant/station')).status, 401);

  cookie = '';
  await request('/api/login', { method: 'POST', body: { phone, password } });
  const firstCustomerCookie = cookie;
  const customerSession = await request('/api/session');
  cookie = '';
  await request('/api/login', { method: 'POST', body: { identifier: phone, password } });
  const secondCustomerCookie = cookie;
  cookie = firstCustomerCookie;
  const newPassword = 'a different secure password';
  assert.equal((await request('/api/account/password', { method: 'POST', body: { currentPassword: password, newPassword } })).status, 403);
  assert.equal((await request('/api/account/password', { method: 'POST', csrf: customerSession.body.csrfToken, body: { currentPassword: 'wrong', newPassword } })).status, 403);
  assert.equal((await request('/api/account/password', { method: 'POST', csrf: customerSession.body.csrfToken, body: { currentPassword: password, newPassword: 'short' } })).status, 400);
  assert.equal((await request('/api/account/password', { method: 'POST', csrf: customerSession.body.csrfToken, body: { currentPassword: password, newPassword } })).status, 200);
  assert.ok((await request('/api/session')).body.user);
  cookie = secondCustomerCookie;
  assert.equal((await request('/api/session')).body.user, null);
  cookie = '';
  assert.equal((await request('/api/login', { method: 'POST', body: { phone, password } })).status, 401);
  assert.equal((await request('/api/login', { method: 'POST', body: { identifier: phone, password: newPassword } })).status, 200);
  const passwordAudit = await pool.query("SELECT details FROM audit_log WHERE actor_id=$1 AND action='change_password'", [customerId]);
  assert.deepEqual(passwordAudit.rows[0].details, {});
});
