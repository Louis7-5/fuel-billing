'use strict';

const { pool, transaction } = require('./db');
const { createApp } = require('./app');

const origin = process.env.APP_ORIGIN;
if (!origin) throw new Error('APP_ORIGIN must be set to the exact public origin, e.g. http://localhost:3000.');
const parsed = new URL(origin);
if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) throw new Error('APP_ORIGIN must be an HTTP(S) origin without a trailing slash.');
if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
  throw new Error('HTTPS is required except on localhost.');
}
const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid port number.');
const host = process.env.HOST || '127.0.0.1';
const testRedemption = process.env.TEST_REDEMPTION === 'true';
if (testRedemption && (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  || !['localhost', '127.0.0.1', '::1'].includes(host))) {
  throw new Error('Test redemption is permitted only on a local development server.');
}
const app = createApp({ pool, transaction, origin, secureCookies: parsed.protocol === 'https:', testRedemption });
app.listen(port, host, () => console.log(`Fuel pilot listening on ${host}:${port}.`));
