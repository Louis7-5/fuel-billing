'use strict';

const express = require('express');

function parseLitres(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.\d{1,3})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const milli = Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
  return milli <= 10000000000 ? milli : null;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function forecast(stock, values, now) {
  const recorded = values.filter((value) => value !== null);
  const result = { sampleDays: recorded.length, averageMilli: null, estimatedEmptyAt: null, reason: null };
  if (!stock) result.reason = 'no_stock';
  else if (now - new Date(stock.measured_at).getTime() > 24 * 60 * 60 * 1000) result.reason = 'stale_stock';
  else if (Number(stock.litres_milli) === 0) result.reason = 'zero_stock';
  else if (recorded.length < 3) result.reason = 'insufficient_usage';
  else {
    const total = recorded.reduce((sum, value) => sum + Number(value), 0);
    result.averageMilli = total / recorded.length;
    if (total === 0) result.reason = 'zero_usage';
    else {
      const duration = Number(stock.litres_milli) * recorded.length / total * 86400000;
      if (duration > 3650 * 86400000) result.reason = 'beyond_horizon';
      else result.estimatedEmptyAt = new Date(new Date(stock.measured_at).getTime() + duration).toISOString();
    }
  }
  return result;
}

function managerAnalytics({ pool, transaction, csrf }) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (req.user.role !== 'manager') return res.status(403).json({ error: 'Manager access required.' });
    next();
  });

  router.get('/', async (req, res) => {
    const station = await pool.query('SELECT id FROM stations WHERE id=$1 AND active', [req.user.station_id]);
    if (!station.rowCount) return res.status(403).json({ error: 'No active station is assigned to this manager.' });
    const stationId = station.rows[0].id;
    const [stocks, days] = await Promise.all([
      pool.query('SELECT grade,litres_milli,measured_at FROM station_fuel_stock WHERE station_id=$1', [stationId]),
      pool.query(`WITH dates AS (
          SELECT d::date AS day FROM generate_series(
            (now() AT TIME ZONE 'Africa/Blantyre')::date - 7,
            (now() AT TIME ZONE 'Africa/Blantyre')::date - 1, interval '1 day') d
        ), sales AS (
          SELECT (o.paid_at AT TIME ZONE 'Africa/Blantyre')::date AS day, sum(p.amount_tambala) AS amount
          FROM customer_orders o JOIN payments p ON p.order_id=o.id
          WHERE o.station_id=$1 AND o.status='paid' AND p.status='confirmed'
            AND p.verified_at IS NOT NULL AND p.amount_tambala=o.total_tambala
            AND o.paid_at >= ((now() AT TIME ZONE 'Africa/Blantyre')::date - 7)::timestamp AT TIME ZONE 'Africa/Blantyre'
          GROUP BY 1
        ), redeemed AS (
          SELECT (r.redeemed_at AT TIME ZONE 'Africa/Blantyre')::date AS day, sum(o.litres_milli) AS litres
          FROM redemptions r JOIN vouchers v ON v.id=r.voucher_id JOIN customer_orders o ON o.id=v.order_id
          WHERE r.station_id=$1 AND o.station_id=$1
            AND r.redeemed_at >= ((now() AT TIME ZONE 'Africa/Blantyre')::date - 7)::timestamp AT TIME ZONE 'Africa/Blantyre'
          GROUP BY 1
        )
        SELECT to_char(d.day,'YYYY-MM-DD') AS day, COALESCE(s.amount,0)::text AS gross_tambala,
          COALESCE(r.litres,0)::text AS redeemed_litres_milli,
          p.litres_milli::text AS petrol_litres_milli, f.litres_milli::text AS diesel_litres_milli
        FROM dates d LEFT JOIN sales s ON s.day=d.day LEFT JOIN redeemed r ON r.day=d.day
        LEFT JOIN station_daily_usage p ON p.station_id=$1 AND p.grade='petrol' AND p.usage_date=d.day
        LEFT JOIN station_daily_usage f ON f.station_id=$1 AND f.grade='diesel' AND f.usage_date=d.day
        ORDER BY d.day`, [stationId])
    ]);
    const now = Date.now();
    const grades = ['petrol', 'diesel'].map((grade) => {
      const stock = stocks.rows.find((row) => row.grade === grade) || null;
      return { grade, stock, forecast: forecast(stock, days.rows.map((day) => day[`${grade}_litres_milli`]), now) };
    });
    res.json({ days: days.rows, grades });
  });

  async function save(req, res, stock) {
    const { grade, litres, date } = req.body || {};
    const milli = parseLitres(litres);
    if (!['petrol', 'diesel'].includes(grade) || milli === null || (!stock && !validDate(date))) {
      return res.status(400).json({ error: 'Enter a fuel type and litres from 0 to 10,000,000 with up to 3 decimal places, and a valid date if required.' });
    }
    const result = await transaction(async (client) => {
      const station = await client.query(`SELECT s.id FROM stations s JOIN users u ON u.station_id=s.id
        JOIN sessions se ON se.user_id=u.id AND se.token_hash=$2 AND se.expires_at>now()
        WHERE u.id=$1 AND u.active AND u.role='manager' AND s.active FOR UPDATE OF s FOR SHARE OF u,se`, [req.user.id, req.sessionHash]);
      if (!station.rowCount) return { status: 403, error: 'An active manager and assigned station are required.' };
      const id = station.rows[0].id;
      if (!stock) {
        const range = await client.query(`SELECT $1::date BETWEEN
          (now() AT TIME ZONE 'Africa/Blantyre')::date - 7 AND
          (now() AT TIME ZONE 'Africa/Blantyre')::date - 1 AS valid`, [date]);
        if (!range.rows[0].valid) return { status: 400, error: 'Enter a completed day within the last 7 days (Malawi time).' };
      }
      const before = stock
        ? await client.query('SELECT litres_milli,measured_at FROM station_fuel_stock WHERE station_id=$1 AND grade=$2', [id, grade])
        : await client.query('SELECT litres_milli,updated_at FROM station_daily_usage WHERE station_id=$1 AND grade=$2 AND usage_date=$3', [id, grade, date]);
      if (stock) {
        await client.query(`INSERT INTO station_fuel_stock (station_id,grade,litres_milli,recorded_by) VALUES ($1,$2,$3,$4)
          ON CONFLICT (station_id,grade) DO UPDATE SET litres_milli=EXCLUDED.litres_milli,measured_at=now(),recorded_by=EXCLUDED.recorded_by`,
        [id, grade, milli, req.user.id]);
      } else {
        await client.query(`INSERT INTO station_daily_usage (station_id,grade,usage_date,litres_milli,recorded_by) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (station_id,grade,usage_date) DO UPDATE SET litres_milli=EXCLUDED.litres_milli,updated_at=now(),recorded_by=EXCLUDED.recorded_by`,
        [id, grade, date, milli, req.user.id]);
      }
      await client.query(`INSERT INTO audit_log (actor_id,action,subject_type,subject_id,details) VALUES ($1,$2,'station',$3,$4)`,
        [req.user.id, stock ? 'record_fuel_stock' : 'record_daily_usage', String(id),
          JSON.stringify({ grade, ...(stock ? {} : { date }), before: before.rows[0] || null, litres_milli: milli })]);
      return { value: { message: stock ? 'Tank reading recorded.' : 'Daily dispensing recorded.' } };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.value);
  }
  router.put('/stock', csrf, (req, res) => save(req, res, true));
  router.put('/usage', csrf, (req, res) => save(req, res, false));
  return router;
}

module.exports = { managerAnalytics, parseLitres, validDate, forecast };
