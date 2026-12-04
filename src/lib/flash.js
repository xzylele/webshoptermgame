'use strict';
// Flash sales: a lower price for one package / product / game ID between two times,
// optionally limited in total quantity and per customer.
// Pages read the running sales from a 5-second cache; checkout reads them fresh inside the transaction
// and claims the quantity with a conditional UPDATE, so a sale can never oversell.
const { q } = require('../db');

let cache = { at: 0, rows: null };

async function running({ fresh = false } = {}) {
  if (!fresh && cache.rows && Date.now() - cache.at < 5000) return cache.rows;
  const rows = await q.all(`SELECT * FROM flash_sales WHERE active = 1 AND starts_at <= now() AND ends_at > now()
    AND (qty_limit IS NULL OR sold < qty_limit) ORDER BY ends_at, id`);
  cache = { at: Date.now(), rows };
  return rows;
}

function invalidate() {
  cache = { at: 0, rows: null };
}

const key = (refType, refId) => `${refType}:${refId}`;

// "package:3" -> the cheapest running sale for it.
async function saleMap(opts) {
  const m = new Map();
  for (const s of await running(opts)) {
    const k = key(s.ref_type, s.ref_id);
    if (!m.has(k) || m.get(k).sale_price > s.sale_price) m.set(k, s);
  }
  return m;
}

// Puts the sale price on a resolved item (see shop.resolveRef). Returns the item.
function apply(info, sales) {
  const s = sales && sales.get(key(info.refType, info.refId));
  if (!s || s.sale_price >= info.price) return info;
  const left = s.qty_limit == null ? null : Math.max(0, s.qty_limit - s.sold);
  info.listPrice = info.price;
  info.price = s.sale_price;
  info.flash = { id: s.id, endsAt: s.ends_at, left, limit: s.qty_limit, sold: s.sold, perUser: s.per_user, percent: Math.round((1 - s.sale_price / info.listPrice) * 100) };
  if (left != null) info.maxQty = Math.min(info.maxQty, left);
  if (s.per_user) info.maxQty = Math.min(info.maxQty, s.per_user);
  return info;
}

// Inside tx(): reserve `qty` of a sale for an order. Throws a message for the customer if it can't.
async function claim(sale, userId, qty, alreadyInOrder = 0) {
  if (sale.perUser) {
    const had = (await q.get(`SELECT COALESCE(SUM(oi.qty),0) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE oi.flash_sale_id = ? AND o.user_id = ? AND o.status <> 'cancelled' AND oi.status <> 'cancelled'`, sale.id, userId)).n;
    if (had + alreadyInOrder + qty > sale.perUser) return `Flash Sale นี้จำกัด ${sale.perUser} ชิ้นต่อคน`;
  }
  const r = await q.run(`UPDATE flash_sales SET sold = sold + ? WHERE id = ? AND active = 1 AND starts_at <= now() AND ends_at > now()
    AND (qty_limit IS NULL OR sold + ? <= qty_limit)`, qty, sale.id, qty);
  if (!r.changes) return 'Flash Sale นี้หมดหรือจบไปแล้ว ราคากลับเป็นปกติ ตรวจตะกร้าอีกครั้งนะ';
  return null;
}

// Inside tx(): give back quantity from an unpaid order that was cancelled.
async function release(orderId) {
  const rows = await q.all('SELECT flash_sale_id, SUM(qty) AS n FROM order_items WHERE order_id = ? AND flash_sale_id IS NOT NULL GROUP BY flash_sale_id', orderId);
  for (const r of rows) await q.run('UPDATE flash_sales SET sold = GREATEST(sold - ?, 0) WHERE id = ?', r.n, r.flash_sale_id);
  if (rows.length) invalidate();
}

module.exports = { running, invalidate, saleMap, apply, claim, release, key };
