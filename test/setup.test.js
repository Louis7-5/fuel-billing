'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, isLoopbackAddress } = require('../src/app');

test('first-admin setup is restricted to loopback addresses', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.20'), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test('first-run setup creates one admin and closes after success', async (t) => {
  let hasAdmin = false;
  let userInserts = 0;
  let attempts = 0;
  const pool = {
    async query(sql) {
      if (sql.includes('INSERT INTO auth_attempts')) return { rows: [{ attempts: ++attempts }], rowCount: 1 };
      if (sql.includes('SELECT EXISTS')) return { rows: [{ has_admin: hasAdmin }], rowCount: 1 };
      throw new Error(`Unexpected pool query: ${sql}`);
    }
  };
  const client = {
    async query(sql) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT 1 FROM users WHERE role = 'admin'")) {
        return { rows: hasAdmin ? [{ id: '1' }] : [], rowCount: hasAdmin ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO users')) {
        hasAdmin = true;
        userInserts += 1;
        return { rows: [{ id: '1' }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO audit_log')) return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected transaction query: ${sql}`);
    }
  };
  const transaction = (callback) => callback(client);
  const origin = 'http://localhost:3000';
  const app = createApp({ pool, transaction, origin, secureCookies: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const status = await fetch(`${base}/api/setup/status`);
  assert.equal((await status.json()).setupRequired, true);

  const payload = {
    fullName: 'First Administrator',
    phone: '+265991234567',
    username: 'first.admin',
    password: 'a very secure password'
  };
  const response = await fetch(`${base}/api/setup/admin`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  assert.equal(response.status, 201);
  assert.match((await response.json()).message, /sign in at \/admin/);
  assert.equal(userInserts, 1);
  assert.equal((await (await fetch(`${base}/api/setup/status`)).json()).setupRequired, false);

  const repeated = await fetch(`${base}/api/setup/admin`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ...payload, phone: '+265991234568', username: 'second.admin' })
  });
  assert.equal(repeated.status, 409);
  assert.equal(userInserts, 1);
});
