'use strict';

const { pool, transaction } = require('../src/db');
const { validPhone, validUsername, reservedUsername, validPassword, hashPassword } = require('../src/security');

async function main() {
  const { ATTENDANT_NAME, ATTENDANT_PHONE, ATTENDANT_USERNAME, ATTENDANT_PASSWORD, ATTENDANT_STATION_CODE } = process.env;
  if (!ATTENDANT_NAME || !ATTENDANT_NAME.trim() || ATTENDANT_NAME.trim().length > 120
    || !validPhone(ATTENDANT_PHONE) || !validUsername(ATTENDANT_USERNAME) || reservedUsername(ATTENDANT_USERNAME) || !validPassword(ATTENDANT_PASSWORD)
    || !ATTENDANT_STATION_CODE || !ATTENDANT_STATION_CODE.trim()) {
    throw new Error('Set ATTENDANT_NAME, ATTENDANT_PHONE, ATTENDANT_USERNAME, ATTENDANT_PASSWORD, and ATTENDANT_STATION_CODE.');
  }
  const passwordHash = await hashPassword(ATTENDANT_PASSWORD);
  await transaction(async (client) => {
    const station = await client.query('SELECT id FROM stations WHERE code = $1 AND active FOR SHARE', [ATTENDANT_STATION_CODE.trim()]);
    if (!station.rowCount) throw new Error('The assigned station does not exist or is inactive.');
    const result = await client.query(
      'INSERT INTO users (full_name, phone, username, password_hash, role, station_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [ATTENDANT_NAME.trim(), ATTENDANT_PHONE, ATTENDANT_USERNAME.toLowerCase(), passwordHash, 'attendant', station.rows[0].id]
    );
    await client.query('INSERT INTO audit_log (action, subject_type, subject_id, details) VALUES ($1, $2, $3, $4)',
      ['bootstrap', 'user', String(result.rows[0].id), JSON.stringify({ role: 'attendant', station_id: station.rows[0].id, source: 'local provisioning' })]);
  });
  console.log('Attendant created. Remove the password from your environment.');
}

main().catch((error) => {
  console.error('Attendant creation failed:', error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
