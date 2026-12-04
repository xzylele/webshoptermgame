'use strict';
// Suggestions: "ขายดี" (best sellers) and "ลูกค้าที่ซื้อแบบนี้ ซื้ออันนี้ด้วย" (bought by the same customers).
// Only top-up packages and products are suggested (each game ID is one of a kind).
// Prices on the cards come from the view's priceTag(), so a running flash sale shows there too.
const { q } = require('../db');
const shop = require('./shop');

const PAID = "o.status IN ('paid','completed') AND i.status <> 'cancelled'";
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // days -> { at, rows }

// Turns [{ ref_type, ref_id, n }] into cards for the views, dropping what can't be bought right now.
async function cards(rows) {
  const pk = rows.filter((r) => r.ref_type === 'package').map((r) => r.ref_id);
  const pr = rows.filter((r) => r.ref_type === 'product').map((r) => r.ref_id);
  const [pkgs, prods, stock] = await Promise.all([
    pk.length ? q.all(`SELECT p.*, g.name AS game_name, g.short, g.slug, g.unit, g.active AS game_active
      FROM packages p JOIN games g ON g.id = p.game_id WHERE p.id = ANY(?)`, pk) : [],
    pr.length ? q.all('SELECT * FROM products WHERE id = ANY(?)', pr) : [],
    pr.length ? shop.codeStock() : new Map(),
  ]);
  const byPkg = new Map(pkgs.map((p) => [p.id, p]));
  const byProd = new Map(prods.map((p) => [p.id, p]));
  const out = [];
  for (const r of rows) {
    if (r.ref_type === 'package') {
      const p = byPkg.get(r.ref_id);
      if (!p || !p.active || !p.game_active) continue;
      out.push({ refType: 'package', refId: p.id, title: shop.packageTitle({ name: p.game_name, unit: p.unit }, p), short: p.short,
        price: p.price, n: r.n, addable: false, link: `/?game=${p.slug}&pkg=${p.id}#topup` });
    } else {
      const p = byProd.get(r.ref_id);
      if (!p || !p.active) continue;
      const left = p.delivery === 'code' ? stock.get(p.id) || 0 : null;
      if (left === 0) continue;
      out.push({ refType: 'product', refId: p.id, title: p.title + (p.subtitle ? ' · ' + p.subtitle : ''), short: p.short,
        price: p.price, n: r.n, addable: !(p.delivery === 'manual' && p.target_label), link: `/?cat=${p.kind}#shop` });
    }
  }
  return out;
}

// Most bought (by quantity) in the last `days` days. Cached for 10 minutes.
async function bestRows(days) {
  const c = cache.get(days);
  if (c && Date.now() - c.at < CACHE_MS) return c.rows;
  const rows = await q.all(`SELECT i.ref_type, i.ref_id, SUM(i.qty) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
    WHERE ${PAID} AND i.ref_type IN ('package','product') AND o.paid_at > now() - make_interval(days => ?)
    GROUP BY i.ref_type, i.ref_id ORDER BY n DESC, i.ref_id LIMIT 24`, days);
  cache.set(days, { at: Date.now(), rows });
  return rows;
}

const keyOf = (t, id) => `${t}:${id}`;

// Best sellers: last 7 days, topped up from the last 30 when the week is quiet.
async function topSellers({ limit = 8, exclude = [] } = {}) {
  const skip = new Set(exclude.map((x) => keyOf(x.refType, x.refId)));
  const seen = new Set();
  const rows = [];
  for (const days of [7, 30]) {
    for (const r of await bestRows(days)) {
      const k = keyOf(r.ref_type, r.ref_id);
      if (skip.has(k) || seen.has(k)) continue;
      seen.add(k);
      rows.push(r);
    }
    if (rows.length >= limit) break;
  }
  return (await cards(rows)).slice(0, limit);
}

// What other customers who bought any of `items` also bought (last 180 days), best sellers to fill up.
// items: [{ refType, refId }] (cart lines or an order's items). userId: left out of "other customers".
async function alsoBought(items, { userId = null, limit = 4 } = {}) {
  const refs = items.filter((x) => x.refType === 'package' || x.refType === 'product');
  const skip = items.map((x) => ({ refType: x.refType, refId: x.refId }));
  let rows = [];
  if (refs.length) {
    const match = refs.slice(0, 20).map(() => '(i.ref_type = ? AND i.ref_id = ?)').join(' OR ');
    const args = refs.slice(0, 20).flatMap((x) => [x.refType, x.refId]);
    rows = await q.all(`WITH buyers AS (
        SELECT DISTINCT o.user_id FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE ${PAID} AND o.paid_at > now() - interval '180 days' AND (${match}) AND o.user_id <> ?)
      SELECT i.ref_type, i.ref_id, COUNT(DISTINCT o.user_id) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
      WHERE ${PAID} AND o.paid_at > now() - interval '180 days' AND o.user_id IN (SELECT user_id FROM buyers)
        AND i.ref_type IN ('package','product') AND NOT (${match})
      GROUP BY i.ref_type, i.ref_id ORDER BY n DESC, i.ref_id LIMIT 12`, ...args, userId || 0, ...args);
  }
  const found = (await cards(rows)).slice(0, limit).map((c) => ({ ...c, why: 'also' }));
  if (found.length < limit) {
    const more = await topSellers({ limit: limit - found.length, exclude: [...skip, ...found] });
    found.push(...more.map((c) => ({ ...c, why: 'best' })));
  }
  return found;
}

module.exports = { topSellers, alsoBought, cards };
