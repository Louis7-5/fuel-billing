'use strict';

const crypto = require('node:crypto');

function keyFromEnvironment() {
  const encoded = process.env.VOUCHER_ENCRYPTION_KEY;
  if (!encoded || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('VOUCHER_ENCRYPTION_KEY must be configured as a base64-encoded 32-byte key.');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Invalid voucher encryption key.');
  return key;
}

function encryptSecret(value, reference, purpose, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${reference}:${purpose}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), encrypted.toString('base64url')].join(':');
}

function decryptSecret(value, reference, purpose, key) {
  const parts = value.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1' || !parts.slice(1).every((part) => /^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error('Invalid encrypted voucher secret.');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid encrypted voucher secret.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${reference}:${purpose}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8');
}

module.exports = { keyFromEnvironment, encryptSecret, decryptSecret };
