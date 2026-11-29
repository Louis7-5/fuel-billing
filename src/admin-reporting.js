'use strict';

const { forecast } = require('./manager-analytics');
const { getAdminLoyalty } = require('./loyalty');

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function shiftDate(value, days) {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function validReportRange(from, to) {
  if (!validDate(from) || !validDate(to) || from > to) return false;
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 <= 365;
}

async function getSevenDayWindow(pool) {
  const result = await pool.query(`SELECT to_char((now() AT TIME ZONE 'Africa/Blantyre')::date, 'YYYY-MM-DD') AS today`);
  const today = result.rows[0].today;
  return { from: shiftDate(today, -7), to: shiftDate(today, -1) };
}

async function getFuelForecasts(pool, range = null) {
  const window = range || await getSevenDayWindow(pool);
  const [stations, stocks, dates, usage] = await Promise.all([
    pool.query('SELECT id::text, code, name, location, active FROM stations WHERE active ORDER BY name, id'),
    pool.query('SELECT station_id::text, grade, litres_milli::text, measured_at FROM station_fuel_stock'),
    pool.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day
      FROM generate_series($1::date, $2::date, interval '1 day') AS generated(day) ORDER BY day`, [window.from, window.to]),
    pool.query(`SELECT station_id::text, grade, to_char(usage_date, 'YYYY-MM-DD') AS day, litres_milli::text
      FROM station_daily_usage WHERE usage_date BETWEEN $1::date AND $2::date
      ORDER BY station_id, grade, usage_date`, [window.from, window.to])
  ]);
  const stockByKey = new Map(stocks.rows.map((row) => [`${row.station_id}:${row.grade}`, row]));
  const usageByKey = new Map(usage.rows.map((row) => [`${row.station_id}:${row.grade}:${row.day}`, row.litres_milli]));
  const days = dates.rows.map((row) => row.day);
  const now = Date.now();

  return {
    range: window,
    stations: stations.rows.map((station) => ({
      ...station,
      grades: ['petrol', 'diesel'].map((grade) => {
        const stock = stockByKey.get(`${station.id}:${grade}`) || null;
        const dailyUsage = days.map((day) => ({
          day,
          litres_milli: usageByKey.get(`${station.id}:${grade}:${day}`) || null
        }));
        return {
          grade,
          stock,
          dailyUsage,
          forecast: forecast(stock, dailyUsage.map((day) => day.litres_milli), now)
        };
      })
    }))
  };
}

async function getCurrentPrepaidOrders(pool) {
  const result = await pool.query(`SELECT o.reference AS order_reference, o.station_name, o.fuel_grade,
      o.package_name, o.litres_milli::text, o.total_tambala::text, o.paid_at,
      c.full_name AS customer_name, p.provider, p.provider_reference,
      v.reference AS voucher_reference, v.expires_at,
      CASE WHEN vr.id IS NOT NULL THEN 'reserved' ELSE 'available' END AS voucher_state,
      attendant.full_name AS reserved_by, vr.created_at AS reserved_at
    FROM customer_orders o
    JOIN users c ON c.id = o.customer_id
    JOIN payments p ON p.order_id = o.id AND p.status = 'confirmed'
      AND p.verified_at IS NOT NULL AND p.amount_tambala = o.total_tambala
    JOIN vouchers v ON v.order_id = o.id AND v.status = 'active' AND v.expires_at > now()
    LEFT JOIN voucher_reservations vr ON vr.voucher_id = v.id
    LEFT JOIN users attendant ON attendant.id = vr.attendant_id
    WHERE o.status = 'paid'
      AND NOT EXISTS (SELECT 1 FROM redemptions r WHERE r.voucher_id = v.id)
    ORDER BY (vr.id IS NOT NULL) DESC, v.expires_at, o.id`);
  return result.rows;
}

async function getAdminDashboardData(pool) {
  const reportRange = await getSevenDayWindow(pool);
  const [prepaidOrders, fuel, loyalty] = await Promise.all([
    getCurrentPrepaidOrders(pool),
    getFuelForecasts(pool, reportRange),
    getAdminLoyalty(pool)
  ]);
  return { reportRange, prepaidOrders, fuel, loyalty };
}

function dateBounds(from, to) {
  return [
    `($1::date::timestamp AT TIME ZONE 'Africa/Blantyre')`,
    `(($2::date + 1)::timestamp AT TIME ZONE 'Africa/Blantyre')`
  ];
}

function total(rows, field) {
  return rows.reduce((sum, row) => sum + BigInt(row[field] || 0), 0n).toString();
}

async function getAdminReportData(pool, from, to) {
  if (!validReportRange(from, to)) throw new TypeError('Choose a valid report period of no more than 366 days.');
  const [start, end] = dateBounds(from, to);
  const orderQuery = `SELECT o.reference AS order_reference, o.station_name, o.fuel_grade,
      o.package_name, o.litres_milli::text, o.total_tambala::text, o.paid_at,
      c.full_name AS customer_name, p.provider, p.provider_reference,
      v.reference AS voucher_reference, v.status AS voucher_status, v.expires_at,
      CASE WHEN v.status = 'active' AND vr.id IS NOT NULL THEN 'reserved'
           WHEN v.status = 'active' AND v.expires_at <= now() THEN 'expired'
           ELSE COALESCE(v.status, 'not issued') END AS reservation_status,
      attendant.full_name AS reserved_by, vr.created_at AS reserved_at
    FROM customer_orders o
    JOIN users c ON c.id = o.customer_id
    JOIN payments p ON p.order_id = o.id AND p.status = 'confirmed'
      AND p.verified_at IS NOT NULL AND p.amount_tambala = o.total_tambala
    LEFT JOIN vouchers v ON v.order_id = o.id
    LEFT JOIN voucher_reservations vr ON vr.voucher_id = v.id
    LEFT JOIN users attendant ON attendant.id = vr.attendant_id
    WHERE o.status = 'paid' AND o.paid_at >= ${start} AND o.paid_at < ${end}
    ORDER BY o.paid_at DESC, o.id DESC`;
  const [orders, redemptions, refunds, usage, audit, fuel, loyalty] = await Promise.all([
    pool.query(orderQuery, [from, to]),
    pool.query(`SELECT r.redeemed_at, v.reference AS voucher_reference, o.reference AS order_reference,
        o.station_name, o.fuel_grade, o.litres_milli::text, attendant.full_name AS attendant_name,
        CASE WHEN EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.provider = 'test')
          THEN 'TEST' ELSE 'recorded' END AS record_type
      FROM redemptions r JOIN vouchers v ON v.id = r.voucher_id
      JOIN customer_orders o ON o.id = v.order_id JOIN users attendant ON attendant.id = r.attendant_id
      WHERE r.redeemed_at >= ${start} AND r.redeemed_at < ${end}
      ORDER BY r.redeemed_at DESC`, [from, to]),
    pool.query(`SELECT r.recorded_at, r.external_reference, r.amount_tambala::text, r.reason,
        o.reference AS order_reference, o.station_name
      FROM refunds r JOIN customer_orders o ON o.id = r.order_id
      WHERE r.recorded_at >= ${start} AND r.recorded_at < ${end}
      ORDER BY r.recorded_at DESC`, [from, to]),
    pool.query(`SELECT u.usage_date::text AS day, s.name AS station_name, s.code AS station_code,
        u.grade, u.litres_milli::text
      FROM station_daily_usage u JOIN stations s ON s.id = u.station_id
      WHERE u.usage_date BETWEEN $1::date AND $2::date
      ORDER BY u.usage_date DESC, s.name, u.grade`, [from, to]),
    pool.query(`SELECT a.created_at, a.action, a.subject_type, a.subject_id,
        a.details::text AS details, u.full_name AS actor_name
      FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.created_at >= ${start} AND a.created_at < ${end}
      ORDER BY a.created_at DESC`, [from, to]),
    getFuelForecasts(pool),
    getAdminLoyalty(pool)
  ]);
  const prepaidOrders = orders.rows;
  const summary = {
    paid_orders: prepaidOrders.length,
    matched_gross_tambala: total(prepaidOrders, 'total_tambala'),
    prepaid_litres_milli: total(prepaidOrders, 'litres_milli'),
    currently_reserved: prepaidOrders.filter((order) => order.reservation_status === 'reserved').length,
    redemptions: redemptions.rows.length,
    redeemed_litres_milli: total(redemptions.rows, 'litres_milli'),
    externally_recorded_refunds: refunds.rows.length,
    refunds_tambala: total(refunds.rows, 'amount_tambala'),
    manager_usage_entries: usage.rows.length,
    audit_events: audit.rows.length
  };
  return {
    from,
    to,
    summary,
    prepaidOrders,
    redemptions: redemptions.rows,
    refunds: refunds.rows,
    usage: usage.rows,
    audit: audit.rows,
    fuel,
    loyalty
  };
}

module.exports = {
  validDate,
  validReportRange,
  getSevenDayWindow,
  getFuelForecasts,
  getAdminDashboardData,
  getAdminReportData
};
