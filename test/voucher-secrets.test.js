'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { encryptSecret, decryptSecret } = require('../src/voucher-secrets');

test('voucher secrets are encrypted and bound to their voucher and purpose', () => {
  const key = crypto.randomBytes(32);
  const encrypted = encryptSecret('123456', 'voucher-1', 'pin', key);
  assert.notEqual(encrypted, '123456');
  assert.notEqual(encrypted, encryptSecret('123456', 'voucher-1', 'pin', key));
  assert.equal(decryptSecret(encrypted, 'voucher-1', 'pin', key), '123456');
  assert.throws(() => decryptSecret(encrypted, 'voucher-2', 'pin', key));
  assert.throws(() => decryptSecret(encrypted, 'voucher-1', 'qr', key));
  assert.throws(() => decryptSecret(encrypted, 'voucher-1', 'pin', crypto.randomBytes(32)));
});
