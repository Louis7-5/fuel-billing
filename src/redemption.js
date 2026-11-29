'use strict';

const express = require('express');
const { validId, hashToken, verifyPassword } = require('./security');

const dummyPinHash = 'scrypt:00000000000000000000000000000000:00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

async function stationFor(client, req, role) {
  const result = await client.query(`SELECT u.station_id FROM users u
    JOIN stations s ON s.id=u.station_id
    JOIN sessions se ON se.user_id=u.id AND se.token_hash=$2 AND se.expires_at>now()
    WHERE u.id=$1 AND u.active AND u.role=$3 AND s.active FOR SHARE OF u,s`, [req.user.id, req.sessionHash, role]);
  return result.rowCount ? result.rows[0].station_id : null;
}

function redemption({ pool, transaction, csrf, throttle, testMode }) {
  const router = express.Router();
  function role(name) {
    return (req, res, next) => {
      if (req.user.role !== name) return res.status(403).json({ error: `${name} access required.` });
      next();
    };
  }
  function enabled(req, res, next) {
    if (!testMode) return res.status(503).json({ error: 'Redemption is disabled until payment verification is integrated.' });
    next();
  }
  async function throttleUser(req, res, next) {
    const key = hashToken(`voucher-validation-user:${req.user.id}`);
    const result = await pool.query(`INSERT INTO auth_attempts (key) VALUES ($1)
      ON CONFLICT (key) DO UPDATE SET
        attempts=CASE WHEN auth_attempts.window_start < now()-interval '15 minutes' THEN 1 ELSE auth_attempts.attempts+1 END,
        window_start=CASE WHEN auth_attempts.window_start < now()-interval '15 minutes' THEN now() ELSE auth_attempts.window_start END
      RETURNING attempts`, [key]);
    if (result.rows[0].attempts > 20) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
    next();
  }
  async function audit(client, actor, action, subjectId, details = {}) {
    await client.query('INSERT INTO audit_log (actor_id,action,subject_type,subject_id,details) VALUES ($1,$2,$3,$4,$5)',
      [actor, action, 'voucher', subjectId ? String(subjectId) : null, JSON.stringify(details)]);
  }

  router.get('/attendant/reservations', role('attendant'), enabled, async (req, res) => {
    const result = await pool.query(`SELECT r.id, r.created_at, v.reference, o.fuel_grade, o.litres_milli, o.package_name
      FROM voucher_reservations r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
      JOIN users u ON u.id=r.attendant_id JOIN stations s ON s.id=r.station_id
      WHERE r.attendant_id=$1 AND r.station_id=$2 AND o.station_id=r.station_id AND u.active AND u.role='attendant'
        AND u.station_id=r.station_id AND s.active ORDER BY r.id DESC`, [req.user.id, req.user.station_id]);
    res.json({ reservations: result.rows, testOnly: true });
  });

  router.post('/attendant/verify', role('attendant'), enabled, csrf, throttle, throttleUser, async (req, res) => {
    const { qrToken, reference, pin } = req.body || {};
    const qr = typeof qrToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(qrToken);
    const pinInput = typeof reference === 'string' && reference.trim().length > 0 && reference.trim().length <= 120
      && typeof pin === 'string' && /^\d{6,12}$/.test(pin);
    if ((qr && (reference !== undefined || pin !== undefined)) || (!qr && !pinInput) || (!qr && qrToken !== undefined)) {
      return res.status(400).json({ error: 'Provide a valid QR code or voucher reference and PIN.' });
    }
    const result = await transaction(async (client) => {
      const stationId = await stationFor(client, req, 'attendant');
      if (!stationId) return { status: 403, error: 'An active attendant and assigned station are required.' };
      let key;
      if (!qr) {
        key = hashToken(reference.trim());
        await client.query('INSERT INTO voucher_pin_attempts (reference_hash) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
        const attempt = await client.query('SELECT failures, locked_until, locked_until > now() AS locked FROM voucher_pin_attempts WHERE reference_hash=$1 FOR UPDATE', [key]);
        if (attempt.rows[0].locked) return { status: 429, error: 'Too many PIN attempts. Try again later.' };
        if (attempt.rows[0].locked_until) await client.query('UPDATE voucher_pin_attempts SET failures=0, locked_until=NULL WHERE reference_hash=$1', [key]);
      }
      const found = await client.query(`SELECT v.id, v.reference, v.pin_hash, v.status, v.expires_at > now() AS unexpired,
        o.id AS order_id, o.status AS order_status, o.station_id, o.fuel_grade, o.package_name, o.litres_milli, o.total_tambala
        FROM vouchers v JOIN customer_orders o ON o.id=v.order_id
        WHERE ${qr ? 'v.token_hash=$1' : 'v.reference=$1'} FOR UPDATE OF v,o`, [qr ? hashToken(qrToken) : reference.trim()]);
      const valid = qr ? Boolean(found.rowCount) : await verifyPassword(pin, found.rowCount ? found.rows[0].pin_hash : dummyPinHash);
      if (!valid || !found.rowCount) {
        if (!qr) {
          const attempts = await client.query(`UPDATE voucher_pin_attempts SET failures=failures+1, updated_at=now(),
            locked_until=CASE WHEN failures+1 >= 5 THEN now()+interval '15 minutes' ELSE NULL END
            WHERE reference_hash=$1 RETURNING failures`, [key]);
          await audit(client, req.user.id, attempts.rows[0].failures >= 5 ? 'pin_lockout' : 'voucher_validation_failed', found.rowCount ? found.rows[0].id : null);
          if (attempts.rows[0].failures >= 5) return { status: 429, error: 'Too many PIN attempts. Try again later.' };
        } else await audit(client, req.user.id, 'voucher_validation_failed', null);
        return { status: 401, error: 'Invalid voucher credentials.' };
      }
      if (!qr) await client.query('DELETE FROM voucher_pin_attempts WHERE reference_hash=$1', [key]);
      const voucher = found.rows[0];
      if (voucher.station_id !== stationId) return { status: 403, error: 'This voucher is for a different station.' };
      if (voucher.status === 'redeemed') {
        await audit(client, req.user.id, 'voucher_reuse_attempt', voucher.id);
        return { status: 409, error: 'Voucher already redeemed. Do not dispense fuel.' };
      }
      if (voucher.status !== 'active' || !voucher.unexpired || voucher.order_status !== 'paid') {
        return { status: 409, error: 'Voucher is cancelled, expired or unpaid. Do not dispense fuel.' };
      }
      const checks = await client.query(`SELECT
        EXISTS(SELECT 1 FROM payments WHERE order_id=$1 AND provider='test' AND status='confirmed' AND verified_at IS NOT NULL AND amount_tambala=$2) AS matched,
        EXISTS(SELECT 1 FROM redemptions WHERE voucher_id=$3) AS redeemed`, [voucher.order_id, voucher.total_tambala, voucher.id]);
      if (!checks.rows[0].matched || checks.rows[0].redeemed) return { status: 409, error: 'Voucher cannot be verified. Do not dispense fuel.' };
      const existing = await client.query('SELECT id, attendant_id FROM voucher_reservations WHERE voucher_id=$1', [voucher.id]);
      let reservation;
      if (existing.rowCount) {
        if (existing.rows[0].attendant_id !== req.user.id) return { status: 409, error: 'Voucher is already reserved by another attendant. Contact the station manager.' };
        reservation = existing.rows[0];
      } else {
        const created = await client.query('INSERT INTO voucher_reservations (voucher_id,attendant_id,station_id) VALUES ($1,$2,$3) RETURNING id',
          [voucher.id, req.user.id, stationId]);
        reservation = created.rows[0];
        await audit(client, req.user.id, 'reserve', voucher.id, { station_id: stationId });
      }
      return { status: 200, value: { reservation: { id: reservation.id, reference: voucher.reference,
        fuel_grade: voucher.fuel_grade, package_name: voucher.package_name, litres_milli: voucher.litres_milli }, testOnly: true } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.value);
  });

  router.post('/attendant/reservations/:id/confirm', role('attendant'), enabled, csrf, async (req, res) => {
    if (!validId(req.params.id) || (req.body || {}).confirmedDispensed !== true) return res.status(400).json({ error: 'Confirm the dispensing step.' });
    const result = await transaction(async (client) => {
      const stationId = await stationFor(client, req, 'attendant');
      if (!stationId) return { status: 403, error: 'An active attendant and assigned station are required.' };
      const found = await client.query(`SELECT v.id AS voucher_id, v.status, o.id AS order_id, o.status AS order_status, o.station_id, o.total_tambala
        FROM voucher_reservations r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
        WHERE r.id=$1 FOR UPDATE OF v,o`, [req.params.id]);
      if (!found.rowCount) return { status: 409, error: 'Reservation is no longer available or has already been completed.' };
      const voucher = found.rows[0];
      const reservation = await client.query('SELECT attendant_id,station_id FROM voucher_reservations WHERE id=$1 AND voucher_id=$2 FOR UPDATE', [req.params.id, voucher.voucher_id]);
      if (!reservation.rowCount) return { status: 409, error: 'Reservation is no longer available or has already been completed.' };
      if (reservation.rows[0].attendant_id !== req.user.id || reservation.rows[0].station_id !== stationId || voucher.station_id !== stationId) {
        return { status: 403, error: 'This reservation is not assigned to you at this station.' };
      }
      const checks = await client.query(`SELECT
        EXISTS(SELECT 1 FROM payments WHERE order_id=$1 AND provider='test' AND status='confirmed' AND verified_at IS NOT NULL AND amount_tambala=$2) AS matched,
        EXISTS(SELECT 1 FROM redemptions WHERE voucher_id=$3) AS redeemed`, [voucher.order_id, voucher.total_tambala, voucher.voucher_id]);
      if (voucher.status !== 'active' || voucher.order_status !== 'paid' || !checks.rows[0].matched || checks.rows[0].redeemed) {
        return { status: 409, error: 'Voucher is no longer eligible. Contact the station manager.' };
      }
      await client.query("UPDATE vouchers SET status='redeemed' WHERE id=$1", [voucher.voucher_id]);
      await client.query('INSERT INTO redemptions (voucher_id,attendant_id,station_id) VALUES ($1,$2,$3)', [voucher.voucher_id, req.user.id, stationId]);
      await client.query('DELETE FROM voucher_reservations WHERE id=$1', [req.params.id]);
      await audit(client, req.user.id, 'redeem', voucher.voucher_id, { station_id: stationId });
      return { status: 200, value: { message: 'Test redemption recorded. This voucher cannot be used again.', testOnly: true } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.value);
  });

  router.get('/manager/reservations', role('manager'), enabled, async (req, res) => {
    const station = await pool.query('SELECT id FROM stations WHERE id=$1 AND active', [req.user.station_id]);
    if (!station.rowCount) return res.status(403).json({ error: 'No active station is assigned to this manager.' });
    const result = await pool.query(`SELECT r.id, r.created_at, v.reference, u.full_name AS attendant_name, o.fuel_grade, o.litres_milli
      FROM voucher_reservations r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
      JOIN users u ON u.id=r.attendant_id WHERE r.station_id=$1 AND o.station_id=$1 ORDER BY r.id`, [req.user.station_id]);
    res.json({ reservations: result.rows, testOnly: true });
  });

  router.post('/manager/reservations/:id/release', role('manager'), enabled, csrf, async (req, res) => {
    const { reason, confirmedNoFuel } = req.body || {};
    if (!validId(req.params.id) || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500 || confirmedNoFuel !== true) {
      return res.status(400).json({ error: 'Provide a reason and confirm that no fuel was dispensed.' });
    }
    const result = await transaction(async (client) => {
      const stationId = await stationFor(client, req, 'manager');
      if (!stationId) return { status: 403, error: 'An active manager and assigned station are required.' };
      const found = await client.query(`SELECT v.id AS voucher_id, v.status, o.station_id
        FROM voucher_reservations r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
        WHERE r.id=$1 FOR UPDATE OF v,o`, [req.params.id]);
      if (!found.rowCount) return { status: 409, error: 'Reservation is no longer available.' };
      const voucher = found.rows[0];
      const reservation = await client.query('SELECT station_id FROM voucher_reservations WHERE id=$1 AND voucher_id=$2 FOR UPDATE', [req.params.id, voucher.voucher_id]);
      if (!reservation.rowCount) return { status: 409, error: 'Reservation is no longer available.' };
      if (reservation.rows[0].station_id !== stationId || voucher.station_id !== stationId) {
        return { status: 403, error: 'Reservation belongs to another station.' };
      }
      if (voucher.status !== 'active') return { status: 409, error: 'Voucher is no longer active.' };
      await client.query('DELETE FROM voucher_reservations WHERE id=$1', [req.params.id]);
      await audit(client, req.user.id, 'release_reservation', voucher.voucher_id, { station_id: stationId, reason: reason.trim(), confirmed_no_fuel: true });
      return { status: 200, value: { message: 'Test reservation released.', testOnly: true } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.value);
  });

  return router;
}

module.exports = { redemption };
