'use strict';

const { pool, transaction } = require('../src/db');
const { validPhone, validUsername, reservedUsername, validPassword, hashPassword } = require('../src/security');

async function main() {
  const { ADMIN_NAME, ADMIN_PHONE, ADMIN_USERNAME, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_NAME || !ADMIN_NAME.trim() || ADMIN_NAME.trim().length > 120 || !validPhone(ADMIN_PHONE)
    || !validUsername(ADMIN_USERNAME) || reservedUsername(ADMIN_USERNAME) || !validPassword(ADMIN_PASSWORD)) {
    throw new Error('Set ADMIN_NAME, ADMIN_PHONE, ADMIN_USERNAME, and ADMIN_PASSWORD. Usernames must be 3–32 letters, digits, dots, underscores or hyphens and start with a letter.');
  }
  const passwordHash = await hashPassword(ADMIN_PASSWORD);
  await transaction(async (client) => {
    const result = await client.query(
      'INSERT INTO users (full_name, phone, username, password_hash, role) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [ADMIN_NAME.trim(), ADMIN_PHONE, ADMIN_USERNAME.toLowerCase(), passwordHash, 'admin']
    );
    await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id) VALUES ($1, $2, $3, $4)',
      [result.rows[0].id, 'bootstrap', 'user', String(result.rows[0].id)]);
  });
  console.log('Administrator created. Remove the password from your environment.');
}

main().catch((error) => {
  console.error('Administrator creation failed:', error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
