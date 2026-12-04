'use strict';
// Store logic and HTTP smoke tests against a throwaway database.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-test-'));
process.env.DATA_DIR = dir;
process.env.ADMIN_PASSWORD = 'admin-test-pass';
process.env.ADMIN_EMAIL = 'admin@test.local';

// Each run uses its own throwaway schema in the database from .env, dropped at the end.
process.env.DB_SCHEMA = 'shop_test_' + process.pid + '_' + Date.now().toString(36);
const { q, setSetting, pool, close, SCHEMA } = require('../src/db');
const { seedAll } = require('../src/seed');
test.before(() => seedAll({ demo: true }));
test.after(async () => {
  await require('../src/lib/storage').removeAll();
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await close();
});
const shop = require('../src/lib/shop');
const pp = require('../src/lib/promptpay');
const { decrypt } = require('../src/lib/crypto');

const customer = () => q.get("SELECT * FROM users WHERE email = 'customer@shop.local'");
const codeProduct = () => q.get("SELECT * FROM products WHERE delivery = 'code' AND title = 'Netflix Premium' ORDER BY id LIMIT 1");

test('PromptPay CRC and payload', async () => {
  assert.strictEqual(pp.crc16('123456789'), '29B1');
  const p = pp.payload('0812345678', 7900);
  assert.match(p, /^000201010212/);
  assert.ok(p.includes('0113006681234567'));
  assert.ok(p.includes('540579.00'));
  assert.strictEqual(pp.crc16(p.slice(0, -4)), p.slice(-4));
  await assert.rejects(async () => pp.payload('123', 100));
});

test('wallet purchase of a code product delivers a code instantly', async () => {
  const u = (await customer());
  const p = (await codeProduct());
  const before = await shop.availableCodes(p.id);
  const id = await shop.createOrder(u.id, [{ refType: 'product', refId: p.id, qty: 2 }], 'wallet');
  const o = await q.get('SELECT * FROM orders WHERE id = ?', id);
  assert.strictEqual(o.status, 'completed');
  assert.strictEqual(await shop.availableCodes(p.id), before - 2);
  const item = await q.get('SELECT * FROM order_items WHERE order_id = ?', id);
  assert.strictEqual(decrypt(item.delivered_enc).split('\n').length, 2);
  assert.strictEqual((await customer()).balance, u.balance - p.price * 2);
});

test('PromptPay top-up order waits for admin, then goes to the delivery queue', async () => {
  const u = (await customer());
  const pkg = await q.get('SELECT * FROM packages LIMIT 1');
  await assert.rejects(async () => await shop.createOrder(u.id, [{ refType: 'package', refId: pkg.id }], 'promptpay'), /กรอก/);
  const id = await shop.createOrder(u.id, [{ refType: 'package', refId: pkg.id, target: '123456' }], 'promptpay');
  assert.strictEqual((await q.get('SELECT status FROM orders WHERE id = ?', id)).status, 'pending_payment');
  await shop.markPaid(id);
  assert.strictEqual((await q.get('SELECT status FROM orders WHERE id = ?', id)).status, 'paid');
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', id);
  await shop.setItemStatus(it.id, 'delivered', 'เติมแล้ว');
  assert.strictEqual((await q.get('SELECT status FROM orders WHERE id = ?', id)).status, 'completed');
});

test('game ID is reserved, released on expiry, and sold after payment', async () => {
  const u = (await customer());
  const l = await q.get("SELECT * FROM listings WHERE status = 'active' LIMIT 1");
  const id = await shop.createOrder(u.id, [{ refType: 'listing', refId: l.id }], 'promptpay');
  assert.strictEqual((await q.get('SELECT status FROM listings WHERE id = ?', l.id)).status, 'reserved');
  await assert.rejects(async () => await shop.createOrder(u.id, [{ refType: 'listing', refId: l.id }], 'promptpay'));
  await q.run("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = ?", id);
  assert.strictEqual(await shop.expireOrders(), 1);
  assert.strictEqual((await q.get('SELECT status FROM listings WHERE id = ?', l.id)).status, 'active');
  const id2 = await shop.createOrder(u.id, [{ refType: 'listing', refId: l.id }], 'promptpay');
  await shop.markPaid(id2);
  assert.strictEqual((await q.get('SELECT status FROM listings WHERE id = ?', l.id)).status, 'sold');
  assert.match(decrypt((await q.get('SELECT delivered_enc FROM order_items WHERE order_id = ?', id2)).delivered_enc), /demo-account/);
});

test('out-of-stock code waits, refund credits the wallet', async () => {
  const u = (await customer());
  const p = await q.get("SELECT * FROM products WHERE delivery = 'manual' AND target_label IS NOT NULL LIMIT 1");
  const id = await shop.createOrder(u.id, [{ refType: 'product', refId: p.id, target: 'player1' }], 'wallet');
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', id);
  const bal = (await customer()).balance;
  const paid = (await q.get('SELECT total FROM orders WHERE id = ?', id)).total; // may include a member-tier discount
  const refunded = await shop.refundItem(it.id, 'ของหมด');
  assert.strictEqual(refunded, paid);
  assert.strictEqual((await customer()).balance, bal + paid);
  assert.strictEqual((await q.get('SELECT status FROM orders WHERE id = ?', id)).status, 'refunded');
});

test('coupon discount and wallet balance check', async () => {
  assert.strictEqual((await shop.couponDiscount('WELCOME5', 20000)).discount, 1000);
  assert.ok((await shop.couponDiscount('NOPE', 20000)).error);
  const u = (await customer());
  await q.run('UPDATE users SET balance = 0 WHERE id = ?', u.id);
  const p = (await codeProduct());
  await assert.rejects(async () => await shop.createOrder(u.id, [{ refType: 'product', refId: p.id }], 'wallet'), /ไม่พอ/);
});

test('reviews: only the buyer of a delivered item can review, hidden ones are not counted', async () => {
  const reviews = require('../src/lib/reviews');
  const u = (await customer());
  await q.run('UPDATE users SET balance = 100000 WHERE id = ?', u.id);
  const p = (await codeProduct());
  const id = await shop.createOrder(u.id, [{ refType: 'product', refId: p.id }], 'wallet');
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', id);
  await assert.rejects(async () => await reviews.saveReview(u.id, it.id, 6, ''), /1–5/);
  const other = await q.get("SELECT id FROM users WHERE role = 'admin'");
  await assert.rejects(async () => await reviews.saveReview(other.id, it.id, 5, ''), /ไม่พบ/);
  await reviews.saveReview(u.id, it.id, 4, 'ได้โค้ดไว');
  await reviews.saveReview(u.id, it.id, 5, 'ได้โค้ดไวมาก'); // editing keeps one review
  assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM reviews WHERE order_item_id = ?', it.id)).n, 1);
  assert.deepStrictEqual((await reviews.productStats()).get(p.id), { avg: 5, n: 1 });
  assert.strictEqual((await reviews.list({ limit: 1 }))[0].who, 'ล***บ');

  const pkg = await q.get('SELECT * FROM packages LIMIT 1');
  const id2 = await shop.createOrder(u.id, [{ refType: 'package', refId: pkg.id, target: '1' }], 'wallet');
  const it2 = await q.get('SELECT * FROM order_items WHERE order_id = ?', id2);
  await assert.rejects(async () => await reviews.saveReview(u.id, it2.id, 5, ''), /หลังจากได้รับ/);
  await shop.setItemStatus(it2.id, 'delivered', null);
  await reviews.saveReview(u.id, it2.id, 1, 'ช้า');
  assert.strictEqual((await reviews.statsWhere("kind = 'topup' AND game_id = ?", pkg.game_id)).avg, 1);
  await q.run("UPDATE reviews SET status = 'hidden' WHERE order_item_id = ?", it2.id);
  assert.strictEqual(await reviews.statsWhere("kind = 'topup' AND game_id = ?", pkg.game_id), null);
});

test('sales report: sales, discounts, refunds and profit add up', async () => {
  const reports = require('../src/lib/reports');
  const today = reports.bkkToday();
  const range = { from: today, to: today };
  const before = (await reports.report(range)).s;
  const u = (await customer());
  await q.run('UPDATE users SET balance = 1000000 WHERE id = ?', u.id);
  const p = (await codeProduct()); // demo seed gives it a cost of 80% of the price
  const pkg = await q.get('SELECT * FROM packages WHERE cost IS NOT NULL LIMIT 1');
  const id = await shop.createOrder(u.id, [{ refType: 'product', refId: p.id }, { refType: 'package', refId: pkg.id, target: '9' }], 'wallet', 'WELCOME5');
  const o = await q.get('SELECT * FROM orders WHERE id = ?', id);
  assert.ok(o.discount > 0);
  const r1 = (await reports.report(range)).s;
  assert.strictEqual(r1.revenue - before.revenue, o.total);
  assert.strictEqual(r1.discount - before.discount, o.discount);
  assert.strictEqual(r1.cost - before.cost, p.cost + pkg.cost);
  assert.strictEqual(r1.profit - before.profit, o.total - p.cost - pkg.cost);
  // refunding the top-up moves its share from sales to refunds
  const topupItem = await q.get("SELECT * FROM order_items WHERE order_id = ? AND ref_type = 'package'", id);
  const refunded = await shop.refundItem(topupItem.id, 'test');
  const r2 = (await reports.report(range)).s;
  assert.strictEqual(r2.revenue, r1.revenue - refunded);
  assert.strictEqual(r2.refunds - r1.refunds, refunded);
  const full = await reports.report(range);
  assert.strictEqual(full.daily.length, 1);
  assert.strictEqual(full.daily[0].revenue, r2.revenue);
  assert.strictEqual(full.byKind.reduce((a, k) => a + k.revenue, 0), r2.revenue);
  assert.deepStrictEqual(reports.resolveRange({ from: '2026-02-10', to: '2026-02-01' }), { id: 'custom', from: '2026-02-01', to: '2026-02-10' });
  assert.strictEqual(reports.resolveRange({ range: 'lastmonth' }).from.slice(8), '01');
});

// A fresh customer so promotions tests don't depend on what earlier tests bought.
let userSeq = 0;
const newUser = (name, balance = 0, spent = 0) => q.insert('INSERT INTO users(email, name, password_hash, balance, spent) VALUES (?,?,?,?,?)',
  `${name}-${++userSeq}@test.local`, name, 'x', balance, spent);
const userRow = (id) => q.get('SELECT * FROM users WHERE id = ?', id);
const orderRow = (id) => q.get('SELECT * FROM orders WHERE id = ?', id);

test('flash sale: sale price, total and per-customer limits, quantity returned on cancel', async () => {
  const flash = require('../src/lib/flash');
  const pkg = await q.get("SELECT p.* FROM packages p JOIN games g ON g.id = p.game_id WHERE g.needs_server = 0 AND g.slug <> 'rov' ORDER BY p.id LIMIT 1");
  const salePrice = Math.round(pkg.price / 200) * 100;
  const saleId = await q.insert(`INSERT INTO flash_sales(ref_type, ref_id, sale_price, starts_at, ends_at, qty_limit, per_user)
    VALUES ('package', ?, ?, now() - interval '1 minute', now() + interval '1 hour', 3, 2)`, pkg.id, salePrice);
  flash.invalidate();
  const a = await newUser('flashA', 10000000, 500000000); // top tier: its discount must not stack on a flash price
  const info = await shop.resolveRef('package', pkg.id);
  assert.strictEqual(info.price, salePrice);
  assert.strictEqual(info.listPrice, pkg.price);

  const id = await shop.createOrder(a, [{ refType: 'package', refId: pkg.id, qty: 2, target: 'uid1' }], 'wallet');
  const o = await orderRow(id);
  assert.strictEqual(o.total, salePrice * 2);
  assert.strictEqual(o.tier_discount, 0);
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', id);
  assert.strictEqual(it.flash_sale_id, saleId);
  assert.strictEqual(it.list_price, pkg.price);
  await assert.rejects(shop.createOrder(a, [{ refType: 'package', refId: pkg.id, target: 'uid1' }], 'wallet'), /จำกัด 2 ชิ้นต่อคน/);

  // only 1 of 3 left: another customer's qty 2 is cut to 1, then the sale is sold out and the price is normal again
  const b = await newUser('flashB', 10000000);
  const idB = await shop.createOrder(b, [{ refType: 'package', refId: pkg.id, qty: 2, target: 'uid2' }], 'promptpay');
  assert.strictEqual((await q.get('SELECT qty FROM order_items WHERE order_id = ?', idB)).qty, 1);
  assert.strictEqual((await q.get('SELECT sold FROM flash_sales WHERE id = ?', saleId)).sold, 3);
  flash.invalidate();
  assert.strictEqual((await shop.resolveRef('package', pkg.id)).price, pkg.price);

  // cancelling the unpaid order gives the quantity back
  await shop.cancelOrder(idB);
  assert.strictEqual((await q.get('SELECT sold FROM flash_sales WHERE id = ?', saleId)).sold, 2);
  flash.invalidate();
  assert.strictEqual((await shop.resolveRef('package', pkg.id)).price, salePrice);

  // checkout refuses when the price is not what the cart showed
  await assert.rejects(shop.createOrder(b, [{ refType: 'package', refId: pkg.id, target: 'uid2' }], 'wallet', { expectTotal: pkg.price }), /ราคาเปลี่ยน/);
  await q.run('UPDATE flash_sales SET active = 0 WHERE id = ?', saleId);
  flash.invalidate();
});

test('member tiers and points: tier discount, earn on payment, spend, return on cancel, adjust on refund', async () => {
  const members = require('../src/lib/members');
  const { tx } = require('../src/db');
  assert.strictEqual(members.tierOf(0).name, 'Member');
  assert.strictEqual(members.tierOf(200000).name, 'Silver');
  assert.strictEqual(members.tierOf(1500000).name, 'Gold');
  assert.strictEqual(members.tierOf(0).next.name, 'Silver');

  const id = await newUser('points', 10000000, 200000); // Silver = 2%
  const p = await q.get("SELECT * FROM products WHERE delivery = 'manual' AND target_label IS NOT NULL ORDER BY id LIMIT 1");
  const line = (qty = 1) => [{ refType: 'product', refId: p.id, target: 'player', qty }];

  const o1 = await orderRow(await shop.createOrder(id, line(3), 'wallet'));
  assert.strictEqual(o1.tier_name, 'Silver');
  assert.strictEqual(o1.tier_discount, Math.round(p.price * 3 * 0.02));
  assert.strictEqual(o1.total, p.price * 3 - o1.tier_discount);
  assert.strictEqual(o1.points_earned, Math.floor(o1.total / 1000)); // 1 point per ฿10
  let u = await userRow(id);
  assert.strictEqual(u.points, o1.points_earned);
  assert.strictEqual(u.spent, 200000 + o1.total);

  await tx(() => members.addPoints(id, 500, 'adjust', null, 'test'));
  const pointsBefore = (await userRow(id)).points;
  const o2 = await orderRow(await shop.createOrder(id, line(), 'promptpay', { usePoints: true }));
  assert.ok(o2.points_used > 0);
  assert.strictEqual(o2.points_discount, o2.points_used * 10);
  assert.ok(o2.points_discount <= Math.floor((o2.subtotal - o2.tier_discount) / 2)); // at most 50%
  assert.strictEqual(o2.total, o2.subtotal - o2.tier_discount - o2.points_discount);
  assert.strictEqual((await userRow(id)).points, pointsBefore - o2.points_used);
  await shop.cancelOrder(o2.id);
  assert.strictEqual((await userRow(id)).points, pointsBefore);

  const o3 = await orderRow(await shop.createOrder(id, line(), 'wallet', { usePoints: true }));
  u = await userRow(id);
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', o3.id);
  assert.strictEqual(await shop.refundItem(it.id, 'test'), o3.total);
  const after = await userRow(id);
  assert.strictEqual(after.points, u.points + o3.points_used - o3.points_earned);
  assert.strictEqual(after.spent, u.spent - o3.total);
  assert.ok(await q.get("SELECT id FROM points_tx WHERE user_id = ? AND kind = 'earn'", id));
});

test('gift codes: credit the wallet once per customer, with use limits, expiry and encrypted storage', async () => {
  const gifts = require('../src/lib/gifts');
  const [code] = await gifts.create({ amount: 5000, batch: 'test' });
  assert.match(code, /^GT-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const row = await q.get("SELECT * FROM gift_codes WHERE batch = 'test'");
  assert.ok(!row.code_enc.includes(code) && !row.code_hash.includes(code));
  assert.strictEqual(decrypt(row.code_enc), code);

  const a = await newUser('giftA');
  const b = await newUser('giftB');
  assert.strictEqual(await gifts.redeem(a, code.toLowerCase().replace(/-/g, ' ')), 5000); // case and dashes don't matter
  assert.strictEqual((await userRow(a)).balance, 5000);
  await assert.rejects(gifts.redeem(b, code), /ใช้ครบแล้ว/);
  await assert.rejects(gifts.redeem(a, 'GT-AAAA-BBBB-CCCC'), /ไม่พบโค้ด/);

  await gifts.create({ amount: 2000, maxUses: 5, custom: 'party-2026' });
  await assert.rejects(gifts.create({ amount: 2000, custom: 'PARTY-2026' }), /มีโค้ดนี้อยู่แล้ว/);
  await gifts.redeem(a, 'PARTY-2026');
  await assert.rejects(gifts.redeem(a, 'party2026'), /ใช้โค้ดนี้ไปแล้ว/);
  await gifts.redeem(b, 'Party 2026');
  assert.strictEqual((await q.get("SELECT uses FROM gift_codes WHERE batch = '' AND amount = 2000")).uses, 2);

  const [old] = await gifts.create({ amount: 1000, expiresAt: '2020-01-01' });
  await assert.rejects(gifts.redeem(a, old), /หมดอายุ/);
  const [off] = await gifts.create({ amount: 1000 });
  await q.run('UPDATE gift_codes SET active = 0 WHERE amount = 1000 AND expires_at IS NULL');
  await assert.rejects(gifts.redeem(a, off), /ปิดใช้งาน/);
  assert.strictEqual((await userRow(a)).balance, 7000);
  assert.strictEqual((await q.get("SELECT COUNT(*) AS n FROM wallet_tx WHERE user_id = ? AND kind = 'gift'", a)).n, 2);
  await assert.rejects(gifts.create({ amount: 0 }), /มูลค่า/);
});

test('saved UIDs: remembered per game from orders, no duplicates, newest first, at most 8', async () => {
  const saved = require('../src/lib/saved');
  const id = await newUser('uids', 10000000);
  const pkg = await q.get("SELECT p.*, g.id AS gid FROM packages p JOIN games g ON g.id = p.game_id WHERE g.needs_server = 0 ORDER BY p.id LIMIT 1");
  const other = await q.get('SELECT id FROM packages WHERE game_id = ? AND id <> ? LIMIT 1', pkg.gid, pkg.id);
  const buy = (target, refId = pkg.id) => shop.createOrder(id, [{ refType: 'package', refId, target }], 'promptpay');
  await buy('111');
  await buy('222', other.id); // another package of the same game shares the list
  await buy('111');
  let list = (await saved.forUser(id)).get('game:' + pkg.gid);
  assert.deepStrictEqual(list.map((r) => r.target), ['111', '222']);
  for (let i = 0; i < 9; i++) await buy('9' + i);
  list = (await saved.forUser(id)).get('game:' + pkg.gid);
  assert.strictEqual(list.length, 8);
  assert.strictEqual(list[0].target, '98');
  assert.ok(!list.some((r) => r.target === '111'));
  const named = await saved.listWithNames(id);
  assert.ok(named.every((r) => r.name && r.name !== '(ลบแล้ว)'));
  // a code product needs no UID, so nothing is saved for it
  const before = (await q.get('SELECT COUNT(*) AS n FROM saved_targets WHERE user_id = ?', id)).n;
  await shop.createOrder(id, [{ refType: 'product', refId: (await codeProduct()).id }], 'promptpay');
  assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM saved_targets WHERE user_id = ?', id)).n, before);
});

test('problem reports: one open report per order, replies change status, text is encrypted', async () => {
  const tickets = require('../src/lib/tickets');
  const id = await newUser('tk', 10000000);
  const stranger = await newUser('tk-other');
  const orderId = await shop.createOrder(id, [{ refType: 'product', refId: (await codeProduct()).id }], 'wallet');
  await assert.rejects(tickets.create(stranger, { orderId, topic: 'code', body: 'x' }), /ไม่พบคำสั่งซื้อ/);
  await assert.rejects(tickets.create(id, { orderId, topic: 'nope', body: 'x' }), /หัวข้อ/);
  await assert.rejects(tickets.create(id, { orderId, topic: 'code', body: '   ' }), /รายละเอียด/);

  const t = await tickets.create(id, { orderId, topic: 'code', body: 'โค้ดใช้ไม่ได้ รหัสผ่าน secret123' });
  await assert.rejects(tickets.create(id, { orderId, topic: 'code', body: 'อีกเรื่อง' }), /แจ้งไว้แล้ว/);
  const raw = await q.get('SELECT body_enc FROM ticket_messages WHERE ticket_id = ?', t);
  assert.ok(!raw.body_enc.includes('secret123'));
  assert.strictEqual((await q.get('SELECT status FROM tickets WHERE id = ?', t)).status, 'open');

  await assert.rejects(tickets.reply(t, 'user', stranger, 'แทรก'), /ไม่พบ/);
  await tickets.reply(t, 'admin', 1, 'ส่งโค้ดใหม่ให้แล้ว');
  let row = await q.get('SELECT * FROM tickets WHERE id = ?', t);
  assert.strictEqual(row.status, 'answered');
  assert.strictEqual(row.user_unread, 1);
  await tickets.reply(t, 'user', id, 'ยังใช้ไม่ได้');
  assert.strictEqual((await q.get('SELECT status FROM tickets WHERE id = ?', t)).status, 'open');
  await tickets.reply(t, 'admin', 1, 'คืนเงินแล้ว', { close: true });
  row = await q.get('SELECT * FROM tickets WHERE id = ?', t);
  assert.strictEqual(row.status, 'closed');
  assert.ok(row.closed_at);
  assert.deepStrictEqual((await tickets.messages(t)).map((m) => m.author), ['user', 'admin', 'user', 'admin']);
  // closed → a new report for the same order is allowed again; too many open ones are not
  await tickets.create(id, { orderId, topic: 'other', body: 'ขอบคุณ' });
  for (let i = 0; i < tickets.MAX_OPEN - 1; i++) await tickets.create(id, { topic: 'other', body: 'สอบถาม ' + i });
  await assert.rejects(tickets.create(id, { topic: 'other', body: 'เกิน' }), /ยังไม่ปิด/);
});

test('expired codes are never sold; delivered items can be refunded; unpaid items cannot be marked sent', async () => {
  const { encrypt } = require('../src/lib/crypto');
  const pid = await q.insert("INSERT INTO products(kind, title, short, price, delivery) VALUES ('card', 'Expiry test', 'EX', 1000, 'code')");
  await q.run("INSERT INTO codes(product_id, code_enc, expires_on) VALUES (?,?, '2020-01-01')", pid, encrypt('EXP-OLD'));
  await q.run("INSERT INTO codes(product_id, code_enc, expires_on) VALUES (?,?, '2099-12-31')", pid, encrypt('EXP-LATE'));
  await q.run("INSERT INTO codes(product_id, code_enc, expires_on) VALUES (?,?, '2098-01-01')", pid, encrypt('EXP-SOON'));
  assert.strictEqual(await shop.availableCodes(pid), 2, 'expired code is not stock');
  const u = await newUser('expiry', 10000);
  const oid = await shop.createOrder(u, [{ refType: 'product', refId: pid, qty: 1 }], 'wallet');
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', oid);
  assert.strictEqual(decrypt(it.delivered_enc), 'EXP-SOON', 'soonest-expiring code goes first');
  await shop.createOrder(u, [{ refType: 'product', refId: pid, qty: 1 }], 'wallet');
  await assert.rejects(shop.createOrder(u, [{ refType: 'product', refId: pid, qty: 1 }], 'wallet'), /หมด|เหลือแค่/);
  assert.strictEqual((await q.get("SELECT status FROM codes WHERE product_id = ? AND expires_on = '2020-01-01'", pid)).status, 'available');

  // customer says the delivered code doesn't work → refund it
  const before = await userRow(u);
  const amount = await shop.refundItem(it.id, 'โค้ดใช้ไม่ได้');
  assert.strictEqual(amount, 1000);
  const after = await userRow(u);
  assert.strictEqual(after.balance, before.balance + 1000);
  assert.strictEqual(after.spent, before.spent - 1000);
  const it2 = await q.get('SELECT * FROM order_items WHERE id = ?', it.id);
  assert.strictEqual(it2.status, 'cancelled');
  assert.match(decrypt(it2.delivered_enc), /EXP-SOON/);
  assert.strictEqual((await q.get("SELECT status FROM codes WHERE product_id = ? AND expires_on = '2098-01-01'", pid)).status, 'sold', 'handed-out code is not resold');
  assert.strictEqual((await orderRow(oid)).status, 'refunded');
  await assert.rejects(shop.refundItem(it.id), /คืนเงินไปแล้ว/);

  // a delivered game ID that is refunded is hidden, not put back on sale
  const l = await q.get("SELECT * FROM listings WHERE status = 'active' ORDER BY id LIMIT 1");
  const lo = await shop.createOrder(await newUser('expiry-l', l.price), [{ refType: 'listing', refId: l.id }], 'wallet');
  await shop.refundItem((await q.get('SELECT id FROM order_items WHERE order_id = ?', lo)).id, 'ไอดีถูกดึง');
  assert.strictEqual((await q.get('SELECT status FROM listings WHERE id = ?', l.id)).status, 'hidden');
  await q.run("UPDATE listings SET status = 'active' WHERE id = ?", l.id); // other tests use it

  // not paid yet → can't be marked as sent
  const pk = await q.get("SELECT p.id FROM packages p JOIN games g ON g.id = p.game_id WHERE g.needs_server = 0 LIMIT 1");
  const unpaid = await shop.createOrder(u, [{ refType: 'package', refId: pk.id, qty: 1, target: '1' }], 'promptpay');
  const ui = await q.get('SELECT id FROM order_items WHERE order_id = ?', unpaid);
  await assert.rejects(shop.setItemStatus(ui.id, 'delivered', 'x'), /ยังไม่ได้ชำระเงิน/);
});

test('lucky wheel: costs points, free daily spin after a purchase, prizes paid out, personal coupon, daily limit', async () => {
  const wheel = require('../src/lib/wheel');
  const keep = (await q.all('SELECT id, active FROM wheel_prizes'));
  assert.ok(keep.length >= 2, 'starter prizes are seeded');
  const only = async (kind) => {
    const id = await q.insert('INSERT INTO wheel_prizes(label, kind, value, cap, weight, sort) VALUES (?,?,?,?,1,99)', 'T-' + kind,
      kind, kind === 'wallet' ? 700 : kind === 'points' ? 40 : kind === 'coupon' ? 10 : 0, kind === 'coupon' ? 5000 : null);
    await q.run('UPDATE wheel_prizes SET weight = CASE WHEN id = ? THEN 1 ELSE 0 END', id);
    return id;
  };
  const cost = wheel.config().cost;
  try {
    await setSetting('wheel_enabled', '0');
    const u = await newUser('wheel', 0, 0);
    await q.run('UPDATE users SET points = ? WHERE id = ?', cost * 3, u);
    await assert.rejects(wheel.spin(u), /ปิดอยู่/);
    await setSetting('wheel_enabled', '1');

    // no purchase yet → no free spin, pays points; wins points
    let st = await wheel.status(u);
    assert.strictEqual(st.freeLeft, 0);
    assert.ok(st.freeLocked);
    const ptsPrize = await only('points');
    let r = await wheel.spin(u);
    assert.strictEqual(r.prize.id, ptsPrize);
    assert.strictEqual(r.free, false);
    assert.strictEqual((await userRow(u)).points, cost * 3 - cost + 40);
    assert.strictEqual(r.index, (await wheel.prizes()).findIndex((p) => p.id === ptsPrize));

    // after buying something: one free spin a day; wins wallet credit
    await q.run('UPDATE users SET spent = 10000 WHERE id = ?', u);
    await only('wallet');
    r = await wheel.spin(u);
    assert.strictEqual(r.free, true);
    assert.strictEqual((await userRow(u)).balance, 700);
    assert.strictEqual((await userRow(u)).points, cost * 2 + 40, 'free spin costs nothing');
    assert.strictEqual((await wheel.status(u)).freeLeft, 0);

    // coupon prize: personal, single use, works only for the winner
    await only('coupon');
    r = await wheel.spin(u);
    assert.match(r.coupon, /^SPIN-[A-Z0-9]{6}$/);
    const mine = await shop.couponDiscount(r.coupon, 100000, u);
    assert.strictEqual(mine.discount, 5000, '10% capped at ฿50');
    const other = await shop.couponDiscount(r.coupon, 100000, await newUser('wheel-other'));
    assert.ok(other.error);
    assert.ok(!(await q.get('SELECT 1 AS x FROM coupons WHERE code = ? AND user_id IS NULL', r.coupon)));

    // stock: a prize that ran out is never drawn
    const none = await only('none');
    await q.run('UPDATE wheel_prizes SET stock = 0 WHERE id = ?', none);
    await assert.rejects(wheel.spin(u), /ยังไม่มีรางวัล/);
    await q.run('UPDATE wheel_prizes SET stock = NULL WHERE id = ?', none);

    // not enough points, then daily limit
    await q.run('UPDATE users SET points = ? WHERE id = ?', cost - 1, u);
    await assert.rejects(wheel.spin(u), /แต้มไม่พอ/);
    await q.run('UPDATE users SET points = 100000 WHERE id = ?', u);
    await setSetting('wheel_max_per_day', '4');
    await wheel.spin(u);
    await assert.rejects(wheel.spin(u), /หมุนครบ 4 ครั้ง/);
    assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM wheel_spins WHERE user_id = ?', u)).n, 4);
    assert.ok((await wheel.recentWinners()).some((w) => w.label === 'T-wallet' && /\*\*\*/.test(w.who)));
  } finally {
    await setSetting('wheel_max_per_day', '10');
    await q.run("DELETE FROM wheel_prizes WHERE label LIKE 'T-%'");
    for (const p of keep) await q.run('UPDATE wheel_prizes SET weight = 10, active = ? WHERE id = ?', p.active, p.id);
  }
});

test('bell notifications: paid, delivered later, item status, refund, top-up, reply, expiry; none for instant wallet buys', async () => {
  const notify = require('../src/lib/notify');
  const { encrypt } = require('../src/lib/crypto');
  const tickets = require('../src/lib/tickets');
  const u = await customer();
  const admin = await q.get("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  const since = (await q.get('SELECT COALESCE(MAX(id),0) AS m FROM notifications')).m;
  const mine = async () => q.all('SELECT * FROM notifications WHERE user_id = ? AND id > ? ORDER BY id', u.id, since);
  await q.run('UPDATE users SET balance = balance + 100000 WHERE id = ?', u.id);

  const pid = await q.insert("INSERT INTO products(kind, title, short, price, delivery) VALUES ('card', 'บัตรทดสอบแจ้งเตือน', 'BT', 5000, 'code')");
  // instant wallet purchase: customer sees it on screen, no bell
  for (const c of ['FIRST-CODE', 'SECOND-CODE']) await q.run('INSERT INTO codes(product_id, code_enc) VALUES (?, ?)', pid, encrypt(c));
  await shop.createOrder(u.id, [{ refType: 'product', refId: pid, qty: 1 }], 'wallet');
  assert.strictEqual((await mine()).length, 0);

  // out of stock: PromptPay approved → "paid" note; codes added later → "delivered" note (without the code itself)
  const oid = await shop.createOrder(u.id, [{ refType: 'product', refId: pid, qty: 1 }], 'promptpay');
  await q.run("UPDATE codes SET status = 'sold' WHERE product_id = ?", pid); // sold out while the slip was being checked
  await shop.markPaid(oid);
  let n = await mine();
  assert.strictEqual(n.length, 1);
  assert.strictEqual(n[0].kind, 'paid');
  assert.strictEqual(n[0].link, `/orders/${oid}`);
  await q.run('INSERT INTO codes(product_id, code_enc) VALUES (?, ?)', pid, encrypt('SECRET-CODE-123'));
  await shop.fulfill(oid);
  n = await mine();
  assert.strictEqual(n.at(-1).kind, 'delivered');
  assert.match(n.at(-1).text, /บัตรทดสอบแจ้งเตือน/);
  assert.ok(!n.some((x) => x.text.includes('SECRET-CODE-123')));
  await shop.fulfill(oid); // nothing new to send → no extra note
  assert.strictEqual((await mine()).length, n.length);

  // manual item: delivered / failed by admin; refund
  const pkg = await q.get('SELECT * FROM packages LIMIT 1');
  const mid = await shop.createOrder(u.id, [{ refType: 'package', refId: pkg.id, target: '555' }], 'wallet');
  const it = await q.get('SELECT * FROM order_items WHERE order_id = ?', mid);
  await shop.setItemStatus(it.id, 'failed', 'UID ผิด');
  await shop.setItemStatus(it.id, 'delivered', 'เติมแล้ว');
  await shop.refundItem(it.id, 'ทดสอบ');
  assert.deepStrictEqual((await mine()).slice(-3).map((x) => x.kind), ['problem', 'delivered', 'refund']);

  // wallet top-up approved / rejected
  const t1 = await shop.createTopup(u.id, 10000);
  await shop.approveTopup(t1);
  const t2 = await shop.createTopup(u.id, 10000);
  await shop.rejectTopup(t2, 'ยอดไม่ตรง');
  assert.deepStrictEqual((await mine()).slice(-2).map((x) => x.kind), ['topup', 'topup_rejected']);

  // shop replies to a report; the customer's own message makes no note
  const tk = await tickets.create(u.id, { topic: 'other', body: 'สอบถามครับ' });
  const before = (await mine()).length;
  await tickets.reply(tk, 'user', u.id, 'เพิ่มเติมครับ');
  assert.strictEqual((await mine()).length, before);
  await tickets.reply(tk, 'admin', admin.id, 'ได้ครับ', { close: true });
  assert.strictEqual((await mine()).at(-1).link, `/support/${tk}`);

  // unpaid PromptPay order expires
  await q.run('INSERT INTO codes(product_id, code_enc) VALUES (?, ?)', pid, encrypt('THIRD-CODE'));
  const eid = await shop.createOrder(u.id, [{ refType: 'product', refId: pid, qty: 1 }], 'promptpay');
  await q.run("UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = ?", eid);
  await shop.expireOrders();
  assert.strictEqual((await mine()).at(-1).kind, 'cancelled');

  // all read at once
  assert.ok(await notify.markAllRead(u.id) >= 9);
  assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', u.id)).n, 0);
  await q.run('UPDATE products SET active = 0 WHERE id = ?', pid);
});

test('game ID filter: rank/skins/heroes read from highlights, filters and sorting; suggestions: best sellers and bought together', async () => {
  const L = require('../src/lib/listings');
  const R = require('../src/lib/recommend');
  // highlights → filter values
  assert.deepStrictEqual(L.facets([['ฮีโร่', '112 ตัว'], ['สกิน', '1,056 ชุด'], ['แรงก์สูงสุด', 'Conqueror'], ['ผูกกับ', 'Garena']]), { rank: 'Conqueror', skins: 1056, heroes: 112 });
  assert.deepStrictEqual(L.facets([['เอเจนต์', 'ครบ'], ['Skin', 'ไม่มี']]), { rank: '', skins: null, heroes: null });
  // demo IDs got their values when the shop started (backfill)
  assert.strictEqual((await q.get("SELECT rank_name FROM listings WHERE title LIKE '%ROV ฮีโร่ครบ%'")).rank_name, 'Conqueror');

  // a game of our own so other tests' IDs don't get in the way
  const gid = await q.insert("INSERT INTO games(slug, name, short, unit) VALUES ('filtertest', 'เกมทดสอบตัวกรอง', 'FT', 'เพชร')");
  const mk = async (title, price, specs) => {
    const id = await q.insert("INSERT INTO listings(game_id, title, price, specs, status) VALUES (?,?,?,?, 'active')", gid, title, price * 100, JSON.stringify(specs));
    await L.saveFacets(id, specs);
    return id;
  };
  const a = await mk('ไอดี A', 300, [['แรงก์', 'Gold'], ['สกิน', '50'], ['ฮีโร่', '40']]);
  const b = await mk('ไอดี B สกินหายาก', 1500, [['แรงก์', 'Diamond'], ['สกิน', '200'], ['ฮีโร่', '90']]);
  const c = await mk('ไอดี C', 6000, [['แรงก์', 'Diamond'], ['สกิน', '120']]);
  const games = await q.all('SELECT * FROM games');
  const find = async (query) => (await L.search(L.parseFilter({ g: 'filtertest', ...query }, games))).map((l) => l.id);
  assert.deepStrictEqual(await find({}), [c, b, a]);
  assert.deepStrictEqual(await find({ rank: 'Diamond' }), [c, b]);
  assert.deepStrictEqual(await find({ price: '1000-2000' }), [b]);
  assert.deepStrictEqual(await find({ price: '5000-0' }), [c]);
  assert.deepStrictEqual(await find({ skins: '100', sort: 'cheap' }), [b, c]);
  assert.deepStrictEqual(await find({ heroes: '50' }), [b]); // C has no hero count → not shown when asking for heroes
  assert.deepStrictEqual(await find({ sort: 'skins' }), [b, c, a]);
  assert.deepStrictEqual(await find({ w: 'หายาก' }), [b]);
  assert.deepStrictEqual(await find({ w: '100%' }), []); // % is a letter here, not "anything"
  assert.deepStrictEqual(await find({ price: 'bogus', skins: '-5', sort: 'x' }), [c, b, a]); // junk is ignored
  const opt = await L.options(gid);
  assert.deepStrictEqual(opt.ranks.map((r) => [r.rank_name, r.n]), [['Diamond', 2], ['Gold', 1]]);
  assert.ok(opt.games.some((g) => g.slug === 'filtertest' && g.n === 3));
  await q.run("UPDATE listings SET status = 'hidden' WHERE game_id = ?", gid);
  await q.run('UPDATE games SET active = 0 WHERE id = ?', gid);

  // suggestions: two customers bought product X together with package Y; a third bought only X
  const pid = await q.insert("INSERT INTO products(kind, title, short, price, delivery) VALUES ('item', 'ของแนะนำ X', 'X', 1000, 'manual')");
  const pkg = await q.get('SELECT p.id FROM packages p JOIN games g ON g.id = p.game_id WHERE g.active = 1 AND p.active = 1 ORDER BY p.id DESC LIMIT 1');
  const bcrypt = require('bcryptjs');
  const buyers = [];
  for (const n of [1, 2, 3]) {
    const uid = await q.insert("INSERT INTO users(email, name, password_hash, balance) VALUES (?, ?, ?, 1000000)", `rec${n}@test.local`, 'ผู้ซื้อ' + n, bcrypt.hashSync('x', 4));
    buyers.push(uid);
    await shop.createOrder(uid, [{ refType: 'product', refId: pid, qty: 1 }], 'wallet');
    if (n < 3) await shop.createOrder(uid, [{ refType: 'package', refId: pkg.id, target: '777' }], 'wallet');
  }
  const also = await R.alsoBought([{ refType: 'product', refId: pid }], { userId: buyers[2], limit: 4 });
  assert.strictEqual(also[0].refType, 'package');
  assert.strictEqual(also[0].refId, pkg.id);
  assert.strictEqual(also[0].why, 'also');
  assert.ok(!also.some((x) => x.refType === 'product' && x.refId === pid)); // never suggests what's already there
  assert.ok(also.length === 4 && also.slice(1).every((x) => x.why === 'best')); // filled up with best sellers
  // listings are never suggested; product X can go in the cart straight away, a package needs a UID first
  const best = await R.topSellers({ limit: 20 });
  assert.ok(best.every((x) => x.refType !== 'listing'));
  const x = (await R.cards([{ ref_type: 'product', ref_id: pid, n: 3 }]))[0];
  assert.ok(x.addable);
  assert.ok(!(await R.cards([{ ref_type: 'package', ref_id: pkg.id, n: 2 }]))[0].addable);
  // switched off or sold out → not suggested
  await q.run('UPDATE products SET active = 0 WHERE id = ?', pid);
  assert.deepStrictEqual(await R.cards([{ ref_type: 'product', ref_id: pid, n: 3 }]), []);
});

test('HTTP: pages render, login works, admin is protected', async () => {
  await setSetting('promptpay_id', '0812345678');
  const app = require('../src/server');
  await app.ready;
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of ['/', '/?cat=stream', '/?cat=item', '/?cat=card', '/?game=genshin', '/login', '/register', '/how-to-buy', '/search?q=net', '/reviews', '/reviews?kind=stream&star=5', '/?cat=stream', '/?cat=id&g=rov&rank=Conqueror&price=1000-5000&skins=10&heroes=5&w=%25&sort=skins', '/?cat=id&g=nope&price=x&sort=x', `/listing/${(await q.get('SELECT id FROM listings LIMIT 1')).id}`]) {
      const r = await fetch(base + p);
      assert.strictEqual(r.status, 200, p);
    }
    assert.strictEqual((await fetch(base + '/admin', { redirect: 'manual' })).status, 302);

    // sign in as admin through the real form (CSRF + session cookie)
    const jar = {};
    const req = async (p, opts = {}) => {
      const r = await fetch(base + p, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
      return r;
    };
    const html = await (await req('/login')).text();
    const csrf = /name="_csrf" value="([^"]+)"/.exec(html)[1];
    const bad = await req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: 'x', email: 'a', password: 'b' }) });
    assert.strictEqual(bad.status, 403);
    const ok = await req('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, email: 'admin@test.local', password: 'admin-test-pass', remember: 'on' }) });
    assert.strictEqual(ok.status, 302);
    assert.strictEqual(ok.headers.get('location'), '/admin');
    for (const p of ['/admin/wheel', '/wheel', '/admin/flash', '/admin/banners', '/admin/gifts', '/admin/members', '/admin/gifts?batch=test', '/account', '/admin', '/admin/orders', '/admin/orders?f=all', '/admin/topups', '/admin/codes', `/admin/codes?p=${(await codeProduct()).id}`, '/admin/listings', '/admin/listings/new', '/admin/catalog', '/admin/coupons', '/admin/users', '/admin/settings', '/admin/reports', '/admin/reports?range=30d', '/admin/reports?range=lastmonth', '/admin/reports?from=2026-01-01&to=2026-12-31', '/admin/reviews', '/admin/reviews?f=all', '/orders', '/wallet', '/cart', '/account']) {
      const r = await req(p);
      assert.strictEqual(r.status, 200, p);
    }
    // bell: number on every page, page lists them and clears the number
    {
      const me = await q.get("SELECT id FROM users WHERE email = 'admin@test.local'");
      await require('../src/lib/notify').add(me.id, 'reply', 'ทดสอบกระดิ่ง <b>', '/support');
      assert.match(await (await req('/wallet')).text(), /การแจ้งเตือน ยังไม่อ่าน 1 รายการ/);
      const page = await (await req('/notifications')).text();
      assert.ok(page.includes('ทดสอบกระดิ่ง &lt;b&gt;'));
      assert.ok(!(await (await req('/wallet')).text()).includes('ยังไม่อ่าน'));
      assert.strictEqual((await fetch(base + '/notifications', { redirect: 'manual' })).status, 302);
    }
    // lucky wheel over HTTP: JSON answer for the page script, errors as JSON too
    {
      await setSetting('wheel_enabled', '1');
      const page = await (await req('/wheel')).text();
      assert.match(page, /data-wheel-form/);
      const t = /name="_csrf" value="([^"]+)"/.exec(page)[1];
      const spinReq = () => req('/wheel/spin', { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: t }) });
      await q.run("UPDATE users SET points = 0, spent = 0 WHERE email = 'admin@test.local'");
      const noPts = await spinReq();
      assert.strictEqual(noPts.status, 400);
      assert.match((await noPts.json()).error, /แต้มไม่พอ/);
      await q.run("UPDATE users SET points = 1000 WHERE email = 'admin@test.local'");
      const okSpin = await spinReq();
      assert.strictEqual(okSpin.status, 200);
      const d = await okSpin.json();
      assert.ok(Number.isInteger(d.index) && d.message);
      assert.strictEqual((await req('/admin/wheel')).status, 200);
    }
    const csv = await req('/admin/reports.csv?range=30d');
    assert.strictEqual(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(await csv.text(), /ยอดขาย/);
    // adding codes from the admin page delivers them to a paid order that was waiting for stock
    {
      const { encrypt } = require('../src/lib/crypto');
      const pid = await q.insert("INSERT INTO products(kind, title, short, price, delivery) VALUES ('card', 'Restock test', 'RS', 1000, 'code')");
      await q.run('INSERT INTO codes(product_id, code_enc) VALUES (?,?)', pid, encrypt('RS-FIRST'));
      const waitingId = await shop.createOrder(await newUser('restock-a'), [{ refType: 'product', refId: pid, qty: 1 }], 'promptpay');
      await shop.createOrder(await newUser('restock-b', 5000), [{ refType: 'product', refId: pid, qty: 1 }], 'wallet');
      await shop.markPaid(waitingId);
      assert.strictEqual((await orderRow(waitingId)).status, 'paid');
      const codesPage = await (await req(`/admin/codes?p=${pid}`)).text();
      const t = /name="_csrf" value="([^"]+)"/.exec(codesPage)[1];
      const add = await req('/admin/codes', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: t, product_id: pid, codes: ['RS-NEW-1', 'RS-NEW-2', 'RS-FIRST'].join('\n'), expires_on: '' }) });
      assert.strictEqual(add.status, 302);
      assert.strictEqual(add.headers.get('location'), `/admin/codes?p=${pid}`);
      assert.strictEqual((await orderRow(waitingId)).status, 'completed');
      assert.strictEqual((await q.get("SELECT COUNT(*) AS n FROM codes WHERE product_id = ? AND status = 'available'", pid)).n, 1);
    }
    const anyOrder = (await q.get('SELECT id FROM orders LIMIT 1')).id;
    assert.strictEqual((await req(`/admin/orders/${anyOrder}`)).status, 200);

    // ---- picture uploads (Supabase Storage when configured, otherwise local disk) ----
    const storage = require('../src/lib/storage');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const form = (fields, files = {}) => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      for (const [k, list] of Object.entries(files)) for (const [buf, type, name] of list) fd.append(k, new Blob([buf], { type }), name);
      return fd;
    };
    const csrfOf = async (p) => /name="_csrf" value="([^"]+)"/.exec(await (await req(p)).text())[1];
    const fetchImage = async (p) => {
      const r = await req(p);
      if (r.status !== 302) return r;
      return fetch(r.headers.get('location')); // public pictures redirect to the storage CDN
    };

    // game ID photos
    const token = await csrfOf('/admin/listings/new');
    const game = (await q.get('SELECT id FROM games LIMIT 1')).id;
    let r = await req('/admin/listings/new', { method: 'POST', body: form({ _csrf: token, game_id: game, title: 'Upload test ID', price: '100', status: 'draft' }, { images: [[png, 'image/png', 'a.png'], [png, 'image/png', 'b.png']] }) });
    assert.strictEqual(r.status, 302);
    const listing = await q.get("SELECT * FROM listings WHERE title = 'Upload test ID'");
    const imgs = JSON.parse(listing.images);
    assert.strictEqual(imgs.length, 2);
    r = await fetchImage(imgs[0]);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), png);
    // remove one photo: it disappears from the listing and from storage
    r = await req(`/admin/listings/${listing.id}`, { method: 'POST', body: form({ _csrf: token, game_id: game, title: 'Upload test ID', price: '100', status: 'draft', remove_image: imgs[0] }) });
    assert.strictEqual(r.status, 302);
    assert.deepStrictEqual(JSON.parse((await q.get('SELECT images FROM listings WHERE id = ?', listing.id)).images), [imgs[1]]);
    assert.strictEqual(await storage.exists('listings', imgs[0].split('/').pop()), false);
    assert.strictEqual(await storage.exists('listings', imgs[1].split('/').pop()), true);
    // multipart forms are CSRF-checked too, and nothing gets stored
    r = await req('/admin/listings/new', { method: 'POST', body: form({ _csrf: 'nope', game_id: game, title: 'CSRF ID', price: '100' }, { images: [[png, 'image/png', 'c.png']] }) });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(await q.get("SELECT id FROM listings WHERE title = 'CSRF ID'"), undefined);

    // payment slip for a wallet top-up: stored privately, only admins can open it
    r = await req('/wallet/topup', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: token, amount: '100' }) });
    const topupUrl = r.headers.get('location');
    // a text file pretending to be a picture is refused
    r = await req(topupUrl + '/slip', { method: 'POST', body: form({ _csrf: token }, { slip: [[Buffer.from('hello'), 'image/png', 'x.png']] }) });
    assert.strictEqual(r.status, 302);
    const topupId = Number(topupUrl.split('/').pop());
    assert.strictEqual((await q.get('SELECT slip_path FROM topups WHERE id = ?', topupId)).slip_path, null);
    r = await req(topupUrl + '/slip', { method: 'POST', body: form({ _csrf: token }, { slip: [[png, 'image/png', 'slip.png']] }) });
    assert.strictEqual(r.status, 302);
    const t = await q.get('SELECT * FROM topups WHERE id = ?', topupId);
    assert.strictEqual(t.status, 'verifying');
    assert.match(t.slip_path, storage.FILE_RE);
    r = await req(`/admin/slips/${t.slip_path}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), png);
    assert.strictEqual((await fetch(`${base}/admin/slips/${t.slip_path}`, { redirect: 'manual' })).status, 302); // not signed in
    assert.strictEqual((await req('/admin/slips/../../.env')).status, 404);

    // ---- promotions through the admin pages ----
    const post = (p, fields) => req(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: token, ...fields }) });
    r = await post('/admin/announce', { text: 'ประกาศทดสอบ ลดทั้งร้าน', link: '/#flash', on: '1' });
    assert.strictEqual(r.status, 302);
    assert.match(await (await req('/')).text(), /ประกาศทดสอบ ลดทั้งร้าน/);
    r = await post('/admin/announce', { text: 'ลิงก์อันตราย', link: 'javascript:alert(1)', on: '1' });
    assert.strictEqual(r.status, 302);
    assert.doesNotMatch(await (await req('/')).text(), /javascript:alert/);

    r = await req('/admin/banners/new', { method: 'POST', body: form({ _csrf: token, title: 'แบนเนอร์ทดสอบ', subtitle: 'ซับ', link: '/#flash', style: 'dark', active: '1', sort: '1' }, { image: [[png, 'image/png', 'b.png']] }) });
    assert.strictEqual(r.status, 302);
    const banner = await q.get("SELECT * FROM banners WHERE title = 'แบนเนอร์ทดสอบ'");
    assert.match(banner.image, storage.FILE_RE);
    let home = await (await req('/')).text();
    assert.match(home, /แบนเนอร์ทดสอบ/);
    assert.strictEqual((await fetchImage(`/uploads/banners/${banner.image}`)).status, 200);
    assert.strictEqual((await req(`/admin/banners?edit=${banner.id}`)).status, 200);
    r = await post(`/admin/banners/${banner.id}/delete`, {});
    assert.strictEqual(await storage.exists('banners', banner.image), false);

    const prod = await q.get("SELECT * FROM products WHERE delivery = 'code' AND active = 1 ORDER BY id DESC LIMIT 1");
    r = await post('/admin/flash', { item: `product:${prod.id}`, sale_price: String(prod.price / 100 - 1), starts_at: '2020-01-01T00:00', ends_at: '2099-01-01T00:00', qty_limit: '5' });
    assert.strictEqual(r.status, 302);
    home = await (await req('/')).text();
    assert.match(home, /id="flash"/);
    assert.match(home, /data-countdown=/);
    r = await post('/admin/flash', { item: `product:${prod.id}`, sale_price: String(prod.price / 100 + 1), starts_at: '2020-01-01T00:00', ends_at: '2099-01-01T00:00' });
    assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM flash_sales WHERE ref_type = ? AND ref_id = ?', 'product', prod.id)).n, 1); // price above normal refused
    r = await post('/admin/flash', { item: `product:${prod.id}`, sale_price: String(prod.price / 100 - 2), starts_at: '2026-01-01T00:00', ends_at: '2098-01-01T00:00' });
    assert.strictEqual((await q.get('SELECT COUNT(*) AS n FROM flash_sales WHERE ref_type = ? AND ref_id = ?', 'product', prod.id)).n, 1); // overlapping sale refused
    await q.run("UPDATE flash_sales SET active = 0 WHERE ref_type = 'product' AND ref_id = ?", prod.id);
    require('../src/lib/flash').invalidate();

    // ---- mistakes in back-office forms give a message, never the "system error" page ----
    const refused = async (p, fields, msg) => {
      const x = await post(p, fields);
      assert.strictEqual(x.status, 302, p);
      const page = await (await req(x.headers.get('location'))).text();
      assert.match(page, new RegExp('class="flash error"[^>]*>[^<]*' + msg), p);
    };
    const rovId = (await q.get("SELECT id FROM games WHERE slug = 'rov'")).id;
    await refused('/admin/games', { name: 'ROV2', slug: 'rov', unit: 'คูปอง' }, 'มีเกมอื่นใช้แล้ว');
    await refused(`/admin/games/${rovId}`, { name: '', short: 'RV', unit: 'คูปอง', uid_label: 'UID', active: '1' }, 'ชื่อเกมห้ามว่าง');
    assert.strictEqual((await q.get('SELECT name FROM games WHERE id = ?', rovId)).name, 'ROV');
    await refused('/admin/packages', { game_id: 999999, label: '1', price: '1' }, 'ไม่พบเกม');
    await refused('/admin/products', { kind: 'card', title: 'Huge', price: '99999999', delivery: 'code' }, 'สูงเกินไป');
    await refused('/admin/products/999999', { kind: 'card', title: 'x', price: '1', delivery: 'code' }, 'ไม่พบสินค้า');
    await refused('/admin/settings', { shop_name: '', promptpay_id: '0812345678' }, 'ชื่อร้านห้ามว่าง');
    await refused('/admin/codes', { product_id: prod.id, codes: 'OLD-1', expires_on: '2020-01-01' }, 'ผ่านไปแล้ว');
    // coupons: wrong settings refused, toggle/delete give a message, used coupons can't be deleted
    await refused('/admin/coupons', { code: 'BADUSE', percent: '10', max_uses: '-5' }, 'จำนวนครั้ง');
    await refused('/admin/coupons', { code: 'BADUSE', percent: '10', max_uses: 'abc' }, 'จำนวนครั้ง');
    await refused('/admin/coupons', { code: 'FREE100', percent: '100' }, 'ส่วนลดต้อง');
    await refused('/admin/coupons', { code: 'OLDONE', percent: '5', expires_at: '2020-01-01' }, 'ผ่านไปแล้ว');
    assert.ok(!(await q.get("SELECT 1 AS x FROM coupons WHERE code IN ('BADUSE','FREE100','OLDONE')")));
    r = await post('/admin/coupons', { code: 'TMP10', percent: '10', max_uses: '3' });
    assert.match(await (await req(r.headers.get('location'))).text(), /บันทึกโค้ด TMP10/);
    r = await post('/admin/coupons/TMP10/toggle', {});
    assert.match(await (await req(r.headers.get('location'))).text(), /ปิดโค้ด TMP10 แล้ว/);
    r = await post('/admin/coupons/TMP10/delete', {});
    assert.match(await (await req(r.headers.get('location'))).text(), /ลบโค้ด TMP10 แล้ว/);
    await q.run("INSERT INTO coupons(code, percent, uses) VALUES ('USED5', 5, 2)");
    await refused('/admin/coupons/USED5/delete', {}, 'ลบไม่ได้');
    // cost above price: saved, with a warning
    r = await post('/admin/products', { kind: 'card', title: 'Loss card', price: '10', cost: '50', delivery: 'code' });
    assert.match(await (await req(r.headers.get('location'))).text(), /class="flash error"[^>]*>[^<]*ขาดทุน/);
    assert.ok(await q.get("SELECT id FROM products WHERE title = 'Loss card'"));
    const lf = new FormData(); lf.append('_csrf', token); lf.append('title', 'x'); lf.append('price', '1');
    const lr = await req('/admin/listings/new', { method: 'POST', body: lf });
    assert.strictEqual(lr.status, 302);
    assert.match(await (await req(lr.headers.get('location'))).text(), /เลือกเกมของไอดีนี้/);

    r = await post('/admin/gifts', { mode: 'random', amount: '20', count: '2', max_uses: '1', batch: 'http-batch' });
    assert.strictEqual(r.status, 302);
    const csvGift = await (await req('/admin/gifts.csv?batch=http-batch')).text();
    const giftCodes = csvGift.match(/GT-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/g);
    assert.strictEqual(giftCodes.length, 2);
    const balBefore = (await q.get("SELECT balance FROM users WHERE email = 'admin@test.local'")).balance;
    r = await post('/wallet/redeem', { code: giftCodes[0] });
    assert.strictEqual(r.headers.get('location'), '/wallet');
    assert.strictEqual((await q.get("SELECT balance FROM users WHERE email = 'admin@test.local'")).balance, balBefore + 2000);

    r = await post('/admin/members', { tier_name_0: 'Bronze', tier_pct_0: '0', tier_name_1: 'VIP', tier_min_1: '500', tier_pct_1: '4', points_enabled: '1', points_earn_baht: '20', points_value: '0.2', points_min_redeem: '50', points_max_percent: '30' });
    assert.strictEqual(r.status, 302);
    const members = require('../src/lib/members');
    assert.deepStrictEqual(members.tiers().map((t) => t.name), ['Bronze', 'VIP']);
    assert.strictEqual(members.pointsConfig().value, 20);
    assert.strictEqual((await req('/account')).status, 200);
    assert.strictEqual((await req('/cart')).status, 200);

    // ---- saved UID shows up on the top-up form ----
    const g = await q.get('SELECT * FROM games WHERE needs_server = 0 AND active = 1 ORDER BY sort LIMIT 1');
    const gp = await q.get('SELECT id FROM packages WHERE game_id = ? AND active = 1 LIMIT 1', g.id);
    r = await post('/buy', { ref_type: 'package', ref_id: String(gp.id), target: 'UIDTEST77', method: 'promptpay' });
    assert.strictEqual(r.status, 302);
    home = await (await req(`/?game=${g.slug}`)).text();
    assert.match(home, /value="UIDTEST77"/);
    assert.match(home, /data-fill-target="UIDTEST77"/);
    assert.match(await (await req('/account')).text(), /UIDTEST77/);

    // ---- problem report: customer side (as the admin's own account) then the back office ----
    for (const p of ['/support', '/support/new', '/admin/tickets', '/admin/tickets?f=all']) assert.strictEqual((await req(p)).status, 200, p);
    const myOrder = (await q.get("SELECT o.id FROM orders o JOIN users u ON u.id = o.user_id WHERE u.email = 'admin@test.local' ORDER BY o.id DESC LIMIT 1")).id;
    assert.strictEqual((await req(`/support/new?order=${myOrder}`)).status, 200);
    r = await req('/support/new', { method: 'POST', body: form({ _csrf: token, order_id: String(myOrder), topic: 'missing', body: 'ยังไม่ได้ของ' }, { image: [[png, 'image/png', 's.png']] }) });
    assert.strictEqual(r.status, 302);
    const tk = await q.get('SELECT * FROM tickets WHERE order_id = ?', myOrder);
    assert.strictEqual(r.headers.get('location'), `/support/${tk.id}`);
    assert.match((await req(`/support/new?order=${myOrder}`)).headers.get('location'), new RegExp(`/support/${tk.id}`)); // existing report reused
    const tkImg = (await q.get('SELECT image FROM ticket_messages WHERE ticket_id = ?', tk.id)).image;
    assert.match(tkImg, storage.FILE_RE);
    r = await req(`/support/files/${tkImg}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), png);
    assert.match(await (await req(`/support/${tk.id}`)).text(), /ยังไม่ได้ของ/);
    assert.match(await (await req('/admin/tickets')).text(), new RegExp(`/admin/tickets/${tk.id}`));
    assert.strictEqual((await req(`/admin/tickets/${tk.id}`)).status, 200);
    // the report shows on the order page and on the overview
    const orderPage = await (await req(`/admin/orders/${myOrder}`)).text();
    assert.match(orderPage, /ลูกค้าแจ้งปัญหา/);
    assert.ok(orderPage.includes(`/admin/tickets/${tk.id}`));
    assert.match(await (await req('/admin')).text(), new RegExp(`/admin/tickets/${tk.id}`));
    r = await req(`/admin/tickets/${tk.id}/reply`, { method: 'POST', body: form({ _csrf: token, body: 'กำลังเติมให้ครับ' }) });
    assert.strictEqual(r.status, 302);
    assert.strictEqual((await q.get('SELECT user_unread FROM tickets WHERE id = ?', tk.id)).user_unread, 1);
    assert.match(await (await req('/orders')).text(), /n-dot|av-dot/);
    await req(`/support/${tk.id}`);
    assert.strictEqual((await q.get('SELECT user_unread FROM tickets WHERE id = ?', tk.id)).user_unread, 0);
    r = await post(`/support/${tk.id}/close`, {});
    assert.strictEqual((await q.get('SELECT status FROM tickets WHERE id = ?', tk.id)).status, 'closed');

    // another customer can't read it or its picture
    const bcrypt = require('bcryptjs');
    await q.run("INSERT INTO users(email, name, password_hash) VALUES ('other@test.local', 'อื่น', ?)", bcrypt.hashSync('other-pass-123', 4));
    const jar2 = {};
    const req2 = async (p, opts = {}) => {
      const res2 = await fetch(base + p, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie: Object.entries(jar2).map(([k, v]) => `${k}=${v}`).join('; ') } });
      for (const c of res2.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar2[k] = v; }
      return res2;
    };
    const csrf2 = /name="_csrf" value="([^"]+)"/.exec(await (await req2('/login')).text())[1];
    r = await req2('/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf2, email: 'other@test.local', password: 'other-pass-123' }) });
    assert.strictEqual(r.status, 302);
    assert.strictEqual((await req2(`/support/${tk.id}`)).status, 302);
    assert.strictEqual((await req2(`/support/files/${tkImg}`)).status, 404);
    assert.strictEqual((await req2('/admin/tickets')).status, 403);

    // ---------- team: staff do daily work only; owner-only pages and actions refuse them ----------
    const other = await q.get("SELECT id FROM users WHERE email = 'other@test.local'");
    const me = await q.get("SELECT id FROM users WHERE email = 'admin@test.local'");
    assert.strictEqual((await req('/admin/staff')).status, 200);
    r = await post('/admin/staff', { email: 'nobody@test.local', role: 'staff' });
    assert.match(String((await req('/admin/staff').then((x) => x.text()))), /ไม่พบบัญชีอีเมลนี้/);
    await post('/admin/staff', { email: 'OTHER@test.local', role: 'staff' });
    assert.strictEqual((await q.get('SELECT role FROM users WHERE id = ?', other.id)).role, 'staff');
    // the owner can't demote themselves (the shop always keeps an owner)
    await post(`/admin/staff/${me.id}/role`, { role: 'user' });
    assert.strictEqual((await q.get('SELECT role FROM users WHERE id = ?', me.id)).role, 'admin');
    // staff: daily pages open, owner pages refused, owner menu hidden
    for (const p of ['/admin', '/admin/orders', `/admin/orders/${myOrder}`, '/admin/topups', '/admin/codes', '/admin/listings', '/admin/reviews', '/admin/tickets', '/admin/users', `/admin/users/${me.id}`]) {
      assert.strictEqual((await req2(p)).status, 200, 'staff ' + p);
    }
    for (const p of ['/admin/reports', '/admin/reports.csv', '/admin/settings', '/admin/staff', '/admin/catalog', '/admin/coupons', '/admin/flash', '/admin/gifts', '/admin/gifts.csv', '/admin/members', '/admin/wheel', '/admin/banners']) {
      assert.strictEqual((await req2(p)).status, 403, 'staff ' + p);
    }
    const staffHome = await (await req2('/admin')).text();
    assert.ok(!staffHome.includes('href="/admin/settings"') && !staffHome.includes('href="/admin/reports"'));
    assert.match(staffHome, /พนักงาน/);
    const t2 = /name="_csrf" value="([^"]+)"/.exec(staffHome)[1];
    const post2 = (p, fields) => req2(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: t2, ...fields }) });
    const bal = (await q.get('SELECT balance FROM users WHERE id = ?', other.id)).balance;
    r = await post2(`/admin/users/${other.id}/balance`, { dir: 'plus', amount: '500', note: 'ลองเพิ่มเอง' });
    assert.strictEqual(r.status, 302);
    assert.strictEqual((await q.get('SELECT balance FROM users WHERE id = ?', other.id)).balance, bal);
    r = await post2(`/admin/users/${other.id}/points`, { dir: 'plus', points: '500', note: 'x' });
    assert.strictEqual((await q.get('SELECT points FROM users WHERE id = ?', other.id)).points, 0);
    await post2('/admin/staff', { email: 'other@test.local', role: 'admin' });
    await post2('/admin/settings', { shop_name: 'แฮก' });
    assert.strictEqual((await q.get('SELECT role FROM users WHERE id = ?', other.id)).role, 'staff');
    assert.notStrictEqual(require('../src/db').getSetting('shop_name'), 'แฮก');
    const anyItem = await q.get('SELECT id FROM order_items LIMIT 1');
    const before = await q.get('SELECT status FROM order_items WHERE id = ?', anyItem.id);
    await post2(`/admin/items/${anyItem.id}/refund`, { note: 'x' });
    assert.strictEqual((await q.get('SELECT status FROM order_items WHERE id = ?', anyItem.id)).status, before.status);
    const staffOrder = await (await req2(`/admin/orders/${myOrder}`)).text();
    assert.ok(!staffOrder.includes('/refund"'));
    // staff action is logged with their name; the owner sees it on the team page, order page and customer page
    const po = await q.insert("INSERT INTO orders(user_id, method, subtotal, total, status) VALUES (?, 'promptpay', 100, 100, 'verifying')", other.id);
    r = await post2(`/admin/orders/${po}/reject`, { note: 'ยอดไม่ตรง' });
    assert.strictEqual((await q.get('SELECT status FROM orders WHERE id = ?', po)).status, 'cancelled');
    const lg = await q.get("SELECT * FROM admin_log WHERE action = 'order_reject' AND ref = ?", `order:${po}`);
    assert.strictEqual(lg.admin_id, other.id);
    assert.match(await (await req('/admin/staff')).text(), /ยกเลิกคำสั่งซื้อ/);
    assert.match(await (await req(`/admin/orders/${po}`)).text(), /ทีมงานที่จัดการ/);
    // owner adjusts balance from the customer page; it shows there with who did it
    await post(`/admin/users/${other.id}/balance`, { dir: 'plus', amount: '20', note: 'ชดเชย' });
    const cust = await (await req(`/admin/users/${other.id}`)).text();
    assert.match(cust, /ชดเชย/);
    assert.match(cust, /ปรับยอดเงินลูกค้า/);
    assert.match(cust, /action="\/admin\/users\/\d+\/points"/);
    assert.ok(!(await (await req2(`/admin/users/${other.id}`)).text()).includes('/balance"'));
    // removed from the team: back office closes at once
    await post(`/admin/staff/${other.id}/role`, { role: 'user' });
    assert.strictEqual((await req2('/admin')).status, 403);
    assert.strictEqual((await q.get("SELECT COUNT(*) AS n FROM admin_log WHERE action = 'team'")).n, 2);
  } finally {
    server.close();
  }
});
