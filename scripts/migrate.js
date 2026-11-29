'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pool, transaction } = require('../src/db');

async function main() {
  const sql = await fs.readFile(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  await transaction((client) => client.query(sql));
  console.log('Database schema applied.');
}

main().catch((error) => {
  console.error('Schema setup failed:', error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
