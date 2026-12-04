'use strict';
// Customer reviews: one per delivered order item, written by the buyer.
const { q } = require('../db');
const { ShopError } = require('./shop');

const KIND_LABEL = { topup: 'เติมเกม', listing: 'ไอดีเกม', item: 'ไอเทมเกม', stream: 'โค้ดสตรีมมิ่ง', card: 'บัตรเติมเงิน' };

// "สมชาย ใจดี" -> "ส***ย" so buyers' names stay private.
function maskName(name) {
  const chars = [...String(name || '').trim().split(/\s+/)[0]];
  if (chars.length <= 1) return (chars[0] || 'ลูกค้า') + '***';
  return chars[0] + '***' + chars[chars.length - 1];
}

async function reviewableItem(userId, itemId) {
  const it = await q.get(`SELECT i.*, o.user_id FROM order_items i JOIN orders o ON o.id = i.order_id
    WHERE i.id = ? AND o.user_id = ? AND o.status IN ('paid','completed')`, itemId, userId);
  if (!it) throw new ShopError('ไม่พบรายการนี้ในคำสั่งซื้อของคุณ');
  if (it.status !== 'delivered') throw new ShopError('รีวิวได้หลังจากได้รับสินค้าแล้ว');
  return it;
}

async function saveReview(userId, itemId, rating, comment) {
  rating = Number(rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ShopError('ให้คะแนน 1–5 ดาว');
  comment = String(comment || '').trim().slice(0, 500);
  const it = await reviewableItem(userId, itemId);
  let gameId = null;
  if (it.ref_type === 'package') gameId = ((await q.get('SELECT game_id FROM packages WHERE id = ?', it.ref_id) || {}).game_id) ?? null;
  if (it.ref_type === 'listing') gameId = ((await q.get('SELECT game_id FROM listings WHERE id = ?', it.ref_id) || {}).game_id) ?? null;
  await q.run(`INSERT INTO reviews(user_id, order_item_id, ref_type, ref_id, game_id, kind, title, rating, comment)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(order_item_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, updated_at = now()`,
  userId, it.id, it.ref_type, it.ref_id, gameId, it.kind, it.title, rating, comment);
}

async function forItems(itemIds) {
  if (!itemIds.length) return new Map();
  return new Map((await q.all(`SELECT * FROM reviews WHERE order_item_id IN (${itemIds.map(() => '?').join(',')})`, ...itemIds)).map((r) => [r.order_item_id, r]));
}

const round1 = (n) => Math.round(n * 10) / 10;

async function shopStats() {
  const r = await q.get("SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE status = 'visible'");
  const dist = await q.all("SELECT rating, COUNT(*) AS n FROM reviews WHERE status = 'visible' GROUP BY rating");
  return { avg: r.n ? round1(r.avg) : null, n: r.n, dist: [5, 4, 3, 2, 1].map((s) => ({ stars: s, n: (dist.find((d) => d.rating === s) || {}).n || 0 })) };
}

// Map of product id -> {avg, n} for product cards.
async function productStats() {
  return new Map((await q.all("SELECT ref_id, AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE status = 'visible' AND ref_type = 'product' GROUP BY ref_id"))
    .map((r) => [r.ref_id, { avg: round1(r.avg), n: r.n }]));
}

async function statsWhere(where, ...args) {
  const r = await q.get(`SELECT AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE status = 'visible' AND ${where}`, ...args);
  return r.n ? { avg: round1(r.avg), n: r.n } : null;
}

async function list({ where = '1=1', args = [], limit = 20, offset = 0, withComment = false } = {}) {
  return (await q.all(`SELECT r.*, u.name FROM reviews r JOIN users u ON u.id = r.user_id
    WHERE r.status = 'visible' AND ${where} ${withComment ? "AND r.comment != ''" : ''}
    ORDER BY r.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset))
    .map((r) => ({ ...r, who: maskName(r.name), kindLabel: KIND_LABEL[r.kind] || '' }));
}

module.exports = { KIND_LABEL, maskName, saveReview, forItems, shopStats, productStats, statsWhere, list };
