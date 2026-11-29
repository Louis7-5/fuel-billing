'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validPhone, validPassword, hashPassword, verifyPassword, token, hashToken } = require('../src/security');

test('phone and password validation', () => {
  assert.equal(validPhone('+265991234567'), true);
  assert.equal(validPhone('0991234567'), false);
  assert.equal(validPhone('+012345678'), false);
  assert.equal(validPassword('short'), false);
  assert.equal(validPassword('correct horse battery'), true);
  assert.equal(validPassword('a'.repeat(257)), false);
});

test('password hashes are salted and verify only the correct password', async () => {
  const first = await hashPassword('correct horse battery');
  const second = await hashPassword('correct horse battery');
  assert.notEqual(first, second);
  assert.equal(await verifyPassword('correct horse battery', first), true);
  assert.equal(await verifyPassword('wrong password', first), false);
  assert.equal(await verifyPassword('password', 'malformed'), false);
});

test('session tokens are unpredictable and can be hashed', () => {
  const first = token();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, token());
  assert.equal(hashToken(first), hashToken(first));
  assert.notEqual(hashToken(first), first);
});
