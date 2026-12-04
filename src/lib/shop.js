'use strict';
// Store logic: catalog lookups, cart, coupons, orders, payment, delivery and refunds.
// Everything that touches the database is async. Writes that must not half-happen run inside tx().
const { q, tx } = require('../db');
const { encrypt, decrypt } = require('./crypto');
const flash = require('./flash');
const members = require('./members');
const saved = require('./saved');
const notify = require('./notify');

const ORDER_TTL_MIN = Number(process.env.ORDER_TTL_MIN || 30);

class ShopError extends Error {}

function baht(satang) {
  const n = Number(satang || 0) / 100;
  return '฿' + n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
}

function packageTitle(game, pkg) {
  return /^[\d,]+$/.test(pkg.label) ? `${game.name} · ${pkg.label} ${game.unit}` : `${game.name} · ${pkg.label}`;
}

// A code can be sold while it is unused and not past its expiry date (Bangkok date). `c` = table alias.
const today = "to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD')";
const codeUsable = (c = 'codes') => `${c}.status = 'available' AND (${c}.expires_on IS NULL OR ${c}.expires_on >= ${today})`;
const codeExpired = (c = 'codes') => `${c}.status = 'available' AND ${c}.expires_on < ${today}`;

async function availableCodes(productId) {
  return (await q.get(`SELECT COUNT(*) AS n FROM codes WHERE product_id = ? AND ${codeUsable()}`, productId)).n;
}

// product id -> number of unused codes, in one query (for product grids).
async function codeStock() {
  const rows = await q.all(`SELECT product_id, COUNT(*) AS n FROM codes WHERE ${codeUsable()} GROUP BY product_id`);
  return new Map(rows.map((r) => [r.product_id, r.n]));
}

// Everything the cart and checkout need to know about a buyable thing, at today's price
// (a running flash sale lowers `price` and keeps the normal one in `listPrice`).
// `sales` = flash.saleMap(); pass a fresh one inside checkout.
async function resolveRef(refType, refId, sales) {
  const info = await baseRef(refType, refId);
  if (!info) return null;
  return flash.apply(info, sales || await flash.saleMap());
}

async function baseRef(refType, refId) {
  if (refType === 'package') {
    const pkg = await q.get('SELECT * FROM packages WHERE id = ?', refId);
    if (!pkg) return null;
    const game = await q.get('SELECT * FROM games WHERE id = ?', pkg.game_id);
    return {
      refType, refId, kind: 'topup', delivery: 'manual',
      title: packageTitle(game, pkg), short: game.short, price: pkg.price, cost: pkg.cost, gameId: game.id,
      needsTarget: true, targetLabel: game.uid_label, needsServer: !!game.needs_server,
      maxQty: 10, available: !!(pkg.active && game.active), link: `/?game=${game.slug}#topup`,
    };
  }
  if (refType === 'product') {
    const p = await q.get('SELECT * FROM products WHERE id = ?', refId);
    if (!p) return null;
    const stock = p.delivery === 'code' ? await availableCodes(p.id) : null;
    return {
      refType, refId, kind: p.kind, delivery: p.delivery,
      title: p.title + (p.subtitle ? ' · ' + p.subtitle : ''), short: p.short, price: p.price, cost: p.cost, gameId: null,
      needsTarget: p.delivery === 'manual' && !!p.target_label, targetLabel: p.target_label || '', needsServer: false,
      maxQty: p.delivery === 'code' ? Math.max(stock, 0) : 10, stock,
      available: !!p.active && (p.delivery !== 'code' || stock > 0), link: `/?cat=${p.kind}#shop`,
    };
  }
  if (refType === 'listing') {
    const l = await q.get('SELECT * FROM listings WHERE id = ?', refId);
    if (!l) return null;
    const game = await q.get('SELECT * FROM games WHERE id = ?', l.game_id);
    return {
      refType, refId, kind: 'listing', delivery: 'listing',
      title: l.title, short: game ? game.short : 'ID', price: l.price, cost: l.cost, gameId: l.game_id,
      needsTarget: false, needsServer: false, maxQty: 1,
      available: l.status === 'active', link: `/listing/${l.id}`,
    };
  }
  return null;
}

// ---------- cart ----------
async function cartLines(userId) {
  const rows = await q.all('SELECT * FROM cart_items WHERE user_id = ? ORDER BY id', userId);
  const sales = await flash.saleMap();
  const out = [];
  for (const ci of rows) {
    const info = await resolveRef(ci.ref_type, ci.ref_id, sales);
    if (!info) { out.push({ ...ci, missing: true, title: 'สินค้านี้ถูกลบแล้ว', lineTotal: 0, available: false }); continue; }
    const qty = Math.min(ci.qty, Math.max(info.maxQty, 1));
    out.push({ ...ci, ...info, qty, lineTotal: info.price * qty });
  }
  return out;
}

async function cartCount(userId) {
  if (!userId) return 0;
  return (await q.get('SELECT COALESCE(SUM(qty),0) AS n FROM cart_items WHERE user_id = ?', userId)).n;
}

async function addToCart(userId, refType, refId, { qty = 1, target = '', server = '' } = {}) {
  const info = await resolveRef(refType, refId);
  if (!info || !info.available) throw new ShopError('สินค้านี้ไม่พร้อมขายตอนนี้');
  qty = Math.max(1, Math.min(Number(qty) || 1, info.maxQty));
  target = String(target || '').trim().slice(0, 100);
  server = String(server || '').trim().slice(0, 50);
  const same = await q.get('SELECT * FROM cart_items WHERE user_id = ? AND ref_type = ? AND ref_id = ? AND target = ? AND server = ?', userId, refType, refId, target, server);
  if (same) {
    if (refType === 'listing') return;
    await q.run('UPDATE cart_items SET qty = ? WHERE id = ?', Math.min(same.qty + qty, info.maxQty), same.id);
  } else {
    await q.run('INSERT INTO cart_items(user_id, ref_type, ref_id, qty, target, server) VALUES (?,?,?,?,?,?)', userId, refType, refId, qty, target, server);
  }
}

// ---------- coupons ----------
// userId: personal coupons (coupons.user_id) work only for their owner.
async function couponDiscount(code, subtotal, userId = null) {
  if (!code) return { discount: 0 };
  const c = await q.get('SELECT * FROM coupons WHERE code = ?', String(code).trim().toUpperCase());
  if (!c || !c.active || (c.user_id != null && c.user_id !== userId)) return { discount: 0, error: 'ไม่พบโค้ดส่วนลดนี้' };
  if (c.expires_at && new Date(c.expires_at + 'T23:59:59+07:00') < new Date()) return { discount: 0, error: 'โค้ดนี้หมดอายุแล้ว' };
  if (c.max_uses != null && c.uses >= c.max_uses) return { discount: 0, error: 'โค้ดนี้ถูกใช้ครบแล้ว' };
  if (subtotal < c.min_total) return { discount: 0, error: `ต้องซื้อขั้นต่ำ ${baht(c.min_total)}` };
  let d = Math.round((subtotal * c.percent) / 100);
  if (c.max_discount != null) d = Math.min(d, c.max_discount);
  return { discount: d, code: c.code, percent: c.percent };
}

// ---------- price of a whole order ----------
// items: [{price, qty, flash?}] (from resolveRef). Order of discounts:
//   member tier % (normal-priced items only) → coupon → reward points.
async function quote(userId, items, { couponCode = null, usePoints = false } = {}) {
  const u = (userId && await q.get('SELECT points, spent FROM users WHERE id = ?', userId)) || { points: 0, spent: 0 };
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const tier = members.tierOf(u.spent);
  const tierBase = items.filter((i) => !i.flash).reduce((s, i) => s + i.price * i.qty, 0);
  const tierDiscount = Math.round((tierBase * tier.percent) / 100);
  const c = await couponDiscount(couponCode, subtotal - tierDiscount, userId);
  const couponDisc = c.error ? 0 : c.discount;
  let total = subtotal - tierDiscount - couponDisc;

  const pc = members.pointsConfig();
  const canUsePoints = pc.enabled && u.points >= pc.minRedeem && u.points > 0;
  const maxPoints = canUsePoints ? Math.min(u.points, Math.floor(Math.floor((total * pc.maxPercent) / 100) / pc.value)) : 0;
  const pointsUsed = usePoints ? maxPoints : 0;
  const pointsDiscount = pointsUsed * pc.value;
  total -= pointsDiscount;
  return {
    subtotal, tier, tierDiscount, coupon: c, couponDiscount: couponDisc, discount: tierDiscount + couponDisc + pointsDiscount,
    points: u.points, canUsePoints, maxPoints, maxPointsValue: maxPoints * pc.value, pointsUsed, pointsDiscount,
    total, earn: members.earnFor(total), pointsConfig: pc,
  };
}

// ---------- orders ----------
// lines: [{refType, refId, qty, target, server}]
// opts: { couponCode, usePoints, expectTotal } — expectTotal (what the cart showed) stops a checkout
// whose price changed in the meantime, e.g. a flash sale that just ended.
async function createOrder(userId, lines, method, opts = {}) {
  if (typeof opts === 'string' || opts === null) opts = { couponCode: opts };
  const { couponCode = null, usePoints = false, expectTotal = null } = opts;
  if (!lines.length) throw new ShopError('ไม่มีสินค้าในคำสั่งซื้อ');
  if (!['wallet', 'promptpay'].includes(method)) throw new ShopError('เลือกช่องทางชำระเงิน');
  return tx(async () => {
    const sales = await flash.saleMap({ fresh: true });
    const items = [];
    for (const l of lines) {
      const info = await resolveRef(l.refType, l.refId, sales);
      if (!info || !info.available) throw new ShopError(`"${info ? info.title : 'สินค้า'}" หมดหรือปิดขายแล้ว`);
      const qty = Math.max(1, Math.min(Number(l.qty) || 1, Math.max(info.maxQty, 1)));
      if (info.delivery === 'code' && info.stock < qty) throw new ShopError(`"${info.title}" เหลือแค่ ${info.stock} ชิ้น`);
      const target = String(l.target || '').trim();
      if (info.needsTarget && !target) throw new ShopError(`กรอก ${info.targetLabel} สำหรับ "${info.title}"`);
      if (info.needsServer && !String(l.server || '').trim()) throw new ShopError(`กรอกเซิร์ฟเวอร์สำหรับ "${info.title}"`);
      items.push({ ...info, qty, target, server: String(l.server || '').trim() });
    }
    const p = await quote(userId, items, { couponCode, usePoints });
    if (couponCode && p.coupon.error) throw new ShopError(p.coupon.error);
    if (expectTotal != null && Number(expectTotal) !== p.total) throw new ShopError('ราคาเปลี่ยนไปแล้ว (เช่น Flash Sale เพิ่งจบ) ตรวจยอดในตะกร้าอีกครั้งก่อนชำระเงิน');
    const total = p.total;

    // claim flash sale quantity (fails if it sold out a moment ago)
    const claimed = new Map();
    for (const i of items.filter((x) => x.flash)) {
      const err = await flash.claim(i.flash, userId, i.qty, claimed.get(i.flash.id) || 0);
      if (err) { flash.invalidate(); throw new ShopError(err); }
      claimed.set(i.flash.id, (claimed.get(i.flash.id) || 0) + i.qty);
    }

    if (method === 'wallet') {
      const u = await q.get('SELECT balance FROM users WHERE id = ?', userId);
      if (u.balance < total) throw new ShopError(`ยอดเงินในกระเป๋าไม่พอ (คงเหลือ ${baht(u.balance)})`);
    }

    const orderId = await q.insert(
      `INSERT INTO orders(user_id, status, method, subtotal, discount, total, coupon, coupon_discount, tier_name, tier_discount,
         points_used, points_discount, points_earned, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, CASE WHEN ? THEN now() + make_interval(mins => ?) END)`,
      userId, 'pending_payment', method, p.subtotal, p.discount, total, p.coupon.error ? null : p.coupon.code || null, p.couponDiscount,
      p.tierDiscount ? p.tier.name : null, p.tierDiscount, p.pointsUsed, p.pointsDiscount, p.earn, method === 'promptpay', ORDER_TTL_MIN,
    );
    for (const i of items) {
      await q.run(
        'INSERT INTO order_items(order_id, ref_type, ref_id, kind, title, short, qty, unit_price, unit_cost, target, server, delivery, flash_sale_id, list_price) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        orderId, i.refType, i.refId, i.kind, i.title, i.short, i.qty, i.price, i.cost ?? null, i.target, i.server, i.delivery, i.flash ? i.flash.id : null, i.flash ? i.listPrice : null,
      );
      if (i.refType === 'listing') {
        const r = await q.run("UPDATE listings SET status = 'reserved', reserved_order_id = ? WHERE id = ? AND status = 'active'", orderId, i.refId);
        if (!r.changes) throw new ShopError(`"${i.title}" มีคนจองไปแล้ว`);
      }
    }
    await saved.remember(userId, items);
    if (p.pointsUsed) await members.addPoints(userId, -p.pointsUsed, 'use', 'order:' + orderId, `ใช้แต้มลดราคา คำสั่งซื้อ #${orderId}`);

    if (method === 'wallet') {
      await q.run('UPDATE users SET balance = balance - ? WHERE id = ?', total, userId);
      await q.run('INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?,?,?,?)', userId, -total, 'purchase', 'order:' + orderId, `คำสั่งซื้อ #${orderId}`);
      await markPaidInTx(orderId, { instant: true });
    }
    return orderId;
  });
}

// instant: the customer just paid from the wallet and sees the result on screen, so no bell message.
async function markPaidInTx(orderId, { instant = false } = {}) {
  const o = await q.get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!o || !['pending_payment', 'verifying'].includes(o.status)) throw new ShopError('คำสั่งซื้อนี้ไม่ได้รอชำระเงิน');
  await q.run("UPDATE orders SET status = 'paid', paid_at = now(), expires_at = NULL WHERE id = ?", orderId);
  if (o.coupon) await q.run('UPDATE coupons SET uses = uses + 1 WHERE code = ?', o.coupon);
  await q.run('UPDATE users SET spent = spent + ? WHERE id = ?', o.total, o.user_id);
  if (o.points_earned) await members.addPoints(o.user_id, o.points_earned, 'earn', 'order:' + orderId, `ได้แต้มจากคำสั่งซื้อ #${orderId}`);
  const sent = await fulfillInTx(orderId);
  if (!instant) {
    const n = (await q.get("SELECT COUNT(*) AS n FROM order_items WHERE order_id = ? AND status <> 'delivered'", orderId)).n;
    await notify.add(o.user_id, 'paid', `ร้านยืนยันการชำระเงินคำสั่งซื้อ #${orderId} แล้ว` +
      (sent.length && !n ? ' ได้รับของครบแล้ว กดดูได้เลย' : sent.length ? ` ส่ง ${sent.join(', ')} แล้ว ที่เหลือร้านกำลังจัดส่ง` : ' ร้านกำลังจัดส่งให้'), `/orders/${orderId}`);
  }
}

function markPaid(orderId) {
  return tx(() => markPaidInTx(orderId));
}

// Delivers whatever can be delivered automatically: codes from stock and game IDs.
// Returns the titles of the items delivered now.
async function fulfillInTx(orderId) {
  const o = await q.get('SELECT * FROM orders WHERE id = ?', orderId);
  const sent = [];
  if (!['paid', 'completed'].includes(o.status)) return sent;
  const items = await q.all("SELECT * FROM order_items WHERE order_id = ? AND status IN ('pending','processing') ORDER BY id", orderId);
  for (const it of items) {
    if (it.delivery === 'code') {
      const codes = await q.all(`SELECT id, code_enc FROM codes WHERE product_id = ? AND ${codeUsable()} ORDER BY expires_on NULLS LAST, id LIMIT ?`, it.ref_id, it.qty) // soonest-expiring first;
      if (codes.length < it.qty) continue; // waits for admin to add stock
      for (const c of codes) await q.run("UPDATE codes SET status = 'sold', order_item_id = ? WHERE id = ?", it.id, c.id);
      const text = codes.map((c) => decrypt(c.code_enc)).join('\n');
      await q.run("UPDATE order_items SET status = 'delivered', delivered_enc = ?, updated_at = now() WHERE id = ?", encrypt(text), it.id);
      sent.push(it.title);
    } else if (it.delivery === 'listing') {
      const l = await q.get('SELECT * FROM listings WHERE id = ?', it.ref_id);
      await q.run("UPDATE listings SET status = 'sold' WHERE id = ?", it.ref_id);
      await q.run("UPDATE order_items SET status = 'delivered', delivered_enc = ?, updated_at = now() WHERE id = ?", l.cred_enc || encrypt('แอดมินจะส่งข้อมูลไอดีให้ทางแชท'), it.id);
      sent.push(it.title);
    }
  }
  await refreshOrderStatus(orderId);
  return sent;
}

// Delivers later (admin added codes, or pressed "try again"): tells the customer.
function fulfill(orderId) {
  return tx(async () => {
    const sent = await fulfillInTx(orderId);
    if (sent.length) {
      const o = await q.get('SELECT user_id FROM orders WHERE id = ?', orderId);
      await notify.add(o.user_id, 'delivered', `ได้รับ ${sent.join(', ')} แล้ว (คำสั่งซื้อ #${orderId}) กดดูโค้ด/ข้อมูลได้เลย`, `/orders/${orderId}`);
    }
    return sent;
  });
}

async function refreshOrderStatus(orderId) {
  const o = await q.get('SELECT * FROM orders WHERE id = ?', orderId);
  if (!['paid', 'completed'].includes(o.status)) return;
  const items = await q.all('SELECT status FROM order_items WHERE order_id = ?', orderId);
  const open = items.some((i) => ['pending', 'processing', 'failed'].includes(i.status));
  if (open) {
    if (o.status === 'completed') await q.run("UPDATE orders SET status = 'paid', completed_at = NULL WHERE id = ?", orderId);
    return;
  }
  const allCancelled = items.every((i) => i.status === 'cancelled');
  await q.run('UPDATE orders SET status = ?, completed_at = now() WHERE id = ?', allCancelled ? 'refunded' : 'completed', orderId);
}

function setItemStatus(itemId, status, note) {
  return tx(async () => {
    const it = await q.get('SELECT * FROM order_items WHERE id = ?', itemId);
    if (!it) throw new ShopError('ไม่พบรายการ');
    if (it.status === 'cancelled') throw new ShopError('รายการนี้คืนเงินไปแล้ว');
    const o = await q.get('SELECT status FROM orders WHERE id = ?', it.order_id);
    if (!['paid', 'completed'].includes(o.status)) throw new ShopError('คำสั่งซื้อนี้ยังไม่ได้ชำระเงิน เปลี่ยนสถานะการส่งไม่ได้');
    const enc = note ? encrypt(note) : it.delivered_enc;
    await q.run('UPDATE order_items SET status = ?, delivered_enc = ?, updated_at = now() WHERE id = ?', status, enc, itemId);
    await refreshOrderStatus(it.order_id);
    if (status !== it.status) {
      const uid = (await q.get('SELECT user_id FROM orders WHERE id = ?', it.order_id)).user_id;
      const link = `/orders/${it.order_id}`;
      if (status === 'delivered') await notify.add(uid, 'delivered', `ส่ง ${it.title} ให้แล้ว (คำสั่งซื้อ #${it.order_id})${note ? ' มีข้อความจากร้าน กดดูได้' : ''}`, link);
      else if (status === 'failed') await notify.add(uid, 'problem', `${it.title} (คำสั่งซื้อ #${it.order_id}) ส่งไม่สำเร็จ กดดูข้อความจากร้าน`, link);
    }
  });
}

// Refunds one item's share of what was paid into the buyer's wallet.
function refundItem(itemId, reason) {
  return tx(async () => {
    const it = await q.get('SELECT * FROM order_items WHERE id = ?', itemId);
    if (!it) throw new ShopError('ไม่พบรายการ');
    if (it.status === 'cancelled') throw new ShopError('รายการนี้คืนเงินไปแล้ว');
    const o = await q.get('SELECT * FROM orders WHERE id = ?', it.order_id);
    if (!['paid', 'completed'].includes(o.status)) throw new ShopError('คำสั่งซื้อยังไม่ได้ชำระเงิน');
    const share = o.subtotal ? (it.unit_price * it.qty) / o.subtotal : 0;
    const amount = Math.round(share * o.total);
    await q.run('UPDATE users SET balance = balance + ?, spent = GREATEST(spent - ?, 0) WHERE id = ?', amount, amount, o.user_id);
    // take back the points this item earned, give back the points spent on it
    const pointsBack = Math.round(share * o.points_used) - Math.round(share * o.points_earned);
    if (pointsBack) await members.addPoints(o.user_id, pointsBack, pointsBack > 0 ? 'return' : 'revoke', 'item:' + it.id, `ปรับแต้มจากการคืนเงิน ${it.title}`);
    await q.run('INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?,?,?,?)', o.user_id, amount, 'refund', 'item:' + it.id, `คืนเงิน ${it.title}` + (reason ? ` (${reason})` : ''));
    // a delivered item keeps what the customer received underneath the refund note
    const before = it.status === 'delivered' && it.delivered_enc ? decrypt(it.delivered_enc) : '';
    const msg = `คืนเงิน ${baht(amount)} เข้ากระเป๋าแล้ว` + (reason ? `: ${reason}` : '') + (before ? `

ที่ได้รับก่อนหน้า:
${before}` : '');
    await q.run("UPDATE order_items SET status = 'cancelled', delivered_enc = ?, updated_at = now() WHERE id = ?", encrypt(msg), it.id);
    // Codes that were handed out stay sold. A game ID goes back on sale only if the buyer never got its login;
    // otherwise it is hidden until the admin changes its password and lists it again.
    if (it.ref_type === 'listing') {
      await q.run("UPDATE listings SET status = ?, reserved_order_id = NULL WHERE id = ? AND status IN ('reserved','sold')", it.status === 'delivered' ? 'hidden' : 'active', it.ref_id);
    }
    await refreshOrderStatus(o.id);
    await notify.add(o.user_id, 'refund', `คืนเงิน ${baht(amount)} เข้ากระเป๋าแล้ว: ${it.title}` + (reason ? ` (${reason})` : ''), '/wallet');
    return amount;
  });
}

async function releaseOrderInTx(orderId) {
  const o = await q.get('SELECT user_id, points_used FROM orders WHERE id = ?', orderId);
  if (o && o.points_used) await members.addPoints(o.user_id, o.points_used, 'return', 'order:' + orderId, `คืนแต้มจากคำสั่งซื้อ #${orderId} ที่ยกเลิก`);
  await flash.release(orderId);
  await q.run("UPDATE listings SET status = 'active', reserved_order_id = NULL WHERE reserved_order_id = ? AND status = 'reserved'", orderId);
  await q.run("UPDATE order_items SET status = 'cancelled' WHERE order_id = ?", orderId);
}

function cancelOrder(orderId, note) {
  return tx(async () => {
    const o = await q.get('SELECT * FROM orders WHERE id = ?', orderId);
    if (!o || !['pending_payment', 'verifying'].includes(o.status)) throw new ShopError('ยกเลิกคำสั่งซื้อนี้ไม่ได้');
    await q.run("UPDATE orders SET status = 'cancelled', admin_note = COALESCE(?, admin_note) WHERE id = ?", note || null, orderId);
    await releaseOrderInTx(orderId);
  });
}

// PromptPay orders nobody paid for (no slip sent) are cancelled after ORDER_TTL_MIN minutes.
async function expireOrders() {
  const stale = await q.all("SELECT id FROM orders WHERE status = 'pending_payment' AND expires_at IS NOT NULL AND expires_at < now()");
  for (const o of stale) {
    try {
      await tx(async () => {
        const r = await q.run("UPDATE orders SET status = 'cancelled', admin_note = 'หมดเวลาชำระเงิน' WHERE id = ? AND status = 'pending_payment'", o.id);
        if (r.changes) {
          await releaseOrderInTx(o.id);
          const u = await q.get('SELECT user_id FROM orders WHERE id = ?', o.id);
          await notify.add(u.user_id, 'cancelled', `คำสั่งซื้อ #${o.id} ถูกยกเลิกเพราะหมดเวลาชำระเงิน สั่งใหม่ได้ทุกเมื่อ`, `/orders/${o.id}`);
        }
      });
    } catch (e) {
      console.error('expire order', o.id, e);
    }
  }
  return stale.length;
}

// Adds items (and decrypted deliveries when reveal) to orders, with one query for all of them.
async function orderViews(orders, { reveal = false } = {}) {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const items = await q.all(`SELECT * FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
  return orders.map((o) => ({
    ...o,
    items: items.filter((it) => it.order_id === o.id).map((it) => ({
      ...it,
      lineTotal: it.unit_price * it.qty,
      delivered: reveal && it.delivered_enc ? decrypt(it.delivered_enc) : null,
    })),
  }));
}
async function orderView(o, opts) {
  return (await orderViews([o], opts))[0];
}

const ORDER_STATUS = {
  pending_payment: { label: 'รอชำระเงิน', cls: 'wait' },
  verifying: { label: 'รอตรวจสลิป', cls: 'run' },
  paid: { label: 'กำลังดำเนินการ', cls: 'run' },
  completed: { label: 'สำเร็จ', cls: 'ok' },
  cancelled: { label: 'ยกเลิก', cls: 'muted' },
  refunded: { label: 'คืนเงินแล้ว', cls: 'muted' },
};
const ITEM_STATUS = {
  pending: { label: 'รอส่งของ', cls: 'wait' },
  processing: { label: 'กำลังส่ง', cls: 'run' },
  delivered: { label: 'ส่งแล้ว', cls: 'ok' },
  failed: { label: 'มีปัญหา', cls: 'bad' },
  cancelled: { label: 'ยกเลิก/คืนเงิน', cls: 'muted' },
};

// ---------- wallet top-ups ----------
async function createTopup(userId, amount) {
  if (!Number.isInteger(amount) || amount < 2000 || amount > 5000000) throw new ShopError('จำนวนเงินต้องอยู่ระหว่าง ฿20 ถึง ฿50,000');
  return q.insert('INSERT INTO topups(user_id, amount) VALUES (?, ?)', userId, amount);
}

function approveTopup(id, note) {
  return tx(async () => {
    const t = await q.get('SELECT * FROM topups WHERE id = ?', id);
    if (!t || !['pending_payment', 'verifying'].includes(t.status)) throw new ShopError('รายการนี้อนุมัติไม่ได้');
    await q.run("UPDATE topups SET status = 'approved', admin_note = ?, reviewed_at = now() WHERE id = ?", note || null, id);
    await q.run('UPDATE users SET balance = balance + ? WHERE id = ?', t.amount, t.user_id);
    await q.run('INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?,?,?,?)', t.user_id, t.amount, 'topup', 'topup:' + id, 'เติมเงินผ่าน PromptPay');
    await notify.add(t.user_id, 'topup', `เติมเงิน ${baht(t.amount)} เข้ากระเป๋าแล้ว`, '/wallet');
  });
}

async function rejectTopup(id, note) {
  const r = await q.run("UPDATE topups SET status = 'rejected', admin_note = ?, reviewed_at = now() WHERE id = ? AND status IN ('pending_payment','verifying')", note || null, id);
  if (!r.changes) throw new ShopError('รายการนี้ปฏิเสธไม่ได้');
  const t = await q.get('SELECT user_id, amount FROM topups WHERE id = ?', id);
  await notify.add(t.user_id, 'topup_rejected', `ร้านไม่อนุมัติการเติมเงิน ${baht(t.amount)}${note ? ': ' + note : ''} ถ้าโอนแล้วจริง แจ้งปัญหาให้ร้านได้`, '/support/new?topic=payment');
}

module.exports = {
  ShopError, baht, resolveRef, availableCodes, codeStock, packageTitle,
  cartLines, cartCount, addToCart, couponDiscount, quote, codeUsable, codeExpired,
  createOrder, markPaid, fulfill, setItemStatus, refundItem, cancelOrder, expireOrders, orderView, orderViews,
  ORDER_STATUS, ITEM_STATUS, createTopup, approveTopup, rejectTopup,
};
