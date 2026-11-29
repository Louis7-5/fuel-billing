'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { hashToken, verifyPassword, validId } = require('./security');
const { keyFromEnvironment, decryptSecret } = require('./voucher-secrets');
const { getCustomerLoyalty } = require('./loyalty');

const verifiedPayment = `EXISTS (
  SELECT 1 FROM payments p
  WHERE p.order_id = o.id AND p.status = 'confirmed'
    AND p.verified_at IS NOT NULL AND p.amount_tambala = o.total_tambala
)`;

function customerHistory(pool) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (req.user.role !== 'customer') return res.status(403).json({ error: 'Customer access required.' });
    next();
  });

  router.get('/history', async (req, res) => {
    const before = req.query.before;
    if (before !== undefined && !validId(before)) return res.status(400).json({ error: 'Invalid history cursor.' });
    const result = await pool.query(
      `SELECT o.id, o.reference, o.station_name, o.fuel_grade, o.package_name,
              o.litres_milli, o.total_tambala, o.payment_method, o.created_at, o.paid_at,
              CASE WHEN o.status = 'paid' AND NOT ${verifiedPayment} THEN 'verification_pending'
                   WHEN r.id IS NOT NULL THEN 'refunded' ELSE o.status END AS status,
              (o.status = 'paid' AND ${verifiedPayment} AND v.id IS NOT NULL) AS receipt_available,
              CASE WHEN v.status = 'active' AND vr.id IS NOT NULL THEN 'reserved'
                   WHEN v.status = 'active' AND v.expires_at <= now() THEN 'expired' ELSE v.status END AS voucher_status
       FROM customer_orders o LEFT JOIN vouchers v ON v.order_id = o.id LEFT JOIN refunds r ON r.order_id=o.id
       LEFT JOIN voucher_reservations vr ON vr.voucher_id=v.id
       WHERE o.customer_id = $1 AND ($2::bigint IS NULL OR o.id < $2::bigint)
       ORDER BY o.id DESC LIMIT 26`,
      [req.user.id, before || null]
    );
    const hasMore = result.rows.length > 25;
    const orders = result.rows.slice(0, 25);
    res.json({ orders, nextBefore: hasMore ? orders[orders.length - 1].id : null });
  });

  router.get('/loyalty', async (req, res) => {
    res.json(await getCustomerLoyalty(pool, req.user.id));
  });

  router.get('/history/:id/receipt', async (req, res) => {
    if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid transaction identifier.' });
    const result = await pool.query(
      `SELECT o.reference, o.station_name, o.fuel_grade, o.package_name, o.litres_milli,
              o.total_tambala, o.payment_method, o.created_at, o.paid_at, r.recorded_at AS refund_recorded_at,
              v.reference AS voucher_reference, v.expires_at, v.token_hash, v.token_encrypted,
              v.pin_hash, v.pin_encrypted,
              CASE WHEN v.status = 'active' AND vr.id IS NOT NULL THEN 'reserved'
                   WHEN v.status = 'active' AND v.expires_at <= now() THEN 'expired' ELSE v.status END AS voucher_status
       FROM customer_orders o JOIN vouchers v ON v.order_id = o.id LEFT JOIN refunds r ON r.order_id=o.id
       LEFT JOIN voucher_reservations vr ON vr.voucher_id=v.id
       WHERE o.id = $1 AND o.customer_id = $2 AND o.status = 'paid' AND ${verifiedPayment}`,
      [req.params.id, req.user.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Receipt not available.' });
    const { token_hash, token_encrypted, pin_hash, pin_encrypted, ...receipt } = result.rows[0];
    if (receipt.voucher_status === 'active') {
      if (!process.env.VOUCHER_ENCRYPTION_KEY) {
        console.error('Voucher encryption key is not configured.');
        return res.status(503).json({ error: 'Voucher display is not configured.' });
      }
      const key = keyFromEnvironment();
      const qrToken = decryptSecret(token_encrypted, receipt.voucher_reference, 'qr', key);
      const pin = decryptSecret(pin_encrypted, receipt.voucher_reference, 'pin', key);
      if (!/^[A-Za-z0-9_-]{43}$/.test(qrToken) || hashToken(qrToken) !== token_hash
        || !/^\d{6,12}$/.test(pin) || !await verifyPassword(pin, pin_hash)) {
        throw new Error('Voucher secrets failed integrity verification.');
      }
      receipt.qrImage = await QRCode.toDataURL(qrToken, { errorCorrectionLevel: 'M', width: 320, margin: 4 });
      receipt.pin = pin;
    }
    res.json({ receipt });
  });

  return router;
}

module.exports = { customerHistory };
