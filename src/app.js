'use strict';

const express = require('express');
const helmet = require('helmet');
const path = require('node:path');
const { validId, validPhone, validUsername, reservedUsername, validPassword, hashPassword, verifyPassword, token, hashToken } = require('./security');
const { customerHistory } = require('./customer-history');
const { management } = require('./management');
const { redemption } = require('./redemption');
const { managerAnalytics } = require('./manager-analytics');

function isLoopbackAddress(address) {
  const normalized = typeof address === 'string' ? address.toLowerCase() : '';
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

function createApp({ pool, transaction, origin, secureCookies, testRedemption = false }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(express.json({ limit: '16kb' }));
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('origin') !== origin) {
      return res.status(403).json({ error: 'Request origin is not allowed.' });
    }
    next();
  });

  app.use('/api', async (req, res, next) => {
    const cookie = (req.get('cookie') || '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith('session='));
    const raw = cookie && cookie.slice('session='.length);
    if (raw && /^[A-Za-z0-9_-]{43}$/.test(raw)) {
      const result = await pool.query(
        `SELECT u.id, u.full_name, u.phone, u.username, u.role, u.station_id, u.created_at,
                st.name AS station_name, st.active AS station_active, s.csrf_token
         FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN stations st ON st.id = u.station_id
         WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`,
        [hashToken(raw)]
      );
      if (result.rowCount) {
        req.user = result.rows[0];
        req.sessionHash = hashToken(raw);
      }
    }
    next();
  });

  async function throttle(req, res, next) {
    const key = hashToken(`${req.path}:${req.ip}`);
    const result = await pool.query(
      `INSERT INTO auth_attempts (key) VALUES ($1)
       ON CONFLICT (key) DO UPDATE SET
         attempts = CASE WHEN auth_attempts.window_start < now() - interval '15 minutes' THEN 1 ELSE auth_attempts.attempts + 1 END,
         window_start = CASE WHEN auth_attempts.window_start < now() - interval '15 minutes' THEN now() ELSE auth_attempts.window_start END
       RETURNING attempts`, [key]
    );
    if (result.rows[0].attempts > 20) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    next();
  }

  function localRequest(req) {
    return isLoopbackAddress(req.socket.remoteAddress);
  }

  function requireUser(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
    next();
  }

  function requireAdmin(req, res, next) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required.' });
    next();
  }

  function csrf(req, res, next) {
    if (!req.user || req.get('x-csrf-token') !== req.user.csrf_token) {
      return res.status(403).json({ error: 'Invalid request token.' });
    }
    next();
  }

  function stationInput(body) {
    const { code, name, location, active } = body || {};
    if (![code, name, location].every((v) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 120) || typeof active !== 'boolean') return null;
    return [code.trim(), name.trim(), location.trim(), active];
  }

  function packageInput(body) {
    const { name, grade, litres, priceTambala, validityHours, active } = body || {};
    if (![name, grade].every((v) => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 120)
      || ![litres, priceTambala, validityHours].every((v) => Number.isSafeInteger(v) && v > 0 && v <= 2147483647)
      || typeof active !== 'boolean') return null;
    return [name.trim(), grade.trim(), litres, priceTambala, validityHours, active];
  }

  async function createSession(client, userId) {
    const raw = token();
    const csrfToken = token();
    await client.query('INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES ($1, $2, $3, now() + interval \'12 hours\')',
      [hashToken(raw), userId, csrfToken]);
    return raw;
  }

  function setSessionCookie(res, raw) {
    res.cookie('session', raw, { httpOnly: true, secure: secureCookies, sameSite: 'strict', maxAge: 12 * 60 * 60 * 1000, path: '/' });
  }

  app.get('/api/setup/status', async (req, res) => {
    if (!localRequest(req)) return res.json({ setupRequired: false });
    const result = await pool.query("SELECT EXISTS (SELECT 1 FROM users WHERE role = 'admin') AS has_admin");
    res.json({ setupRequired: !result.rows[0].has_admin });
  });

  app.post('/api/setup/admin', (req, res, next) => {
    if (!localRequest(req)) return res.status(403).json({ error: 'Initial administrator setup is available only from this computer.' });
    next();
  }, throttle, async (req, res) => {
    const { fullName, phone, username, password } = req.body || {};
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.trim().length > 120
      || !validPhone(phone) || !validUsername(username) || reservedUsername(username) || !validPassword(password)) {
      return res.status(400).json({
        error: 'Enter your name, international phone number, a valid username and a password of at least 12 characters.'
      });
    }
    const passwordHash = await hashPassword(password);
    try {
      const created = await transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['first_admin_setup']);
        const existing = await client.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1");
        if (existing.rowCount) return null;
        const user = await client.query(`INSERT INTO users (full_name, phone, username, password_hash, role)
          VALUES ($1, $2, $3, $4, 'admin') RETURNING id`,
        [fullName.trim(), phone, username.toLowerCase(), passwordHash]);
        await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id) VALUES ($1, $2, $3, $4)',
          [user.rows[0].id, 'bootstrap', 'user', String(user.rows[0].id)]);
        return user.rows[0];
      });
      if (!created) return res.status(409).json({ error: 'An administrator already exists. Sign in at /admin.' });
      res.status(201).json({ message: 'Administrator created. You can now sign in at /admin.' });
    } catch (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: 'That phone number or username is already in use.' });
      }
      throw error;
    }
  });

  app.post('/api/register', throttle, async (req, res) => {
    const { fullName, phone, password } = req.body || {};
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.trim().length > 120 || !validPhone(phone) || !validPassword(password)) {
      return res.status(400).json({ error: 'Enter your name, international phone number, and a password of at least 12 characters.' });
    }
    const passwordHash = await hashPassword(password);
    try {
      const result = await pool.query(
        'INSERT INTO users (full_name, phone, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
        [fullName.trim(), phone, passwordHash, 'customer']
      );
      setSessionCookie(res, await createSession(pool, result.rows[0].id));
      res.status(201).json({ message: 'Account created.' });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'An account with that phone number already exists.' });
      throw error;
    }
  });

  async function signIn(req, res, adminOnly = false) {
    const { phone, identifier, password } = req.body || {};
    const login = typeof identifier === 'string' ? identifier.trim() : phone;
    if ((!validPhone(login) && !validUsername(login)) || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > 256) {
      return res.status(400).json({ error: 'Enter a valid phone number or username and password.' });
    }
    const dummyHash = 'scrypt:00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
    const raw = await transaction(async (client) => {
      const phoneQuery = adminOnly
        ? "SELECT id, password_hash, active FROM users WHERE phone = $1 AND role = 'admin' FOR UPDATE"
        : 'SELECT id, password_hash, active FROM users WHERE phone = $1 FOR UPDATE';
      const usernameQuery = adminOnly
        ? "SELECT id, password_hash, active FROM users WHERE lower(username) = lower($1) AND role = 'admin' FOR UPDATE"
        : "SELECT id, password_hash, active FROM users WHERE lower(username) = lower($1) AND role <> 'customer' FOR UPDATE";
      const result = validPhone(login)
        ? await client.query(phoneQuery, [login])
        : await client.query(usernameQuery, [login]);
      const matches = await verifyPassword(password, result.rowCount ? result.rows[0].password_hash : dummyHash);
      if (!result.rowCount || !result.rows[0].active || !matches) return null;
      if (req.sessionHash) await client.query('DELETE FROM sessions WHERE token_hash = $1', [req.sessionHash]);
      return createSession(client, result.rows[0].id);
    });
    if (!raw) return res.status(401).json({ error: 'Incorrect sign-in details.' });
    setSessionCookie(res, raw);
    res.json({ message: 'Signed in.' });
  }

  app.post('/api/login', throttle, (req, res) => signIn(req, res));
  app.post('/api/admin/login', throttle, (req, res) => signIn(req, res, true));

  app.get('/api/session', (req, res) => {
    if (!req.user) return res.json({ user: null });
    const { csrf_token, ...user } = req.user;
    res.json({ user, csrfToken: csrf_token });
  });

  app.post('/api/logout', requireUser, csrf, async (req, res) => {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [req.sessionHash]);
    res.clearCookie('session', { httpOnly: true, secure: secureCookies, sameSite: 'strict', path: '/' });
    res.json({ message: 'Signed out.' });
  });

  app.post('/api/account/password', requireUser, csrf, throttle, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || Buffer.byteLength(currentPassword, 'utf8') > 256 || !validPassword(newPassword)) {
      return res.status(400).json({ error: 'Enter your current password and a new password of at least 12 characters.' });
    }
    const result = await transaction(async (client) => {
      const user = await client.query('SELECT password_hash, active FROM users WHERE id=$1 FOR UPDATE', [req.user.id]);
      const session = await client.query('SELECT 1 FROM sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>now()', [req.sessionHash, req.user.id]);
      if (!user.rowCount || !user.rows[0].active || !session.rowCount) return 'session';
      if (!await verifyPassword(currentPassword, user.rows[0].password_hash)) return 'password';
      const passwordHash = await hashPassword(newPassword);
      await client.query('UPDATE users SET password_hash=$1 WHERE id=$2', [passwordHash, req.user.id]);
      await client.query('DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2', [req.user.id, req.sessionHash]);
      await client.query("INSERT INTO audit_log (actor_id,action,subject_type,subject_id) VALUES ($1,'change_password','user',$2)",
        [req.user.id, String(req.user.id)]);
      return 'ok';
    });
    if (result === 'session') return res.status(401).json({ error: 'Please sign in again.' });
    if (result === 'password') return res.status(403).json({ error: 'Current password is incorrect.' });
    res.json({ message: 'Password changed. Your other sessions have been signed out.' });
  });

  app.use('/api/customer', requireUser, customerHistory(pool));
  app.use('/api/management', requireUser, management({ pool, transaction, csrf, testRedemption }));
  app.use('/api/manager-analytics', requireUser, managerAnalytics({ pool, transaction, csrf }));
  app.use('/api/test-redemption', requireUser, redemption({ pool, transaction, csrf, throttle, testMode: testRedemption }));

  app.get('/api/attendant/station', requireUser, async (req, res) => {
    if (req.user.role !== 'attendant') return res.status(403).json({ error: 'Attendant access required.' });
    const result = await pool.query('SELECT id, code, name, location FROM stations WHERE id = $1 AND active', [req.user.station_id]);
    if (!result.rowCount) return res.status(403).json({ error: 'No active station is assigned to this attendant.' });
    res.json({ station: result.rows[0], testRedemption });
  });

  app.get('/api/catalog', async (req, res) => {
    const [stations, packages, rates] = await Promise.all([
      pool.query('SELECT id, code, name, location FROM stations WHERE active ORDER BY name'),
      pool.query('SELECT id, name, grade, litres, price_tambala, validity_hours FROM fuel_packages WHERE active ORDER BY litres, name'),
      pool.query('SELECT grade, price_tambala FROM fuel_rates ORDER BY grade')
    ]);
    res.json({ stations: stations.rows, packages: packages.rows, rates: rates.rows, paymentsAvailable: false });
  });

  app.get('/api/admin/catalog', requireUser, requireAdmin, async (req, res) => {
    const [stations, packages] = await Promise.all([
      pool.query('SELECT * FROM stations ORDER BY name'),
      pool.query('SELECT * FROM fuel_packages ORDER BY litres, name')
    ]);
    res.json({ stations: stations.rows, packages: packages.rows });
  });

  app.post('/api/admin/stations', requireUser, requireAdmin, csrf, async (req, res) => {
    const values = stationInput(req.body);
    if (!values) {
      return res.status(400).json({ error: 'Enter a station code, name, location, and active status.' });
    }
    const station = await transaction(async (client) => {
      const result = await client.query('INSERT INTO stations (code, name, location, active) VALUES ($1, $2, $3, $4) RETURNING *',
        values);
      await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id, details) VALUES ($1, $2, $3, $4, $5)',
        [req.user.id, 'create', 'station', String(result.rows[0].id), JSON.stringify(result.rows[0])]);
      return result.rows[0];
    });
    res.status(201).json(station);
  });

  app.post('/api/admin/packages', requireUser, requireAdmin, csrf, async (req, res) => {
    const values = packageInput(req.body);
    if (!values) {
      return res.status(400).json({ error: 'Enter valid package details, including whole litres, price in tambala, and validity hours.' });
    }
    const fuelPackage = await transaction(async (client) => {
      const result = await client.query(
        'INSERT INTO fuel_packages (name, grade, litres, price_tambala, validity_hours, active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        values
      );
      await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id, details) VALUES ($1, $2, $3, $4, $5)',
        [req.user.id, 'create', 'fuel_package', String(result.rows[0].id), JSON.stringify(result.rows[0])]);
      return result.rows[0];
    });
    res.status(201).json(fuelPackage);
  });

  app.put('/api/admin/packages/:id/availability', requireUser, requireAdmin, csrf, async (req, res) => {
    if (!validId(req.params.id) || typeof (req.body || {}).active !== 'boolean') return res.status(400).json({ error: 'Invalid package or availability.' });
    const item = await transaction(async (client) => {
      const previous = await client.query('SELECT * FROM fuel_packages WHERE id=$1 FOR UPDATE', [req.params.id]);
      if (!previous.rowCount) return null;
      if (previous.rows[0].active === req.body.active) return previous.rows[0];
      const updated = await client.query('UPDATE fuel_packages SET active=$1, updated_at=now() WHERE id=$2 RETURNING *', [req.body.active, req.params.id]);
      await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id, details) VALUES ($1,$2,$3,$4,$5)',
        [req.user.id, req.body.active ? 'restore' : 'archive', 'fuel_package', req.params.id, JSON.stringify({ before: previous.rows[0], after: updated.rows[0] })]);
      return updated.rows[0];
    });
    if (!item) return res.status(404).json({ error: 'Package not found.' });
    res.json(item);
  });

  app.put('/api/admin/rates/:grade', requireUser, requireAdmin, csrf, async (req, res) => {
    const grade = req.params.grade;
    const { priceTambala } = req.body || {};
    if (!['petrol', 'diesel'].includes(grade) || !Number.isSafeInteger(priceTambala) || priceTambala <= 0 || priceTambala > 2147483647) {
      return res.status(400).json({ error: 'Select petrol or diesel and enter a valid price per litre in tambala.' });
    }
    const rate = await transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fuel_rate:${grade}`]);
      const previous = await client.query('SELECT * FROM fuel_rates WHERE grade = $1 FOR UPDATE', [grade]);
      const updated = await client.query(
        'INSERT INTO fuel_rates (grade, price_tambala) VALUES ($1, $2) ON CONFLICT (grade) DO UPDATE SET price_tambala = EXCLUDED.price_tambala, updated_at = now() RETURNING *',
        [grade, priceTambala]
      );
      await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id, details) VALUES ($1, $2, $3, $4, $5)',
        [req.user.id, previous.rowCount ? 'update' : 'create', 'fuel_rate', grade, JSON.stringify({ before: previous.rows[0] || null, after: updated.rows[0] })]);
      return updated.rows[0];
    });
    res.json(rate);
  });

  for (const [route, table, input, update] of [
    ['stations', 'stations', stationInput, 'code=$1, name=$2, location=$3, active=$4'],
    ['packages', 'fuel_packages', packageInput, 'name=$1, grade=$2, litres=$3, price_tambala=$4, validity_hours=$5, active=$6, updated_at=now()']
  ]) {
    app.put(`/api/admin/${route}/:id`, requireUser, requireAdmin, csrf, async (req, res) => {
      const values = input(req.body);
      if (!values || !/^[1-9]\d{0,14}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid catalogue details.' });
      const updated = await transaction(async (client) => {
        const previous = await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [req.params.id]);
        if (!previous.rowCount) return null;
        const result = await client.query(`UPDATE ${table} SET ${update} WHERE id=$${values.length + 1} RETURNING *`, [...values, req.params.id]);
        await client.query('INSERT INTO audit_log (actor_id, action, subject_type, subject_id, details) VALUES ($1, $2, $3, $4, $5)',
          [req.user.id, 'update', table === 'stations' ? 'station' : 'fuel_package', req.params.id, JSON.stringify({ before: previous.rows[0], after: result.rows[0] })]);
        return result.rows[0];
      });
      if (!updated) return res.status(404).json({ error: 'Catalogue item not found.' });
      res.json(updated);
    });
  }

  app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint not available.' }));
  app.get(['/admin', '/admin/login'], (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));
  app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large.' });
    if (error.code === '23505') return res.status(409).json({ error: 'A record with that value already exists.' });
    console.error('Request failed:', error);
    res.status(500).json({ error: 'The request could not be completed.' });
  });
  return app;
}

module.exports = { createApp, isLoopbackAddress };
