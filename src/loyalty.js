'use strict';

const defaultProgram = {
  id: null,
  active: false,
  points_per_litre: 10,
  threshold_points: '12000',
  reward_litres_milli: '10000',
  effective_at: null
};

const earnedPointsQuery = `
  SELECT COALESCE(SUM(FLOOR(o.litres_milli::numeric * rule.points_per_litre / 1000)), 0)::text AS points_balance
  FROM customer_orders o
  JOIN payments p ON p.order_id = o.id
  JOIN LATERAL (
    SELECT active, points_per_litre
    FROM loyalty_program_versions
    WHERE effective_at <= o.paid_at
    ORDER BY effective_at DESC, id DESC
    LIMIT 1
  ) rule ON rule.active
  WHERE o.customer_id = $1 AND o.status = 'paid' AND o.paid_at IS NOT NULL
    AND p.status = 'confirmed' AND p.verified_at IS NOT NULL
    AND p.amount_tambala = o.total_tambala
`;

function summarizeBalance(pointsBalance, thresholdPoints) {
  const balance = BigInt(pointsBalance);
  const threshold = BigInt(thresholdPoints);
  const remainder = balance % threshold;
  return {
    points_balance: balance.toString(),
    rewards_reached: (balance / threshold).toString(),
    points_into_target: remainder.toString(),
    points_to_next: (threshold - remainder).toString()
  };
}

async function getCurrentProgram(pool) {
  const result = await pool.query(`SELECT id, active, points_per_litre, threshold_points::text,
      reward_litres_milli::text, effective_at
    FROM loyalty_program_versions ORDER BY effective_at DESC, id DESC LIMIT 1`);
  return result.rows[0] || defaultProgram;
}

async function getCustomerLoyalty(pool, customerId) {
  const [program, result] = await Promise.all([
    getCurrentProgram(pool),
    pool.query(earnedPointsQuery, [customerId])
  ]);
  return {
    program,
    ...summarizeBalance(result.rows[0].points_balance, program.threshold_points),
    claims_enabled: false
  };
}

async function getAdminLoyalty(pool) {
  const [program, result] = await Promise.all([
    getCurrentProgram(pool),
    pool.query(`WITH earned AS (
        SELECT o.customer_id,
          FLOOR(o.litres_milli::numeric * rule.points_per_litre / 1000) AS points
        FROM customer_orders o
        JOIN payments p ON p.order_id = o.id
        JOIN LATERAL (
          SELECT active, points_per_litre
          FROM loyalty_program_versions
          WHERE effective_at <= o.paid_at
          ORDER BY effective_at DESC, id DESC
          LIMIT 1
        ) rule ON rule.active
        WHERE o.status = 'paid' AND o.paid_at IS NOT NULL
          AND p.status = 'confirmed' AND p.verified_at IS NOT NULL
          AND p.amount_tambala = o.total_tambala
      )
      SELECT u.id::text AS customer_id, u.full_name,
        COALESCE(SUM(earned.points), 0)::text AS points_balance
      FROM earned JOIN users u ON u.id = earned.customer_id
      WHERE u.role = 'customer'
      GROUP BY u.id
      HAVING COALESCE(SUM(earned.points), 0) > 0
      ORDER BY SUM(earned.points) DESC, u.id`)
  ]);
  const progress = result.rows.map((row) => ({
    ...row,
    ...summarizeBalance(row.points_balance, program.threshold_points)
  }));
  return { program, progress, claims_enabled: false };
}

module.exports = { defaultProgram, summarizeBalance, getCurrentProgram, getCustomerLoyalty, getAdminLoyalty };
