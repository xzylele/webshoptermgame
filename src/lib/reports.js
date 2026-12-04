'use strict';
// Sales reports. Days are Bangkok calendar days; an order counts on the day it was paid.
// Each item's sales = its share of what the customer actually paid (after coupon discount).
const { q } = require('../db');

const DAY = 86400000;
const bkkToday = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));

const PRESETS = [
  { id: 'today', label: 'วันนี้' },
  { id: '7d', label: '7 วัน' },
  { id: '30d', label: '30 วัน' },
  { id: 'month', label: 'เดือนนี้' },
  { id: 'lastmonth', label: 'เดือนที่แล้ว' },
];

function resolveRange({ range, from, to } = {}) {
  const today = bkkToday();
  if (isDate(from) && isDate(to)) {
    if (from > to) [from, to] = [to, from];
    if (Date.parse(to) - Date.parse(from) > 366 * DAY) from = addDays(to, -366);
    return { id: 'custom', from, to };
  }
  switch (range) {
    case 'today': return { id: 'today', from: today, to: today };
    case '30d': return { id: '30d', from: addDays(today, -29), to: today };
    case 'month': return { id: 'month', from: today.slice(0, 8) + '01', to: today };
    case 'lastmonth': {
      const end = addDays(today.slice(0, 8) + '01', -1);
      return { id: 'lastmonth', from: end.slice(0, 8) + '01', to: end };
    }
    default: return { id: '7d', from: addDays(today, -6), to: today };
  }
}

const LINES = `
  WITH li AS (
    SELECT i.*, o.method, o.user_id, (o.paid_at AT TIME ZONE 'Asia/Bangkok')::date AS day,
      CASE WHEN o.subtotal > 0 THEN CAST(ROUND(i.unit_price * i.qty * 1.0 * o.total / o.subtotal) AS INTEGER) ELSE 0 END AS net,
      i.unit_price * i.qty AS gross,
      CASE WHEN i.unit_cost IS NULL THEN NULL ELSE i.unit_cost * i.qty END AS cost_total,
      i.status != 'cancelled' AS sold
    FROM order_items i JOIN orders o ON o.id = i.order_id
    WHERE o.paid_at IS NOT NULL AND o.status IN ('paid','completed','refunded')
      AND (o.paid_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN ?::date AND ?::date
  )`;

async function summary(from, to) {
  const s = await q.get(`${LINES}
    SELECT
      COALESCE(SUM(CASE WHEN sold THEN net END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN sold THEN gross - net END), 0) AS discount,
      COALESCE(SUM(CASE WHEN NOT sold THEN net END), 0) AS refunds,
      COUNT(DISTINCT CASE WHEN sold THEN order_id END) AS orders,
      COUNT(DISTINCT CASE WHEN sold THEN user_id END) AS customers,
      COALESCE(SUM(CASE WHEN sold THEN qty END), 0) AS units,
      COALESCE(SUM(CASE WHEN sold AND cost_total IS NOT NULL THEN cost_total END), 0) AS cost,
      COALESCE(SUM(CASE WHEN sold AND cost_total IS NOT NULL THEN net END), 0) AS costed_revenue,
      COALESCE(SUM(CASE WHEN sold AND cost_total IS NULL THEN net END), 0) AS uncosted_revenue,
      COUNT(CASE WHEN sold AND cost_total IS NULL THEN 1 END) AS uncosted_items
    FROM li`, from, to);
  s.profit = s.costed_revenue - s.cost;
  s.margin = s.costed_revenue ? Math.round((s.profit / s.costed_revenue) * 1000) / 10 : null;
  s.avg = s.orders ? Math.round(s.revenue / s.orders) : 0;
  return s;
}

async function report(range) {
  const { from, to } = range;
  const days = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  const s = await summary(from, to);
  const prev = await summary(addDays(from, -days), addDays(from, -1));
  s.change = prev.revenue ? Math.round(((s.revenue - prev.revenue) / prev.revenue) * 1000) / 10 : null;
  s.prevRevenue = prev.revenue;

  const byDay = new Map((await q.all(`${LINES}
    SELECT day, COALESCE(SUM(CASE WHEN sold THEN net END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN sold AND cost_total IS NOT NULL THEN net - cost_total END), 0) AS profit,
      COUNT(DISTINCT CASE WHEN sold THEN order_id END) AS orders
    FROM li GROUP BY day`, from, to)).map((r) => [r.day, r]));
  const daily = [];
  for (let d = from; d <= to; d = addDays(d, 1)) daily.push(byDay.get(d) || { day: d, revenue: 0, profit: 0, orders: 0 });

  const byKind = await q.all(`${LINES}
    SELECT kind, SUM(net) AS revenue, SUM(qty) AS units,
      SUM(CASE WHEN cost_total IS NOT NULL THEN net - cost_total END) AS profit
    FROM li WHERE sold GROUP BY kind ORDER BY revenue DESC`, from, to);

  const top = await q.all(`${LINES}
    SELECT ref_type, ref_id, MAX(kind) AS kind, MAX(title) AS title, MAX(short) AS short, SUM(qty) AS units, SUM(net) AS revenue,
      SUM(CASE WHEN cost_total IS NOT NULL THEN net - cost_total END) AS profit,
      COUNT(CASE WHEN cost_total IS NULL THEN 1 END) AS uncosted
    FROM li WHERE sold GROUP BY ref_type, ref_id ORDER BY revenue DESC LIMIT 10`, from, to);

  const byMethod = await q.all(`${LINES}
    SELECT method, SUM(net) AS revenue, COUNT(DISTINCT order_id) AS orders FROM li WHERE sold GROUP BY method ORDER BY revenue DESC`, from, to);

  const customers = await q.all(`${LINES}
    SELECT u.id, u.name, u.email, SUM(li.net) AS revenue, COUNT(DISTINCT li.order_id) AS orders
    FROM li JOIN users u ON u.id = li.user_id WHERE sold GROUP BY u.id ORDER BY revenue DESC LIMIT 5`, from, to);

  // Money customers put into their wallets: received, but counted as sales only when spent.
  const walletIn = await q.get(`SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n FROM topups
    WHERE status = 'approved' AND (reviewed_at AT TIME ZONE 'Asia/Bangkok')::date BETWEEN ?::date AND ?::date`, from, to);

  return { range, days, s, daily, byKind, top, byMethod, customers, walletIn };
}

// One row per order item, for spreadsheets.
async function csvRows(from, to) {
  return q.all(`${LINES}
    SELECT day, order_id, title, kind, qty, method, status, net, cost_total FROM li ORDER BY day, order_id, id`, from, to);
}

module.exports = { PRESETS, resolveRange, report, csvRows, bkkToday };
