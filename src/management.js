'use strict';

const express = require('express');
const { validId, validPhone, validUsername, reservedUsername, validPassword, hashPassword } = require('./security');
const { getAdminDashboardData, getAdminReportData, validReportRange } = require('./admin-reporting');
const { createReportExport } = require('./report-exports');

function management({ pool, transaction, csrf, testRedemption = false }) {
  const router = express.Router();
  function manager(req, res, next) {
    if (req.user.role !== 'manager') return res.status(403).json({ error: 'Manager access required.' });
    next();
  }
  function admin(req, res, next) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required.' });
    next();
  }

  router.get('/manager/dashboard', manager, async (req, res) => {
    const station = await pool.query('SELECT id, code, name, location FROM stations WHERE id=$1 AND active', [req.user.station_id]);
    if (!station.rowCount) return res.status(403).json({ error: 'No active station is assigned to this manager.' });
    const id = station.rows[0].id;
    const [sales, vouchers, redemptions, activity] = await Promise.all([
      pool.query(`SELECT count(*)::text AS count, COALESCE(sum(p.amount_tambala), 0)::text AS gross_tambala
        FROM customer_orders o JOIN payments p ON p.order_id=o.id
        WHERE o.station_id=$1 AND o.status='paid' AND p.status='confirmed'
          AND p.verified_at IS NOT NULL AND p.amount_tambala=o.total_tambala
          AND (o.paid_at AT TIME ZONE 'Africa/Blantyre')::date=(now() AT TIME ZONE 'Africa/Blantyre')::date`, [id]),
      pool.query(`SELECT CASE WHEN v.status='active' AND vr.id IS NOT NULL THEN 'reserved'
          WHEN v.status='active' AND v.expires_at <= now() THEN 'expired' ELSE v.status END AS status, count(*)::text AS count
        FROM vouchers v JOIN customer_orders o ON o.id=v.order_id LEFT JOIN voucher_reservations vr ON vr.voucher_id=v.id WHERE o.station_id=$1
        GROUP BY 1 ORDER BY 1`, [id]),
      pool.query(`SELECT count(*)::text AS count, COALESCE(sum(o.litres_milli),0)::text AS litres_milli
        FROM redemptions r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
        WHERE r.station_id=$1 AND o.station_id=$1
          AND (r.redeemed_at AT TIME ZONE 'Africa/Blantyre')::date=(now() AT TIME ZONE 'Africa/Blantyre')::date`, [id]),
      pool.query(`SELECT r.redeemed_at, u.full_name AS attendant_name, v.reference AS voucher_reference, o.litres_milli
        FROM redemptions r JOIN users u ON u.id=r.attendant_id
        JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
        WHERE r.station_id=$1 AND o.station_id=$1 ORDER BY r.redeemed_at DESC LIMIT 25`, [id])
    ]);
    res.json({
      station: station.rows[0], salesToday: sales.rows[0], voucherStatuses: vouchers.rows,
      redemptionsToday: redemptions.rows[0], activity: activity.rows,
      paymentsConnected: false, redemptionAvailable: false, testRedemption
    });
  });

  router.get('/admin/overview', admin, async (req, res) => {
    const [payments, audit, refunds] = await Promise.all([
      pool.query(`SELECT p.id, p.provider, p.provider_reference, p.amount_tambala, p.status, p.verified_at,
        o.reference AS order_reference, o.station_name, o.total_tambala, v.reference AS voucher_reference, v.status AS voucher_status,
        (p.amount_tambala=o.total_tambala) AS amount_matches
        FROM payments p JOIN customer_orders o ON o.id=p.order_id
        LEFT JOIN vouchers v ON v.order_id=o.id ORDER BY p.id DESC LIMIT 50`),
      pool.query(`SELECT a.id, a.action, a.subject_type, a.subject_id, a.created_at, a.details,
        u.full_name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 50`),
      pool.query(`SELECT r.external_reference, r.amount_tambala, r.reason, r.recorded_at, o.reference AS order_reference
        FROM refunds r JOIN customer_orders o ON o.id=r.order_id ORDER BY r.id DESC LIMIT 50`)
    ]);
    res.json({ payments: payments.rows, audit: audit.rows, refunds: refunds.rows, paymentsConnected: false });
  });

  router.get('/admin/dashboard', admin, async (req, res) => {
    res.json(await getAdminDashboardData(pool));
  });

  async function report(req, res, format) {
    const { from, to } = req.query;
    if (!validReportRange(from, to)) {
      return res.status(400).json({ error: 'Choose a valid report period of no more than 366 days.' });
    }
    const data = await getAdminReportData(pool, from, to);
    if (!format) return res.json(data);
    const file = await createReportExport(format, data);
    if (!file) return res.status(404).json({ error: 'Export format is not supported.' });
    res.type(file.contentType);
    res.set('Content-Disposition', `attachment; filename="fuel-report-${from}-to-${to}.${file.extension}"`);
    res.send(file.body);
  }

  router.get('/admin/reports', admin, (req, res) => report(req, res));
  router.get('/admin/reports/export/:format', admin, (req, res) => report(req, res, req.params.format));

  router.put('/admin/loyalty', admin, csrf, async (req, res) => {
    const { active, pointsPerLitre, thresholdPoints, rewardLitresMilli } = req.body || {};
    const thresholdValid = typeof thresholdPoints === 'string' && /^[1-9]\d{0,9}$/.test(thresholdPoints);
    const rewardValid = typeof rewardLitresMilli === 'string' && /^[1-9]\d{0,10}$/.test(rewardLitresMilli);
    if (typeof active !== 'boolean' || !Number.isSafeInteger(pointsPerLitre) || pointsPerLitre < 1
      || pointsPerLitre > 1000000 || !thresholdValid || BigInt(thresholdPoints) > 1000000000n
      || !rewardValid || BigInt(rewardLitresMilli) > 10000000000n) {
      return res.status(400).json({ error: 'Enter valid loyalty settings: points per litre, target points and reward litres.' });
    }
    const program = await transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('loyalty_program'))");
      const result = await client.query(`INSERT INTO loyalty_program_versions
        (active, points_per_litre, threshold_points, reward_litres_milli, created_by)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id, active, points_per_litre, threshold_points::text,
          reward_litres_milli::text, effective_at`,
      [active, pointsPerLitre, thresholdPoints, rewardLitresMilli, req.user.id]);
      await client.query(`INSERT INTO audit_log
        (actor_id, action, subject_type, subject_id, details)
        VALUES ($1, 'update', 'loyalty_program', $2, $3)`,
      [req.user.id, String(result.rows[0].id), JSON.stringify(result.rows[0])]);
      return result.rows[0];
    });
    res.json({ program, claimsEnabled: false });
  });

  router.get('/admin/staff', admin, async (req, res) => {
    const result = await pool.query(`SELECT u.id, u.full_name, u.phone, u.username, u.role, u.station_id, u.active, s.name AS station_name
      FROM users u LEFT JOIN stations s ON s.id=u.station_id
      WHERE u.role IN ('attendant','manager') ORDER BY u.full_name, u.id LIMIT 200`);
    res.json({ staff: result.rows });
  });

  async function saveStaff(req, res, updating) {
    const { fullName, phone, username, role, stationId, active, password } = req.body || {};
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.trim().length > 120 || !validPhone(phone)
      || !validUsername(username)
      || !['attendant', 'manager'].includes(role) || !validId(stationId) || typeof active !== 'boolean'
      || (!updating && !validPassword(password)) || (updating && password !== '' && !validPassword(password))
      || (updating && !validId(req.params.id))) {
      return res.status(400).json({ error: 'Enter valid staff details, a 3–32 character username and an active station. Passwords must contain at least 12 characters.' });
    }
    const passwordHash = password ? await hashPassword(password) : null;
    const staff = await transaction(async (client) => {
      const station = await client.query('SELECT id FROM stations WHERE id=$1 AND (active OR NOT $2::boolean) FOR SHARE', [stationId, active]);
      if (!station.rowCount) return { error: 'Station not found or inactive.', status: 400 };
      let before = null;
      if (updating) {
        const found = await client.query(`SELECT id, full_name, phone, username, role, station_id, active FROM users
          WHERE id=$1 AND role IN ('attendant','manager') FOR UPDATE`, [req.params.id]);
        if (!found.rowCount) return { error: 'Staff account not found.', status: 404 };
        before = found.rows[0];
      }
      if (reservedUsername(username) && (!before || before.username.toLowerCase() !== username.toLowerCase())) {
        return { error: 'Usernames in the staff-number format are reserved for existing accounts.', status: 400 };
      }
      const result = updating
        ? await client.query(`UPDATE users SET full_name=$1, phone=$2, username=$3, role=$4, station_id=$5, active=$6,
            password_hash=COALESCE($7, password_hash) WHERE id=$8
            RETURNING id, full_name, phone, username, role, station_id, active`,
          [fullName.trim(), phone, username.toLowerCase(), role, stationId, active, passwordHash, req.params.id])
        : await client.query(`INSERT INTO users (full_name,phone,username,role,station_id,active,password_hash)
            VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, full_name, phone, username, role, station_id, active`,
          [fullName.trim(), phone, username.toLowerCase(), role, stationId, active, passwordHash]);
      if (updating) await client.query('DELETE FROM sessions WHERE user_id=$1', [req.params.id]);
      await client.query('INSERT INTO audit_log (actor_id,action,subject_type,subject_id,details) VALUES ($1,$2,$3,$4,$5)',
        [req.user.id, updating ? 'update' : 'create', 'user', String(result.rows[0].id),
          JSON.stringify({ before, after: result.rows[0], password_changed: Boolean(passwordHash) })]);
      return { value: result.rows[0] };
    });
    if (staff.error) return res.status(staff.status).json({ error: staff.error });
    res.status(updating ? 200 : 201).json(staff.value);
  }

  router.post('/admin/staff', admin, csrf, (req, res) => saveStaff(req, res, false));
  router.put('/admin/staff/:id', admin, csrf, (req, res) => saveStaff(req, res, true));

  router.post('/admin/vouchers/cancel', admin, csrf, async (req, res) => {
    const { voucherReference, reason, confirmedUndispensed } = req.body || {};
    if (typeof voucherReference !== 'string' || !voucherReference.trim() || voucherReference.length > 120
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500 || confirmedUndispensed !== true) {
      return res.status(400).json({ error: 'Enter a voucher reference and reason, and confirm that no fuel was dispensed.' });
    }
    const result = await transaction(async (client) => {
      const found = await client.query(`SELECT v.id, v.status, o.id AS order_id, o.status AS order_status, o.total_tambala
        FROM vouchers v JOIN customer_orders o ON o.id=v.order_id WHERE v.reference=$1 FOR UPDATE OF v,o`, [voucherReference.trim()]);
      if (!found.rowCount) return { error: 'Voucher not found.', status: 404 };
      const voucher = found.rows[0];
      const checks = await client.query(`SELECT
        EXISTS(SELECT 1 FROM payments WHERE order_id=$1 AND status='confirmed' AND amount_tambala=$2 AND verified_at IS NOT NULL) AS verified,
        EXISTS(SELECT 1 FROM redemptions WHERE voucher_id=$3) AS redeemed,
        EXISTS(SELECT 1 FROM voucher_reservations WHERE voucher_id=$3) AS reserved`, [voucher.order_id, voucher.total_tambala, voucher.id]);
      if (voucher.status !== 'active' || checks.rows[0].redeemed || checks.rows[0].reserved || voucher.order_status !== 'paid' || !checks.rows[0].verified) {
        return { error: 'Only verified, unredeemed and unreserved active vouchers may be cancelled.', status: 409 };
      }
      await client.query("UPDATE vouchers SET status='cancelled' WHERE id=$1", [voucher.id]);
      await client.query('INSERT INTO audit_log (actor_id,action,subject_type,subject_id,details) VALUES ($1,$2,$3,$4,$5)',
        [req.user.id, 'cancel', 'voucher', String(voucher.id), JSON.stringify({ reason: reason.trim(), confirmed_undispensed: true })]);
      return { value: { message: 'Voucher cancelled. No refund has been sent.' } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.value);
  });

  router.post('/admin/refunds', admin, csrf, async (req, res) => {
    const { orderReference, externalReference, reason, confirmedExternal } = req.body || {};
    if (typeof orderReference !== 'string' || !orderReference.trim() || orderReference.length > 120
      || typeof externalReference !== 'string' || externalReference.trim().length < 3 || externalReference.trim().length > 120
      || typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 500 || confirmedExternal !== true) {
      return res.status(400).json({ error: 'Enter the order, external refund reference and reason, and confirm that the full refund was completed externally.' });
    }
    const result = await transaction(async (client) => {
      const found = await client.query(`SELECT o.id, o.status, o.total_tambala, v.id AS voucher_id, v.status AS voucher_status
        FROM customer_orders o JOIN vouchers v ON v.order_id=o.id WHERE o.reference=$1 FOR UPDATE OF o,v`, [orderReference.trim()]);
      if (!found.rowCount) return { error: 'Order or voucher not found.', status: 404 };
      const order = found.rows[0];
      const checks = await client.query(`SELECT
        EXISTS(SELECT 1 FROM payments WHERE order_id=$1 AND status='confirmed' AND amount_tambala=$2 AND verified_at IS NOT NULL) AS verified,
        EXISTS(SELECT 1 FROM redemptions WHERE voucher_id=$3) AS redeemed`, [order.id, order.total_tambala, order.voucher_id]);
      if (order.status !== 'paid' || !checks.rows[0].verified || order.voucher_status !== 'cancelled' || checks.rows[0].redeemed) {
        return { error: 'A verified, paid order with a cancelled and unredeemed voucher is required.', status: 409 };
      }
      const inserted = await client.query(`INSERT INTO refunds (order_id,external_reference,amount_tambala,reason,recorded_by)
        VALUES ($1,$2,$3,$4,$5) RETURNING id,amount_tambala`, [order.id, externalReference.trim(), order.total_tambala, reason.trim(), req.user.id]);
      await client.query('INSERT INTO audit_log (actor_id,action,subject_type,subject_id,details) VALUES ($1,$2,$3,$4,$5)',
        [req.user.id, 'record_external_refund', 'refund', String(inserted.rows[0].id),
          JSON.stringify({ order_id: order.id, amount_tambala: order.total_tambala, external_reference: externalReference.trim(), reason: reason.trim() })]);
      return { value: { message: 'External full refund recorded. No payment was sent by this system.' } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.status(201).json(result.value);
  });

  return router;
}

module.exports = { management };
